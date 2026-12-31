import assert from 'node:assert/strict';
import { test } from 'node:test';
import { base64url, decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { Env } from '../src/types.ts';
import { currentAccount } from '../src/accounts/auth.ts';
import { authRoute } from '../src/accounts/auth-routes.ts';
import { githubCallback, githubLogin } from '../src/accounts/github-auth.ts';
import { createCliToken } from '../src/accounts/cli-tokens.ts';
import { encryptHost, decryptHost, encryptionKeyBytes, deriveSigningKey } from '../src/accounts/crypto.ts';
import { apiFailure } from '../src/accounts/http.ts';
import { verifyGithubDeployment } from '../scripts/deployment-health.ts';

const origin = 'https://ssh.example.com';
const baseEnv = {
  AUTH_PROVIDER: 'github', APP_ORIGIN: origin,
  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-client-secret', GH_ADMIN_ID: '123',
  ACCESS_TEAM_DOMAIN: 'test-oauth.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
};

interface MemoryWorkspace {
  account_id: string;
  auth_provider: 'cloudflare' | 'github';
  auth_revision: number;
  access_not_before: number;
  access_admin_email: string | null;
}

interface MemoryCliToken {
  token_hash: string;
  id: string;
  account_id: string;
  username: string;
  name: string;
  actions: string;
  host_ids: string | null;
  auth_revision: number;
  expires_at: number;
  created_at: number;
  last_used_at: number | null;
}

interface MemoryRevokedSession {
  jti: string;
  account_id: string;
  expires_at: number;
  revoked_at: number;
}

function environment(overrides: Partial<MemoryWorkspace> = {}) {
  const state: MemoryWorkspace = {
    account_id: 'legacy-access-owner', auth_provider: 'github', auth_revision: 1, access_not_before: 0,
    access_admin_email: 'admin@example.com',
    ...overrides,
  };
  const cliCodes = new Map<string, number>();
  const cliTokens = new Map<string, MemoryCliToken>();
  const revokedSessions = new Map<string, MemoryRevokedSession>();
  const matchingTokens = (accountId: unknown, revision?: unknown, now?: unknown) => [...cliTokens.values()].filter((row) =>
    row.account_id === accountId
    && (revision === undefined || row.auth_revision === revision)
    && (now === undefined || row.expires_at > (now as number)));
  const DB = {
    prepare(sql: string) {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) { params = values; return statement; },
        async first<T>() {
          if (sql.includes('FROM cli_tokens')) {
            const row = cliTokens.get(params[0] as string);
            return (row && row.account_id === params[1] ? { ...row } : null) as T;
          }
          const row: Record<string, unknown> = { ...state };
          if (sql.includes('revoked_sessions')) {
            const jti = params[0] as string | null;
            const revoked = jti !== null && [...revokedSessions.values()].some((entry) =>
              entry.jti === jti && entry.account_id === state.account_id && entry.expires_at > (params[2] as number));
            row.session_revoked = revoked ? 1 : 0;
          }
          return row as T;
        },
        async all<T>() {
          const rows = sql.includes('FROM cli_tokens')
            ? matchingTokens(params[0], params[1], params[2]) : [];
          return { results: rows as T[] };
        },
        async run() {
          let changes = 0;
          if (sql.startsWith('DELETE FROM cli_auth_codes')) {
            for (const [hash, expires] of cliCodes) if (expires <= (params[0] as number)) cliCodes.delete(hash);
          } else if (sql.startsWith('INSERT OR IGNORE INTO cli_auth_codes')) {
            const hash = params[0] as string;
            if (!cliCodes.has(hash)) { cliCodes.set(hash, params[2] as number); changes = 1; }
          } else if (sql.startsWith('DELETE FROM cli_tokens WHERE account_id = ? AND (expires_at <= ? OR auth_revision != ?)')) {
            for (const [hash, row] of cliTokens) {
              if (row.account_id === params[0] && (row.expires_at <= (params[1] as number) || row.auth_revision !== params[2])) {
                cliTokens.delete(hash); changes++;
              }
            }
          } else if (sql.startsWith('DELETE FROM cli_tokens WHERE id = ? AND account_id = ?')) {
            for (const [hash, row] of cliTokens) {
              if (row.id === params[0] && row.account_id === params[1]) { cliTokens.delete(hash); changes = 1; }
            }
          } else if (sql.startsWith('INSERT INTO cli_tokens')) {
            const accountId = params[2] as string;
            const active = [...cliTokens.values()].filter((row) => row.account_id === accountId).length;
            if (active < (params[11] as number)) {
              cliTokens.set(params[0] as string, {
                token_hash: params[0] as string, id: params[1] as string, account_id: accountId,
                username: params[3] as string, name: params[4] as string, actions: params[5] as string,
                host_ids: params[6] as string | null, auth_revision: params[7] as number,
                expires_at: params[8] as number, created_at: params[9] as number, last_used_at: null,
              });
              changes = 1;
            }
          } else if (sql.startsWith('DELETE FROM revoked_sessions WHERE expires_at <= ?')) {
            for (const [jti, row] of revokedSessions) {
              if (row.expires_at <= (params[0] as number)) { revokedSessions.delete(jti); changes++; }
            }
          } else if (sql.startsWith('INSERT INTO revoked_sessions')) {
            revokedSessions.set(params[0] as string, {
              jti: params[0] as string, account_id: params[1] as string,
              expires_at: params[2] as number, revoked_at: params[3] as number,
            });
            changes = 1;
          } else if (sql.startsWith('UPDATE cli_tokens SET last_used_at = ?')) {
            for (const row of cliTokens.values()) {
              if (row.id === params[1] && row.account_id === params[2]
                && (row.last_used_at === null || row.last_used_at <= (params[3] as number))) {
                row.last_used_at = params[0] as number;
                changes = 1;
              }
            }
          } else if (sql.includes('UPDATE workspace_state')
            && params[1] === state.auth_provider && params[2] === state.auth_revision) {
            state.auth_revision++;
            state.access_not_before = params[0] as number;
            changes = 1;
          }
          return { success: true, meta: { changes } };
        },
      };
      return statement;
    },
  } as unknown as D1Database;
  return { env: { ...baseEnv, DB } as Env, state, cliCodes, cliTokens, revokedSessions };
}

