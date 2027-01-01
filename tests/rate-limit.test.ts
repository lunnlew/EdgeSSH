import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

const bundle = await build({
  stdin: {
    contents: `export * from './src/rate-limit.ts';
      export { createCliToken } from './src/accounts/cli-tokens.ts';
      export { encryptHost } from './src/accounts/crypto.ts';
      export { default as worker } from './src/worker.ts';`,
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
  RATE_LIMIT_RULES, nextFixedWindow, windowStartFor, retryAfterSeconds, rateLimitKey, rateLimitDecision,
  consumeRateLimit, enforceRateLimits, guardRateLimit, authRateLimitRule, protectedRateLimit,
  createRateLimitState, resetRateLimitForTests, setFlushEveryForTests, RATE_LIMIT_FLUSH_EVERY,
  createCliToken, encryptHost, worker,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const encryptionKey = Buffer.alloc(32, 11).toString('base64');
const base = 1_800_000_000_000;

function fixture() {
  resetRateLimitForTests();
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_accounts.sql', '0002_workspace_state.sql', '0005_keychain.sql',
    '0006_security_audit.sql', '0007_access_admin.sql', '0009_cli_tokens.sql', '0011_rate_limits.sql',
    '0013_cli_token_last_used.sql', '0015_audit_source.sql', '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql',
    '0033_workspace_state_oidc.sql']) {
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
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  let sequence = 0;
  const sessionStub = {
    async fetch() { return Response.json({ ok: true }); },
  };
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-client-secret', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: { prepare },
    SSH_SESSIONS: {
      newUniqueId() {
        sequence++;
        return { toString: () => `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}` };
      },
      idFromString(value: string) { return value; },
      get() { return sessionStub; },
    },
  } as unknown as Env;
  const workerCall = (
    method: string, pathname: string,
    options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const headers = new Headers(options.headers);
    if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    if (!['GET', 'HEAD'].includes(method) && !headers.has('Origin')) headers.set('Origin', origin);
    return worker.fetch(new Request(`${origin}${pathname}`, {
      method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }), env);
  };
  const createToken = (accountId = 'owner', actions: string[] = ['read', 'connect', 'manage']) => createCliToken(env, {
    accountId, username: 'administrator', authRevision: 1, name: 'rate-limit-test',
    actions, hostIds: null, expiresInDays: 30,
  });
  const insertHost = async (id: string, accountId = 'owner') => {
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, accountId, await encryptHost({
        name: '限流测试主机', group: '', host: '10.0.0.5', port: 22, username: 'ops',
        authMethod: 'password', password: '{{SECRET_test}}', initialCommand: '', termType: 'xterm-256color',
        encoding: 'utf-8', fingerprint: '', location: null, locationCheckedAt: 0, sessionPlacement: 'auto',
      }, encryptionKey, accountId, id), Date.now());
  };
  return { sqlite, env, prepare, workerCall, createToken, insertHost };
}

test('固定窗口计数按时间窗累加并在新窗口重置', () => {
  const rule = { name: 'demo', limit: 2, windowMs: 60_000 };
  assert.equal(windowStartFor(base + 123_456, rule.windowMs), base + 120_000);
  const first = nextFixedWindow(null, base, rule.windowMs);
  assert.deepEqual(first, { windowStart: base, count: 1 });
  const second = nextFixedWindow(first, base + 1000, rule.windowMs);
  assert.deepEqual(second, { windowStart: base, count: 2 });
  const third = nextFixedWindow(second, base + 59_999, rule.windowMs);
  assert.deepEqual(third, { windowStart: base, count: 3 });
  assert.deepEqual(nextFixedWindow(third, base + 60_000, rule.windowMs), { windowStart: base + 60_000, count: 1 });
  assert.equal(retryAfterSeconds(base, rule.windowMs, base + 1), 60);
  assert.equal(retryAfterSeconds(base, rule.windowMs, base + 59_001), 1);
  assert.equal(retryAfterSeconds(base, rule.windowMs, base + 60_000), 1);
  assert.deepEqual(rateLimitDecision(rule, 2, base, base), { allowed: true, limit: 2, count: 2, windowStart: base, retryAfter: 0 });
  assert.deepEqual(rateLimitDecision(rule, 3, base, base + 1000), { allowed: false, limit: 2, count: 3, windowStart: base, retryAfter: 59 });
});

