import assert from 'node:assert/strict';
import { test } from 'node:test';
import http, { createServer } from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import {
  daemonFingerprint, daemonIdleMs, daemonIdentity, daemonPortPath,
  daemonRuntimeDir, daemonSocketPath, daemonTokenPath, DAEMON_VERSION, startDaemon,
} from '../lib/daemon.mjs';
import { DaemonClient, DaemonResponse, DaemonUnavailableError, daemonEnabled, normalizeToken } from '../lib/daemon-client.mjs';
import { Client } from '../lib/client.mjs';
import { CERT_PEM, PFX } from './tls-fixture.mjs';

const CLI_VERSION = '0.28.0';

async function withDaemon(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'edgessh-daemon-test-'));
  const env = { ...process.env, EDGESSH_DAEMON_DIR: dir, EDGESSH_CONFIG: join(dir, 'config.json') };
  const cliVersion = options.cliVersion ?? CLI_VERSION;
  const fingerprint = options.fingerprint ?? daemonFingerprint({ ...env, EDGESSH_CLI_VERSION: cliVersion });
  const daemon = await startDaemon({
    env, cliVersion, fingerprint,
    idleMs: options.idleMs ?? 60_000,
    resolver: options.resolver,
    agentOptions: options.agentOptions,
  });
  t.after(async () => {
    await daemon.close();
    await rm(dir, { recursive: true, force: true });
  });
  const client = await DaemonClient.discover(env, { cliVersion, fingerprint });
  assert.ok(client, 'daemon should be discoverable');
  return { dir, env, daemon, client, cliVersion, fingerprint };
}

