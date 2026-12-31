import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  AUTH_CACHE_TTL_MS, accessToken, accessTokenCachePath, authFor, cachedAuthProvider,
  clearAccessTokenCache, loadConfig, openAuthSession, refreshAuthFor, saveConfig,
  updateAuthCache,
} from '../lib/config.mjs';
import { Client } from '../lib/client.mjs';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));
const cliToken = `edgessh_cli_${'A'.repeat(43)}`;
const accessJwt = 'test.access.token';
const rotatedJwt = 'rotated.access.token';
const signal = () => new AbortController().signal;

function jwtWithExp(expSeconds) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url');
  return `${header}.${payload}.signature`;
}

async function tempConfig(t) {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-auth-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, configFile: join(directory, 'config.json') };
}

async function withServer(handler, run) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  try { return await run(origin); }
  finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}

async function withEnv(values, run) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return await run(); }
  finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function cleanEnv(configFile) {
  const env = { ...process.env, EDGESSH_CONFIG: configFile };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN_TTL_SECONDS;
  delete env.EDGESSH_STEP_UP_CODE;
  return env;
}

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

function jsonResponse(response, value, status = 200, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(value));
}

test('auth provider cache skips health when fresh and refreshes after TTL or malformed entries', async t => {
  const { configFile } = await tempConfig(t);
  let healthCalls = 0;
  await withServer((request, response) => {
    if (request.url === '/api/health') {
      healthCalls++;
      return jsonResponse(response, { authProvider: 'github' });
    }
    response.writeHead(404);
    response.end();
  }, async origin => {
    const now = Date.now();
    await writeFile(configFile, JSON.stringify({
      origin,
      knownHosts: { fixture: 'known' },
      tokens: { [origin]: cliToken },
      authCache: { [origin]: { provider: 'github', checkedAt: now } },
    }), { mode: 0o600 });
    await withEnv({ EDGESSH_CONFIG: configFile, EDGESSH_TOKEN: undefined, EDGESSH_ACCESS_TOKEN: undefined, EDGESSH_ACCESS_TOKEN_TTL_SECONDS: undefined }, async () => {
      const cached = await authFor(origin, signal());
      assert.deepEqual(cached, { provider: 'github', mode: 'bearer', token: cliToken });
      assert.equal(healthCalls, 0);

      await saveConfig({
        origin,
        knownHosts: { fixture: 'known' },
        tokens: { [origin]: cliToken },
        authCache: { [origin]: { provider: 'github', checkedAt: now - AUTH_CACHE_TTL_MS - 1000 } },
      });
      const refreshed = await authFor(origin, signal());
      assert.deepEqual(refreshed, { provider: 'github', mode: 'bearer', token: cliToken });
      assert.equal(healthCalls, 1);
      const stored = await loadConfig();
      assert.equal(cachedAuthProvider(stored, origin), 'github');
      assert.ok(stored.authCache[origin].checkedAt > now - 1000);
      assert.deepEqual(stored.knownHosts, { fixture: 'known' });

      const again = await authFor(origin, signal());
      assert.equal(again.token, cliToken);
      assert.equal(healthCalls, 1);

      await saveConfig({
        origin,
        knownHosts: { fixture: 'known' },
        tokens: { [origin]: cliToken },
        authCache: { [origin]: { provider: 'unsupported', checkedAt: Date.now() } },
      });
      const recovered = await authFor(origin, signal());
      assert.equal(recovered.provider, 'github');
      assert.equal(healthCalls, 2);
      assert.equal(cachedAuthProvider(await loadConfig(), origin), 'github');

      await writeFile(configFile, JSON.stringify({
        origin,
        knownHosts: { fixture: 'known' },
        tokens: { [origin]: cliToken },
        authCache: [],
      }), { mode: 0o600 });
      const legacyShape = await authFor(origin, signal());
      assert.equal(legacyShape.provider, 'github');
      assert.equal(healthCalls, 3);
    });
  });
});