test('限流 key 包含规则与维度，入口策略映射到对应规则', () => {
  assert.equal(rateLimitKey(RATE_LIMIT_RULES.session, 'ip', '203.0.113.7'), 'session:ip:203.0.113.7');
  assert.equal(rateLimitKey(RATE_LIMIT_RULES.session, 'account', 'owner'), 'session:account:owner');
  assert.notEqual(
    rateLimitKey(RATE_LIMIT_RULES.session, 'ip', 'owner'),
    rateLimitKey(RATE_LIMIT_RULES.session, 'account', 'owner'),
  );
  assert.equal(authRateLimitRule('GET', '/auth/login'), RATE_LIMIT_RULES.auth);
  assert.equal(authRateLimitRule('GET', '/auth/callback'), RATE_LIMIT_RULES.auth);
  assert.equal(authRateLimitRule('GET', '/cli-auth'), RATE_LIMIT_RULES.cliAuth);
  assert.equal(authRateLimitRule('POST', '/api/cli-token'), RATE_LIMIT_RULES.cliAuth);
  assert.equal(authRateLimitRule('POST', '/auth/login'), null);
  assert.equal(authRateLimitRule('GET', '/api/hosts'), null);
  assert.deepEqual(protectedRateLimit('POST', '/api/session'),
    { rule: RATE_LIMIT_RULES.session, dimensions: ['ip', 'account'] });
  assert.deepEqual(protectedRateLimit('POST', '/api/connect'),
    { rule: RATE_LIMIT_RULES.session, dimensions: ['ip', 'account'] });
  for (const pathname of ['/api/ssh', '/api/sftp', '/api/processes', '/api/sftp-download']) {
    assert.deepEqual(protectedRateLimit('GET', pathname),
      { rule: RATE_LIMIT_RULES.wsUpgrade, dimensions: ['ip', 'account'] }, pathname);
  }
  for (const pathname of ['/api/security/step-up', '/api/security/otp/enable', '/api/security/otp/disable']) {
    assert.deepEqual(protectedRateLimit('POST', pathname),
      { rule: RATE_LIMIT_RULES.securityVerify, dimensions: ['account'] }, pathname);
  }
  assert.equal(protectedRateLimit('POST', '/api/security/otp/setup'), null);
  assert.equal(protectedRateLimit('GET', '/api/hosts'), null);
  assert.deepEqual(protectedRateLimit('POST', '/api/security/push/subscriptions'),
    { rule: RATE_LIMIT_RULES.pushSubscribe, dimensions: ['account'] });
  assert.deepEqual(protectedRateLimit('DELETE', '/api/security/push/subscriptions/abc'),
    { rule: RATE_LIMIT_RULES.pushSubscribe, dimensions: ['account'] });
  assert.equal(protectedRateLimit('GET', '/api/security/push'), null);
  // 主机凭据读取（含跳板机逐跳）：账号 + IP 双维度。
  for (const action of ['credentials', 'jump-credentials']) {
    assert.deepEqual(protectedRateLimit('POST', `/api/hosts/11111111-1111-4111-8111-111111111111/${action}`),
      { rule: RATE_LIMIT_RULES.hostCredentialRead, dimensions: ['ip', 'account'] }, action);
  }
  assert.equal(protectedRateLimit('GET', '/api/hosts/11111111-1111-4111-8111-111111111111/credentials'), null);
  // 非 UUID 的凭据路径不匹配凭据读取规则（路由本身 404），落入主机写规则（POST /api/hosts*），无害。
  assert.deepEqual(protectedRateLimit('POST', '/api/hosts/not-a-uuid/credentials'),
    { rule: RATE_LIMIT_RULES.hostWrite, dimensions: ['ip', 'account'] });
  // 主机写操作（创建/更新/删除/批量/导入）：账号 + IP 双维度。
  assert.deepEqual(protectedRateLimit('POST', '/api/hosts'),
    { rule: RATE_LIMIT_RULES.hostWrite, dimensions: ['ip', 'account'] });
  assert.deepEqual(protectedRateLimit('PUT', '/api/hosts/11111111-1111-4111-8111-111111111111'),
    { rule: RATE_LIMIT_RULES.hostWrite, dimensions: ['ip', 'account'] });
  assert.deepEqual(protectedRateLimit('DELETE', '/api/hosts/11111111-1111-4111-8111-111111111111'),
    { rule: RATE_LIMIT_RULES.hostWrite, dimensions: ['ip', 'account'] });
  assert.deepEqual(protectedRateLimit('PATCH', '/api/hosts/bulk'),
    { rule: RATE_LIMIT_RULES.hostWrite, dimensions: ['ip', 'account'] });
  assert.deepEqual(protectedRateLimit('DELETE', '/api/hosts/bulk'),
    { rule: RATE_LIMIT_RULES.hostWrite, dimensions: ['ip', 'account'] });
  assert.deepEqual(protectedRateLimit('POST', '/api/hosts/import'),
    { rule: RATE_LIMIT_RULES.hostWrite, dimensions: ['ip', 'account'] });
  // 批量状态探测使用独立规则，不共享 hostWrite 额度。
  assert.deepEqual(protectedRateLimit('POST', '/api/hosts/status'),
    { rule: RATE_LIMIT_RULES.hostStatusBatch, dimensions: ['ip', 'account'] });
  assert.equal(protectedRateLimit('GET', '/api/hosts/status'), null);
  assert.equal(protectedRateLimit('GET', '/api/hosts'), null);
  assert.equal(protectedRateLimit('GET', '/api/hosts/export'), null);
  assert.equal(protectedRateLimit('GET', '/api/hosts/11111111-1111-4111-8111-111111111111'), null);
});

