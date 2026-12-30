import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer, createConnection } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  checkForwardPorts, normalizeForwardConfig, parseSavedForwardProfile, validateForwardProfileName,
} from '../lib/forward.mjs';

const cliToken = 'edgessh_cli_' + 'D'.repeat(43);
const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check, timeout = 3_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition');
    await sleep(5);
  }
}

async function tempDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-forward-profile-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function cleanEnv(configPath) {
  const env = { ...process.env, EDGESSH_CONFIG: configPath };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  return env;
}

test('forward profile helpers validate names, listeners and saved profiles', () => {
  assert.equal(validateForwardProfileName('web-1.ok'), 'web-1.ok');
  for (const name of ['', '-bad', 'bad name', 'x'.repeat(65), 'a/b']) {
    assert.throws(() => validateForwardProfileName(name), error => error.kind === 'usage');
  }
  const normalized = normalizeForwardConfig({
    bind: '::1',
    listeners: [
      { kind: 'tcp', localPort: 8080, remoteHost: 'db.internal', remotePort: 5432 },
      { kind: 'socks', localPort: 0 },
    ],
  });
  assert.deepEqual(normalized, {
    bind: '::1',
    listeners: [
      { kind: 'tcp', localPort: 8080, remoteHost: 'db.internal', remotePort: 5432 },
      { kind: 'socks', localPort: 0 },
    ],
  });
  assert.throws(() => normalizeForwardConfig({ bind: '0.0.0.0', listeners: [{ kind: 'socks', localPort: 1080 }] }), error => error.kind === 'usage');
  assert.throws(() => normalizeForwardConfig({ listeners: [] }), error => error.kind === 'usage');
  assert.throws(() => normalizeForwardConfig({ listeners: [{ kind: 'socks', localPort: 1080 }, { kind: 'socks', localPort: 1080 }] }), /Duplicate local port/);
  assert.throws(() => normalizeForwardConfig({ listeners: [{ kind: 'tcp', localPort: 8080, remoteHost: 'bad host', remotePort: 80 }] }), error => error.kind === 'usage');
  assert.throws(() => normalizeForwardConfig({ listeners: [{ kind: 'tcp', localPort: 8080, remoteHost: 'example.com', remotePort: 0 }] }), error => error.kind === 'usage');
  assert.throws(() => normalizeForwardConfig({ listeners: [{ kind: 'udp', localPort: 53 }] }), error => error.kind === 'usage');
  const profile = parseSavedForwardProfile('web', {
    host: 'prod', bind: '127.0.0.1', listeners: [{ kind: 'socks', localPort: 1080 }], savedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(profile.host, 'prod');
  assert.equal(profile.savedAt, '2026-01-01T00:00:00.000Z');
  assert.throws(() => parseSavedForwardProfile('web', undefined), /Forward profile not found: web/);
  assert.throws(() => parseSavedForwardProfile('web', { host: '', listeners: [] }), /Invalid stored host/);
  assert.throws(() => parseSavedForwardProfile('web', { host: 'prod', listeners: [] }), /Invalid stored forward profile web/);

  const reverse = normalizeForwardConfig({
    bind: '127.0.0.1',
    listeners: [
      { kind: 'remote', remoteBind: '0.0.0.0', remotePort: 8080, host: '127.0.0.1', port: 80 },
      { kind: 'remote', remotePort: 0, host: '10.0.0.5', port: 5432 },
    ],
  });
  assert.deepEqual(reverse.listeners, [
    { kind: 'remote', remoteBind: '0.0.0.0', remotePort: 8080, host: '127.0.0.1', port: 80 },
    { kind: 'remote', remoteBind: '127.0.0.1', remotePort: 0, host: '10.0.0.5', port: 5432 },
  ]);
  const reverseProfile = parseSavedForwardProfile('reverse', {
    host: 'prod', listeners: [{ kind: 'remote', remoteBind: '127.0.0.1', remotePort: 8080, host: '192.168.1.10', port: 8081 }],
  });
  assert.deepEqual(reverseProfile.listeners, [{ kind: 'remote', remoteBind: '127.0.0.1', remotePort: 8080, host: '192.168.1.10', port: 8081 }]);
  assert.throws(() => parseSavedForwardProfile('reverse', {
    host: 'prod', listeners: [{ kind: 'remote', remoteBind: '127.0.0.1', remotePort: 8080, host: 'example.com', port: 80 }],
  }), /loopback or intranet/);
  assert.throws(() => parseSavedForwardProfile('reverse', {
    host: 'prod', listeners: [{ kind: 'remote', remoteBind: '10.0.0.1', remotePort: 8080, host: '127.0.0.1', port: 80 }],
  }), /bind address/);
  assert.throws(() => normalizeForwardConfig({
    listeners: [
      { kind: 'remote', remotePort: 8080, host: '127.0.0.1', port: 80 },
      { kind: 'remote', remotePort: 8080, host: '127.0.0.1', port: 81 },
    ],
  }), /Duplicate remote port/);
});

test('checkForwardPorts validates remote listeners without binding local ports', async () => {
  const checks = await checkForwardPorts({
    bind: '127.0.0.1',
    listeners: [
      { kind: 'remote', remoteBind: '127.0.0.1', remotePort: 8080, host: '127.0.0.1', port: 80 },
      { kind: 'tcp', localPort: 0, remoteHost: 'example.com', remotePort: 443 },
    ],
  });
  assert.equal(checks.length, 2);
  assert.equal(checks[0].name, 'remote');
  assert.equal(checks[0].ok, true);
  assert.equal(checks[0].remotePort, 8080);
  assert.equal(checks[0].address, '127.0.0.1:8080');
  assert.match(checks[0].detail, /validated target 127\.0\.0\.1:80/);
  assert.equal(checks[1].name, 'port');
  assert.equal(checks[1].ok, true);
});

test('checkForwardPorts detects occupied ports and accepts ephemeral ports', async (t) => {
  const blocker = createTcpServer();
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  t.after(() => blocker.close());
  const occupied = blocker.address().port;
  const checks = await checkForwardPorts({
    bind: '127.0.0.1',
    listeners: [
      { kind: 'tcp', localPort: occupied, remoteHost: 'example.com', remotePort: 80 },
      { kind: 'socks', localPort: 0 },
    ],
  });
  assert.equal(checks.length, 2);
  assert.equal(checks[0].ok, false);
  assert.match(checks[0].error, /port already in use/);
  assert.equal(checks[0].localPort, occupied);
  assert.equal(checks[1].ok, true);
  assert.equal(checks[1].detail, 'ephemeral port assigned at run time');
});

test('forward save/list/remove manage local profiles without network or login', async t => {
  const directory = await tempDir(t);
  const configPath = join(directory, 'config.json');
  const env = cleanEnv(configPath);
  await writeFile(configPath, JSON.stringify({ origin: 'https://ssh.example.com', knownHosts: { k: 'v' }, tokens: { 'https://ssh.example.com': cliToken } }), { mode: 0o600 });
  const run = (args) => spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', timeout: 10_000 });

  const saved = run(['forward', 'save', 'web', 'prod', '--local', '8080:127.0.0.1:80', '--socks', '1080']);
  assert.equal(saved.status, 0, saved.stderr);
  const savedJson = JSON.parse(saved.stdout);
  assert.equal(savedJson.ok, true);
  assert.equal(savedJson.name, 'web');
  assert.equal(savedJson.host, 'prod');
  assert.deepEqual(savedJson.listeners, [
    { kind: 'tcp', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 80 },
    { kind: 'socks', localPort: 1080 },
  ]);
  assert.match(savedJson.savedAt, /^\d{4}-\d{2}-\d{2}T/);
  const stored = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(stored.origin, 'https://ssh.example.com');
  assert.deepEqual(stored.knownHosts, { k: 'v' });
  assert.equal(stored.forwards.web.host, 'prod');
  assert.equal(stored.forwards.web.bind, '127.0.0.1');

  const second = run(['forward', 'save', 'db', 'h-2', '--bind', '::1', '--local', '15432:db.internal:5432']);
  assert.equal(second.status, 0, second.stderr);
  const listed = run(['forward', 'list']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).forwards.map(profile => profile.name), ['db', 'web']);

  const removed = run(['forward', 'remove', 'web']);
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(JSON.parse(removed.stdout), { ok: true, name: 'web' });
  assert.deepEqual(JSON.parse(run(['forward', 'list']).stdout).forwards.map(profile => profile.name), ['db']);

  for (const [args, pattern] of [
    [['forward', 'save', 'bad/name', 'prod', '--socks', '1080'], /Forward profile name/],
    [['forward', 'save', 'web', 'prod'], /at least one --local, --socks or --remote/],
    [['forward', 'save', 'web', 'bad host', '--socks', '1080'], /Host must be a non-empty host ID or name/],
    [['forward', 'remove', 'missing'], /Forward profile not found: missing/],
    [['forward', 'run', 'missing'], /Forward profile not found: missing/],
    [['forward', 'check', 'missing'], /Forward profile not found: missing/],
    [['forward', 'list', 'extra'], /Invalid command or arguments/],
    [['forward', 'run', 'db', '--socks', '1080'], /only valid with forward/],
  ]) {
    const result = run(args);
    assert.equal(result.status, 2, `${args.join(' ')}\n${result.stderr}`);
    assert.match(result.stderr, /^edgessh: \[usage\] /);
    assert.match(result.stderr, pattern);
  }
});

async function startApi(options = {}) {
  const requests = [];
  const listener = createHttpServer((request, response) => {
    requests.push({ method: request.method, url: request.url });
    const json = (status, value) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
    if (request.url === '/api/health') return json(200, { authProvider: 'github' });
    if (options.unauthorized) return json(401, { error: 'expired' });
    if (request.url === '/api/hosts') return json(200, { hosts: options.hosts ?? [] });
    return json(404, { error: 'not found' });
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  return {
    origin: `http://127.0.0.1:${listener.address().port}`,
    requests,
    close: async () => { listener.closeAllConnections?.(); await new Promise(resolve => listener.close(resolve)); },
  };
}

function runBin(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

test('forward check reports host resolution and port availability without connecting SSH', async t => {
  const directory = await tempDir(t);
  const configPath = join(directory, 'config.json');
  const env = cleanEnv(configPath);
  const api = await startApi({ hosts: [{ id: 'h1', name: 'prod', host: '127.0.0.1', port: 22, username: 'root', authMethod: 'publickey' }] });
  t.after(() => api.close());
  await writeFile(configPath, JSON.stringify({ origin: api.origin, tokens: { [api.origin]: cliToken }, knownHosts: {} }), { mode: 0o600 });
  const run = (args) => runBin(['--url', api.origin, ...args], env);

  assert.equal((await run(['forward', 'save', 'web', 'prod', '--local', '0:example.com:80', '--socks', '0'])).status, 0);
  const healthy = await run(['forward', 'check', 'web']);
  assert.equal(healthy.status, 0, healthy.stderr);
  const healthyReport = JSON.parse(healthy.stdout);
  assert.equal(healthyReport.ok, true);
  assert.equal(healthyReport.name, 'web');
  assert.equal(healthyReport.host, 'prod');
  assert.deepEqual(healthyReport.checks.map(check => check.name), ['host', 'port', 'port']);
  assert.equal(healthyReport.checks[0].detail, 'prod (h1)');
  assert.equal(healthyReport.checks.every(check => check.ok), true);
  assert.deepEqual(api.requests.filter(request => request.url === '/api/session'), []);

  assert.equal((await run(['forward', 'save', 'ghost', 'missing-host', '--local', '0:example.com:80'])).status, 0);
  const missing = await run(['forward', 'check', 'ghost']);
  assert.equal(missing.status, 4);
  assert.match(missing.stderr, /edgessh: \[remote\] Forward health check failed for ghost/);
  const missingReport = JSON.parse(missing.stdout);
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.checks[0].ok, false);
  assert.match(missingReport.checks[0].error, /Host not found: missing-host/);

  const blocker = createTcpServer();
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  t.after(() => blocker.close());
  const occupied = blocker.address().port;
  assert.equal((await run(['forward', 'save', 'busy', 'prod', '--local', `${occupied}:example.com:80`])).status, 0);
  const busy = await run(['forward', 'check', 'busy']);
  assert.equal(busy.status, 4);
  const busyReport = JSON.parse(busy.stdout);
  assert.equal(busyReport.ok, false);
  const portCheck = busyReport.checks.find(check => check.name === 'port');
  assert.equal(portCheck.ok, false);
  assert.equal(portCheck.localPort, occupied);
  assert.match(portCheck.error, /port already in use/);

  const unauthorized = await startApi({ unauthorized: true });
  t.after(() => unauthorized.close());
  await writeFile(configPath, JSON.stringify({
    origin: api.origin, tokens: { [api.origin]: cliToken, [unauthorized.origin]: cliToken }, knownHosts: {},
    forwards: JSON.parse(await readFile(configPath, 'utf8')).forwards,
  }), { mode: 0o600 });
  const authResult = await runBin(['--url', unauthorized.origin, 'forward', 'check', 'web'], env);
  assert.equal(authResult.status, 3, authResult.stderr);
  assert.match(authResult.stderr, /^edgessh: \[auth\] /);
  assert.equal(authResult.stdout, '');
});

test('edgessh forward run executes a saved profile through a forward-mode session', async t => {
  const directory = await tempDir(t);
  const configPath = join(directory, 'config.json');
  const env = cleanEnv(configPath);
  const fingerprint = `SHA256:${'A'.repeat(43)}`;
  const seen = {};
  const listener = createHttpServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const json = (value) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      if (request.url === '/api/health') return json({ authProvider: 'github' });
      if (request.url === '/api/hosts') return json({ hosts: [{
        id: 'h1', name: 'prod', host: '127.0.0.1', port: 22, username: 'root', authMethod: 'publickey',
        fingerprint, hasCredential: true,
      }] });
      if (request.url === '/api/hosts/h1/credentials') return json({ privateKey: 'test-key' });
      if (request.url === '/api/session') {
        seen.sessionRequest = JSON.parse(body);
        return json({ sessionId: 's1', ticket: 't1' });
      }
      response.writeHead(404); response.end();
    });
  });
  const wss = new WebSocketServer({ server: listener });
  let sessionSocket;
  wss.on('connection', socket => {
    sessionSocket = socket;
    socket.on('message', (data, binary) => {
      if (binary) { socket.send(Buffer.from(data)); return; }
      const message = JSON.parse(data.toString());
      if (message.type === 'connect') {
        seen.connect = message;
        socket.send(JSON.stringify({ type: 'host_key', fingerprint, keyType: 'ssh-ed25519', trusted: false }));
      } else if (message.type === 'host_key_decision') {
        socket.send(JSON.stringify({ type: 'ready' }));
      } else if (message.type === 'forward_open') {
        seen.forwardOpen = message;
        socket.send(JSON.stringify({ type: 'forward_open_ok', id: message.id, creditBytes: 256 * 1024 }));
      }
    });
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const origin = `http://127.0.0.1:${listener.address().port}`;
  await writeFile(configPath, JSON.stringify({ origin, tokens: { [origin]: cliToken }, knownHosts: {} }), { mode: 0o600 });
  assert.equal(spawnSync(process.execPath, [bin, 'forward', 'save', 'web', 'prod', '--local', '0:example.com:8080'], { env, encoding: 'utf8' }).status, 0);
  const child = spawn(process.execPath, [bin, '--url', origin, 'forward', 'run', 'web'], { env });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  let socket;
  try {
    const match = await waitUntil(() => /Forwarding 127\.0\.0\.1:(\d+) -> example\.com:8080 via prod\n/.exec(stderr));
    const port = Number(match[1]);
    assert.equal(seen.sessionRequest.mode, 'forward');
    assert.equal(seen.connect.mode, 'forward');
    socket = await new Promise((resolve, reject) => {
      const connection = createConnection({ host: '127.0.0.1', port });
      connection.once('connect', () => resolve(connection));
      connection.once('error', reject);
    });
    const echoed = new Promise(resolve => socket.once('data', chunk => resolve(chunk.toString())));
    socket.write('saved profile');
    assert.equal(await echoed, 'saved profile');
    await waitUntil(() => seen.forwardOpen?.host === 'example.com' && seen.forwardOpen.port === 8080);
    socket.destroy();
    sessionSocket.close(1000, 'test end');
    const [code] = await once(child, 'close');
    assert.equal(code, 4, stderr);
  } finally {
    socket?.destroy();
    child.kill();
    sessionSocket?.terminate();
    listener.closeAllConnections?.();
    await new Promise((resolve) => wss.close(() => resolve()));
    listener.close();
  }
});