test('legacy config format is preserved when auth cache is added and stays 0600', async t => {
  const { configFile } = await tempConfig(t);
  let healthCalls = 0;
  await withServer((request, response) => {
    if (request.url === '/api/health') {
      healthCalls++;
      return jsonResponse(response, { authProvider: 'github' });
    }
    response.writeHead(404);
    response.end();
  }, async origin => {
    const legacy = {
      origin,
      knownHosts: { 'https://old.example.com|host:22': 'SHA256:old' },
      tokens: { [origin]: cliToken },
      forwards: { web: { host: 'prod', bind: '127.0.0.1', listeners: [], savedAt: '2026-01-01T00:00:00.000Z' } },
      unknownField: { kept: true },
    };
    await writeFile(configFile, JSON.stringify(legacy), { mode: 0o600 });
    await withEnv({ EDGESSH_CONFIG: configFile, EDGESSH_TOKEN: undefined, EDGESSH_ACCESS_TOKEN: undefined, EDGESSH_ACCESS_TOKEN_TTL_SECONDS: undefined }, async () => {
      assert.deepEqual(await loadConfig(), legacy);
      const auth = await authFor(origin, signal());
      assert.deepEqual(auth, { provider: 'github', mode: 'bearer', token: cliToken });
      assert.equal(healthCalls, 1);
      const stored = JSON.parse(await readFile(configFile, 'utf8'));
      assert.equal(stored.origin, legacy.origin);
      assert.deepEqual(stored.knownHosts, legacy.knownHosts);
      assert.deepEqual(stored.tokens, legacy.tokens);
      assert.deepEqual(stored.forwards, legacy.forwards);
      assert.deepEqual(stored.unknownField, legacy.unknownField);
      assert.deepEqual(Object.keys(stored.authCache[origin]).sort(), ['checkedAt', 'provider']);
      assert.equal(stored.authCache[origin].provider, 'github');
      assert.ok(!JSON.stringify(stored).includes(accessJwt));
      if (process.platform !== 'win32') {
        assert.equal((await stat(configFile)).mode & 0o777, 0o600);
      }
    });
  });
});

test('environment token overrides bypass stale provider cache and never persist tokens', async t => {
  const { configFile } = await tempConfig(t);
  let healthCalls = 0;
  await withServer((request, response) => {
    if (request.url === '/api/health') {
      healthCalls++;
      return jsonResponse(response, { authProvider: 'github' });
    }
    response.writeHead(404);
    response.end();
  }, async origin => {
    await withEnv({
      EDGESSH_CONFIG: configFile, EDGESSH_TOKEN: undefined, EDGESSH_ACCESS_TOKEN: undefined, EDGESSH_ACCESS_TOKEN_TTL_SECONDS: undefined,
    }, async () => {
      await saveConfig(updateAuthCache({ origin, knownHosts: {}, tokens: {} }, origin, 'cloudflare', Date.now()));
      await withEnv({ EDGESSH_TOKEN: cliToken }, async () => {
        const auth = await authFor(origin, signal());
        assert.deepEqual(auth, { provider: 'github', mode: 'bearer', token: cliToken });
        assert.equal(healthCalls, 0);
      });
      assert.equal(cachedAuthProvider(await loadConfig(), origin), 'cloudflare');

      await clearAccessTokenCache();
      await saveConfig(updateAuthCache({ origin, knownHosts: {}, tokens: {} }, origin, 'github', Date.now()));
      await withEnv({ EDGESSH_TOKEN: undefined, EDGESSH_ACCESS_TOKEN: accessJwt }, async () => {
        const auth = await authFor(origin, signal());
        assert.deepEqual(auth, { provider: 'cloudflare', mode: 'access', token: accessJwt });
        assert.equal(healthCalls, 0);
        await assert.rejects(stat(accessTokenCachePath()), error => error.code === 'ENOENT');
        assert.ok(!(await readFile(configFile, 'utf8')).includes(accessJwt));
      });

      await withEnv({ EDGESSH_TOKEN: cliToken, EDGESSH_ACCESS_TOKEN: accessJwt }, async () => {
        const auth = await authFor(origin, signal());
        assert.deepEqual(auth, { provider: 'github', mode: 'bearer', token: cliToken });
        assert.equal(healthCalls, 1);
      });
    });
  });
});