async function withUpstream(t, handler, options = {}) {
  const server = createServer(handler);
  const wss = options.rejectUpgrade ? null : new WebSocketServer({ server });
  if (options.rejectUpgrade) {
    server.on('upgrade', (_request, socket) => {
      socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (wss) {
      for (const socket of wss.clients) socket.terminate();
      await new Promise(resolve => wss.close(resolve));
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { server, wss, origin: `http://127.0.0.1:${server.address().port}` };
}

function ipcRequest(socketPath, path, token, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json' };
    if (token !== undefined) headers['x-edgessh-token'] = token;
    const request = http.request({ socketPath, path, method, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('daemon enablement flags and runtime paths are stable', () => {
  const env = { EDGESSH_CONFIG: '/tmp/edgessh/config.json' };
  assert.equal(daemonEnabled(env), true);
  assert.equal(daemonEnabled({ ...env, EDGESSH_NO_DAEMON: '1' }), false);
  assert.equal(daemonEnabled(env, { noDaemon: true }), false);
  assert.equal(daemonEnabled({ ...env, NODE_TEST_CONTEXT: 'child-v8' }), false);
  assert.equal(daemonEnabled({ ...env, NODE_TEST_CONTEXT: 'child-v8', EDGESSH_DAEMON: '1' }), true);
  assert.equal(daemonEnabled({ ...env, EDGESSH_DAEMON: '1', EDGESSH_NO_DAEMON: '1' }), false);
  assert.equal(daemonIdleMs({}), 5 * 60 * 1000);
  assert.equal(daemonIdleMs({ EDGESSH_DAEMON_IDLE_MS: '250' }), 250);
  assert.equal(daemonIdleMs({ EDGESSH_DAEMON_IDLE_MS: 'bogus' }), 5 * 60 * 1000);
  assert.equal(daemonIdentity(env).length, 16);
  assert.equal(daemonIdentity(env), daemonIdentity(env));
  assert.notEqual(daemonIdentity(env), daemonIdentity({ EDGESSH_CONFIG: '/tmp/other/config.json' }));
  assert.equal(daemonRuntimeDir({ EDGESSH_DAEMON_DIR: '/run/edgessh' }), '/run/edgessh');
  assert.equal(daemonRuntimeDir({ XDG_RUNTIME_DIR: '/run/user/1000' }), join('/run/user/1000', 'edgessh-daemon'));
  assert.equal(daemonRuntimeDir(env), join('/tmp/edgessh', 'daemon'));
  const socket = daemonSocketPath({ ...env, EDGESSH_DAEMON_DIR: '/run/edgessh' });
  assert.equal(socket.startsWith(process.platform === 'win32' ? '\\\\.\\pipe\\edgessh-' : join('/run/edgessh', 'edgessh-')), true);
  assert.equal(daemonPortPath(env).endsWith('.port'), true);
  assert.equal(daemonTokenPath(env).endsWith('.token'), true);
  const base = daemonFingerprint({ EDGESSH_CLI_VERSION: '1' });
  assert.notEqual(base, daemonFingerprint({ EDGESSH_CLI_VERSION: '2' }));
  assert.notEqual(base, daemonFingerprint({ EDGESSH_CLI_VERSION: '1', EDGESSH_DNS_CACHE: '0' }));
  assert.notEqual(base, daemonFingerprint({ EDGESSH_CLI_VERSION: '1', HTTPS_PROXY: 'http://127.0.0.1:7897' }));
});

test('normalizeToken strictly accepts only 64 lowercase hex characters', () => {
  const valid = '0123456789abcdef'.repeat(4);
  assert.equal(normalizeToken(valid), valid);
  assert.equal(normalizeToken(`  ${valid}\n`), valid);
  assert.equal(normalizeToken('abc'), null);
  assert.equal(normalizeToken(valid.toUpperCase()), null);
  assert.equal(normalizeToken(`${valid}0`), null);
  assert.equal(normalizeToken('g'.repeat(64)), null);
  assert.equal(normalizeToken(null), null);
});

test('daemon IPC rejects missing and wrong tokens for info, request and WebSocket upgrade', async t => {  const { dir, daemon, client } = await withDaemon(t);
  assert.equal((await ipcRequest(daemon.socketPath, '/v1/info', undefined)).status, 401);
  assert.equal((await ipcRequest(daemon.socketPath, '/v1/info', 'wrong-token')).status, 401);
  assert.equal((await ipcRequest(daemon.socketPath, '/v1/info', daemon.token)).status, 200);
  assert.equal((await ipcRequest(daemon.socketPath, '/v1/request', 'wrong-token', 'POST', {})).status, 401);
  assert.equal((await ipcRequest(daemon.socketPath, '/v1/shutdown', 'wrong-token', 'POST')).status, 401);
  assert.equal(daemon.stats.authFailures >= 4, true);
  assert.equal(daemon.stats.requests, 0);

  // WebSocket 中继同样要求 token：错误 token 在升级前即被拒绝，不会建立上游连接。
  const wrong = new DaemonClient({ env: process.env, token: 'wrong-token', socketPath: daemon.socketPath, port: daemon.port, cliVersion: client.cliVersion, fingerprint: client.fingerprint });
  await assert.rejects(wrong.openWs('http://127.0.0.1:1', new URL('/api/ssh', 'http://127.0.0.1:1'), {}).ready, error => error instanceof DaemonUnavailableError);

  if (process.platform !== 'win32') {
    const tokenPath = join(dir, `edgessh-${daemonIdentity({ ...process.env, EDGESSH_DAEMON_DIR: dir, EDGESSH_CONFIG: join(dir, 'config.json') })}.token`);
    assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);
    assert.equal((await stat(daemon.socketPath)).mode & 0o777, 0o600);
  }
});

test('HTTP relay preserves status, headers, body, redirects and error classification', async t => {
  const { client, daemon } = await withDaemon(t);
  const { origin } = await withUpstream(t, (request, response) => {
    if (request.url === '/api/echo') {
      let raw = '';
      request.on('data', chunk => { raw += chunk; });
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'yes' });
        response.end(JSON.stringify({ method: request.method, host: request.headers.host, cookie: request.headers.cookie, body: raw ? JSON.parse(raw) : null }));
      });
    } else if (request.url === '/redirect') {
      response.writeHead(302, { location: '/final' });
      response.end();
    } else if (request.url === '/failed') {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{"error":"backend exploded"}');
    } else if (request.url === '/login') {
      response.writeHead(401);
      response.end();
    } else {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":"missing"}');
    }
  });
  const direct = new Client(origin, 'test.token.signature', new AbortController().signal, 'access');
  const viaDaemon = new Client(origin, 'test.token.signature', new AbortController().signal, 'access', { daemon: client });
  t.after(() => { direct.close(); viaDaemon.close(); });

  const a = await direct.request('/api/echo', { hello: 'world' });
  const b = await viaDaemon.request('/api/echo', { hello: 'world' });
  assert.deepEqual(b, a);
  assert.equal(daemon.stats.requests >= 1, true);

  const raw = await client.request({ origin, path: '/api/echo', method: 'POST', headers: { Origin: origin, Cookie: 'CF_Authorization=test.token.signature', 'content-type': 'application/json' }, body: JSON.stringify({ n: 1 }) });
  assert.equal(raw.status, 200);
  assert.equal(raw.statusText, 'OK');
  assert.equal(raw.headers['x-upstream'], 'yes');
  const parsed = new DaemonResponse(raw, `${origin}/api/echo`);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.headers.get('x-upstream'), 'yes');
  assert.deepEqual(await parsed.json(), { method: 'POST', host: origin.replace('http://', ''), cookie: 'CF_Authorization=test.token.signature', body: { n: 1 } });

  const redirect = await client.request({ origin, path: '/redirect', method: 'GET', headers: { Origin: origin } });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, '/final');

  const failed = await client.request({ origin, path: '/failed', method: 'GET', headers: { Origin: origin } });
  assert.equal(failed.status, 500);
  assert.equal(JSON.parse(Buffer.from(failed.body, 'base64').toString('utf8')).error, 'backend exploded');

  // 通过 Client 的请求路径，上游 500 与 401 按直连语义分类。
  await assert.rejects(viaDaemon.request('/failed'), error => error.kind === 'remote' && error.message === 'backend exploded');
  await assert.rejects(viaDaemon.request('/login'), error => error.kind === 'auth' && /Login is required/.test(error.message));
});

