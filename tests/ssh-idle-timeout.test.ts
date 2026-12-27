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
const base = { type: 'connect', host: 'example.com', port: 22, username: 'root', authMethod: 'password', password: 'test' };

function fixture(extra = {}, hooks?: any) {
  const messages: any[] = [];
  const binary: Uint8Array[] = [];
  let closed = false;
  const config = parseConnectMessage({ ...base, ...extra });
  const ws = hooks === null
    ? null
    : { readyState: WebSocket.OPEN, send: (value: string | Uint8Array) => {
      if (typeof value === 'string') messages.push(JSON.parse(value));
      else binary.push(value);
    }, close() {} };
  const socket = { close() { closed = true; }, writable: new WritableStream(), readable: new ReadableStream() };
  const session = new SSHSession(ws, socket, config, hooks ?? undefined);
  session.client.sendEncrypted = async () => {};
  return { session, messages, binary, closed: () => closed };
}

function idleEvent(messages: any[]) {
  return messages.find(m => m.type === 'status' && m.event === 'idle_timeout');
}

test('interactive terminal closes after inactivity and heartbeat ping does not extend it', async () => {
  const f = fixture();
  f.session.interactiveIdleTimeoutMs = 120;
  f.session.markReady();
  await new Promise(resolve => setTimeout(resolve, 60));
  await f.session.handleClientMessage(JSON.stringify({ type: 'ping' }));
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(f.closed(), true);
  assert.equal(idleEvent(f.messages)?.message, 'SSH session closed after 0 minutes of inactivity');
});

test('terminal input and output refresh the inactivity timer', async () => {
  const f = fixture();
  f.session.interactiveIdleTimeoutMs = 140;
  f.session.markReady();
  await new Promise(resolve => setTimeout(resolve, 90));
  await f.session.handleClientMessage(JSON.stringify({ type: 'input', data: 'a' }));
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(f.closed(), false);
  f.session.sendRaw(new TextEncoder().encode('output'));
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(f.closed(), false);
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.equal(f.closed(), true);
  assert.ok(idleEvent(f.messages));
});

test('CLI exec/SFTP and headless jump sessions are exempt from interactive idle timeout', async () => {
  for (const extra of [{ mode: 'exec', command: 'true' }, { mode: 'sftp' }]) {
    const f = fixture(extra);
    f.session.interactiveIdleTimeoutMs = 40;
    f.session.markReady();
    await new Promise(resolve => setTimeout(resolve, 90));
    assert.equal(f.closed(), false);
    assert.equal(idleEvent(f.messages), undefined);
    f.session.close(true);
  }
  const jump = fixture({ mode: 'forward' }, null);
  jump.session.interactiveIdleTimeoutMs = 40;
  jump.session.state = 'ready';
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(jump.closed(), false);
  jump.session.close(true);
});

test('interactive ProxyJump target session still honors idle timeout', async () => {
  const f = fixture({}, { label: 'target' });
  f.session.interactiveIdleTimeoutMs = 80;
  f.session.markReady();
  await new Promise(resolve => setTimeout(resolve, 130));
  assert.equal(f.closed(), true);
  assert.ok(idleEvent(f.messages));
});

test('sendRaw 直接转发基于独立缓冲区的载荷视图而不整包复制', () => {
  const f = fixture();
  const packet = new Uint8Array(32);
  packet.set([1, 2, 3, 4], 10);
  const payload = packet.subarray(10, 14);
  f.session.sendRaw(payload);
  assert.equal(f.binary.length, 1);
  assert.equal(f.binary[0], payload);
  assert.equal(f.binary[0]!.buffer, packet.buffer);
  assert.deepEqual([...f.binary[0]!], [1, 2, 3, 4]);
});
