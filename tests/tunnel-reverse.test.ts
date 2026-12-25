import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  SSH_MSG_CHANNEL_CLOSE, SSH_MSG_CHANNEL_DATA, SSH_MSG_CHANNEL_EOF,
  SSH_MSG_CHANNEL_OPEN, SSH_MSG_CHANNEL_OPEN_CONFIRMATION,
  SSH_MSG_CHANNEL_OPEN_FAILURE, SSH_MSG_CHANNEL_WINDOW_ADJUST,
  SSH_MSG_GLOBAL_REQUEST, SSH_MSG_REQUEST_FAILURE, SSH_MSG_REQUEST_SUCCESS,
  parseConnectMessage,
} from '../src/types.ts';

const bundle = await build({
  stdin: { contents: "export * from './src/backend/session.ts';", resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SSHSession } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const base = { type: 'connect', host: 'example.com', port: 22, username: 'root', authMethod: 'password', password: 'test', mode: 'tunnel' };

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4); buffer.writeUInt32BE(value); return buffer;
}
function str(value: string): Buffer {
  const bytes = Buffer.from(value); return Buffer.concat([u32(bytes.length), bytes]);
}
function message(type: number, ...fields: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat([Buffer.from([type]), ...fields]));
}
function binaryFrame(id: number, data: string | Uint8Array): ArrayBuffer {
  const bytes = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data);
  return Uint8Array.from(Buffer.concat([u32(id), bytes])).buffer;
}
async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('Timed out waiting for reverse forwarding condition');
}

async function fixture(t: any) {
  const messages: any[] = [];
  const binary: Buffer[] = [];
  const outbound: Buffer[] = [];
  const channelWrites: Buffer[] = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send(value: unknown) {
      if (typeof value === 'string') messages.push(JSON.parse(value));
      else binary.push(Buffer.from(value as Uint8Array));
    },
    close() {},
  };
  const socket = { close() {}, writable: new WritableStream(), readable: new ReadableStream() };
  const session = new SSHSession(ws, socket, parseConnectMessage(base));
  t.after(() => session.close(true));
  session.sendEncrypted = async (payload: Uint8Array) => { outbound.push(Buffer.from(payload)); };
  (session as any).encryptor = {};
  (session as any).sendChannelData = async (channel: any, chunk: any) => {
    channelWrites.push(Buffer.from(chunk.source.subarray(chunk.sourceOffset, chunk.sourceOffset + chunk.bytesConsumed)));
  };
  session.phase = 'auth';
  session.authRequestSent = true;
  await session.handleAuth(52, new Uint8Array([52]));
  const deliver = async (payload: Uint8Array) => { await (session as any).handlePacket({ payload }); };
  return { session, messages, binary, outbound, channelWrites, deliver };
}

async function registerReverse(t: any, f: any, { id = 1, host = '127.0.0.1', port = 0, responsePort = 2222 } = {}) {
  const opening = f.session.handleClientMessage(JSON.stringify({ type: 'tcp_reverse_open', id, host, port }));
  await waitFor(() => f.outbound.some((packet: Buffer) => packet[0] === SSH_MSG_GLOBAL_REQUEST));
  const request = f.outbound.find((packet: Buffer) => packet[0] === SSH_MSG_GLOBAL_REQUEST)!;
  f.outbound.length = 0;
  const fields = request.subarray(1);
  assert.equal(fields.readUInt32BE(0), 'tcpip-forward'.length);
  assert.equal(fields.subarray(4, 4 + 'tcpip-forward'.length).toString(), 'tcpip-forward');
  assert.equal(fields[4 + 'tcpip-forward'.length], 1);
  await f.deliver(message(SSH_MSG_REQUEST_SUCCESS, u32(responsePort)));
  await opening;
  return f.messages.at(-1);
}

async function openForwarded(f: any, payload: Uint8Array) {
  await f.deliver(message(SSH_MSG_CHANNEL_OPEN, payload));
}

