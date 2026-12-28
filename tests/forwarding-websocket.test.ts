import test from 'node:test';
import assert from 'node:assert/strict';
import { ForwardingState } from '../src/forwarding/state.ts';
import { parseCapability } from '../src/forwarding/security.ts';
import {
  computeWebSocketAccept, encodeWebSocketFrame, WebSocketBridge, WebSocketFrameParser, WebSocketProtocolError,
  type BridgeChannel, type BridgeClient, type UpstreamSource,
  upstreamWebSocketHeaders, validateWebSocketHandshake, verifyWebSocketUpgradeResponse,
} from '../src/forwarding/websocket.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (value: string) => encoder.encode(value);
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const sessionId = 'a'.repeat(64);
const validKey = 'dGhlIHNhbXBsZSBub25jZQ==';
const validAccept = 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=';

function serverFrame(opcode: number, payload: Uint8Array, fin = true): Uint8Array {
  const length = payload.length;
  const header = length < 126 ? 2 : length < 65536 ? 4 : 10;
  const frame = new Uint8Array(header + length);
  frame[0] = (fin ? 0x80 : 0) | opcode;
  if (length < 126) frame[1] = length;
  else if (length < 65536) { frame[1] = 126; frame[2] = length >>> 8; frame[3] = length & 0xff; }
  else { frame[1] = 127; new DataView(frame.buffer).setBigUint64(2, BigInt(length)); }
  frame.set(payload, header);
  return frame;
}

interface DecodedClientFrame { fin: boolean; opcode: number; masked: boolean; payload: Uint8Array }

function decodeClientFrames(wire: Uint8Array): DecodedClientFrame[] {
  const frames: DecodedClientFrame[] = [];
  let offset = 0;
  while (offset < wire.length) {
    const first = wire[offset];
    const second = wire[offset + 1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let cursor = offset + 2;
    if (length === 126) { length = (wire[cursor] << 8) | wire[cursor + 1]; cursor += 2; }
    else if (length === 127) { length = Number(new DataView(wire.buffer, wire.byteOffset + cursor, 8).getBigUint64(0)); cursor += 8; }
    let maskKey: Uint8Array | undefined;
    if (masked) { maskKey = wire.subarray(cursor, cursor + 4); cursor += 4; }
    const payload = wire.slice(cursor, cursor + length);
    cursor += length;
    if (maskKey) for (let index = 0; index < payload.length; index++) payload[index] ^= maskKey[index & 3];
    frames.push({ fin, opcode, masked, payload });
    offset = cursor;
  }
  return frames;
}

function closeDetails(payload: Uint8Array): { code: number | null; reason: string } {
  if (!payload.length) return { code: null, reason: '' };
  return { code: (payload[0] << 8) | payload[1], reason: decoder.decode(payload.subarray(2)) };
}

class FakeClient implements BridgeClient {
  sent: Array<string | ArrayBuffer | ArrayBufferView> = [];
  closes: Array<{ code?: number; reason?: string }> = [];
  private readonly messageListeners: Array<(event: { data: unknown }) => void> = [];
  private readonly closeListeners: Array<(event: { code?: number; reason?: string }) => void> = [];
  private readonly errorListeners: Array<(event: unknown) => void> = [];
  send(message: string | ArrayBuffer | ArrayBufferView): void { this.sent.push(message); }
  close(code?: number, reason?: string): void { this.closes.push({ code, reason }); }
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { code?: number; reason?: string }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: string, listener: (event: never) => void): void {
    if (type === 'message') this.messageListeners.push(listener as (event: { data: unknown }) => void);
    else if (type === 'close') this.closeListeners.push(listener as (event: { code?: number; reason?: string }) => void);
    else this.errorListeners.push(listener as (event: unknown) => void);
  }
  emitMessage(data: unknown): void { for (const listener of [...this.messageListeners]) listener({ data }); }
  emitClose(code?: number, reason?: string): void { for (const listener of [...this.closeListeners]) listener({ code, reason }); }
  emitError(): void { for (const listener of [...this.errorListeners]) listener(new Error('socket error')); }
}

