import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { Client } from '../lib/client.mjs';
import { connect } from '../lib/operations.mjs';

const cliToken = 'edgessh_cli_' + 'A'.repeat(43);
const jumpFingerprint = `SHA256:${'A'.repeat(43)}`;
const targetFingerprint = `SHA256:${'B'.repeat(43)}`;
const innerJumpFingerprint = `SHA256:${'D'.repeat(43)}`;

async function fixture(run, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-cli-jump-'));
  const configPath = join(directory, 'config.json');
  process.env.EDGESSH_CONFIG = configPath;
  const seen = {};
  const requests = [];
  const certificateHost = options.certificate === true;
  const caKey = options.hostCaKey ?? 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEdgeSSHTestOnlyhostca';
  const hostMetadata = {
    id: 'h1', name: 'internal', host: '172.30.0.50', port: 2222, username: 'root', authMethod: 'publickey',
    termType: 'xterm-256color',
    fingerprint: certificateHost ? '' : targetFingerprint,
    ...(certificateHost ? { hostCaKey: caKey } : {}),
    hasCredential: true,
    jump: {
      host: '47.109.159.161', port: 22, username: 'root', authMethod: 'password',
      fingerprint: certificateHost ? '' : jumpFingerprint, hasCredential: true,
      ...(certificateHost ? { hostCaKey: caKey } : {}),
      ...(options.multiHop ? {
        jump: {
          host: '10.0.0.9', port: 2223, username: 'inner', authMethod: 'password',
          fingerprint: innerJumpFingerprint, hasCredential: true,
        },
      } : {}),
    },
  };
  const listener = createServer((request, response) => {
    requests.push(request.url);
    const json = value => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
    if (request.url === '/api/hosts') return json({ hosts: [hostMetadata] });
    if (request.url === '/api/connect') {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        const parsed = JSON.parse(body);
        seen.connectRequests = [...(seen.connectRequests ?? []), parsed];
        if (options.stepUp === true && request.headers['x-step-up-token'] !== 'stepup-token') {
          response.writeHead(403, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: '此操作需要二次验证码。', code: 'step_up_required', stepUp: 'otp' }));
          return;
        }
        json({ ticket: 'ticket', sessionId: 'session', host: hostMetadata });
      });
      return;
    }
    if (request.url === '/api/security/step-up') {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        seen.stepUpRequest = JSON.parse(body);
        json({ token: 'stepup-token', expiresIn: 300 });
      });
      return;
    }
    response.writeHead(404); response.end();
  });
  const wss = new WebSocketServer({ server: listener });
  wss.on('connection', socket => {
    socket.on('message', data => {
      const message = JSON.parse(data.toString());
      if (message.type === 'connect') {
        seen.connect = message;
        if (certificateHost) {
          socket.send(JSON.stringify({
            type: 'host_key', hop: 'jump', trusted: true, verifiedBy: 'certificate',
            fingerprint: jumpFingerprint, keyType: 'ssh-ed25519-cert-v01@openssh.com',
          }));
          socket.send(JSON.stringify({
            type: 'host_key', trusted: true, verifiedBy: 'certificate',
            fingerprint: targetFingerprint, keyType: 'ssh-ed25519-cert-v01@openssh.com',
          }));
          socket.send(JSON.stringify({ type: 'ready' }));
        } else {
          socket.send(JSON.stringify({ type: 'host_key', hop: 'jump', hopIndex: 1, fingerprint: jumpFingerprint, keyType: 'ssh-ed25519', trusted: false }));
        }
      } else if (message.type === 'host_key_decision') {
        seen.decisions = [...(seen.decisions ?? []), message];
        if (options.multiHop && !seen.innerJumpDone && seen.decisions.length === 1) {
          seen.innerJumpDone = true;
          socket.send(JSON.stringify({ type: 'host_key', hop: 'jump', hopIndex: 2, fingerprint: innerJumpFingerprint, keyType: 'ssh-ed25519', trusted: false }));
        } else if (!seen.jumpDone) {
          seen.jumpDone = true;
          socket.send(JSON.stringify({ type: 'host_key', fingerprint: targetFingerprint, keyType: 'ssh-ed25519', trusted: false }));
        } else if (options.authPrompt) {
          socket.send(JSON.stringify({
            type: 'auth_prompt', id: 'cli-1', name: 'MFA', instruction: 'Enter code',
            prompts: [{ text: 'OTP: ', echo: false }],
          }));
        } else socket.send(JSON.stringify({ type: 'ready' }));
      } else if (message.type === 'auth_response') {
        seen.authResponses = [...(seen.authResponses ?? []), message];
      }
    });
  });
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const origin = `http://127.0.0.1:${listener.address().port}`;
  try { await run({ origin, seen, requests, configPath }); }
  finally {
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
    delete process.env.EDGESSH_CONFIG;
    await rm(directory, { recursive: true, force: true });
  }
}