test('login --token caches provider, status skips health, --url overrides cache, logout clears caches', async t => {
  const { configFile } = await tempConfig(t);
  let healthCalls = 0;
  let authMeCalls = 0;
  await withServer((request, response) => {
    if (request.url === '/api/health') {
      healthCalls++;
      return jsonResponse(response, { authProvider: 'github' });
    }
    if (request.url === '/api/auth/me') {
      authMeCalls++;
      assert.equal(request.headers.authorization, `Bearer ${cliToken}`);
      return jsonResponse(response, { provider: 'github', account: { id: 'admin', username: 'fixture' } });
    }
    response.writeHead(404);
    response.end();
  }, async origin => {
    const env = cleanEnv(configFile);
    const login = await runCli(['--url', origin, 'login', '--token', cliToken], env);
    assert.equal(login.code, 0, login.stderr);
    assert.equal(healthCalls, 1);
    assert.equal(authMeCalls, 1);
    const stored = JSON.parse(await readFile(configFile, 'utf8'));
    assert.equal(stored.tokens[origin], cliToken);
    assert.equal(stored.authCache[origin].provider, 'github');
    assert.ok(!login.stdout.includes(cliToken));
    assert.ok(!login.stderr.includes(cliToken));

    const status = await runCli(['status'], env);
    assert.equal(status.code, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).provider, 'github');
    assert.equal(healthCalls, 1);
    assert.equal(authMeCalls, 2);

    const override = await runCli(['--url', origin, 'status'], env);
    assert.equal(override.code, 0, override.stderr);
    assert.equal(healthCalls, 2);
    assert.equal(authMeCalls, 3);

    const cacheFile = `${configFile}.access-token-cache.json`;
    await writeFile(cacheFile, JSON.stringify({
      version: 1,
      origins: { [origin]: { token: accessJwt, expiresAt: Date.now() + 60_000 } },
    }), { mode: 0o600 });
    const logout = await runCli(['logout'], env);
    assert.equal(logout.code, 0, logout.stderr);
    assert.equal(healthCalls, 2);
    assert.deepEqual(JSON.parse(await readFile(configFile, 'utf8')), { knownHosts: {} });
    await assert.rejects(stat(cacheFile), error => error.code === 'ENOENT');
    const afterLogout = await runCli(['status'], env);
    assert.equal(afterLogout.code, 3);
    assert.match(afterLogout.stderr, /Run edgessh login/);
  });
});

test('login refreshes provider cache and invalidates a stale cached Access token', async t => {
  const { configFile } = await tempConfig(t);
  await withServer((request, response) => {
    if (request.url === '/api/health') return jsonResponse(response, { authProvider: 'github' });
    if (request.url === '/api/auth/me') {
      assert.equal(request.headers.authorization, `Bearer ${cliToken}`);
      return jsonResponse(response, { provider: 'github', account: { id: 'admin', username: 'fixture' } });
    }
    response.writeHead(404);
    response.end();
  }, async origin => {
    const cacheFile = `${configFile}.access-token-cache.json`;
    await writeFile(configFile, JSON.stringify({
      origin,
      knownHosts: {},
      tokens: {},
      authCache: { [origin]: { provider: 'cloudflare', checkedAt: Date.now() - AUTH_CACHE_TTL_MS - 1000 } },
    }), { mode: 0o600 });
    await writeFile(cacheFile, JSON.stringify({
      version: 1,
      origins: { [origin]: { token: accessJwt, expiresAt: Date.now() + 300_000 } },
    }), { mode: 0o600 });
    const env = cleanEnv(configFile);
    const login = await runCli(['--url', origin, 'login', '--token', cliToken], env);
    assert.equal(login.code, 0, login.stderr);
    const stored = JSON.parse(await readFile(configFile, 'utf8'));
    assert.equal(stored.authCache[origin].provider, 'github');
    assert.ok(!(await readFile(configFile, 'utf8')).includes(accessJwt));
    await assert.rejects(stat(cacheFile), error => error.code === 'ENOENT');
  });
});

