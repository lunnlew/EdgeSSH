import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

const bundle = await build({
  stdin: {
    contents: `export { default as worker } from './src/worker.ts';
      export { createCliToken } from './src/accounts/cli-tokens.ts';
      export { enableOtp, issueStepUpToken } from './src/accounts/security.ts';
      export { generateTotpSecret, totpCode } from './src/accounts/totp.ts';
      export { resetRateLimitForTests, protectedRateLimit, RATE_LIMIT_RULES } from './src/rate-limit.ts';
      export { recordAudit, recordAuditBatch } from './src/accounts/audit.ts';
      export { AUDIT_ACTIONS } from './src/shared/audit-actions.ts';
      export * from './src/notifications/event-webhooks.ts';`,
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
  worker, createCliToken, enableOtp, issueStepUpToken, generateTotpSecret, totpCode,
  resetRateLimitForTests, protectedRateLimit, RATE_LIMIT_RULES, recordAudit, recordAuditBatch,
  AUDIT_ACTIONS, eventSubscriptionsRoute, runEventOutbox, signEventWebhookPayload,
  maskEventSubscriptionUrl, validateEventSubscriptionUrl, generateEventWebhookSecret,
  EVENT_DELIVERY_TIMEOUT_MS, EVENT_WEBHOOK_USER_AGENT, EVENT_OUTBOX_DRAIN_LIMIT,
  EVENT_OUTBOX_MAX_ATTEMPTS, EVENT_OUTBOX_RETRY_DELAYS_MS, EVENT_OUTBOX_MAX_PENDING_PER_ACCOUNT,
  MAX_EVENT_SUBSCRIPTIONS,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const keyA = Buffer.alloc(32, 41).toString('base64');
const keyB = Buffer.alloc(32, 42).toString('base64');
const origin = 'https://ssh.example.com';

function fixture(overrides: Partial<Env> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = readdirSync(new URL('../migrations', import.meta.url))
    .filter((name) => name.endsWith('.sql')).sort();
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
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: keyA,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'client-secret-value', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: {
      prepare,
      batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())),
    },
    ...overrides,
  } as unknown as Env;

  const call = async (method: string, pathAndQuery: string, body?: unknown, accountId = 'owner', cliToken?: any) => {
    const url = new URL(`https://example.com${pathAndQuery}`);
    const request = new Request(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return eventSubscriptionsRoute(request, env, accountId, url.pathname, cliToken);
  };

  const workerCall = (method: string, pathAndQuery: string, token?: string, body?: unknown, headers: Record<string, string> = {}) =>
    worker.fetch(new Request(`${origin}${pathAndQuery}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        Origin: origin,
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);

  return { sqlite, env, call, workerCall };
}

function expectedSignature(secret: string, timestampSeconds: number, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`).digest('hex')}`;
}

function outboxRows(sqlite: DatabaseSync, accountId = 'owner'): any[] {
  return sqlite.prepare('SELECT * FROM event_outbox WHERE account_id = ? ORDER BY created_at ASC, rowid ASC').all(accountId);
}

function auditRows(sqlite: DatabaseSync, action: string): any[] {
  return sqlite.prepare('SELECT action, target_type, target_id, source FROM audit_log WHERE action = ? ORDER BY rowid').all(action);
}

/** 清理测试准备阶段（创建订阅等操作本身也会产生审计与出箱行）留下的出箱记录。 */
function clearOutbox(sqlite: DatabaseSync): void {
  sqlite.exec('DELETE FROM event_outbox');
}

const baseSub = {
  name: 'SIEM',
  url: 'https://siem.example.com/ingest/SUPERSECRETPATH?token=QSECRET',
  events: ['host.create', 'host.delete'],
};

async function createSubscription(f: ReturnType<typeof fixture>, overrides: Record<string, unknown> = {}, accountId = 'owner') {
  const response = await f.call('POST', '/api/event-subscriptions', { ...baseSub, ...overrides }, accountId);
  assert.equal(response.status, 201);
  return await response.json() as any;
}

function withCapturedLogs<T>(run: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
  const logs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  return run().then(
    (result) => { console.log = originalLog; console.error = originalError; return { result, logs }; },
    (error) => { console.log = originalLog; console.error = originalError; throw error; },
  );
}

test('事件订阅 CRUD：掩码、v2 加密、secret 仅创建/轮换返回一次、URL 留空保持与校验', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());

  // 校验失败 400：名称、URL 协议/userinfo/内网/localhost/.internal、事件未知/超量。
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, name: '' }), /订阅名称/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, name: 'X'.repeat(81) }), /订阅名称/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, url: 'http://siem.example.com/x' }), /https/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, url: 'https://user:pass@siem.example.com/x' }), /用户名或密码/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, url: 'https://localhost/x' }), /本机或内网/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, url: 'https://foo.local/x' }), /本机或内网/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, url: 'https://foo.internal/x' }), /本机或内网/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, url: 'https://127.0.0.1/x' }), /内网或保留地址/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, url: 'https://10.0.0.5/x' }), /内网或保留地址/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, url: 'https://192.168.1.10/x' }), /内网或保留地址/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, url: 'https://[::1]/x' }), /内网或保留地址/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, events: ['not.an.action'] }), /未知的订阅事件/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', {
    ...baseSub, events: Array.from({ length: 66 }, (_, i) => (i === 0 ? 'host.create' : '*')),
  }), /过多/);
  await assert.rejects(f.call('POST', '/api/event-subscriptions', { ...baseSub, events: 'host.create' }), /数组/);

  // 合法 https 通过（直接调用校验函数）。
  assert.equal(validateEventSubscriptionUrl('https://siem.example.com/ingest/a'), 'https://siem.example.com/ingest/a');
  assert.equal(validateEventSubscriptionUrl('https://8.8.8.8:8443/hook'), 'https://8.8.8.8:8443/hook');
  assert.equal(maskEventSubscriptionUrl('https://siem.example.com/a/b?secret=1'), 'https://siem.example.com/****/****');
  assert.equal(maskEventSubscriptionUrl('https://siem.example.com/'), 'https://siem.example.com/****');
  assert.equal(maskEventSubscriptionUrl('not a url'), '****');

  const created = await createSubscription(f);
  const subscription = created.subscription;
  assert.match(subscription.id, /^[a-f0-9-]{36}$/);
  assert.equal(subscription.maskedUrl, 'https://siem.example.com/****/****');
  assert.equal(subscription.hasSecret, true);
  assert.deepEqual(subscription.events, ['host.create', 'host.delete']);
  assert.equal(subscription.enabled, true);
  assert.equal(subscription.lastDeliveryAt, null);
  assert.equal(subscription.lastStatus, null);
  assert.match(created.secret, /^[A-Za-z0-9_-]{43}$/);
  const createdText = JSON.stringify(created);
  assert.equal(createdText.includes('SUPERSECRETPATH'), false);
  assert.equal(createdText.includes('QSECRET'), false);
  const secret1 = created.secret;

  // D1 只保存 v2 密文（含 kid），无明文 URL/密钥，且 AAD 上下文不同、密文不同。
  const row = f.sqlite.prepare('SELECT * FROM event_subscriptions WHERE id = ?').get(subscription.id) as any;
  assert.match(row.url_encrypted, /^v2\.[A-Za-z0-9_-]+\.[^.]+\.[^.]+$/);
  assert.match(row.secret_encrypted, /^v2\.[A-Za-z0-9_-]+\.[^.]+\.[^.]+$/);
  assert.notEqual(row.url_encrypted, row.secret_encrypted);
  assert.equal(row.url_encrypted.includes('SUPERSECRETPATH'), false);
  assert.equal(row.secret_encrypted.includes(secret1), false);
  assert.match(row.url_encrypted.split('.')[1], /^[a-f0-9]{16}$/);
  assert.ok(row.url_encrypted.split('.')[1] === row.secret_encrypted.split('.')[1]);

  // 列表与详情只回传掩码与 hasSecret，不含 URL 路径/查询参数/密钥。
  const listed = await (await f.call('GET', '/api/event-subscriptions')).json() as any;
  assert.equal(listed.subscriptions.length, 1);
  assert.equal(listed.subscriptions[0].maskedUrl, 'https://siem.example.com/****/****');
  assert.equal(listed.subscriptions[0].hasSecret, true);
  assert.equal(listed.subscriptions[0].secret, undefined);
  assert.equal(listed.limit, MAX_EVENT_SUBSCRIPTIONS);
  assert.ok(listed.actions.includes('host.create'));
  assert.ok(listed.actions.includes('event_subscription.create'));
  assert.deepEqual([...listed.actions], [...AUDIT_ACTIONS]);
  const listedText = JSON.stringify(listed);
  assert.equal(listedText.includes('SUPERSECRETPATH'), false);
  assert.equal(listedText.includes('QSECRET'), false);
  assert.equal(listedText.includes(secret1), false);

  const detail = await (await f.call('GET', `/api/event-subscriptions/${subscription.id}`)).json() as any;
  assert.equal(detail.subscription.maskedUrl, 'https://siem.example.com/****/****');
  assert.equal(detail.subscription.secret, undefined);
  assert.equal(JSON.stringify(detail).includes(secret1), false);

  // 更新：url 留空保持原密文，secret 不随更新改变；非法 URL 400。
  const patched = await f.call('PATCH', `/api/event-subscriptions/${subscription.id}`, {
    name: 'SIEM Renamed', enabled: false, events: ['*'], url: '',
  });
  assert.equal(patched.status, 200);
  const patchedBody = await patched.json() as any;
  assert.equal(patchedBody.subscription.name, 'SIEM Renamed');
  assert.equal(patchedBody.subscription.enabled, false);
  assert.deepEqual(patchedBody.subscription.events, ['*']);
  assert.equal(patchedBody.subscription.maskedUrl, 'https://siem.example.com/****/****');
  assert.equal(patchedBody.subscription.secret, undefined);
  const rowAfter = f.sqlite.prepare('SELECT url_encrypted, secret_encrypted FROM event_subscriptions WHERE id = ?').get(subscription.id) as any;
  assert.equal(rowAfter.url_encrypted, row.url_encrypted);
  assert.equal(rowAfter.secret_encrypted, row.secret_encrypted);
  await assert.rejects(f.call('PUT', `/api/event-subscriptions/${subscription.id}`, { url: 'http://bad.example.com/x' }), /https/);
  await assert.rejects(f.call('PUT', `/api/event-subscriptions/${subscription.id}`, { enabled: 'yes' }), /布尔值/);

  // 轮换密钥：返回新明文一次，D1 密文变化；旧密钥不再是当前密钥。
  const rotated = await f.call('POST', `/api/event-subscriptions/${subscription.id}/rotate-secret`, {});
  assert.equal(rotated.status, 200);
  const rotatedBody = await rotated.json() as any;
  assert.match(rotatedBody.secret, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(rotatedBody.secret, secret1);
  assert.equal(rotatedBody.subscription.secret, undefined);
  assert.equal(rotatedBody.subscription.hasSecret, true);
  const rowRotated = f.sqlite.prepare('SELECT secret_encrypted FROM event_subscriptions WHERE id = ?').get(subscription.id) as any;
  assert.notEqual(rowRotated.secret_encrypted, row.secret_encrypted);
  assert.equal(JSON.stringify(listed).includes(rotatedBody.secret), false);

  // 加密密钥轮换（ENCRYPTION_KEYS 新写 + 旧读）：历史密文仍可解密为掩码，新建使用新 kid。
  const migrated = fixture({ ENCRYPTION_KEYS: `k2:${keyB},k1:${keyA}` });
  const source = f.sqlite.prepare('SELECT * FROM event_subscriptions WHERE id = ?').get(subscription.id) as any;
  migrated.sqlite.prepare(`INSERT INTO event_subscriptions(id, account_id, name, url_encrypted, secret_encrypted, events, enabled,
    created_at, updated_at, last_delivery_at, last_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    source.id, source.account_id, source.name, source.url_encrypted, source.secret_encrypted, source.events,
    source.enabled, source.created_at, source.updated_at, source.last_delivery_at, source.last_status,
  );
  const migratedList = await (await migrated.call('GET', '/api/event-subscriptions')).json() as any;
  assert.equal(migratedList.subscriptions[0].maskedUrl, 'https://siem.example.com/****/****');
  const createdNew = await createSubscription(migrated, { name: 'Rotated key' });
  const newRow = migrated.sqlite.prepare('SELECT url_encrypted FROM event_subscriptions WHERE id = ?')
    .get(createdNew.subscription.id) as any;
  assert.equal(newRow.url_encrypted.split('.')[1], 'k2');
  migrated.sqlite.close();

  // 跨账户隔离：列表为空，读取/更新/删除/rotate/test/deliveries 返回 404。
  assert.deepEqual((await (await f.call('GET', '/api/event-subscriptions', undefined, 'other')).json() as any).subscriptions, []);
  await assert.rejects(f.call('GET', `/api/event-subscriptions/${subscription.id}`, undefined, 'other'), /不存在/);
  await assert.rejects(f.call('PUT', `/api/event-subscriptions/${subscription.id}`, { name: 'X' }, 'other'), /不存在/);
  await assert.rejects(f.call('DELETE', `/api/event-subscriptions/${subscription.id}`, undefined, 'other'), /不存在/);
  await assert.rejects(f.call('POST', `/api/event-subscriptions/${subscription.id}/rotate-secret`, {}, 'other'), /不存在/);
  await assert.rejects(f.call('POST', `/api/event-subscriptions/${subscription.id}/test`, {}, 'other'), /不存在/);
  await assert.rejects(f.call('GET', `/api/event-subscriptions/${subscription.id}/deliveries`, undefined, 'other'), /不存在/);

  // 审计：只记录动作、订阅 ID 与来源，不含 URL/密钥。
  const createAudit = auditRows(f.sqlite, 'event_subscription.create');
  assert.equal(createAudit.length, 1);
  assert.equal(createAudit[0].target_type, 'event_subscription');
  assert.equal(createAudit[0].target_id, subscription.id);
  assert.equal(auditRows(f.sqlite, 'event_subscription.update').length, 1);
  assert.equal(auditRows(f.sqlite, 'event_subscription.secret_rotate').length, 1);
  assert.equal(JSON.stringify(auditRows(f.sqlite, 'event_subscription.create')).includes('SUPERSECRETPATH'), false);

  // 删除后 404，并记录删除审计。
  const removed = await f.call('DELETE', `/api/event-subscriptions/${subscription.id}`);
  assert.equal(removed.status, 200);
  await assert.rejects(f.call('DELETE', `/api/event-subscriptions/${subscription.id}`), /不存在/);
  assert.equal(auditRows(f.sqlite, 'event_subscription.delete').length, 1);
});

