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

const base = {
  type: 'connect', host: 'example.com', port: 22, username: 'root', authMethod: 'password', password: 'test',
  cols: 132, rows: 43, term: 'xterm-256color',
};

function fixture(extra = {}) {
  const messages: any[] = [];
  const binary: Uint8Array[] = [];
  const sent: Uint8Array[] = [];
  const config = parseConnectMessage({ ...base, ...extra });
  const ws = {
    readyState: WebSocket.OPEN,
    send: (value: string | Uint8Array) => {
      if (typeof value === 'string') messages.push(JSON.parse(value));
      else binary.push(value);
    },
    close() {},
  };
  const socket = { close() {}, writable: new WritableStream(), readable: new ReadableStream() };
  const session = new SSHSession(ws, socket, config);
  session.client.sendEncrypted = async (payload: Uint8Array) => { sent.push(payload); };
  session.client.sendChannelData = async (channel: any, chunk: any) => {
    const payload = new Uint8Array(chunk.payloadLength);
    channel.writeChannelDataPayload(payload, 0, chunk.source, chunk.sourceOffset, chunk.bytesConsumed);
    sent.push(payload);
  };
  session.client.phase = 'auth';
  session.client.authRequestSent = true;
  return { session, messages, binary, sent };
}

function frame(type: number, values: number[] = []) {
  const result = new Uint8Array(1 + values.length * 4);
  result[0] = type;
  values.forEach((value, index) => new DataView(result.buffer).setUint32(1 + index * 4, value));
  return result;
}

function channelData(value: string, type = 94) {
  const bytes = new TextEncoder().encode(value);
  const header = type === 95 ? frame(type, [0, 1, bytes.length]) : frame(type, [0, bytes.length]);
  return new Uint8Array([...header, ...bytes]);
}

function openFailure(recipient: number, reason: number, description: string) {
  const text = new TextEncoder().encode(description);
  const payload = new Uint8Array(1 + 4 + 4 + 4 + text.length + 4);
  const view = new DataView(payload.buffer);
  payload[0] = 92;
  view.setUint32(1, recipient);
  view.setUint32(5, reason);
  view.setUint32(9, text.length);
  payload.set(text, 13);
  view.setUint32(13 + text.length, 0);
  return payload;
}

function parseRequest(payload: Uint8Array) {
  assert.equal(payload[0], 98, 'expected SSH_MSG_CHANNEL_REQUEST');
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const recipient = view.getUint32(1);
  const nameLength = view.getUint32(5);
  const name = new TextDecoder().decode(payload.subarray(9, 9 + nameLength));
  const wantReply = payload[9 + nameLength] === 1;
  return { recipient, name, wantReply, body: payload.subarray(10 + nameLength) };
}

const readyCount = (messages: any[]) => messages.filter(message => message.type === 'ready').length;

test('terminal PTY and shell requests are pipelined after channel open confirmation', async () => {
  const f = fixture();
  try {
    await f.session.client.handleAuth(52, new Uint8Array([52]));
    assert.deepEqual(f.sent.map(payload => payload[0]), [90]);
    assert.equal(f.session.state, 'pty');

    // open confirmation: send pty-req and shell together without waiting for the PTY reply.
    await f.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
    assert.deepEqual(f.sent.map(payload => payload[0]), [90, 98, 98]);
    const [pty, shell] = f.sent.slice(1).map(parseRequest);
    assert.equal(pty!.recipient, 42);
    assert.equal(pty!.name, 'pty-req');
    assert.equal(pty!.wantReply, true);
    assert.equal(shell!.recipient, 42);
    assert.equal(shell!.name, 'shell');
    assert.equal(shell!.wantReply, true);

    // Existing PTY parameters are preserved.
    const ptyView = new DataView(pty!.body.buffer, pty!.body.byteOffset, pty!.body.byteLength);
    const termLength = ptyView.getUint32(0);
    assert.equal(new TextDecoder().decode(pty!.body.subarray(4, 4 + termLength)), 'xterm-256color');
    assert.equal(ptyView.getUint32(4 + termLength), 132);
    assert.equal(ptyView.getUint32(8 + termLength), 43);

    // ready waits for both replies in order; the shell request is not sent twice.
    assert.equal(f.session.state, 'pty');
    assert.equal(readyCount(f.messages), 0);
    await f.session.handleChannel(99, frame(99, [0]));
    assert.equal(f.session.state, 'shell');
    assert.equal(readyCount(f.messages), 0);
    assert.notEqual(f.session.shellTimer, null);
    assert.deepEqual(f.sent.filter(payload => payload[0] === 98).length, 2);

    await f.session.handleChannel(99, frame(99, [0]));
    assert.equal(f.session.state, 'ready');
    assert.equal(readyCount(f.messages), 1);
    assert.equal(f.session.shellTimer, null);
    assert.equal(f.session.ready instanceof Promise, true);

    // Terminal input and server output are available immediately after ready.
    await f.session.handleClientMessage(JSON.stringify({ type: 'input', data: 'ls\r' }));
    await new Promise(resolve => setTimeout(resolve, 0));
    const input = f.sent.filter(payload => payload[0] === 94).at(-1)!;
    assert.equal(Buffer.from(input.subarray(9)).toString(), 'ls\r');
    await f.session.handleChannel(94, channelData('prompt$ '));
    assert.equal(f.binary.length, 1);
    assert.equal(Buffer.from(f.binary[0]!).toString(), 'prompt$ ');
  } finally {
    f.session.close(true);
  }
});

