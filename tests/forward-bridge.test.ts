import test from 'node:test';
import assert from 'node:assert/strict';
import { ForwardBridge, FORWARD_BRIDGE_MAX_CHANNELS, FORWARD_BRIDGE_WINDOW_BYTES } from '../src/backend/forward-bridge.ts';
import { ForwardChannel } from '../src/forwarding/channel.ts';
import type { ForwardChannelOptions } from '../src/forwarding/channel.ts';
import { SSH_MSG_CHANNEL_CLOSE, SSH_MSG_CHANNEL_EOF, SSH_MSG_CHANNEL_OPEN_CONFIRMATION } from '../src/types.ts';

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

interface FakeForward {
  readable: ReadableStream<Uint8Array>;
  writes: Uint8Array[];
  ends: number;
  closed: boolean;
  push(data: Uint8Array): void;
  closeReadable(): void;
  write(data: Uint8Array): Promise<void>;
  end(): Promise<void>;
  close(): Promise<void>;
}

function fakeForward(onWrite?: (data: Uint8Array) => Promise<void>): FakeForward {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const forward: FakeForward = {
    readable, writes: [], ends: 0, closed: false,
    push(data) { controller.enqueue(data); },
    closeReadable() { try { controller.close(); } catch { /* already closed */ } },
    async write(data) { await onWrite?.(data); forward.writes.push(Uint8Array.from(data)); },
    async end() { forward.ends++; },
    async close() { forward.closed = true; forward.closeReadable(); },
  };
  return forward;
}

interface OpenCall {
  port: number;
  host: string;
  options: ForwardChannelOptions;
  forward: FakeForward;
}

function fakeHost(setup?: (call: OpenCall) => Promise<FakeForward> | FakeForward) {
  let ready = true;
  let canSend = true;
  const opens: OpenCall[] = [];
  const json: Record<string, unknown>[] = [];
  const binary: Uint8Array[] = [];
  return {
    opens, json, binary,
    setReady(value: boolean) { ready = value; },
    setCanSend(value: boolean) { canSend = value; },
    isReady: () => ready,
    canSend: () => canSend,
    sendJson: (value: unknown) => { json.push(value as Record<string, unknown>); },
    sendBinary: (frame: Uint8Array) => { binary.push(Uint8Array.from(frame)); },
    async openForward(port: number, host: string, options: ForwardChannelOptions = {}) {
      const call = { port, host, options, forward: fakeForward() } as OpenCall;
      opens.push(call);
      if (setup) call.forward = await setup(call);
      return call.forward as unknown as ForwardChannel;
    },
  };
}

function frame(id: number, data: Uint8Array): Uint8Array {
  const result = new Uint8Array(4 + data.length);
  new DataView(result.buffer).setUint32(0, id);
  result.set(data, 4);
  return result;
}

function decode(frameBytes: Uint8Array): { id: number; data: Uint8Array } {
  return {
    id: new DataView(frameBytes.buffer, frameBytes.byteOffset, frameBytes.byteLength).getUint32(0),
    data: frameBytes.slice(4),
  };
}

test('ForwardBridge opens a channel and streams server data within the 256 KiB acknowledgement window', async () => {
  const host = fakeHost();
  const bridge = new ForwardBridge(host);
  await bridge.handleMessage({ type: 'forward_open', id: 7, host: 'db.example.com', port: 5432 });
  assert.equal(host.opens.length, 1);
  assert.equal(host.opens[0].host, 'db.example.com');
  assert.equal(host.opens[0].port, 5432);
  assert.equal(host.opens[0].options.openTimeoutMs, 15_000);
  assert.equal(host.opens[0].options.idleTimeoutMs, 0);
  assert.deepEqual(host.json.at(-1), { type: 'forward_open_ok', id: 7, creditBytes: FORWARD_BRIDGE_WINDOW_BYTES });

  const payload = new Uint8Array(300 * 1024);
  for (let index = 0; index < payload.length; index++) payload[index] = index % 251;
  host.opens[0].forward.push(payload);
  await tick();
  assert.equal(host.binary.length, 4);
  const first = host.binary.map(decode);
  assert.ok(first.every((item) => item.id === 7 && item.data.length <= 64 * 1024));
  assert.equal(first.reduce((sum, item) => sum + item.data.length, 0), FORWARD_BRIDGE_WINDOW_BYTES);
  assert.deepEqual(Buffer.concat(first.map((item) => Buffer.from(item.data))), Buffer.from(payload.subarray(0, FORWARD_BRIDGE_WINDOW_BYTES)));

  await bridge.handleMessage({ type: 'forward_ack', id: 7, bytes: FORWARD_BRIDGE_WINDOW_BYTES });
  await tick();
  assert.equal(host.binary.length, 5);
  assert.equal(decode(host.binary[4]).data.length, payload.length - FORWARD_BRIDGE_WINDOW_BYTES);
  await bridge.handleMessage({ type: 'forward_ack', id: 7, bytes: payload.length });
  await tick();
  assert.equal(host.binary.length, 5);

  host.opens[0].options.onRemoteEof?.();
  assert.deepEqual(host.json.at(-1), { type: 'forward_eof', id: 7 });
  host.opens[0].forward.closeReadable();
  host.opens[0].options.onRemoteClose?.();
  assert.deepEqual(host.json.at(-1), { type: 'forward_close', id: 7 });
  await tick();
  await bridge.handleMessage({ type: 'forward_open', id: 7, host: 'example.com', port: 80 });
  assert.deepEqual(host.json.at(-1), { type: 'forward_open_ok', id: 7, creditBytes: FORWARD_BRIDGE_WINDOW_BYTES });
});