class FakeSource implements UpstreamSource {
  private queue: Uint8Array[] = [];
  private initial = new Uint8Array(0);
  private waiters: Array<(value: Uint8Array | null) => void> = [];
  private ended = false;
  released = 0;
  setInitial(data: Uint8Array): void { this.initial = data; }
  push(data: Uint8Array): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(data);
    else this.queue.push(data);
  }
  end(): void {
    this.ended = true;
    while (this.waiters.length) this.waiters.shift()!(null);
  }
  drain(): Uint8Array {
    const value = this.initial;
    this.initial = new Uint8Array(0);
    return value;
  }
  async readChunk(): Promise<Uint8Array | null> {
    if (this.queue.length) return this.queue.shift()!;
    if (this.ended) return null;
    return new Promise<Uint8Array | null>((resolve) => this.waiters.push(resolve));
  }
  release(): void { this.released += 1; }
}

class FakeBridgeChannel implements BridgeChannel {
  readable: ReadableStream<Uint8Array> = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
  writes: Uint8Array[] = [];
  ends = 0;
  closes = 0;
  aborts = 0;
  writeHook?: (data: Uint8Array) => Promise<void>;
  closedCallbacks: Array<() => void> = [];
  async write(data: Uint8Array): Promise<void> {
    await this.writeHook?.(data);
    this.writes.push(data.slice());
  }
  async end(): Promise<void> { this.ends += 1; }
  async close(): Promise<void> {
    this.closes += 1;
    for (const callback of this.closedCallbacks) callback();
  }
  abort(): void { this.aborts += 1; }
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await tick();
  }
}

test('WebSocket handshake validation rejects malformed or non-GET upgrades', () => {
  const valid = () => new Request('https://preview.test/ws', { headers: {
    Upgrade: 'websocket', Connection: 'keep-alive, Upgrade', 'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': validKey, 'Sec-WebSocket-Protocol': 'chat, superchat', Origin: 'https://preview.test',
  } });
  const ok = validateWebSocketHandshake(valid());
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.handshake, { key: validKey, protocols: ['chat', 'superchat'] });

  const withHeaders = (headers: Record<string, string>, method = 'GET') => {
    const request = new Request('https://preview.test/ws', { method, headers: { ...headers } });
    return validateWebSocketHandshake(request);
  };
  const base = {
    Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': validKey,
  };
  assert.equal(withHeaders({ ...base, Upgrade: 'h2c' }).ok, false);
  assert.equal(withHeaders({ ...base, Connection: 'keep-alive' }).ok, false);
  assert.equal(withHeaders({ ...base, 'Sec-WebSocket-Version': '8' }).status, 426);
  assert.equal(withHeaders({ ...base, 'Sec-WebSocket-Key': 'bad' }).status, 400);
  assert.equal(withHeaders({ ...base, 'Sec-WebSocket-Key': 'AAAA' }).status, 400);
  assert.equal(withHeaders({ ...base, 'Sec-WebSocket-Protocol': 'chat, bad protocol' }).status, 400);
  assert.equal(withHeaders({ ...base, 'Sec-WebSocket-Protocol': 'chat, chat' }).status, 400);
  assert.equal(withHeaders({ ...base, 'Sec-WebSocket-Protocol': 'a'.repeat(129) }).status, 400);
  const post = withHeaders(base, 'POST');
  assert.equal(post.ok, false);
  if (!post.ok) assert.equal(post.status, 405);
});

