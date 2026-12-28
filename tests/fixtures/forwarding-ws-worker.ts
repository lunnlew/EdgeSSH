import { ForwardingState } from '../../src/forwarding/state.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sessionId = 'a'.repeat(64);
const previewOrigin = 'https://main.test';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.length + right.length);
  out.set(left, 0);
  out.set(right, left.length);
  return out;
}

function serverFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const length = payload.length;
  const header = length < 126 ? 2 : length < 65536 ? 4 : 10;
  const frame = new Uint8Array(header + length);
  frame[0] = 0x80 | opcode;
  if (length < 126) frame[1] = length;
  else if (length < 65536) { frame[1] = 126; frame[2] = length >>> 8; frame[3] = length & 0xff; }
  else { frame[1] = 127; new DataView(frame.buffer).setBigUint64(2, BigInt(length)); }
  frame.set(payload, header);
  return frame;
}

function closePayload(code: number, reason: string): Uint8Array {
  const reasonBytes = encoder.encode(reason);
  const payload = new Uint8Array(2 + reasonBytes.length);
  payload[0] = (code >>> 8) & 0xff;
  payload[1] = code & 0xff;
  payload.set(reasonBytes, 2);
  return payload;
}

async function acceptKey(key: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', encoder.encode(key + WS_GUID)));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function findHeaderEnd(bytes: Uint8Array): number {
  for (let index = 0; index + 3 < bytes.length; index++) {
    if (bytes[index] === 13 && bytes[index + 1] === 10 && bytes[index + 2] === 13 && bytes[index + 3] === 10) return index;
  }
  return -1;
}

class FakeUpstream {
  readonly readable: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private requestBuffer = new Uint8Array(0);
  private frameBuffer = new Uint8Array(0);
  private requestParsed = false;
  private closed = false;
  requestLine = '';
  requestHeaders: Record<string, string> = {};
  seenClose: { code: number; reason: string } | null = null;
  binaryFrames: number[] = [];

  constructor() {
    this.readable = new ReadableStream<Uint8Array>({ start: (controller) => { this.controller = controller; } });
  }