test('Bearer mode attaches Authorization header instead of Access cookies', async () => {
  await fixture(async ({ origin }) => {
    const client = new Client(origin, cliToken, new AbortController().signal, 'bearer');
    let headers;
    const server = createServer((request, response) => {
      headers = request.headers;
      response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"ok":true}');
    });
    // Reuse the fixture origin to verify the header shape through Client.request via an overridden fetch origin.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => originalFetch(String(url).replace(origin, `http://127.0.0.1:${server.address().port}`), init);
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      assert.deepEqual(await client.request('/api/hosts'), { ok: true });
      assert.equal(headers.authorization, `Bearer ${cliToken}`);
      assert.equal(headers.cookie, undefined);
      assert.equal(headers['cf-access-token'], undefined);
      assert.equal(headers.origin, origin);
    } finally {
      globalThis.fetch = originalFetch;
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      client.close();
    }
  });
});

test('ProxyJump connect uses one /api/connect request, sends no credentials and pins host keys separately', async () => {
  await fixture(async ({ origin, seen, requests, configPath }) => {
    const client = new Client(origin, cliToken, new AbortController().signal, 'bearer');
    const channel = await connect(client, 'internal', { timeout: 10, 'accept-new': true }, 'exec', 'hostname');
    try {
      assert.deepEqual(seen.connectRequests, [{ host: 'internal', mode: 'exec' }]);
      assert.equal(requests.some((url) => url.includes('/credentials') || url === '/api/session'), false);
      assert.equal(seen.connect.hostId, 'h1');
      assert.equal(seen.connect.host, undefined);
      assert.equal(seen.connect.privateKey, undefined);
      assert.equal(seen.connect.password, undefined);
      assert.equal(seen.connect.jump, undefined);
      assert.equal(seen.connect.expectedFingerprint, targetFingerprint);
      assert.deepEqual(seen.connect.jumpFingerprints, [jumpFingerprint]);
      assert.deepEqual(seen.decisions, [
        { type: 'host_key_decision', accept: true, fingerprint: jumpFingerprint },
        { type: 'host_key_decision', accept: true, fingerprint: targetFingerprint },
      ]);
      const known = JSON.parse(await readFile(configPath, 'utf8')).knownHosts;
      assert.equal(known[`${origin}|jump|47.109.159.161:22`], jumpFingerprint);
      assert.equal(known[`${origin}|172.30.0.50:2222`], targetFingerprint);
    } finally { channel.close(); client.close(); }
  });
});

test('connect sends exec limits, env, and stdin opt-in only for exec', async () => {
  await fixture(async ({ origin, seen }) => {
    const client = new Client(origin, cliToken, new AbortController().signal, 'bearer');
    const channel = await connect(client, 'internal', {
      timeout: 10, 'accept-new': true, 'max-output': 5_000_000, stdin: true, 'max-stdin': 6_000_000, env: { LANG: 'C.UTF-8' },
    }, 'exec', 'cat');
    try {
      assert.equal(seen.connect.stdin, true);
      assert.equal(seen.connect.maxOutputBytes, 5_000_000);
      assert.equal(seen.connect.maxStdinBytes, 6_000_000);
      assert.deepEqual(seen.connect.env, { LANG: 'C.UTF-8' });
    } finally { channel.close(); client.close(); }
  });
});
test('connect requests explicit session modes for terminal and file transfer', async () => {
  await fixture(async ({ origin, seen }) => {
    const client = new Client(origin, cliToken, new AbortController().signal, 'bearer');
    try {
      for (const [mode, expected] of [[undefined, 'connect'], ['sftp', 'sftp'], ['forward', 'forward']]) {
        const channel = await connect(client, 'internal', { timeout: 10, 'accept-new': true }, mode);
        channel.close();
        assert.deepEqual(seen.connectRequests.at(-1), { host: 'internal', mode: expected });
        assert.equal(seen.connect.mode, mode);
      }
    } finally { client.close(); }
  });
});