test('401 or redirect HTML login response refreshes provider cache once and retries with the new provider', async t => {
  const { configFile } = await tempConfig(t);
  let healthCalls = 0;
  let authMeCalls = 0;
  let cloudflaredCalls = 0;
  const seen = [];
  await withServer((request, response) => {
    if (request.url === '/api/health') {
      healthCalls++;
      return jsonResponse(response, { authProvider: 'cloudflare' });
    }
    if (request.url === '/api/auth/me') {
      authMeCalls++;
      seen.push({ authorization: request.headers.authorization, cookie: request.headers.cookie, token: request.headers['cf-access-token'] });
      if (request.headers.authorization === `Bearer ${cliToken}`) {
        response.writeHead(302, { location: '/cdn-cgi/access/login' });
        response.end();
        return;
      }
      if (request.headers.cookie === `CF_Authorization=${rotatedJwt}` && request.headers['cf-access-token'] === rotatedJwt) {
        return jsonResponse(response, { provider: 'cloudflare', account: { id: 'admin', username: 'fixture' } });
      }
      return jsonResponse(response, { error: 'unauthorized' }, 401);
    }
    response.writeHead(404);
    response.end();
  }, async origin => {
    await withEnv({
      EDGESSH_CONFIG: configFile, EDGESSH_TOKEN: undefined, EDGESSH_ACCESS_TOKEN: undefined, EDGESSH_ACCESS_TOKEN_TTL_SECONDS: undefined,
    }, async () => {
      await saveConfig({
        origin,
        knownHosts: {},
        tokens: { [origin]: cliToken },
        authCache: { [origin]: { provider: 'github', checkedAt: Date.now() } },
      });
      const session = await openAuthSession(origin, signal(), {
        runCloudflared: async args => {
          cloudflaredCalls++;
          assert.deepEqual(args, ['token', `-app=${origin}`]);
          return rotatedJwt;
        },
      });
      assert.equal(session.auth.provider, 'github');
      assert.equal(healthCalls, 0);
      const client = new Client(origin, session.auth.token, signal(), session.auth.mode, { refreshAuth: session.refreshAuth });
      const result = await client.request('/api/auth/me');
      assert.equal(result.provider, 'cloudflare');
      assert.equal(healthCalls, 1);
      assert.equal(cloudflaredCalls, 1);
      assert.equal(authMeCalls, 2);
      assert.equal(seen[0].authorization, `Bearer ${cliToken}`);
      assert.equal(seen[1].cookie, `CF_Authorization=${rotatedJwt}`);
      assert.equal(seen[1].token, rotatedJwt);
      assert.equal(cachedAuthProvider(await loadConfig(), origin), 'cloudflare');
      assert.ok(!(await readFile(configFile, 'utf8')).includes(rotatedJwt));
      const cacheFile = accessTokenCachePath();
      const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
      assert.equal(cached.origins[origin].token, rotatedJwt);
      assert.ok(cached.origins[origin].expiresAt > Date.now());
      if (process.platform !== 'win32') {
        assert.equal((await stat(cacheFile)).mode & 0o777, 0o600);
      }

      const second = await client.request('/api/auth/me');
      assert.equal(second.provider, 'cloudflare');
      assert.equal(healthCalls, 1);
      assert.equal(cloudflaredCalls, 1);
      assert.equal(authMeCalls, 3);
    });
  });
});

test('401 with unchanged provider and token refreshes cache once without repeating the request', async t => {
  const { configFile } = await tempConfig(t);
  let healthCalls = 0;
  let authMeCalls = 0;
  await withServer((request, response) => {
    if (request.url === '/api/health') {
      healthCalls++;
      return jsonResponse(response, { authProvider: 'github' });
    }
    if (request.url === '/api/auth/me') {
      authMeCalls++;
      return jsonResponse(response, { error: 'expired' }, 401);
    }
    response.writeHead(404);
    response.end();
  }, async origin => {
    await withEnv({
      EDGESSH_CONFIG: configFile, EDGESSH_TOKEN: undefined, EDGESSH_ACCESS_TOKEN: undefined, EDGESSH_ACCESS_TOKEN_TTL_SECONDS: undefined,
    }, async () => {
      await saveConfig({
        origin,
        knownHosts: {},
        tokens: { [origin]: cliToken },
        authCache: { [origin]: { provider: 'github', checkedAt: Date.now() - 1000 } },
      });
      const session = await openAuthSession(origin, signal());
      const client = new Client(origin, session.auth.token, signal(), session.auth.mode, { refreshAuth: session.refreshAuth });
      await assert.rejects(client.request('/api/auth/me'), error => error.kind === 'auth' && /login/i.test(error.message));
      assert.equal(authMeCalls, 1);
      assert.equal(healthCalls, 1);
      const stored = await loadConfig();
      assert.equal(cachedAuthProvider(stored, origin), 'github');
      assert.ok(stored.authCache[origin].checkedAt > Date.now() - 5000);
    });
  });
});