test('D1 固定窗口累计、跨窗口重置、按维度隔离并清理过期行', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const rule = { name: 'unit', limit: 2, windowMs: 60_000 };
  // 前两次在内存本地计数，尚未达到 flush 阈值（默认 8），不写 D1。
  assert.equal((await consumeRateLimit(f.env, rule, 'ip', '203.0.113.1', base)).allowed, true);
  assert.equal((await consumeRateLimit(f.env, rule, 'ip', '203.0.113.1', base + 1000)).allowed, true);
  const denied = await consumeRateLimit(f.env, rule, 'ip', '203.0.113.1', base + 2000);
  assert.deepEqual({ allowed: denied.allowed, count: denied.count, retryAfter: denied.retryAfter },
    { allowed: false, count: 3, retryAfter: 58 });
  // 不同 IP、不同维度使用独立 key，互不影响。
  assert.equal((await consumeRateLimit(f.env, rule, 'ip', '203.0.113.2', base + 2000)).allowed, true);
  assert.equal((await consumeRateLimit(f.env, rule, 'account', '203.0.113.1', base + 2000)).allowed, true);
  // 未达 flush 阈值前 D1 不落盘：跨窗口后计数重置为 1，行尚不存在。
  const nextWindow = await consumeRateLimit(f.env, rule, 'ip', '203.0.113.1', base + 60_000);
  assert.deepEqual({ allowed: nextWindow.allowed, count: nextWindow.count, windowStart: nextWindow.windowStart },
    { allowed: true, count: 1, windowStart: base + 60_000 });
  const row = f.sqlite.prepare('SELECT window_start, count, expires_at FROM rate_limits WHERE key = ?')
    .get('unit:ip:203.0.113.1') as any;
  assert.equal(row, undefined);
  const remaining = f.sqlite.prepare("SELECT key FROM rate_limits WHERE key LIKE 'unit:%' ORDER BY key").all() as any[];
  assert.deepEqual(remaining.map((item) => item.key), []);
});