test('a rejected PTY reports an error instead of hanging, even with the shell request in flight', async () => {
  const f = fixture();
  try {
    await f.session.client.handleAuth(52, new Uint8Array([52]));
    await f.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
    assert.deepEqual(f.sent.map(payload => payload[0]), [90, 98, 98]);
    await assert.rejects(
      f.session.handleChannel(100, frame(100, [0])),
      /SSH server rejected the PTY request/,
    );
    assert.equal(f.session.state, 'pty');
    assert.equal(readyCount(f.messages), 0);
    assert.equal(f.session.shellTimer, null);
  } finally {
    f.session.close(true);
  }
});

test('a rejected shell after PTY success reports an error and never marks ready', async () => {
  const f = fixture();
  try {
    await f.session.client.handleAuth(52, new Uint8Array([52]));
    await f.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
    await f.session.handleChannel(99, frame(99, [0]));
    await assert.rejects(
      f.session.handleChannel(100, frame(100, [0])),
      /SSH server rejected the shell request/,
    );
    assert.equal(f.session.state, 'shell');
    assert.equal(readyCount(f.messages), 0);
    f.session.close(true);
  } finally {
    f.session.close(true);
  }
});

test('open failure still rejects the session channel before PTY/shell requests are sent', async () => {
  const f = fixture();
  try {
    await f.session.client.handleAuth(52, new Uint8Array([52]));
    await assert.rejects(
      f.session.handleChannel(92, openFailure(0, 4, 'session denied')),
      /SSH server rejected the session channel/,
    );
    assert.deepEqual(f.sent.map(payload => payload[0]), [90]);
    assert.equal(readyCount(f.messages), 0);
  } finally {
    f.session.close(true);
  }
});

test('terminal data arriving before the shell reply marks ready and keeps in-flight data intact', async () => {
  const f = fixture();
  try {
    await f.session.client.handleAuth(52, new Uint8Array([52]));
    await f.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
    await f.session.handleChannel(99, frame(99, [0]));
    assert.equal(f.session.state, 'shell');

    await f.session.handleChannel(94, channelData('early output'));
    assert.equal(f.session.state, 'ready');
    assert.equal(readyCount(f.messages), 1);
    assert.equal(Buffer.from(f.binary[0]!).toString(), 'early output');

    // A late shell success reply after data-triggered ready is consumed without error.
    await f.session.handleChannel(99, frame(99, [0]));
    assert.equal(f.session.state, 'ready');
    assert.equal(readyCount(f.messages), 1);
  } finally {
    f.session.close(true);
  }
});

test('exec env and exec requests are sent in the same batch after channel open confirmation', async () => {
  const f = fixture({ mode: 'exec', command: 'printf hi', env: { LANG: 'C.UTF-8', EMPTY: '' } });
  try {
    await f.session.client.handleAuth(52, new Uint8Array([52]));
    await f.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
    assert.deepEqual(f.sent.map(payload => payload[0]), [90, 98, 98, 98]);
    const requests = f.sent.slice(1).map(parseRequest);
    assert.deepEqual(requests.map(request => [request.name, request.wantReply]), [
      ['env', false], ['env', false], ['exec', true],
    ]);
    assert.equal(f.session.state, 'pty');
    assert.equal(readyCount(f.messages), 0);

    await f.session.handleChannel(99, frame(99, [0]));
    assert.equal(f.session.state, 'ready');
    assert.equal(readyCount(f.messages), 1);
    // exec without stdin sends EOF right after success.
    assert.equal(f.sent.at(-1)![0], 96);

    // exec output keeps the stdout/stderr tagged binary framing.
    await f.session.handleChannel(94, channelData('hi'));
    assert.equal(f.binary.length, 1);
    assert.equal(f.binary[0]![0], 1);
    assert.equal(Buffer.from(f.binary[0]!.subarray(1)).toString(), 'hi');
  } finally {
    f.session.close(true);
  }
});