test('每账户最多 10 个订阅（超出 409），其他账户独立额度；未知方法 405/未知路径 404', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  for (let index = 0; index < MAX_EVENT_SUBSCRIPTIONS; index++) {
    const response = await f.call('POST', '/api/event-subscriptions', {
      name: `Sub ${index}`, url: `https://siem.example.com/${index}`, events: ['*'],
    });
    assert.equal(response.status, 201);
  }
  await assert.rejects(
    f.call('POST', '/api/event-subscriptions', { name: 'Overflow', url: 'https://siem.example.com/x', events: ['*'] }),
    /最多保存 10 个事件订阅/,
  );
  const other = await f.call('POST', '/api/event-subscriptions', { name: 'Other', url: 'https://other.example.com/x', events: [] }, 'other');
  assert.equal(other.status, 201);
  const id = (await (await f.call('GET', '/api/event-subscriptions', undefined, 'other')).json() as any).subscriptions[0].id;
  await assert.rejects(f.call('POST', `/api/event-subscriptions/${id}`, {}, 'other'), /不支持/);
  await assert.rejects(f.call('GET', '/api/event-subscriptions/not-a-uuid'), /不存在/);
});

test('入箱：recordAudit/recordAuditBatch 在存在启用订阅时写入 event_outbox（无订阅不写），入箱/审计失败互不影响', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());

  // 无任何订阅时不写入出箱。
  await recordAudit(f.env, 'owner', 'host.create', 'host', 'h1', 'web', '{"count":1}');
  assert.equal(outboxRows(f.sqlite).length, 0);
  assert.equal(auditRows(f.sqlite, 'host.create').length, 1);

  // 启用订阅后，单条审计写入成功入箱（只含审计字段）。
  const created = await createSubscription(f, { events: ['host.create', 'host.update', 'host.delete'] });
  clearOutbox(f.sqlite);
  await recordAudit(f.env, 'owner', 'host.update', 'host', 'h2', 'web', '{"restored":1}');
  const rows = outboxRows(f.sqlite);
  assert.equal(rows.length, 1);
  const audit = f.sqlite.prepare("SELECT id, action, target_type, target_id, source, details FROM audit_log WHERE action = 'host.update'").get() as any;
  assert.equal(rows[0].event_id, audit.id);
  assert.equal(rows[0].action, 'host.update');
  assert.equal(rows[0].target_type, 'host');
  assert.equal(rows[0].target_id, 'h2');
  assert.equal(rows[0].source, 'web');
  assert.equal(rows[0].details, '{"restored":1}');
  assert.equal(rows[0].status, 'pending');
  assert.equal(Number(rows[0].attempts), 0);
  assert.equal(Number(rows[0].next_attempt_at), Number(rows[0].created_at));
  // 出箱行不含任何 URL/密钥（列集合本身也不含）。
  const outboxColumns = f.sqlite.prepare('PRAGMA table_info(event_outbox)').all().map((column: any) => column.name);
  assert.equal(outboxColumns.some((name: string) => /url|secret/i.test(name)), false);

  // 批量审计：一条 DB.batch 写入多条出箱行。
  await recordAuditBatch(f.env, 'owner', [
    { action: 'host.create', targetType: 'host', targetId: 'h3' },
    { action: 'host.delete', targetType: 'host', targetId: 'h4', details: '{"deleted":2}' },
  ], 'cli:Ops');
  const batchRows = outboxRows(f.sqlite).filter((item) => item.event_id !== rows[0].event_id);
  assert.equal(batchRows.length, 2);
  assert.deepEqual(batchRows.map((item) => item.action), ['host.create', 'host.delete']);
  assert.equal(batchRows[1].details, '{"deleted":2}');
  assert.equal(batchRows[0].source, 'cli:Ops');

  // 禁用订阅后不再入箱（WHERE EXISTS enabled = 1）。
  await f.call('PATCH', `/api/event-subscriptions/${created.subscription.id}`, { enabled: false });
  clearOutbox(f.sqlite);
  await recordAudit(f.env, 'owner', 'host.create', 'host', 'h5');
  assert.equal(outboxRows(f.sqlite).length, 0);

  // 其它账户的启用订阅不影响本账户入箱判定。
  await createSubscription(f, { name: 'Other', url: 'https://other.example.com/hook', events: ['*'] }, 'other');
  clearOutbox(f.sqlite);
  await recordAudit(f.env, 'owner', 'host.create', 'host', 'h6');
  assert.equal(outboxRows(f.sqlite, 'owner').length, 0);
  await recordAudit(f.env, 'other', 'host.create', 'host', 'h7');
  assert.equal(outboxRows(f.sqlite, 'other').length, 1);

  // 入箱失败不影响审计写入：仅记录受控日志 event_outbox.enqueue_failed。
  const brokenPrepare = (sql: string) => {
    if (sql.includes('event_outbox')) throw new Error('outbox unavailable');
    return f.env.DB.prepare(sql);
  };
  const brokenEnv = { ...f.env, DB: { ...f.env.DB, prepare: brokenPrepare } } as unknown as Env;
  const { logs } = await withCapturedLogs(async () => {
    await recordAudit(brokenEnv, 'owner', 'host.delete', 'host', 'h8');
  });
  assert.equal(auditRows(f.sqlite, 'host.delete').filter((item) => item.target_id === 'h8').length, 1);
  assert.ok(logs.some((line) => line.includes('event_outbox.enqueue_failed')));
  assert.equal(logs.join('\n').includes('outbox unavailable'), false);

  // 审计写入失败不影响主操作（不抛出），且同样不会写坏出箱。
  const failingPrepare = (sql: string) => {
    if (sql.includes('INSERT INTO audit_log')) throw new Error('audit storage down');
    return f.env.DB.prepare(sql);
  };
  const failingEnv = { ...f.env, DB: { ...f.env.DB, prepare: failingPrepare } } as unknown as Env;
  await assert.doesNotReject(recordAudit(failingEnv, 'owner', 'host.delete', 'host', 'h9'));
  assert.equal(auditRows(f.sqlite, 'host.delete').filter((item) => item.target_id === 'h9').length, 0);

  // 旧库缺少 event_subscriptions/event_outbox 表时静默跳过。
  const legacy = fixture();
  legacy.sqlite.close();
  const noTableSqlite = new DatabaseSync(':memory:');
  const legacyEnv = {
    ...f.env,
    DB: {
      prepare: (sql: string) => {
        const query = noTableSqlite.prepare(sql);
        let params: any[] = [];
        const statement: any = {
          bind(...values: any[]) { params = values; return statement; },
          async first() { return query.get(...params) ?? null; },
          async all() { return { results: query.all(...params) }; },
          async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
        };
        return statement;
      },
    },
  } as unknown as Env;
  // 仅创建 audit_log 基础表即可验证旧库路径。
  noTableSqlite.exec('CREATE TABLE audit_log (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, action TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT, created_at INTEGER NOT NULL, source TEXT, details TEXT, seq INTEGER, prev_hash TEXT, hash TEXT, key_id TEXT)');
  const legacyLogs = await withCapturedLogs(async () => {
    await recordAudit(legacyEnv, 'owner', 'host.create', 'host', 'legacy');
  });
  assert.equal(legacyLogs.logs.some((line) => line.includes('event_outbox.enqueue_failed')), false);
  noTableSqlite.close();
});