  private closeUpstream(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.controller.close(); } catch { /* already closed */ }
  }

  private send(opcode: number, payload: Uint8Array): void {
    if (this.closed) return;
    this.controller.enqueue(serverFrame(opcode, payload));
  }

  async write(data: Uint8Array): Promise<void> {
    if (this.closed) throw new Error('Fake upstream is closed');
    if (!this.requestParsed) {
      this.requestBuffer = concat(this.requestBuffer, data);
      if (this.requestBuffer.length > 64 * 1024) throw new Error('Upgrade request too large');
      const end = findHeaderEnd(this.requestBuffer);
      if (end < 0) return;
      const head = decoder.decode(this.requestBuffer.subarray(0, end));
      const rest = this.requestBuffer.subarray(end + 4);
      this.requestParsed = true;
      const lines = head.split('\r\n');
      this.requestLine = lines[0];
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon > 0) this.requestHeaders[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      const key = this.requestHeaders['sec-websocket-key'] ?? '';
      const accept = await acceptKey(key);
      const protocols = (this.requestHeaders['sec-websocket-protocol'] ?? '').split(',').map((part) => part.trim()).filter(Boolean);
      const protocol = protocols.includes('chat') ? 'chat' : null;
      let response = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n`;
      if (protocol) response += `Sec-WebSocket-Protocol: ${protocol}\r\n`;
      response += '\r\n';
      const info = JSON.stringify({ line: this.requestLine, headers: this.requestHeaders });
      // 响应头与首个数据帧放在同一块 TCP 数据里，验证 101 之后残余字节会被交给帧解析器。
      this.controller.enqueue(concat(encoder.encode(response), serverFrame(1, encoder.encode(info))));
      if (rest.length) this.consumeFrames(rest);
      return;
    }
    this.consumeFrames(data);
  }

  private consumeFrames(data: Uint8Array): void {
    this.frameBuffer = concat(this.frameBuffer, data);
    while (true) {
      if (this.frameBuffer.length < 2) return;
      const first = this.frameBuffer[0];
      const second = this.frameBuffer[1];
      const opcode = first & 0x0f;
      if ((second & 0x80) === 0) throw new Error('Client frames must be masked');
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.frameBuffer.length < 4) return;
        length = (this.frameBuffer[2] << 8) | this.frameBuffer[3];
        offset = 4;
      } else if (length === 127) {
        if (this.frameBuffer.length < 10) return;
        length = Number(new DataView(this.frameBuffer.buffer, this.frameBuffer.byteOffset + 2, 8).getBigUint64(0));
        offset = 10;
      }
      if (this.frameBuffer.length < offset + 4 + length) return;
      const mask = this.frameBuffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = this.frameBuffer.slice(offset, offset + length);
      for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index & 3];
      this.frameBuffer = this.frameBuffer.slice(offset + length);
      if (opcode === 0x1) {
        const text = decoder.decode(payload);
        if (text === 'server-close') {
          this.send(0x8, closePayload(1000, 'server bye'));
          this.closeUpstream();
        } else if (text === 'abrupt') {
          this.closeUpstream();
        } else {
          this.send(0x1, encoder.encode(`echo:${text}`));
        }
      } else if (opcode === 0x2) {
        this.binaryFrames.push(...payload);
        this.send(0x2, payload);
      } else if (opcode === 0x8) {
        this.seenClose = payload.length >= 2
          ? { code: (payload[0] << 8) | payload[1], reason: decoder.decode(payload.subarray(2)) }
          : { code: 1000, reason: '' };
        this.send(0x8, closePayload(1000, 'upstream-ack'));
        this.closeUpstream();
      } else if (opcode === 0x9) {
        this.send(0xa, payload);
      }
    }
  }

  async end(): Promise<void> { this.closeUpstream(); }
  async close(): Promise<void> { this.closeUpstream(); }
  abort(): void { this.closeUpstream(); }
}

class FakeSession {
  private ready = true;
  readonly channels: FakeUpstream[] = [];
  isForwardReady(): boolean { return this.ready; }
  async openForward(port: number, _host?: string, options?: unknown): Promise<unknown> {
    if (!options) return { close: async () => undefined };
    const channel = new FakeUpstream();
    this.channels.push(channel);
    return channel;
  }
  close(): void { this.ready = false; }
}

export class TestDO {
  private readonly forwarding = new ForwardingState();
  private readonly session = new FakeSession();

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/setup') {
      await this.forwarding.create(this.session as never, 8080, previewOrigin, sessionId, 'trusted');
      return Response.json({ ok: true });
    }
    if (url.pathname === '/stop') {
      this.forwarding.clear();
      return Response.json({ ok: true });
    }
    if (url.pathname.startsWith('/_forward/')) {
      const headers = new Headers(request.headers);
      headers.set('x-account-id', 'acct');
      headers.set('x-preview-origin', previewOrigin);
      headers.set('x-preview-path', url.pathname.replace(/^\/_forward\/[a-f0-9]{64}/, '') + url.search);
      headers.delete('x-preview-token');
      const upgrade = request.headers.has('Upgrade');
      return this.forwarding.trusted(new Request('https://session.internal/forward-http', {
        method: request.method,
        headers,
        ...(upgrade ? {} : { body: request.body, signal: request.signal }),
      }));
    }
    return new Response('Not found', { status: 404 });
  }
}

interface Env { SESSIONS: DurableObjectNamespace }

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/setup' || url.pathname === '/stop' || url.pathname.startsWith('/_forward/')) {
      const headers = new Headers(request.headers);
      if (url.pathname.startsWith('/_forward/')) headers.set('x-account-id', 'acct');
      const upgrade = request.headers.has('Upgrade');
      const id = env.SESSIONS.idFromName('test');
      return env.SESSIONS.get(id).fetch(new Request(`https://session.internal${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        ...(upgrade ? {} : { body: request.body, signal: request.signal }),
      }));
    }
    return new Response('Not found', { status: 404 });
  },
};
