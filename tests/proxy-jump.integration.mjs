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
    send(value) { messages.push(typeof value === 'string' ? JSON.parse(value) : value); },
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