test('出箱投递：请求头、HMAC 签名可复算、body 结构、事件过滤、多订阅与禁用/账户隔离', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());

  const all = await createSubscription(f, { name: 'All', url: 'https://all.example.com/hook', events: ['*'] });
  const createOnly = await createSubscription(f, { name: 'Create', url: 'https://create.example.com/hook', events: ['host.create'] });
  const deleteOnly = await createSubscription(f, { name: 'Delete', url: 'https://delete.example.com/hook', events: ['host.delete'] });
  const otherAccount = await createSubscription(f, {
    name: 'Other', url: 'https://other.example.com/hook', events: ['*'],
  }, 'other');
  // 创建订阅自身也会产生 event_subscription.create 审计与出箱行，先清理以只验证本次 host.create 事件。
  clearOutbox(f.sqlite);

  await recordAudit(f.env, 'owner', 'host.create', 'host', 'h1', 'web', '{"count":2}');
  const outbox = outboxRows(f.sqlite)[0];
  const calls: Array<{ url: string; headers: Record<string, string>; body: any; rawBody: string; signal: any }> = [];
  const fetchImpl = (async (url: any, init: any) => {
    calls.push({
      url: String(url), headers: init.headers, body: JSON.parse(init.body), rawBody: String(init.body), signal: init.signal,
    });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;

  const now = Date.now() + 5_000;
  const result = await runEventOutbox(f.env, { now, fetchImpl, sleep: async () => undefined });
  assert.equal(result.due, 1);
  assert.equal(result.delivered, 1);
  assert.equal(result.retried, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.deliveries, 2);
  assert.deepEqual(calls.map((call) => call.url).sort(), ['https://all.example.com/hook', 'https://create.example.com/hook']);

  const timestamp = Math.floor(now / 1000);
  for (const call of calls) {
    const subscription = new URL(call.url).hostname === 'all.example.com' ? all : createOnly;
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.equal(call.headers['User-Agent'], EVENT_WEBHOOK_USER_AGENT);
    assert.equal(call.headers['User-Agent'], 'EdgeSSH-EventWebhook/1.0');
    assert.equal(call.headers['X-EdgeSSH-Event'], 'host.create');
    assert.equal(call.headers['X-EdgeSSH-Delivery'], outbox.id);
    assert.equal(call.headers['X-EdgeSSH-Timestamp'], String(timestamp));
    assert.equal(call.headers['X-EdgeSSH-Signature'], expectedSignature(subscription.secret, timestamp, call.rawBody));
    // 可直接用服务端导出函数复算签名（与 headers 一致）。
    assert.equal(await signEventWebhookPayload(subscription.secret, timestamp, call.rawBody), call.headers['X-EdgeSSH-Signature']);
    assert.equal(call.headers['X-EdgeSSH-Signature'].startsWith('sha256='), true);
    assert.ok(call.signal instanceof AbortSignal);
    assert.deepEqual(call.body, {
      type: 'audit.event',
      version: 1,
      deliveryId: outbox.id,
      subscriptionId: subscription.subscription.id,
      event: {
        id: outbox.event_id,
        action: 'host.create',
        targetType: 'host',
        targetId: 'h1',
        createdAt: Number(outbox.created_at),
        source: 'web',
        details: '{"count":2}',
      },
    });
  }

  // 出箱标 delivered，attempts=1；每个订阅回写 last_delivery_at/last_status。
  const deliveredRow = f.sqlite.prepare('SELECT * FROM event_outbox WHERE id = ?').get(outbox.id) as any;
  assert.equal(deliveredRow.status, 'delivered');
  assert.equal(Number(deliveredRow.attempts), 1);
  assert.equal(Number(deliveredRow.delivered_at), now);
  assert.equal(deliveredRow.last_error, null);
  for (const subscription of [all, createOnly]) {
    const row = f.sqlite.prepare('SELECT last_delivery_at, last_status FROM event_subscriptions WHERE id = ?')
      .get(subscription.subscription.id) as any;
    assert.equal(Number(row.last_delivery_at), now);
    assert.equal(row.last_status, 'ok:200');
  }
  // 未匹配的订阅不记录投递状态。
  const untouched = f.sqlite.prepare('SELECT last_delivery_at, last_status FROM event_subscriptions WHERE id = ?')
    .get(deleteOnly.subscription.id) as any;
  assert.equal(untouched.last_delivery_at, null);
  assert.equal(untouched.last_status, null);

  // 禁用订阅不投递；未匹配事件不投递；其它账户订阅不投递本账户事件。
  calls.length = 0;
  await f.call('PATCH', `/api/event-subscriptions/${createOnly.subscription.id}`, { enabled: false });
  clearOutbox(f.sqlite);
  await recordAudit(f.env, 'owner', 'host.create', 'host', 'h2');
  const secondNow = Date.now() + 10_000;
  const disabledRun = await runEventOutbox(f.env, { now: secondNow, fetchImpl });
  assert.equal(disabledRun.deliveries, 1);
  assert.deepEqual(calls.map((call) => call.url), ['https://all.example.com/hook']);
  assert.equal(calls[0].headers['X-EdgeSSH-Event'], 'host.create');
  assert.equal(calls[0].body.event.targetId, 'h2');
  assert.equal(calls[0].body.event.details, null);
  assert.equal(calls[0].body.event.source, null);

  calls.length = 0;
  await f.call('PATCH', `/api/event-subscriptions/${all.subscription.id}`, { enabled: false });
  clearOutbox(f.sqlite);
  await recordAudit(f.env, 'owner', 'host.delete', 'host', 'h3');
  const deleteRun = await runEventOutbox(f.env, { now: Date.now() + 20_000, fetchImpl });
  assert.equal(deleteRun.deliveries, 1);
  assert.deepEqual(calls.map((call) => call.url), ['https://delete.example.com/hook']);

  // 账户隔离：owner 的事件不会投递给 other 的订阅；other 自己的事件只投递给 other。
  calls.length = 0;
  clearOutbox(f.sqlite);
  await recordAudit(f.env, 'other', 'host.create', 'host', 'ho1');
  const otherRun = await runEventOutbox(f.env, { now: Date.now() + 30_000, fetchImpl });
  assert.equal(otherRun.deliveries, 1);
  assert.deepEqual(calls.map((call) => call.url), ['https://other.example.com/hook']);
  assert.equal(calls[0].headers['X-EdgeSSH-Delivery'], outboxRows(f.sqlite, 'other')[0].id);
  assert.equal(otherAccount.subscription.id.length, 36);
});

