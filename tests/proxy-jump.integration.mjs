// End-to-end two-layer SSH test: headless jump session + direct-tcpip channel + target session.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { once } from 'node:events';
import { build } from 'esbuild';
import { sshFixture } from './fixtures/cli-ssh-server.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundle = await build({
  stdin: {
    contents: "export * from './src/backend/session.ts'; export * from './src/forwarding/channel.ts'; export { parseConnectMessage } from './src/types.ts';",
    resolveDir: root, loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SSHSession, parseConnectMessage } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

function fingerprintOf(keyFile) {
  const blob = Buffer.from(execFileSync('ssh-keygen', ['-y', '-f', keyFile], { encoding: 'utf8' }).trim().split(/\s+/)[1], 'base64');
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

class ChannelByteStream {
  constructor(forward) {
    this.forward = forward;
    this.readable = forward.readable;
    this.writable = new WritableStream({ write: async (chunk) => forward.write(chunk) });
  }
  close() { void this.forward.close().catch(() => undefined); }
}

test('single-hop ProxyJump: headless jump SSH carries target SSH over direct-tcpip', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-proxytest-'));
  const jumpKey = join(directory, 'jump-host-key');
  const targetKey = join(directory, 'target-host-key');
  const userKey = join(directory, 'user-key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', jumpKey]);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', targetKey]);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', userKey]);
  const privateKey = await readFile(userKey, 'utf8');
  // 跳板机的 direct-tcpip 只转发到本机回环；真实场景中目标为内网主机非标准端口。
  const jumpServer = await sshFixture(await readFile(jumpKey), directory, { forwardToLoopback: true });
  const targetServer = await sshFixture(await readFile(targetKey), directory);

  const messages = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send(value) {
      messages.push(typeof value === 'string'
        ? JSON.parse(value)
        : { type: 'exec_output', stream: value[0] === 2 ? 'stderr' : 'stdout', data: Buffer.from(value.subarray(1)).toString('base64') });
    },
    close() { this.readyState = WebSocket.CLOSED; },
  };
  const jumpEvents = [];
  let jumpSocket;
  let jumpSession;
  let targetSession;
  try {
    const jumpConfig = parseConnectMessage({
      type: 'connect', host: 'jump.example.com', port: jumpServer.port, username: 'ops',
      authMethod: 'publickey', privateKey, expectedFingerprint: fingerprintOf(jumpKey),
      cols: 120, rows: 40, mode: 'forward',
    });
    jumpSocket = createConnection(jumpServer.port, '127.0.0.1');
    await once(jumpSocket, 'connect');
    const jumpStream = {
      readable: Readable.toWeb(jumpSocket),
      writable: Writable.toWeb(jumpSocket),
      close() { jumpSocket.destroy(); },
    };
    jumpSession = new SSHSession(null, jumpStream, jumpConfig, {
      label: 'jump',
      status: (event, message) => jumpEvents.push({ event, message }),
      confirmHostKey: async () => true,
    });
    await jumpSession.start();
    await jumpSession.ready;
    assert.equal(jumpEvents.some((item) => item.event === 'authenticating'), true);

    const forward = await jumpSession.openForward(targetServer.port, '172.30.0.50', { idleTimeoutMs: 0 });
    const targetConfig = parseConnectMessage({
      type: 'connect', host: '172.30.0.50', port: targetServer.port, username: 'root',
      authMethod: 'publickey', privateKey, expectedFingerprint: fingerprintOf(targetKey),
      cols: 120, rows: 40, mode: 'exec', command: 'echo proxyjump-ok',
    });
    targetSession = new SSHSession(ws, new ChannelByteStream(forward), targetConfig);
    await targetSession.start();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ProxyJump exec timed out')), 20_000);
      const check = () => {
        if (messages.some((item) => item.type === 'exec_result')) { clearTimeout(timer); resolve(); }
        else if (messages.some((item) => item.type === 'error')) { clearTimeout(timer); reject(new Error(JSON.stringify(messages.find((item) => item.type === 'error')))); }
        else setTimeout(check, 20);
      };
      check();
    });
    const stdout = messages.filter((item) => item.type === 'exec_output' && item.stream === 'stdout')
      .map((item) => Buffer.from(item.data, 'base64').toString()).join('');
    assert.equal(stdout.trim(), 'proxyjump-ok');
    assert.equal(messages.find((item) => item.type === 'exec_result')?.exitCode, 0);
  } finally {
    targetSession?.close(true);
    jumpSession?.close(true);
    await jumpServer.close();
    await targetServer.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test('multi-hop ProxyJump: two jump SSH sessions chain direct-tcpip channels to the target', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-multihop-'));
  const outerKey = join(directory, 'outer-jump-key');
  const innerKey = join(directory, 'inner-jump-key');
  const targetKey = join(directory, 'target-host-key');
  const userKey = join(directory, 'user-key');
  for (const key of [outerKey, innerKey, targetKey, userKey]) {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  }
  const privateKey = await readFile(userKey, 'utf8');
  const outerServer = await sshFixture(await readFile(outerKey), directory, { forwardToLoopback: true });
  const innerServer = await sshFixture(await readFile(innerKey), directory, { forwardToLoopback: true });
  const targetServer = await sshFixture(await readFile(targetKey), directory);

  const messages = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send(value) {
      messages.push(typeof value === 'string'
        ? JSON.parse(value)
        : { type: 'exec_output', stream: value[0] === 2 ? 'stderr' : 'stdout', data: Buffer.from(value.subarray(1)).toString('base64') });
    },
    close() { this.readyState = WebSocket.CLOSED; },
  };
  const outerEvents = [];
  const innerEvents = [];
  let outerSocket;
  let outerSession;
  let innerSession;
  let targetSession;
  try {
    const outerConfig = parseConnectMessage({
      type: 'connect', host: 'jump.example.com', port: outerServer.port, username: 'ops',
      authMethod: 'publickey', privateKey, expectedFingerprint: fingerprintOf(outerKey),
      cols: 120, rows: 40, mode: 'forward',
    });
    const innerConfig = parseConnectMessage({
      type: 'connect', host: '172.30.0.20', port: innerServer.port, username: 'ops',
      authMethod: 'publickey', privateKey, expectedFingerprint: fingerprintOf(innerKey),
      cols: 120, rows: 40, mode: 'forward',
    });
    const targetConfig = parseConnectMessage({
      type: 'connect', host: '172.30.0.50', port: targetServer.port, username: 'root',
      authMethod: 'publickey', privateKey, expectedFingerprint: fingerprintOf(targetKey),
      cols: 120, rows: 40, mode: 'exec', command: 'echo multihop-ok',
      jump: {
        host: 'jump.example.com', port: outerServer.port, username: 'ops', authMethod: 'publickey', privateKey,
        expectedFingerprint: fingerprintOf(outerKey),
        jump: {
          host: '172.30.0.20', port: innerServer.port, username: 'ops', authMethod: 'publickey', privateKey,
          expectedFingerprint: fingerprintOf(innerKey),
        },
      },
    });
    assert.equal(targetConfig.jump?.jump?.host, '172.30.0.20');

    outerSocket = createConnection(outerServer.port, '127.0.0.1');
    await once(outerSocket, 'connect');
    const outerStream = {
      readable: Readable.toWeb(outerSocket),
      writable: Writable.toWeb(outerSocket),
      close() { outerSocket.destroy(); },
    };
    outerSession = new SSHSession(null, outerStream, outerConfig, {
      label: 'jump', hopIndex: 1,
      status: (event, message) => outerEvents.push({ event, message }),
      confirmHostKey: async () => true,
    });
    await outerSession.start();
    await outerSession.ready;
    assert.equal(outerEvents.some((item) => item.event === 'authenticating'), true);

    const innerForward = await outerSession.openForward(innerServer.port, '172.30.0.20', { idleTimeoutMs: 0 });
    innerSession = new SSHSession(null, new ChannelByteStream(innerForward), innerConfig, {
      label: 'jump', hopIndex: 2,
      status: (event, message) => innerEvents.push({ event, message }),
      confirmHostKey: async () => true,
    });
    await innerSession.start();
    await innerSession.ready;
    assert.equal(innerEvents.some((item) => item.event === 'authenticating'), true);

    const targetForward = await innerSession.openForward(targetServer.port, '172.30.0.50', { idleTimeoutMs: 0 });
    const { jump: _jump1, ...targetConnect } = targetConfig;
    const { jump: _jump2, ...targetSessionConfig } = targetConnect;
    targetSession = new SSHSession(ws, new ChannelByteStream(targetForward), targetSessionConfig);
    await targetSession.start();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('multi-hop ProxyJump exec timed out')), 20_000);
      const check = () => {
        if (messages.some((item) => item.type === 'exec_result')) { clearTimeout(timer); resolve(); }
        else if (messages.some((item) => item.type === 'error')) { clearTimeout(timer); reject(new Error(JSON.stringify(messages.find((item) => item.type === 'error')))); }
        else setTimeout(check, 20);
      };
      check();
    });
    const stdout = messages.filter((item) => item.type === 'exec_output' && item.stream === 'stdout')
      .map((item) => Buffer.from(item.data, 'base64').toString()).join('');
    assert.equal(stdout.trim(), 'multihop-ok');
    assert.equal(messages.find((item) => item.type === 'exec_result')?.exitCode, 0);
  } finally {
    targetSession?.close(true);
    innerSession?.close(true);
    outerSession?.close(true);
    await outerServer.close();
    await innerServer.close();
    await targetServer.close();
    await rm(directory, { recursive: true, force: true });
  }
});