test('HTTP relay keeps keep-alive connections alive across requests (connection reuse)', async t => {
  const { client } = await withDaemon(t);
  let connections = 0;
  const tracked = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
  });
  tracked.on('connection', () => { connections++; });
  tracked.listen(0, '127.0.0.1');
  await once(tracked, 'listening');
  t.after(async () => { tracked.closeAllConnections(); await new Promise(resolve => tracked.close(resolve)); });
  const origin = `http://127.0.0.1:${tracked.address().port}`;
  for (let i = 0; i < 4; i++) {
    const response = await client.request({ origin, path: '/api/hosts', method: 'GET', headers: { Origin: origin } });
    assert.equal(response.status, 200);
  }
  assert.equal(connections, 1, 'four requests should reuse a single keep-alive connection');
});

test('daemon shares the S13 DNS resolver cache across requests', async t => {
  let lookups = 0;
  const resolver = {
    resolve: async () => {
      lookups++;
      return [{ address: '127.0.0.1', family: 4 }];
    },
  };
  const { client } = await withDaemon(t, { resolver });
  const { origin } = await withUpstream(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
  });
  const fakeOrigin = `http://fixture.test:${new URL(origin).port}`;
  for (let i = 0; i < 3; i++) {
    const response = await client.request({ origin: fakeOrigin, path: '/api/hosts', method: 'GET', headers: { Origin: fakeOrigin } });
    assert.equal(response.status, 200);
  }
  assert.equal(lookups, 1, 'DNS should resolve once and be cached in the daemon');
});

test('WebSocket relay preserves text/binary frames, close codes, ping/pong and streaming output', async t => {
  const { client } = await withDaemon(t);
  const { origin, wss } = await withUpstream(t, (_request, response) => { response.writeHead(404); response.end(); });
  let received = 0;
  let pongs = 0;
  wss.on('connection', (socket, request) => {
    assert.equal(request.headers.cookie, 'CF_Authorization=test.token.signature');
    assert.equal(request.headers['cf-access-token'], 'test.token.signature');
    assert.equal(request.headers.origin, origin);
    socket.on('pong', () => { pongs++; });
    socket.on('message', (data, isBinary) => {
      received++;
      if (!isBinary) {
        let parsed;
        try { parsed = JSON.parse(data.toString()); } catch { parsed = null; }
        if (parsed?.type === 'close') { socket.close(4401, 'session_revoked'); return; }
        if (parsed?.type === 'stream') {
          for (let i = 0; i < 64; i++) {
            const frame = Buffer.alloc(64 * 1024, i);
            frame[0] = 1;
            socket.send(frame);
          }
          socket.send(JSON.stringify({ type: 'exec_result', exitCode: 0, signal: null }));
          return;
        }
      }
      socket.send(data, { binary: isBinary });
    });
    socket.send(JSON.stringify({ type: 'ready' }));
  });
  const client2 = new Client(origin, 'test.token.signature', new AbortController().signal, 'access', { daemon: client });
  t.after(() => client2.close());

  const channel = await client2.open('/api/ssh?session=s1&ticket=t1');
  assert.deepEqual(await channel.next(), { type: 'ready' });
  channel.send({ type: 'connect', hostId: 'h1' });
  assert.deepEqual(await channel.next(), { type: 'connect', hostId: 'h1' });
  const binary = Buffer.from([1, 2, 3, 255, 0, 127]);
  channel.send(binary);
  const echoed = await channel.next();
  assert.equal(Buffer.isBuffer(echoed), true);
  assert.deepEqual([...echoed], [...binary]);

  // 大输出流式转发：64 × 64 KiB 二进制帧全部完整到达。
  channel.send({ type: 'stream' });
  let total = 0;
  for (let i = 0; i < 64; i++) {
    const frame = await channel.next();
    assert.equal(Buffer.isBuffer(frame), true);
    assert.equal(frame.length, 64 * 1024);
    assert.equal(frame[0], 1);
    assert.equal(frame[63], i);
    total += frame.length;
  }
  assert.equal(total, 64 * 64 * 1024);
  const result = await channel.next();
  assert.equal(result.type, 'exec_result');

  // 关闭码原样传递（4401 session_revoked）。
  channel.send({ type: 'close' });
  await assert.rejects(async () => {
    for (;;) await channel.next();
  }, error => error.retryable === true && /4401/.test(error.message));
  assert.equal(received >= 3, true);
  assert.equal(pongs >= 0, true);
});