test('ForwardBridge forwards client binary data, returns credits, and enforces the receive window and chunk size', async () => {
  const released: (() => void)[] = [];
  const host = fakeHost(() => fakeForward(() => new Promise<void>((resolve) => { released.push(resolve); })));
  const bridge = new ForwardBridge(host);
  await bridge.handleMessage({ type: 'forward_open', id: 1, host: '127.0.0.1', port: 80 });
  const first = new Uint8Array(64 * 1024).fill(0x11);
  const firstWrite = bridge.handleBinary(frame(1, first));
  assert.equal(host.opens[0].forward.writes.length, 0);
  await tick();
  released.shift()!();
  await firstWrite;
  assert.deepEqual(host.opens[0].forward.writes[0], first);
  assert.deepEqual(host.json.at(-1), { type: 'forward_credit', id: 1, bytes: first.length });

  const fill = new Uint8Array(64 * 1024).fill(0x22);
  const pending = [1, 2, 3, 4].map(() => bridge.handleBinary(frame(1, fill)));
  await bridge.handleBinary(frame(1, new Uint8Array([1])));
  await tick();
  assert.deepEqual(host.json.at(-1), { type: 'forward_error', id: 1, message: 'Forwarding data exceeds the receive window' });
  assert.equal(host.opens[0].forward.closed, true);
  while (released.length) released.shift()!();
  await Promise.all(pending);

  const host2 = fakeHost();
  const bridge2 = new ForwardBridge(host2);
  await bridge2.handleMessage({ type: 'forward_open', id: 2, host: '127.0.0.1', port: 80 });
  await assert.rejects(bridge2.handleBinary(frame(2, new Uint8Array(64 * 1024 + 1))), /exceeds 64 KiB/);
  await bridge2.handleBinary(frame(2, new Uint8Array(0)));
  assert.deepEqual(host2.json.at(-1), { type: 'forward_open_ok', id: 2, creditBytes: FORWARD_BRIDGE_WINDOW_BYTES });
});

test('ForwardBridge reports write errors and invalid acknowledgements, and validates control frames', async () => {
  const host = fakeHost(() => fakeForward(async () => { throw new Error('ssh window rejected write'); }));
  const bridge = new ForwardBridge(host);
  await bridge.handleMessage({ type: 'forward_open', id: 3, host: 'example.com', port: 22 });
  await bridge.handleBinary(frame(3, new Uint8Array([1, 2, 3])));
  assert.deepEqual(host.json.at(-1), { type: 'forward_error', id: 3, message: 'ssh window rejected write' });
  assert.equal(host.opens[0].forward.closed, true);

  const host2 = fakeHost();
  const bridge2 = new ForwardBridge(host2);
  await bridge2.handleMessage({ type: 'forward_open', id: 4, host: 'example.com', port: 22 });
  await bridge2.handleMessage({ type: 'forward_ack', id: 4, bytes: 1 });
  assert.deepEqual(host2.json.at(-1), { type: 'forward_error', id: 4, message: 'Invalid forwarding acknowledgement' });

  await assert.rejects(bridge2.handleMessage({ type: 'forward_open', id: 0, host: 'example.com', port: 22 }), /Invalid forwarding channel id/);
  await assert.rejects(bridge2.handleMessage({ type: 'forward_open', id: 5, host: 'bad host', port: 22 }), /Invalid forwarding target/);
  await assert.rejects(bridge2.handleMessage({ type: 'forward_open', id: 5, host: 'example.com', port: 0 }), /Invalid forwarding target/);
  await assert.rejects(bridge2.handleBinary(new Uint8Array([1, 2])), /Invalid forwarding data frame/);
  assert.equal(await bridge2.handleMessage({ type: 'not_forward' }), false);
});

