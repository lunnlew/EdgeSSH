import assert from 'node:assert/strict';
import { test } from 'node:test';
import http, { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { DaemonClient, normalizeToken } from '../lib/daemon-client.mjs';
import { daemonSocketPath, daemonTokenPath } from '../lib/daemon.mjs';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));
const CLI_TOKEN = ['edgessh', 'cli', Array(43).fill('A').join('')].join('_');

async function startWorkerStub(t) {
  const seen = { connect: 0, sshConnections: 0, sftpConnections: 0 };
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/api/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"authProvider":"github"}');
      return;
    }
    if (url.pathname === '/api/hosts') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        hosts: [{ id: 'h1', name: 'host-one', group: 'g', host: '10.0.0.1', port: 22, username: 'u', authMethod: 'password', hasCredential: true, fingerprint: null }],
      }));
      return;
    }
    if (url.pathname === '/api/connect') {
      seen.connect++;
      let raw = '';
      request.on('data', chunk => { raw += chunk; });
      request.on('end', () => {
        const body = JSON.parse(raw || '{}');
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          sessionId: `sess-${body.mode ?? 'connect'}`,
          ticket: 'ticket-1',
          host: { id: 'h1', name: 'host-one', host: '10.0.0.1', port: 22, username: 'u' },
        }));
      });
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{"error":"missing"}');
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket, request) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/api/sftp') {
      seen.sftpConnections++;
      socket.on('message', (data, binary) => {
        if (binary) return;
        const message = JSON.parse(data.toString());
        if (message.type === 'sftp_init') socket.send(JSON.stringify({ type: 'sftp_ready' }));
        else if (message.type === 'sftp_list') socket.send(JSON.stringify({ type: 'sftp_list_result', requestId: message.requestId, entries: [{ name: 'a.txt', type: 'file', size: 3 }] }));
      });
      return;
    }
    if (url.pathname !== '/api/ssh') { socket.close(1008, 'unknown path'); return; }
    seen.sshConnections++;
    socket.on('message', (data, binary) => {
      if (binary) return;
      const message = JSON.parse(data.toString());
      if (message.type !== 'connect') return;
      socket.send(JSON.stringify({ type: 'ready' }));
      if (message.mode === 'exec') {
        if (message.command?.includes('big')) {
          for (let i = 0; i < 64; i++) {
            const payload = Buffer.alloc(32 * 1024, 0x61 + (i % 26));
            const frame = Buffer.allocUnsafe(payload.length + 1);
            frame[0] = 1;
            payload.copy(frame, 1);
            socket.send(frame);
          }
          socket.send(JSON.stringify({ type: 'exec_result', exitCode: 0, signal: null }));
        } else {
          socket.send(Buffer.concat([Buffer.from([1]), Buffer.from('hello daemon\n')]));
          socket.send(Buffer.concat([Buffer.from([2]), Buffer.from('warn\n')]));
          socket.send(JSON.stringify({ type: 'exec_result', exitCode: 7, signal: null }));
        }
      } else if (message.mode === 'sftp') {
        socket.send(JSON.stringify({ type: 'sftp_attach', url: '/api/sftp?session=sess-sftp&ticket=ticket-1' }));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { origin: `http://127.0.0.1:${server.address().port}`, seen };
}

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

function daemonInfo(socketPath, token) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: '/v1/info', method: 'GET', headers: { 'x-edgessh-token': token } }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve(JSON.parse(body)));
    });
    request.on('error', reject);
    request.end();
  });
}

async function withWorkspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'edgessh-daemon-e2e-'));
  const config = join(dir, 'config.json');
  const daemonDir = join(dir, 'daemon');
  const baseEnv = {
    ...process.env,
    EDGESSH_TOKEN: CLI_TOKEN,
    EDGESSH_ACCESS_TOKEN: '',
    EDGESSH_CONFIG: config,
  };
  const daemonEnv = { ...baseEnv, EDGESSH_DAEMON: '1', EDGESSH_DAEMON_DIR: daemonDir, EDGESSH_DAEMON_IDLE_MS: '15000' };
  t.after(async () => {
    try {
      const token = normalizeToken(await readFile(daemonTokenPath(daemonEnv), 'utf8').catch(() => null));
      if (token) await DaemonClient.shutdown(daemonSocketPath(daemonEnv), token);
      await new Promise(resolve => setTimeout(resolve, 250));
    } catch { /* best effort */ }
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, config, daemonDir, baseEnv, daemonEnv };
}

test('exec via daemon matches the direct path for JSON output and exit code', async t => {
  const { origin } = await startWorkerStub(t);
  const { baseEnv, daemonEnv, daemonDir } = await withWorkspace(t);
  const args = ['--url', origin, 'exec', 'h1', '--json', '--', 'echo hi'];
  const direct = await runCli(args, { ...baseEnv, EDGESSH_NO_DAEMON: '1' });
  const viaDaemon = await runCli(args, daemonEnv);
  assert.equal(viaDaemon.code, direct.code);
  assert.equal(direct.code, 7);
  assert.equal(viaDaemon.stderr, direct.stderr);
  assert.equal(viaDaemon.stdout, direct.stdout);
  assert.deepEqual(JSON.parse(viaDaemon.stdout), { stdout: 'hello daemon\n', stderr: 'warn\n', exitCode: 7, signal: null });

  // daemon 确实被使用：token 文件存在且统计到 HTTP 与 WebSocket 请求。
  const daemonToken = normalizeToken(await readFile(daemonTokenPath(daemonEnv), 'utf8'));
  assert.ok(daemonToken);
  assert.match(daemonToken, /^[0-9a-f]{64}$/);
  const status = await daemonInfo(daemonSocketPath(daemonEnv), daemonToken);
  assert.equal(status.ok, true);
  assert.equal(status.stats.requests >= 1, true);
  assert.equal(status.stats.upgrades >= 1, true);
  assert.ok(daemonDir.length > 0);
});

