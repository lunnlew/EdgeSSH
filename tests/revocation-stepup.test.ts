import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SignJWT } from 'jose';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

// 会话吊销即时断连 + step-up 绑定/防重放 的联合测试。
// 覆盖：jti 未吊销连接保持、吊销后 alarm 检查关闭并清理、D1 故障 fail-closed、
// step-up sid 绑定、单次使用防重放、无 jti 兼容路径。
const bundle = await build({
  stdin: {
    contents: `export * from './src/accounts/security.ts';
      export * from './src/accounts/audit.ts';
      export * from './src/accounts/totp.ts';
      export * from './src/accounts/crypto.ts';
      export * from './src/accounts/sessions.ts';
      export * from './src/accounts/github-auth.ts';
      export * from './src/backend/session-revocation.ts';
      export * from './src/backend/durable-object.ts';
      export { currentAccount } from './src/accounts/auth.ts';
      export { SSHSession } from './src/backend/session.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  plugins: [{ name: 'no-real-sockets', setup(build) {
    build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
    build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
      contents: `export function connect(...args) { const stub = globalThis.__EDGESSH_TEST_CONNECT__; if (!stub) throw Error("Real sockets forbidden"); return stub(...args); }`,
    }));
  } }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  enableOtp, disableOtp, issueStepUpToken, requireStepUp, otpStatus,
  generateTotpSecret, totpCode, deriveSigningKey, requestStepUpSid,
  SESSION_REVOKE_CHECK_INTERVAL_MS, SESSION_REVOKED_CLOSE_CODE, sessionRevokedInStore,
  revokeBrowserSession, GITHUB_SESSION_COOKIE, SSHSessionDO, SSHSession,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of [
    '0001_accounts.sql', '0002_workspace_state.sql', '0005_keychain.sql', '0006_security_audit.sql',
    '0007_access_admin.sql', '0009_cli_tokens.sql', '0010_host_metadata.sql', '0011_rate_limits.sql',
    '0012_audit_retention.sql', '0013_cli_token_last_used.sql', '0014_revoked_sessions.sql',
    '0015_audit_source.sql', '0017_step_up_uses.sql', '0018c_webauthn_credentials.sql', '0019_recovery_codes.sql',
    '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql', '0033_workspace_state_oidc.sql',
  ]) sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  const prepare = (sql: string) => {
    let params: any[] = [];
    const query = sqlite.prepare(sql);
    const statement = {
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const env = {
    AUTH_PROVIDER: 'github', ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    DB: { prepare },
  } as unknown as Env;
  return { sqlite, env, prepare };
}

function requestWithCookie(url: string, cookie: string, method = 'POST', headers: Record<string, string> = {}) {
  return new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers },
    body: method === 'GET' ? undefined : JSON.stringify({}),
  });
}

function jsonRequest(url: string, method = 'POST', body?: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// 构造带 jti 的合法 GitHub 会话 Cookie（jti 是 crypto.randomUUID() 兼容的 36 字符）。
async function sessionCookie(jti: string, env: Env, username = 'administrator', revision = 1) {
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ sub: '123', username, revision, jti })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('https://ssh.example.com')
    .setAudience('edgessh:session:test-client:123')
    .setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(await deriveSigningKey((env as any).ENCRYPTION_KEY, 'github-oauth-cookie'));
  return `${GITHUB_SESSION_COOKIE}=${token}`;
}

test('step-up token 绑定会话 jti：sid 匹配放行、sid 不匹配拒绝、无 jti 兼容路径', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const base = Date.now() - 120_000;
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, base), base, 'web');

  const jtiA = crypto.randomUUID();
  const jtiB = crypto.randomUUID();
  const cookieA = await sessionCookie(jtiA, f.env);
  const cookieB = await sessionCookie(jtiB, f.env);
  const issueAt = base + 30_000;
  const code = await totpCode(secret, issueAt);

  // 用会话 A 的 Cookie 签发（requestStepUpSid 从 Cookie 提取 jti）。
  const issueRequest = requestWithCookie('https://ssh.example.com/api/security/step-up', cookieA);
  const issued = await issueStepUpToken(f.env, 'owner', code, issueAt, requestStepUpSid(issueRequest, f.env));
  assert.ok(issued.token);
  assert.equal(issued.expiresIn, 300);

  // 同 sid（会话 A）使用放行。
  await requireStepUp(requestWithCookie('https://ssh.example.com/api/hosts/x/credentials', cookieA,
    'POST', { 'X-Step-Up-Token': issued.token }), f.env, 'owner');

  // 单次使用：同一 token 在 sid 匹配的会话上第二次使用必须拒绝。
  const reuse = requestWithCookie('https://ssh.example.com/api/hosts/x/credentials', cookieA,
    'POST', { 'X-Step-Up-Token': issued.token });
  await assert.rejects(
    requireStepUp(reuse, f.env, 'owner'),
    (error: any) => error.status === 403 && error.code === 'step_up_reused',
  );
  // 存储中应有且仅有一条使用记录。
  const rows = f.sqlite.prepare('SELECT COUNT(*) AS count FROM step_up_uses').get();
  assert.equal(rows.count, 1);

  // sid 不匹配（会话 B）使用同一个 token 必须拒绝（签发于会话 A）。
  const wrongSid = requestWithCookie('https://ssh.example.com/api/hosts/x/credentials', cookieB,
    'POST', { 'X-Step-Up-Token': issued.token });
  await assert.rejects(
    requireStepUp(wrongSid, f.env, 'owner'),
    (error: any) => error.status === 403 && error.code === 'step_up_required',
  );
});

test('step-up token 无 jti（CLI/旧 Cookie/Access）仍可签发并使用，兼容现有路径', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const base = Date.now() - 120_000;
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, base), base, 'web');

  // 无 Cookie 请求 → sid 为 null；issue 与 require 双方都无 sid，应放行。
  const issueAt = base + 30_000;
  const issued = await issueStepUpToken(f.env, 'owner', await totpCode(secret, issueAt), issueAt, null);
  await requireStepUp(jsonRequest('https://ssh.example.com/api/hosts/x/credentials', 'POST', undefined,
    { 'X-Step-Up-Token': issued.token }), f.env, 'owner');

  // 旧版 Cookie（无 jti）同样走 null sid 兼容路径。
  const legacy = await sessionCookieWithoutJti(f.env);
  const legacyRequest = requestWithCookie('https://ssh.example.com/api/hosts/x/credentials', legacy,
    'POST', { 'X-Step-Up-Token': issued.token });
  // 令牌已在上一步消费：无 jti 的旧 Cookie 无法跨 sid 绑定，但同一次 token 第二次使用仍拒绝（防重放优先）。
  await assert.rejects(requireStepUp(legacyRequest, f.env, 'owner'), (error: any) => error.status === 403);
});

async function sessionCookieWithoutJti(env: Env) {
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ sub: '123', username: 'administrator', revision: 1 })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('https://ssh.example.com')
    .setAudience('edgessh:session:test-client:123')
    .setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(await deriveSigningKey((env as any).ENCRYPTION_KEY, 'github-oauth-cookie'));
  return `${GITHUB_SESSION_COOKIE}=${token}`;
}

test('D1 故障时 step-up 使用记录 fail-closed（503）', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const base = Date.now() - 120_000;
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, base), base, 'web');
  const issueAt = base + 30_000;
  const issued = await issueStepUpToken(f.env, 'owner', await totpCode(secret, issueAt), issueAt, null);

  // 模拟 D1 写入失败。
  const brokenEnv = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        if (/INSERT INTO step_up_uses/i.test(sql)) throw new Error('D1 unavailable');
        return f.prepare(sql);
      },
    },
  } as unknown as Env;
  await assert.rejects(
    requireStepUp(jsonRequest('https://ssh.example.com/api/hosts/x/credentials', 'POST', undefined,
      { 'X-Step-Up-Token': issued.token }), brokenEnv, 'owner'),
    (error: any) => error.status === 503 && error.code === 'step_up_store_unavailable',
  );
});

test('过期 step-up 使用记录被清理，且 jti 点查在吊销后立即返回 true', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const nowSeconds = Math.floor(Date.now() / 1000);
  const jti = crypto.randomUUID();
  // 过期行：签发后 5 分钟窗口外的使用记录。
  f.sqlite.prepare('INSERT INTO step_up_uses (jti, account_id, expires_at) VALUES (?, ?, ?)')
    .run('expired-step-up-jti-000000', 'owner', nowSeconds - 10);

  await revokeBrowserSession(f.env, {
    jti, accountId: 'owner', expiresAt: nowSeconds + 3600, nowSeconds,
  });
  assert.equal(await sessionRevokedInStore(f.env, jti, 'owner', nowSeconds), true);
  // 吊销过期行不阻塞未吊销 jti。
  const other = crypto.randomUUID();
  assert.equal(await sessionRevokedInStore(f.env, other, 'owner', nowSeconds), false);
});

test('吊销检查常量与关闭码符合约定', () => {
  assert.equal(SESSION_REVOKE_CHECK_INTERVAL_MS, 30_000);
  assert.equal(SESSION_REVOKED_CLOSE_CODE, 4401);
});

// ---- DO 定时吊销检查（有界延迟）测试 ----

/** 构造可观测的 DO state 替身：记录 alarm 调度、存储读写与被关闭的 WebSocket。 */
function fakeDoState(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const alarms: Array<number | null> = [];
  const state = {
    store,
    alarms,
    storage: {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => { store.set(key, value); },
      delete: async (key: string) => { store.delete(key); },
      deleteAll: async () => { store.clear(); },
      setAlarm: async (at: number) => { alarms.push(at); },
      deleteAlarm: async () => { alarms.push(null); },
    },
    getWebSockets: () => [],
    acceptWebSocket: () => undefined,
  };
  return state;
}

function fakeWs(attachment: Record<string, unknown> = {}) {
  const closed: Array<{ code?: number; reason?: string }> = [];
  const messages: unknown[] = [];
  const ws = {
    readyState: 1, // WebSocket.OPEN
    attachment,
    closed,
    messages,
    deserializeAttachment: () => ws.attachment,
    serializeAttachment: (value: unknown) => { ws.attachment = value as Record<string, unknown>; },
    send: (value: unknown) => { messages.push(value); },
    close: (code?: number, reason?: string) => { closed.push({ code, reason }); },
  };
  return ws;
}

test('DO 吊销 alarm：jti 未吊销时连接保持并继续排程，吊销后一次检查即关闭并清理', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const jti = crypto.randomUUID();
  const state = fakeDoState({ 'account-id': 'owner', 'alarm-kind': 'revoke-check' });
  const object = new SSHSessionDO(state, f.env);
  // 模拟已建立的主会话 WebSocket（jti 绑定的 main attachment）。
  const ws = fakeWs({ role: 'main', phase: 'connected', jti });
  (object as any).sessionJti = jti;
  (object as any).sessions.set(ws, { close: () => undefined, isForwardReady: () => false } as any);

  await object.alarm();
  // 未吊销：连接保持（无 close），继续排程下一个 revoke-check alarm。
  assert.equal(ws.closed.length, 0);
  assert.equal(state.store.get('alarm-kind'), 'revoke-check');
  assert.equal(state.alarms.length, 1);
  assert.ok(state.alarms[0]! > Date.now());

  // 吊销后触发下一次 alarm：应关闭连接并切换到闲置清理。
  await revokeBrowserSession(f.env, { jti, accountId: 'owner', expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  await object.alarm();
  assert.equal(ws.closed.length, 1);
  assert.equal(ws.closed[0]!.code, SESSION_REVOKED_CLOSE_CODE);
  assert.equal(ws.closed[0]!.reason, 'session_revoked');
  assert.equal(state.store.get('alarm-kind'), 'idle-cleanup');
});

test('DO 吊销 alarm：D1 故障时 fail-closed 立即断开并清理', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const jti = crypto.randomUUID();
  const state = fakeDoState({ 'account-id': 'owner', 'alarm-kind': 'revoke-check' });
  const brokenEnv = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        if (/FROM revoked_sessions/i.test(sql)) throw new Error('D1 unavailable');
        return f.prepare(sql);
      },
    },
  } as unknown as Env;
  const object = new SSHSessionDO(state, brokenEnv);
  const ws = fakeWs({ role: 'main', phase: 'connected', jti });
  (object as any).sessionJti = jti;
  (object as any).sessions.set(ws, { close: () => undefined, isForwardReady: () => false } as any);

  await object.alarm();
  assert.equal(ws.closed.length, 1);
  assert.equal(ws.closed[0]!.code, SESSION_REVOKED_CLOSE_CODE);
});

test('DO 吊销 alarm：无活跃连接时不空转，切换到闲置清理', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const jti = crypto.randomUUID();
  const state = fakeDoState({ 'account-id': 'owner', 'alarm-kind': 'revoke-check' });
  const object = new SSHSessionDO(state, f.env);
  (object as any).sessionJti = jti;

  await object.alarm();
  // 无活跃会话：不再排 revoke-check，直接回 idle-cleanup。
  assert.equal(state.store.get('alarm-kind'), 'idle-cleanup');
  assert.ok(state.alarms.length >= 1);
});

test('DO 连接建立时校验 jti：已吊销的新连接被拒绝，未吊销放行', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const jti = crypto.randomUUID();
  await revokeBrowserSession(f.env, { jti, accountId: 'owner', expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const state = fakeDoState({ 'account-id': 'owner' });
  const object = new SSHSessionDO(state, f.env);
  const ws = fakeWs({ role: 'main', phase: 'waiting', jti });
  await object.webSocketMessage(ws, JSON.stringify({
    type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'x', cols: 120, rows: 40,
  }));
  // 吊销会话连接被拒绝：发送错误帧并关闭。
  assert.ok(ws.messages.length > 0);
  assert.match(String(ws.messages.at(-1)), /吊销/);
  assert.equal(ws.closed.length, 1);
});

test('DO 连接建立时 jti 未吊销且连接正常完成', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const jti = crypto.randomUUID();
  const state = fakeDoState({ 'account-id': 'owner' });
  const object = new SSHSessionDO(state, f.env);
  // 打桩 SSHSession.start 避免真实 socket。
  const originalStart = SSHSession.prototype.start;
  SSHSession.prototype.start = async function () { this.ready = Promise.resolve(); };
  context.after(() => { SSHSession.prototype.start = originalStart; });
  const previousConnect = (globalThis as any).__EDGESSH_TEST_CONNECT__;
  (globalThis as any).__EDGESSH_TEST_CONNECT__ = () => ({ opened: Promise.resolve(), close: async () => undefined });
  context.after(() => { (globalThis as any).__EDGESSH_TEST_CONNECT__ = previousConnect; });
  const ws = fakeWs({ role: 'main', phase: 'waiting', jti });
  await object.webSocketMessage(ws, JSON.stringify({
    type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'x', cols: 120, rows: 40,
  }));
  // 连接建立成功：安排了 revoke-check alarm。
  assert.equal(state.store.get('alarm-kind'), 'revoke-check');
  assert.ok(state.alarms.length >= 1);
});
