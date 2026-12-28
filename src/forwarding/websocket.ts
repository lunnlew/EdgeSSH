import type { ForwardChannel } from './channel.ts';
import { HTTPReader, rewriteUpstreamRequestHeaders, sanitizeUpstreamHeaders } from './http.ts';
import { PREVIEW_PREFIX } from './security.ts';

const encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const WS_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
export const WS_MAX_PENDING_WRITE_BYTES = 8 * 1024 * 1024;
export const WS_CLOSE_GRACE_MS = 2000;

const WS_OPCODE_CONTINUATION = 0x0;
const WS_OPCODE_TEXT = 0x1;
const WS_OPCODE_BINARY = 0x2;
const WS_OPCODE_CLOSE = 0x8;
const WS_OPCODE_PING = 0x9;
const WS_OPCODE_PONG = 0xa;
const MAX_CLIENT_PROTOCOLS = 16;
const MAX_PROTOCOL_LENGTH = 128;
const TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const KEY_PATTERN = /^[A-Za-z0-9+/]{22}==$/;
const VALID_WIRE_CLOSE_CODES = new Set([1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014]);

function headerTokens(value: string | null): string[] {
  return (value ?? '').split(',').map((part) => part.trim()).filter(Boolean);
}

export interface WebSocketHandshake {
  key: string;
  protocols: string[];
}

export type WebSocketHandshakeResult =
  | { ok: true; handshake: WebSocketHandshake }
  | { ok: false; status: number; message: string };

/** 浏览器发起的 WebSocket 升级一律是 GET；其他方法或 Upgrade 值由调用方拒绝。 */
export function isWebSocketUpgradeRequest(request: Request): boolean {
  return request.method === 'GET' && request.headers.get('Upgrade')?.trim().toLowerCase() === 'websocket';
}

export function parseWebSocketProtocols(value: string | null): string[] | null {
  if (value === null || value.trim() === '') return [];
  const protocols = value.split(',').map((part) => part.trim());
  if (protocols.length > MAX_CLIENT_PROTOCOLS) return null;
  const seen = new Set<string>();
  for (const protocol of protocols) {
    if (!protocol || protocol.length > MAX_PROTOCOL_LENGTH || !TOKEN_PATTERN.test(protocol) || seen.has(protocol)) return null;
    seen.add(protocol);
  }
  return protocols;
}