const shared = environment();
const env = shared.env;
const accessKeys = await generateKeyPair('RS256');
const accessJwk = await exportJWK(accessKeys.publicKey);
const request = (path: string, cookie = '', headers = {}) => new Request(`${origin}${path}`, {
  headers: { Cookie: cookie, ...headers },
});
const cookieValue = (response: Response, name: string) =>
  response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`))!.split(';')[0];

async function start(target = env) {
  const response = await githubLogin(request('/auth/login'), target);
  const authorization = new URL(response.headers.get('Location')!);
  return { response, authorization, cookie: cookieValue(response, '__Host-edgessh-oauth') };
}

function exchange(id = 123): typeof fetch {
  return async (url, init) => {
    if (String(url).endsWith('/access_token')) {
      assert.equal(init?.method, 'POST');
      const body = init?.body as URLSearchParams;
      assert.equal(body.get('client_secret'), baseEnv.GH_CLIENT_SECRET);
      assert.equal(body.get('redirect_uri'), `${origin}/auth/callback`);
      assert.equal(body.get('code_verifier')?.length, 43);
      return Response.json({ access_token: 'private-github-token' });
    }
    assert.equal(String(url), 'https://api.github.com/user');
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer private-github-token');
    return Response.json({ id, login: 'administrator' });
  };
}

async function login(target = env) {
  const flow = await start(target);
  const response = await githubCallback(
    request(`/auth/callback?code=valid&state=${flow.authorization.searchParams.get('state')}`, flow.cookie),
    target,
    exchange(),
  );
  assert.equal(response.status, 302);
  return { response, cookie: cookieValue(response, '__Host-edgessh-session') };
}

async function accessToken(
  payload: { sub?: string; email?: string } = {},
  options: { issuer?: string; audience?: string; expires?: string; key?: CryptoKey } = {},
) {
  return await new SignJWT({ email: payload.email ?? 'admin@example.com' })
    .setProtectedHeader({ alg: 'RS256', kid: 'test' })
    .setIssuer(options.issuer ?? `https://${baseEnv.ACCESS_TEAM_DOMAIN}`)
    .setAudience(options.audience ?? baseEnv.ACCESS_AUD)
    .setSubject(payload.sub ?? 'access-subject')
    .setIssuedAt()
    .setExpirationTime(options.expires ?? '5m')
    .sign(options.key ?? accessKeys.privateKey);
}