test('WebSocket upgrade request headers are rewritten with the HTTP forwarding boundary', () => {
  const request = new Request('https://preview.example/app/ws', { headers: {
    Upgrade: 'websocket', Connection: 'keep-alive, Upgrade, X-Custom-Hop',
    'Sec-WebSocket-Key': validKey, 'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Protocol': 'chat, superchat', 'Sec-WebSocket-Extensions': 'permessage-deflate',
    Origin: 'https://preview.example', Referer: 'https://preview.example/app/page',
    Cookie: 'a=1; __Host-edgessh-preview=secret; CF_Authorization=access; b=2',
    'X-Preview-Token': 'leak', 'X-Forwarded-For': '1.2.3.4', 'CF-Connecting-IP': '1.2.3.4',
    'X-Account-Id': 'acct', 'X-Custom-Hop': 'drop', 'Content-Length': '12', 'Accept-Encoding': 'gzip',
  }});
  const handshake = validateWebSocketHandshake(request);
  assert.equal(handshake.ok, true);
  if (!handshake.ok) return;
  const headers = upstreamWebSocketHeaders(request, 2222, 'https://preview.example', '', handshake.handshake, 'bmV3LWtleS0xNi1ieXRlcw==');
  assert.equal(headers.get('host'), '127.0.0.1:2222');
  assert.equal(headers.get('connection'), 'Upgrade');
  assert.equal(headers.get('upgrade'), 'websocket');
  assert.equal(headers.get('sec-websocket-key'), 'bmV3LWtleS0xNi1ieXRlcw==');
  assert.equal(headers.get('sec-websocket-version'), '13');
  assert.equal(headers.get('sec-websocket-protocol'), 'chat, superchat');
  assert.equal(headers.get('sec-websocket-extensions'), null);
  assert.equal(headers.get('origin'), 'http://127.0.0.1:2222');
  assert.equal(headers.get('referer'), 'http://127.0.0.1:2222/app/page');
  assert.equal(headers.get('cookie'), 'a=1; b=2');
  assert.equal(headers.get('x-preview-token'), null);
  assert.equal(headers.get('x-forwarded-for'), null);
  assert.equal(headers.get('cf-connecting-ip'), null);
  assert.equal(headers.get('x-account-id'), null);
  assert.equal(headers.get('x-custom-hop'), null);
  assert.equal(headers.get('content-length'), null);
  assert.equal(headers.get('accept-encoding'), null);

  const trusted = new Request('https://main.test/_forward/abc/ws', { headers: {
    Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': validKey,
    Origin: 'https://main.test', Referer: 'https://main.test/_forward/abc/app',
    Cookie: 'ef_abc_sid=ok; ef_other_no=bad; __Host-edgessh-session=main',
  }});
  const trustedHandshake = validateWebSocketHandshake(trusted);
  assert.equal(trustedHandshake.ok, true);
  if (!trustedHandshake.ok) return;
  const trustedHeaders = upstreamWebSocketHeaders(trusted, 8080, 'https://main.test', '/_forward/abc', trustedHandshake.handshake, 'bmV3LWtleS0xNi1ieXRlcw==');
  assert.equal(trustedHeaders.get('cookie'), 'sid=ok');
  assert.equal(trustedHeaders.get('x-forwarded-prefix'), '/_forward/abc');
  assert.equal(trustedHeaders.get('x-forwarded-host'), 'main.test');
  assert.equal(trustedHeaders.get('x-forwarded-proto'), 'https');
  assert.equal(trustedHeaders.get('referer'), 'http://127.0.0.1:8080/app');

  const mismatched = new Request('https://preview.example/ws', { headers: {
    Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': validKey,
    Origin: 'https://evil.test',
  }});
  const mismatchedHeaders = upstreamWebSocketHeaders(mismatched, 2222, 'https://preview.example', '', { key: validKey, protocols: [] }, 'bmV3LWtleS0xNi1ieXRlcw==');
  assert.equal(mismatchedHeaders.get('origin'), null);
});