export function validateWebSocketHandshake(request: Request): WebSocketHandshakeResult {
  if (request.method !== 'GET') return { ok: false, status: 405, message: 'WebSocket 升级必须使用 GET。' };
  if (request.headers.get('Upgrade')?.trim().toLowerCase() !== 'websocket') {
    return { ok: false, status: 400, message: '不支持的协议升级。' };
  }
  if (!headerTokens(request.headers.get('Connection')).some((token) => token.toLowerCase() === 'upgrade')) {
    return { ok: false, status: 400, message: 'WebSocket 握手缺少 Connection: Upgrade。' };
  }
  if (request.headers.get('Sec-WebSocket-Version')?.trim() !== '13') {
    return { ok: false, status: 426, message: '仅支持 WebSocket 版本 13。' };
  }
  const key = request.headers.get('Sec-WebSocket-Key')?.trim() ?? '';
  if (!KEY_PATTERN.test(key)) return { ok: false, status: 400, message: 'WebSocket 握手密钥无效。' };
  try {
    if (atob(key).length !== 16) return { ok: false, status: 400, message: 'WebSocket 握手密钥无效。' };
  } catch {
    return { ok: false, status: 400, message: 'WebSocket 握手密钥无效。' };
  }
  const protocols = parseWebSocketProtocols(request.headers.get('Sec-WebSocket-Protocol'));
  if (!protocols) return { ok: false, status: 400, message: 'WebSocket 子协议列表无效。' };
  return { ok: true, handshake: { key, protocols } };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function computeWebSocketAccept(key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', encoder.encode(`${key}${WS_GUID}`));
  return bytesToBase64(new Uint8Array(digest));
}

export function generateWebSocketKey(): string {
  return bytesToBase64(crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * 构造发往上游的升级请求头：复用 HTTP 转发的 Host/Cookie/Origin/Referer 安全重写，
 * 使用新的随机 Sec-WebSocket-Key，并移除浏览器扩展协商（上游帧由 Worker 自行解码）。
 */
export function upstreamWebSocketHeaders(
  request: Request, port: number, origin: string, base: string,
  handshake: WebSocketHandshake, key: string,
): Headers {
  const headers = sanitizeUpstreamHeaders(request);
  for (const name of [
    'content-length', 'transfer-encoding', 'accept-encoding',
    'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol',
  ]) headers.delete(name);
  headers.set('Connection', 'Upgrade');
  headers.set('Upgrade', 'websocket');
  headers.set('Sec-WebSocket-Key', key);
  headers.set('Sec-WebSocket-Version', '13');
  if (handshake.protocols.length) headers.set('Sec-WebSocket-Protocol', handshake.protocols.join(', '));
  rewriteUpstreamRequestHeaders(headers, port, origin, base);
  // WebSocket 的 Origin 已在入口严格校验过；发往上游时只接受改写后的本地来源。
  if (headers.get('Origin') !== `http://127.0.0.1:${port}`) headers.delete('Origin');
  return headers;
}

export type WebSocketUpgradeResult =
  | { ok: true; protocol: string | null }
  | { ok: false; message: string };

export async function verifyWebSocketUpgradeResponse(
  status: number, headers: Headers, key: string, requestedProtocols: string[],
): Promise<WebSocketUpgradeResult> {
  if (status !== 101) return { ok: false, message: `远端未接受 WebSocket 升级（HTTP ${status}）。` };
  if (headers.get('Upgrade')?.trim().toLowerCase() !== 'websocket') {
    return { ok: false, message: '远端 WebSocket 升级响应缺少 Upgrade 头。' };
  }
  if (!headerTokens(headers.get('Connection')).some((token) => token.toLowerCase() === 'upgrade')) {
    return { ok: false, message: '远端 WebSocket 升级响应缺少 Connection: Upgrade。' };
  }
  const accept = headers.get('Sec-WebSocket-Accept')?.trim();
  if (!accept || accept !== await computeWebSocketAccept(key)) {
    return { ok: false, message: '远端 WebSocket 握手校验失败。' };
  }
  const extensions = headers.get('Sec-WebSocket-Extensions');
  if (extensions !== null && extensions.trim() !== '') {
    return { ok: false, message: '不支持远端协商的 WebSocket 扩展。' };
  }
  const selected = headers.get('Sec-WebSocket-Protocol');
  let protocol: string | null = null;
  if (selected !== null && selected.trim() !== '') {
    const value = selected.trim();
    if (!requestedProtocols.includes(value)) return { ok: false, message: '远端选择了未请求的 WebSocket 子协议。' };
    protocol = value;
  }
  return { ok: true, protocol };
}

export type WebSocketFrame =
  | { type: 'text'; data: string }
  | { type: 'binary'; data: Uint8Array }
  | { type: 'ping'; data: Uint8Array }
  | { type: 'pong'; data: Uint8Array }
  | { type: 'close'; code: number | null; reason: string };

export class WebSocketProtocolError extends Error {}

export class WebSocketUpgradeRejected extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function isWireCloseCode(code: number): boolean {
  return VALID_WIRE_CLOSE_CODES.has(code) || (code >= 3000 && code <= 4999);
}

function wireCloseCode(code: number | null | undefined, fallback: number): number {
  return typeof code === 'number' && Number.isInteger(code) && isWireCloseCode(code) ? code : fallback;
}

function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = encoder.encode(value);
  if (bytes.length <= maxBytes) return value;
  let result = '';
  let used = 0;
  for (const char of value) {
    const size = encoder.encode(char).length;
    if (used + size > maxBytes) break;
    result += char;
    used += size;
  }
  return result;
}

function decodeUtf8(bytes: Uint8Array): string {
  try { return utf8Decoder.decode(bytes); }
  catch { throw new WebSocketProtocolError('Invalid UTF-8 in WebSocket frame'); }
}

function encodeClosePayload(code: number, reason: string): Uint8Array {
  const reasonBytes = encoder.encode(truncateUtf8(reason, 123));
  const payload = new Uint8Array(2 + reasonBytes.length);
  payload[0] = (code >>> 8) & 0xff;
  payload[1] = code & 0xff;
  payload.set(reasonBytes, 2);
  return payload;
}

/** 编码单个 WebSocket 帧；发往真实上游的客户端帧必须带掩码。 */
export function encodeWebSocketFrame(opcode: number, payload: Uint8Array, mask: boolean): Uint8Array {
  const length = payload.length;
  const lengthBytes = length < 126 ? 0 : length < 65536 ? 2 : 8;
  const headerLength = 2 + lengthBytes;
  const frame = new Uint8Array(headerLength + (mask ? 4 : 0) + length);
  frame[0] = 0x80 | opcode;
  if (lengthBytes === 0) {
    frame[1] = (mask ? 0x80 : 0) | length;
  } else if (lengthBytes === 2) {
    frame[1] = (mask ? 0x80 : 0) | 126;
    frame[2] = (length >>> 8) & 0xff;
    frame[3] = length & 0xff;
  } else {
    frame[1] = (mask ? 0x80 : 0) | 127;
    new DataView(frame.buffer, frame.byteOffset + 2, 8).setBigUint64(0, BigInt(length));
  }
  let cursor = headerLength;
  if (mask) {
    const maskKey = crypto.getRandomValues(new Uint8Array(4));
    frame.set(maskKey, cursor);
    cursor += 4;
    for (let index = 0; index < length; index++) frame[cursor + index] = payload[index] ^ maskKey[index & 3];
  } else {
    frame.set(payload, cursor);
  }
  return frame;
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

/**
 * 增量解析上游发来的（未掩码）WebSocket 帧，重组分片消息并限制单条消息大小；
 * 自动校验 RSV 位、掩码、控制帧约束、UTF-8 与关闭码。
 */
export class WebSocketFrameParser {
  private chunks: Uint8Array[] = [];
  private start = 0;
  private head = 0;
  private total = 0;
  private fragmentOpcode: number | null = null;
  private fragments: Uint8Array[] = [];
  private fragmentBytes = 0;
  private readonly maxMessageBytes: number;

  constructor(maxMessageBytes = WS_MAX_MESSAGE_BYTES) {
    this.maxMessageBytes = maxMessageBytes;
  }

  push(chunk: Uint8Array): WebSocketFrame[] {
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.total += chunk.length;
    }
    const frames: WebSocketFrame[] = [];
    while (true) {
      const result = this.parseFrame();
      if (result === null) break;
      if (result === 'continue') continue;
      frames.push(result);
    }
    return frames;
  }

  private parseFrame(): WebSocketFrame | 'continue' | null {
    if (this.total < 2) return null;
    const header = this.peek(2);
    const first = header[0];
    const second = header[1];
    if ((first & 0x70) !== 0) throw new WebSocketProtocolError('Reserved WebSocket bits set');
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    if (opcode !== WS_OPCODE_CONTINUATION && opcode !== WS_OPCODE_TEXT && opcode !== WS_OPCODE_BINARY
      && opcode !== WS_OPCODE_CLOSE && opcode !== WS_OPCODE_PING && opcode !== WS_OPCODE_PONG) {
      throw new WebSocketProtocolError('Unknown WebSocket opcode');
    }
    if ((second & 0x80) !== 0) throw new WebSocketProtocolError('Server WebSocket frames must not be masked');
    const shortLength = second & 0x7f;
    let headerLength = 2;
    let payloadLength = shortLength;
    if (shortLength === 126) {
      headerLength = 4;
      if (this.total < headerLength) return null;
      const bytes = this.peek(4);
      payloadLength = (bytes[2] << 8) | bytes[3];
    } else if (shortLength === 127) {
      headerLength = 10;
      if (this.total < headerLength) return null;
      const bytes = this.peek(10);
      const big = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(2);
      if (big > BigInt(this.maxMessageBytes)) throw new WebSocketProtocolError('WebSocket frame too large');
      payloadLength = Number(big);
    }
    const control = opcode >= 0x8;
    if (control) {
      if (!fin) throw new WebSocketProtocolError('Fragmented WebSocket control frame');
      if (payloadLength > 125) throw new WebSocketProtocolError('WebSocket control frame too large');
    } else if (opcode === WS_OPCODE_CONTINUATION) {
      if (this.fragmentOpcode === null) throw new WebSocketProtocolError('Unexpected WebSocket continuation frame');
      if (this.fragmentBytes + payloadLength > this.maxMessageBytes) throw new WebSocketProtocolError('WebSocket message too large');
    } else {
      if (this.fragmentOpcode !== null) throw new WebSocketProtocolError('Interleaved WebSocket data frames');
      if (payloadLength > this.maxMessageBytes) throw new WebSocketProtocolError('WebSocket message too large');
    }
    if (this.total < headerLength + payloadLength) return null;
    this.advance(headerLength);
    const payload = this.take(payloadLength);
    if (control) {
      if (opcode === WS_OPCODE_CLOSE) {
        if (payloadLength === 1) throw new WebSocketProtocolError('Invalid WebSocket close frame');
        if (payloadLength === 0) return { type: 'close', code: null, reason: '' };
        const code = (payload[0] << 8) | payload[1];
        if (!isWireCloseCode(code)) throw new WebSocketProtocolError('Invalid WebSocket close code');
        return { type: 'close', code, reason: decodeUtf8(payload.subarray(2)) };
      }
      if (opcode === WS_OPCODE_PING) return { type: 'ping', data: payload.slice() };
      return { type: 'pong', data: payload.slice() };
    }
    if (opcode === WS_OPCODE_CONTINUATION) {
      this.fragments.push(payload.slice());
      this.fragmentBytes += payloadLength;
      if (!fin) return 'continue';
      const message = concatBytes(this.fragments, this.fragmentBytes);
      const messageOpcode = this.fragmentOpcode!;
      this.fragmentOpcode = null;
      this.fragments = [];
      this.fragmentBytes = 0;
      return messageOpcode === WS_OPCODE_TEXT
        ? { type: 'text', data: decodeUtf8(message) }
        : { type: 'binary', data: message };
    }
    if (!fin) {
      this.fragmentOpcode = opcode;
      this.fragments = [payload.slice()];
      this.fragmentBytes = payloadLength;
      return 'continue';
    }
    return opcode === WS_OPCODE_TEXT
      ? { type: 'text', data: decodeUtf8(payload) }
      : { type: 'binary', data: payload.slice() };
  }

  private peek(count: number): Uint8Array {
    const first = this.chunks[this.start];
    const available = first.length - this.head;
    if (count <= available) return first.subarray(this.head, this.head + count);
    const out = new Uint8Array(count);
    let copied = 0;
    let index = this.start;
    let offset = this.head;
    while (copied < count) {
      const chunk = this.chunks[index];
      const take = Math.min(chunk.length - offset, count - copied);
      out.set(chunk.subarray(offset, offset + take), copied);
      copied += take;
      index += 1;
      offset = 0;
    }
    return out;
  }

  private take(count: number): Uint8Array {
    if (count === 0) return new Uint8Array(0);
    const first = this.chunks[this.start];
    const available = first.length - this.head;
    if (count <= available) {
      const view = first.subarray(this.head, this.head + count);
      this.advance(count);
      return view;
    }
    const out = new Uint8Array(count);
    let copied = 0;
    while (copied < count) {
      const chunk = this.chunks[this.start];
      const take = Math.min(chunk.length - this.head, count - copied);
      out.set(chunk.subarray(this.head, this.head + take), copied);
      copied += take;
      this.advance(take);
    }
    return out;
  }

  private advance(count: number): void {
    let remaining = count;
    while (remaining > 0) {
      const available = this.chunks[this.start].length - this.head;
      if (remaining < available) {
        this.head += remaining;
        remaining = 0;
      } else {
        remaining -= available;
        this.chunks[this.start] = new Uint8Array(0);
        this.start += 1;
        this.head = 0;
      }
    }
    this.total -= count;
    if (this.start === this.chunks.length) {
      this.chunks = [];
      this.start = 0;
    } else if (this.start >= 256 && this.start * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.start);
      this.start = 0;
    }
  }
}

export interface BridgeClient {
  send(message: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { code?: number; reason?: string }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
}

export interface BridgeChannel {
  readonly readable: ReadableStream<Uint8Array>;
  write(data: Uint8Array): Promise<void>;
  end(): Promise<void>;
  close(): Promise<void>;
  abort(error: Error): void;
}

export interface UpstreamSource {
  drain(): Uint8Array;
  readChunk(): Promise<Uint8Array | null>;
  release?(): void;
}

export interface WebSocketBridgeOptions {
  channel: BridgeChannel;
  client: BridgeClient;
  source: UpstreamSource;
  maxMessageBytes?: number;
  maxPendingWriteBytes?: number;
  closeGraceMs?: number;
}

/**
 * 在已终止的 Worker 侧 WebSocket 与 SSH direct-tcpip 上的上游 WebSocket 字节流之间双向桥接：
 * 客户端消息重新按 RFC 6455 掩码分帧写入上游，上游帧增量解码后作为整条消息发给客户端；
 * 客户端到上游的待写队列、单条消息大小与关闭握手都有上限，授权结束可强制清理。
 */
export class WebSocketBridge {
  readonly closed: Promise<void>;
  private resolveClosed!: () => void;
  private readonly channel: BridgeChannel;
  private readonly client: BridgeClient;
  private readonly source: UpstreamSource;
  private readonly parser: WebSocketFrameParser;
  private readonly maxMessageBytes: number;
  private readonly maxPendingWriteBytes: number;
  private readonly closeGraceMs: number;
  private writeChain: Promise<void> = Promise.resolve();
  private incomingChain: Promise<void> = Promise.resolve();
  private pendingWriteBytes = 0;
  private started = false;
  private finished = false;
  private upstreamCloseSent = false;
  private clientClosed = false;
  private graceTimer?: ReturnType<typeof setTimeout>;
  private shutdownTimer?: ReturnType<typeof setTimeout>;

  constructor(options: WebSocketBridgeOptions) {
    this.channel = options.channel;
    this.client = options.client;
    this.source = options.source;
    this.maxMessageBytes = options.maxMessageBytes ?? WS_MAX_MESSAGE_BYTES;
    this.maxPendingWriteBytes = options.maxPendingWriteBytes ?? WS_MAX_PENDING_WRITE_BYTES;
    this.closeGraceMs = options.closeGraceMs ?? WS_CLOSE_GRACE_MS;
    this.parser = new WebSocketFrameParser(this.maxMessageBytes);
    this.closed = new Promise<void>((resolve) => { this.resolveClosed = resolve; });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.client.addEventListener('message', (event) => this.onClientMessage(event));
    this.client.addEventListener('close', (event) => this.onClientClose(event));
    this.client.addEventListener('error', () => this.onClientError());
    void this.pump();
  }

  /** 授权撤销、转发停止或服务端关闭时立即结束桥接并清理两端。 */
  terminate(code = 1001, reason = 'forwarding stopped'): void {
    this.closeClient(code, reason);
    if (this.finished) return;
    const frame = this.upstreamCloseSent ? undefined : this.buildUpstreamCloseFrame(wireCloseCode(code, 1001), reason);
    this.finish(frame);
  }

  private async pump(): Promise<void> {
    try {
      const initial = this.source.drain();
      if (initial.length) await this.consume(initial);
      while (!this.finished) {
        const chunk = await this.source.readChunk();
        if (chunk === null) {
          this.onUpstreamEnd();
          break;
        }
        await this.consume(chunk);
      }
    } catch (error) {
      if (!this.finished) {
        const protocol = error instanceof WebSocketProtocolError;
        this.failConnection(protocol ? 1002 : 1011, protocol ? 'invalid upstream websocket frame' : 'upstream websocket error');
      }
    } finally {
      this.source.release?.();
    }
  }

  private async consume(chunk: Uint8Array): Promise<void> {
    const frames = this.parser.push(chunk);
    for (const frame of frames) {
      if (this.finished) return;
      this.handleUpstreamFrame(frame);
    }
  }

  private handleUpstreamFrame(frame: WebSocketFrame): void {
    switch (frame.type) {
      case 'text':
        if (!this.clientClosed) {
          try { this.client.send(frame.data); } catch { this.failConnection(1011, 'client write failed'); }
        }
        return;
      case 'binary':
        if (!this.clientClosed) {
          try { this.client.send(frame.data); } catch { this.failConnection(1011, 'client write failed'); }
        }
        return;
      case 'ping':
        this.enqueueWrite(encodeWebSocketFrame(WS_OPCODE_PONG, frame.data, true));
        return;
      case 'pong':
        return;
      case 'close':
        this.onUpstreamCloseFrame(frame.code, frame.reason);
        return;
    }
  }

  private queueIncoming(task: () => Promise<void> | void): void {
    this.incomingChain = this.incomingChain.then(task).catch(() => {
      if (!this.finished) this.failConnection(1011, 'client message failed');
    });
  }

  private onClientMessage(event: { data: unknown }): void {
    if (this.finished || this.clientClosed) return;
    const data = event.data;
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      // 某些运行时（包括本地 Miniflare）把二进制消息交付为 Blob；顺序转换后按二进制转发。
      if (data.size > this.maxMessageBytes) {
        this.terminate(1009, 'message too large');
        return;
      }
      this.queueIncoming(async () => {
        let buffer: ArrayBuffer;
        try { buffer = await data.arrayBuffer(); }
        catch { this.failConnection(1011, 'invalid client message'); return; }
        this.dispatchClientPayload(new Uint8Array(buffer), WS_OPCODE_BINARY);
      });
      return;
    }
    let opcode: number;
    let payload: Uint8Array;
    if (typeof data === 'string') {
      payload = encoder.encode(data);
      opcode = WS_OPCODE_TEXT;
    } else if (data instanceof ArrayBuffer) {
      payload = new Uint8Array(data);
      opcode = WS_OPCODE_BINARY;
    } else if (ArrayBuffer.isView(data)) {
      payload = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      opcode = WS_OPCODE_BINARY;
    } else {
      this.terminate(1003, 'unsupported message type');
      return;
    }
    this.queueIncoming(() => { this.dispatchClientPayload(payload, opcode); });
  }

  private dispatchClientPayload(payload: Uint8Array, opcode: number): void {
    if (this.finished || this.clientClosed) return;
    if (payload.length > this.maxMessageBytes) {
      this.terminate(1009, 'message too large');
      return;
    }
    this.enqueueWrite(encodeWebSocketFrame(opcode, payload, true));
  }

  private enqueueWrite(frame: Uint8Array): void {
    if (this.finished) return;
    if (this.pendingWriteBytes + frame.length > this.maxPendingWriteBytes) {
      this.terminate(1009, 'message queue limit exceeded');
      return;
    }
    this.pendingWriteBytes += frame.length;
    this.writeChain = this.writeChain.then(async () => {
      try {
        await this.channel.write(frame);
      } catch {
        if (!this.finished) this.failConnection(1011, 'upstream write failed');
      } finally {
        this.pendingWriteBytes -= frame.length;
      }
    });
  }

  private onClientClose(event: { code?: number; reason?: string }): void {
    if (this.clientClosed) return;
    this.clientClosed = true;
    if (this.finished) return;
    const code = wireCloseCode(event.code, 1001);
    const reason = truncateUtf8(event.reason ?? '', 123);
    const frame = this.upstreamCloseSent ? undefined : this.buildUpstreamCloseFrame(code, reason);
    this.writeThenEnd(frame);
    if (!this.graceTimer) {
      this.graceTimer = setTimeout(() => { this.graceTimer = undefined; this.finish(); }, this.closeGraceMs);
    }
  }

  private onClientError(): void {
    this.failConnection(1011, 'client websocket error');
  }

  private onUpstreamCloseFrame(code: number | null, reason: string): void {
    if (this.finished) return;
    const clientCode = code === null ? 1000 : wireCloseCode(code, 1000);
    this.closeClient(clientCode, reason);
    const frame = this.upstreamCloseSent ? undefined : this.buildUpstreamCloseFrame(clientCode, reason);
    this.finish(frame);
  }

  private onUpstreamEnd(): void {
    if (this.finished) return;
    if (this.clientClosed) { this.finish(); return; }
    const code = this.upstreamCloseSent ? 1000 : 1011;
    this.closeClient(code, 'upstream closed');
    const frame = this.upstreamCloseSent ? undefined : this.buildUpstreamCloseFrame(1011, 'upstream closed');
    this.finish(frame);
  }

  private closeClient(code: number, reason: string): void {
    if (this.clientClosed) return;
    this.clientClosed = true;
    try { this.client.close(wireCloseCode(code, 1000), truncateUtf8(reason, 123)); } catch { /* already closed */ }
  }

  private buildUpstreamCloseFrame(code: number | null, reason: string): Uint8Array {
    this.upstreamCloseSent = true;
    const payload = code === null ? new Uint8Array(0) : encodeClosePayload(wireCloseCode(code, 1001), reason);
    return encodeWebSocketFrame(WS_OPCODE_CLOSE, payload, true);
  }

  private writeThenEnd(frame?: Uint8Array): void {
    this.writeChain = this.writeChain.then(async () => {
      if (frame) { try { await this.channel.write(frame); } catch { /* channel already closed */ } }
      try { await this.channel.end(); } catch { /* channel already closed */ }
    });
  }

  private failConnection(code: number, reason: string): void {
    if (this.finished) return;
    this.closeClient(code, reason);
    this.upstreamCloseSent = true;
    this.finish();
  }

  private finish(extraFrame?: Uint8Array): void {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
    this.shutdownTimer = setTimeout(() => {
      this.shutdownTimer = undefined;
      void this.channel.close().catch(() => undefined);
      this.resolveClosed();
    }, this.closeGraceMs);
    const complete = async (): Promise<void> => {
      try {
        if (extraFrame) await this.channel.write(extraFrame);
        await this.channel.end();
      } catch { /* channel already closed */ }
      try { await this.channel.close(); } catch { /* channel already closed */ }
      clearTimeout(this.shutdownTimer);
      this.shutdownTimer = undefined;
      this.resolveClosed();
    };
    void this.writeChain.then(complete, complete);
  }
}

export interface WebSocketProxyOptions {
  onOpen?: (bridge: WebSocketBridge) => void;
  maxMessageBytes?: number;
  maxPendingWriteBytes?: number;
  closeGraceMs?: number;
}

async function closeReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  await reader.cancel().catch(() => undefined);
  try { reader.releaseLock(); } catch { /* already released */ }
}

