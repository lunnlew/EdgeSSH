import assert from 'node:assert/strict';
import { test } from 'node:test';
import http, { createServer } from 'node:http';
import https from 'node:https';
import { WebSocketServer } from 'ws';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client, messageError } from '../lib/client.mjs';
import { authFor, health, siteOrigin } from '../lib/config.mjs';

async function server(handler, run) {
  const http = createServer(handler); http.listen(0, '127.0.0.1'); await once(http, 'listening');
  try { await run(`http://127.0.0.1:${http.address().port}`); }
  finally { http.closeAllConnections(); await new Promise(resolve => http.close(resolve)); }
}

test('health distinguishes GitHub, Access interception, and network or server failures', async () => {
  const signal = new AbortController().signal;
  await server((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"authProvider":"github"}');
    }
  }, async origin => {
    assert.deepEqual(await health(origin, signal), { authProvider: 'github' });
  });
  await server((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(302, { location: '/cdn-cgi/access/login' });
      response.end();
    } else if (request.url === '/cdn-cgi/access/login') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html>Access sign-in</html>');
    }
  }, async origin => {
    assert.deepEqual(await health(origin, signal), { authProvider: 'cloudflare' });
  });
  await server((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end('{"error":"unavailable"}');
    }
  }, async origin => {
    await assert.rejects(health(origin, signal), error => error.kind === 'remote' && /HTTP 503/.test(error.message));
  });
  await server((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html>edge error</html>');
    }
  }, async origin => {
    await assert.rejects(health(origin, signal), error => error.kind === 'remote' && /Unexpected health response \(HTTP 200\)/.test(error.message));
  });
  await server((request, response) => {
    if (request.url === '/api/health') request.socket.destroy();
    else { response.writeHead(200); response.end(); }
  }, async origin => {
    await assert.rejects(health(origin, signal), error => error.kind === 'remote' && /Unable to reach .*\/api\/health/.test(error.message));
    await assert.rejects(authFor(origin, signal), error => error.kind === 'remote' && /Unable to reach/.test(error.message));
  });
  await assert.rejects(authFor('http://127.0.0.1:1', signal), error => error.kind === 'remote' && /Unable to reach/.test(error.message));
});
test('import --dry-run is accepted by the CLI option parser', async () => {
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('../bin.mjs', import.meta.url)),
    '--url', 'http://127.0.0.1:1',
    'import', '/nonexistent.edgessh', '--dry-run', '--passphrase-file', '/nonexistent-passphrase',
  ], { env: { ...process.env, EDGESSH_CONFIG: join(tmpdir(), 'edgessh-missing-config.json') } });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 4);
  assert.doesNotMatch(stderr, /Unknown option '--dry-run'/);
  assert.match(stderr, /Unable to reach .*\/api\/health/);
});
test('only HTTPS origins and loopback development URLs are accepted', () => {
  assert.equal(siteOrigin('https://ssh.example.com'), 'https://ssh.example.com');
  assert.equal(siteOrigin('http://localhost:8787'), 'http://localhost:8787');
  for (const value of ['http://example.com', 'https://user:secret@example.com', 'https://example.com/path', 'https://example.com/?token=secret']) assert.throws(() => siteOrigin(value), error => error.kind === 'usage');
});
test('Access HTTP redirects are refused and credentials never follow them', async () => {
  let redirected = false;
  await server((request, response) => {
    if (request.url === '/api/hosts') { response.writeHead(302, { location: '/stolen' }); response.end(); }
    else { redirected = true; response.end(); }
  }, async origin => {
    const client = new Client(origin, 'test.token.signature', new AbortController().signal);
    await assert.rejects(client.request('/api/hosts'), /login/);
  });
  assert.equal(redirected, false);
});
test('HTTP and server error frames preserve auth/remote/transfer classification details', async () => {
  const auth = messageError({ type: 'error', event: 'read_error', message: 'SSH authentication failed', retryable: false });
  assert.equal(auth.kind, 'auth');
  assert.equal(auth.retryable, false);
  assert.equal(auth.event, 'read_error');
  const remote = messageError({ type: 'error', event: 'session_timeout', message: 'CLI session timed out' });
  assert.equal(remote.kind, 'remote');
  assert.equal(remote.retryable, true);
  assert.equal(remote.event, 'session_timeout');
  const sftp = messageError({ type: 'sftp_error', operation: 'upload', message: 'Permission denied', code: 3, reason: 'denied', conflict: true });
  assert.equal(sftp.kind, 'remote');
  assert.equal(sftp.sftp, true);
  assert.equal(sftp.operation, 'upload');
  assert.equal(sftp.code, 3);
  assert.equal(sftp.reason, 'denied');
  assert.equal(sftp.conflict, true);

  await server((request, response) => {
    if (request.url === '/login') { response.writeHead(401); response.end(); }
    else if (request.url === '/failed') { response.writeHead(500, { 'content-type': 'application/json' }); response.end('{"error":"backend exploded"}'); }
    else { response.writeHead(200, { 'content-type': 'text/plain' }); response.end('not json'); }
  }, async origin => {
    const client = new Client(origin, 'test.token.signature', new AbortController().signal);
    await assert.rejects(client.request('/login'), error => error.kind === 'auth' && /Login is required/.test(error.message));
    await assert.rejects(client.request('/failed'), error => error.kind === 'remote' && error.message === 'backend exploded');
    await assert.rejects(client.request('/text'), error => error.kind === 'remote' && /JSON response/.test(error.message));
  });
});
test('Access credentials and Origin are attached to JSON requests', async () => {
  await server((request, response) => {
    assert.equal(request.headers.cookie, 'CF_Authorization=test.token.signature');
    assert.equal(request.headers['cf-access-token'], 'test.token.signature');
    assert.ok(request.headers.origin.startsWith('http://127.0.0.1:'));
    assert.equal(request.method, 'POST'); assert.equal(request.headers['content-type'], 'application/json');
    response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"ticket":"fixture"}');
  }, async origin => {
    const client = new Client(origin, 'test.token.signature', new AbortController().signal);
    assert.deepEqual(await client.request('/api/session', {}), { ticket: 'fixture' });
    await assert.rejects(client.open('https://evil.example.com/api/sftp'), /Invalid WebSocket/);
  });
});
test('WebSocket authentication/upgrade failure is classified as auth', async () => {
  const listener = createServer((_request, response) => { response.writeHead(403); response.end(); });
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const client = new Client(`http://127.0.0.1:${listener.address().port}`, 'test.token.signature', new AbortController().signal);
  try {
    await assert.rejects(client.open('/api/ssh'), error => error.kind === 'auth' && /HTTP 403/.test(error.message));
  } finally {
    client.close();
    await new Promise(resolve => listener.close(resolve));
  }
});
for (const [protocol, agent] of [['http', http.globalAgent], ['https', https.globalAgent]]) {
  test(`${protocol} WebSocket uses the configured global Agent`, async () => {
    const original = agent.addRequest;
    let used = false;
    const client = new Client(`${protocol}://127.0.0.1:1`, 'test.token.signature', new AbortController().signal);
    agent.addRequest = function (request) {
      used = true;
      queueMicrotask(() => { request.emit('error', new Error('fixture Agent')); request.destroy(); });
    };
    try {
      await assert.rejects(client.open('/api/ssh'), /WebSocket transport failed/);
      assert.equal(used, true);
    } finally { agent.addRequest = original; client.close(); }
  });
}
test('WebSocket upgrade preserves Access headers and exchanges messages', async () => {
  const listener = createServer();
  const wss = new WebSocketServer({ server: listener });
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const client = new Client(`http://127.0.0.1:${listener.address().port}`, 'test.token.signature', new AbortController().signal);
  wss.on('connection', (socket, request) => {
    assert.equal(request.headers.cookie, 'CF_Authorization=test.token.signature');
    assert.equal(request.headers['cf-access-token'], 'test.token.signature');
    assert.equal(request.headers.origin, client.origin);
    socket.send(JSON.stringify({ type: 'ready' }));
  });
  try {
    const channel = await client.open('/api/ssh');
    assert.deepEqual(await channel.next(), { type: 'ready' });
  } finally {
    client.close();
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => listener.close(resolve));
  }
});
test('login invokes cloudflared, saves only origin, and never prints the token', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-login-'));
  const log = join(directory, 'calls'); const token = 'test.token.signature';
  await writeFile(join(directory, 'cloudflared'), `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n'); process.stdout.write(${JSON.stringify(token)} + '\\n');\n`, { mode: 0o700 });
  const config = join(directory, 'config.json');
  async function cli(origin, ...args) {
    const child = spawn(process.execPath, [new URL('../bin.mjs', import.meta.url).pathname, '--url', origin, ...args], {
      env: { ...process.env, EDGESSH_ACCESS_TOKEN: '', EDGESSH_CONFIG: config, PATH: `${directory}:${process.env.PATH}` },
    });
    let stdout = '', stderr = ''; child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', value => { stderr += value; });
    const [code] = await once(child, 'close'); return { code, stdout, stderr };
  }
  try {
    await server((request, response) => {
      if (request.url === '/api/health') {
        // Access 网关拦截健康检查并重定向到浏览器登录页。
        response.writeHead(302, { location: '/cdn-cgi/access/login' });
        response.end();
        return;
      }
      if (request.url === '/cdn-cgi/access/login') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<html>Access sign-in</html>');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"provider":"cloudflare","account":{"id":"fixture"}}');
    }, async origin => {
      const login = await cli(origin, 'login'); assert.equal(login.code, 0, login.stderr);
      assert.ok(!login.stdout.includes(token)); assert.ok(!login.stderr.includes(token));
      const stored = await readFile(config, 'utf8'); assert.ok(!stored.includes(token)); assert.equal(JSON.parse(stored).origin, origin);
      const status = await cli(origin, 'status'); assert.equal(status.code, 0, status.stderr);
      assert.equal(await readFile(log, 'utf8'), `access login ${origin}\naccess token -app=${origin}\n`);
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('sensitive CLI requests verify TOTP via EDGESSH_STEP_UP_CODE and reuse the short-lived token', async () => {
  let stepUpCalls = 0; let secretCalls = 0; let sawHeader = false;
  const previous = process.env.EDGESSH_STEP_UP_CODE;
  process.env.EDGESSH_STEP_UP_CODE = '123456';
  try {
    await server((request, response) => {
      if (request.url === '/api/security/step-up') {
        stepUpCalls++;
        assert.equal(request.method, 'POST');
        assert.equal(request.headers.cookie, 'CF_Authorization=test.token.signature');
        assert.equal(request.headers['x-step-up-token'], undefined);
        let raw = ''; request.on('data', chunk => { raw += chunk; });
        request.on('end', () => {
          assert.deepEqual(JSON.parse(raw), { code: '123456' });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{"token":"stepup-token","expiresIn":300}');
        });
        return;
      }
      if (request.url === '/api/keychain/k1/private-key') {
        secretCalls++;
        response.setHeader('content-type', 'application/json');
        if (request.headers['x-step-up-token'] !== 'stepup-token') {
          response.writeHead(403); response.end('{"error":"此操作需要二次验证码。","code":"step_up_required","stepUp":"otp"}');
        } else {
          sawHeader = true;
          response.writeHead(200); response.end('{"privateKey":"fixture"}');
        }
        return;
      }
      response.writeHead(404); response.end();
    }, async origin => {
      const client = new Client(origin, 'test.token.signature', new AbortController().signal);
      assert.deepEqual(await client.request('/api/keychain/k1/private-key', {}), { privateKey: 'fixture' });
      assert.deepEqual(await client.request('/api/keychain/k1/private-key', {}), { privateKey: 'fixture' });
      assert.equal(stepUpCalls, 1);
      assert.equal(secretCalls, 3);
      assert.equal(sawHeader, true);
    });
  } finally {
    if (previous === undefined) delete process.env.EDGESSH_STEP_UP_CODE; else process.env.EDGESSH_STEP_UP_CODE = previous;
  }
});
test('CLI step-up reports missing, invalid, and locked verification codes without retrying sensitive request', async () => {
  const previous = process.env.EDGESSH_STEP_UP_CODE;
  try {
    let stepUpCalls = 0; let secretCalls = 0;
    await server((request, response) => {
      if (request.url === '/api/security/step-up') {
        stepUpCalls++;
        response.writeHead(400, { 'content-type': 'application/json' }); response.end('{"error":"二次验证码无效。"}');
        return;
      }
      if (request.url === '/api/keychain/k1/private-key') {
        secretCalls++;
        response.writeHead(403, { 'content-type': 'application/json' });
        response.end('{"error":"此操作需要二次验证码。","code":"step_up_required","stepUp":"otp"}');
        return;
      }
      response.writeHead(404); response.end();
    }, async origin => {
      delete process.env.EDGESSH_STEP_UP_CODE;
      const client = new Client(origin, 'test.token.signature', new AbortController().signal);
      await assert.rejects(client.request('/api/keychain/k1/private-key', {}), error => error.kind === 'auth' && /EDGESSH_STEP_UP_CODE/.test(error.message));
      assert.equal(stepUpCalls, 0); assert.equal(secretCalls, 1);
      process.env.EDGESSH_STEP_UP_CODE = '000000';
      await assert.rejects(client.request('/api/keychain/k1/private-key', {}), error => error.kind === 'auth' && error.message === '二次验证码无效。');
      assert.equal(stepUpCalls, 1); assert.equal(secretCalls, 2);
      process.env.EDGESSH_STEP_UP_CODE = 'not-a-code';
      await assert.rejects(client.request('/api/keychain/k1/private-key', {}), error => error.kind === 'auth' && /EDGESSH_STEP_UP_CODE/.test(error.message));
      assert.equal(stepUpCalls, 1); assert.equal(secretCalls, 3);
    });
  } finally {
    if (previous === undefined) delete process.env.EDGESSH_STEP_UP_CODE; else process.env.EDGESSH_STEP_UP_CODE = previous;
  }
});