test('CLI refresh retries the failed request after the provider changes', async t => {
  const { configFile } = await tempConfig(t);
  let healthCalls = 0;
  let authMeCalls = 0;
  let mode = 'github';
  await withServer((request, response) => {
    if (request.url === '/api/health') {
      healthCalls++;
      return jsonResponse(response, { authProvider: mode });
    }
    if (request.url === '/api/auth/me') {
      authMeCalls++;
      if (request.headers.authorization === `Bearer ${cliToken}`) {
        mode = 'cloudflare';
        return jsonResponse(response, { error: 'expired' }, 401);
      }
      if (request.headers.cookie === `CF_Authorization=${accessJwt}` && request.headers['cf-access-token'] === accessJwt) {
        return jsonResponse(response, { provider: 'cloudflare', account: { id: 'admin', username: 'fixture' } });
      }
      return jsonResponse(response, { error: 'unauthorized' }, 401);
    }
    response.writeHead(404);
    response.end();
  }, async origin => {
    await writeFile(configFile, JSON.stringify({
      origin,
      knownHosts: {},
      tokens: { [origin]: cliToken },
      authCache: { [origin]: { provider: 'github', checkedAt: Date.now() } },
    }), { mode: 0o600 });
    const env = { ...cleanEnv(configFile), EDGESSH_TOKEN: cliToken, EDGESSH_ACCESS_TOKEN: accessJwt };
    const status = await runCli(['status'], env);
    assert.equal(status.code, 0, status.stderr);
    assert.equal(status.stderr, '');
    assert.equal(JSON.parse(status.stdout).provider, 'cloudflare');
    assert.equal(healthCalls, 2);
    assert.equal(authMeCalls, 2);
    const stored = JSON.parse(await readFile(configFile, 'utf8'));
    assert.equal(stored.authCache[origin].provider, 'cloudflare');
  });
});

test('Access token cache reuses tokens per origin across commands and honors JWT exp and TTL', async t => {
  const { configFile } = await tempConfig(t);
  await withEnv({
    EDGESSH_CONFIG: configFile, EDGESSH_TOKEN: undefined, EDGESSH_ACCESS_TOKEN: undefined, EDGESSH_ACCESS_TOKEN_TTL_SECONDS: undefined,
  }, async () => {
    const origin = 'https://ssh.example.com';
    const otherOrigin = 'https://other.example.com';
    await clearAccessTokenCache();
    let calls = 0;
    const stub = async args => {
      calls++;
      assert.equal(args[0], 'token');
      assert.ok(args[1].startsWith('-app='));
      return args[1] === `-app=${origin}` ? accessJwt : rotatedJwt;
    };
    assert.equal(await accessToken(origin, signal(), { runCloudflared: stub }), accessJwt);
    assert.equal(calls, 1);
    assert.equal(await accessToken(origin, signal(), { runCloudflared: stub }), accessJwt);
    assert.equal(calls, 1);

    const cacheFile = accessTokenCachePath();
    const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
    assert.equal(cached.origins[origin].token, accessJwt);
    assert.ok(cached.origins[origin].expiresAt > Date.now());
    assert.ok(cached.origins[origin].expiresAt <= Date.now() + 300_000 + 1000);
    if (process.platform !== 'win32') {
      assert.equal((await stat(cacheFile)).mode & 0o777, 0o600);
    }

    // A fresh module instance simulates a new CLI process reading the persisted 0600 cache.
    const fresh = await import(`${new URL('../lib/config.mjs', import.meta.url).href}?instance=${Date.now()}`);
    let freshCalls = 0;
    assert.equal(await fresh.accessToken(origin, signal(), { runCloudflared: async () => { freshCalls++; return rotatedJwt; } }), accessJwt);
    assert.equal(freshCalls, 0);

    assert.equal(await accessToken(otherOrigin, signal(), { runCloudflared: stub }), rotatedJwt);
    assert.equal(calls, 2);
    assert.equal((await accessToken(origin, signal(), { runCloudflared: stub })), accessJwt);
    assert.equal(calls, 2);

    // Expired persisted tokens are refreshed instead of reused.
    await clearAccessTokenCache();
    await writeFile(cacheFile, JSON.stringify({
      version: 1,
      origins: { [origin]: { token: accessJwt, expiresAt: Date.now() - 1 } },
    }), { mode: 0o600 });
    let expiredCalls = 0;
    assert.equal(await accessToken(origin, signal(), { runCloudflared: async () => { expiredCalls++; return rotatedJwt; } }), rotatedJwt);
    assert.equal(expiredCalls, 1);

    // JWT exp shorter than the default 5-minute cap shortens the cache, with a 30s safety margin.
    await clearAccessTokenCache();
    const exp = Math.floor(Date.now() / 1000) + 120;
    const shortJwt = jwtWithExp(exp);
    assert.equal(await accessToken(origin, signal(), { runCloudflared: async () => shortJwt }), shortJwt);
    const shortCache = JSON.parse(await readFile(cacheFile, 'utf8'));
    assert.ok(shortCache.origins[origin].expiresAt <= exp * 1000 - 30_000);
    assert.ok(shortCache.origins[origin].expiresAt > Date.now() + 60_000);

    // Nearly expired JWT is not cached, so every call fetches a new token.
    await clearAccessTokenCache();
    let nearExpiryCalls = 0;
    const nearJwt = jwtWithExp(Math.floor(Date.now() / 1000) + 5);
    await accessToken(origin, signal(), { runCloudflared: async () => { nearExpiryCalls++; return nearJwt; } });
    await accessToken(origin, signal(), { runCloudflared: async () => { nearExpiryCalls++; return nearJwt; } });
    assert.equal(nearExpiryCalls, 2);
    await assert.rejects(stat(cacheFile), error => error.code === 'ENOENT');
  });
});

