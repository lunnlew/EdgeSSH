import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { decodeJwt, SignJWT } from 'jose';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

const bundle = await build({
  stdin: {
    contents: `export { default as worker } from './src/worker.ts';
      export { authRoute } from './src/accounts/auth-routes.ts';
      export { currentAccount } from './src/accounts/auth.ts';
      export { githubLogin, githubCallback } from './src/accounts/github-auth.ts';
      export { deriveSigningKey } from './src/accounts/crypto.ts';
      export { createCliToken } from './src/accounts/cli-tokens.ts';
      export { apiFailure } from './src/accounts/http.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  plugins: [{
    name: 'no-real-sockets',
    setup(build) {
      build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
      build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
        contents: 'export function connect() { throw Error("Real sockets forbidden"); }',
      }));
    },
  }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  worker, authRoute, currentAccount, githubLogin, githubCallback, deriveSigningKey, createCliToken, apiFailure,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const encryptionKey = Buffer.alloc(32, 13).toString('base64');

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of [
    '0001_accounts.sql', '0002_workspace_state.sql', '0005_keychain.sql', '0006_security_audit.sql',
    '0007_access_admin.sql', '0009_cli_tokens.sql', '0010_host_metadata.sql', '0011_rate_limits.sql',
    '0012_audit_retention.sql', '0013_cli_token_last_used.sql', '0014_revoked_sessions.sql', '0015_audit_source.sql', '0016_metadata_index.sql',
    '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql', '0033_workspace_state_oidc.sql',
  ]) sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  sqlite.prepare(`UPDATE workspace_state SET account_id = 'owner', auth_provider = 'github',
    auth_revision = 1, access_not_before = 0, access_admin_email = 'admin@example.com', github_admin_id = '123'
    WHERE id = 1`).run();
  const counts = { select: 0 };
  const prepare = (sql: string) => {
    if (/^\s*SELECT/i.test(sql)) counts.select++;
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
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-client-secret', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: { prepare },
  } as unknown as Env;
  return { sqlite, env, counts };
}

const request = (path: string, cookie = '', headers: Record<string, string> = {}) =>
  new Request(`${origin}${path}`, { headers: { Cookie: cookie, ...headers } });
const cookieValue = (response: Response, name: string) =>
  response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`))!.split(';')[0];

function exchange(id = 123): typeof fetch {
  return async (url) => {
    if (String(url).endsWith('/access_token')) return Response.json({ access_token: 'private-github-token' });
    assert.equal(String(url), 'https://api.github.com/user');
    return Response.json({ id, login: 'administrator' });
  };
}

async function login(env: Env) {
  const started = await githubLogin(request('/auth/login'), env);
  const authorization = new URL(started.headers.get('Location')!);
  const flow = started.headers.getSetCookie()[0].split(';')[0];
  const callback = await githubCallback(
    request(`/auth/callback?code=valid&state=${authorization.searchParams.get('state')}`, flow),
    env, exchange(),
  );
  assert.equal(callback.status, 302);
  return { response: callback, cookie: cookieValue(callback, '__Host-edgessh-session') };
}

function workerCall(method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  const requestHeaders = new Headers(headers);
  if (body !== undefined) requestHeaders.set('Content-Type', 'application/json');
  if (method !== 'GET' && method !== 'HEAD' && !requestHeaders.has('Origin')) requestHeaders.set('Origin', origin);
  return worker.fetch(new Request(`${origin}${path}`, {
    method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body),
  }), fixtureEnv);
}

let fixtureEnv: Env;