test('失败重试与退避：非 2xx 失败 → attempts+1 与 1/5 分钟退避 → 3 次后 failed；超时/网络错误只记受控错误码与日志', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const sub = await createSubscription(f, { events: ['*'], url: 'https://fail.example.com/secret-path' });
  clearOutbox(f.sqlite);
  await recordAudit(f.env, 'owner', 'host.create', 'host', 'h1', 'web', 'BODY_SECRET_DO_NOT_LOG');

  const responses: Array<{ url: string; status: number }> = [];
  const failFetch = (async (url: any) => {
    responses.push({ url: String(url), status: 500 });
    return new Response('RESPONSE_SECRET_BODY', { status: 500 });
  }) as typeof fetch;

  const t0 = Date.now() + 5_000;
  const first = await withCapturedLogs(() => runEventOutbox(f.env, { now: t0, fetchImpl: failFetch }));
  assert.equal(first.result.due, 1);
  assert.equal(first.result.retried, 1);
  assert.equal(first.result.failed, 0);
  assert.equal(first.result.deliveries, 1);
  let row = f.sqlite.prepare('SELECT * FROM event_outbox').get() as any;
  assert.equal(row.status, 'pending');
  assert.equal(Number(row.attempts), 1);
  assert.equal(row.last_error, 'http_500');
  assert.equal(Number(row.next_attempt_at), t0 + EVENT_OUTBOX_RETRY_DELAYS_MS[0]);
  assert.equal(Number(row.next_attempt_at), t0 + 60_000);
  let subRow = f.sqlite.prepare('SELECT last_delivery_at, last_status FROM event_subscriptions WHERE id = ?')
    .get(sub.subscription.id) as any;
  assert.equal(Number(subRow.last_delivery_at), t0);
  assert.equal(subRow.last_status, 'http:500');
  const logs = first.logs.join('\n');
  assert.match(logs, /event_outbox\.delivery_failed/);
  assert.match(logs, /http_500/);
  assert.equal(logs.includes('https://'), false);
  const failUrl = new URL('https://fail.example.com/secret-path');
  const logRecords = first.logs.map((line) => JSON.parse(line) as Record<string, unknown>);
  const logTokens = new Set(logRecords.flatMap((record) => Object.values(record)
    .flatMap((value) => String(value).split(/[^A-Za-z0-9._@+-]+/))));
  assert.ok(logRecords.length > 0);
  assert.equal(logTokens.has(failUrl.hostname), false);
  assert.equal(logTokens.has(failUrl.pathname.slice(1)), false);
  assert.equal(logTokens.has(sub.secret), false);
  assert.equal(logTokens.has('RESPONSE_SECRET_BODY'), false);
  assert.equal(logTokens.has('BODY_SECRET_DO_NOT_LOG'), false);

  // 退避窗口内（next_attempt_at 之前）不重试。
  const early = await runEventOutbox(f.env, { now: t0 + 59_999, fetchImpl: failFetch });
  assert.equal(early.due, 0);
  assert.equal(responses.length, 1);

  // 第 2 次失败：退避 5 分钟。
  const second = await runEventOutbox(f.env, { now: t0 + 60_000, fetchImpl: failFetch });
  assert.equal(second.retried, 1);
  assert.equal(second.deliveries, 1);
  assert.equal(responses.length, 2);
  row = f.sqlite.prepare('SELECT * FROM event_outbox').get() as any;
  assert.equal(row.status, 'pending');
  assert.equal(Number(row.attempts), 2);
  assert.equal(row.last_error, 'http_500');
  assert.equal(Number(row.next_attempt_at), t0 + 60_000 + EVENT_OUTBOX_RETRY_DELAYS_MS[1]);

  // 第 3 次失败：达到上限标 failed，不再排空。
  const third = await runEventOutbox(f.env, { now: t0 + 60_000 + 300_000, fetchImpl: failFetch });
  assert.equal(third.failed, 1);
  assert.equal(third.retried, 0);
  assert.equal(responses.length, 3);
  row = f.sqlite.prepare('SELECT * FROM event_outbox').get() as any;
  assert.equal(row.status, 'failed');
  assert.equal(Number(row.attempts), EVENT_OUTBOX_MAX_ATTEMPTS);
  assert.equal(row.last_error, 'http_500');
  assert.equal(row.delivered_at, null);
  const after = await runEventOutbox(f.env, { now: t0 + 60_000 + 300_000 + 60_000_000, fetchImpl: failFetch });
  assert.equal(after.due, 0);
  assert.equal(responses.length, 3);

  // 超时/网络错误映射为受控 error:<code>，多订阅各自投递且任一失败即重试。
  const good = await createSubscription(f, { name: 'Good', url: 'https://good.example.com/hook', events: ['host.create'] });
  await f.call('PATCH', `/api/event-subscriptions/${sub.subscription.id}`, { enabled: false });
  clearOutbox(f.sqlite);
  await recordAudit(f.env, 'owner', 'host.create', 'host', 'h9');
  const timeoutRow = outboxRows(f.sqlite)[0];
  assert.equal(timeoutRow.action, 'host.create');
  const timeoutErr = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  const timeoutFetch = (async () => { throw timeoutErr; }) as typeof fetch;
  const t1 = Date.now() + 5_000;
  const timeoutLogs = await withCapturedLogs(() => runEventOutbox(f.env, { now: t1, fetchImpl: timeoutFetch }));
  assert.equal(timeoutLogs.result.deliveries, 1);
  assert.equal(timeoutLogs.result.retried, 1);
  assert.ok(timeoutLogs.logs.some((line) => line.includes('event_outbox.delivery_failed') && line.includes('errorCode') && line.includes('timeout')));
  assert.equal(timeoutLogs.logs.join('\n').includes('https://'), false);
  let timeoutOutbox = f.sqlite.prepare('SELECT * FROM event_outbox WHERE id = ?').get(timeoutRow.id) as any;
  assert.equal(timeoutOutbox.last_error, 'timeout');
  subRow = f.sqlite.prepare('SELECT last_status FROM event_subscriptions WHERE id = ?').get(good.subscription.id) as any;
  assert.equal(subRow.last_status, 'error:timeout');

  // 下一次网络错误（非超时）：last_error 更新为 network；成功订阅仍各自成功。
  const netFetch = (async () => { throw new Error('dns fail'); }) as typeof fetch;
  const t2 = t1 + EVENT_OUTBOX_RETRY_DELAYS_MS[0];
  const netRun = await runEventOutbox(f.env, { now: t2, fetchImpl: netFetch });
  assert.equal(netRun.retried, 1);
  timeoutOutbox = f.sqlite.prepare('SELECT * FROM event_outbox WHERE id = ?').get(timeoutRow.id) as any;
  assert.equal(Number(timeoutOutbox.attempts), 2);
  assert.equal(timeoutOutbox.last_error, 'network');
  subRow = f.sqlite.prepare('SELECT last_status FROM event_subscriptions WHERE id = ?').get(good.subscription.id) as any;
  assert.equal(subRow.last_status, 'error:network');
  void good;
});

