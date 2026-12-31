// Run explicitly with: node --test tests/forward-remote.integration.mjs
// Real OpenSSH sshd: `edgessh forward --remote` (tcpip-forward / forwarded-tcpip reverse tunnel)
// uses an isolated loopback daemon and disposable keys, never the user's sshd.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createTcpServer, createConnection } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { WebSocketServer } from '../cli/node_modules/ws/wrapper.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const sshd = process.env.EDGESSH_TEST_SSHD || '/usr/sbin/sshd';
const requireSsh = process.env.EDGESSH_REQUIRE_SSH === '1';
let skip;
try {
  if (process.platform === 'win32') throw new Error('requires Unix OpenSSH');
  await access(sshd);
  const keygen = spawnSync('ssh-keygen', ['-?'], { stdio: 'ignore' });
  if (keygen.error) throw keygen.error;
} catch (error) {
  if (error.code === 'ENOENT' || process.platform === 'win32') {
    if (requireSsh) throw new Error(`EDGESSH_REQUIRE_SSH=1 requires ${sshd} and ssh-keygen: ${error.message}`);
    skip = 'requires sshd and ssh-keygen';
  }
}

async function freePort() {
  const listener = createTcpServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

// 与 tests/ssh-kex.integration.mjs 相同的临时 sshd 启动方式：独立回环端口、一次性密钥。
async function startOpenSSH(directory, hostKey, authorizedKeysPath, extraConfig = []) {
  const port = await freePort();
  const config = join(directory, `sshd-${port}.config`);
  // sshd_config 对同一指令取第一个出现的值：extraConfig 放在基础块之前以便覆盖默认值。
  await writeFile(config, [
    ...extraConfig,
    `Port ${port}`,
    'ListenAddress 127.0.0.1',
    `HostKey "${hostKey}"`,
    `PidFile "${join(directory, `sshd-${port}.pid`)}"`,
    `AuthorizedKeysFile "${authorizedKeysPath}"`,
    `AllowUsers ${userInfo().username}`,
    'StrictModes no',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'UsePAM no',
    'PermitRootLogin prohibit-password',
    'AllowTcpForwarding yes',
    'GatewayPorts no',
    'X11Forwarding no',
    'LogLevel DEBUG1',
    '',
  ].join('\n'));
  const child = spawn(sshd, ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] });
  let logs = '';
  child.stderr.on('data', value => { logs += value; });
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`OpenSSH did not start: ${logs}`)), 5000);
    const onData = () => { if (logs.includes('Server listening on')) finish(); };
    const onExit = () => finish(new Error(`OpenSSH exited before listening: ${logs}`));
    const onError = error => finish(error);
    function finish(error) {
      clearTimeout(timer);
      child.stderr.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      if (error) reject(error); else resolve();
    }
    child.stderr.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });
  try { await ready; } catch (error) { child.kill(); throw error; }
  return {
    port,
    logs: () => logs,
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    },
  };
}