test('session JWT carries jti and revoking the current session only rejects that device', async (context) => {
  const f = fixture();
  fixtureEnv = f.env;
  context.after(() => f.sqlite.close());
  const first = await login(f.env);
  const second = await login(f.env);
  const firstPayload = decodeJwt(first.cookie.split('=')[1]);
  const secondPayload = decodeJwt(second.cookie.split('=')[1]);
  assert.match(String(firstPayload.jti), /^[0-9a-f-]{36}$/);
  assert.match(String(secondPayload.jti), /^[0-9a-f-]{36}$/);
  assert.notEqual(firstPayload.jti, secondPayload.jti);

  // 浏览器会话仍然每请求只执行一次 D1 SELECT（workspace_state + 吊销表合并查询）。
  const before = f.counts.select;
  const me = await workerCall('GET', '/api/auth/me', { Cookie: second.cookie });
  assert.equal(me.status, 200);
  assert.equal(f.counts.select - before, 1);
  const beforeRevoked = f.counts.select;
  assert.equal((await currentAccount(request('/api/auth/me', first.cookie), f.env)).username, 'administrator');
  assert.equal(f.counts.select - beforeRevoked, 1);

  const cli = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1,
    name: 'unaffected', actions: ['read'], hostIds: null, expiresInDays: 30,
  });
  // 跨站 DELETE 必须在鉴权前被同源校验拒绝。
  assert.equal((await workerCall('DELETE', '/api/auth/session', {
    Cookie: first.cookie, Origin: 'https://evil.example.com',
  })).status, 403);

  const revoked = await workerCall('DELETE', '/api/auth/session', { Cookie: first.cookie });
  assert.equal(revoked.status, 200);
  assert.deepEqual(await revoked.json(), { ok: true, redirect: '/' });
  assert.ok(revoked.headers.getSetCookie().every((value) => value.includes('Max-Age=0')));
  const stored = f.sqlite.prepare('SELECT jti, account_id, expires_at, revoked_at FROM revoked_sessions').all() as any[];
  assert.equal(stored.length, 1);
  assert.equal(stored[0].jti, firstPayload.jti);
  assert.equal(stored[0].account_id, 'owner');
  assert.equal(stored[0].expires_at, firstPayload.exp);
  assert.ok(stored[0].revoked_at > 0);

  await assert.rejects(currentAccount(request('/api/auth/me', first.cookie), f.env), /吊销/);
  assert.equal((await workerCall('GET', '/api/auth/me', { Cookie: first.cookie })).status, 401);
  assert.equal((await workerCall('GET', '/api/auth/me', { Cookie: second.cookie })).status, 200);
  // 全量 authRevision 未变化，其他浏览器设备与 CLI 令牌不受影响。
  assert.equal(f.sqlite.prepare('SELECT auth_revision FROM workspace_state WHERE id = 1').get().auth_revision, 1);
  assert.equal((await currentAccount(request('/api/auth/me', '', { Authorization: `Bearer ${cli.token}` }), f.env)).username, 'administrator');

  // 已吊销会话再次调用也拒绝；方法语义与 CLI 令牌限制保持。
  assert.equal((await workerCall('DELETE', '/api/auth/session', { Cookie: first.cookie })).status, 401);
  assert.equal((await workerCall('GET', '/api/auth/session', { Cookie: second.cookie })).status, 405);
  assert.equal((await workerCall('DELETE', '/api/auth/session', {
    Authorization: `Bearer ${cli.token}`,
  })).status, 403);

  // 全量退出语义不回归：提升 authRevision 后其余浏览器会话与 CLI 令牌一起失效。
  const logout = await workerCall('POST', '/api/auth/logout', { Cookie: second.cookie });
  assert.equal(logout.status, 200);
  assert.equal(f.sqlite.prepare('SELECT auth_revision FROM workspace_state WHERE id = 1').get().auth_revision, 2);
  assert.equal((await workerCall('GET', '/api/auth/me', { Cookie: second.cookie })).status, 401);
  assert.equal((await workerCall('GET', '/api/auth/me', { Authorization: `Bearer ${cli.token}` })).status, 401);
  const fresh = await login(f.env);
  assert.equal((await workerCall('GET', '/api/auth/me', { Cookie: fresh.cookie })).status, 200);
});

test('legacy cookies without jti remain usable under authRevision but cannot be revoked individually', async (context) => {
  const f = fixture();
  fixtureEnv = f.env;
  context.after(() => f.sqlite.close());
  const now = Math.floor(Date.now() / 1000);
  const legacy = await new SignJWT({ sub: '123', username: 'administrator', revision: 1 })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer(origin)
    .setAudience('edgessh:session:test-client:123')
    .setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(await deriveSigningKey(f.env.ENCRYPTION_KEY, 'github-oauth-cookie'));
  const legacyCookie = `__Host-edgessh-session=${legacy}`;
  assert.equal((await currentAccount(request('/api/auth/me', legacyCookie), f.env)).username, 'administrator');
  assert.equal((await workerCall('GET', '/api/auth/me', { Cookie: legacyCookie })).status, 200);
  const rejected = await workerCall('DELETE', '/api/auth/session', { Cookie: legacyCookie });
  assert.equal(rejected.status, 409);
  assert.match((await rejected.json() as any).error, /旧版登录凭据/);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM revoked_sessions').get().count, 0);

  // 旧 Cookie 仍在 authRevision 提升后失效。
  const fresh = await login(f.env);
  assert.equal((await workerCall('POST', '/api/auth/logout', { Cookie: fresh.cookie })).status, 200);
  await assert.rejects(currentAccount(request('/api/auth/me', legacyCookie), f.env), /过期/);
});

test('revocation rows expire by JWT exp and are cleaned up on revoke and login', async (context) => {
  const f = fixture();
  fixtureEnv = f.env;
  context.after(() => f.sqlite.close());
  const nowSeconds = Math.floor(Date.now() / 1000);
  f.sqlite.prepare('INSERT INTO revoked_sessions (jti, account_id, expires_at, revoked_at) VALUES (?, ?, ?, ?)')
    .run('expired-at-login-000000000000', 'owner', nowSeconds - 10, nowSeconds - 100);
  const first = await login(f.env);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM revoked_sessions').get().count, 0);

  const payload = decodeJwt(first.cookie.split('=')[1]);
  // 过期吊销记录不会拦截仍有效的 JWT（同时验证查询按 expires_at 过滤）。
  f.sqlite.prepare('INSERT INTO revoked_sessions (jti, account_id, expires_at, revoked_at) VALUES (?, ?, ?, ?)')
    .run(String(payload.jti), 'owner', nowSeconds - 1, nowSeconds - 50);
  assert.equal((await currentAccount(request('/api/auth/me', first.cookie), f.env)).username, 'administrator');

  // 吊销时清理过期行，只保留当前会话的新墓碑；过期后的旧墓碑无法影响新会话。
  f.sqlite.prepare('INSERT INTO revoked_sessions (jti, account_id, expires_at, revoked_at) VALUES (?, ?, ?, ?)')
    .run('expired-at-revoke-00000000000', 'owner', nowSeconds - 1, nowSeconds - 30);
  const response = await workerCall('DELETE', '/api/auth/session', { Cookie: first.cookie });
  assert.equal(response.status, 200);
  const rows = f.sqlite.prepare('SELECT jti, expires_at FROM revoked_sessions').all() as any[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].jti, payload.jti);
  assert.equal(rows[0].expires_at, payload.exp);
});
