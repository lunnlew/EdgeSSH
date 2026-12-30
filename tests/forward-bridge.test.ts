import test from 'node:test';
import assert from 'node:assert/strict';
import { ForwardBridge, FORWARD_BRIDGE_MAX_CHANNELS, FORWARD_BRIDGE_WINDOW_BYTES, REVERSE_FORWARD_ID_BASE, isLoopbackOrIntranetHost } from '../src/backend/forward-bridge.ts';
import { ForwardChannel } from '../src/forwarding/channel.ts';
import type { ForwardChannelOptions } from '../src/forwarding/channel.ts';
import {
  SSH_MSG_CHANNEL_CLOSE, SSH_MSG_CHANNEL_EOF, SSH_MSG_CHANNEL_OPEN_CONFIRMATION,
  SSH_MSG_REQUEST_FAILURE, SSH_MSG_REQUEST_SUCCESS, SSH_OPEN_ADMINISTRATIVELY_PROHIBITED, SSH_OPEN_RESOURCE_SHORTAGE,
} from '../src/types.ts';
import { encodeString, encodeUint32, readSSHString } from '../src/ssh/utils.ts';
import { buildTCPIPForwardRequestPayload, parseChannelOpenHeader, parseForwardedTCPIPOpenPayload } from '../src/ssh/channel-wire.ts';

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
  const encrypted: Uint8Array[] = [];
  const registered: number[] = [];
  const unregistered: number[] = [];
  const forwards = new Map<number, ForwardChannel>();
  const globalRequests: { payload: Uint8Array }[] = [];
  let nextGlobalResult: { success: boolean; payload?: Uint8Array } | null = null;
  const channelWrites: Buffer[] = [];
  return {
    opens, json, binary, encrypted, registered, unregistered, forwards, globalRequests, channelWrites,
    setReady(value: boolean) { ready = value; },
    setCanSend(value: boolean) { canSend = value; },
    /** 预置下一次 sendGlobalRequest 的回复（默认 success）。 */
    setGlobalResult(success: boolean, payload?: Uint8Array) { nextGlobalResult = { success, payload }; },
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
    sendEncrypted: async (payload: Uint8Array) => { encrypted.push(Uint8Array.from(payload)); },
    sendChannelData: async (_channel: unknown, chunk: { source: Uint8Array; sourceOffset: number; bytesConsumed: number }) => {
      channelWrites.push(Buffer.from(chunk.source.subarray(chunk.sourceOffset, chunk.sourceOffset + chunk.bytesConsumed)));
    },
    async sendGlobalRequest(payload: Uint8Array) {
      globalRequests.push({ payload: Uint8Array.from(payload) });
      const result = nextGlobalResult ?? { success: true };
      nextGlobalResult = null;
      return { success: result.success, payload: result.payload ?? new Uint8Array(0) };
    },
    registerForward: (id: number, channel: ForwardChannel) => { registered.push(id); forwards.set(id, channel); },
    unregisterForward: (id: number) => { unregistered.push(id); forwards.delete(id); },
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

/** 构造服务器打开 forwarded-tcpip 的 CHANNEL_OPEN 报文（RFC 4254 section 7.2）。 */
function forwardedOpenPayload(
  senderChannelID: number,
  connectedAddress: string,
  connectedPort: number,
  originatorAddress: string,
  originatorPort: number,
): Uint8Array {
  const name = encodeString('forwarded-tcpip');
  const connected = encodeString(connectedAddress);
  const originator = encodeString(originatorAddress);
  const payload = new Uint8Array(1 + name.length + 12 + connected.length + 4 + originator.length + 4);
  payload[0] = 90;
  let offset = 1;
  payload.set(name, offset); offset += name.length;
  for (const value of [senderChannelID, 2 * 1024 * 1024, 32 * 1024]) {
    new DataView(payload.buffer).setUint32(offset, value); offset += 4;
  }
  payload.set(connected, offset); offset += connected.length;
  new DataView(payload.buffer).setUint32(offset, connectedPort); offset += 4;
  payload.set(originator, offset); offset += originator.length;
  new DataView(payload.buffer).setUint32(offset, originatorPort);
  return payload;
}

test('ForwardBridge binds tcpip-forward ports and reports the assigned dynamic port', async () => {
  const host = fakeHost();
  const bridge = new ForwardBridge(host);
  await bridge.handleMessage({ type: 'remote_forward_bind', id: 3, bindHost: '127.0.0.1', bindPort: 8080, host: '127.0.0.1', port: 80 });
  assert.equal(host.globalRequests.length, 1);
  // 报文必须是完整的 GLOBAL_REQUEST：类型 + 名称 + want-reply + 地址 + 端口。
  assert.deepEqual(host.globalRequests[0].payload, buildTCPIPForwardRequestPayload('127.0.0.1', 8080));
  assert.equal(host.globalRequests[0].payload[0], 80);
  assert.equal(readSSHString(host.globalRequests[0].payload, 1).value, 'tcpip-forward');
  assert.deepEqual(host.json.at(-1), { type: 'remote_forward_bind_ok', id: 3, bindHost: '127.0.0.1', bindPort: 8080, host: '127.0.0.1', port: 80 });

  // 端口 0：REQUEST_SUCCESS 附带服务端分配的端口（uint32）。
  const success = new Uint8Array(5);
  success[0] = SSH_MSG_REQUEST_SUCCESS;
  new DataView(success.buffer).setUint32(1, 2311);
  host.setGlobalResult(true, success);
  await bridge.handleMessage({ type: 'remote_forward_bind', id: 4, bindPort: 0, host: '10.0.0.5', port: 5432 });
  assert.deepEqual(host.globalRequests.at(-1)?.payload, buildTCPIPForwardRequestPayload('127.0.0.1', 0));
  assert.deepEqual(host.json.at(-1), { type: 'remote_forward_bind_ok', id: 4, bindHost: '127.0.0.1', bindPort: 2311, host: '10.0.0.5', port: 5432 });

  // 服务端拒绝（AllowTcpForwarding no / 端口占用 / PermitListen）→ bind_error，非致命。
  host.setGlobalResult(false);
  await bridge.handleMessage({ type: 'remote_forward_bind', id: 5, bindPort: 8081, host: '127.0.0.1', port: 80 });
  assert.deepEqual(host.json.at(-1), {
    type: 'remote_forward_bind_error', id: 5,
    message: 'The SSH server rejected the remote forwarding request (AllowTcpForwarding/GatewayPorts/PermitListen)',
  });

  // 未就绪会话同样以 bind_error 拒绝。
  host.setReady(false);
  await bridge.handleMessage({ type: 'remote_forward_bind', id: 6, bindPort: 8081, host: '127.0.0.1', port: 80 });
  assert.deepEqual(host.json.at(-1), { type: 'remote_forward_bind_error', id: 6, message: 'Forwarding SSH connection is not ready' });
  host.setReady(true);

  // 参数错误使会话失败（与 forward_open 一致）。
  await assert.rejects(bridge.handleMessage({ type: 'remote_forward_bind', id: 0, bindPort: 80, host: '127.0.0.1', port: 80 }), /Invalid remote forwarding bind id/);
  await assert.rejects(bridge.handleMessage({ type: 'remote_forward_bind', id: 6, bindPort: 70000, host: '127.0.0.1', port: 80 }), /Invalid remote forwarding bind port/);
  await assert.rejects(bridge.handleMessage({ type: 'remote_forward_bind', id: 6, bindPort: 80, bindHost: '10.0.0.1', host: '127.0.0.1', port: 80 }), /Invalid remote forwarding bind address/);
  await assert.rejects(bridge.handleMessage({ type: 'remote_forward_bind', id: 6, bindPort: 80, host: 'example.com', port: 80 }), /Invalid remote forwarding target/);
  await assert.rejects(bridge.handleMessage({ type: 'remote_forward_bind', id: 6, bindPort: 80, host: '8.8.8.8', port: 53 }), /Invalid remote forwarding target/);

  // cancel-tcpip-forward：成功后发送 unbind_ok。
  await bridge.handleMessage({ type: 'remote_forward_unbind', id: 3, bindHost: '127.0.0.1', bindPort: 8080 });
  assert.deepEqual(host.globalRequests.at(-1)?.payload, buildCancelBody('127.0.0.1', 8080));
  assert.deepEqual(host.json.at(-1), { type: 'remote_forward_unbind_ok', id: 3 });
  host.setGlobalResult(false);
  await bridge.handleMessage({ type: 'remote_forward_unbind', id: 4, bindHost: '127.0.0.1', bindPort: 2311 });
  assert.deepEqual(host.json.at(-1), { type: 'remote_forward_unbind_error', id: 4, message: 'The SSH server rejected the remote forwarding cancel request' });
});

function buildCancelBody(bindAddress: string, port: number): Uint8Array {
  // cancel-tcpip-forward 与 tcpip-forward 仅请求名不同；这里手工构造以校验报文。
  const name = encodeString('cancel-tcpip-forward');
  const address = encodeString(bindAddress);
  const payload = new Uint8Array(1 + name.length + 1 + address.length + 4);
  payload[0] = 80;
  payload.set(name, 1);
  payload[1 + name.length] = 1;
  payload.set(address, 1 + name.length + 1);
  new DataView(payload.buffer).setUint32(1 + name.length + 1 + address.length, port);
  return payload;
}

test('ForwardBridge accepts forwarded-tcpip channels and bridges data in both directions', async () => {
  const host = fakeHost();
  const bridge = new ForwardBridge(host);
  await bridge.handleMessage({ type: 'remote_forward_bind', id: 1, bindPort: 8080, host: '127.0.0.1', port: 80 });
  const openPayload = forwardedOpenPayload(77, '127.0.0.1', 8080, '198.51.100.7', 4444);
  await bridge.handleForwardedOpen(openPayload);
  const reverseId = REVERSE_FORWARD_ID_BASE;
  assert.deepEqual(host.registered, [reverseId]);
  assert.deepEqual(parseChannelOpenHeader(openPayload), { name: 'forwarded-tcpip', senderChannelID: 77 });
  assert.deepEqual(parseForwardedTCPIPOpenPayload(openPayload), {
    senderChannelID: 77, initialWindow: 2 * 1024 * 1024, maxPacketSize: 32 * 1024,
    connectedAddress: '127.0.0.1', connectedPort: 8080, originatorAddress: '198.51.100.7', originatorPort: 4444,
  });
  // OPEN_CONFIRMATION：recipient=服务端通道号，sender=本端高段通道号，窗口/包长为默认值。
  const confirmation = host.encrypted[0];
  assert.equal(confirmation[0], SSH_MSG_CHANNEL_OPEN_CONFIRMATION);
  assert.deepEqual([...confirmation.subarray(1, 5)], [...encodeUint32(77)]);
  assert.deepEqual([...confirmation.subarray(5, 9)], [...encodeUint32(reverseId)]);
  assert.deepEqual([...confirmation.subarray(9, 13)], [...encodeUint32(2 * 1024 * 1024)]);
  assert.deepEqual([...confirmation.subarray(13, 17)], [...encodeUint32(32 * 1024)]);
  assert.deepEqual(host.json.at(-1), {
    type: 'remote_forward_open', id: reverseId, host: '127.0.0.1', port: 80,
    bindHost: '127.0.0.1', bindPort: 8080, originatorHost: '198.51.100.7', originatorPort: 4444,
    creditBytes: FORWARD_BRIDGE_WINDOW_BYTES,
  });

  // SSH → CLI 方向：数据进通道后被泵为带通道号的二进制帧。
  const forward = host.forwards.get(reverseId)!;
  const data = new Uint8Array(13);
  data[0] = 94; // SSH_MSG_CHANNEL_DATA
  new DataView(data.buffer).setUint32(1, reverseId);
  new DataView(data.buffer).setUint32(5, 4);
  data.set(Buffer.from('ping'), 9);
  await forward.handle(94, data);
  await tick();
  assert.equal(host.binary.length, 1);
  assert.deepEqual([...host.binary[0].subarray(0, 4)], [...encodeUint32(reverseId)]);
  assert.deepEqual(Buffer.from(host.binary[0].subarray(4)), Buffer.from('ping'));

  // CLI 确认 4 字节后，后续数据继续泵出。
  await forward.handle(94, data);
  await bridge.handleMessage({ type: 'forward_ack', id: reverseId, bytes: 8 });
  await tick();
  assert.equal(host.binary.length, 2);

  // CLI → SSH 方向：二进制帧写入 SSH 通道并回补信用。
  await bridge.handleBinary(frame(reverseId, Buffer.from('pong')));
  await tick();
  assert.deepEqual(host.channelWrites.at(-1), Buffer.from('pong'));
  assert.deepEqual(host.json.at(-1), { type: 'forward_credit', id: reverseId, bytes: 4 });

  // CLI EOF → SSH EOF；随后服务器关闭通道（远端客户端断开）→ forward_close 通知并清理注册表。
  await bridge.handleMessage({ type: 'forward_eof', id: reverseId });
  await tick();
  const eofIndex = host.encrypted.findIndex((payload) => payload[0] === SSH_MSG_CHANNEL_EOF);
  assert.ok(eofIndex >= 0);
  assert.deepEqual([...host.encrypted[eofIndex].subarray(1, 5)], [...encodeUint32(77)]);
  await forward.handle(SSH_MSG_CHANNEL_CLOSE, new Uint8Array([97, ...encodeUint32(reverseId)]));
  await tick();
  assert.deepEqual(host.unregistered, [reverseId]);
  assert.deepEqual(host.json.at(-1), { type: 'forward_close', id: reverseId });
});

test('ForwardBridge rejects unmatched forwarded-tcpip opens and enforces the shared channel cap', async () => {
  const host = fakeHost();
  const bridge = new ForwardBridge(host);
  // 无绑定：以 administratively prohibited 拒绝，不通知 CLI。
  await bridge.handleForwardedOpen(forwardedOpenPayload(70, '127.0.0.1', 9999, '127.0.0.1', 5000));
  assert.equal(host.json.length, 0);
  assert.equal(host.encrypted[0][0], 92); // SSH_MSG_CHANNEL_OPEN_FAILURE
  assert.deepEqual([...host.encrypted[0].subarray(1, 5)], [...encodeUint32(70)]);
  assert.deepEqual([...host.encrypted[0].subarray(5, 9)], [...encodeUint32(SSH_OPEN_ADMINISTRATIVELY_PROHIBITED)]);

  // 24 个通道上限同时统计本地与反向通道。
  await bridge.handleMessage({ type: 'remote_forward_bind', id: 1, bindPort: 8080, host: '127.0.0.1', port: 80 });
  await bridge.handleForwardedOpen(forwardedOpenPayload(71, '127.0.0.1', 8080, '127.0.0.1', 5000));
  for (let id = 1; id <= FORWARD_BRIDGE_MAX_CHANNELS - 1; id++) {
    await bridge.handleMessage({ type: 'forward_open', id, host: 'example.com', port: 80 });
  }
  await bridge.handleForwardedOpen(forwardedOpenPayload(72, '127.0.0.1', 8080, '127.0.0.1', 5001));
  const rejection = host.encrypted.at(-1)!;
  assert.equal(rejection[0], 92);
  assert.deepEqual([...rejection.subarray(5, 9)], [...encodeUint32(SSH_OPEN_RESOURCE_SHORTAGE)]);
  assert.equal(host.json.filter((value) => value.type === 'remote_forward_open').length, 1);

  // 释放一个本地通道后即可再次接受反向通道。
  await bridge.handleMessage({ type: 'forward_close', id: 1 });
  await bridge.handleForwardedOpen(forwardedOpenPayload(73, '127.0.0.1', 8080, '127.0.0.1', 5002));
  assert.equal(host.json.filter((value) => value.type === 'remote_forward_open').length, 2);

  // 报文格式错误必须抛出（会话级失败），与其它通道消息一致。
  await assert.rejects(bridge.handleForwardedOpen(new Uint8Array([90, 0, 0, 0])), /Malformed channel open/);
  await assert.rejects(bridge.handleForwardedOpen(forwardedOpenPayload(0, '127.0.0.1', 8080, '127.0.0.1', 5000)), /Invalid channel sender id/);
});

test('ForwardChannel adopts a server-opened forwarded-tcpip channel and confirms it', async () => {
  const sent: Uint8Array[] = [];
  let removed = 0;
  const events: string[] = [];
  const openPayload = forwardedOpenPayload(77, '127.0.0.1', 8080, '198.51.100.7', 4444);
  const channel = new ForwardChannel({
    send: async (payload) => { sent.push(payload.slice()); },
    data: async (target, chunk) => {
      const out = new Uint8Array(chunk.payloadLength);
      target.writeChannelDataPayload(out, 0, chunk.source, chunk.sourceOffset, chunk.bytesConsumed);
      sent.push(out);
    },
    remove: () => { removed++; },
  }, {
    remoteOpen: { payload: openPayload, localChannelID: REVERSE_FORWARD_ID_BASE },
    idleTimeoutMs: 0,
    onRemoteEof: () => events.push('eof'),
    onRemoteClose: () => events.push('close'),
  });
  await channel.opened;
  assert.deepEqual(channel.remote, {
    senderChannelID: 77, initialWindow: 2 * 1024 * 1024, maxPacketSize: 32 * 1024,
    connectedAddress: '127.0.0.1', connectedPort: 8080, originatorAddress: '198.51.100.7', originatorPort: 4444,
  });
  const confirmation = channel.channel.buildOpenConfirmation();
  assert.equal(confirmation[0], SSH_MSG_CHANNEL_OPEN_CONFIRMATION);
  assert.deepEqual([...confirmation.subarray(1, 5)], [...encodeUint32(77)]);
  assert.deepEqual([...confirmation.subarray(5, 9)], [...encodeUint32(REVERSE_FORWARD_ID_BASE)]);

  // 立即写入（无需等待 OPEN_CONFIRMATION），并受远端窗口约束。
  await channel.write(Buffer.from('pong'));
  assert.equal(sent.at(-1)?.[0], 94);
  assert.deepEqual(sent.at(-1)?.subarray(1, 5), encodeUint32(77));
  // EOF 与关闭语义与 direct-tcpip 通道一致。
  await channel.handle(SSH_MSG_CHANNEL_EOF, new Uint8Array([96, ...encodeUint32(REVERSE_FORWARD_ID_BASE)]));
  assert.deepEqual(events, ['eof']);
  await channel.end();
  assert.equal(sent.filter((payload) => payload[0] === SSH_MSG_CHANNEL_EOF).length, 1);
  await channel.handle(SSH_MSG_CHANNEL_CLOSE, new Uint8Array([97, ...encodeUint32(REVERSE_FORWARD_ID_BASE)]));
  assert.deepEqual(events, ['eof', 'close']);
  assert.equal(removed, 1);
  assert.equal(sent.at(-1)?.[0], SSH_MSG_CHANNEL_CLOSE);
});

test('isLoopbackOrIntranetHost accepts loopback and private ranges only', () => {
  for (const host of ['127.0.0.1', '127.9.9.9', 'localhost', '::1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', 'fc00::1', 'fdab::9']) {
    assert.equal(isLoopbackOrIntranetHost(host), true, host);
  }
  for (const host of ['8.8.8.8', 'example.com', '172.32.0.1', '11.0.0.1', '192.169.0.1', '0.0.0.0', 'fe80::1', '::']) {
    assert.equal(isLoopbackOrIntranetHost(host), false, host);
  }
});