test('upstream upgrade response validates accept key, extensions and selected protocol', async () => {
  assert.equal(await computeWebSocketAccept(validKey), validAccept);
  const responseHeaders = (overrides: Record<string, string | null> = {}) => {
    const headers = new Headers({ Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Accept': validAccept });
    for (const [name, value] of Object.entries(overrides)) {
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    }
    return headers;
  };
  assert.deepEqual(await verifyWebSocketUpgradeResponse(101, responseHeaders(), validKey, []), { ok: true, protocol: null });
  assert.deepEqual(await verifyWebSocketUpgradeResponse(101, responseHeaders({ 'Sec-WebSocket-Protocol': 'chat' }), validKey, ['chat', 'other']), { ok: true, protocol: 'chat' });
  assert.equal((await verifyWebSocketUpgradeResponse(101, responseHeaders({ 'Sec-WebSocket-Protocol': 'evil' }), validKey, ['chat'])).ok, false);
  assert.equal((await verifyWebSocketUpgradeResponse(200, responseHeaders(), validKey, [])).ok, false);
  assert.equal((await verifyWebSocketUpgradeResponse(101, responseHeaders({ 'Sec-WebSocket-Accept': 'wrong' }), validKey, [])).ok, false);
  assert.equal((await verifyWebSocketUpgradeResponse(101, responseHeaders({ Upgrade: 'h2c' }), validKey, [])).ok, false);
  assert.equal((await verifyWebSocketUpgradeResponse(101, responseHeaders({ Connection: 'close' }), validKey, [])).ok, false);
  assert.equal((await verifyWebSocketUpgradeResponse(101, responseHeaders({ 'Sec-WebSocket-Extensions': 'permessage-deflate' }), validKey, [])).ok, false);
});

test('WebSocket frame encoder produces masked frames and parser decodes split, fragmented and control frames', () => {
  const masked = encodeWebSocketFrame(0x2, bytes('hi'), true);
  const [decoded] = decodeClientFrames(masked);
  assert.equal(decoded.masked, true);
  assert.equal(decoded.opcode, 0x2);
  assert.equal(decoder.decode(decoded.payload), 'hi');

  const long = new Uint8Array(70_000);
  for (let index = 0; index < long.length; index++) long[index] = index % 251;
  const encodedLong = encodeWebSocketFrame(0x2, long, false);
  const parser = new WebSocketFrameParser();
  const parsed: ReturnType<WebSocketFrameParser['push']> = [];
  for (let offset = 0; offset < encodedLong.length; offset += 997) {
    parsed.push(...parser.push(encodedLong.subarray(offset, Math.min(encodedLong.length, offset + 997))));
  }
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].type, 'binary');
  assert.deepEqual(parsed[0].type === 'binary' ? parsed[0].data : null, long);

  const fragmented = new Uint8Array([
    ...serverFrame(0x1, bytes('hel'), false),
    ...serverFrame(0x9, bytes('p')),
    ...serverFrame(0x0, bytes('lo'), true),
    ...serverFrame(0x8, Uint8Array.of(0x03, 0xe8, ...bytes('bye'))),
  ]);
  const fragParser = new WebSocketFrameParser();
  const frames: ReturnType<WebSocketFrameParser['push']> = [];
  for (const byte of fragmented) frames.push(...fragParser.push(Uint8Array.of(byte)));
  assert.deepEqual(frames.map((frame) => frame.type), ['ping', 'text', 'close']);
  assert.equal(frames[1].type === 'text' ? frames[1].data : '', 'hello');
  assert.deepEqual(frames[2], { type: 'close', code: 1000, reason: 'bye' });
});

test('WebSocket frame parser enforces protocol limits and fails before buffering oversized frames', () => {
  const expectError = (wire: Uint8Array, pattern: RegExp, parser = new WebSocketFrameParser(16)) => {
    assert.throws(() => parser.push(wire), (error: unknown) => error instanceof WebSocketProtocolError && pattern.test((error as Error).message));
  };
  expectError(serverFrame(0x1, bytes('ok')).map((_, index) => (index === 1 ? 0x80 | 2 : 0)) as Uint8Array, /masked/);
  const rsv = serverFrame(0x1, bytes('ok'));
  rsv[0] |= 0x40;
  expectError(rsv, /Reserved/);
  expectError(Uint8Array.of(0x83, 0x00), /Unknown WebSocket opcode/);
  expectError(Uint8Array.of(0x09, 0x00), /Fragmented WebSocket control/);
  expectError(Uint8Array.of(0x89, 126, 0x00, 0x7e), /control frame too large/);
  expectError(serverFrame(0x0, bytes('x')), /continuation/);
  expectError(Uint8Array.of(...serverFrame(0x1, bytes('abcdefghijklmnop'), false), ...serverFrame(0x0, bytes('x'))), /message too large/);
  const oversizedHeader = new Uint8Array(10);
  oversizedHeader[0] = 0x82;
  oversizedHeader[1] = 127;
  new DataView(oversizedHeader.buffer).setBigUint64(2, BigInt(1024 * 1024 * 1024));
  expectError(oversizedHeader, /frame too large/);
  expectError(serverFrame(0x1, Uint8Array.of(0xff, 0xfe)), /UTF-8/);
  expectError(serverFrame(0x8, Uint8Array.of(0x03, 0xed)), /close code/);
  expectError(serverFrame(0x8, Uint8Array.of(0x01)), /close frame/);
  expectError(Uint8Array.of(...serverFrame(0x1, bytes('a'), false), ...serverFrame(0x1, bytes('b'))), /Interleaved/);
});

