import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { base64url, decodeJwt, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import type { Env } from '../src/types.ts';
import { authRoute } from '../src/accounts/auth-routes.ts';
import { currentAccount } from '../src/accounts/auth.ts';
import { cliTokensRoute } from '../src/accounts/cli-tokens.ts';
import { clearOidcDiscoveryCache } from '../src/accounts/oidc-auth.ts';
import { apiFailure } from '../src/accounts/http.ts';
import { enableOtp } from '../src/accounts/security.ts';
import { generateTotpSecret, totpCode } from '../src/accounts/totp.ts';
import { FLOW_COOKIE, LOGIN_MFA_COOKIE, SESSION_COOKIE } from '../src/accounts/web-session.ts';
import { workspaceState } from '../src/accounts/workspace.ts';

const origin = 'https://ssh.example.com';
const issuer = 'https://idp.example.com';
const clientId = 'edgessh-oidc-client';
const clientSecret = 'oidc-client-secret-value';
const adminSub = 'oidc-admin-subject';
const migrationsDir = new URL('../migrations/', import.meta.url);
const migrationNames = readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort();
const idpKeys = await generateKeyPair('RS256');
const otherKeys = await generateKeyPair('RS256');
const publicJwk = { ...await exportJWK(idpKeys.publicKey), kid: 'idp-key-1', alg: 'RS256', use: 'sig' };

function fixture() {
  clearOidcDiscoveryCache();
  const sqlite = new DatabaseSync(':memory:');
  for (const name of migrationNames) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  sqlite.prepare(`UPDATE workspace_state SET account_id = 'owner', auth_provider = 'oidc',
    auth_revision = 1, access_not_before = 0, github_admin_id = NULL, access_admin_email = NULL,
    oidc_admin_sub = ?, oidc_issuer = ? WHERE id = 1`).run(adminSub, issuer);
  const prepare = (sql: string) => {
    let params: any[] = [];
    const query = sqlite.prepare(sql);
    const statement: any = {
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const env = {
    AUTH_PROVIDER: 'oidc', APP_ORIGIN: origin,
    ENCRYPTION_KEY: Buffer.alloc(32, 11).toString('base64'),
    OIDC_ISSUER: issuer, OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: clientSecret, OIDC_ADMIN_SUB: adminSub,
    DB: { prepare },
  } as unknown as Env;
  return { sqlite, env };
}

function request(path: string, cookie = '', headers: Record<string, string> = {}): Request {
  return new Request(`${origin}${path}`, { headers: { Cookie: cookie, ...headers } });
}

function jsonRequest(path: string, method = 'POST', body?: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${origin}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function cookiePair(response: Response, name: string): string {
  const raw = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : '';
}

function cookieHeader(response: Response, name: string): string {
  return response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`)) ?? '';
}

interface IdpOptions {
  discoveryIssuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  jwksUri?: string;
  discoveryStatus?: number;
  tokenStatus?: number;
  tokenBody?: string;
  tokenJson?: unknown;
  fetchError?: boolean;
  idToken?: string | ((body: URLSearchParams) => Promise<string> | string);
}

function idpFetch(options: IdpOptions = {}) {
  const calls: Array<{ url: string; body?: string }> = [];
  const tokenEndpoint = options.tokenEndpoint ?? `${issuer}/token`;
  const jwksUri = options.jwksUri ?? `${issuer}/jwks`;
  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({
      url,
      body: init?.body instanceof URLSearchParams ? init.body.toString()
        : typeof init?.body === 'string' ? init.body : undefined,
    });
    if (url === `${issuer}/.well-known/openid-configuration`) {
      if (options.discoveryStatus && options.discoveryStatus !== 200) return new Response('', { status: options.discoveryStatus });
      return Response.json({
        issuer: options.discoveryIssuer ?? issuer,
        authorization_endpoint: options.authorizationEndpoint ?? 'https://idp.example.com/authorize',
        token_endpoint: tokenEndpoint,
        jwks_uri: jwksUri,
      });
    }
    if (url === jwksUri) return Response.json({ keys: [publicJwk] });
    if (url === tokenEndpoint) {
      if (options.fetchError) throw new Error(`network down for ${clientSecret}`);
      if (options.tokenStatus && options.tokenStatus !== 200) {
        return new Response(options.tokenBody ?? '{"error":"invalid_grant"}', {
          status: options.tokenStatus, headers: { 'Content-Type': 'application/json' },
        });
      }
      const body = new URLSearchParams(String(init?.body ?? ''));
      const idToken = typeof options.idToken === 'function' ? await options.idToken(body) : options.idToken;
      return Response.json(options.tokenJson ?? { access_token: 'opaque-access-token', token_type: 'Bearer', id_token: idToken });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { fetcher, calls };
}

interface IdTokenOptions {
  key?: CryptoKey;
  issuer?: string;
  audience?: string;
  expiresIn?: number | string;
  issuedAt?: number;
  kid?: string;
}

async function idToken(claims: JWTPayload, options: IdTokenOptions = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: options.kid ?? 'idp-key-1' })
    .setIssuer(options.issuer ?? issuer)
    .setAudience(options.audience ?? clientId)
    .setIssuedAt(options.issuedAt ?? now);
  if (options.expiresIn !== undefined) jwt.setExpirationTime(options.expiresIn);
  else jwt.setExpirationTime(now + 300);
  return await jwt.sign(options.key ?? idpKeys.privateKey);
}

async function withFetch<T>(fetcher: typeof fetch, work: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await work(); } finally { globalThis.fetch = original; }
}

async function start(env: Env, fetcher: typeof fetch) {
  const response = await withFetch(fetcher, async () => (await authRoute(request('/auth/login'), env))!);
  assert.equal(response.status, 302);
  const authorization = new URL(response.headers.get('Location')!);
  const flowSetCookie = cookieHeader(response, FLOW_COOKIE);
  return { response, authorization, flowCookie: flowSetCookie.split(';')[0], flowSetCookie };
}

async function callback(env: Env, flow: Awaited<ReturnType<typeof start>>, fetcher: typeof fetch, query?: string) {
  const state = flow.authorization.searchParams.get('state')!;
  const path = `/auth/callback?${query ?? `code=valid-code&state=${encodeURIComponent(state)}`}`;
  return await withFetch(fetcher, async () => (await authRoute(request(path, flow.flowCookie), env))!);
}

async function login(env: Env, overrides: { claims?: JWTPayload; token?: IdTokenOptions } = {}) {
  const flow = await start(env, idpFetch().fetcher);
  const claims = overrides.claims ?? { preferred_username: 'alice', email: 'alice@example.com', name: 'Alice' };
  const idp = idpFetch({
    idToken: async () => await idToken({
      sub: adminSub, nonce: flow.authorization.searchParams.get('nonce')!, ...claims,
    }, overrides.token),
  });
  const response = await callback(env, flow, idp.fetcher);
  return { flow, response, cookie: cookiePair(response, SESSION_COOKIE) };
}

function auditRows(sqlite: DatabaseSync, action: string) {
  return sqlite.prepare('SELECT action, target_id, source FROM audit_log WHERE action = ? ORDER BY rowid ASC').all(action) as
    Array<{ action: string; target_id: string; source: string }>;
}

test('OIDC login redirects with state, nonce and S256 PKCE while keeping the flow cookie opaque', async () => {
  const { env } = fixture();
  const first = await start(env, idpFetch().fetcher);
  const second = await start(env, idpFetch().fetcher);
  const params = first.authorization.searchParams;
  assert.equal(first.authorization.origin, 'https://idp.example.com');
  assert.equal(first.authorization.pathname, '/authorize');
  assert.equal(params.get('response_type'), 'code');
  assert.equal(params.get('scope'), 'openid profile email');
  assert.equal(params.get('client_id'), clientId);
  assert.equal(params.get('redirect_uri'), `${origin}/auth/callback`);
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.ok((params.get('state')?.length ?? 0) >= 43);
  assert.ok((params.get('nonce')?.length ?? 0) >= 43);
  assert.notEqual(params.get('state'), second.authorization.searchParams.get('state'));
  assert.notEqual(params.get('nonce'), second.authorization.searchParams.get('nonce'));
  const payload = decodeJwt(first.flowCookie.slice(`${FLOW_COOKIE}=`.length));
  const challenge = base64url.encode(new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(payload.verifier))),
  ));
  assert.equal(challenge, params.get('code_challenge'));
  assert.equal(payload.state, params.get('state'));
  assert.equal(payload.nonce, params.get('nonce'));
  assert.match(first.flowSetCookie, /Path=\/; Secure; HttpOnly; SameSite=Lax/);
  assert.match(first.flowSetCookie, /Max-Age=600(?:;|$)/);
  assert.equal(first.authorization.toString().includes(clientSecret), false);
  assert.equal(first.flowCookie.includes('opaque-access-token'), false);
});

test('OIDC callback exchanges the code, validates the id_token and creates a session', async () => {
  const { sqlite, env } = fixture();
  const seen: { body?: URLSearchParams } = {};
  const flow = await start(env, idpFetch().fetcher);
  const callbackIdp = idpFetch({
    idToken: async (body) => {
      seen.body = body;
      return await idToken({
        sub: adminSub, nonce: flow.authorization.searchParams.get('nonce')!,
        preferred_username: 'alice', email: 'alice@example.com', name: 'Alice',
      });
    },
  });
  const response = await callback(env, flow, callbackIdp.fetcher);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), '/');
  const sessionCookie = cookiePair(response, SESSION_COOKIE);
  assert.ok(sessionCookie.length > 0);
  assert.match(cookieHeader(response, FLOW_COOKIE), /Max-Age=0/);
  const tokenCall = callbackIdp.calls.find((call) => call.url === `${issuer}/token`);
  assert.ok(tokenCall);
  const tokenBody = new URLSearchParams(tokenCall.body);
  assert.equal(tokenBody.get('grant_type'), 'authorization_code');
  assert.equal(tokenBody.get('code'), 'valid-code');
  assert.equal(tokenBody.get('redirect_uri'), `${origin}/auth/callback`);
  assert.equal(tokenBody.get('client_id'), clientId);
  assert.equal(tokenBody.get('client_secret'), clientSecret);
  assert.equal(tokenBody.get('code_verifier'), seen.body?.get('code_verifier'));
  assert.ok((tokenBody.get('code_verifier')?.length ?? 0) >= 43);

  const account = await currentAccount(request('/api/auth/me', sessionCookie), env);
  assert.equal(account.id, 'owner');
  assert.equal(account.username, 'alice');
  assert.equal(typeof account.session?.jti, 'string');
  assert.equal(decodeJwt(sessionCookie.slice(`${SESSION_COOKIE}=`.length)).sub, adminSub);
  assert.deepEqual(auditRows(sqlite, 'auth.login').map(({ target_id, source }) => ({ target_id, source })),
    [{ target_id: 'oidc', source: 'web' }]);
  const dump = JSON.stringify(sqlite.prepare('SELECT * FROM audit_log').all());
  assert.equal(dump.includes(clientSecret), false);
  assert.equal(dump.includes('opaque-access-token'), false);
  // 回调响应已清除流程 Cookie；再次使用空流程 Cookie 会被拒绝。
  const replay = await callback(env, { ...flow, flowCookie: `${FLOW_COOKIE}=` }, callbackIdp.fetcher);
  assert.equal(replay.status, 401);
});

test('OIDC username falls back through preferred_username, email, name and sub', async () => {
  const cases: Array<[JWTPayload, string]> = [
    [{ preferred_username: 'pref', email: 'mail@example.com', name: 'Name' }, 'pref'],
    [{ email: 'mail@example.com', name: 'Name' }, 'mail@example.com'],
    [{ name: 'Name' }, 'Name'],
    [{}, adminSub],
  ];
  for (const [claims, expected] of cases) {
    const { env } = fixture();
    const { response, cookie } = await login(env, { claims });
    assert.equal(response.status, 302);
    const account = await currentAccount(request('/api/auth/me', cookie), env);
    assert.equal(account.username, expected);
  }
});

test('OIDC callback binds state to the flow cookie and rejects tampered or replayed flows before token exchange', async () => {
  const { env } = fixture();
  const flow = await start(env, idpFetch().fetcher);
  let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; throw new Error('must not fetch'); };
  for (const [query, cookie] of [
    ['code=valid-code&state=wrong', flow.flowCookie],
    [`code=valid-code&state=${flow.authorization.searchParams.get('state')}`, ''],
    [`code=valid-code&state=${flow.authorization.searchParams.get('state')}`, `${flow.flowCookie}tampered`],
    ['error=access_denied', flow.flowCookie],
  ]) {
    const response = await withFetch(fetcher, async () => (await authRoute(request(`/auth/callback?${query}`, cookie), env))!);
    assert.equal(response.status, 401);
    assert.match(cookieHeader(response, FLOW_COOKIE), /Max-Age=0/);
  }
  assert.equal(calls, 0);
  const wrongOrigin = await withFetch(fetcher, async () => (await authRoute(
    new Request('https://wrong.example.com/auth/callback?code=x'), env,
  ))!);
  assert.equal(wrongOrigin.status, 400);
});

test('OIDC rejects invalid id_token nonce, signature, expiry, audience, issuer and subject', async () => {
  const { sqlite, env } = fixture();
  const cases: Array<[string, { claims?: JWTPayload; token?: IdTokenOptions }]> = [
    ['nonce', { claims: { nonce: 'wrong-nonce' } }],
    ['signature', { token: { key: otherKeys.privateKey } }],
    ['expired', { token: { issuedAt: Math.floor(Date.now() / 1000) - 600, expiresIn: Math.floor(Date.now() / 1000) - 300 } }],
    ['audience', { token: { audience: 'another-client' } }],
    ['issuer', { token: { issuer: 'https://other-idp.example.com' } }],
  ];
  for (const [label, overrides] of cases) {
    clearOidcDiscoveryCache();
    const flow = await start(env, idpFetch().fetcher);
    const idp = idpFetch({
      idToken: async () => await idToken({
        sub: adminSub, nonce: flow.authorization.searchParams.get('nonce')!, preferred_username: 'alice',
        ...overrides.claims,
      }, overrides.token),
    });
    const response = await callback(env, flow, idp.fetcher);
    assert.equal(response.status, 401, label);
    assert.equal(response.headers.getSetCookie().some((value) => value.startsWith(`${SESSION_COOKIE}=`)), false, label);
  }
  // 缺少必需 sub 也拒绝。
  const flow = await start(env, idpFetch().fetcher);
  const missingSub = idpFetch({ idToken: await idToken({ nonce: flow.authorization.searchParams.get('nonce')! }) });
  assert.equal((await callback(env, flow, missingSub.fetcher)).status, 401);
  assert.equal(auditRows(sqlite, 'auth.login').length, 0);
});

test('OIDC rejects any sub that is not the pinned administrator or an issuer mismatch with 403 and no session', async () => {
  const { sqlite, env } = fixture();
  const flow = await start(env, idpFetch().fetcher);
  const wrongSub = idpFetch({
    idToken: async () => await idToken({ sub: 'another-user', nonce: flow.authorization.searchParams.get('nonce')! }),
  });
  const denied = await callback(env, flow, wrongSub.fetcher);
  assert.equal(denied.status, 403);
  assert.match(await denied.text(), /固定的管理员/);
  assert.equal(denied.headers.getSetCookie().some((value) => value.startsWith(`${SESSION_COOKIE}=`)), false);
  assert.equal(auditRows(sqlite, 'auth.login').length, 0);

  sqlite.prepare("UPDATE workspace_state SET oidc_issuer = 'https://other-idp.example.com' WHERE id = 1").run();
  const flow2 = await start(env, idpFetch().fetcher);
  const issuerMismatch = idpFetch({
    idToken: async () => await idToken({ sub: adminSub, nonce: flow2.authorization.searchParams.get('nonce')! }),
  });
  const rejected = await callback(env, flow2, issuerMismatch.fetcher);
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.getSetCookie().some((value) => value.startsWith(`${SESSION_COOKIE}=`)), false);

  sqlite.prepare("UPDATE workspace_state SET auth_provider = 'cloudflare' WHERE id = 1").run();
  const flow3 = await start(env, idpFetch().fetcher);
  const wrongProvider = idpFetch({
    idToken: async () => await idToken({ sub: adminSub, nonce: flow3.authorization.searchParams.get('nonce')! }),
  });
  assert.equal((await callback(env, flow3, wrongProvider.fetcher)).status, 503);
});

test('OIDC token endpoint and discovery failures stay generic and never leak the client secret', async () => {
  const { env } = fixture();
  for (const options of [
    { tokenStatus: 400, tokenBody: `{"error":"invalid_grant","client_secret":"${clientSecret}"}` },
    { tokenStatus: 500, tokenBody: `upstream exploded ${clientSecret}` },
    { fetchError: true },
    { tokenJson: { token_type: 'Bearer' } },
  ]) {
    clearOidcDiscoveryCache();
    const current = await start(env, idpFetch().fetcher);
    const response = await callback(env, current, idpFetch(options).fetcher);
    assert.ok(response.status === 401 || response.status === 502, String(response.status));
    const text = await response.text();
    assert.equal(text.includes(clientSecret), false);
    assert.equal(text.includes('opaque-access-token'), false);
    assert.equal(text.includes('invalid_grant'), false);
  }
  for (const options of [
    { discoveryIssuer: 'https://other-idp.example.com' },
    { authorizationEndpoint: 'http://idp.example.com/authorize' },
    { tokenEndpoint: 'http://idp.example.com/token' },
    { jwksUri: 'http://idp.example.com/jwks' },
    { discoveryStatus: 500 },
  ]) {
    clearOidcDiscoveryCache();
    const response = await withFetch(idpFetch(options).fetcher, async () => {
      try { return (await authRoute(request('/auth/login'), env))!; } catch (error) { return apiFailure(error); }
    });
    assert.equal(response.status, 502);
    assert.equal((await response.text()).includes(clientSecret), false);
  }
});

test('OIDC CLI login exchanges a loopback authorization code with PKCE verifier only once', async () => {
  const { sqlite, env } = fixture();
  const { cookie } = await login(env);
  const state = 'a'.repeat(32);
  const verifier = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const redirect = 'http://127.0.0.1:54321/callback';
  const authLink = `/cli-auth?redirect=${encodeURIComponent(redirect)}&state=${state}&challenge=${encodeURIComponent(challenge)}&name=${encodeURIComponent('OIDC Agent')}`;
  const authorized = (await authRoute(request(authLink, cookie), env))!;
  assert.equal(authorized.status, 302);
  const location = new URL(authorized.headers.get('Location')!);
  assert.equal(location.origin, 'http://127.0.0.1:54321');
  assert.equal(location.searchParams.get('state'), state);
  const code = location.searchParams.get('code')!;
  assert.ok(code);
  const exchange = async (codeVerifier: string) => {
    try {
      return (await authRoute(jsonRequest('/api/cli-token', 'POST', { code, verifier: codeVerifier }), env))!;
    } catch (error) { return apiFailure(error); }
  };
  const wrongVerifier = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  assert.equal((await exchange(wrongVerifier)).status, 401);
  const exchanged = await exchange(verifier);
  assert.equal(exchanged.status, 200);
  const body = await exchanged.json() as { token: string; username: string; expiresIn: number };
  assert.equal(body.username, 'alice');
  assert.match(body.token, /^edgessh_cli_[A-Za-z0-9_-]{43}$/);
  const account = await currentAccount(request('/api/auth/me', '', { Authorization: `Bearer ${body.token}` }), env);
  assert.equal(account.username, 'alice');
  assert.equal(account.cliToken?.name, 'OIDC Agent');
  assert.equal((await exchange(verifier)).status, 401);
  assert.deepEqual(auditRows(sqlite, 'auth.login').map(({ target_id, source }) => ({ target_id, source })), [
    { target_id: 'oidc', source: 'web' },
    { target_id: 'oidc-cli', source: 'cli' },
  ]);
  // OIDC 模式同样开放 CLI 令牌管理路由；未登录访问 /cli-auth 使用 OIDC 文案。
  await assert.rejects(authRoute(request(authLink), env), /请先使用 OIDC 登录/);
  const browserAccount = await currentAccount(request('/api/auth/me', cookie), env);
  const listed = await cliTokensRoute(request('/api/cli-tokens', cookie), env, browserAccount, '/api/cli-tokens');
  assert.equal(listed.status, 200);
  assert.equal((await listed.json() as { tokens: unknown[] }).tokens.length, 1);
  assert.equal((await authRoute(request('/api/cli-token', cookie), env))!.status, 405);
});

test('OIDC session DELETE revokes only the current device and keeps other sessions', async () => {
  const { sqlite, env } = fixture();
  const first = await login(env);
  const second = await login(env);
  const firstPayload = decodeJwt(first.cookie.slice(`${SESSION_COOKIE}=`.length));
  const secondPayload = decodeJwt(second.cookie.slice(`${SESSION_COOKIE}=`.length));
  assert.notEqual(firstPayload.jti, secondPayload.jti);
  const revoke = (await authRoute(new Request(`${origin}/api/auth/session`, {
    method: 'DELETE', headers: { Origin: origin, Cookie: first.cookie },
  }), env))!;
  assert.equal(revoke.status, 200);
  assert.deepEqual(await revoke.json(), { ok: true, redirect: '/' });
  assert.ok(revoke.headers.getSetCookie().every((value) => value.includes('Max-Age=0')));
  await assert.rejects(currentAccount(request('/api/auth/me', first.cookie), env), /吊销/);
  assert.equal((await currentAccount(request('/api/auth/me', second.cookie), env)).username, 'alice');
  const workspace = await workspaceState(env);
  assert.equal(workspace.authRevision, 1);
  assert.deepEqual(auditRows(sqlite, 'auth.session_revoke').map(({ target_id, source }) => ({ target_id, source })),
    [{ target_id: 'oidc', source: 'web' }]);
  assert.equal((await authRoute(request('/api/auth/session', first.cookie), env))!.status, 405);
});

test('OIDC logout revokes every session, bumps auth_revision and invalidates old cookies', async () => {
  const { sqlite, env } = fixture();
  const { cookie } = await login(env);
  const response = (await authRoute(new Request(`${origin}/api/auth/logout`, {
    method: 'POST', headers: { Origin: origin, Cookie: cookie },
  }), env))!;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { redirect: '/' });
  assert.ok(response.headers.getSetCookie().length >= 2);
  assert.ok(response.headers.getSetCookie().every((value) => value.includes('Max-Age=0')));
  assert.equal((await workspaceState(env)).authRevision, 2);
  await assert.rejects(currentAccount(request('/api/auth/me', cookie), env), /过期/);
  assert.deepEqual(auditRows(sqlite, 'auth.logout').map(({ target_id, source }) => ({ target_id, source })),
    [{ target_id: 'oidc', source: 'web' }]);
  assert.equal((await authRoute(request('/api/auth/logout'), env))!.status, 405);
});

test('OIDC login completes Passkey/TOTP step-up through the shared login MFA endpoints', async () => {
  const { sqlite, env } = fixture();
  sqlite.prepare(`INSERT INTO webauthn_credentials
    (id, account_id, public_key, alg, counter, name, transports, created_at, last_used_at)
    VALUES ('cred-1', 'owner', 'public-key-material', -7, 0, 'existing passkey', NULL, ?, NULL)`).run(Date.now());
  const secret = generateTotpSecret();
  const base = Date.now() - 120_000;
  await enableOtp(env, 'owner', secret, await totpCode(secret, base), base, 'web');
  const flow = await start(env, idpFetch().fetcher);
  const idp = idpFetch({
    idToken: async () => await idToken({
      sub: adminSub, nonce: flow.authorization.searchParams.get('nonce')!, preferred_username: 'alice',
    }),
  });
  const pending = await callback(env, flow, idp.fetcher);
  assert.equal(pending.status, 302);
  assert.equal(pending.headers.get('Location'), '/?login=mfa');
  assert.equal(cookiePair(pending, SESSION_COOKIE), '');
  const mfaCookie = cookiePair(pending, LOGIN_MFA_COOKIE);
  assert.ok(mfaCookie.length > 0);
  assert.match(cookieHeader(pending, LOGIN_MFA_COOKIE), /Max-Age=300(?:;|$)/);
  const options = (await authRoute(jsonRequest('/api/auth/login/options', 'POST', {}, { Cookie: mfaCookie }), env))!;
  assert.equal(options.status, 200);
  const choices = await options.json() as { methods: { passkey: boolean; totp: boolean; recovery: boolean } };
  assert.equal(choices.methods.totp, true);
  const now = Date.now();
  const verified = (await authRoute(jsonRequest('/api/auth/login/verify', 'POST', { code: await totpCode(secret, now) }, {
    Cookie: mfaCookie
  }), env))!;
  assert.equal(verified.status, 200);
  assert.deepEqual(await verified.json(), { ok: true, redirect: '/' });
  const sessionCookie = cookiePair(verified, SESSION_COOKIE);
  assert.ok(sessionCookie.length > 0);
  assert.ok(cookieHeader(verified, LOGIN_MFA_COOKIE).includes('Max-Age=0'));
  const account = await currentAccount(request('/api/auth/me', sessionCookie), env);
  assert.equal(account.username, 'alice');
  assert.deepEqual(auditRows(sqlite, 'auth.login').map(({ target_id, source }) => ({ target_id, source })),
    [{ target_id: 'oidc', source: 'web' }]);
});

test('migration 0033 rebuilds workspace_state, preserves existing rows and enforces the new provider and columns', () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const legacy = migrationNames.filter((name) => name < '0033');
    for (const name of legacy) {
      sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
    }
    sqlite.prepare(`UPDATE workspace_state SET account_id = 'legacy-owner', auth_provider = 'github',
      auth_revision = 3, access_not_before = 10, github_admin_id = '123', access_admin_email = 'admin@example.com'
      WHERE id = 1`).run();
    sqlite.exec(readFileSync(new URL('../migrations/0033_workspace_state_oidc.sql', import.meta.url), 'utf8'));
    const columns = (sqlite.prepare('PRAGMA table_info(workspace_state)').all() as Array<{ name: string }>)
      .map((column) => column.name);
    for (const name of ['id', 'account_id', 'auth_provider', 'auth_revision', 'access_not_before',
      'github_admin_id', 'access_admin_email', 'oidc_admin_sub', 'oidc_issuer']) {
      assert.ok(columns.includes(name), name);
    }
    const preserved = sqlite.prepare('SELECT * FROM workspace_state WHERE id = 1').get() as Record<string, unknown>;
    assert.equal(preserved.account_id, 'legacy-owner');
    assert.equal(preserved.auth_provider, 'github');
    assert.equal(preserved.auth_revision, 3);
    assert.equal(preserved.access_not_before, 10);
    assert.equal(preserved.github_admin_id, '123');
    assert.equal(preserved.access_admin_email, 'admin@example.com');
    assert.equal(preserved.oidc_admin_sub, null);
    assert.equal(preserved.oidc_issuer, null);
    sqlite.prepare("UPDATE workspace_state SET auth_provider = 'oidc', oidc_admin_sub = ?, oidc_issuer = ? WHERE id = 1")
      .run(adminSub, issuer);
    const updated = sqlite.prepare('SELECT * FROM workspace_state WHERE id = 1').get() as Record<string, unknown>;
    assert.equal(updated.auth_provider, 'oidc');
    assert.equal(updated.oidc_admin_sub, adminSub);
    assert.equal(updated.oidc_issuer, issuer);
    assert.throws(
      () => sqlite.prepare("UPDATE workspace_state SET auth_provider = 'saml' WHERE id = 1").run(),
      /CHECK|constraint/i,
    );
    assert.equal(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_state_new'").get(), undefined);
  } finally {
    sqlite.close();
  }
});