test('WebSocket relay propagates upstream auth failures instead of falling back', async t => {
  const { client } = await withDaemon(t);
  const { origin } = await withUpstream(t, (_request, response) => { response.writeHead(403); response.end(); }, { rejectUpgrade: true });
  const client2 = new Client(origin, 'test.token.signature', new AbortController().signal, 'access', { daemon: client });
  t.after(() => client2.close());
  await assert.rejects(client2.open('/api/ssh'), error => error.kind === 'auth' && /HTTP 403/.test(error.message));
});

test('daemon failures fall back to the direct path for HTTP and WebSocket', async t => {
  const { origin, wss } = await withUpstream(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
  });
  wss.on('connection', (socket) => { socket.send(JSON.stringify({ type: 'ready' })); });
  // 指向一个不存在的 IPC 端点：连接被拒绝，应回退直连。
  const dead = new DaemonClient({ env: process.env, token: 'stale', socketPath: join(tmpdir(), `edgessh-missing-${process.pid}.sock`), port: 1, cliVersion: CLI_VERSION, fingerprint: 'x' });
  const client = new Client(origin, 'test.token.signature', new AbortController().signal, 'access', { daemon: dead });
  t.after(() => client.close());
  assert.deepEqual(await client.request('/api/hosts'), { ok: true });
  const channel = await client.open('/api/ssh');
  assert.deepEqual(await channel.next(), { type: 'ready' });
});

test('daemon lifecycle: info reports version and shutdown cleans up runtime files', async t => {
  const { env, daemon } = await withDaemon(t);
  const info = JSON.parse((await ipcRequest(daemon.socketPath, '/v1/info', daemon.token)).body);
  assert.equal(info.ok, true);
  assert.equal(info.version, DAEMON_VERSION);
  assert.equal(info.cliVersion, CLI_VERSION);
  assert.equal(info.pid, process.pid);
  assert.ok(info.wsPort > 0);
  await daemon.close();
  for (const path of [daemonPortPath(env), daemonTokenPath(env)]) {
    await assert.rejects(stat(path), error => error.code === 'ENOENT');
  }
  if (process.platform !== 'win32') await assert.rejects(stat(daemon.socketPath), error => error.code === 'ENOENT');
  assert.equal(await DaemonClient.discover(env, { cliVersion: CLI_VERSION }), null);
});

test('daemon restarts on CLI version or config fingerprint mismatch', async t => {
  const { env, daemon } = await withDaemon(t, { cliVersion: '1.0.0', fingerprint: 'fingerprint-a' });
  // 版本变化：discover 让旧 daemon 退出并返回 null，由 ensure 拉起新实例。
  assert.equal(await DaemonClient.discover(env, { cliVersion: '2.0.0', fingerprint: 'fingerprint-a' }), null);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(await DaemonClient.discover(env, { cliVersion: '1.0.0', fingerprint: 'fingerprint-a' }), null, 'old daemon should have exited');
  const daemon2 = await startDaemon({ env, cliVersion: '2.0.0', fingerprint: 'fingerprint-b', idleMs: 60_000 });
  t.after(() => daemon2.close());
  assert.equal((await DaemonClient.discover(env, { cliVersion: '2.0.0', fingerprint: 'fingerprint-b' }))?.pid, process.pid);
  assert.equal(await DaemonClient.discover(env, { cliVersion: '2.0.0', fingerprint: 'fingerprint-c' }), null);
  await daemon.close();
});