test('本地计数达到阈值时把增量聚合写入 D1，且写次数远低于请求次数', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  setFlushEveryForTests(4);
  context.after(() => setFlushEveryForTests(RATE_LIMIT_FLUSH_EVERY));
  resetRateLimitForTests();
  context.after(() => resetRateLimitForTests());
  const rule = { name: 'flush', limit: 100, windowMs: 60_000 };
  // 前 3 次只本地计数，D1 无行；第 4 次触发 flush，D1 写入 count=4。
  for (let i = 1; i <= 3; i++) {
    assert.equal((await consumeRateLimit(f.env, rule, 'ip', '203.0.113.5', base + i * 1000)).allowed, true);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM rate_limits WHERE key = ?').get('flush:ip:203.0.113.5').n, 0, `no row before ${i}`);
  }
  assert.equal((await consumeRateLimit(f.env, rule, 'ip', '203.0.113.5', base + 4000)).allowed, true);
  let row = f.sqlite.prepare('SELECT count FROM rate_limits WHERE key = ?').get('flush:ip:203.0.113.5') as any;
  assert.equal(row.count, 4);
  // 再 4 次（第 5–8 次）后再次 flush，D1 累加为 8。
  for (let i = 5; i <= 7; i++) {
    assert.equal((await consumeRateLimit(f.env, rule, 'ip', '203.0.113.5', base + i * 1000)).allowed, true);
  }
  assert.equal((await consumeRateLimit(f.env, rule, 'ip', '203.0.113.5', base + 8000)).allowed, true);
  row = f.sqlite.prepare('SELECT count FROM rate_limits WHERE key = ?').get('flush:ip:203.0.113.5') as any;
  assert.equal(row.count, 8);
  // 写次数统计：100 次请求（单 key）只产生 ~100/F 次 flush，D1 仅 1 行。
  setFlushEveryForTests(RATE_LIMIT_FLUSH_EVERY);
  resetRateLimitForTests();
  f.sqlite.exec('DELETE FROM rate_limits');
  const rule2 = { name: 'count', limit: 1000, windowMs: 60_000 };
  const writeLog: string[] = [];
  const originalPrepare = f.prepare;
  const preparedWrites: string[] = [];
  f.env.DB = { prepare(sql: string) {
    if (/INSERT INTO rate_limits/.test(sql)) preparedWrites.push(sql);
    return originalPrepare(sql);
  } } as any;
  for (let i = 0; i < 100; i++) {
    await consumeRateLimit(f.env, rule2, 'ip', '203.0.113.6', base + i);
  }
  // 100 次请求、flushEvery=8 → 12 次 flush（第 8、16…96 次），加上首次窗口初始化读（无写）。
  const flushWrites = preparedWrites.filter((sql) => sql.includes('INSERT INTO rate_limits'));
  assert.ok(flushWrites.length <= 13, `flush writes ${flushWrites.length} <= 13`);
  const totalRows = f.sqlite.prepare('SELECT COUNT(*) AS n FROM rate_limits WHERE key = ?').get('count:ip:203.0.113.6').n;
  assert.equal(totalRows, 1);
});

test('内存 + D1 混合：单 isolate 正常限流并在阈值处收敛共享计数', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  setFlushEveryForTests(5);
  context.after(() => setFlushEveryForTests(RATE_LIMIT_FLUSH_EVERY));
  resetRateLimitForTests();
  context.after(() => resetRateLimitForTests());
  const rule = { name: 'mixed', limit: 10, windowMs: 60_000 };
  const state = createRateLimitState();
  for (let i = 1; i <= 10; i++) {
    const d = await consumeRateLimit(f.env, rule, 'ip', '203.0.113.7', base + i * 100, state);
    assert.equal(d.allowed, true, `request ${i}`);
  }
  const denied = await consumeRateLimit(f.env, rule, 'ip', '203.0.113.7', base + 11 * 100, state);
  assert.deepEqual({ allowed: denied.allowed, count: denied.count, retryAfter: denied.retryAfter },
    { allowed: false, count: 11, retryAfter: 59 });
});