function bridgeFixture(options: { maxMessageBytes?: number; maxPendingWriteBytes?: number; closeGraceMs?: number } = {}) {
  const client = new FakeClient();
  const channel = new FakeBridgeChannel();
  const source = new FakeSource();
  channel.closedCallbacks.push(() => source.end());
  const bridge = new WebSocketBridge({ channel, client, source, closeGraceMs: 50, ...options });
  bridge.start();
  return { bridge, client, channel, source };
}

test('bridge forwards text and binary messages in both directions with masked upstream frames', async () => {
  const { bridge, client, channel, source } = bridgeFixture();
  try {
    client.emitMessage('hello');
    client.emitMessage(new Uint8Array([1, 2, 3]).buffer);
    await waitFor(() => channel.writes.length === 2);
    const [first] = decodeClientFrames(channel.writes[0]);
    const [second] = decodeClientFrames(channel.writes[1]);
    assert.equal(first.opcode, 0x1);
    assert.equal(first.masked, true);
    assert.equal(decoder.decode(first.payload), 'hello');
    assert.equal(second.opcode, 0x2);
    assert.deepEqual(second.payload, Uint8Array.of(1, 2, 3));

    source.push(new Uint8Array([
      ...serverFrame(0x1, bytes('world')),
      ...serverFrame(0x2, Uint8Array.of(9, 8)),
      ...serverFrame(0x9, bytes('ping')),
      ...serverFrame(0xa, bytes('pong')),
    ]));
    await waitFor(() => client.sent.length === 2 && channel.writes.length === 3);
    assert.equal(client.sent[0], 'world');
    assert.deepEqual(client.sent[1], Uint8Array.of(9, 8));
    const pong = decodeClientFrames(channel.writes[2])[0];
    assert.equal(pong.opcode, 0xa);
    assert.equal(pong.masked, true);
    assert.equal(decoder.decode(pong.payload), 'ping');
    assert.equal(client.closes.length, 0);
  } finally {
    bridge.terminate(1000, 'test done');
    await bridge.closed;
  }
});

test('bridge handles initial leftover frames and fragmented byte-split upstream frames', async () => {
  const client = new FakeClient();
  const channel = new FakeBridgeChannel();
  const source = new FakeSource();
  source.setInitial(serverFrame(0x1, bytes('first')));
  const bridge = new WebSocketBridge({ channel, client, source, closeGraceMs: 50 });
  bridge.start();
  try {
    await waitFor(() => client.sent.length === 1);
    assert.equal(client.sent[0], 'first');
    const fragmented = new Uint8Array([
      ...serverFrame(0x1, bytes('he'), false),
      ...serverFrame(0x0, bytes('llo'), true),
    ]);
    for (const byte of fragmented) source.push(Uint8Array.of(byte));
    await waitFor(() => client.sent.length === 2);
    assert.equal(client.sent[1], 'hello');
  } finally {
    bridge.terminate(1000, 'done');
    await bridge.closed;
  }
});

test('bridge propagates upstream close frames and echoes the close handshake', async () => {
  const { bridge, client, channel, source } = bridgeFixture();
  source.push(serverFrame(0x8, Uint8Array.of(0x03, 0xe9, ...bytes('bye'))));
  await waitFor(() => client.closes.length === 1 && channel.closes > 0);
  assert.deepEqual(client.closes[0], { code: 1001, reason: 'bye' });
  const closeFrame = decodeClientFrames(channel.writes[0])[0];
  assert.equal(closeFrame.opcode, 0x8);
  assert.equal(closeFrame.masked, true);
  assert.deepEqual(closeDetails(closeFrame.payload), { code: 1001, reason: 'bye' });
  assert.equal(channel.ends, 1);
  await bridge.closed;
});