test('multi-hop ProxyJump sends per-hop fingerprints without credentials and pins each hop', async () => {
  await fixture(async ({ origin, seen, configPath }) => {
    const client = new Client(origin, cliToken, new AbortController().signal, 'bearer');
    const channel = await connect(client, 'internal', { timeout: 10, 'accept-new': true }, 'exec', 'hostname');
    try {
      assert.equal(seen.connect.hostId, 'h1');
      assert.equal(seen.connect.jump, undefined);
      assert.deepEqual(seen.connect.jumpFingerprints, [jumpFingerprint, innerJumpFingerprint]);
      assert.equal(seen.decisions.length, 3);
      assert.deepEqual(seen.decisions.map(decision => decision.fingerprint), [jumpFingerprint, innerJumpFingerprint, targetFingerprint]);
      const known = JSON.parse(await readFile(configPath, 'utf8')).knownHosts;
      assert.equal(known[`${origin}|jump|47.109.159.161:22`], jumpFingerprint);
      assert.equal(known[`${origin}|jump2|10.0.0.9:2223`], innerJumpFingerprint);
      assert.equal(known[`${origin}|172.30.0.50:2222`], targetFingerprint);
    } finally { channel.close(); client.close(); }
  }, { multiHop: true });
});

test('ProxyJump target can use local SSH agent while server handles jump credentials', async () => {
  await fixture(async ({ origin, seen, requests }) => {
    const client = new Client(origin, cliToken, new AbortController().signal, 'bearer');
    const publicKey = Buffer.from('agent-public-key-blob').toString('base64');
    const agentIdentity = {
      publicKey, blob: Buffer.from('agent-public-key-blob'), keyType: 'ssh-ed25519', fingerprint: 'SHA256:test',
      client: { sign: async () => { throw new Error('unexpected sign'); }, close() {} },
    };
    const channel = await connect(client, 'internal', { timeout: 10, 'accept-new': true }, 'exec', 'hostname', agentIdentity);
    try {
      assert.equal(seen.connect.authMethod, 'agent');
      assert.equal(seen.connect.agentPublicKey, publicKey);
      assert.equal(seen.connect.password, undefined);
      assert.equal(seen.connect.privateKey, undefined);
      assert.equal(seen.connect.jump, undefined);
      assert.equal(requests.some((url) => url.includes('/credentials')), false);
      assert.equal(requests.some((url) => url === '/api/session'), false);
    } finally { channel.close(); client.close(); }
  });
});

test('non-interactive CLI operations reject keyboard-interactive prompts with actionable guidance', async () => {
  await fixture(async ({ origin }) => {
    const client = new Client(origin, cliToken, new AbortController().signal, 'bearer');
    await assert.rejects(
      connect(client, 'internal', { timeout: 10, 'accept-new': true }, 'exec', 'hostname'),
      error => error.kind === 'auth' && /Interactive SSH authentication is required by internal; use "edgessh connect" in a terminal or the web terminal/.test(error.message),
    );
    client.close();
  }, { authPrompt: true });
});

test('a mismatched --jump-fingerprint rejects the jump host key', async () => {
  await fixture(async ({ origin }) => {
    const client = new Client(origin, cliToken, new AbortController().signal, 'bearer');
    await assert.rejects(
      connect(client, 'internal', { timeout: 10, 'jump-fingerprint': `SHA256:${'C'.repeat(43)}`, 'accept-new': true }, 'exec', 'hostname'),
      error => error.kind === 'auth' && /Host key changed for 跳板机/.test(error.message),
    );
    client.close();
  });
});

test('CA-verified host certificates connect without accept-new and are not auto-pinned', async () => {
  await fixture(async ({ origin, seen, configPath }) => {
    const client = new Client(origin, cliToken, new AbortController().signal, 'bearer');
    const channel = await connect(client, 'internal', { timeout: 10 }, 'exec', 'hostname');
    try {
      assert.equal(seen.connect.expectedFingerprint, undefined);
      assert.equal(seen.connect.jumpFingerprints, undefined);
      assert.equal(seen.connect.hostCaKey, undefined);
      assert.equal(seen.decisions, undefined);
      const stored = JSON.parse(await readFile(configPath, 'utf8').catch(() => '{}'));
      assert.deepEqual(stored.knownHosts ?? {}, {});
    } finally { channel.close(); client.close(); }
  }, { certificate: true });
});