test('edgessh forward --remote reaches a local target through real OpenSSH sshd', { skip, timeout: 120_000 }, async t => {
  const bundle = await build({
    stdin: {
      contents: "export * from './src/backend/session.ts'; export { parseConnectMessage } from './src/types.ts';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const { SSHSession, parseConnectMessage } = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
  );
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-forward-remote-'));
  const key = join(directory, 'user-key');
  const hostKey = join(directory, 'host-key');
  const tcp = new Set();
  let child;
  let api;
  let sshServer;
  let targetServer;
  let wss;
  try {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { stdio: 'ignore' });
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey], { stdio: 'ignore' });
    const authorizedKeysPath = join(directory, 'authorized_keys');
    await writeFile(authorizedKeysPath, await readFile(`${key}.pub`, 'utf8'));
    const privateKey = await readFile(key, 'utf8');
    const hostBlob = Buffer.from((await readFile(`${hostKey}.pub`, 'utf8')).trim().split(/\s+/)[1], 'base64');
    const fingerprint = `SHA256:${createHash('sha256').update(hostBlob).digest('base64').replace(/=+$/, '')}`;
    sshServer = await startOpenSSH(directory, hostKey, authorizedKeysPath);

    // 本机回环目标：反向隧道最终桥接到的 HTTP 服务。
    targetServer = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('c6-reverse-target-ok');
    });
    targetServer.listen(0, '127.0.0.1');
    await once(targetServer, 'listening');
    const targetPort = targetServer.address().port;

    // EdgeSSH API/WS 桩：forward 模式的 SSHSession 直连真实 sshd。
    const id = 'b2222222-2222-4222-8222-222222222222';
    const host = { id, name: 'fixture', host: '127.0.0.1', port: sshServer.port, username: userInfo().username, authMethod: 'publickey', termType: 'xterm', fingerprint, hasCredential: true };
    api = createServer((request, response) => {
      const origin = `http://127.0.0.1:${api.address().port}`;
      response.setHeader('content-type', 'application/json');
      if (request.url === '/api/health') {
        response.end(JSON.stringify({ authProvider: 'cloudflare' }));
        return;
      }
      assert.equal(request.headers.origin, origin);
      assert.equal(request.headers.cookie, 'CF_Authorization=test.token.value');
      const value = request.url === '/api/hosts' ? { hosts: [host] }
        : request.url === '/api/connect' ? { sessionId: 'test', ticket: 'test', host }
        : request.url === `/api/hosts/${id}/credentials` ? { privateKey }
        : request.url === '/api/session' ? { sessionId: 'test', ticket: 'test' }
        : { account: { id: 'test', username: 'test@example.com' }, provider: 'cloudflare' };
      response.end(JSON.stringify(value));
    });
    wss = new WebSocketServer({ noServer: true });
    const sessions = new Map();
    api.on('upgrade', (request, socket, head) => wss.handleUpgrade(request, socket, head, ws => {
      let session;
      ws.on('message', async (value, binary) => {
        try {
          if (session) return await session.handleClientMessage(binary ? Uint8Array.from(value).buffer : value.toString());
          const frame = JSON.parse(value.toString());
          const { type: _type, hostId: _hostId, ...options } = frame;
          const config = parseConnectMessage({
            type: 'connect', host: host.host, port: host.port, username: host.username,
            ...(options.authMethod === 'agent' ? {} : { authMethod: host.authMethod, privateKey }),
            ...options,
          });
          assert.equal(config.mode, 'forward');
          const connection = createConnection(sshServer.port, '127.0.0.1'); tcp.add(connection); connection.on('close', () => tcp.delete(connection));
          await once(connection, 'connect');
          session = new SSHSession(ws, { readable: Readable.toWeb(connection), writable: Writable.toWeb(connection), close() { connection.destroy(); } }, config);
          sessions.set('test', session);
          await session.start();
        } catch (error) { ws.send(JSON.stringify({ type: 'error', message: error.message })); ws.close(); }
      });
      ws.on('close', () => { session?.close(true); sessions.delete('test'); });
    }));
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    const origin = `http://127.0.0.1:${api.address().port}`;
    const environment = {
      ...process.env,
      EDGESSH_CONFIG: join(directory, 'cli.json'),
      EDGESSH_ACCESS_TOKEN: 'test.token.value',
    };
    const runCli = async (args) => {
      const child = spawn(process.execPath, [join(root, 'cli/bin.mjs'), '--url', origin, ...args], { env: environment });
      const stdoutChunks = [], stderrChunks = [];
      child.stdout.on('data', value => { stdoutChunks.push(value); });
      child.stderr.on('data', value => { stderrChunks.push(value); });
      child.stdin.on('error', () => {});
      const [code] = await once(child, 'close');
      for (let i = 0; tcp.size && i < 20; i++) await new Promise(resolve => setTimeout(resolve, 10));
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      assert.equal(tcp.size, 0, `leaked SSH socket after ${args.join(' ')}: ${stderr}`);
      return { code, stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr };
    };

    await t.test('remote bind forwards loopback traffic through the tunnel to the local target', async () => {
      const remotePort = await freePort();
      const dynamicPort = await freePort();
      child = spawn(process.execPath, [join(root, 'cli/bin.mjs'), '--url', origin, 'forward', 'fixture',
        '--remote', `${remotePort}:127.0.0.1:${targetPort}`,
        '--remote', `0:127.0.0.1:${targetPort}`], { env: environment });
      let stderr = '';
      child.stderr.on('data', value => { stderr += value.toString(); });
      const bound = [];
      for (let attempt = 0; attempt < 100 && bound.length < 2; attempt++) {
        for (const match of stderr.matchAll(/Remote forwarding 127\.0\.0\.1:(\d+) -> 127\.0\.0\.1:\d+ via fixture/g)) {
          const port = Number(match[1]);
          if (!bound.includes(port)) bound.push(port);
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(bound.length, 2, `missing remote forwarding lines: ${stderr}`);
      assert.ok(bound.includes(remotePort), `static bind missing: ${stderr}`);
      const dynamicBound = bound.find(port => port !== remotePort);
      assert.ok(dynamicBound && dynamicBound >= 1024, `dynamic bind missing: ${stderr}`);

      // 远端访问绑定端口：sshd 打开 forwarded-tcpip，经 DO/CLI 桥回本机目标。
      for (const port of [remotePort, dynamicBound]) {
        const result = await new Promise((resolve, reject) => {
          const request = httpRequest({ host: '127.0.0.1', port, path: '/' }, response => {
            let body = '';
            response.on('data', chunk => { body += chunk; });
            response.on('end', () => resolve({ status: response.statusCode, body }));
          });
          request.on('error', reject);
          request.setTimeout(10_000, () => request.destroy(new Error('tunnel request timed out')));
          request.end();
        });
        assert.equal(result.status, 200, String(result.status));
        assert.equal(result.body, 'c6-reverse-target-ok');
      }

      // Ctrl+C：退出码 130，SSH socket 释放，远端监听随会话关闭而消失。
      child.kill('SIGINT');
      const [code] = await once(child, 'close');
      child = undefined;
      assert.equal(code, 130, stderr);
      for (let i = 0; tcp.size && i < 20; i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(tcp.size, 0);
      // sshd 已释放监听端口。
      const reclaim = createTcpServer();
      await new Promise((resolve, reject) => {
        reclaim.once('error', reject);
        reclaim.listen(remotePort, '127.0.0.1', () => { reclaim.close(resolve); });
      });
    });

    await t.test('forward check validates remote listeners without opening an SSH session', async () => {
      const saved = await runCli(['forward', 'save', 'reverse', 'fixture', '--remote', `${await freePort()}:127.0.0.1:${targetPort}`]);
      assert.equal(saved.code, 0, saved.stderr);
      const sessionsBefore = sessions.size;
      const checked = await runCli(['forward', 'check', 'reverse']);
      assert.equal(checked.code, 0, checked.stderr);
      const report = JSON.parse(checked.stdout);
      assert.equal(report.ok, true);
      assert.equal(report.host, 'fixture');
      assert.equal(report.checks.length, 2);
      const remoteCheck = report.checks.find(entry => entry.name === 'remote');
      assert.ok(remoteCheck);
      assert.equal(remoteCheck.ok, true);
      assert.equal(remoteCheck.kind, 'remote');
      assert.equal(sessions.size, sessionsBefore, 'forward check must not open an SSH session');
    });

    await t.test('sshd without AllowTcpForwarding fails the run with a remote error', async () => {
      const denied = await startOpenSSH(directory, hostKey, authorizedKeysPath, ['AllowTcpForwarding no']);
      try {
        const deniedHost = { ...host, port: denied.port };
        // 复用同一 API 桩：切换 hosts 返回值不可行，改为独立 API 实例。
        const stubApi = createServer((request, response) => {
          const origin = `http://127.0.0.1:${stubApi.address().port}`;
          response.setHeader('content-type', 'application/json');
          if (request.url === '/api/health') return response.end(JSON.stringify({ authProvider: 'cloudflare' }));
          assert.equal(request.headers.cookie, 'CF_Authorization=test.token.value');
          const value = request.url === '/api/hosts' ? { hosts: [deniedHost] }
            : request.url === '/api/connect' ? { sessionId: 'test', ticket: 'test', host: deniedHost }
            : request.url === `/api/hosts/${id}/credentials` ? { privateKey }
            : request.url === '/api/session' ? { sessionId: 'test', ticket: 'test' }
            : { account: { id: 'test' }, provider: 'cloudflare' };
          response.end(JSON.stringify(value));
        });
        const stubWss = new WebSocketServer({ noServer: true });
        stubApi.on('upgrade', (request, socket, head) => stubWss.handleUpgrade(request, socket, head, ws => {
          let session;
          ws.on('message', async (value, binary) => {
            try {
              if (session) return await session.handleClientMessage(binary ? Uint8Array.from(value).buffer : value.toString());
              const frame = JSON.parse(value.toString());
              const { type: _type, hostId: _hostId, ...options } = frame;
              const config = parseConnectMessage({
                type: 'connect', host: deniedHost.host, port: deniedHost.port, username: deniedHost.username,
                ...(options.authMethod === 'agent' ? {} : { authMethod: deniedHost.authMethod, privateKey }),
                ...options,
              });
              const connection = createConnection(denied.port, '127.0.0.1'); tcp.add(connection); connection.on('close', () => tcp.delete(connection));
              await once(connection, 'connect');
              session = new SSHSession(ws, { readable: Readable.toWeb(connection), writable: Writable.toWeb(connection), close() { connection.destroy(); } }, config);
              await session.start();
            } catch (error) { ws.send(JSON.stringify({ type: 'error', message: error.message })); ws.close(); }
          });
          ws.on('close', () => { session?.close(true); });
        }));
        stubApi.listen(0, '127.0.0.1');
        await once(stubApi, 'listening');
        const stubOrigin = `http://127.0.0.1:${stubApi.address().port}`;
        const deniedRemotePort = await freePort();
        const result = await new Promise((resolve) => {
          const inner = spawn(process.execPath, [join(root, 'cli/bin.mjs'), '--url', stubOrigin, 'forward', 'fixture',
            '--remote', `${deniedRemotePort}:127.0.0.1:${targetPort}`], { env: { ...environment, EDGESSH_CONFIG: join(directory, 'cli-denied.json') } });
          let innerStderr = '';
          inner.stderr.on('data', value => { innerStderr += value.toString(); });
          inner.stdout.resume();
          inner.on('close', (code) => resolve({ code, stderr: innerStderr }));
        });
        assert.equal(result.code, 4, result.stderr);
        assert.match(result.stderr, /edgessh: \[remote\] /);
        assert.match(result.stderr, /rejected|failed/i);
        for (let i = 0; tcp.size && i < 20; i++) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(tcp.size, 0);
        stubWss.close();
        stubApi.closeAllConnections?.();
        await new Promise(resolve => stubApi.close(resolve));
      } finally {
        await denied.close();
      }
    });
  } finally {
    if (child) { child.kill('SIGKILL'); }
    for (const socket of wss?.clients ?? []) socket.terminate();
    for (const socket of tcp) socket.destroy();
    wss?.close();
    api?.closeAllConnections?.();
    await new Promise(resolve => (api ? api.close(resolve) : resolve()));
    targetServer?.closeAllConnections?.();
    await new Promise(resolve => (targetServer ? targetServer.close(resolve) : resolve()));
    await sshServer?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