async function withAccessKeys<T>(work: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ keys: [{ ...accessJwk, kid: 'test', alg: 'RS256' }] });
  try { return await work(); } finally { globalThis.fetch = originalFetch; }
}

test('OAuth starts with random state, S256 PKCE and no privileged scopes', async () => {
  const first = await start();
  const second = await start();
  assert.equal(first.authorization.origin, 'https://github.com');
  assert.equal(first.authorization.searchParams.get('redirect_uri'), `${origin}/auth/callback`);
  assert.equal(first.authorization.searchParams.get('scope'), '');
  assert.equal(first.authorization.searchParams.get('code_challenge_method'), 'S256');
  assert.notEqual(first.authorization.searchParams.get('state'), second.authorization.searchParams.get('state'));
  const payload = decodeJwt(first.cookie.split('=')[1]);
  const challenge = base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(payload.verifier)))));
  assert.equal(challenge, first.authorization.searchParams.get('code_challenge'));
  assert.equal(payload.state, first.authorization.searchParams.get('state'));
  assert.ok(first.response.headers.get('Set-Cookie')?.includes('Secure; HttpOnly; SameSite=Lax'));
  assert.match(first.response.headers.get('Set-Cookie')!, /Max-Age=600(?:;|$)/);
  assert.equal(first.authorization.toString().includes(baseEnv.GH_CLIENT_SECRET), false);
});

test('OAuth accepts standard Base64 encryption keys containing + and / without changing stored data', async () => {
  // 原固定密钥只有字母数字，掩盖了将标准 Base64 错当 Base64URL 解码的线上故障。
  for (const byte of [7, 251, 255]) {
    for (const padded of [true, false]) {
      const runtime = environment();
      const encoded = Buffer.alloc(32, byte).toString('base64');
      runtime.env.ENCRYPTION_KEY = padded ? encoded : encoded.replace(/=+$/, '');
      const secret = { password: 'existing-host-password' };
      const ciphertext = await encryptHost(secret, runtime.env.ENCRYPTION_KEY, runtime.state.account_id, 'host-1');
      const { cookie } = await login(runtime.env);
      const account = await currentAccount(request('/api/auth/me', cookie), runtime.env);
      assert.equal(account.username, 'administrator');
      assert.deepEqual(await decryptHost(ciphertext, runtime.env.ENCRYPTION_KEY, account.id, 'host-1'), secret);
    }
  }
});

test('deployment smoke test exercises the OAuth signer and D1 workspace', async () => {
  const runtime = environment();
  runtime.env.ENCRYPTION_KEY = Buffer.alloc(32, 251).toString('base64');
  await verifyGithubDeployment(new URL(origin).hostname, baseEnv.GH_CLIENT_ID, async (url, init) => {
    const req = new Request(url, init);
    if (new URL(req.url).pathname === '/auth/login') return githubLogin(req, runtime.env);
    try {
      await currentAccount(req, runtime.env);
      return Response.json({ authenticated: true });
    } catch (error) { return apiFailure(error); }
  });
});

test('callback binds state to its browser cookie before any token exchange', async () => {
  const flow = await start();
  let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; throw Error('must not fetch'); };
  for (const [query, cookie] of [
    ['code=valid&state=wrong', flow.cookie],
    [`code=valid&state=${flow.authorization.searchParams.get('state')}`, ''],
    [`code=valid&state=${flow.authorization.searchParams.get('state')}`, `${flow.cookie}tampered`],
    ['error=access_denied', flow.cookie],
  ]) {
    const response = await githubCallback(request(`/auth/callback?${query}`, cookie), env, fetcher);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('Set-Cookie')!, /Max-Age=0/);
  }
  assert.equal(calls, 0);
});