/**
 * 代理一次 WebSocket 升级：向上游发送重写后的握手请求，校验 101 响应后通过
 * WebSocketPair 接受浏览器连接，并把帧桥接到同一条 direct-tcpip 通道。
 * 上游拒绝或握手无效时关闭通道并抛出 WebSocketUpgradeRejected（由调用方映射为错误响应）。
 */
export async function proxyWebSocket(
  channel: ForwardChannel,
  request: Request,
  port: number,
  origin: string,
  base: string,
  handshake: WebSocketHandshake,
  options: WebSocketProxyOptions = {},
): Promise<Response> {
  const path = request.headers.get('x-preview-path') ?? '/';
  if (!path.startsWith('/') || /[\s\0]/.test(path) || path.startsWith(PREVIEW_PREFIX)) {
    await channel.close();
    throw new WebSocketUpgradeRejected(400, 'Invalid request path');
  }
  const reader = channel.readable.getReader();
  const reject = async (status: number, message: string): Promise<never> => {
    await closeReader(reader);
    await channel.close().catch(() => undefined);
    throw new WebSocketUpgradeRejected(status, message);
  };
  const upstreamKey = generateWebSocketKey();
  const headers = upstreamWebSocketHeaders(request, port, origin, base, handshake, upstreamKey);
  let head = `GET ${path} HTTP/1.1\r\n`;
  headers.forEach((value, name) => { head += `${name}: ${value}\r\n`; });
  try {
    await channel.write(encoder.encode(`${head}\r\n`));
  } catch {
    return reject(502, '无法连接远端 WebSocket 服务。');
  }
  const parser = new HTTPReader(reader);
  let parsed: { status: number; headers: Headers };
  try {
    parsed = await parser.headers();
    for (let count = 0; parsed.status < 200 && parsed.status !== 101 && count < 4; count++) parsed = await parser.headers();
  } catch {
    return reject(502, '远端 WebSocket 握手响应无效。');
  }
  const verified = await verifyWebSocketUpgradeResponse(parsed.status, parsed.headers, upstreamKey, handshake.protocols);
  if (!verified.ok) return reject(502, verified.message);

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  const bridge = new WebSocketBridge({
    channel,
    client: server as unknown as BridgeClient,
    source: parser,
    maxMessageBytes: options.maxMessageBytes,
    maxPendingWriteBytes: options.maxPendingWriteBytes,
    closeGraceMs: options.closeGraceMs,
  });
  bridge.start();
  try { options.onOpen?.(bridge); }
  catch { bridge.terminate(1011, 'forwarding setup failed'); }
  const responseHeaders = new Headers();
  if (verified.protocol) responseHeaders.set('Sec-WebSocket-Protocol', verified.protocol);
  return new Response(null, { status: 101, headers: responseHeaders, webSocket: client });
}