test('step-up verification on /api/connect retries once without reading credentials', async () => {
  const previous = process.env.EDGESSH_STEP_UP_CODE;
  process.env.EDGESSH_STEP_UP_CODE = '123456';
  try {
    await fixture(async ({ origin, seen, requests }) => {
      const client = new Client(origin, cliToken, new AbortController().signal, 'bearer');
      const channel = await connect(client, 'internal', { timeout: 10, 'accept-new': true }, 'exec', 'hostname');
      try {
        assert.deepEqual(seen.stepUpRequest, { code: '123456' });
        assert.equal(seen.connectRequests.length, 2);
        assert.equal(requests.some((url) => url.includes('/credentials')), false);
        assert.equal(requests.some((url) => url === '/api/hosts'), false);
      } finally { channel.close(); client.close(); }
    }, { stepUp: true });
  } finally {
    if (previous === undefined) delete process.env.EDGESSH_STEP_UP_CODE; else process.env.EDGESSH_STEP_UP_CODE = previous;
  }
});

test('GitHub browser login exchanges a one-time code with a local PKCE verifier', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-cli-login-'));
  const configPath = join(directory, 'config.json');
  const code = 'code.jwt.token';
  const token = cliToken;
  let challenge = '';
  let exchanged = null;
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const json = value => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
    if (url.pathname === '/api/health') return json({ status: 'ok', authProvider: 'github' });
    if (url.pathname === '/cli-auth') {
      challenge = url.searchParams.get('challenge') ?? '';
      const target = new URL(url.searchParams.get('redirect'));
      target.searchParams.set('state', url.searchParams.get('state'));
      target.searchParams.set('code', code);
      response.writeHead(302, { location: target.toString() });
      response.end();
      return;
    }
    if (url.pathname === '/api/cli-token' && request.method === 'POST') {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        exchanged = JSON.parse(body);
        assert.equal(exchanged.code, code);
        assert.equal(exchanged.verifier.length, 43);
        assert.equal(createHash('sha256').update(exchanged.verifier).digest('base64url'), challenge);
        json({ token, username: 'lunnlew', expiresIn: 2592000 });
      });
      return;
    }
    if (url.pathname === '/api/auth/me') {
      assert.equal(request.headers.authorization, `Bearer ${token}`);
      return json({ provider: 'github', account: { id: 'admin', username: 'lunnlew' } });
    }
    response.writeHead(404); response.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin.mjs', import.meta.url)), '--url', origin, 'login', '--name', 'Agent CI'], {
    env: { ...process.env, EDGESSH_CONFIG: configPath },
  });
  let stdout = '', stderr = '';
  let openUrl;
  const opened = new Promise((resolve, reject) => {
    openUrl = resolve;
    const timer = setTimeout(() => reject(new Error('CLI did not print a login URL')), 10_000);
    child.stderr.on('data', value => {
      stderr += value;
      const match = /https?:\/\/\S*\/cli-auth\?\S+/.exec(stderr);
      if (match) { clearTimeout(timer); openUrl(match[0]); }
    });
  });
  child.stdout.on('data', value => { stdout += value; });
  try {
    const authUrl = await opened;
    const authorization = new URL(authUrl);
    assert.equal(authorization.pathname, '/cli-auth');
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(authorization.searchParams.get('challenge')));
    assert.equal(authorization.searchParams.get('name'), 'Agent CI');
    const callback = await fetch(authUrl);
    assert.equal(callback.status, 200);
    const [exitCode] = await once(child, 'close');
    assert.equal(exitCode, 0, stderr);
    assert.equal(JSON.parse(stdout).account.username, 'lunnlew');
    assert.equal(exchanged?.verifier.length, 43);
    assert.ok(!stderr.includes(token));
    const stored = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(stored.tokens[origin], token);
  } finally {
    child.kill();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('GitHub login --token persists the token and status reads it back', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-cli-login-'));
  const configPath = join(directory, 'config.json');
  const server = createServer((request, response) => {
    const json = value => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
    if (request.url === '/api/health') return json({ status: 'ok', authProvider: 'github' });
    if (request.url === '/api/auth/me') {
      assert.equal(request.headers.authorization, `Bearer ${cliToken}`);
      return json({ provider: 'github', account: { id: 'admin', username: 'lunnlew' } });
    }
    response.writeHead(404); response.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const run = (...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../bin.mjs', import.meta.url)), '--url', origin, ...args], {
      env: { ...process.env, EDGESSH_CONFIG: configPath },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', value => { stdout += value; });
    child.stderr.on('data', value => { stderr += value; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
  try {
    const login = await run('login', '--token', cliToken);
    assert.equal(login.code, 0, login.stderr);
    assert.equal(JSON.parse(login.stdout).provider, 'github');
    assert.ok(!login.stdout.includes(cliToken));
    const stored = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(stored.tokens[origin], cliToken);
    const status = await run('status');
    assert.equal(status.code, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).account.username, 'lunnlew');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