test('only the numeric GitHub administrator receives a revision-bound session', async () => {
  const flow = await start();
  const denied = await githubCallback(request(`/auth/callback?code=valid&state=${flow.authorization.searchParams.get('state')}`, flow.cookie), env, exchange(456));
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.getSetCookie().some((value) => value.startsWith('__Host-edgessh-session=')), false);
  const { response, cookie } = await login();
  const account = await currentAccount(request('/api/auth/me', cookie), env);
  assert.equal(account.id, shared.state.account_id);
  assert.equal(account.username, 'administrator');
  // 会话字段（jti/expiresAt）用于票据与吊销绑定，不改变账号身份语义。
  assert.equal(typeof account.session?.jti, 'string');
  assert.equal(typeof account.session?.expiresAt, 'number');
  assert.equal(response.headers.get('Location'), '/');
  assert.equal(cookie.includes('private-github-token'), false);
  assert.deepEqual({ sub: decodeJwt(cookie.split('=')[1]).sub, revision: decodeJwt(cookie.split('=')[1]).revision }, { sub: '123', revision: 1 });
});

test('login cookie and signed session last 30 days and expire together', async (context) => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  context.mock.timers.enable({ apis: ['Date'], now });
  const runtime = environment();
  // 本用例只验证 30 天绝对有效期，把空闲超时设为最大 30 天以避免中途因空闲被拒绝。
  runtime.env.SESSION_IDLE_TIMEOUT_MINUTES = '43200';
  const { response, cookie } = await login(runtime.env);
  const duration = 30 * 24 * 60 * 60;
  const header = response.headers.getSetCookie().find((value) => value.startsWith('__Host-edgessh-session='))!;
  assert.match(header, /Secure; HttpOnly; SameSite=Lax/);
  assert.match(header, /Max-Age=2592000(?:;|$)/);
  const payload = decodeJwt(cookie.split('=')[1]);
  assert.equal(payload.exp! - payload.iat!, duration);
  context.mock.timers.setTime(now + (duration - 1) * 1000);
  assert.equal((await currentAccount(request('/api/auth/me', cookie), runtime.env)).username, 'administrator');
  context.mock.timers.setTime(now + duration * 1000);
  await assert.rejects(currentAccount(request('/api/auth/me', cookie), runtime.env), /过期/);
});

test('wrong signing key, tampered cookies and changed administrator cannot access APIs', async () => {
  const { cookie } = await login();
  for (const [token, settings] of [
    [`${cookie}tampered`, env],
    [cookie, { ...env, ENCRYPTION_KEY: Buffer.alloc(32, 8).toString('base64') }],
    [cookie, { ...env, GH_ADMIN_ID: '456' }],
    [cookie, { ...env, APP_ORIGIN: 'https://another.example.com' }],
  ] as const) {
    await assert.rejects(currentAccount(request('/api/hosts', token), settings), (error: Error & { status: number }) => error.status === 401);
  }
});

test('providers accept only their own credentials and deployment state must match', async () => {
  const flow = await start();
  await assert.rejects(currentAccount(request('/api/hosts', flow.cookie.replace('__Host-edgessh-oauth=', '__Host-edgessh-session=')), env), /过期/);
  await assert.rejects(currentAccount(request('/api/hosts', 'CF_Authorization=access-token'), env), /GitHub 登录/);
  const { cookie } = await login();
  const cloudflare = environment({ auth_provider: 'cloudflare' }).env;
  await assert.rejects(currentAccount(request('/api/hosts', cookie), { ...cloudflare, AUTH_PROVIDER: 'cloudflare' }), /Cloudflare Access/);
  await assert.rejects(currentAccount(request('/api/hosts', cookie), { ...env, AUTH_PROVIDER: 'cloudflare' }), /切换尚未完成/);
  await assert.rejects(currentAccount(request('/api/hosts', cookie), { ...env, AUTH_PROVIDER: 'unknown' }), /登录方式/);
  const callback = await authRoute(request('/auth/callback?code=anything'), { ...cloudflare, AUTH_PROVIDER: 'cloudflare' });
  assert.equal(callback?.status, 404);
});

test('OAuth rejects an unexpected callback origin and hides upstream errors', async () => {
  await assert.rejects(githubLogin(new Request('https://wrong.example.com/auth/login'), env), /正式入口/);
  assert.equal((await githubCallback(new Request('https://wrong.example.com/auth/callback?code=x'), env)).status, 400);
  const flow = await start();
  const response = await githubCallback(request(`/auth/callback?code=valid&state=${flow.authorization.searchParams.get('state')}`, flow.cookie), env,
    async () => { throw Error('client-secret-and-token-in-internal-error'); });
  assert.equal(response.status, 500);
  assert.equal((await response.text()).includes('client-secret'), false);
});

