import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

// CLI 令牌建立的 SSH/SFTP/转发/exec 会话在令牌撤销、过期或 authRevision 变更后终止。
// 覆盖：令牌 id 经内部头写入票据元数据、连接建立校验、alarm 周期检查（有界延迟）、
// D1 故障 fail-closed、无令牌 id 的旧凭证/浏览器路径兼容。
const bundle = await build({
  stdin: {
    contents: `export * from './src/backend/session-revocation.ts';
      export * from './src/backend/durable-object.ts';
      export * from './src/accounts/cli-tokens.ts';
      export { signSessionTicket } from './src/backend/session-ticket-signing.ts';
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
  SESSION_REVOKE_CHECK_INTERVAL_MS, SESSION_REVOKED_CLOSE_CODE,
  cliTokenRevokedInStore, createCliToken, revokeCliToken, signSessionTicket, SSHSessionDO, SSHSession,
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
  sqlite.prepare(`UPDATE workspace_state SET account_id = 'owner', auth_provider = 'github',
    auth_revision = 1, access_not_before = 0, access_admin_email = 'admin@example.com', github_admin_id = '123'
    WHERE id = 1`).run();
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

async function createToken(f: ReturnType<typeof fixture>, expiresInDays = 7) {
  return await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Agent CLI',
    actions: ['read', 'connect', 'exec', 'sftp'], hostIds: null, expiresInDays,
  });
}

/** 可观测的 DO state 替身：记录 alarm 调度、存储读写与被关闭的 WebSocket。 */
function fakeDoState(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const alarms: Array<number | null> = [];
  const storage: any = {
    get: async (key: string) => store.get(key),
    put: async (key: string, value: unknown) => { store.set(key, value); },
    delete: async (key: string) => { store.delete(key); },
    deleteAll: async () => { store.clear(); },
    setAlarm: async (at: number) => { alarms.push(at); },
    deleteAlarm: async () => { alarms.push(null); },
    transaction: async (fn: (tx: any) => Promise<any>) => fn(storage),
  };
  const state = {
    id: { toString: () => '00000000-0000-4000-8000-000000000001' },
    store,
    alarms,
    storage,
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

async function connectDo(f: ReturnType<typeof fixture>, tokenId: string | undefined, attachmentPhase = 'waiting') {
  const state = fakeDoState({ 'account-id': 'owner' });
  const object = new SSHSessionDO(state, f.env);
  const attachment: Record<string, unknown> = { role: 'main', phase: attachmentPhase };
  if (tokenId !== undefined) attachment.cliTokenId = tokenId;
  const ws = fakeWs(attachment);
  await object.webSocketMessage(ws, JSON.stringify({
    type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'x', cols: 120, rows: 40,
  }));
  return { state, object, ws };
}

function stubSessionStart(context: any) {
  const originalStart = SSHSession.prototype.start;
  SSHSession.prototype.start = async function () { this.ready = Promise.resolve(); };
  context.after(() => { SSHSession.prototype.start = originalStart; });
  const previousConnect = (globalThis as any).__EDGESSH_TEST_CONNECT__;
  (globalThis as any).__EDGESSH_TEST_CONNECT__ = () => ({ opened: Promise.resolve(), close: async () => undefined });
  context.after(() => { (globalThis as any).__EDGESSH_TEST_CONNECT__ = previousConnect; });
}

test('cliTokenRevokedInStore：有效令牌不命中，撤销/过期/authRevision 变更/账号不匹配均命中', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const nowMs = Date.now();
  const token = await createToken(f);
  assert.equal(await cliTokenRevokedInStore(f.env, token.id, 'owner', nowMs), false);
  assert.equal(await cliTokenRevokedInStore(f.env, token.id, 'other', nowMs), true);
  assert.equal(await cliTokenRevokedInStore(f.env, 'not-a-token-id', 'owner', nowMs), true);

  // 过期：毫秒时间戳到点后立即命中。
  f.sqlite.prepare('UPDATE cli_tokens SET expires_at = ? WHERE id = ?').run(nowMs - 1, token.id);
  assert.equal(await cliTokenRevokedInStore(f.env, token.id, 'owner', nowMs), true);
  f.sqlite.prepare('UPDATE cli_tokens SET expires_at = ? WHERE id = ?').run(nowMs + 60_000, token.id);
  assert.equal(await cliTokenRevokedInStore(f.env, token.id, 'owner', nowMs), false);

  // authRevision 提升（退出登录/全量吊销）令旧令牌失效，即使行尚未被清理。
  f.sqlite.prepare('UPDATE workspace_state SET auth_revision = auth_revision + 1 WHERE id = 1').run();
  assert.equal(await cliTokenRevokedInStore(f.env, token.id, 'owner', nowMs), true);
  f.sqlite.prepare('UPDATE workspace_state SET auth_revision = 1 WHERE id = 1').run();
  assert.equal(await cliTokenRevokedInStore(f.env, token.id, 'owner', nowMs), false);

  // 撤销：删除令牌行后立即失效。
  assert.equal(await revokeCliToken(f.env, 'owner', token.id), true);
  assert.equal(await cliTokenRevokedInStore(f.env, token.id, 'owner', nowMs), true);
});

test('cliTokenRevokedInStore：D1 故障时抛错，由调用方按 fail-closed 处理', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await createToken(f);
  const brokenEnv = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        if (/FROM cli_tokens/i.test(sql)) throw new Error('D1 unavailable');
        return f.prepare(sql);
      },
    },
  } as unknown as Env;
  await assert.rejects(cliTokenRevokedInStore(brokenEnv, token.id, 'owner', Date.now()), /D1 unavailable/);
});

test('无状态签名票据在 DO 本地验签并传递 CLI 令牌 id（不含明文或摘要），旧 /ticket 内部路径已移除', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await createToken(f);
  const state = fakeDoState();
  const object = new SSHSessionDO(state, f.env);
  const sessionId = '00000000-0000-4000-8000-000000000001';
  const binding = { host: '10.0.0.5', port: 2200, username: 'ops', jump: [] };
  const signed = await signSessionTicket(f.env, {
    sessionId, accountId: 'owner', clientIp: '203.0.113.7',
    cliTokenId: token.id.toUpperCase(), mode: 'exec', binding, authRevision: 1,
  });
  const authorization = await (object as any).consumeTicket(signed.ticket, '203.0.113.7', 'owner');
  assert.equal(authorization.cliTokenId, token.id.toLowerCase());
  assert.equal(authorization.allowedMode, 'exec');
  assert.deepEqual(authorization.binding, binding);
  assert.equal(authorization.authRevision, 1);
  assert.equal(JSON.stringify(state.store).includes(token.token), false);
  assert.equal(JSON.stringify(state.store).includes('token_hash'), false);
  assert.equal(Object.keys((state.store.get('session-ticket-used') as Record<string, number>)).length, 1);
  // 同一票据第二次消费一律拒绝。
  assert.equal(await (object as any).consumeTicket(signed.ticket, '203.0.113.7', 'owner'), null);

  // 非法 CLI 令牌 id（例如误传明文令牌）在签票阶段直接拒绝。
  await assert.rejects(() => signSessionTicket(f.env, {
    sessionId, accountId: 'owner', clientIp: '203.0.113.7', cliTokenId: token.token,
    mode: 'exec', binding,
  }), /CLI token identifier/);

  // 浏览器会话票据（无令牌 id）保持不绑定令牌。
  const browserState = fakeDoState();
  const browserObject = new SSHSessionDO(browserState, f.env);
  const browserSigned = await signSessionTicket(f.env, {
    sessionId, accountId: 'owner', clientIp: '203.0.113.7',
  });
  const browserAuthorization = await (browserObject as any).consumeTicket(browserSigned.ticket, '203.0.113.7', 'owner');
  assert.equal(browserAuthorization.cliTokenId, undefined);
  assert.equal(browserAuthorization.jti, undefined);

  // 旧 DO `/ticket` 内部路径已移除（无调用方），不再保存 `session-ticket` 密文。
  const legacyState = fakeDoState({ 'account-id': 'owner' });
  const legacyObject = new SSHSessionDO(legacyState, f.env);
  const legacyResponse = await legacyObject.fetch(new Request('https://session.internal/ticket', {
    method: 'POST', headers: { 'x-account-id': 'owner', 'x-client-ip': '203.0.113.7' },
  }));
  assert.equal(legacyResponse.status, 404);
  assert.equal(legacyState.store.has('session-ticket'), false);
});

test('DO 令牌会话 alarm：有效时不关闭并继续排程，撤销后下一次检查即关闭（4401）并清理', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await createToken(f);
  const state = fakeDoState({ 'account-id': 'owner', 'alarm-kind': 'revoke-check' });
  const object = new SSHSessionDO(state, f.env);
  const ws = fakeWs({ role: 'main', phase: 'connected', cliTokenId: token.id });
  (object as any).sessionCliTokenId = token.id;
  (object as any).sessions.set(ws, { close: () => undefined, isForwardReady: () => false } as any);

  await object.alarm();
  assert.equal(ws.closed.length, 0);
  assert.equal(state.store.get('alarm-kind'), 'revoke-check');
  assert.equal(state.alarms.length, 1);
  assert.ok(state.alarms[0]! > Date.now());

  await revokeCliToken(f.env, 'owner', token.id);
  await object.alarm();
  assert.equal(ws.closed.length, 1);
  assert.equal(ws.closed[0]!.code, SESSION_REVOKED_CLOSE_CODE);
  assert.equal(ws.closed[0]!.reason, 'session_revoked');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(state.store.get('alarm-kind'), 'idle-cleanup');
  assert.equal((object as any).sessionCliTokenId, null);
});

test('DO 令牌会话 alarm：令牌过期或 authRevision 变更同样在下一次检查关闭连接', async (context) => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>, id: string) =>
      f.sqlite.prepare('UPDATE cli_tokens SET expires_at = ? WHERE id = ?').run(Date.now() - 1, id),
    (f: ReturnType<typeof fixture>) =>
      f.sqlite.prepare('UPDATE workspace_state SET auth_revision = auth_revision + 1 WHERE id = 1').run(),
  ]) {
    const f = fixture(); context.after(() => f.sqlite.close());
    const token = await createToken(f);
    const state = fakeDoState({ 'account-id': 'owner', 'alarm-kind': 'revoke-check' });
    const object = new SSHSessionDO(state, f.env);
    const ws = fakeWs({ role: 'main', phase: 'connected', cliTokenId: token.id });
    (object as any).sessionCliTokenId = token.id;
    (object as any).sessions.set(ws, { close: () => undefined, isForwardReady: () => false } as any);

    await object.alarm();
    assert.equal(ws.closed.length, 0);
    mutate(f, token.id);
    await object.alarm();
    assert.equal(ws.closed.length, 1);
    assert.equal(ws.closed[0]!.code, SESSION_REVOKED_CLOSE_CODE);
  }
});

test('DO 令牌会话 alarm：D1 故障时 fail-closed 立即断开并清理', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await createToken(f);
  const state = fakeDoState({ 'account-id': 'owner', 'alarm-kind': 'revoke-check' });
  const brokenEnv = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        if (/FROM cli_tokens/i.test(sql)) throw new Error('D1 unavailable');
        return f.prepare(sql);
      },
    },
  } as unknown as Env;
  const object = new SSHSessionDO(state, brokenEnv);
  const ws = fakeWs({ role: 'main', phase: 'connected', cliTokenId: token.id });
  (object as any).sessionCliTokenId = token.id;
  (object as any).sessions.set(ws, { close: () => undefined, isForwardReady: () => false } as any);

  await object.alarm();
  assert.equal(ws.closed.length, 1);
  assert.equal(ws.closed[0]!.code, SESSION_REVOKED_CLOSE_CODE);
});

test('DO 令牌会话 alarm：无活跃连接时不空转，切换到闲置清理', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await createToken(f);
  const state = fakeDoState({ 'account-id': 'owner', 'alarm-kind': 'revoke-check' });
  const object = new SSHSessionDO(state, f.env);
  (object as any).sessionCliTokenId = token.id;

  await object.alarm();
  assert.equal(state.store.get('alarm-kind'), 'idle-cleanup');
  assert.ok(state.alarms.length >= 1);
});

test('DO 连接建立：已撤销或过期的令牌被拒绝（不可重试），有效令牌完成连接并安排检查', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  stubSessionStart(context);

  const revokedToken = await createToken(f);
  await revokeCliToken(f.env, 'owner', revokedToken.id);
  const rejected = await connectDo(f, revokedToken.id);
  assert.equal(rejected.ws.closed.length, 1);
  assert.ok(rejected.ws.messages.length > 0);
  assert.match(String(rejected.ws.messages.at(-1)), /CLI 令牌/);
  assert.match(String(rejected.ws.messages.at(-1)), /"retryable":false/);
  assert.equal(rejected.state.store.get('alarm-kind'), undefined);

  const expiredToken = await createToken(f);
  f.sqlite.prepare('UPDATE cli_tokens SET expires_at = ? WHERE id = ?').run(Date.now() - 1, expiredToken.id);
  const expired = await connectDo(f, expiredToken.id);
  assert.equal(expired.ws.closed.length, 1);
  assert.match(String(expired.ws.messages.at(-1)), /CLI 令牌/);

  const validToken = await createToken(f);
  const accepted = await connectDo(f, validToken.id);
  assert.equal(accepted.ws.closed.length, 0);
  assert.equal(accepted.state.store.get('alarm-kind'), 'revoke-check');
  assert.ok(accepted.state.alarms.length >= 1);
});

test('DO 连接建立：令牌检查 D1 故障时 fail-closed 拒绝新连接', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await createToken(f);
  const brokenEnv = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        if (/FROM cli_tokens/i.test(sql)) throw new Error('D1 unavailable');
        return f.prepare(sql);
      },
    },
  } as unknown as Env;
  const state = fakeDoState({ 'account-id': 'owner' });
  const object = new SSHSessionDO(state, brokenEnv);
  const ws = fakeWs({ role: 'main', phase: 'waiting', cliTokenId: token.id });
  await object.webSocketMessage(ws, JSON.stringify({
    type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'x', cols: 120, rows: 40,
  }));
  assert.equal(ws.closed.length, 1);
  assert.match(String(ws.messages.at(-1)), /校验失败/);
});

test('DO 辅助通道入口：令牌撤销后 SFTP 附着被拒绝', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await createToken(f);
  const state = fakeDoState({ 'account-id': 'owner' });
  const object = new SSHSessionDO(state, f.env);
  const mainWs = fakeWs({ role: 'main', phase: 'connected', cliTokenId: token.id });
  (object as any).sessionCliTokenId = token.id;
  (object as any).sessions.set(mainWs, { close: () => undefined, isForwardReady: () => false } as any);
  const request = () => new Request('https://session.internal/sftp', {
    method: 'GET', headers: { 'x-account-id': 'owner', Upgrade: 'websocket' },
  });

  // 令牌仍有效：进入附着流程，因缺少附着令牌返回 401（非“吊销”拒绝）。
  const valid = await object.fetch(request());
  assert.equal(valid.status, 401);
  assert.doesNotMatch(await valid.text(), /吊销/);

  await revokeCliToken(f.env, 'owner', token.id);
  const revoked = await object.fetch(request());
  assert.equal(revoked.status, 401);
  assert.match(await revoked.text(), /吊销/);
});

test('旧凭证（无令牌 id）与浏览器 jti 路径兼容：未绑定令牌时不安排令牌检查', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  stubSessionStart(context);

  // 旧票据/旧 Cookie/Access 路径没有 cliTokenId：连接建立成功但回落到闲置清理，不做令牌检查。
  const legacy = await connectDo(f, undefined);
  assert.equal(legacy.ws.closed.length, 0);
  assert.equal(legacy.state.store.get('alarm-kind'), 'idle-cleanup');
  assert.equal((legacy.object as any).sessionCliTokenId, null);

  // 浏览器 jti 绑定仍按原行为安排 revoke-check（不回归）。
  const jti = crypto.randomUUID();
  const state = fakeDoState({ 'account-id': 'owner' });
  const object = new SSHSessionDO(state, f.env);
  const ws = fakeWs({ role: 'main', phase: 'waiting', jti });
  await object.webSocketMessage(ws, JSON.stringify({
    type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'x', cols: 120, rows: 40,
  }));
  assert.equal(ws.closed.length, 0);
  assert.equal(state.store.get('alarm-kind'), 'revoke-check');
  assert.equal((object as any).sessionJti, jti);
  assert.equal((object as any).sessionCliTokenId, null);

  // 绑定字段在连接建立后的 attachment 中保留（重连/直连消息路径仍能绑定）。
  const token = await createToken(f);
  const bound = await connectDo(f, token.id);
  assert.equal(bound.ws.closed.length, 0);
  assert.equal(bound.ws.attachment.cliTokenId, token.id);
  assert.equal(bound.state.store.get('alarm-kind'), 'revoke-check');
});

test('吊销检查间隔常量仍为 30 秒（延迟上界 30–60 秒）', () => {
  assert.equal(SESSION_REVOKE_CHECK_INTERVAL_MS, 30_000);
});