test('模拟两个 isolate 共享同一 D1：最坏超额受未 flush 增量限制', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  setFlushEveryForTests(8);
  context.after(() => setFlushEveryForTests(RATE_LIMIT_FLUSH_EVERY));
  const rule = { name: 'iso', limit: 10, windowMs: 60_000 };
  const isolateA = createRateLimitState();
  const isolateB = createRateLimitState();
  // 最坏情形：两个 isolate 都在任何 flush 前初始化（各自读到 shared=0）。
  const firstA = await consumeRateLimit(f.env, rule, 'ip', '203.0.113.8', base + 100, isolateA);
  const firstB = await consumeRateLimit(f.env, rule, 'ip', '203.0.113.8', base + 100, isolateB);
  assert.equal(firstA.allowed, true);
  assert.equal(firstB.allowed, true);
  // 交替推进 A 与 B，让双方在共享计数尚未反映对方提交时各自放行。
  let aAllowed = 0;
  let bAllowed = 0;
  for (let i = 2; i <= 20; i++) {
    const da = await consumeRateLimit(f.env, rule, 'ip', '203.0.113.8', base + i * 100, isolateA);
    if (da.allowed) aAllowed++; else break;
    const db = await consumeRateLimit(f.env, rule, 'ip', '203.0.113.8', base + i * 100, isolateB);
    if (db.allowed) bAllowed++; else break;
  }
  // 各自放行数不超过 limit；合计可短暂超过 limit，但最坏超额有界：≤ N×(F-1)。
  assert.ok(aAllowed <= 10);
  assert.ok(bAllowed <= 10);
  const total = aAllowed + bAllowed + 2; // + 首次请求各 1
  assert.ok(total <= 10 + 2 * (8 - 1), `total ${total} ≤ limit + N×(F-1)`);
});

test('flushEvery=1 时退化为每请求写（旧语义），100 次请求写入 100 次', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  setFlushEveryForTests(1);
  context.after(() => setFlushEveryForTests(RATE_LIMIT_FLUSH_EVERY));
  resetRateLimitForTests();
  context.after(() => resetRateLimitForTests());
  const rule = { name: 'one', limit: 1000, windowMs: 60_000 };
  let flushWrites = 0;
  const originalPrepare = f.prepare;
  f.env.DB = { prepare(sql: string) {
    if (/ON CONFLICT\(key\)/.test(sql)) flushWrites++;
    return originalPrepare(sql);
  } } as any;
  for (let i = 0; i < 100; i++) {
    await consumeRateLimit(f.env, rule, 'ip', '203.0.113.9', base + i);
  }
  assert.equal(flushWrites, 100);
});

test('D1 抛错或返回异常行时限流器 fail-open 并记录错误', async (context) => {
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  context.after(() => { console.error = original; });
  const checks = [{ rule: RATE_LIMIT_RULES.auth, dimension: 'ip' as const, value: '203.0.113.9' }];
  const throwing = { DB: { prepare() { throw new Error('D1 unavailable'); } } } as any;
  assert.deepEqual(await enforceRateLimits(throwing, checks, base), { allowed: true, retryAfter: 0 });
  assert.equal(await guardRateLimit(throwing, checks, { now: base }), null);
  const empty = { DB: { prepare() { return { bind() { return this; }, async first() { return null; } }; } } } as any;
  assert.deepEqual(await enforceRateLimits(empty, checks, base), { allowed: true, retryAfter: 0 });
  // throwing 的两次 enforce 各记录一次；empty 视为新窗口不再报错，仅记录 storage 失败。
  assert.ok(errors.length >= 2);
  assert.match(String(errors[0][0]), /rate-limit/);
});

test('登录入口按 IP 限流，超限返回 429、Retry-After 与安全响应头，其他 IP 不受影响', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: base });
  const f = fixture(); context.after(() => f.sqlite.close());
  const ipA = '203.0.113.10';
  const ipB = '203.0.113.11';
  for (let i = 0; i < RATE_LIMIT_RULES.auth.limit; i++) {
    const response = await f.workerCall('GET', '/auth/login', { headers: { 'CF-Connecting-IP': ipA } });
    assert.equal(response.status, 302, `request ${i + 1}`);
    assert.match(response.headers.get('Location')!, /^https:\/\/github\.com\/login\/oauth\/authorize/);
  }
  const limited = await f.workerCall('GET', '/auth/login', { headers: { 'CF-Connecting-IP': ipA } });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '300');
  assert.equal(limited.headers.get('Cache-Control'), 'no-store');
  assert.equal(limited.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(limited.headers.get('X-Frame-Options'), 'DENY');
  assert.deepEqual(await limited.json(), { error: '请求过于频繁，请稍后再试。', code: 'rate_limited' });
  assert.equal((await f.workerCall('GET', '/auth/callback', { headers: { 'CF-Connecting-IP': ipA } })).status, 429);
  // 同一登录规则共享额度，但不同 IP 互不影响。
  const otherIp = await f.workerCall('GET', '/auth/login', { headers: { 'CF-Connecting-IP': ipB } });
  assert.equal(otherIp.status, 302);
});