test('logout revokes the presented GitHub session instead of only clearing cookies', async () => {
  const runtime = environment();
  const { cookie } = await login(runtime.env);
  const req = new Request(`${origin}/api/auth/logout`, {
    method: 'POST', headers: { Origin: origin, Cookie: cookie },
  });
  const response = (await authRoute(req, runtime.env))!;
  assert.equal((await response.json() as { redirect: string }).redirect, '/');
  assert.equal(response.headers.getSetCookie().length, 2);
  assert.ok(response.headers.getSetCookie().every((value) => value.includes('Max-Age=0')));
  assert.equal(runtime.state.auth_revision, 2);
  await assert.rejects(currentAccount(request('/api/auth/me', cookie), runtime.env), /过期/);
  await assert.rejects(authRoute(new Request(`${origin}/api/auth/logout`, { method: 'POST', headers: { Origin: origin } }), runtime.env), /GitHub 登录/);
  assert.equal((await authRoute(request('/api/auth/logout'), runtime.env))?.status, 405);
});

test('GitHub sessions carry unique jti and revoking one device leaves other sessions and CLI tokens intact', async () => {
  const runtime = environment();
  const first = await login(runtime.env);
  const second = await login(runtime.env);
  const firstPayload = decodeJwt(first.cookie.split('=')[1]);
  const secondPayload = decodeJwt(second.cookie.split('=')[1]);
  assert.match(String(firstPayload.jti), /^[0-9a-f-]{36}$/);
  assert.match(String(secondPayload.jti), /^[0-9a-f-]{36}$/);
  assert.notEqual(firstPayload.jti, secondPayload.jti);

  const issued = await createCliToken(runtime.env, {
    accountId: runtime.state.account_id, username: 'administrator', authRevision: runtime.state.auth_revision,
    name: 'CLI stays valid', actions: ['read'], hostIds: null, expiresInDays: 30,
  });
  const revoke = await authRoute(new Request(`${origin}/api/auth/session`, {
    method: 'DELETE', headers: { Origin: origin, Cookie: first.cookie },
  }), runtime.env);
  assert.equal(revoke!.status, 200);
  assert.deepEqual(await revoke!.json(), { ok: true, redirect: '/' });
  const cleared = revoke!.headers.getSetCookie();
  assert.equal(cleared.length, 2);
  assert.ok(cleared.every((value) => value.includes('Max-Age=0')));

  const stored = runtime.revokedSessions.get(String(firstPayload.jti));
  assert.equal(stored?.account_id, runtime.state.account_id);
  assert.equal(stored?.expires_at, firstPayload.exp);
  await assert.rejects(currentAccount(request('/api/auth/me', first.cookie), runtime.env), /吊销/);
  assert.equal((await currentAccount(request('/api/auth/me', second.cookie), runtime.env)).username, 'administrator');
  assert.equal(runtime.state.auth_revision, 1);
  const bearer = { Authorization: `Bearer ${issued.token}` };
  assert.equal((await currentAccount(request('/api/auth/me', '', bearer), runtime.env)).username, 'administrator');

  // 只有 DELETE 语义；CLI 令牌、Cloudflare 模式与未登录请求不能使用此接口。
  assert.equal((await authRoute(request('/api/auth/session', first.cookie), runtime.env))?.status, 405);
  await assert.rejects(authRoute(new Request(`${origin}/api/auth/session`, {
    method: 'DELETE', headers: { Origin: origin, ...bearer },
  }), runtime.env), /CLI 令牌不能退出浏览器会话/);
  await assert.rejects(authRoute(new Request(`${origin}/api/auth/session`, {
    method: 'DELETE', headers: { Origin: origin },
  }), runtime.env), /GitHub 登录/);
  const cloudflare = environment({ auth_provider: 'cloudflare' }).env;
  await assert.rejects(authRoute(new Request(`${origin}/api/auth/session`, {
    method: 'DELETE', headers: { Origin: origin, Cookie: second.cookie },
  }), { ...cloudflare, AUTH_PROVIDER: 'cloudflare' }), /不支持仅退出此设备/);
});

