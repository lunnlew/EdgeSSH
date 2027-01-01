import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

import {
  AUDIT_ACTIONS, AUDIT_LIMIT, AUDIT_HARD_LIMIT, AUDIT_MAX_PAGE_SIZE, auditRetentionLimit,
  requestAuditSource, normalizeAuditSource, recordAudit, listAudit, queryAudit, auditRoute,
  parseAuditFilters, parseAuditPagination, auditSessionCreateMode, shouldAuditSessionCreate,
  resetAuditSamplingForTests,
} from '../src/accounts/audit.ts';
import { auditCsv, csvCell, AUDIT_CSV_HEADER } from '../src/accounts/audit-csv.ts';
import { createCliToken } from '../src/accounts/cli-tokens.ts';
import { githubLogin, githubCallback } from '../src/accounts/github-auth.ts';
import { apiFailure } from '../src/accounts/http.ts';

// Worker 入口依赖 cloudflare:sockets，仅 Worker 走 esbuild 打包；其余模块直接导入以计入行覆盖率。
const bundle = await build({
  stdin: {
    contents: `export { default as worker } from './src/worker.ts'; export { hostsRoute } from './src/accounts/hosts.ts';`,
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
const { worker, hostsRoute } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const sessionCookieName = '__Host-edgessh-session';
const flowCookieName = '__Host-edgessh-oauth';
const encryptionKey = Buffer.alloc(32, 11).toString('base64');

function fixture(overrides: Partial<Env> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of [
    '0001_accounts.sql', '0002_workspace_state.sql', '0005_keychain.sql', '0006_security_audit.sql',
    '0007_access_admin.sql', '0008_cli_auth_codes.sql', '0009_cli_tokens.sql', '0010_host_metadata.sql',
    '0011_rate_limits.sql', '0012_audit_retention.sql', '0013_cli_token_last_used.sql',
    '0014_revoked_sessions.sql', '0015_audit_source.sql', '0016_metadata_index.sql',
    '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql', '0033_workspace_state_oidc.sql',
  ]) {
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
    async fetch(request: Request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/ticket') throw new Error('Stateless ticket issuance must not fetch DO /ticket');
      return Response.json({ ok: true, path: pathname });
    },
  };
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-client-secret', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: { prepare, batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())) },
    SSH_SESSIONS: {
      newUniqueId() {
        sequence++;
        return { toString: () => `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}` };
      },
      idFromString(value: string) { return value; },
      get() { return sessionStub; },
    },
    ...overrides,
  } as unknown as Env;
  const callAudit = async (path: string, method = 'GET') => {
    const pathname = new URL(`${origin}${path}`).pathname;
    try {
      return await auditRoute(new Request(`${origin}${path}`, { method }), env, 'owner', pathname);
    } catch (error) { return apiFailure(error); }
  };
  const insertHost = (id: string) => {
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, 'owner', 'cipher', Date.now());
  };
  return { sqlite, env, prepare, callAudit, insertHost };
}