test('bridge propagates client close, ends upstream write side and times out the close handshake', async () => {
  const first = bridgeFixture({ closeGraceMs: 20 });
  first.client.emitClose(1000, 'client done');
  await waitFor(() => first.channel.writes.length === 1);
  const closeFrame = decodeClientFrames(first.channel.writes[0])[0];
  assert.equal(closeFrame.opcode, 0x8);
  assert.deepEqual(closeDetails(closeFrame.payload), { code: 1000, reason: 'client done' });
  assert.equal(first.channel.ends, 1);
  assert.equal(first.channel.closes, 0);
  await first.bridge.closed;
  assert.equal(first.channel.closes, 1);

  const second = bridgeFixture({ closeGraceMs: 100 });
  second.client.emitClose(1006, '');
  await waitFor(() => second.channel.writes.length === 1);
  const abnormal = decodeClientFrames(second.channel.writes[0])[0];
  assert.deepEqual(closeDetails(abnormal.payload), { code: 1001, reason: '' });
  second.source.push(serverFrame(0x8, Uint8Array.of(0x03, 0xe8)));
  await second.bridge.closed;
  assert.equal(second.channel.writes.length, 1);
});

test('bridge closes the client when upstream ends abruptly or sends invalid frames', async () => {
  const abrupt = bridgeFixture();
  abrupt.source.end();
  await waitFor(() => abrupt.client.closes.length === 1 && abrupt.channel.closes > 0);
  assert.equal(abrupt.client.closes[0].code, 1011);
  await abrupt.bridge.closed;

  const invalid = bridgeFixture();
  invalid.source.push(serverFrame(0x1, bytes('x')).map((_, index) => (index === 1 ? 0x81 : 0)) as Uint8Array);
  await waitFor(() => invalid.client.closes.length === 1 && invalid.channel.closes > 0);
  assert.equal(invalid.client.closes[0].code, 1002);
  await invalid.bridge.closed;
});

test('bridge enforces bounded client write queue and message size limits', async () => {
  let releaseWrite!: () => void;
  const blocked = new Promise<void>((resolve) => { releaseWrite = resolve; });
  const { bridge, client, channel, source } = bridgeFixture({ maxPendingWriteBytes: 40, maxMessageBytes: 20 });
  channel.writeHook = async () => { await blocked; };
  try {
    client.emitMessage('a'.repeat(10)); // frame = 2 + 4 + 10 = 16 bytes
    await tick();
    client.emitMessage('b'.repeat(10)); // 16 -> 32 <= 40
    client.emitMessage('c'.repeat(10)); // 48 > 40 -> close 1009
    await waitFor(() => client.closes.length === 1);
    assert.equal(client.closes[0].code, 1009);
    releaseWrite();
    await bridge.closed;
    assert.equal(decodeClientFrames(channel.writes[0]).length, 1);
    assert.equal(decoder.decode(decodeClientFrames(channel.writes[0])[0].payload), 'a'.repeat(10));
    assert.equal(channel.writes.some((write) => decoder.decode(decodeClientFrames(write)[0].payload) === 'c'.repeat(10)), false);
  } finally {
    bridge.terminate();
    releaseWrite();
    await bridge.closed;
    source.end();
  }

  const oversized = bridgeFixture({ maxMessageBytes: 8 });
  oversized.client.emitMessage('123456789');
  await waitFor(() => oversized.client.closes.length === 1 && oversized.channel.closes > 0);
  assert.equal(oversized.client.closes[0].code, 1009);
  await oversized.bridge.closed;

  const upstreamTooLarge = bridgeFixture({ maxMessageBytes: 8 });
  upstreamTooLarge.source.push(serverFrame(0x1, bytes('123456789')));
  await waitFor(() => upstreamTooLarge.client.closes.length === 1 && upstreamTooLarge.channel.closes > 0);
  assert.equal(upstreamTooLarge.client.closes[0].code, 1002);
  await upstreamTooLarge.bridge.closed;
});

test('bridge terminate closes both ends and releases resources', async () => {
  const { bridge, client, channel, source } = bridgeFixture();
  bridge.terminate(1001, 'grant ended');
  await waitFor(() => channel.closes > 0);
  assert.deepEqual(client.closes[0], { code: 1001, reason: 'grant ended' });
  const closeFrame = decodeClientFrames(channel.writes[0])[0];
  assert.equal(closeFrame.opcode, 0x8);
  assert.deepEqual(closeDetails(closeFrame.payload), { code: 1001, reason: 'grant ended' });
  await bridge.closed;
  await waitFor(() => source.released === 1);
  assert.equal(source.released, 1);
  assert.equal(channel.ends, 1);
});

const wsHeaders = (origin = 'https://preview.other.test', extra: Record<string, string> = {}) => ({
  Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': validKey,
  Origin: origin, ...extra,
});