test('legacy cookies without jti stay valid under authRevision but cannot be revoked individually', async () => {
  const runtime = environment();
  const legacyToken = await new SignJWT({ sub: '123', username: 'administrator', revision: 1 })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer(origin)
    .setAudience(`edgessh:session:${runtime.env.GH_CLIENT_ID}:123`)
    .setIssuedAt().setExpirationTime('30m')
    .sign(await deriveSigningKey(runtime.env.ENCRYPTION_KEY, 'github-oauth-cookie'));
  const legacyCookie = `__Host-edgessh-session=${legacyToken}`;
  assert.equal((await currentAccount(request('/api/auth/me', legacyCookie), runtime.env)).username, 'administrator');
  await assert.rejects(authRoute(new Request(`${origin}/api/auth/session`, {
    method: 'DELETE', headers: { Origin: origin, Cookie: legacyCookie },
  }), runtime.env), /旧版登录凭据/);
  // 旧 Cookie 仍受全局 authRevision 约束，退出登录后失效。
  runtime.state.auth_revision = 2;
  await assert.rejects(currentAccount(request('/api/auth/me', legacyCookie), runtime.env), /过期/);
});

test('revoking a session prunes expired revocation rows and login does the same', async () => {
  const runtime = environment();
  const nowSeconds = Math.floor(Date.now() / 1000);
  runtime.revokedSessions.set('expired-on-login', {
    jti: 'expired-on-login', account_id: runtime.state.account_id, expires_at: nowSeconds - 5, revoked_at: nowSeconds - 100,
  });
  const { cookie } = await login(runtime.env);
  assert.equal(runtime.revokedSessions.has('expired-on-login'), false);
  runtime.revokedSessions.set('expired-on-revoke', {
    jti: 'expired-on-revoke', account_id: runtime.state.account_id, expires_at: nowSeconds - 1, revoked_at: nowSeconds - 50,
  });
  const response = await authRoute(new Request(`${origin}/api/auth/session`, {
    method: 'DELETE', headers: { Origin: origin, Cookie: cookie },
  }), runtime.env);
  assert.equal(response!.status, 200);
  assert.equal(runtime.revokedSessions.has('expired-on-revoke'), false);
  assert.equal(runtime.revokedSessions.size, 1);
});

test('Cloudflare logout revokes the old Access JWT and delegates the upstream logout', async () => {
  await withAccessKeys(async () => {
    const runtime = environment({ auth_provider: 'cloudflare' });
    const token = await accessToken();
    const req = new Request(`${origin}/api/auth/logout`, {
      method: 'POST', headers: { Origin: origin, 'Cf-Access-Jwt-Assertion': token },
    });
    const response = (await authRoute(req, { ...runtime.env, AUTH_PROVIDER: 'cloudflare' }))!;
    assert.equal((await response.json() as { redirect: string }).redirect, '/cdn-cgi/access/logout');
    await assert.rejects(currentAccount(request('/api/auth/me', `CF_Authorization=${token}`), {
      ...runtime.env, AUTH_PROVIDER: 'cloudflare',
    }), /失效/);
  });
});

test('only the pinned Access administrator is accepted while invalid application tokens are rejected', async () => {
  await withAccessKeys(async () => {
    const runtime = environment({ auth_provider: 'cloudflare' });
    const cloudflare = { ...runtime.env, AUTH_PROVIDER: 'cloudflare' };
    const pinned = await accessToken({ sub: 'subject', email: 'Admin@Example.com' });
    const other = await accessToken({ sub: 'other-subject', email: 'other@example.com' });
    assert.deepEqual(await currentAccount(request('/api/auth/me', `CF_Authorization=${pinned}`), cloudflare), {
      id: runtime.state.account_id, username: 'Admin@Example.com',
    });
    await assert.rejects(currentAccount(request('/api/auth/me', `CF_Authorization=${other}`), cloudflare),
      (error: Error & { status: number }) => error.status === 403);
    const unpinned = environment({ auth_provider: 'cloudflare', access_admin_email: null }).env;
    await assert.rejects(currentAccount(request('/api/auth/me', `CF_Authorization=${pinned}`), { ...unpinned, AUTH_PROVIDER: 'cloudflare' }),
      (error: Error & { status: number }) => error.status === 503);

    const wrongKeys = await generateKeyPair('RS256');
    for (const token of [
      await accessToken({}, { issuer: 'https://other.cloudflareaccess.com' }),
      await accessToken({}, { audience: 'another-application' }),
      await accessToken({}, { expires: '0s' }),
      await accessToken({}, { key: wrongKeys.privateKey }),
    ]) {
      await assert.rejects(currentAccount(request('/api/auth/me', `CF_Authorization=${token}`), cloudflare), /失效/);
    }
  });
});