test('CLI 授权入口共享额度，超限返回 429', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: base });
  const f = fixture(); context.after(() => f.sqlite.close());
  const ip = '203.0.113.12';
  const headers = { 'CF-Connecting-IP': ip };
  for (let i = 0; i < 5; i++) {
    const exchange = await f.workerCall('POST', '/api/cli-token', { body: {}, headers });
    assert.equal(exchange.status, 400);
    const page = await f.workerCall('GET', '/cli-auth', { headers });
    assert.equal(page.status, 401);
  }
  const limited = await f.workerCall('POST', '/api/cli-token', { body: {}, headers });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '300');
  assert.deepEqual(await limited.json(), { error: '请求过于频繁，请稍后再试。', code: 'rate_limited' });
  // 另一个入口（/auth/login）使用独立规则，不受 CLI 授权额度影响。
  assert.equal((await f.workerCall('GET', '/auth/login', { headers })).status, 302);
  // 不同 IP 不受影响。
  assert.equal((await f.workerCall('POST', '/api/cli-token', { body: {}, headers: { 'CF-Connecting-IP': '203.0.113.13' } })).status, 400);
});

test('会话票据入口按 IP 与账号双维度限流并在鉴权前拦截已超限 IP', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: base });
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = (await f.createToken()).token;
  const ipA = '203.0.113.20';
  const ipB = '203.0.113.21';
  for (let i = 0; i < RATE_LIMIT_RULES.session.limit; i++) {
    // 请求体校验返回 400，但每次请求已经过 IP 与账号两个维度的限流计数。
    const response = await f.workerCall('POST', '/api/session', { token, body: {}, headers: { 'CF-Connecting-IP': ipA } });
    assert.equal(response.status, 400, `request ${i + 1}`);
  }
  const limited = await f.workerCall('POST', '/api/session', { token, body: {}, headers: { 'CF-Connecting-IP': ipA } });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '60');
  assert.equal(limited.headers.get('Access-Control-Allow-Methods'), 'GET, POST, PUT, DELETE, OPTIONS');
  assert.deepEqual(await limited.json(), { error: '请求过于频繁，请稍后再试。', code: 'rate_limited' });
  // 账号维度同样耗尽：换 IP 仍被拦截。
  const otherIp = await f.workerCall('POST', '/api/session', { token, body: {}, headers: { 'CF-Connecting-IP': ipB } });
  assert.equal(otherIp.status, 429);
  assert.equal(otherIp.headers.get('Retry-After'), '60');
  // 未认证请求同样先消耗 IP 额度，但不会消耗账号额度：新 IP 的未认证请求仍是 401。
  assert.equal((await f.workerCall('POST', '/api/session', { body: {}, headers: { 'CF-Connecting-IP': '203.0.113.22' } })).status, 401);
  // 已超限 IP 的未认证请求在鉴权前直接 429。
  assert.equal((await f.workerCall('POST', '/api/session', { body: {}, headers: { 'CF-Connecting-IP': ipA } })).status, 429);
});

test('WebSocket 升级入口超过阈值返回 429', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: base });
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = (await f.createToken('owner', ['read', 'connect'])).token;
  const ip = '203.0.113.30';
  const headers = { 'CF-Connecting-IP': ip, Upgrade: 'websocket', Origin: origin };
  for (let i = 0; i < RATE_LIMIT_RULES.wsUpgrade.limit; i++) {
    const response = await f.workerCall('GET', '/api/ssh?session=abc&ticket=t', { token, headers });
    assert.equal(response.status, 200, `request ${i + 1}`);
  }
  const limited = await f.workerCall('GET', '/api/sftp?session=abc&token=t', { token, headers });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '60');
  assert.equal(limited.headers.get('Access-Control-Allow-Methods'), 'GET, POST, PUT, DELETE, OPTIONS');
});