test('Access token env override and TTL=0 bypass token caching', async t => {
  const { configFile } = await tempConfig(t);
  await withEnv({
    EDGESSH_CONFIG: configFile, EDGESSH_TOKEN: undefined, EDGESSH_ACCESS_TOKEN: accessJwt, EDGESSH_ACCESS_TOKEN_TTL_SECONDS: undefined,
  }, async () => {
    await clearAccessTokenCache();
    const origin = 'https://ssh.example.com';
    const token = await accessToken(origin, signal(), { runCloudflared: async () => { throw new Error('must not spawn cloudflared'); } });
    assert.equal(token, accessJwt);
    await assert.rejects(stat(accessTokenCachePath()), error => error.code === 'ENOENT');
  });

  await withEnv({
    EDGESSH_CONFIG: configFile, EDGESSH_TOKEN: undefined, EDGESSH_ACCESS_TOKEN: undefined, EDGESSH_ACCESS_TOKEN_TTL_SECONDS: '0',
  }, async () => {
    await clearAccessTokenCache();
    const origin = 'https://ssh.example.com';
    let calls = 0;
    const stub = async () => {
      calls++;
      return calls === 1 ? accessJwt : rotatedJwt;
    };
    assert.equal(await accessToken(origin, signal(), { runCloudflared: stub }), accessJwt);
    assert.equal(await accessToken(origin, signal(), { runCloudflared: stub }), rotatedJwt);
    assert.equal(calls, 2);
    await assert.rejects(stat(accessTokenCachePath()), error => error.code === 'ENOENT');
  });
});

test('refreshAuthFor clears stale cache and falls back to health when probing fails', async t => {
  const { configFile } = await tempConfig(t);
  let healthCalls = 0;
  let healthResponse = { authProvider: 'github' };
  await withServer((request, response) => {
    if (request.url === '/api/health') {
      healthCalls++;
      if (healthResponse === null) {
        request.socket.destroy();
        return;
      }
      return jsonResponse(response, healthResponse);
    }
    response.writeHead(404);
    response.end();
  }, async origin => {
    await withEnv({
      EDGESSH_CONFIG: configFile, EDGESSH_TOKEN: undefined, EDGESSH_ACCESS_TOKEN: undefined, EDGESSH_ACCESS_TOKEN_TTL_SECONDS: undefined,
    }, async () => {
      await saveConfig({
        origin,
        knownHosts: {},
        tokens: { [origin]: cliToken },
        authCache: { [origin]: { provider: 'cloudflare', checkedAt: Date.now() } },
      });
      await writeFile(accessTokenCachePath(), JSON.stringify({
        version: 1,
        origins: { [origin]: { token: accessJwt, expiresAt: Date.now() + 300_000 } },
      }), { mode: 0o600 });
      const auth = await refreshAuthFor(origin, signal());
      assert.deepEqual(auth, { provider: 'github', mode: 'bearer', token: cliToken });
      assert.equal(healthCalls, 1);
      assert.equal(cachedAuthProvider(await loadConfig(), origin), 'github');
      await assert.rejects(stat(accessTokenCachePath()), error => error.code === 'ENOENT');

      await saveConfig(updateAuthCache(await loadConfig(), origin, 'cloudflare', Date.now()));
      healthResponse = null;
      const before = await readFile(configFile, 'utf8');
      await assert.rejects(refreshAuthFor(origin, signal()), error => error.kind === 'remote' && /Unable to reach/.test(error.message));
      assert.equal(healthCalls, 2);
      assert.equal(cachedAuthProvider(await loadConfig(), origin), null);
      assert.notEqual(await readFile(configFile, 'utf8'), before);
    });
  });
});