test('provider round trips preserve encrypted data but never revive an old session', async () => {
  await withAccessKeys(async () => {
    const runtime = environment();
    const { cookie } = await login(runtime.env);
    const github = await currentAccount(request('/api/auth/me', cookie), runtime.env);
    const secret = { host: 'example.com', password: 'test-password' };
    const ciphertext = await encryptHost(secret, runtime.env.ENCRYPTION_KEY, github.id, 'host-1');

    runtime.state.auth_provider = 'cloudflare';
    runtime.state.auth_revision++;
    runtime.state.access_not_before = Math.floor(Date.now() / 1000) - 1;
    const token = await accessToken({ sub: 'another-access-identity', email: 'admin@example.com' });
    const cloudflareEnv = { ...runtime.env, AUTH_PROVIDER: 'cloudflare' };
    const cloudflare = await currentAccount(request('/api/auth/me', `CF_Authorization=${token}`), cloudflareEnv);
    assert.equal(cloudflare.id, github.id);
    assert.deepEqual(await decryptHost(ciphertext, runtime.env.ENCRYPTION_KEY, cloudflare.id, 'host-1'), secret);

    runtime.state.auth_provider = 'github';
    runtime.state.auth_revision++;
    await assert.rejects(currentAccount(request('/api/auth/me', cookie), runtime.env), /过期/);
    const fresh = await login(runtime.env);
    const restored = await currentAccount(request('/api/auth/me', fresh.cookie), runtime.env);
    assert.equal(restored.id, github.id);
    assert.deepEqual(await decryptHost(ciphertext, runtime.env.ENCRYPTION_KEY, restored.id, 'host-1'), secret);
  });
});

test('expired sessions are rejected even with a correct signature and revision', async () => {
  const encoder = new TextEncoder();
  const material = await crypto.subtle.importKey('raw', encryptionKeyBytes(env.ENCRYPTION_KEY), 'HKDF', false, ['deriveBits']);
  const key = new Uint8Array(await crypto.subtle.deriveBits({
    name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('edgessh:v1'), info: encoder.encode('github-oauth-cookie'),
  }, material, 256));
  const token = await new SignJWT({ sub: '123', username: 'admin', revision: 1 }).setProtectedHeader({ alg: 'HS256' })
    .setIssuer(origin).setAudience(`edgessh:session:${env.GH_CLIENT_ID}:123`)
    .setIssuedAt(1).setExpirationTime(2).sign(key);
  await assert.rejects(currentAccount(request('/api/auth/me', `__Host-edgessh-session=${token}`), env), /过期/);
});

test('CLI token authenticates Bearer requests and is revoked with workspace sessions', async () => {
  const runtime = environment();
  const { cookie } = await login(runtime.env);
  // 浏览器不再通过 GET 直接签发 CLI 令牌。
  assert.equal((await authRoute(request('/api/cli-token', cookie), runtime.env))?.status, 405);
  const issued = await createCliToken(runtime.env, {
    accountId: runtime.state.account_id, username: 'administrator', authRevision: runtime.state.auth_revision,
    name: 'Test token', actions: ['read'], hostIds: null, expiresInDays: 30,
  });
  assert.match(issued.token, /^edgessh_cli_[A-Za-z0-9_-]{43}$/);
  const stored = [...runtime.cliTokens.values()][0];
  assert.notEqual(stored.token_hash, issued.token);
  assert.equal(JSON.stringify(stored).includes(issued.token), false);
  const bearer = { Authorization: `Bearer ${issued.token}` };
  const account = await currentAccount(request('/api/auth/me', '', bearer), runtime.env);
  assert.equal(account.username, 'administrator');
  assert.deepEqual(account.cliToken, {
    id: issued.id, name: issued.name, actions: issued.actions, hostIds: issued.hostIds,
    expiresAt: issued.expiresAt, createdAt: issued.createdAt,
  });
  // 浏览器 Cookie 令牌与旧式 JWT 不能作为 CLI 令牌使用。
  const browserToken = cookie.slice('__Host-edgessh-session='.length);
  for (const token of [browserToken, 'header.payload.signature']) {
    await assert.rejects(currentAccount(request('/api/auth/me', '', { Authorization: `Bearer ${token}` }), runtime.env), /CLI 令牌无效/);
  }
  // CLI 令牌不能借退出登录接口提升 authRevision 注销浏览器与其他令牌。
  await assert.rejects(authRoute(new Request(`${origin}/api/auth/logout`, {
    method: 'POST', headers: { Origin: origin, ...bearer },
  }), runtime.env), /CLI 令牌不能退出/);
  runtime.state.auth_revision++;
  await assert.rejects(currentAccount(request('/api/auth/me', '', bearer), runtime.env), /CLI 令牌无效/);
});

