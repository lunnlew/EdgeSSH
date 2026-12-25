import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { parseConnectMessage } from '../src/types.ts';

const bundle = await build({
  stdin: { contents: "export * from './src/backend/session.ts';", resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SSHSession } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const base = { type: 'connect', host: 'example.com', port: 22, username: 'root', authMethod: 'password', password: 'test', mode: 'tunnel' };

class FakeForward {
  readable;
  controller;
  writes = [];
  eof = false;
  closed = false;

  constructor() {
    this.readable = new ReadableStream({ start: (controller) => { this.controller = controller; } });
  }

  push(data) { this.controller.enqueue(new Uint8Array(data)); }
  end() { this.controller.close(); }
  async write(data) { this.writes.push(Buffer.from(data)); }
  async endWrite() { this.eof = true; }
  async close() { this.closed = true; }
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('Timed out waiting for condition');
}

async function fixture(t) {
  const messages = [];
  const binary = [];
  const sent = [];
  const opens = [];
  const forwards = [];
  let nextForward = null;
  let nextError = null;
  const ws = {
    readyState: WebSocket.OPEN,
    send(value) {
      if (typeof value === 'string') messages.push(JSON.parse(value));
      else binary.push(Buffer.from(value));
    },
    close() {},
  };
  const socket = { close() {}, writable: new WritableStream(), readable: new ReadableStream() };
  const session = new SSHSession(ws, socket, parseConnectMessage(base));
  t.after(() => session.close(true));
  session.sendEncrypted = async (payload) => { sent.push(payload); };
  session.phase = 'auth';
  session.authRequestSent = true;
  await session.handleAuth(52, new Uint8Array([52]));
  session.openForward = async (port, host, options) => {
    opens.push({ port, host, options });
    if (nextError) { const error = nextError; nextError = null; throw error; }
    const forward = nextForward ?? new FakeForward();
    nextForward = null;
    forwards.push(forward);
    return forward;
  };
  return {
    session, messages, binary, sent, opens, forwards,
    failNextOpen(error) { nextError = error; },
    provideForward(forward) { nextForward = forward; },
  };
}

function frame(id, data) {
  const bytes = Buffer.from(data);
  const result = new Uint8Array(4 + bytes.length);
  new DataView(result.buffer).setUint32(0, id, false);
  result.set(bytes, 4);
  return result.buffer;
}

test('tunnel mode authenticates without opening a shell and opens direct-tcpip from validated targets', async (t) => {
  const f = await fixture(t);
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.messages, [{ type: 'ready' }]);
  assert.equal(f.session.isForwardReady(), true);

  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_open', id: 7, host: 'db.internal', port: 5432 }));
  assert.deepEqual(f.opens, [{ port: 5432, host: 'db.internal', options: { openTimeoutMs: 15_000, idleTimeoutMs: 0 } }]);
  assert.deepEqual(f.messages.at(-1), { type: 'tcp_opened', id: 7 });

  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_open', id: 8, host: 'bad host', port: 5432 }));
  assert.equal(f.opens.length, 1);
  assert.equal(f.messages.at(-1).type, 'tcp_error');
  assert.equal(f.messages.at(-1).id, 8);

  f.failNextOpen(new Error('SSH server rejected port forwarding'));
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_open', id: 9, host: '127.0.0.1', port: 25 }));
  assert.equal(f.messages.at(-1).type, 'tcp_error');
  assert.equal(f.messages.at(-1).id, 9);
  assert.match(f.messages.at(-1).message, /rejected/);

  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_close', id: 7 }));
  assert.equal(f.forwards[0].closed, true);
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_close', id: 7 }));
  assert.equal(f.session.tunnelChannels.size, 0);
  f.session.close(true);
});

test('tunnel flow control bounds both directions and preserves frame bytes', async (t) => {
  const f = await fixture(t);
  const forward = new FakeForward();
  f.provideForward(forward);
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_open', id: 1, host: '127.0.0.1', port: 9000 }));
  assert.equal(f.messages.at(-1).type, 'tcp_opened');

  const payload = new Uint8Array(1024 * 1024 + 150_000);
  for (let index = 0; index < payload.length; index++) payload[index] = index % 251;
  forward.push(payload);
  const expectedFrames = Math.ceil(payload.length / (32 * 1024));
  await waitFor(() => f.binary.length === 32);
  assert.equal(f.binary.length, 32);
  assert.ok(f.binary.every((buffer) => buffer.readUInt32BE(0) === 1 && buffer.length <= 4 + 32 * 1024));
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_ack', id: 1, bytes: 1024 * 1024 }));
  await waitFor(() => f.binary.length === expectedFrames);
  const received = Buffer.concat(f.binary.map((buffer) => buffer.subarray(4)));
  assert.equal(received.length, payload.length);
  assert.equal(received.equals(Buffer.from(payload)), true);

  await f.session.handleClientMessage(frame(1, 'client-data'));
  assert.deepEqual(forward.writes, [Buffer.from('client-data')]);
  assert.deepEqual(f.messages.at(-1), { type: 'tcp_ack', id: 1, bytes: 'client-data'.length });
  assert.equal(f.messages.filter((message) => message.type === 'tcp_ack' && message.bytes === 'client-data'.length).length, 1);

  forward.end();
  await waitFor(() => f.messages.some((message) => message.type === 'tcp_eof' && message.id === 1));
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_eof', id: 1 }));
  assert.equal(forward.eof, true);
  await waitFor(() => f.messages.some((message) => message.type === 'tcp_closed' && message.id === 1));
  assert.equal(forward.closed, true);
  f.session.close(true);
});

test('tunnel closes on remote EOF, rejects malformed frames, and sends no unknown-id data', async (t) => {
  const f = await fixture(t);
  const forward = new FakeForward();
  f.provideForward(forward);
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_open', id: 2, host: '127.0.0.1', port: 80 }));
  await f.session.handleClientMessage(frame(2, 'before-eof'));
  assert.deepEqual(forward.writes, [Buffer.from('before-eof')]);
  forward.end();
  await waitFor(() => f.messages.some((message) => message.type === 'tcp_eof' && message.id === 2));
  await f.session.handleClientMessage(frame(99, 'unknown'));
  await f.session.handleClientMessage(frame(2, 'after-eof'));
  assert.equal(forward.writes.length, 2);
  await assert.rejects(f.session.handleClientMessage(new ArrayBuffer(4)), /Invalid tunnel data frame/);
  await assert.rejects(f.session.handleClientMessage(new Uint8Array(4 + 32 * 1024 + 1).buffer), /Invalid tunnel data frame/);
  await assert.rejects(f.session.handleClientMessage(JSON.stringify({ type: 'tcp_unknown' })), /Unsupported tunnel control message/);
  assert.equal(f.session.tunnelChannels.size, 1);
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_close', id: 2 }));
  assert.equal(forward.closed, true);
  assert.equal(f.session.tunnelChannels.size, 0);
  f.session.close(true);
});

test('tunnel enforces channel limit and cleans up when a pending open is cancelled', async (t) => {
  const f = await fixture(t);
  let releaseOpen;
  const slowForward = new FakeForward();
  f.session.openForward = async () => {
    f.opens.push({ slow: true });
    await new Promise((resolve) => { releaseOpen = resolve; });
    return slowForward;
  };
  const opening = f.session.handleClientMessage(JSON.stringify({ type: 'tcp_open', id: 11, host: '127.0.0.1', port: 443 }));
  await waitFor(() => typeof releaseOpen === 'function');
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_close', id: 11 }));
  releaseOpen();
  await opening;
  assert.equal(slowForward.closed, true);
  assert.equal(f.session.tunnelChannels.size, 0);
  assert.equal(f.messages.some((message) => message.type === 'tcp_opened' && message.id === 11), false);

  f.session.openForward = async (port, host, options) => {
    f.opens.push({ port, host, options });
    const forward = new FakeForward();
    f.forwards.push(forward);
    return forward;
  };
  for (let index = 0; index < 24; index++) {
    await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_open', id: 100 + index, host: '127.0.0.1', port: 1000 + index }));
  }
  assert.equal(f.session.tunnelChannels.size, 24);
  await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_open', id: 200, host: '127.0.0.1', port: 2000 }));
  assert.equal(f.messages.at(-1).type, 'tcp_error');
  assert.equal(f.messages.at(-1).id, 200);
  for (let index = 0; index < 24; index++) {
    await f.session.handleClientMessage(JSON.stringify({ type: 'tcp_close', id: 100 + index }));
  }
  assert.equal(f.session.tunnelChannels.size, 0);
  f.session.close(true);
});