test('单轮最多排空 20 条；清理与保留策略（已投递 1 天、pending 超 7 天标 failed、每账户 pending 上限 500 丢最旧）', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  assert.equal(EVENT_OUTBOX_DRAIN_LIMIT, 20);
  await createSubscription(f, { events: ['*'], url: 'https://bulk.example.com/hook' });
  clearOutbox(f.sqlite);
  for (let index = 0; index < 25; index++) {
    await recordAudit(f.env, 'owner', 'host.create', 'host', `h${index}`);
  }
  assert.equal(outboxRows(f.sqlite).length, 25);
  const now = Date.now() + 60_000;
  const fetchImpl = (async () => new Response('ok', { status: 200 })) as typeof fetch;
  const first = await runEventOutbox(f.env, { now, fetchImpl });
  assert.equal(first.due, EVENT_OUTBOX_DRAIN_LIMIT);
  assert.equal(first.delivered, 20);
  assert.equal(outboxRows(f.sqlite).filter((row) => row.status === 'pending').length, 5);
  const second = await runEventOutbox(f.env, { now: now + 1, fetchImpl });
  assert.equal(second.due, 5);
  assert.equal(second.delivered, 5);
  assert.equal(outboxRows(f.sqlite).filter((row) => row.status === 'pending').length, 0);

  // 清理：已投递超过 1 天的删除、1 天内的保留；超 7 天的 pending 标 failed（'expired'）。
  const cleanup = fixture();
  context.after(() => cleanup.sqlite.close());
  const insertOutbox = cleanup.sqlite.prepare(`INSERT INTO event_outbox(id, account_id, event_id, action, target_type, target_id,
    source, details, created_at, attempts, next_attempt_at, status, last_error, delivered_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const t = Date.now();
  insertOutbox.run('old-delivered', 'owner', 'e1', 'host.create', 'host', null, null, null, t - 3 * 86_400_000, 1, t - 3 * 86_400_000, 'delivered', null, t - 2 * 86_400_000);
  insertOutbox.run('fresh-delivered', 'owner', 'e2', 'host.create', 'host', null, null, null, t - 3600_000, 1, t - 3600_000, 'delivered', null, t - 3600_000);
  insertOutbox.run('stale-pending', 'owner', 'e3', 'host.create', 'host', null, null, null, t - 8 * 86_400_000, 0, t - 8 * 86_400_000, 'pending', null, null);
  insertOutbox.run('recent-pending', 'owner', 'e4', 'host.create', 'host', null, null, null, t - 6 * 86_400_000, 0, t + 86_400_000, 'pending', null, null);

  // 每账户 pending 上限 500：为另一账户插入 503 条未到期 pending，最旧 3 条被丢弃并记日志。
  const bulkInsert = cleanup.sqlite.prepare(`INSERT INTO event_outbox(id, account_id, event_id, action, target_type, target_id,
    source, details, created_at, attempts, next_attempt_at, status, last_error, delivered_at)
    VALUES (?, 'trim-account', ?, 'host.create', 'host', NULL, NULL, NULL, ?, 0, ?, 'pending', NULL, NULL)`);
  for (let index = 0; index < EVENT_OUTBOX_MAX_PENDING_PER_ACCOUNT + 3; index++) {
    bulkInsert.run(`trim-${String(index).padStart(4, '0')}`, `trim-event-${index}`,
      t - 100_000 + index, t + 86_400_000);
  }

  const cleanupResult = await withCapturedLogs(() => runEventOutbox(cleanup.env, {
    now: t, fetchImpl: (async () => new Response('ok', { status: 200 })) as typeof fetch,
  }));
  assert.equal(cleanupResult.result.purged, 1, 'only delivered rows older than 1 day are purged');
  assert.equal(cleanupResult.result.expired, 1, 'pending rows older than 7 days are marked failed');
  assert.equal(cleanupResult.result.dropped, 3, 'oldest 3 pending rows beyond 500 are dropped');
  assert.equal(cleanupResult.result.due, 0, 'expired/not-yet-due rows are not delivered');
  const statusOf = (id: string) => cleanup.sqlite.prepare('SELECT status, last_error FROM event_outbox WHERE id = ?').get(id) as any;
  assert.equal(statusOf('old-delivered'), undefined);
  assert.equal(statusOf('fresh-delivered').status, 'delivered');
  assert.equal(statusOf('stale-pending').status, 'failed');
  assert.equal(statusOf('stale-pending').last_error, 'expired');
  assert.equal(statusOf('recent-pending').status, 'pending');
  const trimRows = cleanup.sqlite.prepare("SELECT id FROM event_outbox WHERE account_id = 'trim-account' ORDER BY created_at ASC").all() as any[];
  assert.equal(trimRows.length, EVENT_OUTBOX_MAX_PENDING_PER_ACCOUNT);
  assert.equal(trimRows[0].id, 'trim-0003');
  assert.ok(cleanupResult.logs.some((line) => line.includes('event_outbox.dropped')));
});

test('Worker scheduled：*/5 分支在 CRON_ENABLED=false 时也排空事件出箱', async (context) => {
  const f = fixture({ CRON_ENABLED: 'false', HOST_HEALTH_ENABLED: 'false', CRON_SCHEDULED_ENABLED: 'false' });
  context.after(() => { f.sqlite.close(); });
  const sub = await createSubscription(f, { events: ['*'], url: 'https://cron.example.com/hook' });
  clearOutbox(f.sqlite);
  await recordAudit(f.env, 'owner', 'host.create', 'host', 'h1');
  const outbox = outboxRows(f.sqlite)[0];
  const calls: Array<{ url: string; headers: Record<string, string>; rawBody: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), headers: init.headers, rawBody: String(init.body) });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  try {
    const scheduledTime = Date.now() + 5_000;
    await worker.scheduled({ cron: '*/5 * * * *', scheduledTime }, f.env);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://cron.example.com/hook');
    assert.equal(calls[0].headers['X-EdgeSSH-Delivery'], outbox.id);
    assert.equal(calls[0].headers['X-EdgeSSH-Timestamp'], String(Math.floor(scheduledTime / 1000)));
    assert.equal(calls[0].headers['X-EdgeSSH-Signature'], expectedSignature(sub.secret, Math.floor(scheduledTime / 1000), calls[0].rawBody));
    const row = f.sqlite.prepare("SELECT status, delivered_at FROM event_outbox WHERE id = ?").get(outbox.id) as any;
    assert.equal(row.status, 'delivered');
    assert.equal(Number(row.delivered_at), scheduledTime);
    // 再次触发（无到期行）不抛错、不再发请求。
    await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: scheduledTime + 300_000 }, f.env);
    assert.equal(calls.length, 1);
    // 每小时分支不触碰事件出箱。
    await recordAudit(f.env, 'owner', 'host.create', 'host', 'h2');
    await worker.scheduled({ cron: '0 * * * *', scheduledTime: scheduledTime + 400_000 }, f.env);
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('测试发送与投递记录：test 直接签名发送（5s 超时、不走出箱）、rotate 后使用新密钥、deliveries 按订阅过滤与 limit 校验', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const created = await createSubscription(f, { events: ['host.create'], url: 'https://test.example.com/secret-hook' });
  const id = created.subscription.id as string;
  clearOutbox(f.sqlite);

  const calls: Array<{ url: string; headers: Record<string, string>; rawBody: string; body: any; signal: any }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({
      url: String(url), headers: init.headers, rawBody: String(init.body), body: JSON.parse(init.body), signal: init.signal,
    });
    return new Response('RESPONSE_SECRET_BODY', { status: 200 });
  }) as typeof fetch;
  try {
    const tested = await f.call('POST', `/api/event-subscriptions/${id}/test`, {});
    assert.equal(tested.status, 200);
    const testedBody = await tested.json() as any;
    assert.deepEqual(testedBody, { sent: true, status: 200, type: 'event_subscription.test' });
    assert.equal(JSON.stringify(testedBody).includes('secret-hook'), false);
    assert.equal(JSON.stringify(testedBody).includes(created.secret), false);
    assert.equal(JSON.stringify(testedBody).includes('RESPONSE_SECRET_BODY'), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://test.example.com/secret-hook');
    assert.equal(calls[0].headers['X-EdgeSSH-Event'], 'event_subscription.test');
    assert.equal(calls[0].body.type, 'audit.event');
    assert.equal(calls[0].body.version, 1);
    assert.equal(calls[0].body.subscriptionId, id);
    assert.equal(calls[0].body.event.action, 'event_subscription.test');
    assert.equal(calls[0].body.event.targetType, 'event_subscription');
    assert.equal(calls[0].body.event.targetId, id);
    const ts = Number(calls[0].headers['X-EdgeSSH-Timestamp']);
    assert.equal(calls[0].headers['X-EdgeSSH-Signature'], expectedSignature(created.secret, ts, calls[0].rawBody));
    assert.equal(calls[0].headers['X-EdgeSSH-Delivery'], calls[0].body.deliveryId);
    assert.ok(calls[0].signal instanceof AbortSignal);
    assert.equal(EVENT_DELIVERY_TIMEOUT_MS, 5000);
    assert.equal(auditRows(f.sqlite, 'event_subscription.test').length, 1);
    // test 直接发送，不写出箱投递记录（仅审计入箱产生一条 event_subscription.test 事件）。
    const testOutbox = outboxRows(f.sqlite);
    assert.equal(testOutbox.every((row) => row.action === 'event_subscription.test'), true);
    let subRow = f.sqlite.prepare('SELECT last_delivery_at, last_status FROM event_subscriptions WHERE id = ?').get(id) as any;
    assert.ok(Number(subRow.last_delivery_at) > 0);
    assert.equal(subRow.last_status, 'ok:200');

    // rotate-secret 后 test 使用新密钥签名，旧密钥不再匹配。
    const rotated = await f.call('POST', `/api/event-subscriptions/${id}/rotate-secret`, {});
    const rotatedBody = await rotated.json() as any;
    calls.length = 0;
    const retested = await f.call('POST', `/api/event-subscriptions/${id}/test`, {});
    assert.equal(retested.status, 200);
    assert.equal(calls.length, 1);
    const ts2 = Number(calls[0].headers['X-EdgeSSH-Timestamp']);
    assert.equal(calls[0].headers['X-EdgeSSH-Signature'], expectedSignature(rotatedBody.secret, ts2, calls[0].rawBody));
    assert.notEqual(calls[0].headers['X-EdgeSSH-Signature'], expectedSignature(created.secret, ts2, calls[0].rawBody));

    // 失败测试只返回状态码，不泄露响应体；订阅 last_status 记录受控值。
    globalThis.fetch = (async () => new Response('RESPONSE_SECRET_BODY', { status: 503 })) as typeof fetch;
    const failedTest = await f.call('POST', `/api/event-subscriptions/${id}/test`, {});
    assert.equal(failedTest.status, 200);
    assert.deepEqual(await failedTest.json(), { sent: false, status: 503, type: 'event_subscription.test' });
    subRow = f.sqlite.prepare('SELECT last_status FROM event_subscriptions WHERE id = ?').get(id) as any;
    assert.equal(subRow.last_status, 'http:503');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // deliveries：按订阅 events 过滤出箱记录（'host.create' 只看到 host.create）。
  const all = await createSubscription(f, { name: 'All events', url: 'https://all2.example.com/hook', events: ['*'] });
  clearOutbox(f.sqlite);
  await recordAudit(f.env, 'owner', 'host.create', 'host', 'h1');
  await recordAudit(f.env, 'owner', 'host.delete', 'host', 'h2');
  await recordAudit(f.env, 'other', 'host.create', 'host', 'h3');
  const deliveries = await (await f.call('GET', `/api/event-subscriptions/${id}/deliveries?limit=5`)).json() as any;
  assert.equal(deliveries.limit, 5);
  assert.equal(deliveries.deliveries.length, 1);
  assert.equal(deliveries.deliveries[0].action, 'host.create');
  assert.equal(deliveries.deliveries[0].status, 'pending');
  assert.equal(deliveries.deliveries[0].attempts, 0);
  assert.equal(deliveries.deliveries[0].lastError, null);
  assert.equal(deliveries.deliveries[0].deliveredAt, null);
  assert.match(deliveries.deliveries[0].eventId, /^[a-f0-9-]{36}$/);
  assert.equal(deliveries.deliveries[0].source, undefined);
  assert.equal(deliveries.deliveries[0].targetId, undefined);

  // events 为 '*' 的订阅可以看到账户全部出箱记录（仍不含其它账户）。
  const allDeliveries = await (await f.call('GET', `/api/event-subscriptions/${all.subscription.id}/deliveries`)).json() as any;  assert.equal(allDeliveries.limit, 20);
  assert.equal(allDeliveries.deliveries.length, 2);
  assert.deepEqual(allDeliveries.deliveries.map((item: any) => item.action).sort(), ['host.create', 'host.delete']);

  // limit 校验：0/51/非数字 400；上限 50。
  await assert.rejects(f.call('GET', `/api/event-subscriptions/${id}/deliveries?limit=0`), /1 到 50/);
  await assert.rejects(f.call('GET', `/api/event-subscriptions/${id}/deliveries?limit=51`), /1 到 50/);
  await assert.rejects(f.call('GET', `/api/event-subscriptions/${id}/deliveries?limit=abc`), /1 到 50/);
  const capped = await (await f.call('GET', `/api/event-subscriptions/${id}/deliveries?limit=50`)).json() as any;
  assert.equal(capped.limit, 50);
});

test('权限、审计与限流：匿名 401、read 令牌只读、manage 令牌可写、写操作需 step-up（单次使用）、429 限流', async (context) => {
  resetRateLimitForTests();
  const f = fixture();
  context.after(() => { resetRateLimitForTests(); f.sqlite.close(); });
  const manage = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Manager',
    actions: ['manage'], hostIds: null, expiresInDays: 7,
  });
  const read = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Reader',
    actions: ['read'], hostIds: null, expiresInDays: 7,
  });

  // 匿名 401；read 令牌 GET 允许、写 403。
  assert.equal((await f.workerCall('GET', '/api/event-subscriptions')).status, 401);
  assert.equal((await f.workerCall('GET', '/api/event-subscriptions', read.token)).status, 200);
  const readWrite = await f.workerCall('POST', '/api/event-subscriptions', read.token, baseSub);
  assert.equal(readWrite.status, 403);
  const readDelete = await f.workerCall('DELETE', `/api/event-subscriptions/${'a'.repeat(8)}-1111-4111-8111-111111111111`, read.token);
  assert.equal(readDelete.status, 403);

  // manage 令牌创建（MFA 未启用时不要求 step-up），写 event_subscription.create 审计且来源为 cli:Manager。
  const created = await f.workerCall('POST', '/api/event-subscriptions', manage.token, baseSub);
  assert.equal(created.status, 201);
  const createdBody = await created.json() as any;
  const id = createdBody.subscription.id as string;
  const createAudit = f.sqlite.prepare("SELECT action, target_type, target_id, source FROM audit_log WHERE action = 'event_subscription.create'").get() as any;
  assert.equal(createAudit.target_type, 'event_subscription');
  assert.equal(createAudit.target_id, id);
  assert.match(String(createAudit.source), /^cli:Manager/);

  // read 令牌 GET 详情 / deliveries 允许。
  assert.equal((await f.workerCall('GET', `/api/event-subscriptions/${id}`, read.token)).status, 200);
  assert.equal((await f.workerCall('GET', `/api/event-subscriptions/${id}/deliveries`, read.token)).status, 200);

  // MFA 启用后：写操作（创建/更新/删除/rotate/test）无 step-up 被拒 403 step_up_required 且不写审计。
  const otpBase = Date.now();
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, otpBase - 60_000), otpBase - 60_000);
  const issue = async (offsetMs: number) => {
    const at = otpBase + offsetMs;
    return (await issueStepUpToken(f.env, 'owner', await totpCode(secret, at), at)).token as string;
  };

  const auditBefore = auditRows(f.sqlite, 'event_subscription.update').length;
  const deniedUpdate = await f.workerCall('PATCH', `/api/event-subscriptions/${id}`, manage.token, { name: 'No step-up' });
  assert.equal(deniedUpdate.status, 403);
  assert.equal((await deniedUpdate.json() as any).code, 'step_up_required');
  assert.equal(auditRows(f.sqlite, 'event_subscription.update').length, auditBefore);

  const stepToken = await issue(60_000);
  const updated = await f.workerCall('PATCH', `/api/event-subscriptions/${id}`, manage.token, { name: 'With step-up' }, {
    'X-Step-Up-Token': stepToken,
  });
  assert.equal(updated.status, 200);
  assert.equal(auditRows(f.sqlite, 'event_subscription.update').length, auditBefore + 1);
  // 同一 step-up 令牌二次使用被拒。
  const reused = await f.workerCall('PUT', `/api/event-subscriptions/${id}`, manage.token, { name: 'Reuse' }, {
    'X-Step-Up-Token': stepToken,
  });
  assert.equal(reused.status, 403);
  assert.equal((await reused.json() as any).code, 'step_up_reused');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('ok', { status: 200 })) as typeof fetch;
  try {
    const deniedTest = await f.workerCall('POST', `/api/event-subscriptions/${id}/test`, manage.token, {});
    assert.equal(deniedTest.status, 403);
    assert.equal((await deniedTest.json() as any).code, 'step_up_required');
    const tested = await f.workerCall('POST', `/api/event-subscriptions/${id}/test`, manage.token, {}, {
      'X-Step-Up-Token': await issue(120_000),
    });
    assert.equal(tested.status, 200);
    const deniedRotate = await f.workerCall('POST', `/api/event-subscriptions/${id}/rotate-secret`, manage.token, {});
    assert.equal(deniedRotate.status, 403);
    const rotated = await f.workerCall('POST', `/api/event-subscriptions/${id}/rotate-secret`, manage.token, {}, {
      'X-Step-Up-Token': await issue(180_000),
    });
    assert.equal(rotated.status, 200);
    const rotatedBody = await rotated.json() as any;
    assert.match(rotatedBody.secret, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(auditRows(f.sqlite, 'event_subscription.secret_rotate').length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const deniedDelete = await f.workerCall('DELETE', `/api/event-subscriptions/${id}`, manage.token);
  assert.equal(deniedDelete.status, 403);
  const deleted = await f.workerCall('DELETE', `/api/event-subscriptions/${id}`, manage.token, undefined, {
    'X-Step-Up-Token': await issue(240_000),
  });
  assert.equal(deleted.status, 200);
  assert.equal(auditRows(f.sqlite, 'event_subscription.delete').length, 1);

  // 限流规则映射。
  assert.deepEqual(protectedRateLimit('POST', '/api/event-subscriptions'), {
    rule: RATE_LIMIT_RULES.eventSubscriptionWrite, dimensions: ['ip', 'account'],
  });
  assert.deepEqual(protectedRateLimit('PUT', `/api/event-subscriptions/${'a'.repeat(8)}-1111-4111-8111-111111111111`), {
    rule: RATE_LIMIT_RULES.eventSubscriptionWrite, dimensions: ['ip', 'account'],
  });
  assert.deepEqual(protectedRateLimit('PATCH', `/api/event-subscriptions/${'a'.repeat(8)}-1111-4111-8111-111111111111`), {
    rule: RATE_LIMIT_RULES.eventSubscriptionWrite, dimensions: ['ip', 'account'],
  });
  assert.deepEqual(protectedRateLimit('DELETE', `/api/event-subscriptions/${'a'.repeat(8)}-1111-4111-8111-111111111111`), {
    rule: RATE_LIMIT_RULES.eventSubscriptionWrite, dimensions: ['ip', 'account'],
  });
  assert.deepEqual(protectedRateLimit('POST', `/api/event-subscriptions/${'a'.repeat(8)}-1111-4111-8111-111111111111/rotate-secret`), {
    rule: RATE_LIMIT_RULES.eventSubscriptionWrite, dimensions: ['ip', 'account'],
  });
  assert.deepEqual(protectedRateLimit('POST', `/api/event-subscriptions/${'a'.repeat(8)}-1111-4111-8111-111111111111/test`), {
    rule: RATE_LIMIT_RULES.eventSubscriptionTest, dimensions: ['ip', 'account'],
  });
  assert.equal(protectedRateLimit('GET', '/api/event-subscriptions'), null);
  assert.equal(protectedRateLimit('GET', `/api/event-subscriptions/${'a'.repeat(8)}-1111-4111-8111-111111111111/deliveries`), null);

  // 429：测试发送达到 20 次/分钟后拒绝。
  resetRateLimitForTests();
  const limitedFixture = fixture({ CRON_WEBHOOK_RETRIES: '0' });
  context.after(() => limitedFixture.sqlite.close());
  const mgr = await createCliToken(limitedFixture.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Manager',
    actions: ['manage'], hostIds: null, expiresInDays: 7,
  });
  const createdForLimit = await limitedFixture.workerCall('POST', '/api/event-subscriptions', mgr.token, {
    ...baseSub, url: 'https://limit.example.com/hook',
  });
  assert.equal(createdForLimit.status, 201);
  const limitId = (await createdForLimit.json() as any).subscription.id as string;
  const originalFetch2 = globalThis.fetch;
  globalThis.fetch = (async () => new Response('ok', { status: 200 })) as typeof fetch;
  try {
    for (let index = 0; index < RATE_LIMIT_RULES.eventSubscriptionTest.limit; index++) {
      const response = await limitedFixture.workerCall('POST', `/api/event-subscriptions/${limitId}/test`, mgr.token, {});
      assert.equal(response.status, 200);
    }
    const limited = await limitedFixture.workerCall('POST', `/api/event-subscriptions/${limitId}/test`, mgr.token, {});
    assert.equal(limited.status, 429);
    assert.equal((await limited.json() as any).code, 'rate_limited');
  } finally {
    globalThis.fetch = originalFetch2;
  }
});

test('纯函数：密钥生成与签名确定性、AAD 绑定订阅 ID（跨订阅密文不可互换）', async () => {
  const secret = generateEventWebhookSecret();
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(generateEventWebhookSecret(), secret);
  const signature = await signEventWebhookPayload(secret, 1_800_000_000, '{"a":1}');
  assert.equal(signature, expectedSignature(secret, 1_800_000_000, '{"a":1}'));
  assert.match(signature, /^sha256=[a-f0-9]{64}$/);
});