test('exec --json-stream large output via daemon matches direct path', async t => {
  const { origin } = await startWorkerStub(t);
  const { baseEnv, daemonEnv } = await withWorkspace(t);
  const args = ['--url', origin, 'exec', 'h1', '--json-stream', '--max-output', '4194304', '--', 'echo big'];
  const direct = await runCli(args, { ...baseEnv, EDGESSH_NO_DAEMON: '1' });
  const viaDaemon = await runCli(args, daemonEnv);
  assert.equal(viaDaemon.code, 0);
  assert.equal(direct.code, 0);
  assert.equal(viaDaemon.stderr, direct.stderr);
  assert.equal(viaDaemon.stdout, direct.stdout);
  const events = viaDaemon.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events[0].type, 'start');
  assert.equal(events[1].type, 'stdout');
  assert.equal(events.at(-1).type, 'exit');
  assert.equal(events.at(-1).bytes.stdout, 64 * 32 * 1024);
});

test('sftp ls via daemon matches direct path and reuses one daemon across processes', async t => {
  const { origin } = await startWorkerStub(t);
  const { baseEnv, daemonEnv } = await withWorkspace(t);
  const args = ['--url', origin, 'ls', 'h1', '/'];
  const direct = await runCli(args, { ...baseEnv, EDGESSH_NO_DAEMON: '1' });
  const first = await runCli(args, daemonEnv);
  const second = await runCli(args, daemonEnv);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stderr, direct.stderr);
  assert.equal(first.stdout, direct.stdout);
  assert.equal(second.stdout, first.stdout);
  const parsed = JSON.parse(first.stdout);
  assert.equal(parsed.type, 'sftp_list_result');
  assert.deepEqual(parsed.entries, [{ name: 'a.txt', type: 'file', size: 3 }]);
});

test('--timings output shape is preserved through the daemon', async t => {
  const { origin } = await startWorkerStub(t);
  const { baseEnv, daemonEnv } = await withWorkspace(t);
  const args = ['--url', origin, 'exec', 'h1', '--json', '--timings', '--', 'echo hi'];
  const direct = await runCli(args, { ...baseEnv, EDGESSH_NO_DAEMON: '1' });
  const viaDaemon = await runCli(args, daemonEnv);
  assert.equal(viaDaemon.code, direct.code);
  assert.equal(viaDaemon.stdout, direct.stdout);
  assert.match(viaDaemon.stderr, /edgessh timing: .*connect=.*WS open=.*SSH ready=.*total=/);
  assert.match(direct.stderr, /edgessh timing: .*connect=.*WS open=.*SSH ready=.*total=/);
});

test('EDGESSH_NO_DAEMON=1 and --no-daemon skip the daemon entirely', async t => {
  const { origin } = await startWorkerStub(t);
  const { dir, baseEnv } = await withWorkspace(t);
  const args = ['--url', origin, 'hosts'];
  const noDaemonEnv = { ...baseEnv, EDGESSH_NO_DAEMON: '1', EDGESSH_DAEMON: '1', EDGESSH_DAEMON_DIR: join(dir, 'daemon-disabled') };
  const off = await runCli(args, noDaemonEnv);
  assert.equal(off.code, 0, off.stderr);
  await assert.rejects(stat(daemonTokenPath(noDaemonEnv)), error => error.code === 'ENOENT');

  const flagEnv = { ...baseEnv, EDGESSH_DAEMON: '1', EDGESSH_DAEMON_DIR: join(dir, 'daemon-flag') };
  const flag = await runCli([...args, '--no-daemon'], flagEnv);
  assert.equal(flag.code, 0, flag.stderr);
  assert.equal(flag.stdout, off.stdout);
  await assert.rejects(stat(daemonTokenPath(flagEnv)), error => error.code === 'ENOENT');
});

test('daemon unavailable (invalid runtime dir) seamlessly falls back to direct', async t => {
  const { origin } = await startWorkerStub(t);
  const { dir, baseEnv } = await withWorkspace(t);
  const notADirectory = join(dir, 'not-a-dir');
  await writeFile(notADirectory, 'x');
  const env = { ...baseEnv, EDGESSH_DAEMON: '1', EDGESSH_DAEMON_DIR: notADirectory };
  const args = ['--url', origin, 'hosts'];
  const direct = await runCli(args, { ...baseEnv, EDGESSH_NO_DAEMON: '1' });
  const fallback = await runCli(args, env);
  assert.equal(fallback.code, 0, fallback.stderr);
  assert.equal(fallback.stdout, direct.stdout);
  assert.equal(fallback.stderr, direct.stderr);
});