test('安全验证入口按账号限流且不同账号互不影响', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: base });
  const f = fixture(); context.after(() => f.sqlite.close());
  const ownerToken = (await f.createToken('owner', ['read', 'manage'])).token;
  const secondToken = (await f.createToken('second', ['read', 'manage'])).token;
  const headers = { 'CF-Connecting-IP': '203.0.113.40' };
  // 未启用 TOTP 时 step-up 返回 409，但每次尝试仍计入账号额度。
  for (let i = 0; i < RATE_LIMIT_RULES.securityVerify.limit; i++) {
    const response = await f.workerCall('POST', '/api/security/step-up', { token: ownerToken, body: { code: '123456' }, headers });
    assert.equal(response.status, 409, `request ${i + 1}`);
  }
  const limited = await f.workerCall('POST', '/api/security/step-up', { token: ownerToken, body: { code: '123456' }, headers });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '300');
  // 同一 IP 下切换账号后使用独立额度。
  f.sqlite.prepare("UPDATE workspace_state SET account_id = 'second' WHERE id = 1").run();
  const otherAccount = await f.workerCall('POST', '/api/security/step-up', { token: secondToken, body: { code: '123456' }, headers });
  assert.equal(otherAccount.status, 409);
});

test('路由入口在限流存储不可用时 fail-open 并记录错误', async (context) => {
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  context.after(() => { console.error = original; });
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-client-secret', GH_ADMIN_ID: '123',
    DB: { prepare() { throw new Error('D1 unavailable'); } },
  } as unknown as Env;
  const response = await worker.fetch(new Request(`${origin}/auth/login`, {
    headers: { 'CF-Connecting-IP': '203.0.113.50' },
  }), env);
  assert.equal(response.status, 302);
  assert.match(response.headers.get('Location')!, /^https:\/\/github\.com\/login\/oauth\/authorize/);
  assert.ok(errors.some((args) => String(args[0]).includes('rate-limit')));
});

test('新增限流规则 key 前缀按规则名与维度隔离', () => {
  assert.equal(rateLimitKey(RATE_LIMIT_RULES.mcp, 'ip', '203.0.113.60'), 'mcp:ip:203.0.113.60');
  assert.equal(rateLimitKey(RATE_LIMIT_RULES.mcpToken, 'account', 'owner'), 'mcp-token:account:owner');
  assert.equal(rateLimitKey(RATE_LIMIT_RULES.hostCredentialRead, 'account', 'owner'), 'host-credential-read:account:owner');
  assert.equal(rateLimitKey(RATE_LIMIT_RULES.hostWrite, 'ip', '203.0.113.60'), 'host-write:ip:203.0.113.60');
  assert.equal(rateLimitKey(RATE_LIMIT_RULES.hostStatusBatch, 'account', 'owner'), 'host-status-batch:account:owner');
  assert.notEqual(rateLimitKey(RATE_LIMIT_RULES.hostWrite, 'account', 'owner'), rateLimitKey(RATE_LIMIT_RULES.hostWrite, 'ip', 'owner'));
});

test('主机凭据读取入口按账号维度限流，超限 429 + Retry-After，窗口重置后放行', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: base });
  const f = fixture(); context.after(() => f.sqlite.close());
  const hostId = 'aaaaaaaa-1111-4111-8111-111111111111';
  await f.insertHost(hostId);
  const token = (await f.createToken('owner', ['read', 'connect', 'credentials'])).token;
  const ipA = '203.0.113.60';
  const headers = { 'CF-Connecting-IP': ipA };
  // 预填账号额度到上限：模拟同一账号在窗口内已用满凭据读取配额。
  for (let i = 0; i < RATE_LIMIT_RULES.hostCredentialRead.limit; i++) {
    await consumeRateLimit(f.env, RATE_LIMIT_RULES.hostCredentialRead, 'account', 'owner', base);
  }
  const limited = await f.workerCall('POST', `/api/hosts/${hostId}/credentials`, { token, body: {}, headers });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) >= 1);
  assert.deepEqual(await limited.json(), { error: '请求过于频繁，请稍后再试。', code: 'rate_limited' });
  // 账号维度耗尽：换一个 IP 仍被拦截（IP 维度未耗尽，但账号额度已满）。
  const otherIp = await f.workerCall('POST', `/api/hosts/${hostId}/credentials`, {
    token, body: {}, headers: { 'CF-Connecting-IP': '203.0.113.61' },
  });
  assert.equal(otherIp.status, 429);
  // 未认证请求不消耗账号额度：新 IP 的未认证请求返回 401。
  assert.equal((await f.workerCall('POST', `/api/hosts/${hostId}/credentials`, { body: {}, headers: { 'CF-Connecting-IP': '203.0.113.62' } })).status, 401);
  // 窗口重置后放行：同账号、新窗口重新计数，进入路由处理（无 MFA 时返回凭据 200）。
  context.mock.timers.setTime(base + RATE_LIMIT_RULES.hostCredentialRead.windowMs);
  const reset = await f.workerCall('POST', `/api/hosts/${hostId}/credentials`, { token, body: {}, headers });
  assert.equal(reset.status, 200);
  const payload = await reset.json();
  assert.equal(payload.password, '{{SECRET_test}}');
});

