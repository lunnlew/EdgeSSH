import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { parseConnectMessage } from '../src/types.ts';

const bundle = await build({ stdin: { contents: "export * from './src/backend/session.ts';", resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' }, bundle: true, format: 'esm', platform: 'neutral', write: false });
const { SSHSession } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const base = { type: 'connect', host: 'example.com', port: 22, username: 'root', authMethod: 'password', password: 'test' };
function fixture(mode: string, extra = {}) {
  const messages: any[] = [], sent: Uint8Array[] = [];
  let closed = false;
  const config = parseConnectMessage({ ...base, mode, ...extra });
  const ws = { readyState: WebSocket.OPEN, send: (value: string) => messages.push(JSON.parse(value)), close() {} };
  const socket = { close() { closed = true; }, writable: new WritableStream(), readable: new ReadableStream() };
  const session = new SSHSession(ws, socket, config);
  session.client.sendEncrypted = async (payload: Uint8Array) => { sent.push(payload); };
  session.client.sendChannelData = async (channel: any, chunk: any) => {
    const payload = new Uint8Array(chunk.payloadLength);
    channel.writeChannelDataPayload(payload, 0, chunk.source, chunk.sourceOffset, chunk.bytesConsumed);
    sent.push(payload);
  };
  session.client.phase = 'auth'; session.client.authRequestSent = true;
  return { session, messages, sent, closed: () => closed };
}
function frame(type: number, values: number[] = []) {
  const result = new Uint8Array(1 + values.length * 4); result[0] = type;
  values.forEach((value, i) => new DataView(result.buffer).setUint32(1 + i * 4, value));
  return result;
}
function data(type: number, value: string) {
  const bytes = new TextEncoder().encode(value);
  const header = type === 95 ? frame(type, [0, 1, bytes.length]) : frame(type, [0, bytes.length]);
  return new Uint8Array([...header, ...bytes]);
}

test('CLI modes require bounded lifetimes and an exec command only for exec', () => {
  assert.equal(parseConnectMessage({ ...base, mode: 'exec', command: 'true' }).timeoutMs, 60_000);
  assert.equal(parseConnectMessage({ ...base, mode: 'sftp' }).timeoutMs, 600_000);
  assert.equal(parseConnectMessage(base).timeoutMs, undefined);
  for (const extra of [{ mode: 'exec' }, { mode: 'sftp', command: 'true' }, { timeoutMs: 0 }, { timeoutMs: 600_001 }, { mode: 'exec', command: '\0' }]) assert.throws(() => parseConnectMessage({ ...base, ...extra }));
});
test('long file transfers allow up to 24 hours without extending exec or terminal lifetimes', () => {
  for (const timeoutMs of [21_600_000, 86_400_000]) {
    assert.equal(parseConnectMessage({ ...base, mode: 'sftp', timeoutMs }).timeoutMs, timeoutMs);
    assert.throws(() => parseConnectMessage({ ...base, mode: 'exec', command: 'true', timeoutMs }));
    assert.throws(() => parseConnectMessage({ ...base, timeoutMs }));
  }
  assert.throws(() => parseConnectMessage({ ...base, mode: 'sftp', timeoutMs: 86_400_001 }));
});
test('exec stdin is opt-in, boolean, and only valid in exec mode', () => {
  assert.equal(parseConnectMessage({ ...base, mode: 'exec', command: 'cat', stdin: true }).stdin, true);
  assert.equal(parseConnectMessage({ ...base, mode: 'exec', command: 'cat', stdin: false }).stdin, undefined);
  for (const extra of [
    { mode: 'exec', command: 'cat', stdin: 'yes' },
    { mode: 'sftp', stdin: true },
    { ...base, stdin: true },
  ]) assert.throws(() => parseConnectMessage({ ...base, ...extra }));
});
test('exec stdin streams bounded binary input with flow control and deferred EOF', async () => {
  const f = fixture('exec', { command: 'cat', stdin: true });
  await f.session.client.handleAuth(52, new Uint8Array([52]));
  await assert.rejects(f.session.handleClientMessage(new ArrayBuffer(1)), /not ready/);
  await f.session.handleChannel(91, frame(91, [0, 42, 4, 32768]));
  await f.session.handleChannel(99, frame(99, [0]));
  assert.equal(f.messages.filter(message => message.type === 'ready').length, 1);
  assert.notEqual(f.sent.at(-1)![0], 96);
  await f.session.handleClientMessage(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]).buffer);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(f.messages.filter(message => message.type === 'exec_input_ack'), [{ type: 'exec_input_ack', bytes: 4 }]);
  let chunks = f.sent.filter(payload => payload[0] === 94);
  assert.equal(chunks.length, 1);
  assert.deepEqual([...chunks[0].slice(9)], [1, 2, 3, 4]);
  await f.session.handleClientMessage(JSON.stringify({ type: 'exec_eof' }));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(f.sent.some(payload => payload[0] === 96), false);
  await f.session.handleChannel(93, frame(93, [0, 4]));
  await new Promise(resolve => setTimeout(resolve, 0));
  chunks = f.sent.filter(payload => payload[0] === 94);
  assert.equal(chunks.length, 2);
  assert.deepEqual([...chunks[1].slice(9)], [5, 6, 7, 8]);
  assert.deepEqual(f.messages.filter(message => message.type === 'exec_input_ack'), [
    { type: 'exec_input_ack', bytes: 4 }, { type: 'exec_input_ack', bytes: 8 },
  ]);
  assert.equal(f.sent.at(-1)![0], 96);
  await assert.rejects(f.session.handleClientMessage(new Uint8Array([9]).buffer), /already closed/);
  await assert.rejects(f.session.handleClientMessage(JSON.stringify({ type: 'exec_eof' })), /already sent/);
  f.session.close(true);
});
test('exec stdin enforces frame and total limits and stays disabled by default', async () => {
  const f = fixture('exec', { command: 'cat', stdin: true });
  await f.session.client.handleAuth(52, new Uint8Array([52]));
  await f.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
  await f.session.handleChannel(99, frame(99, [0]));
  await assert.rejects(f.session.handleClientMessage(new ArrayBuffer(64 * 1024 + 1)), /exceeds 64 KiB/);
  f.session.inputFlow.execInputBytes = 16 * 1024 * 1024;
  await assert.rejects(f.session.handleClientMessage(new ArrayBuffer(1)), /16 MiB/);
  f.session.close(true);
  const g = fixture('exec', { command: 'cat' });
  await g.session.client.handleAuth(52, new Uint8Array([52]));
  await g.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
  await g.session.handleChannel(99, frame(99, [0]));
  assert.equal(g.sent.at(-1)![0], 96);
  await assert.rejects(g.session.handleClientMessage(new ArrayBuffer(1)), /disabled/);
  await assert.rejects(g.session.handleClientMessage(JSON.stringify({ type: 'exec_eof' })), /disabled/);
  g.session.close(true);
});
test('exec uses no PTY/probe, separates streams, reads exit status, and closes TCP', async () => {
  const f = fixture('exec', { command: 'printf hello; exit 7' });
  await f.session.client.handleAuth(52, new Uint8Array([52]));
  assert.equal(f.sent[0][0], 90);
  await f.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
  assert.ok(new TextDecoder().decode(f.sent[1]).includes('exec'));
  assert.ok(!new TextDecoder().decode(f.sent[1]).includes('pty-req'));
  await f.session.handleChannel(99, frame(99, [0]));
  assert.equal(f.session.systemProbe.current, null);
  assert.equal(f.sent.at(-1)![0], 96);
  await f.session.handleChannel(94, data(94, 'hello'));
  await f.session.handleChannel(95, data(95, 'error'));
  const name = new TextEncoder().encode('exit-status');
  const request = new Uint8Array([...frame(98, [0, name.length]), ...name, 0, ...frame(0, [7]).subarray(1)]);
  await f.session.handleChannel(98, request);
  await f.session.handleChannel(97, frame(97, [0]));
  assert.deepEqual(f.messages.filter(m => m.type === 'exec_output').map(m => [m.stream, Buffer.from(m.data, 'base64').toString()]), [['stdout', 'hello'], ['stderr', 'error']]);
  assert.deepEqual(f.messages.find(m => m.type === 'exec_result'), { type: 'exec_result', exitCode: 7, signal: null });
  assert.equal(f.closed(), true);
  assert.equal(f.session.keepaliveTimer, null);
});
test('SFTP-only authentication opens no shell or monitoring channel', async () => {
  const f = fixture('sftp'); f.session.setSFTPAttachUrl('/api/sftp?session=test&token=test');
  await f.session.client.handleAuth(52, new Uint8Array([52]));
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.messages, [{ type: 'ready' }, { type: 'sftp_attach', url: '/api/sftp?session=test&token=test' }]);
  await assert.rejects(f.session.handleClientMessage(new ArrayBuffer(1)), /disabled/);
  f.session.close(true);
});
test('SFTP upload control validates permissions and forwards them only for new destinations', async () => {
  const f = fixture('sftp');
  f.session.state = 'ready';
  const calls: unknown[][] = [];
  f.session.sftp.handler = {
    startUpload: async (...args: unknown[]) => { calls.push(args); },
    dispose() {},
  } as any;
  for (const permissions of [-1, 1.5, 0o1000, 0o7777, 0o100000, '644', null]) {
    await assert.rejects(f.session.sftp.handleControl({
      type: 'sftp_upload_start', requestId: 'u1', path: '/tmp/x', size: 1, overwrite: false, permissions,
    }), /Invalid upload permissions/);
  }
  assert.equal(calls.length, 0);
  await f.session.sftp.handleControl({
    type: 'sftp_upload_start', requestId: 'u1', path: '/tmp/x', size: 1, overwrite: false, permissions: 0o751,
  });
  await f.session.sftp.handleControl({
    type: 'sftp_upload_start', requestId: 'u2', path: '/tmp/y', size: 1, overwrite: true,
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]!.slice(0, 4), ['u1', '/tmp/x', 1, false]);
  assert.equal((calls[0]![5] as { permissions?: number }).permissions, 0o751);
  assert.equal((calls[1]![5] as { permissions?: number }).permissions, undefined);
  f.session.close(true);
});
test('server lifetime deadline closes an abandoned CLI connection and clears timers', async () => {
  const f = fixture('sftp', { timeoutMs: 1000 });
  await f.session.start();
  await new Promise(resolve => setTimeout(resolve, 1050));
  assert.equal(f.closed(), true);
  assert.equal(f.messages.at(-1).event, 'session_timeout');
  assert.equal(f.session.lifetimeTimer, null);
});
