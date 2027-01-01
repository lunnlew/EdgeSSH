import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

const bundle = await build({
  stdin: {
    contents: `export { default as worker } from './src/worker.ts';
      export { currentAccount } from './src/accounts/auth.ts';
      export { authRoute } from './src/accounts/auth-routes.ts';
      export { githubLogin, githubCallback } from './src/accounts/github-auth.ts';
      export { createCliToken } from './src/accounts/cli-tokens.ts';
      export {
        deriveEncryptionKeyId, deriveSigningKey, parseSessionSigningKeyEntries, resolveSessionSigningKeys,
        normalizeSessionSigningKeySecret,
      } from './src/accounts/crypto.ts';
      export {
        GITHUB_SESSION_COOKIE, SESSION_ABSOLUTE_SECONDS, SESSION_IDLE_TIMEOUT_DEFAULT_MINUTES,
        SESSION_REFRESH_THROTTLE_SECONDS, sessionIdleTimeoutSeconds, sessionRefreshIntervalSeconds,
      } from './src/accounts/sessions.ts';
      export {
        enableOtp, issueStepUpToken, requireStepUp,
      } from './src/accounts/security.ts';
      export { generateTotpSecret, totpCode } from './src/accounts/totp.ts';
      export { decodeJwt, decodeProtectedHeader, SignJWT } from 'jose';`,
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
  worker, currentAccount, githubLogin, githubCallback, createCliToken,
  deriveEncryptionKeyId, deriveSigningKey, parseSessionSigningKeyEntries, resolveSessionSigningKeys,
  normalizeSessionSigningKeySecret, GITHUB_SESSION_COOKIE, SESSION_ABSOLUTE_SECONDS,
  SESSION_IDLE_TIMEOUT_DEFAULT_MINUTES, SESSION_REFRESH_THROTTLE_SECONDS, sessionIdleTimeoutSeconds,
  sessionRefreshIntervalSeconds, enableOtp, generateTotpSecret, issueStepUpToken, requireStepUp, totpCode,
  decodeJwt, decodeProtectedHeader, SignJWT,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const encryptionKey = Buffer.alloc(32, 31).toString('base64');
const migrations = [
  '0001_accounts.sql', '0002_workspace_state.sql', '0005_keychain.sql', '0006_security_audit.sql',
  '0007_access_admin.sql', '0009_cli_tokens.sql', '0010_host_metadata.sql', '0011_rate_limits.sql',
  '0012_audit_retention.sql', '0013_cli_token_last_used.sql', '0014_revoked_sessions.sql',
  '0015_audit_source.sql', '0016_metadata_index.sql', '0017_step_up_uses.sql',
  '0018c_webauthn_credentials.sql', '0019_recovery_codes.sql', '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql',
  '0033_workspace_state_oidc.sql',
];

function fixture(overrides: Record<string, unknown> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of migrations) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  sqlite.prepare(`UPDATE workspace_state SET account_id = 'owner', auth_provider = 'github',
    auth_revision = 1, access_not_before = 0, access_admin_email = 'admin@example.com', github_admin_id = '123'
    WHERE id = 1`).run();
  const prepare = (sql: string) => {
    let params: any[] = [];
    const query = sqlite.prepare(sql);
    const statement: any = {
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { success: true, meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-secret', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: { prepare },
    ...overrides,
  } as unknown as Env;
  return { sqlite, env };
}

const request = (path: string, cookie = '', headers: Record<string, string> = {}) =>
  new Request(`${origin}${path}`, { headers: { Cookie: cookie, ...headers } });

function jsonRequest(url: string, method = 'POST', headers: Record<string, string> = {}) {
  return new Request(url, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: method === 'GET' ? undefined : '{}',
  });
}

function exchange(): typeof fetch {
  return async (url) => {
    if (String(url).endsWith('/access_token')) return Response.json({ access_token: 'private-github-token' });
    assert.equal(String(url), 'https://api.github.com/user');
    return Response.json({ id: 123, login: 'administrator' });
  };
}

async function login(env: Env) {
  const started = await githubLogin(request('/auth/login'), env);
  const authorization = new URL(started.headers.get('Location')!);
  const flow = started.headers.getSetCookie()
    .find((value) => value.startsWith('__Host-edgessh-oauth='))!.split(';')[0];
  const callback = await githubCallback(
    request(`/auth/callback?code=valid&state=${authorization.searchParams.get('state')}`, flow),
    env, exchange(),
  );
  assert.equal(callback.status, 302);
  const setCookie = callback.headers.getSetCookie().find((value) => value.startsWith(`${GITHUB_SESSION_COOKIE}=`))!;
  return { response: callback, setCookie, cookie: setCookie.split(';')[0] };
}

function tokenPayload(cookie: string): { header: any; payload: any; token: string } {
  const token = cookie.slice(cookie.indexOf('=') + 1);
  return { header: decodeProtectedHeader(token), payload: decodeJwt(token), token };
}

test('会话签名密钥与资料加密密钥分离：新密钥签发带 kid 的 Cookie，更换 ENCRYPTION_KEY 不失效', async () => {
  const signingKey = Buffer.alloc(32, 41).toString('base64');
  const replacementDataKey = Buffer.alloc(32, 42).toString('base64');
  const f = fixture({ SESSION_SIGNING_KEYS: `s1:${signingKey}` });
  try {
    const { cookie } = await login(f.env);
    const { header, payload } = tokenPayload(cookie);
    assert.deepEqual(header, { alg: 'HS256', kid: 's1' });
    assert.equal(payload.exp - payload.iat, SESSION_ABSOLUTE_SECONDS);
    assert.match(String(payload.jti), /^[0-9a-f-]{36}$/);
    assert.equal((await currentAccount(request('/api/auth/me', cookie), f.env)).username, 'administrator');

    // 数据加密密钥轮换不再影响会话签名验签。
    const rotatedDataKey = { ...f.env, ENCRYPTION_KEY: replacementDataKey } as Env;
    assert.equal((await currentAccount(request('/api/auth/me', cookie), rotatedDataKey)).username, 'administrator');
  } finally {
    f.sqlite.close();
  }
});

test('单 SESSION_SIGNING_KEY 使用派生 kid；SESSION_SIGNING_KEYS 优先于单密钥', async () => {
  const keyA = Buffer.alloc(32, 43).toString('base64');
  const keyB = Buffer.alloc(32, 44).toString('base64');
  const f = fixture({ SESSION_SIGNING_KEY: keyA });
  try {
    const { cookie } = await login(f.env);
    const { header } = tokenPayload(cookie);
    assert.equal(header.kid, await deriveEncryptionKeyId(keyA));
    assert.equal((await currentAccount(request('/api/auth/me', cookie), f.env)).username, 'administrator');

    // 同时配置多密钥时由 SESSION_SIGNING_KEYS 决定签发密钥。
    const both = { ...f.env, SESSION_SIGNING_KEY: keyA, SESSION_SIGNING_KEYS: `k2:${keyB}` } as Env;
    const { cookie: other } = await login(both);
    assert.equal(tokenPayload(other).header.kid, 'k2');
  } finally {
    f.sqlite.close();
  }
});

test('签名密钥轮换：旧 kid 留在验签集合时可用，移除后立即拒绝且不回落旧密钥', async () => {
  const oldKey = Buffer.alloc(32, 45).toString('base64');
  const newKey = Buffer.alloc(32, 46).toString('base64');
  const f = fixture({ SESSION_SIGNING_KEYS: `k1:${oldKey}` });
  try {
    const { cookie: oldCookie } = await login(f.env);
    const rotating = { ...f.env, SESSION_SIGNING_KEYS: `k2:${newKey},k1:${oldKey}` } as Env;
    assert.equal((await currentAccount(request('/api/auth/me', oldCookie), rotating)).username, 'administrator');
    const { cookie: newCookie } = await login(rotating);
    assert.equal(tokenPayload(newCookie).header.kid, 'k2');

    const newOnly = { ...f.env, SESSION_SIGNING_KEYS: `k2:${newKey}` } as Env;
    await assert.rejects(currentAccount(request('/api/auth/me', oldCookie), newOnly), /过期/);
    assert.equal((await currentAccount(request('/api/auth/me', newCookie), newOnly)).username, 'administrator');

    // 单密钥自动派生 kid 过渡到显式多密钥列表（不同显式 kid、同一把旧密钥）仍可验证。
    const singleEnv = {
      ...f.env, SESSION_SIGNING_KEYS: undefined, SESSION_SIGNING_KEY: oldKey,
    } as unknown as Env;
    const { cookie: derivedCookie } = await login(singleEnv);
    const derivedKid = tokenPayload(derivedCookie).header.kid;
    assert.equal(derivedKid, await deriveEncryptionKeyId(oldKey));
    const listed = { ...f.env, SESSION_SIGNING_KEYS: `k2:${newKey},${oldKey}` } as Env;
    assert.equal((await currentAccount(request('/api/auth/me', derivedCookie), listed)).username, 'administrator');
  } finally {
    f.sqlite.close();
  }
});

test('旧无 kid 会话 Cookie 回退 ENCRYPTION_KEY 派生验签，未知 kid 不回落', async () => {
  const newKey = Buffer.alloc(32, 47).toString('base64');
  const f = fixture({ SESSION_SIGNING_KEYS: `k1:${newKey}` });
  try {
    const now = Math.floor(Date.now() / 1000);
    const legacyToken = await new SignJWT({ sub: '123', username: 'administrator', revision: 1 })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer(origin)
      .setAudience('edgessh:session:test-client:123')
      .setIssuedAt(now).setExpirationTime(now + 3600)
      .sign(await deriveSigningKey(encryptionKey, 'github-oauth-cookie'));
    assert.equal((await currentAccount(
      request('/api/auth/me', `${GITHUB_SESSION_COOKIE}=${legacyToken}`), f.env,
    )).username, 'administrator');

    // 旧派生 kid Window：新版本曾用 ENCRYPTION_KEY 的派生 kid 签发，仍兼容。
    const legacyKid = await deriveEncryptionKeyId(encryptionKey);
    const derivedKidToken = await new SignJWT({ sub: '123', username: 'administrator', revision: 1 })
      .setProtectedHeader({ alg: 'HS256', kid: legacyKid }).setIssuer(origin)
      .setAudience('edgessh:session:test-client:123')
      .setIssuedAt(now).setExpirationTime(now + 3600)
      .sign(await deriveSigningKey(encryptionKey, 'github-oauth-cookie'));
    assert.equal((await currentAccount(
      request('/api/auth/me', `${GITHUB_SESSION_COOKIE}=${derivedKidToken}`), f.env,
    )).username, 'administrator');

    // 明确携带未知 kid 的令牌即使签名密钥本身是旧 ENCRYPTION_KEY 也必须拒绝。
    const unknownKid = await new SignJWT({ sub: '123', username: 'administrator', revision: 1 })
      .setProtectedHeader({ alg: 'HS256', kid: 'removed' }).setIssuer(origin)
      .setAudience('edgessh:session:test-client:123')
      .setIssuedAt(now).setExpirationTime(now + 3600)
      .sign(await deriveSigningKey(encryptionKey, 'github-oauth-cookie'));
    await assert.rejects(currentAccount(
      request('/api/auth/me', `${GITHUB_SESSION_COOKIE}=${unknownKid}`), f.env,
    ), /过期/);
  } finally {
    f.sqlite.close();
  }
});

test('step-up 令牌使用独立签名密钥并带 kid；旧无 kid 令牌兼容；轮换移除旧密钥后拒绝', async () => {
  const oldKey = Buffer.alloc(32, 48).toString('base64');
  const newKey = Buffer.alloc(32, 49).toString('base64');
  const f = fixture({ SESSION_SIGNING_KEYS: `k1:${oldKey}` });
  try {
    const base = Date.now() - 180_000;
    const secret = generateTotpSecret();
    await enableOtp(f.env, 'owner', secret, await totpCode(secret, base), base, 'web');
    const issueStep = async (env: Env, step: number, sid: string | null = null) => {
      const at = base + step * 30_000;
      return (await issueStepUpToken(env, 'owner', await totpCode(secret, at), at, sid)).token as string;
    };

    const first = await issueStep(f.env, 1);
    assert.deepEqual(decodeProtectedHeader(first), { alg: 'HS256', kid: 'k1' });
    await requireStepUp(jsonRequest(`${origin}/api/hosts/x/credentials`, 'POST', {
      'X-Step-Up-Token': first,
    }), f.env, 'owner');

    // 旧版无 kid step-up 令牌回退 ENCRYPTION_KEY 派生验签。
    const current = await issueStep(f.env, 2);
    const claims = decodeJwt(current);
    const legacy = await new SignJWT({ purpose: claims.purpose, epoch: claims.epoch })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('edgessh')
      .setAudience('edgessh:step-up:owner').setSubject('owner')
      .setJti(crypto.randomUUID()).setIssuedAt(Number(claims.iat)).setExpirationTime(Number(claims.exp))
      .sign(await deriveSigningKey(encryptionKey, 'step-up-token'));
    await requireStepUp(jsonRequest(`${origin}/api/hosts/x/credentials`, 'POST', {
      'X-Step-Up-Token': legacy,
    }), f.env, 'owner');

    // 轮换过渡：旧 kid 留在集合内可验，移除后拒绝。
    const rotating = { ...f.env, SESSION_SIGNING_KEYS: `k2:${newKey},k1:${oldKey}` } as Env;
    const duringRotation = await issueStep(rotating, 3);
    assert.equal(decodeProtectedHeader(duringRotation).kid, 'k2');
    const oldTokenDuringRotation = await (async () => {
      // 用旧配置签发一个未消费的旧 kid 令牌，再在过渡配置上验证。
      const token = await issueStep(f.env, 4);
      return token;
    })();
    await requireStepUp(jsonRequest(`${origin}/api/hosts/x/credentials`, 'POST', {
      'X-Step-Up-Token': oldTokenDuringRotation,
    }), rotating, 'owner');
    const removed = { ...f.env, SESSION_SIGNING_KEYS: `k2:${newKey}` } as Env;
    const oldTokenAfterRemoval = await issueStep(f.env, 5);
    await assert.rejects(requireStepUp(jsonRequest(`${origin}/api/hosts/x/credentials`, 'POST', {
      'X-Step-Up-Token': oldTokenAfterRemoval,
    }), removed, 'owner'), (error: any) => error.status === 403 && error.code === 'step_up_required');
  } finally {
    f.sqlite.close();
  }
});

test('会话空闲超时默认 24h：活跃请求按阈值滑动刷新，刷新保持原绝对到期', async (context) => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  context.mock.timers.enable({ apis: ['Date'], now });
  const f = fixture();
  context.after(() => f.sqlite.close());
  const { cookie } = await login(f.env);
  const initial = tokenPayload(cookie).payload;

  // 未到 10 分钟节流阈值：不重签。
  context.mock.timers.setTime(now + (SESSION_REFRESH_THROTTLE_SECONDS - 60) * 1000);
  const throttled = await currentAccount(request('/api/auth/me', cookie), f.env);
  assert.equal(throttled.session?.expiresAt, initial.exp);
  assert.equal(throttled.sessionCookie, undefined);

  // 到达阈值：重签并返回同源安全属性 Cookie，iat 更新、exp 不变。
  context.mock.timers.setTime(now + SESSION_REFRESH_THROTTLE_SECONDS * 1000);
  const refreshed = await currentAccount(request('/api/auth/me', cookie), f.env);
  assert.ok(refreshed.sessionCookie);
  assert.match(
    refreshed.sessionCookie,
    new RegExp(`^${GITHUB_SESSION_COOKIE}=[^;]+; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SESSION_ABSOLUTE_SECONDS - SESSION_REFRESH_THROTTLE_SECONDS}$`),
  );
  const refreshedCookie = refreshed.sessionCookie.split(';')[0];
  const refreshedClaims = tokenPayload(refreshedCookie);
  assert.equal(refreshedClaims.header.kid, tokenPayload(cookie).header.kid);
  assert.equal(refreshedClaims.payload.exp, initial.exp);
  assert.equal(refreshedClaims.payload.iat, Math.floor(now / 1000) + SESSION_REFRESH_THROTTLE_SECONDS);
  assert.equal(refreshedClaims.payload.jti, initial.jti);

  // 空闲窗口从刷新后的 iat 重新计算：接近 24h 仍有效，超过即拒绝。
  const idleSeconds = SESSION_IDLE_TIMEOUT_DEFAULT_MINUTES * 60;
  context.mock.timers.setTime(now + (SESSION_REFRESH_THROTTLE_SECONDS + idleSeconds - 1) * 1000);
  assert.equal((await currentAccount(request('/api/auth/me', refreshedCookie), f.env)).username, 'administrator');
  context.mock.timers.setTime(now + (SESSION_REFRESH_THROTTLE_SECONDS + idleSeconds + 1) * 1000);
  await assert.rejects(currentAccount(request('/api/auth/me', refreshedCookie), f.env), /过期/);
});

test('空闲超时可配置且非法值回退默认；短空闲窗口自动收紧刷新间隔', async (context) => {
  assert.equal(sessionIdleTimeoutSeconds({} as any), SESSION_IDLE_TIMEOUT_DEFAULT_MINUTES * 60);
  assert.equal(sessionIdleTimeoutSeconds({ SESSION_IDLE_TIMEOUT_MINUTES: '60' } as any), 3600);
  assert.equal(sessionIdleTimeoutSeconds({ SESSION_IDLE_TIMEOUT_MINUTES: '43200' } as any), SESSION_ABSOLUTE_SECONDS);
  for (const invalid of ['', '0', '4', '43201', 'abc', '5.5']) {
    assert.equal(sessionIdleTimeoutSeconds({ SESSION_IDLE_TIMEOUT_MINUTES: invalid } as any), SESSION_IDLE_TIMEOUT_DEFAULT_MINUTES * 60, invalid);
  }
  assert.equal(sessionRefreshIntervalSeconds(SESSION_ABSOLUTE_SECONDS), SESSION_REFRESH_THROTTLE_SECONDS);
  assert.equal(sessionRefreshIntervalSeconds(300), 150);
  assert.equal(sessionRefreshIntervalSeconds(1), 1);

  const now = Math.floor(Date.now() / 1000) * 1000;
  context.mock.timers.enable({ apis: ['Date'], now });
  const f = fixture({ SESSION_IDLE_TIMEOUT_MINUTES: '5' });
  context.after(() => f.sqlite.close());
  const { cookie } = await login(f.env);
  // 5 分钟空闲窗口下，刷新间隔收紧为 150 秒，3 分钟的活跃请求即可续期。
  context.mock.timers.setTime(now + 180_000);
  const refreshed = await currentAccount(request('/api/auth/me', cookie), f.env);
  assert.ok(refreshed.sessionCookie);
  const nextCookie = refreshed.sessionCookie.split(';')[0];
  context.mock.timers.setTime(now + 180_000 + 4 * 60_000);
  assert.equal((await currentAccount(request('/api/auth/me', nextCookie), f.env)).username, 'administrator');
});

test('worker 中间件把滑动刷新 Cookie 附加到响应且保留缓存头与 Server-Timing', async (context) => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  context.mock.timers.enable({ apis: ['Date'], now });
  const f = fixture();
  context.after(() => f.sqlite.close());
  const { cookie } = await login(f.env);

  const early = await worker.fetch(request('/api/auth/me', cookie), f.env);
  assert.equal(early.status, 200);
  assert.equal(early.headers.getSetCookie().some((value) => value.startsWith(`${GITHUB_SESSION_COOKIE}=`)), false);
  assert.equal(early.headers.get('Cache-Control'), 'no-store');
  assert.ok(early.headers.get('Server-Timing')?.includes('total;dur='));

  context.mock.timers.setTime(now + SESSION_REFRESH_THROTTLE_SECONDS * 1000);
  const response = await worker.fetch(request('/api/auth/me', cookie), f.env);
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.provider, 'github');
  assert.equal(body.account.id, 'owner');
  assert.equal(body.account.username, 'administrator');
  assert.equal('sessionCookie' in body.account, false);
  const refreshed = response.headers.getSetCookie().find((value) => value.startsWith(`${GITHUB_SESSION_COOKIE}=`));
  assert.ok(refreshed);
  assert.match(refreshed, /Secure; HttpOnly; SameSite=Lax/);
  assert.match(refreshed, /Max-Age=\d+(?:;|$)/);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.ok(response.headers.get('Server-Timing')?.includes('total;dur='));
});