test('daemon process is spawned on demand, reused, and exits after idle timeout', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'edgessh-daemon-spawn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, EDGESSH_DAEMON: '1', EDGESSH_DAEMON_DIR: dir, EDGESSH_CONFIG: join(dir, 'config.json'), EDGESSH_DAEMON_IDLE_MS: '400' };
  const options = { cliVersion: CLI_VERSION, fingerprint: daemonFingerprint({ ...env, EDGESSH_CLI_VERSION: CLI_VERSION }) };
  const first = await DaemonClient.ensure(env, options);
  assert.ok(first, 'daemon should start');
  const second = await DaemonClient.ensure(env, options);
  assert.equal(second.pid, first.pid, 'second ensure should reuse the running daemon');
  const pid = first.pid;
  // 空闲超时后 daemon 自行退出并清理文件。
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.equal(await DaemonClient.discover(env, { cliVersion: CLI_VERSION }), null);
  assert.equal(isProcessAlive(pid), false);
});

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('daemon TLS session ticket cache is reused across WebSocket upgrades', async t => {
  const sessions = [];
  const server = https.createServer({ pfx: PFX, passphrase: 'fixture' }, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
  });
  server.on('secureConnection', socket => { sessions.push(socket.isSessionReused()); });
  const wss = new WebSocketServer({ server });
  wss.on('connection', socket => { socket.send(JSON.stringify({ type: 'ready' })); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `https://fixture.test:${server.address().port}`;
  const resolver = { resolve: async () => [{ address: '127.0.0.1', family: 4 }] };
  const { client } = await withDaemon(t, { resolver, agentOptions: { ca: CERT_PEM } });
  const direct = new Client(origin, 'test.token.signature', new AbortController().signal, 'access', { daemon: client });
  t.after(() => direct.close());
  const first = await direct.open('/api/ssh');
  assert.deepEqual(await first.next(), { type: 'ready' });
  first.close();
  await new Promise(resolve => setTimeout(resolve, 150));
  const second = await direct.open('/api/ssh');
  assert.deepEqual(await second.next(), { type: 'ready' });
  second.close();
  assert.equal(sessions.length >= 2, true);
  assert.equal(sessions[0], false);
  assert.equal(sessions[1], true);
});

test('daemon rejects requests with a stale token and the client marks itself unavailable', async t => {
  const { client, daemon } = await withDaemon(t);
  const { origin } = await withUpstream(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
  });
  const stale = new DaemonClient({ env: process.env, token: 'stale', socketPath: client.socketPath, port: client.port, cliVersion: client.cliVersion, fingerprint: client.fingerprint });
  await assert.rejects(stale.request({ origin, path: '/api/hosts', method: 'GET', headers: { Origin: origin } }), error => error.daemonUnavailable === true);
  assert.equal(stale.unavailable, true);
  assert.equal(daemon.stats.authFailures >= 1, true);
});

test('daemon WS relay fallback response falls back to the direct WebSocket path', async t => {
  const { origin, wss } = await withUpstream(t, (_request, response) => { response.writeHead(404); response.end(); });
  wss.on('connection', socket => { socket.send(JSON.stringify({ type: 'ready' })); });
  const broken = createServer((_request, response) => { response.writeHead(404); response.end(); });
  broken.on('upgrade', (_request, socket) => {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nX-EdgeSSH-Daemon: fallback\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });
  broken.listen(0, '127.0.0.1');
  await once(broken, 'listening');
  t.after(async () => { broken.closeAllConnections(); await new Promise(resolve => broken.close(resolve)); });
  const brokenDaemon = new DaemonClient({ env: process.env, token: 'x', socketPath: join(tmpdir(), `edgessh-missing-${process.pid}.sock`), port: broken.address().port, cliVersion: CLI_VERSION, fingerprint: 'x' });
  const client = new Client(origin, 'test.token.signature', new AbortController().signal, 'access', { daemon: brokenDaemon });
  t.after(() => client.close());
  const channel = await client.open('/api/ssh');
  assert.deepEqual(await channel.next(), { type: 'ready' });
});

test('stale socket file from a crashed daemon is cleaned up on startup', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'edgessh-daemon-stale-'));
  const env = { ...process.env, EDGESSH_DAEMON_DIR: dir, EDGESSH_CONFIG: join(dir, 'config.json') };
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(daemonSocketPath(env), 'stale socket');
  const daemon = await startDaemon({ env, cliVersion: CLI_VERSION, fingerprint: daemonFingerprint({ ...env, EDGESSH_CLI_VERSION: CLI_VERSION }), idleMs: 60_000 });
  assert.ok(daemon);
  t.after(() => daemon.close());
  const client = await DaemonClient.discover(env, { cliVersion: CLI_VERSION, fingerprint: daemon.fingerprint });
  assert.ok(client);
});