test('ForwardBridge caps active channels at 24, rejects duplicate ids, and frees closed channels', async () => {
  const host = fakeHost();
  const bridge = new ForwardBridge(host);
  for (let id = 1; id <= FORWARD_BRIDGE_MAX_CHANNELS; id++) {
    await bridge.handleMessage({ type: 'forward_open', id, host: '127.0.0.1', port: 1000 + id });
  }
  assert.equal(host.opens.length, FORWARD_BRIDGE_MAX_CHANNELS);
  await bridge.handleMessage({ type: 'forward_open', id: 99, host: '127.0.0.1', port: 2000 });
  assert.deepEqual(host.json.at(-1), { type: 'forward_open_error', id: 99, message: 'Too many forwarding channels (max 24)' });
  await bridge.handleMessage({ type: 'forward_open', id: 1, host: '127.0.0.1', port: 2000 });
  assert.deepEqual(host.json.at(-1), { type: 'forward_open_error', id: 1, message: 'Forwarding channel id is already active' });

  await bridge.handleMessage({ type: 'forward_close', id: 1 });
  assert.equal(host.opens[0].forward.closed, true);
  await bridge.handleMessage({ type: 'forward_open', id: 99, host: '127.0.0.1', port: 2000 });
  assert.deepEqual(host.json.at(-1), { type: 'forward_open_ok', id: 99, creditBytes: FORWARD_BRIDGE_WINDOW_BYTES });
});

test('ForwardBridge handles open failures, end, close, and dispose without leaking readers', async () => {
  const host = fakeHost();
  let rejectNext = true;
  const originalOpen = host.openForward;
  host.openForward = async (port: number, hostName: string, options?: ForwardChannelOptions) => {
    if (rejectNext) { rejectNext = false; throw new Error('remote refused port'); }
    return originalOpen(port, hostName, options);
  };
  const bridge = new ForwardBridge(host);
  host.setReady(false);
  await bridge.handleMessage({ type: 'forward_open', id: 1, host: 'example.com', port: 80 });
  assert.deepEqual(host.json.at(-1), { type: 'forward_open_error', id: 1, message: 'Forwarding SSH connection is not ready' });
  host.setReady(true);
  await bridge.handleMessage({ type: 'forward_open', id: 1, host: 'example.com', port: 80 });
  assert.deepEqual(host.json.at(-1), { type: 'forward_open_error', id: 1, message: 'remote refused port' });
  assert.equal(host.opens.length, 0);

  await bridge.handleMessage({ type: 'forward_open', id: 2, host: 'example.com', port: 80 });
  await bridge.handleMessage({ type: 'forward_eof', id: 2 });
  await bridge.handleMessage({ type: 'forward_eof', id: 2 });
  assert.equal(host.opens[0].forward.ends, 1);
  await bridge.handleMessage({ type: 'forward_close', id: 2 });
  assert.equal(host.opens[0].forward.closed, true);

  await bridge.handleMessage({ type: 'forward_open', id: 3, host: 'example.com', port: 80 });
  bridge.dispose();
  assert.equal(host.opens[1].forward.writes.length, 0);
  await bridge.handleMessage({ type: 'forward_open', id: 4, host: 'example.com', port: 80 });
  assert.deepEqual(host.json.at(-1), { type: 'forward_open_error', id: 4, message: 'Forwarding SSH connection is not ready' });
  await tick();
});

test('ForwardChannel sends EOF on local end and emits remote EOF/close callbacks', async () => {
  const sent: Uint8Array[] = [];
  let removed = 0;
  const events: string[] = [];
  const channel = new ForwardChannel({
    send: async (payload) => { sent.push(payload.slice()); },
    data: async () => undefined,
    remove: () => { removed++; },
  }, {
    onRemoteEof: () => events.push('eof'),
    onRemoteClose: () => events.push('close'),
  });
  const openRequest = channel.channel.buildOpenDirectTCPIP(9, 'example.com', 80);
  assert.equal(openRequest.length > 0, true);
  const confirmation = new Uint8Array(17);
  confirmation[0] = SSH_MSG_CHANNEL_OPEN_CONFIRMATION;
  new DataView(confirmation.buffer).setUint32(1, 9);
  new DataView(confirmation.buffer).setUint32(5, 41);
  new DataView(confirmation.buffer).setUint32(9, 128 * 1024);
  new DataView(confirmation.buffer).setUint32(13, 32 * 1024);
  await channel.handle(SSH_MSG_CHANNEL_OPEN_CONFIRMATION, confirmation);
  await channel.opened;
  const eof = new Uint8Array(5);
  eof[0] = SSH_MSG_CHANNEL_EOF;
  new DataView(eof.buffer).setUint32(1, 9);
  await channel.handle(SSH_MSG_CHANNEL_EOF, eof);
  assert.deepEqual(events, ['eof']);
  await channel.end();
  assert.equal(sent.at(-1)?.[0], SSH_MSG_CHANNEL_EOF);
  await channel.end();
  assert.equal(sent.filter((payload) => payload[0] === SSH_MSG_CHANNEL_EOF).length, 1);
  const close = new Uint8Array(5);
  close[0] = SSH_MSG_CHANNEL_CLOSE;
  new DataView(close.buffer).setUint32(1, 9);
  await channel.handle(SSH_MSG_CHANNEL_CLOSE, close);
  assert.deepEqual(events, ['eof', 'close']);
  assert.equal(removed, 1);
  assert.equal(sent.at(-1)?.[0], SSH_MSG_CHANNEL_CLOSE);
});