test('CLI Bearer 令牌不受会话空闲超时影响且不会触发会话 Cookie 刷新', async (context) => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  context.mock.timers.enable({ apis: ['Date'], now });
  const f = fixture();
  context.after(() => f.sqlite.close());
  const issued = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1,
    name: 'long-lived', actions: ['read'], hostIds: null, expiresInDays: 30,
  });
  context.mock.timers.setTime(now + 25 * 60 * 60 * 1000);
  const account = await currentAccount(request('/api/auth/me', '', { Authorization: `Bearer ${issued.token}` }), f.env);
  assert.equal(account.username, 'administrator');
  assert.equal(account.sessionCookie, undefined);
  assert.equal(account.cliToken?.id, issued.id);
});

test('签名密钥解析与配置校验：派生 kid、显式 kid、冲突与非法格式拒绝', async () => {
  const keyA = Buffer.alloc(32, 50).toString('base64');
  const keyB = Buffer.alloc(32, 51).toString('base64');
  const ring = await resolveSessionSigningKeys({ ENCRYPTION_KEY: encryptionKey, SESSION_SIGNING_KEYS: `n:${keyA},o:${keyB}` });
  assert.equal(ring.activeKid, 'n');
  assert.equal(ring.activeSecret, keyA);
  assert.equal(ring.keys.get('n'), keyA);
  assert.equal(ring.keys.get('o'), keyB);
  assert.equal(ring.keys.get(await deriveEncryptionKeyId(keyA)), keyA);
  assert.equal(ring.legacySecret, encryptionKey);

  const legacyOnly = await resolveSessionSigningKeys({ ENCRYPTION_KEY: encryptionKey });
  assert.equal(legacyOnly.activeSecret, encryptionKey);
  assert.equal(legacyOnly.activeKid, await deriveEncryptionKeyId(encryptionKey));

  assert.equal(normalizeSessionSigningKeySecret(keyA), keyA);
  assert.throws(() => normalizeSessionSigningKeySecret('short'), /32 bytes/);
  assert.throws(() => parseSessionSigningKeyEntries(`bad kid:${keyA}`), /invalid key id/);
  assert.throws(() => parseSessionSigningKeyEntries(`k1:${keyA},k1:${keyB}`), /duplicate key id/);
  assert.throws(() => parseSessionSigningKeyEntries(`k1:${keyA},k2:${keyA}`), /duplicate signing key/);
  assert.throws(() => parseSessionSigningKeyEntries('[not-json'), /invalid JSON/);
  assert.throws(() => parseSessionSigningKeyEntries('[]'), /at least one key/);
  assert.throws(() => parseSessionSigningKeyEntries(
    Array.from({ length: 9 }, (_, index) => `k${index}:${Buffer.alloc(32, index + 60).toString('base64')}`).join(','),
  ), /at most 8 keys/);

  // 显式 kid 与旧 ENCRYPTION_KEY 派生 kid 冲突（不同密钥）时拒绝。
  const legacyKid = await deriveEncryptionKeyId(encryptionKey);
  await assert.rejects(
    resolveSessionSigningKeys({ ENCRYPTION_KEY: encryptionKey, SESSION_SIGNING_KEYS: `${legacyKid}:${keyA}` }),
    /Session signing key id/,
  );
});