test('reverse forwarding rejects invalid targets, binds remote port, and forwards both directions', async (t) => {
  const f = await fixture(t);
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_reverse_open', id: 1, host: 'bad host', port: 80 }));
  assert.deepEqual(f.messages.at(-1), { type: 'tcp_reverse_error', id: 1, message: 'Invalid remote forwarding target' });
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_reverse_open', id: 2, host: '127.0.0.1', port: 70000 }));
  assert.equal(f.messages.at(-1).type, 'tcp_reverse_error');

  const opened = await registerReverse(t, f, { id: 5, host: '127.0.0.1', port: 0, responsePort: 23456 });
  assert.deepEqual(opened, { type: 'tcp_reverse_opened', id: 5, port: 23456, host: '127.0.0.1' });
  assert.equal((f.session as any).reverseForwards.get(5).boundPort, 23456);

  await f.deliver(message(SSH_MSG_CHANNEL_OPEN, str('forwarded-tcpip'), u32(42), u32(1024 * 1024), u32(32768),
    str('127.0.0.1'), u32(23456), str('192.0.2.10'), u32(54321)));
  const confirmation = f.outbound.find((packet: Buffer) => packet[0] === SSH_MSG_CHANNEL_OPEN_CONFIRMATION)!;
  assert.ok(confirmation);
  assert.equal(confirmation.length, 17);
  assert.equal(confirmation.readUInt32BE(1), 42);
  const localId = confirmation.readUInt32BE(5);
  assert.equal(localId, 0x80000000);
  assert.equal(confirmation.readUInt32BE(9), 256 * 1024);
  assert.equal(confirmation.readUInt32BE(13), 32768);
  assert.deepEqual(f.messages.at(-1), {
    type: 'tcp_reverse_connection', id: localId, reverseId: 5, originHost: '192.0.2.10', originPort: 54321,
  });
  assert.equal((f.session as any).reverseChannels.size, 1);

  // Server data arrives before the CLI target is ready and is queued, then flushed after ready.
  await f.deliver(message(SSH_MSG_CHANNEL_DATA, u32(localId), str('from-right')));
  assert.equal(f.binary.length, 0);
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_reverse_ready', id: localId }));
  await waitFor(() => f.binary.length === 1);
  assert.equal(f.binary[0].readUInt32BE(0), localId);
  assert.equal(f.binary[0].subarray(4).toString(), 'from-right');
  await waitFor(() => f.outbound.some((packet: Buffer) => packet[0] === SSH_MSG_CHANNEL_WINDOW_ADJUST));
  const adjust = f.outbound.find((packet: Buffer) => packet[0] === SSH_MSG_CHANNEL_WINDOW_ADJUST)!;
  assert.equal(adjust.readUInt32BE(1), 42);
  assert.equal(adjust.readUInt32BE(5), 'from-right'.length);
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_ack', id: localId, bytes: 'from-right'.length }));

  // CLI -> server direction writes CHANNEL_DATA and acknowledges the tunnel frame.
  await f.session.handleClientMessage(binaryFrame(localId, 'from-left'));
  assert.deepEqual(f.channelWrites, [Buffer.from('from-left')]);
  assert.deepEqual(f.messages.at(-1), { type: 'tcp_ack', id: localId, bytes: 'from-left'.length });

  // Half-close from the CLI side propagates CHANNEL_EOF.
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_eof', id: localId }));
  assert.ok(f.outbound.some((packet: Buffer) => packet[0] === SSH_MSG_CHANNEL_EOF && packet.readUInt32BE(1) === 42));

  // Server EOF then CLOSE deliver tcp_eof/tcp_closed after queued data, then clean up.
  f.outbound.length = 0;
  await f.deliver(message(SSH_MSG_CHANNEL_EOF, u32(localId)));
  await waitFor(() => f.messages.some((entry) => entry.type === 'tcp_eof' && entry.id === localId));
  await f.deliver(message(SSH_MSG_CHANNEL_CLOSE, u32(localId)));
  await waitFor(() => f.messages.some((entry) => entry.type === 'tcp_closed' && entry.id === localId));
  assert.ok(f.outbound.some((packet: Buffer) => packet[0] === SSH_MSG_CHANNEL_CLOSE && packet.readUInt32BE(1) === 42));
  assert.equal((f.session as any).reverseChannels.size, 0);
  assert.equal((f.session as any).channels.has(localId), false);
});

