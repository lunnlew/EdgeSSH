import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { encodeString, encodeUint32 } from '../src/ssh/utils.ts';

// The Worker resolves extensionless imports through its bundler, so bundle the same way here.
const result = await build({
  stdin: {
    contents: "export { SSHClient } from './src/ssh/client.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  write: false,
});
const { SSHClient } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

function fixture() {
  const output: Uint8Array[] = [];
  let closed = false;
  const events: string[] = [];
  const channels: { type: number; payload: Uint8Array }[] = [];
  const socket = {
    readable: new ReadableStream<Uint8Array>(),
    writable: new WritableStream<Uint8Array>({ write(chunk) { output.push(chunk); } }),
    close() { closed = true; },
  };
  const config = {
    type: 'connect' as const, host: '192.0.2.10', port: 22, username: 'root',
    authMethod: 'password' as const, password: 'test-only', cols: 80, rows: 24, term: 'xterm-256color',
  };
  const host = {
    status(event: string) { events.push(event); },
    notifyHostKey() {},
    async confirmHostKey() { return true; },
    async promptKeyboardInteractive() { return null; },
    async requestAgentSignature() { return ''; },
    async authenticated() { events.push('authenticated'); },
    async channelMessage(type: number, payload: Uint8Array) { channels.push({ type, payload }); },
    keepaliveReply() { events.push('keepalive'); },
    remoteClosed() { events.push('remote_closed'); },
  };
  const client = new SSHClient(socket, config, host);
  return { client, output, events, channels, closed: () => closed };
}

const packet = (payload: Uint8Array) => ({
  length: payload.length + 5,
  paddingLength: 4,
  payload,
  mac: new Uint8Array(),
});

test('version exchange bounds banners, accepts pre-banner lines and fragments the identification', async () => {
  const oversized = fixture().client;
  await assert.rejects(oversized.consume(new Uint8Array(8193).fill(0x41)), /banner is too large/);

  const oldVersion = fixture().client;
  await assert.rejects(oldVersion.consume(new TextEncoder().encode('SSH-1.5-legacy\r\n')),
    /does not support SSH 2.0/);
  assert.equal(oldVersion.phase, 'version');

  const f = fixture();
  const encoder = new TextEncoder();
  await f.client.sendVersion();
  assert.deepEqual(f.output[0], encoder.encode('SSH-2.0-CFWorkersWebSSH_1.0\r\n'));
  await f.client.consume(encoder.encode('pre-banner line\r\nSSH-2.0-Open'));
  assert.equal(f.client.phase, 'version');
  await f.client.consume(encoder.encode('SSH_9.0\r\n'));
  assert.equal(f.client.phase, 'kex');
  assert.equal(f.client.transport.getRemoteVersion(), 'SSH-2.0-OpenSSH_9.0');
  assert.deepEqual(f.events, ['version_ready']);
  assert.equal(f.client.localKex![0], 20); // SSH_MSG_KEXINIT was queued as plain framing.
  assert.equal(f.client.sendSequence, 1);
  assert.equal(f.output.length, 2);
  assert.ok(f.output[1].length > f.client.localKex!.length);
});

test('malformed transport control messages are rejected before host callbacks', async () => {
  const f = fixture();
  const invalid = [
    [[2, 0, 0, 0, 1, 0x41, 0], /Malformed SSH ignore message/],
    [[4, 2, 0, 0, 0, 0, 0, 0, 0, 0], /Malformed SSH debug message/],
    [[4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], /Malformed SSH debug message/],
    [[3, 0, 0, 0], /Malformed SSH unimplemented message/],
    [[1, 0, 0, 0, 0], /Malformed SSH disconnect message/],
    [[1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], /Malformed SSH disconnect message/],
    [[80, 0, 0, 0, 5, 0x41], /Malformed global request/],
    [[80, 0, 0, 0, 1, 0xff, 1], /Malformed global request name/],
    [[80, 0, 0, 0, 1, 0x61, 2], /Malformed global request reply flag/],
  ] as const;
  for (const [payload, pattern] of invalid) {
    await assert.rejects(f.client.handlePacket(packet(new Uint8Array(payload))), pattern);
  }
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.channels, []);
  assert.equal(f.output.length, 0);

  const valid = [
    [2, 0, 0, 0, 0],
    [4, 1, 0, 0, 0, 0, 0, 0, 0, 0],
    [3, 0, 0, 0, 1],
    [80, 0, 0, 0, 1, 0x61, 0],
  ] as const;
  for (const payload of valid) {
    await f.client.handlePacket(packet(new Uint8Array(payload)));
  }
  assert.deepEqual(f.events, []);
  assert.equal(f.client.phase, 'version');
  await f.client.handlePacket(packet(new Uint8Array([1, 0, 0, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0])));
  assert.deepEqual(f.events, ['remote_closed']);
});

test('global requests receive a failure reply only when requested and encrypted', async () => {
  const f = fixture();
  const payload = new Uint8Array(Buffer.concat([
    new Uint8Array([80]),
    encodeString('keepalive@openssh.com'),
    new Uint8Array([1]),
  ]));
  const sent: Uint8Array[] = [];
  f.client.sendEncrypted = async (data: Uint8Array) => { sent.push(data); };
  await f.client.handlePacket(packet(payload));
  assert.deepEqual(sent, []);

  f.client.encryptor = {} as never;
  await f.client.handlePacket(packet(payload));
  assert.deepEqual(sent, [new Uint8Array([82])]);

  const noReply = payload.slice();
  noReply[noReply.length - 1] = 0;
  await f.client.handlePacket(packet(noReply));
  assert.deepEqual(sent, [new Uint8Array([82])]);
});

test('authentication success before credentials is rejected and authenticated channels are delegated intact', async () => {
  const f = fixture();
  f.client.phase = 'auth';
  await assert.rejects(f.client.handlePacket(packet(new Uint8Array([52]))),
    /completed before credentials were sent/);
  assert.equal(f.client.phase, 'auth');
  assert.deepEqual(f.events, []);

  f.client.phase = 'authenticated';
  const payload = new Uint8Array([94, 0, 0, 0, 0, 0, 0, 0, 3, 1, 2, 3]);
  await f.client.handlePacket(packet(payload));
  assert.equal(f.channels.length, 1);
  assert.equal(f.channels[0].type, 94);
  assert.deepEqual(f.channels[0].payload, payload);
});