test('CLI browser authorization only redirects a one-time code to a loopback callback', async () => {
  const runtime = environment();
  const { cookie } = await login(runtime.env);
  const state = 'a'.repeat(32);
  const verifier = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const redirect = 'http://127.0.0.1:54321/callback';
  const authLink = (linkState = state, codeChallenge = challenge) =>
    `/cli-auth?redirect=${encodeURIComponent(redirect)}&state=${linkState}&challenge=${encodeURIComponent(codeChallenge)}`;
  const exchange = async (code: string, codeVerifier = verifier) => {
    try {
      return await authRoute(new Request(`${origin}/api/cli-token`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, verifier: codeVerifier }),
      }), runtime.env);
    } catch (error) { return apiFailure(error); }
  };
  const response = await authRoute(request(`${authLink()}&name=${encodeURIComponent('Agent CI')}`, cookie), runtime.env);
  assert.equal(response?.status, 302);
  const location = new URL(response!.headers.get('Location')!);
  assert.equal(location.origin, 'http://127.0.0.1:54321');
  assert.equal(location.pathname, '/callback');
  assert.equal(location.searchParams.get('state'), state);
  assert.equal(location.searchParams.get('token'), null);
  const code = location.searchParams.get('code')!;
  // 授权码先校验 PKCE verifier，再在 D1 记录一次性使用。
  const wrongVerifier = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  assert.equal((await exchange(code, wrongVerifier))?.status, 401);
  const exchanged = await exchange(code);
  assert.equal(exchanged?.status, 200);
  const { token, username, expiresIn } = await exchanged!.json();
  assert.equal(username, 'administrator');
  assert.equal(expiresIn, 30 * 24 * 60 * 60);
  assert.match(token, /^edgessh_cli_[A-Za-z0-9_-]{43}$/);
  assert.equal(JSON.stringify([...runtime.cliTokens.values()]).includes(token), false);
  const account = await currentAccount(request('/api/auth/me', '', { Authorization: `Bearer ${token}` }), runtime.env);
  assert.equal(account.username, 'administrator');
  assert.equal(account.cliToken?.name, 'Agent CI');
  assert.deepEqual(account.cliToken?.actions, ['read', 'connect', 'exec', 'sftp', 'credentials', 'manage']);
  assert.equal(account.cliToken?.hostIds, null);
  assert.equal((await exchange(code))?.status, 401);
  // 授权码与 CLI/浏览器会话用途隔离，不能当作 Bearer 令牌。
  await assert.rejects(currentAccount(request('/api/auth/me', '', { Authorization: `Bearer ${code}` }), runtime.env), /CLI 令牌无效/);
  for (const bad of [`https://evil.example.com/callback`, `http://127.0.0.1:54321/other`, `http://127.0.0.1:70000/callback`]) {
    const rejected = await authRoute(request(`/cli-auth?redirect=${encodeURIComponent(bad)}&state=${state}&challenge=${challenge}`, cookie), runtime.env);
    assert.equal(rejected?.status, 400);
  }
  assert.equal((await authRoute(request(authLink('short'), cookie), runtime.env))?.status, 400);
  assert.equal((await authRoute(request(authLink(state, 'a'.repeat(42)), cookie), runtime.env))?.status, 400);
  assert.equal((await authRoute(request(`${authLink()}&name=${encodeURIComponent('x'.repeat(81))}`, cookie), runtime.env))?.status, 400);
  assert.equal((await authRoute(request(`/cli-auth?redirect=${encodeURIComponent(redirect)}&state=${state}`, cookie), runtime.env))?.status, 400);
  await assert.rejects(authRoute(request(authLink()), runtime.env), /请先使用 GitHub 登录/);
});