async function isolatedState(opened: { count: number }) {
  const session = {
    isForwardReady: () => true,
    openForward: async (_port: number, _host?: string, options?: unknown) => {
      if (!options) return { close: async () => undefined };
      opened.count += 1;
      throw new Error('upstream unavailable');
    },
    close: () => undefined,
  };
  const state = new ForwardingState();
  const created = await state.create(session as never, 8080, 'https://preview.other.test', sessionId, 'isolated');
  const capability = parseCapability(new URL((await created.json() as { url: string }).url).hash.slice(1));
  assert.ok(capability);
  const launched = await state.preview(new Request('https://internal/preview-launch', {
    method: 'POST', headers: { 'x-preview-origin': 'https://preview.other.test', 'x-preview-token': capability.token },
  }));
  const token = (await launched.json() as { token: string }).token;
  const request = (headers: Record<string, string>, method = 'GET') => new Request('https://internal/preview-http', {
    method, headers: {
      'x-preview-origin': 'https://preview.other.test', 'x-preview-token': token, 'x-preview-path': '/ws', ...headers,
    },
  });
  return { state, request, token };
}

test('isolated WebSocket upgrades require origin, valid handshake and reject CONNECT/other upgrades', async () => {
  const opened = { count: 0 };
  const { state, request, token } = await isolatedState(opened);
  try {
    assert.equal((await state.preview(request({ ...wsHeaders(), Origin: 'https://evil.test' }))).status, 403);
    assert.equal((await state.preview(request({ ...wsHeaders(), Origin: '' }))).status, 403);
    assert.equal((await state.preview(request({ ...wsHeaders(), 'Sec-Fetch-Site': 'cross-site' }))).status, 403);
    assert.equal((await state.preview(request({ ...wsHeaders(), Upgrade: 'h2c' }))).status, 405);
    assert.equal((await state.preview(request({ ...wsHeaders(), 'Sec-WebSocket-Version': '8' }))).status, 426);
    assert.equal((await state.preview(request({ ...wsHeaders(), 'Sec-WebSocket-Key': 'bad' }))).status, 400);
    assert.equal((await state.preview(request(wsHeaders(), 'POST'))).status, 405);
    assert.equal((await state.preview(request({ 'Service-Worker': 'script' }))).status, 403);
    const connect = { method: 'CONNECT', url: 'https://internal/preview-http', headers: new Headers({
      'x-preview-origin': 'https://preview.other.test',
      'x-preview-token': token,
    }) } as unknown as Request;
    assert.equal((await state.preview(connect)).status, 405);
    assert.equal(opened.count, 0);
    // 合法升级通过全部校验后才会打开 SSH 通道；上游失败映射为 502。
    assert.equal((await state.preview(request(wsHeaders()))).status, 502);
    assert.equal(opened.count, 1);
  } finally { state.clear(); }
});

test('trusted WebSocket upgrades validate origin strictly and reject unauthorized upgrades', async () => {
  const opened = { count: 0 };
  const session = {
    isForwardReady: () => true,
    openForward: async (_port: number, _host?: string, options?: unknown) => {
      if (!options) return { close: async () => undefined };
      opened.count += 1;
      throw new Error('upstream unavailable');
    },
    close: () => undefined,
  };
  const state = new ForwardingState();
  await state.create(session as never, 8080, 'https://main.test', sessionId, 'trusted');
  const request = (headers: Record<string, string>) => new Request('https://main.test/_forward/ws', {
    headers: { 'x-preview-origin': 'https://main.test', 'x-preview-path': '/ws', ...headers },
  });
  try {
    assert.equal((await state.trusted(request(wsHeaders('https://main.test')))).status, 502);
    assert.equal(opened.count, 1);
    assert.equal((await state.trusted(request(wsHeaders('https://evil.test')))).status, 403);
    assert.equal((await state.trusted(request({ ...wsHeaders('https://main.test'), Upgrade: 'h2c' }))).status, 405);
    assert.equal((await state.trusted(request({ 'x-preview-path': '/__edgessh/x', ...wsHeaders('https://main.test') }))).status, 400);
    assert.equal((await state.trusted(request({ ...wsHeaders('https://main.test'), 'x-preview-path': '/bad path' }))).status, 400);
    assert.equal(opened.count, 1);
  } finally { state.clear(); }
});