function insertRow(
  sqlite: DatabaseSync,
  row: { id: string; action: string; targetType?: string; targetId?: string | null; createdAt: number; source?: string | null; accountId?: string },
) {
  sqlite.prepare(`INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    row.id, row.accountId ?? 'owner', row.action, row.targetType ?? 'host', row.targetId ?? null, row.createdAt, row.source ?? null,
  );
}

async function loginCookie(env: Env): Promise<string> {
  const request = (path: string, cookie = '') => new Request(`${origin}${path}`, { headers: { Cookie: cookie } });
  const loginResponse = await githubLogin(request('/auth/login'), env);
  const authorization = new URL(loginResponse.headers.get('Location')!);
  const flowCookie = loginResponse.headers.getSetCookie()
    .find((value: string) => value.startsWith(`${flowCookieName}=`))!.split(';')[0];
  const fetcher = (async (url: string | URL | Request) => {
    if (String(url).endsWith('/access_token')) return Response.json({ access_token: 'github-token' });
    return Response.json({ id: 123, login: 'administrator' });
  }) as typeof fetch;
  const callback = await githubCallback(
    request(`/auth/callback?code=valid&state=${authorization.searchParams.get('state')}`, flowCookie),
    env, fetcher,
  );
  assert.equal(callback.status, 302);
  return callback.headers.getSetCookie()
    .find((value: string) => value.startsWith(`${sessionCookieName}=`))!.split(';')[0];
}

test('AUDIT_LIMIT 解析仅接受 50–1000 的整数，缺省或非法值回退 200', () => {
  assert.equal(AUDIT_LIMIT, 200);
  assert.equal(AUDIT_HARD_LIMIT, 1000);
  assert.equal(auditRetentionLimit({}), 200);
  assert.equal(auditRetentionLimit({ AUDIT_LIMIT: '50' }), 50);
  assert.equal(auditRetentionLimit({ AUDIT_LIMIT: ' 300 ' }), 300);
  assert.equal(auditRetentionLimit({ AUDIT_LIMIT: '1000' }), 1000);
  for (const invalid of ['49', '1001', '07.5', 'abc', '-1', '']) {
    assert.equal(auditRetentionLimit({ AUDIT_LIMIT: invalid }), 200, invalid);
  }
});

test('AUDIT_SESSION_CREATE 解析：缺省 on、off 关闭、N 采样、非法回退 on', () => {
  assert.deepEqual(auditSessionCreateMode({}), { on: true });
  assert.deepEqual(auditSessionCreateMode({ AUDIT_SESSION_CREATE: 'on' }), { on: true });
  assert.deepEqual(auditSessionCreateMode({ AUDIT_SESSION_CREATE: '1' }), { on: true });
  assert.deepEqual(auditSessionCreateMode({ AUDIT_SESSION_CREATE: 'off' }), { on: false });
  assert.deepEqual(auditSessionCreateMode({ AUDIT_SESSION_CREATE: '5' }), { on: true, sampleEvery: 5 });
  assert.deepEqual(auditSessionCreateMode({ AUDIT_SESSION_CREATE: ' 10 ' }), { on: true, sampleEvery: 10 });
  for (const invalid of ['0', '-3', 'abc', 'sometimes', '10.5', '']) {
    assert.deepEqual(auditSessionCreateMode({ AUDIT_SESSION_CREATE: invalid }), { on: true }, invalid);
  }
});

test('AUDIT_SESSION_CREATE 采样：off 从不记录，N 时每 N 次记录 1 次', () => {
  // 采样计数为模块内共享状态，先重置。
  resetAuditSamplingForTests();
  assert.equal(shouldAuditSessionCreate({}), true);
  assert.equal(shouldAuditSessionCreate({ AUDIT_SESSION_CREATE: 'off' }), false);
  assert.equal(shouldAuditSessionCreate({ AUDIT_SESSION_CREATE: '1' }), true);
  assert.equal(shouldAuditSessionCreate({ AUDIT_SESSION_CREATE: 'on' }), true);

  resetAuditSamplingForTests();
  const sampled: boolean[] = [];
  for (let i = 0; i < 10; i++) sampled.push(shouldAuditSessionCreate({ AUDIT_SESSION_CREATE: '5' }));
  assert.deepEqual(sampled, [true, false, false, false, false, true, false, false, false, false]);
});

test('审计来源归类：Web Cookie、CLI 令牌名称、Cloudflare Access 与旧记录空值', () => {
  assert.equal(requestAuditSource({ AUTH_PROVIDER: 'github' }), 'web');
  assert.equal(requestAuditSource({ AUTH_PROVIDER: 'github' }, { name: 'Ops CI' }), 'cli:Ops CI');
  assert.equal(requestAuditSource({ AUTH_PROVIDER: 'cloudflare' }), 'access');
  assert.equal(normalizeAuditSource('web\n'), 'web');
  assert.equal(normalizeAuditSource('cli:Agent\tName'), 'cli:Agent Name');
  assert.equal(normalizeAuditSource(''), null);
  assert.equal(normalizeAuditSource(undefined), null);
  assert.equal(normalizeAuditSource('x'.repeat(200))!.length, 128);
});

test('按动作、时间范围过滤并校验非法参数，from/to 为闭区间且支持 ISO 与 Unix 秒', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  insertRow(f.sqlite, { id: 'a1', action: 'host.create', targetId: 'h1', createdAt: 1_700_000_000_000, source: 'web' });
  insertRow(f.sqlite, { id: 'a2', action: 'host.update', targetId: 'h2', createdAt: 1_700_000_050_000, source: 'cli:CI' });
  insertRow(f.sqlite, { id: 'a3', action: 'host.delete', targetId: 'h3', createdAt: 1_700_000_100_000, source: 'access' });
  insertRow(f.sqlite, { id: 'a4', action: 'host.update', targetId: 'h4', createdAt: 1_700_000_150_000, source: null });

  const all = await (await f.callAudit('/api/audit')).json() as any;
  assert.equal(all.limit, 200);
  assert.equal(all.pageSize, 200);
  assert.equal(all.offset, 0);
  assert.equal(all.total, 4);
  assert.equal(all.hasMore, false);
  assert.equal(all.nextOffset, null);
  assert.deepEqual(all.entries.map((entry: any) => entry.id), ['a4', 'a3', 'a2', 'a1']);
  assert.equal(all.entries[0].source, null);

  const single = await (await f.callAudit('/api/audit?action=host.update')).json() as any;
  assert.deepEqual(single.entries.map((entry: any) => entry.id), ['a4', 'a2']);
  assert.equal(single.total, 2);

  const multi = await (await f.callAudit('/api/audit?action=host.create,host.delete')).json() as any;
  assert.deepEqual(multi.entries.map((entry: any) => entry.id), ['a3', 'a1']);
  const repeated = await (await f.callAudit('/api/audit?action=host.create&action=host.delete&action=host.create')).json() as any;
  assert.deepEqual(repeated.entries.map((entry: any) => entry.id), ['a3', 'a1']);

  // 闭区间边界：from/to 精确命中边界行。
  const isoRange = await (await f.callAudit(
    '/api/audit?from=2023-11-14T22:13:20.000Z&to=2023-11-14T22:14:50.000Z',
  )).json() as any;
  assert.deepEqual(isoRange.entries.map((entry: any) => entry.id), ['a2', 'a1']);
  const epochRange = await (await f.callAudit('/api/audit?from=1700000050&to=1700000100')).json() as any;
  assert.deepEqual(epochRange.entries.map((entry: any) => entry.id), ['a3', 'a2']);
  const combined = await (await f.callAudit('/api/audit?action=host.update&from=1700000100&to=1700000150')).json() as any;
  assert.deepEqual(combined.entries.map((entry: any) => entry.id), ['a4']);

  for (const [query, pattern] of [
    ['action=host.unknown', /审计动作参数无效/],
    ['action=', /审计动作参数无效/],
    ['action=host.create,', /审计动作参数无效/],
    ['from=yesterday', /from 时间格式无效/],
    ['to=2023-11-14', /to 时间格式无效/],
    ['from=2024-01-02T00:00:00Z&to=2024-01-01T00:00:00Z', /开始时间不能晚于结束时间/],
    ['limit=0', /limit 必须/],
    ['limit=201', /limit 必须/],
    ['limit=abc', /limit 必须/],
    ['offset=-1', /offset 必须/],
    ['offset=abc', /offset 必须/],
  ] as const) {
    const response = await f.callAudit(`/api/audit?${query}`);
    assert.equal(response.status, 400, query);
    assert.match((await response.json() as { error: string }).error, pattern);
  }
  assert.equal((await f.callAudit('/api/audit', 'POST')).status, 405);
  assert.equal((await f.callAudit('/api/audit/other')).status, 404);
  assert.equal(typeof parseAuditFilters, 'function');
  assert.equal(typeof parseAuditPagination, 'function');
  assert.ok((AUDIT_ACTIONS as readonly string[]).includes('host.create'));
});

test('分页 limit/offset 边界：total、hasMore、nextOffset 与越界空页', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  for (let index = 1; index <= 5; index++) {
    insertRow(f.sqlite, { id: `p${index}`, action: 'host.update', targetId: `h${index}`, createdAt: index * 1000, source: 'web' });
  }
  const first = await (await f.callAudit('/api/audit?limit=2&offset=0')).json() as any;
  assert.deepEqual(first.entries.map((entry: any) => entry.id), ['p5', 'p4']);
  assert.equal(first.total, 5);
  assert.equal(first.pageSize, 2);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 2);

  const second = await (await f.callAudit(`/api/audit?limit=2&offset=${first.nextOffset}`)).json() as any;
  assert.deepEqual(second.entries.map((entry: any) => entry.id), ['p3', 'p2']);
  assert.equal(second.nextOffset, 4);

  const last = await (await f.callAudit('/api/audit?limit=2&offset=4')).json() as any;
  assert.deepEqual(last.entries.map((entry: any) => entry.id), ['p1']);
  assert.equal(last.hasMore, false);
  assert.equal(last.nextOffset, null);

  const beyond = await (await f.callAudit('/api/audit?limit=2&offset=10')).json() as any;
  assert.deepEqual(beyond.entries, []);
  assert.equal(beyond.total, 5);
  assert.equal(beyond.hasMore, false);

  const maxPage = await (await f.callAudit(`/api/audit?limit=${AUDIT_MAX_PAGE_SIZE}`)).json() as any;
  assert.equal(maxPage.pageSize, 200);
  assert.equal(maxPage.entries.length, 5);
});

test('旧记录无 source 列值时返回 null，页面与导出保持兼容', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  f.sqlite.prepare(`INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at)
    VALUES ('legacy', 'owner', 'auth.login', 'auth', 'github', ?)`).run(5000);
  await recordAudit(f.env, 'owner', 'host.create', 'host', 'new-host', 'web');
  const page = await (await f.callAudit('/api/audit')).json() as any;
  assert.deepEqual(page.entries.map((entry: any) => [entry.id, entry.source]), [
    [page.entries[0].id, 'web'], ['legacy', null],
  ]);
  const csv = await f.callAudit('/api/audit/export?format=csv');
  const text = await csv.text();
  assert.match(text, /legacy,5000,auth\.login,auth,github,\r\n/);
});

test('导出 JSON 与 CSV：复用筛选、正确响应头、CSV 转义与公式注入防护', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  insertRow(f.sqlite, { id: 'e1', action: 'host.update', targetId: '=1+1', createdAt: 1000, source: 'web' });
  insertRow(f.sqlite, { id: 'e2', action: 'host.update', targetId: 'a,b', createdAt: 2000, source: 'cli:CI' });
  insertRow(f.sqlite, { id: 'e3', action: 'host.delete', targetId: 'quote"here', createdAt: 3000, source: null });
  insertRow(f.sqlite, { id: 'e4', action: 'host.update', targetId: 'line\nbreak', createdAt: 4000, source: 'access' });
  insertRow(f.sqlite, { id: 'e5', action: 'host.update', targetId: '@cmd', createdAt: 5000, source: 'web' });

  const jsonResponse = await f.callAudit('/api/audit/export?format=json&action=host.update');
  assert.equal(jsonResponse.status, 200);
  assert.equal(jsonResponse.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.equal(jsonResponse.headers.get('Content-Disposition'), 'attachment; filename="edgessh-audit.json"');
  assert.equal(jsonResponse.headers.get('Cache-Control'), 'no-store');
  assert.equal(jsonResponse.headers.get('X-Content-Type-Options'), 'nosniff');
  const document = await jsonResponse.json() as any;
  assert.equal(document.retentionLimit, 200);
  assert.equal(document.count, 4);
  assert.deepEqual(document.entries.map((entry: any) => entry.id), ['e5', 'e4', 'e2', 'e1']);

  const csvResponse = await f.callAudit('/api/audit/export?format=csv&action=host.update');
  assert.equal(csvResponse.status, 200);
  assert.equal(csvResponse.headers.get('Content-Type'), 'text/csv; charset=utf-8');
  assert.equal(csvResponse.headers.get('Content-Disposition'), 'attachment; filename="edgessh-audit.csv"');
  const csv = await csvResponse.text();
  const lines = csv.split('\r\n');
  assert.equal(lines[0], AUDIT_CSV_HEADER.join(','));
  assert.ok(csv.includes("e1,1000,host.update,host,'=1+1,web"));
  assert.ok(csv.includes('e2,2000,host.update,host,"a,b",cli:CI'));
  assert.ok(csv.includes('"line\nbreak"'));
  assert.ok(csv.includes("'@cmd"));
  assert.equal(csv.includes('e3'), false);

  assert.equal(csvCell('=cmd'), "'=cmd");
  assert.equal(csvCell('+1'), "'+1");
  assert.equal(csvCell('-1'), "'-1");
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell('\ttext'), "'\ttext");
  assert.equal(csvCell('a"b'), '"a""b"');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell(null), '');
  assert.equal(auditCsv([]), `${AUDIT_CSV_HEADER.join(',')}\r\n`);

  const invalidFormat = await f.callAudit('/api/audit/export?format=xml');
  assert.equal(invalidFormat.status, 400);
  assert.match((await invalidFormat.json() as { error: string }).error, /导出格式/);
  const invalidFilter = await f.callAudit('/api/audit/export?format=csv&action=nope');
  assert.equal(invalidFilter.status, 400);
  assert.equal((await f.callAudit('/api/audit/export', 'POST')).status, 405);
});

test('保留窗口可配置：AUDIT_LIMIT 写入保留表并在读写时裁剪，触发器保持硬上限 1000', async (context) => {
  const configured = fixture({ AUDIT_LIMIT: '50' }); context.after(() => configured.sqlite.close());
  for (let index = 0; index < 60; index++) {
    await recordAudit(configured.env, 'owner', 'host.update', 'host', `h-${index}`, 'web');
  }
  // 首次同步前由触发器硬上限兜底，仍有 60 条；读取时同步为 50 并裁剪一次。
  assert.equal((configured.sqlite.prepare('SELECT COUNT(*) AS count FROM audit_log').get() as any).count, 60);
  const listed = await listAudit(configured.env, 'owner');
  assert.equal(listed.length, 50);
  assert.equal(listed[0].targetId, 'h-59');
  assert.equal(listed.at(-1).targetId, 'h-10');
  assert.equal((configured.sqlite.prepare('SELECT retention_limit FROM audit_retention WHERE account_id = ?').get('owner') as any).retention_limit, 50);
  // 之后写入由触发器按同步后的上限自动裁剪，应用层仍只执行单条 INSERT。
  for (let index = 60; index < 65; index++) {
    await recordAudit(configured.env, 'owner', 'host.update', 'host', `h-${index}`, 'web');
  }
  assert.equal((configured.sqlite.prepare('SELECT COUNT(*) AS count FROM audit_log').get() as any).count, 50);
  const latest = await listAudit(configured.env, 'owner');
  assert.equal(latest[0].targetId, 'h-64');
  assert.equal((await queryAudit(configured.env, 'owner', { limit: 10 })).total, 50);

  const raw = fixture(); context.after(() => raw.sqlite.close());
  for (let index = 0; index < 55; index++) {
    await recordAudit(raw.env, 'owner', 'host.update', 'host', `raw-${index}`, 'web');
  }
  assert.equal((raw.sqlite.prepare('SELECT COUNT(*) AS count FROM audit_log').get() as any).count, 55);
  assert.equal((await listAudit(raw.env, 'owner')).length, 55, '默认 200 窗口下 55 条全部保留');

  const capped = fixture({ AUDIT_LIMIT: '1000' }); context.after(() => capped.sqlite.close());
  for (let index = 0; index < 1005; index++) {
    await recordAudit(capped.env, 'owner', 'session.create', 'host', `cap-${index}`, 'web');
  }
  assert.equal((capped.sqlite.prepare('SELECT COUNT(*) AS count FROM audit_log').get() as any).count, 1000);
  const cappedPage = await queryAudit(capped.env, 'owner', { limit: 200 });
  assert.equal(cappedPage.total, 1000);
  assert.equal(cappedPage.entries[0].targetId, 'cap-1004');
  assert.equal(cappedPage.hasMore, true);
  assert.equal(cappedPage.nextOffset, 200);
});

test('recordAudit 每次写入仍只有一条 INSERT（含可配置窗口），不附加应用层 DELETE', async (context) => {
  const f = fixture({ AUDIT_LIMIT: '50' }); context.after(() => f.sqlite.close());
  const executed: string[] = [];
  const wrappedEnv = {
    ...f.env,
    DB: { prepare(sql: string) { executed.push(sql); return f.env.DB.prepare(sql); } },
  } as unknown as Env;
  for (let index = 0; index < 80; index++) {
    await recordAudit(wrappedEnv, 'owner', 'host.update', 'host', `h-${index}`, 'web');
  }
  // 每条审计：1 条 audit_log INSERT + 1 条条件出箱 INSERT ... SELECT ... WHERE EXISTS（无订阅时不写行）。
  const auditInserts = executed.filter((sql) => /audit_log/i.test(sql));
  assert.equal(auditInserts.length, 80);
  assert.equal(auditInserts.every((sql) => /^\s*INSERT INTO audit_log\b/i.test(sql)), true);
  const outboxInserts = executed.filter((sql) => /event_outbox/i.test(sql));
  assert.equal(outboxInserts.length, 80);
  assert.equal(outboxInserts.every((sql) => /^\s*INSERT OR IGNORE INTO event_outbox\b/i.test(sql)
    && /WHERE EXISTS \(SELECT 1 FROM event_subscriptions WHERE account_id = \? AND enabled = 1\)/.test(sql)), true);
  assert.equal(executed.some((sql) => /\bDELETE\b/i.test(sql)), false);
});

test('来源记录：Web Cookie 会话、CLI 令牌名称与 Access 来源分别写入审计', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const hostWeb = '11111111-1111-4111-8111-111111111111';
  const hostCli = '22222222-2222-4222-8222-222222222222';
  const hostAccess = '33333333-3333-4333-8333-333333333333';
  f.insertHost(hostWeb);
  f.insertHost(hostCli);
  f.insertHost(hostAccess);

  const cookie = await loginCookie(f.env);
  const webDelete = await worker.fetch(new Request(`${origin}/api/hosts/${hostWeb}`, {
    method: 'DELETE', headers: { Origin: origin, Cookie: cookie },
  }), f.env);
  assert.equal(webDelete.status, 200);

  const manage = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Ops CI',
    actions: ['manage'], hostIds: null, expiresInDays: 7,
  });
  const cliDelete = await worker.fetch(new Request(`${origin}/api/hosts/${hostCli}`, {
    method: 'DELETE', headers: { Origin: origin, Authorization: `Bearer ${manage.token}` },
  }), f.env);
  assert.equal(cliDelete.status, 200);

  const accessEnv = { ...f.env, AUTH_PROVIDER: 'cloudflare' } as Env;
  const accessResponse = await hostsRoute(new Request(`${origin}/api/hosts/${hostAccess}`, {
    method: 'DELETE', headers: { Origin: origin },
  }), accessEnv, 'owner', `/api/hosts/${hostAccess}`);
  assert.equal(accessResponse.status, 200);

  const entries = await listAudit(f.env, 'owner');
  assert.deepEqual(entries.map((entry: any) => [entry.action, entry.targetId, entry.source]), [
    ['host.delete', hostAccess, 'access'],
    ['host.delete', hostCli, 'cli:Ops CI'],
    ['host.delete', hostWeb, 'web'],
    ['auth.login', 'github', 'web'],
  ]);
  const serialized = JSON.stringify(entries);
  assert.equal(serialized.includes(manage.token), false);
  assert.equal(serialized.includes(cookie), false);
  assert.equal(serialized.includes('private-github-token'), false);
});

test('审计接口经受 Manage CLI 令牌访问时仍记录来源且不泄露敏感信息', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await recordAudit(f.env, 'owner', 'host.credentials.read', 'host', 'h1', 'web');
  const manage = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Auditor',
    actions: ['manage'], hostIds: null, expiresInDays: 7,
  });
  const response = await worker.fetch(new Request(`${origin}/api/audit?action=host.credentials.read`, {
    headers: { Authorization: `Bearer ${manage.token}` },
  }), f.env);
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.total, 1);
  assert.equal(body.entries[0].source, 'web');
  const exportResponse = await worker.fetch(new Request(`${origin}/api/audit/export?format=csv`, {
    headers: { Authorization: `Bearer ${manage.token}` },
  }), f.env);
  assert.equal(exportResponse.status, 200);
  assert.match(await exportResponse.text(), /host\.credentials\.read,host,h1,web/);
});
