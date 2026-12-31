import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { parseConnectMessage } from '../src/types.ts';

const bundle = await build({ stdin: { contents: "export * from './src/backend/session.ts';", resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' }, bundle: true, format: 'esm', platform: 'neutral', write: false });
const { SSHSession } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const base = { type: 'connect', host: 'example.com', port: 22, username: 'root', authMethod: 'password', password: 'test' };
function fixture(mode: string, extra = {}, options: { hooks?: any; headless?: boolean } = {}) {
  const messages: any[] = [], binary: Uint8Array[] = [], sent: Uint8Array[] = [];
  let closed = false;
  const config = parseConnectMessage({ ...base, mode, ...extra });
  const ws = {
    readyState: WebSocket.OPEN,
    send: (value: string | Uint8Array) => {
      if (typeof value === 'string') messages.push(JSON.parse(value));
      else binary.push(value);
    },
    close() {},
  };
  const socket = { close() { closed = true; }, writable: new WritableStream(), readable: new ReadableStream() };
  const session = new SSHSession(options.headless ? null : ws, socket, config, options.hooks);
  session.client.sendEncrypted = async (payload: Uint8Array) => { sent.push(payload); };
  session.client.sendChannelData = async (channel: any, chunk: any) => {
    const payload = new Uint8Array(chunk.payloadLength);
    channel.writeChannelDataPayload(payload, 0, chunk.source, chunk.sourceOffset, chunk.bytesConsumed);
    sent.push(payload);
  };
  session.client.phase = 'auth'; session.client.authRequestSent = true;
  return { session, messages, binary, sent, closed: () => closed };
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
test('exec limits, environment, and multiline commands are validated', () => {
  const defaults = parseConnectMessage({ ...base, mode: 'exec', command: 'cat', stdin: true });
  assert.equal(defaults.maxOutputBytes, 16 * 1024 * 1024);
  assert.equal(defaults.maxStdinBytes, 16 * 1024 * 1024);
  assert.equal(defaults.env, undefined);
  const configured = parseConnectMessage({
    ...base, mode: 'exec', command: 'echo one\necho two', stdin: true,
    maxOutputBytes: 64 * 1024 * 1024, maxStdinBytes: 64 * 1024 * 1024,
    env: { LANG: 'C.UTF-8', EMPTY: '' },
  });
  assert.equal(configured.command, 'echo one\necho two');
  assert.equal(configured.maxOutputBytes, 64 * 1024 * 1024);
  assert.equal(configured.maxStdinBytes, 64 * 1024 * 1024);
  assert.deepEqual(configured.env, { LANG: 'C.UTF-8', EMPTY: '' });
  assert.equal(parseConnectMessage({ ...base, mode: 'exec', command: 'cat', maxOutputBytes: 1 }).maxOutputBytes, 1);
  for (const extra of [
    { mode: 'exec', command: 'x'.repeat(4097) },
    { mode: 'exec', command: 'yes\0no' },
    { mode: 'exec', command: 'true', maxOutputBytes: 0 },
    { mode: 'exec', command: 'true', maxOutputBytes: 64 * 1024 * 1024 + 1 },
    { mode: 'exec', command: 'true', maxOutputBytes: 1.5 },
    { mode: 'sftp', maxOutputBytes: 1 },
    { mode: 'exec', command: 'true', maxStdinBytes: 1 },
    { mode: 'exec', command: 'true', stdin: true, maxStdinBytes: 0 },
    { mode: 'exec', command: 'true', stdin: true, maxStdinBytes: 64 * 1024 * 1024 + 1 },
    { mode: 'exec', command: 'true', env: [] },
    { mode: 'exec', command: 'true', env: 'A=1' },
    { mode: 'sftp', env: { A: '1' } },
    { mode: 'exec', command: 'true', env: { 'A-B': '1' } },
    { mode: 'exec', command: 'true', env: JSON.parse('{"__proto__":"1"}') },
    { mode: 'exec', command: 'true', env: { A: 1 } },
    { mode: 'exec', command: 'true', env: { A: 'x\0y' } },
    { mode: 'exec', command: 'true', env: { A: 'x'.repeat(4097) } },
    { mode: 'exec', command: 'true', env: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`A${i}`, '1'])) },
    { mode: 'exec', command: 'true', env: { A: 'x'.repeat(4096), B: 'x'.repeat(4096), C: 'x'.repeat(1) } },
  ]) assert.throws(() => parseConnectMessage({ ...base, ...extra }), Error, JSON.stringify(extra).slice(0, 80));
});
test('exec stdin streams bounded binary input with flow control and deferred EOF', async () => {
  const f = fixture('exec', { command: 'cat', stdin: true });
  await f.session.client.handleAuth(52, new Uint8Array([52]));
  await assert.rejects(f.session.handleClientMessage(new ArrayBuffer(1)), /not ready/);
  await f.session.handleChannel(91, frame(91, [0, 42, 4, 32768]));
  await f.session.handleChannel(99, frame(99, [0]));
  const readyFrames = f.messages.filter(message => message.type === 'ready');
  assert.equal(readyFrames.length, 1);
  assert.deepEqual(Object.keys(readyFrames[0]!).sort(), ['timings', 'type']);
  for (const key of ['dnsMs', 'tcpMs', 'kexMs', 'authMs', 'channelMs', 'totalMs']) {
    assert.equal(typeof readyFrames[0]!.timings[key], 'number', key);
    assert.ok(readyFrames[0]!.timings[key] >= 0, key);
  }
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
  const configured = fixture('exec', { command: 'cat', stdin: true, maxStdinBytes: 8 });
  await configured.session.client.handleAuth(52, new Uint8Array([52]));
  await configured.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
  await configured.session.handleChannel(99, frame(99, [0]));
  await configured.session.handleClientMessage(new ArrayBuffer(5));
  await assert.rejects(configured.session.handleClientMessage(new ArrayBuffer(4)), /Exec input limit exceeded \(8 bytes\)/);
  configured.session.close(true);
  const g = fixture('exec', { command: 'cat' });
  await g.session.client.handleAuth(52, new Uint8Array([52]));
  await g.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
  await g.session.handleChannel(99, frame(99, [0]));
  assert.equal(g.sent.at(-1)![0], 96);
  await assert.rejects(g.session.handleClientMessage(new ArrayBuffer(1)), /disabled/);
  await assert.rejects(g.session.handleClientMessage(JSON.stringify({ type: 'exec_eof' })), /disabled/);
  g.session.close(true);
});
test('exec sends environment variables before a multiline command', async () => {
  const f = fixture('exec', { command: 'echo one\necho two', env: { LANG: 'C.UTF-8', ZED: '' } });
  try {
    await f.session.client.handleAuth(52, new Uint8Array([52]));
    await f.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
    assert.deepEqual(f.sent.map(payload => payload[0]), [90, 98, 98, 98]);
    const lang = Buffer.from(f.sent[1]!).toString('latin1');
    const zed = Buffer.from(f.sent[2]!).toString('latin1');
    assert.ok(lang.includes('LANG') && lang.includes('C.UTF-8'));
    assert.ok(zed.includes('ZED'));
    assert.deepEqual([...f.sent[1]!.slice(9, 13)], [0x65, 0x6e, 0x76, 0x00]);
    assert.ok(Buffer.from(f.sent[3]!).toString('latin1').endsWith('echo one\necho two'));
  } finally { f.session.close(true); }
});
test('exec output uses raw tagged binary frames and releases the SSH window only on client ack', async () => {
  const f = fixture('exec', { command: 'cat', stdin: true, maxOutputBytes: 1024 });
  try {
    await f.session.client.handleAuth(52, new Uint8Array([52]));
    await f.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
    await f.session.handleChannel(99, frame(99, [0]));
    const count = (type: number) => f.sent.filter(payload => payload[0] === type).length;
    const adjustsBefore = count(93);
    await f.session.handleChannel(94, data(94, 'hello'));
    assert.equal(count(93), adjustsBefore);
    assert.equal(f.binary.length, 1);
    assert.equal(f.binary[0]![0], 1);
    assert.equal(Buffer.from(f.binary[0]!.subarray(1)).toString(), 'hello');
    await f.session.handleClientMessage(JSON.stringify({ type: 'exec_output_ack', bytes: 5 }));
    assert.equal(count(93), adjustsBefore + 1);
    assert.deepEqual([...f.sent.at(-1)!], [93, 0, 0, 0, 42, 0, 0, 0, 5]);
    await f.session.handleChannel(95, data(95, 'err'));
    assert.equal(f.binary.length, 2);
    assert.equal(f.binary[1]![0], 2);
    assert.equal(Buffer.from(f.binary[1]!.subarray(1)).toString(), 'err');
    assert.equal(count(93), adjustsBefore + 1);
    await f.session.handleClientMessage(JSON.stringify({ type: 'exec_output_ack', bytes: 8 }));
    assert.deepEqual([...f.sent.at(-1)!], [93, 0, 0, 0, 42, 0, 0, 0, 3]);
    await assert.rejects(f.session.handleClientMessage(JSON.stringify({ type: 'exec_output_ack', bytes: 7 })), /Invalid exec output acknowledgement/);
    await assert.rejects(f.session.handleClientMessage(JSON.stringify({ type: 'exec_output_ack', bytes: 9 })), /Invalid exec output acknowledgement/);
    await assert.rejects(f.session.handleChannel(94, data(94, 'x'.repeat(1024))), /Exec output limit exceeded \(1024 bytes\)/);
  } finally { f.session.close(true); }
});
test('exec output acknowledgement is rejected outside exec mode', async () => {
  const f = fixture('sftp');
  f.session.state = 'ready';
  await assert.rejects(f.session.handleClientMessage(JSON.stringify({ type: 'exec_output_ack', bytes: 1 })), /only valid for exec/);
  f.session.close(true);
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
  assert.deepEqual(f.binary.map(m => [m[0] === 2 ? 'stderr' : 'stdout', Buffer.from(m.subarray(1)).toString()]), [['stdout', 'hello'], ['stderr', 'error']]);
  assert.deepEqual(f.messages.find(m => m.type === 'exec_result'), { type: 'exec_result', exitCode: 7, signal: null });
  assert.equal(f.closed(), true);
  assert.equal(f.session.keepaliveTimer, null);
});
test('SFTP-only authentication opens no shell or monitoring channel', async () => {
  const f = fixture('sftp'); f.session.setSFTPAttachUrl('/api/sftp?session=test&token=test');
  await f.session.client.handleAuth(52, new Uint8Array([52]));
  assert.equal(f.sent.length, 0);
  assert.equal(f.messages.length, 2);
  const [ready, attach] = f.messages;
  assert.equal(ready.type, 'ready');
  assert.equal(attach.type, 'sftp_attach');
  assert.equal(attach.url, '/api/sftp?session=test&token=test');
  for (const key of ['dnsMs', 'tcpMs', 'kexMs', 'authMs', 'channelMs', 'totalMs']) {
    assert.equal(typeof ready.timings[key], 'number', key);
    assert.ok(ready.timings[key] >= 0, key);
  }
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
test('headless exec hooks collect raw output, auto-ack windows, exit status and close', async () => {
  const outputs: Array<[boolean, string]> = [];
  let overflow = 0;
  let readyCount = 0;
  let result: any = null;
  let closeInfo: any = null;
  let adjusted = 0;
  const hooks = {
    execOutput: (chunk: Uint8Array, stderr: boolean) => outputs.push([stderr, Buffer.from(chunk).toString()]),
    execOutputOverflow: () => { overflow++; },
    execReady: () => { readyCount++; },
    execResult: (value: any) => { result = value; },
    autoAckExecOutput: true,
    onClose: (info: any) => { closeInfo = info; },
  };
  const f = fixture('exec', { command: 'echo hi', maxOutputBytes: 8 }, { headless: true, hooks });
  f.session.adjustLocalWindow = async () => { adjusted++; };
  await f.session.client.handleAuth(52, new Uint8Array([52]));
  await f.session.handleChannel(91, frame(91, [0, 42, 2 * 1024 * 1024, 32768]));
  await f.session.handleChannel(99, frame(99, [0]));
  await f.session.ready;
  assert.equal(readyCount, 1);
  await f.session.handleChannel(94, data(94, 'abcd'));
  await f.session.handleChannel(95, data(95, 'efgh'));
  assert.equal(adjusted, 2);
  await f.session.handleChannel(94, data(94, 'X'));
  assert.equal(overflow, 1);
  assert.deepEqual(outputs, [[false, 'abcd'], [true, 'efgh']]);
  const name = new TextEncoder().encode('exit-status');
  const request = new Uint8Array([...frame(98, [0, name.length]), ...name, 0, ...frame(0, [7]).subarray(1)]);
  await f.session.handleChannel(98, request);
  await f.session.handleChannel(97, frame(97, [0]));
  assert.deepEqual(result, { exitCode: 7, signal: null });
  assert.equal(closeInfo.normal, true);
  assert.equal(f.closed(), true);
  // 会话已关闭后 markExecReady 不应再次触发 ready。
  (f.session as any).markExecReady();
  assert.equal(readyCount, 1);
});