test('reverse forwarding handles CLI close, remote window flow control, and rejection paths', async (t) => {
  const f = await fixture(t);
  await registerReverse(t, f, { id: 7, host: '127.0.0.1', port: 0, responsePort: 3000 });

  // Unknown/unregistered incoming forwarded-tcpip gets CONNECT_FAILED; unsupported type gets UNKNOWN_CHANNEL_TYPE.
  await openForwarded(f, Buffer.concat([str('forwarded-tcpip'), u32(50), u32(1_000_000), u32(32768),
    str('127.0.0.1'), u32(3999), str('192.0.2.1'), u32(1)]));
  let failure = f.outbound.find((packet: Buffer) => packet[0] === SSH_MSG_CHANNEL_OPEN_FAILURE)!;
  assert.equal(failure.readUInt32BE(1), 50);
  assert.equal(failure.readUInt32BE(5), 2);
  f.outbound.length = 0;
  await openForwarded(f, Buffer.concat([str('x11'), u32(51), u32(1_000_000), u32(32768)]));
  failure = f.outbound.find((packet: Buffer) => packet[0] === SSH_MSG_CHANNEL_OPEN_FAILURE)!;
  assert.equal(failure.readUInt32BE(1), 51);
  assert.equal(failure.readUInt32BE(5), 3);

  // Accept a reverse channel with a tiny server window (4 bytes) to exercise flow control.
  f.outbound.length = 0;
  await openForwarded(f, Buffer.concat([str('forwarded-tcpip'), u32(60), u32(4), u32(32768),
    str('127.0.0.1'), u32(3000), str('192.0.2.2'), u32(2)]));
  const localId = f.outbound.find((packet: Buffer) => packet[0] === SSH_MSG_CHANNEL_OPEN_CONFIRMATION)!.readUInt32BE(5);
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_reverse_ready', id: localId }));
  const writing = f.session.handleClientMessage(binaryFrame(localId, 'abcdefgh'));
  await waitFor(() => f.channelWrites.length === 1);
  assert.equal(f.channelWrites[0].toString(), 'abcd');
  await f.deliver(message(SSH_MSG_CHANNEL_WINDOW_ADJUST, u32(localId), u32(4)));
  await writing;
  assert.equal(f.channelWrites[1].toString(), 'efgh');
  assert.deepEqual(f.messages.at(-1), { type: 'tcp_ack', id: localId, bytes: 8 });

  // CLI tcp_close sends EOF/CLOSE to the SSH server; the server's CLOSE reply cleans up.
  f.outbound.length = 0;
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_close', id: localId }));
  assert.ok(f.outbound.some((packet: Buffer) => packet[0] === SSH_MSG_CHANNEL_EOF && packet.readUInt32BE(1) === 60));
  assert.ok(f.outbound.some((packet: Buffer) => packet[0] === SSH_MSG_CHANNEL_CLOSE && packet.readUInt32BE(1) === 60));
  await f.deliver(message(SSH_MSG_CHANNEL_CLOSE, u32(localId)));
  assert.equal((f.session as any).reverseChannels.size, 0);
  assert.equal((f.session as any).channels.has(localId), false);

  // Duplicate remote port is rejected before sending a global request.
  await registerReverse(t, f, { id: 8, host: '127.0.0.1', port: 3001, responsePort: 3001 });
  f.outbound.length = 0;
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_reverse_open', id: 9, host: '127.0.0.1', port: 3001 }));
  assert.deepEqual(f.messages.at(-1), { type: 'tcp_reverse_error', id: 9, message: 'Duplicate remote forwarding port' });
  assert.equal(f.outbound.length, 0);

  // Server request failure rejects the pending open without breaking the session.
  const rejecting = f.session.handleClientMessage(JSON.stringify({ type: 'tcp_reverse_open', id: 10, host: '127.0.0.1', port: 0 }));
  await waitFor(() => f.outbound.some((packet: Buffer) => packet[0] === SSH_MSG_GLOBAL_REQUEST));
  await f.deliver(message(SSH_MSG_REQUEST_FAILURE));
  await rejecting;
  assert.deepEqual(f.messages.at(-1), { type: 'tcp_reverse_error', id: 10, message: 'SSH server rejected remote port forwarding' });
  assert.equal((f.session as any).reverseForwards.has(10), false);
});