test('主机写操作入口按账号维度限流，超限 429 + Retry-After，不同入口共享额度', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: base });
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = (await f.createToken('owner', ['read', 'connect', 'manage'])).token;
  const ip = '203.0.113.63';
  for (let i = 0; i < RATE_LIMIT_RULES.hostWrite.limit; i++) {
    await consumeRateLimit(f.env, RATE_LIMIT_RULES.hostWrite, 'account', 'owner', base);
  }
  const limited = await f.workerCall('POST', '/api/hosts', { token, body: {}, headers: { 'CF-Connecting-IP': ip } });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) >= 1);
  // 同一账号下其它主机写入口共享同一额度：DELETE 单主机也被拦截。
  const del = await f.workerCall('DELETE', '/api/hosts/aaaaaaaa-1111-4111-8111-111111111111', {
    token, headers: { 'CF-Connecting-IP': '203.0.113.64' },
  });
  assert.equal(del.status, 429);
  // 窗口重置后放行：进入路由处理（空 body 新建主机 → 400 校验失败，而非 429）。
  context.mock.timers.setTime(base + RATE_LIMIT_RULES.hostWrite.windowMs);
  const reset = await f.workerCall('POST', '/api/hosts', { token, body: {}, headers: { 'CF-Connecting-IP': ip } });
  assert.equal(reset.status, 400);
  assert.equal(reset.headers.get('Retry-After'), null);
});

test('批量状态探测入口按账号与 IP 双维度限流，超限 429 + Retry-After，窗口重置后放行', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: base });
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = (await f.createToken('owner', ['read'])).token;
  const ip = '203.0.113.70';
  for (let i = 0; i < RATE_LIMIT_RULES.hostStatusBatch.limit; i++) {
    await consumeRateLimit(f.env, RATE_LIMIT_RULES.hostStatusBatch, 'account', 'owner', base);
  }
  const limited = await f.workerCall('POST', '/api/hosts/status', {
    token, body: { ids: [] }, headers: { 'CF-Connecting-IP': ip },
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) >= 1);
  assert.deepEqual(await limited.json(), { error: '请求过于频繁，请稍后再试。', code: 'rate_limited' });
  // 账号维度耗尽：换 IP 仍被拦截；未认证请求不消耗账号额度（返回 401）。
  const otherIp = await f.workerCall('POST', '/api/hosts/status', {
    token, body: { ids: [] }, headers: { 'CF-Connecting-IP': '203.0.113.71' },
  });
  assert.equal(otherIp.status, 429);
  assert.equal((await f.workerCall('POST', '/api/hosts/status', {
    body: { ids: [] }, headers: { 'CF-Connecting-IP': '203.0.113.72' },
  })).status, 401);
  // 该规则不占用主机写额度：同一账号仍可正常写入主机（进入校验而非 429）。
  const write = await f.workerCall('POST', '/api/hosts', {
    token: (await f.createToken('owner', ['manage'])).token, body: {}, headers: { 'CF-Connecting-IP': ip },
  });
  assert.equal(write.status, 400);
  assert.equal(write.headers.get('Retry-After'), null);
  context.mock.timers.setTime(base + RATE_LIMIT_RULES.hostStatusBatch.windowMs);
  const reset = await f.workerCall('POST', '/api/hosts/status', {
    token, body: { ids: [] }, headers: { 'CF-Connecting-IP': ip },
  });
  assert.equal(reset.status, 200);
  assert.deepEqual(await reset.json(), { results: {} });
});
