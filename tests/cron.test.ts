import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';
import { generateSSHCertificate } from './fixtures/ssh-certificates.ts';

const bundle = await build({
  stdin: {
    contents: `export { default as worker } from './src/worker.ts';
      export * from './src/observability/cron.ts';
      export { runScheduledDispatch } from './src/schedule/scheduled-cron.ts';
      export { encryptHost } from './src/accounts/crypto.ts';
      export { base64UrlEncode, base64UrlDecode, concatBytes, toBytes, utf8, decodeUtf8, parseVapidConfig, notifyWebPush } from './src/notifications/webpush.ts';`,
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
  worker, runCron, cronEnabled, cronTaskIntervalMs, authorizeCronRequest,
  runCertificateTask, runAnomalyTask, runCleanupTask,
  resolveWebhookType, buildWebhookPayload, buildCronNotification, sendWebhook, encryptHost,
  runScheduledDispatch, buildWebPushPayload,
  base64UrlEncode, base64UrlDecode, concatBytes, toBytes, utf8, decodeUtf8, notifyWebPush,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const encryptionKey = Buffer.alloc(32, 17).toString('base64');
const base = 1_800_000_000_000;
const baseSeconds = Math.floor(base / 1000);

const MIGRATIONS = [
  '0001_accounts.sql', '0003_snippets.sql', '0004_forward_rules.sql', '0005_keychain.sql',
  '0006_security_audit.sql', '0008_cli_auth_codes.sql',
  '0009_cli_tokens.sql', '0010_host_metadata.sql', '0011_rate_limits.sql', '0012_audit_retention.sql',
  '0013_cli_token_last_used.sql', '0014_revoked_sessions.sql', '0015_audit_source.sql',
  '0016_metadata_index.sql', '0017_step_up_uses.sql', '0018a_cron.sql', '0021_batch_jobs.sql',
  '0022_backup_jobs.sql', '0023_scheduled_jobs.sql', '0024_scheduled_once_and_batch_scheduled_job.sql',
  '0025_push_subscriptions.sql', '0026_host_certificates.sql', '0031_audit_details.sql', '0032_alert_channels.sql',
];

function fixture(overrides: Partial<Env> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of MIGRATIONS) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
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
    ENCRYPTION_KEY: encryptionKey,
    DB: { prepare, batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())) },
    ...overrides,
  } as unknown as Env;
  return { sqlite, env };
}

interface HostSeed {
  id: string;
  accountId?: string;
  name?: string;
  host?: string;
  port?: number;
  updatedAt?: number;
  certificate?: string;
  jump?: { host: string; port: number; certificate?: string };
}

function hostMetadata(seed: HostSeed) {
  return {
    name: seed.name ?? `host-${seed.id}`,
    group: 'test',
    host: seed.host ?? '8.8.8.8',
    port: seed.port ?? 22,
    username: 'root',
    authMethod: 'password',
    ...(seed.certificate ? { certificate: seed.certificate } : {}),
    initialCommand: '',
    termType: 'xterm-256color',
    encoding: 'utf-8',
    fingerprint: 'SHA256:test',
    location: null,
    sessionPlacement: 'auto',
    hasCredential: true,
    ...(seed.jump ? {
      jump: {
        host: seed.jump.host, port: seed.jump.port, username: 'jump', authMethod: 'publickey',
        ...(seed.jump.certificate ? { certificate: seed.jump.certificate } : {}),
        fingerprint: 'SHA256:jump', hasCredential: true,
      },
    } : {}),
  };
}

function insertHost(sqlite: DatabaseSync, seed: HostSeed) {
  const accountId = seed.accountId ?? 'owner';
  const metadata = hostMetadata(seed);
  sqlite.prepare(`INSERT INTO hosts(id, account_id, updated_at, name, group_name, host, port, username, auth_method, metadata_json, encrypted_payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    seed.id, accountId, seed.updatedAt ?? 100, metadata.name, metadata.group, metadata.host, metadata.port,
    metadata.username, metadata.authMethod, JSON.stringify(metadata), 'cipher',
  );
  return { accountId, metadata };
}

async function insertEncryptedIndexHost(sqlite: DatabaseSync, seed: HostSeed) {
  const accountId = seed.accountId ?? 'owner';
  const updatedAt = seed.updatedAt ?? 100;
  const metadata = hostMetadata(seed);
  sqlite.prepare(`INSERT INTO hosts(id, account_id, updated_at, name, group_name, host, port, username, auth_method, metadata_json, encrypted_payload)
    VALUES (?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?)`).run(seed.id, accountId, updatedAt, 'cipher');
  const index = {
    v: 1,
    hosts: { [seed.id]: { updatedAt, metadata, keychainRefs: [], locationCheckedAt: null } },
    keychain: {},
  };
  const encrypted = await encryptHost(index, encryptionKey, accountId, 'metadata-index:v1');
  sqlite.prepare(`INSERT INTO account_metadata_index(account_id, encrypted_payload, version, updated_at)
    VALUES (?, ?, 1, ?) ON CONFLICT(account_id) DO UPDATE SET encrypted_payload = excluded.encrypted_payload, version = version + 1`)
    .run(accountId, encrypted, updatedAt);
}

function insertRateLimit(
  sqlite: DatabaseSync, key: string, count: number, windowStart = base - 1000, expiresAt = windowStart + 60_000,
) {
  sqlite.prepare('INSERT OR REPLACE INTO rate_limits(key, window_start, count, expires_at) VALUES (?, ?, ?, ?)')
    .run(key, windowStart, count, expiresAt);
}

test('CRON_ENABLED 默认关闭且关闭时不访问 D1 或网络', async () => {
  assert.equal(cronEnabled({}), false);
  assert.equal(cronEnabled({ CRON_ENABLED: '' }), false);
  assert.equal(cronEnabled({ CRON_ENABLED: 'false' }), false);
  assert.equal(cronEnabled({ CRON_ENABLED: 'off' }), false);
  assert.equal(cronEnabled({ CRON_ENABLED: 'true' }), true);
  assert.equal(cronEnabled({ CRON_ENABLED: '1' }), true);
  let touched = 0;
  const env = {
    DB: { prepare() { touched += 1; throw new Error('DB must not be touched when disabled'); } },
  } as unknown as Env;
  const summary = await runCron(env, { cron: '0 * * * *', now: base });
  assert.equal(touched, 0);
  assert.equal(summary.enabled, false);
  assert.equal(summary.skipped, true);
  assert.equal(summary.reason, 'disabled');
  assert.equal(summary.notified, false);
  assert.equal(summary.notification.skipped, 'disabled');
  assert.deepEqual(summary.skippedTasks, ['offline', 'cert', 'anomaly', 'cleanup', 'backup']);
});

test('任务间隔默认小时/天级且可由配置覆盖', () => {
  assert.equal(cronTaskIntervalMs({} as Env, 'offline'), 60 * 60_000);
  assert.equal(cronTaskIntervalMs({} as Env, 'cert'), 1440 * 60_000);
  assert.equal(cronTaskIntervalMs({} as Env, 'anomaly'), 60 * 60_000);
  assert.equal(cronTaskIntervalMs({} as Env, 'cleanup'), 1440 * 60_000);
  assert.equal(cronTaskIntervalMs({} as Env, 'backup'), 1440 * 60_000);
  assert.equal(cronTaskIntervalMs({ CRON_BACKUP_INTERVAL_MINUTES: '360' } as Env, 'backup'), 360 * 60_000);
  assert.equal(cronTaskIntervalMs({ CRON_BACKUP_INTERVAL_MINUTES: 'abc' } as Env, 'backup'), 1440 * 60_000);
  assert.equal(cronTaskIntervalMs({ CRON_OFFLINE_INTERVAL_MINUTES: '15' } as Env, 'offline'), 15 * 60_000);
  assert.equal(cronTaskIntervalMs({ CRON_INTERVAL_MINUTES: '120' } as Env, 'offline'), 120 * 60_000);
  assert.equal(cronTaskIntervalMs({ CRON_INTERVAL_MINUTES: '120' } as Env, 'cert'), 120 * 60_000);
  // 非法值回退默认。
  assert.equal(cronTaskIntervalMs({ CRON_OFFLINE_INTERVAL_MINUTES: 'abc' } as Env, 'offline'), 60 * 60_000);
});

test('cron 路由校验触发来源：方法、cron 参数与共享密钥', async () => {
  const { env } = fixture({ CRON_ENABLED: 'false', CRON_SECRET: 'cron-shared-secret' });
  const call = (method: string, path: string, headers: Record<string, string> = {}) =>
    worker.fetch(new Request(`${origin}${path}`, { method, headers }), env);
  assert.equal((await call('GET', '/__cron?cron=hourly', { 'x-cron-secret': 'cron-shared-secret' })).status, 405);
  assert.equal((await call('POST', '/__cron', { 'x-cron-secret': 'cron-shared-secret' })).status, 400);
  assert.equal((await call('POST', '/__cron?cron=hourly')).status, 403);
  assert.equal((await call('POST', '/__cron?cron=hourly', { 'x-cron-secret': 'wrong' })).status, 403);
  const ok = await call('POST', '/__cron?cron=hourly', { 'x-cron-secret': 'cron-shared-secret' });
  assert.equal(ok.status, 200);
  const body = await ok.json() as any;
  assert.equal(body.ok, true);
  assert.equal(body.enabled, false);
  assert.equal(body.skipped, true);
  assert.equal(body.cron, 'hourly');
  // 未配置 CRON_SECRET 时即使带任意头也拒绝，避免把路由暴露为普通 HTTP 入口。
  const noSecret = fixture({ CRON_ENABLED: 'true' });
  const denied = await worker.fetch(new Request(`${origin}/__cron?cron=hourly`, {
    method: 'POST', headers: { 'x-cron-secret': 'anything' },
  }), noSecret.env);
  assert.equal(denied.status, 403);
  assert.equal(authorizeCronRequest(new Request(`${origin}/__cron?cron=x`, { headers: { 'x-cron-secret': 'a' } }), { CRON_SECRET: 'b' }), false);
});

test('scheduled handler 校验事件并在启用时执行任务写入状态', async () => {
  const { sqlite, env } = fixture({ CRON_ENABLED: 'true', CRON_SECRET: 'secret' });
  // 缺少 cron 的异常事件直接忽略。
  await worker.scheduled({ scheduledTime: base }, env);
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS total FROM cron_state').get() as any).total, 0);
  await worker.scheduled({ cron: '0 * * * *', scheduledTime: base }, env);
  const rows = sqlite.prepare('SELECT task, last_run_at, last_status FROM cron_state ORDER BY task').all() as any[];
  assert.deepEqual(rows.map((row) => row.task), ['anomaly', 'cert', 'cleanup', 'offline']);
  assert.ok(rows.every((row) => row.last_run_at === base && row.last_status === 'ok'));
});

test('cron 任务按配置间隔跳过未到期任务', async () => {
  const { env } = fixture({ CRON_ENABLED: 'true' });
  const first = await runCron(env, { cron: 'hourly', now: base });
  assert.equal(first.enabled, true);
  assert.deepEqual(Object.keys(first.tasks).sort(), ['anomaly', 'cert', 'cleanup', 'offline']);
  const second = await runCron(env, { cron: 'hourly', now: base });
  assert.deepEqual(second.tasks, {});
  assert.deepEqual([...second.skippedTasks].sort(), ['anomaly', 'backup', 'cert', 'cleanup', 'offline']);
  // 60 分钟后仅小时级任务到期，天级任务继续跳过。
  const third = await runCron(env, { cron: 'hourly', now: base + 61 * 60_000 });
  assert.deepEqual(Object.keys(third.tasks).sort(), ['anomaly', 'offline']);
  assert.deepEqual([...third.skippedTasks].sort(), ['backup', 'cert', 'cleanup']);
});

test('离线探测按连续失败阈值标记离线、批量写回并支持恢复', async () => {
  const { sqlite, env } = fixture({
    CRON_ENABLED: 'true', CRON_OFFLINE_THRESHOLD: '2', CRON_MAX_PROBES: '5',
  });
  insertHost(sqlite, { id: 'host-a', name: 'secret-host-a', host: '10.0.0.5', port: 22, jump: { host: '8.8.4.4', port: 2022 } });
  const targets: any[] = [];
  const probe = async (_env: Env, target: any) => {
    targets.push(target);
    return { status: 'offline', scope: target.scope, host: target.host, port: target.port, checkedAt: base, detail: '连接被拒绝' };
  };
  const first = await runCron(env, { now: base, probe });
  assert.deepEqual(first.offline, { checked: 1, online: 0, offline: 0, newlyOffline: 0, unknown: 0, hosts: [] });
  // 跳板机主机探测第一跳公网入口。
  assert.deepEqual(targets[0], { scope: 'gateway', host: '8.8.4.4', port: 2022 });
  let row = sqlite.prepare('SELECT status, consecutive_failures, offline_since FROM cron_host_status WHERE host_id = ?').get('host-a') as any;
  assert.equal(row.status, 'unverified');
  assert.equal(row.consecutive_failures, 1);
  assert.equal(row.offline_since, null);

  const secondNow = base + 61 * 60_000;
  const second = await runCron(env, { now: secondNow, probe });
  assert.equal(second.offline.offline, 1);
  assert.equal(second.offline.newlyOffline, 1);
  assert.equal(second.offline.hosts.length, 1);
  assert.match(second.offline.hosts[0], /^[a-f0-9]{16}$/);
  assert.equal(JSON.stringify(second).includes('secret-host-a'), false);
  assert.equal(JSON.stringify(second).includes('8.8.4.4'), false);
  row = sqlite.prepare('SELECT status, consecutive_failures, offline_since FROM cron_host_status WHERE host_id = ?').get('host-a') as any;
  assert.equal(row.status, 'offline');
  assert.equal(row.consecutive_failures, 2);
  assert.equal(row.offline_since, secondNow);

  const third = await runCron(env, { now: secondNow + 61 * 60_000, probe });
  assert.equal(third.offline.offline, 1);
  assert.equal(third.offline.newlyOffline, 0);

  const fourthNow = secondNow + 122 * 60_000;
  const fourth = await runCron(env, {
    now: fourthNow,
    probe: async (_env, target) => ({ status: 'online', scope: target.scope, host: target.host, port: target.port, checkedAt: fourthNow, latencyMs: 12 }),
  });
  assert.equal(fourth.offline.offline, 0);
  assert.equal(fourth.offline.online, 1);
  row = sqlite.prepare('SELECT status, consecutive_failures, offline_since FROM cron_host_status WHERE host_id = ?').get('host-a') as any;
  assert.equal(row.status, 'online');
  assert.equal(row.consecutive_failures, 0);
  assert.equal(row.offline_since, null);
});

test('离线探测每轮只检查最久未探测的有限主机并轮转', async () => {
  const { sqlite, env } = fixture({
    CRON_ENABLED: 'true', CRON_MAX_PROBES: '1', CRON_OFFLINE_THRESHOLD: '3',
  });
  insertHost(sqlite, { id: 'host-a', host: '8.8.8.8', port: 22 });
  insertHost(sqlite, { id: 'host-b', host: '1.1.1.1', port: 22 });
  const checked: string[] = [];
  const probe = async (_env: Env, target: any) => {
    checked.push(target.host);
    return { status: 'online', scope: target.scope, host: target.host, port: target.port, checkedAt: base };
  };
  await runCron(env, { now: base, probe });
  await runCron(env, { now: base + 61 * 60_000, probe });
  assert.deepEqual(checked, ['8.8.8.8', '1.1.1.1']);
});

test('证书临期汇总复用解析逻辑并读取加密元数据索引，输出脱敏主机哈希', async () => {
  const { sqlite, env } = fixture({ CRON_ENABLED: 'true' });
  const nowSec = BigInt(baseSeconds);
  const expiring = generateSSHCertificate('expiring', 'ed25519', {}, {
    validAfter: nowSec - 60n, validBefore: nowSec + 5n * 86_400n,
  }).certificate;
  const expired = generateSSHCertificate('expired', 'ed25519', {}, {
    validAfter: nowSec - 120n, validBefore: nowSec - 10n,
  }).certificate;
  const far = generateSSHCertificate('far', 'ed25519', {}, {
    validAfter: nowSec - 60n, validBefore: nowSec + 20n * 86_400n,
  }).certificate;
  insertHost(sqlite, { id: 'host-expiring', name: 'secret-host-expiring', host: '8.8.8.8', certificate: expiring });
  insertHost(sqlite, { id: 'host-expired', name: 'secret-host-expired', host: '1.1.1.1', jump: { host: '8.8.4.4', port: 2022, certificate: expired } });
  await insertEncryptedIndexHost(sqlite, { id: 'host-far', name: 'secret-host-far', host: '9.9.9.9', certificate: far });
  const summary = await runCertificateTask(env, base);
  assert.equal(summary.checked, 3);
  assert.equal(summary.expiring, 1);
  assert.equal(summary.expired, 1);
  assert.equal(summary.invalid, 0);
  assert.equal(summary.hosts.length, 2);
  for (const hash of summary.hosts) assert.match(hash, /^[a-f0-9]{16}$/);
  assert.equal(JSON.stringify(summary).includes('secret-host'), false);
  assert.equal(JSON.stringify(summary).includes('8.8.8.8'), false);
});

test('限流与登录异常按窗口聚合且不泄露 IP/账号键', async () => {
  const { sqlite, env } = fixture({ CRON_ENABLED: 'true', CRON_ANOMALY_WINDOW_MINUTES: '60' });
  insertRateLimit(sqlite, 'auth:ip:203.0.113.9', 25);
  insertRateLimit(sqlite, 'auth:ip:203.0.113.10', 5);
  insertRateLimit(sqlite, 'session:account:owner', 70);
  insertRateLimit(sqlite, 'unknown:ip:x', 999);
  // 窗口外的旧行不计入。
  insertRateLimit(sqlite, 'auth:ip:old', 99, base - 3 * 60 * 60_000, base - 2 * 60 * 60_000);
  sqlite.prepare(`INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run('a1', 'owner', 'auth.login', 'auth', 'github', base - 5000, 'web');
  sqlite.prepare(`INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run('a2', 'owner', 'auth.login', 'auth', 'github', base - 4000, 'web');
  sqlite.prepare(`INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run('a3', 'owner', 'auth.logout', 'auth', 'github', base - 3000, 'web');
  const summary = await runAnomalyTask(env, base);
  assert.equal(summary.windowMinutes, 60);
  assert.equal(summary.rateLimitWindows, 3);
  assert.equal(summary.exceededWindows, 2);
  assert.equal(summary.rejectedRequests, 15);
  assert.equal(summary.loginFailures, 5);
  assert.equal(summary.loginEvents, 2);
  assert.deepEqual(summary.byRule.auth, { windows: 2, exceededWindows: 1, rejectedRequests: 5 });
  assert.deepEqual(summary.byRule.session, { windows: 1, exceededWindows: 1, rejectedRequests: 10 });
  assert.equal(summary.byRule.unknown, undefined);
  assert.equal(JSON.stringify(summary).includes('203.0.113.9'), false);
  assert.equal(JSON.stringify(summary).includes('owner'), false);
});

test('过期数据清理删除各表过期行并保留有效行', async () => {
  const { sqlite, env } = fixture({ CRON_ENABLED: 'true', CRON_AUDIT_MAX_AGE_DAYS: '90' });
  insertHost(sqlite, { id: 'host-live', host: '8.8.8.8' });
  insertRateLimit(sqlite, 'expired', 1, base - 120_000, base - 1);
  insertRateLimit(sqlite, 'live', 1, base, base + 60_000);
  sqlite.prepare('INSERT INTO step_up_uses(jti, account_id, expires_at) VALUES (?, ?, ?)').run('old', 'owner', baseSeconds - 1);
  sqlite.prepare('INSERT INTO step_up_uses(jti, account_id, expires_at) VALUES (?, ?, ?)').run('live', 'owner', baseSeconds + 300);
  sqlite.prepare('INSERT INTO revoked_sessions(jti, account_id, expires_at, revoked_at) VALUES (?, ?, ?, ?)').run('old', 'owner', baseSeconds - 1, baseSeconds - 100);
  sqlite.prepare('INSERT INTO revoked_sessions(jti, account_id, expires_at, revoked_at) VALUES (?, ?, ?, ?)').run('live', 'owner', baseSeconds + 300, baseSeconds - 100);
  sqlite.prepare('INSERT INTO cli_auth_codes(code_hash, account_id, expires_at) VALUES (?, ?, ?)').run('old', 'owner', base - 1);
  sqlite.prepare('INSERT INTO cli_auth_codes(code_hash, account_id, expires_at) VALUES (?, ?, ?)').run('live', 'owner', base + 60_000);
  const insertToken = sqlite.prepare(`INSERT INTO cli_tokens(token_hash, id, account_id, username, name, actions, host_ids, auth_revision, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertToken.run('old', 't1', 'owner', 'admin', 'old', 'read', null, 1, base - 1, base - 1000);
  insertToken.run('live', 't2', 'owner', 'admin', 'live', 'read', null, 1, base + 86_400_000, base - 1000);
  const insertAudit = sqlite.prepare(`INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  insertAudit.run('audit-old', 'owner', 'auth.login', 'auth', 'github', base - 100 * 86_400_000, 'web');
  insertAudit.run('audit-live', 'owner', 'auth.login', 'auth', 'github', base - 1000, 'web');
  sqlite.prepare(`INSERT INTO cron_host_status(host_id, account_id, status, consecutive_failures, last_checked_at)
    VALUES ('orphan', 'owner', 'offline', 3, ?)`).run(base);
  sqlite.prepare(`INSERT INTO cron_host_status(host_id, account_id, status, consecutive_failures, last_checked_at)
    VALUES ('host-live', 'owner', 'online', 0, ?)`).run(base);
  const insertCertificate = sqlite.prepare(`INSERT INTO host_certificates
      (account_id, host_id, fingerprint, ca_fingerprint, key_type, cert_type, serial, valid_after, valid_before, observed_at, updated_at)
    VALUES ('owner', ?, 'SHA256:f', 'SHA256:ca', 'ssh-ed25519', 'ssh-ed25519-cert-v01@openssh.com', '1', '1', '2', ?, ?)`);
  insertCertificate.run('host-live', base, base);
  insertCertificate.run('host-orphan', base, base);
  insertCertificate.run('host-other-account', base, base);
  const summary = await runCleanupTask(env, base);
  assert.deepEqual(summary, {
    rateLimits: 1, stepUpUses: 1, revokedSessions: 1, cliAuthCodes: 1, cliTokens: 1, auditLog: 1,
    orphanHostStatus: 1, orphanHostCertificates: 2,
  });
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM rate_limits WHERE key = 'live'").get() as any).total, 1);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM step_up_uses WHERE jti = 'live'").get() as any).total, 1);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM revoked_sessions WHERE jti = 'live'").get() as any).total, 1);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM cli_auth_codes WHERE code_hash = 'live'").get() as any).total, 1);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM cli_tokens WHERE token_hash = 'live'").get() as any).total, 1);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM audit_log WHERE id = 'audit-live'").get() as any).total, 1);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM cron_host_status WHERE host_id = 'host-live'").get() as any).total, 1);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM host_certificates WHERE host_id = 'host-live' AND account_id = 'owner'").get() as any).total, 1);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM host_certificates").get() as any).total, 1);
});

test('webhook 类型推断、模板渲染与各平台载荷', async () => {
  assert.equal(resolveWebhookType({ CRON_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/x' } as any), 'feishu');
  assert.equal(resolveWebhookType({ CRON_WEBHOOK_URL: 'https://hooks.slack.com/services/x' } as any), 'slack');
  assert.equal(resolveWebhookType({ CRON_WEBHOOK_URL: 'https://discord.com/api/webhooks/x' } as any), 'discord');
  assert.equal(resolveWebhookType({ CRON_WEBHOOK_URL: 'https://api.telegram.org/botx/sendMessage' } as any), 'telegram');
  assert.equal(resolveWebhookType({ CRON_WEBHOOK_URL: 'https://hooks.example.com/x' } as any), 'generic');
  assert.equal(resolveWebhookType({ CRON_WEBHOOK_URL: 'https://hooks.example.com/x', CRON_WEBHOOK_TYPE: 'slack' } as any), 'slack');

  const notification = { title: 'EdgeSSH 定时巡检', text: '摘要', counts: { offline: 2 }, timestamp: base };
  assert.deepEqual(buildWebhookPayload('feishu', notification), { msg_type: 'text', content: { text: '摘要' } });
  assert.deepEqual(buildWebhookPayload('slack', notification), { text: '摘要' });
  assert.deepEqual(buildWebhookPayload('discord', notification), { content: '摘要' });
  assert.deepEqual(buildWebhookPayload('telegram', notification, '123'), { chat_id: '123', text: '摘要' });
  const generic = buildWebhookPayload('generic', notification);
  assert.equal(generic.source, 'edgessh');
  assert.equal(generic.event, 'cron.summary');
  assert.deepEqual(generic.counts, { offline: 2 });

  const summary = await runCron(fixture({ CRON_ENABLED: 'true' }).env, { now: base });
  const templated = buildCronNotification({
    CRON_WEBHOOK_TEMPLATE: '{{title}}|{{time}}|{{counts}}|{{body}}',
  } as any, { ...summary, hasAlerts: false }, base);
  assert.ok(templated.text.includes('EdgeSSH 定时巡检|'));
  assert.ok(templated.text.includes('"offline":0'));
  assert.ok(templated.text.includes('本次巡检未发现异常'));
});

test('webhook 发送成功、有限重试、失败静默与跳过条件', async () => {
  const notification = { title: 'EdgeSSH 定时巡检', text: '摘要内容', counts: { offline: 1 }, timestamp: base };
  const calls: Array<{ url: string; init: any }> = [];
  const okFetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  const env = {
    CRON_WEBHOOK_URL: 'https://hooks.example.com/cron', CRON_WEBHOOK_TYPE: 'generic', CRON_WEBHOOK_TOKEN: 'hook-token',
  } as unknown as Env;
  const sent = await sendWebhook(env, notification, { fetchImpl: okFetch });
  assert.equal(sent.sent, true);
  assert.equal(sent.attempts, 1);
  assert.equal(sent.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://hooks.example.com/cron');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer hook-token');
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.title, 'EdgeSSH 定时巡检');
  assert.deepEqual(payload.counts, { offline: 1 });

  // 失败两次后第三次成功。
  let attempts = 0;
  const flaky = (async () => {
    attempts += 1;
    if (attempts < 3) throw new Error('network down');
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  const retried = await sendWebhook({
    CRON_WEBHOOK_URL: 'https://hooks.example.com/cron', CRON_WEBHOOK_RETRIES: '2', CRON_WEBHOOK_RETRY_DELAY_MS: '0',
  } as unknown as Env, notification, { fetchImpl: flaky, sleep: async () => undefined });
  assert.equal(retried.sent, true);
  assert.equal(retried.attempts, 3);
  assert.equal(attempts, 3);

  // 持续失败不抛错，有限重试后返回 sent=false。
  let failingAttempts = 0;
  const failing = (async () => {
    failingAttempts += 1;
    return new Response('fail', { status: 500 });
  }) as typeof fetch;
  const failed = await sendWebhook({
    CRON_WEBHOOK_URL: 'https://hooks.example.com/cron', CRON_WEBHOOK_RETRIES: '1', CRON_WEBHOOK_RETRY_DELAY_MS: '0',
  } as unknown as Env, notification, { fetchImpl: failing, sleep: async () => undefined });
  assert.equal(failed.sent, false);
  assert.equal(failed.attempts, 2);
  assert.equal(failed.status, 500);
  assert.equal(failingAttempts, 2);

  // 跳过条件。
  assert.equal((await sendWebhook({} as Env, notification)).skipped, 'not_configured');
  assert.equal((await sendWebhook({ CRON_WEBHOOK_URL: 'http://insecure.example.com/hook' } as Env, notification)).skipped, 'insecure_url');
  assert.equal((await sendWebhook({ CRON_WEBHOOK_URL: 'not a url' } as Env, notification)).skipped, 'invalid_url');
  assert.equal((await sendWebhook({ CRON_WEBHOOK_URL: 'https://api.telegram.org/botx/sendMessage' } as Env, notification)).skipped, 'missing_chat_id');
});

test('runCron 汇总告警后发送 webhook；未配置 webhook 或无告警时不报错', async () => {
  const { sqlite, env } = fixture({
    CRON_ENABLED: 'true', CRON_WEBHOOK_URL: 'https://hooks.example.com/cron', CRON_WEBHOOK_TYPE: 'generic',
  });
  const calls: Array<{ url: string; body: any }> = [];
  const fetchImpl = (async (url: any, init: any) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;

  // 无告警：不发送 webhook。
  const quiet = await runCron(env, { now: base, fetchImpl, sleep: async () => undefined });
  assert.equal(quiet.hasAlerts, false);
  assert.equal(quiet.notified, false);
  assert.equal(quiet.notification.skipped, 'no_alerts');
  assert.equal(calls.length, 0);

  // 产生限流异常告警后发送摘要，且不包含 IP 键。
  const alertNow = base + 61 * 60_000;
  insertRateLimit(sqlite, 'auth:ip:203.0.113.9', 25, alertNow - 1000, alertNow + 60_000);
  const alert = await runCron(env, { now: alertNow, fetchImpl, sleep: async () => undefined });
  assert.equal(alert.hasAlerts, true);
  assert.equal(alert.notified, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.event, 'cron.summary');
  assert.equal(calls[0].body.counts.loginFailures, 5);
  assert.equal(JSON.stringify(calls[0].body).includes('203.0.113.9'), false);

  // 未配置 webhook 时静默跳过，不抛错。
  const noWebhook = fixture({ CRON_ENABLED: 'true' });
  insertRateLimit(noWebhook.sqlite, 'auth:ip:203.0.113.9', 25);
  const skipped = await runCron(noWebhook.env, { now: base });
  assert.equal(skipped.hasAlerts, true);
  assert.equal(skipped.notified, false);
  assert.equal(skipped.notification.skipped, 'not_configured');
});

test('可选 send_email 绑定作为通知补充', async () => {
  const { sqlite, env } = fixture({
    CRON_ENABLED: 'true', CRON_EMAIL_TO: 'admin@example.com', CRON_EMAIL_FROM: 'bot@example.com',
    EMAIL: { async send() { sentMessages += 1; } },
  });
  let sentMessages = 0;
  insertRateLimit(sqlite, 'session:account:owner', 70);
  const summary = await runCron(env, { now: base });
  assert.equal(summary.hasAlerts, true);
  assert.equal(summary.notified, true);
  assert.equal(summary.notification.email, true);
  assert.equal(sentMessages, 1);
});

async function generateVapidEnv() {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
  )) as CryptoKeyPair;
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return {
    VAPID_PUBLIC_KEY: base64UrlEncode(concatBytes(
      new Uint8Array([0x04]), base64UrlDecode(publicJwk.x!), base64UrlDecode(publicJwk.y!),
    )),
    VAPID_PRIVATE_KEY: privateJwk.d!,
    VAPID_SUBJECT: 'mailto:ops@example.com',
  };
}

interface TestSubscriber {
  p256dh: string;
  auth: string;
  publicRaw: Uint8Array;
  privateJwk: JsonWebKey;
}

async function createPushSubscriber(): Promise<TestSubscriber> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'],
  )) as CryptoKeyPair;
  const publicRaw = toBytes(await crypto.subtle.exportKey('raw', pair.publicKey));
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    p256dh: base64UrlEncode(publicRaw),
    auth: base64UrlEncode(auth),
    publicRaw,
    privateJwk,
  };
}

function insertPushRow(
  sqlite: DatabaseSync, id: string, endpoint: string, subscriber: TestSubscriber,
  accountId = 'owner', createdAt = base, lastSeenAt = base,
) {
  sqlite.prepare(
    `INSERT INTO push_subscriptions (id, account_id, endpoint, p256dh, auth, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, accountId, endpoint, subscriber.p256dh, subscriber.auth, createdAt, lastSeenAt);
}

async function decryptPushPayload(body: Uint8Array, subscriber: TestSubscriber): Promise<any> {
  assert.equal(body[20], 65);
  const salt = body.slice(0, 16);
  const senderPublic = body.slice(21, 86);
  const ciphertext = body.slice(86);
  const privateKey = await crypto.subtle.importKey(
    'jwk', subscriber.privateJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'],
  );
  const senderKey = await crypto.subtle.importKey(
    'raw', senderPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, [],
  );
  const ecdhSecret = toBytes(await crypto.subtle.deriveBits({ name: 'ECDH', public: senderKey }, privateKey, 256));
  const hmac = async (key: Uint8Array, data: Uint8Array) => {
    const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return toBytes(await crypto.subtle.sign('HMAC', cryptoKey, data));
  };
  const expand = async (prk: Uint8Array, info: Uint8Array, length: number) =>
    (await hmac(prk, concatBytes(info, new Uint8Array([1])))).slice(0, length);
  const prkKey = await hmac(base64UrlDecode(subscriber.auth), ecdhSecret);
  const ikm = await expand(prkKey, concatBytes(utf8('WebPush: info\0'), subscriber.publicRaw, senderPublic), 32);
  const prk = await hmac(salt, ikm);
  const cek = await expand(prk, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await expand(prk, utf8('Content-Encoding: nonce\0'), 12);
  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
  const record = toBytes(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, aesKey, ciphertext));
  assert.equal(record[record.length - 1], 0x02);
  return JSON.parse(decodeUtf8(record.slice(0, -1)));
}

test('Web Push 未配置 VAPID 时整体静默关闭：不查 D1、不发起请求', async (context) => {
  // 直接调用 notifyWebPush：DB 不可用也必须在读取前返回 not_configured。
  const silent = await notifyWebPush({
    DB: { prepare() { throw new Error('DB must not be touched'); } },
  } as any, { title: 'x' });
  assert.equal(silent.enabled, false);
  assert.equal(silent.skipped, 'not_configured');

  const { sqlite, env } = fixture({ CRON_ENABLED: 'true' });
  context.after(() => sqlite.close());
  const subscriber = await createPushSubscriber();
  insertPushRow(sqlite, 'sub-off', 'https://fcm.googleapis.com/fcm/send/off-not-config', subscriber);
  insertRateLimit(sqlite, 'auth:ip:203.0.113.9', 25);
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response('ok', { status: 201 });
  }) as typeof fetch;
  const summary = await runCron(env, { now: base, fetchImpl, sleep: async () => undefined });
  assert.equal(summary.hasAlerts, true);
  assert.equal(calls, 0);
  assert.equal(summary.notified, false);
  assert.equal(summary.notification.skipped, 'not_configured');
  assert.equal(summary.notification.push, undefined);
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS total FROM push_subscriptions').get() as any).total, 1);
});

test('Web Push 配置后随告警发送加密推送：载荷仅含主机哈希与计数，端点 410/404 有界清理', async (context) => {
  const vapid = await generateVapidEnv();
  const { sqlite, env } = fixture({
    CRON_ENABLED: 'true', CRON_OFFLINE_THRESHOLD: '1', CRON_MAX_PROBES: '5', ...vapid,
  });
  context.after(() => sqlite.close());
  insertHost(sqlite, { id: 'host-a', name: 'secret-host-a', host: '10.9.8.7', port: 22 });
  const subscriber = await createPushSubscriber();
  const endpoint = 'https://fcm.googleapis.com/fcm/send/alert-device-1';
  insertPushRow(sqlite, 'sub-1', endpoint, subscriber);
  const requests: Array<{ url: string; init: any }> = [];
  const fetchImpl = (async (url: any, init: any) => {
    requests.push({ url: String(url), init });
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  const probe = async (_env: Env, target: any) => ({
    status: 'offline', scope: target.scope, host: target.host, port: target.port, checkedAt: base,
  });
  const summary = await runCron(env, { now: base, probe, fetchImpl });
  assert.equal(summary.hasAlerts, true);
  assert.equal(summary.notified, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, endpoint);
  assert.equal(requests[0].init.method, 'POST');
  const headers = requests[0].init.headers as Record<string, string>;
  assert.equal(headers['Content-Encoding'], 'aes128gcm');
  assert.equal(headers.TTL, '86400');
  assert.equal(headers['Content-Type'], 'application/octet-stream');
  const authMatch = /^vapid t=([^,]+), k=(.+)$/.exec(headers.Authorization);
  assert.ok(authMatch);
  assert.equal(authMatch![2], vapid.VAPID_PUBLIC_KEY);
  const jwtParts = authMatch![1].split('.');
  assert.equal(jwtParts.length, 3);
  const jwtHeader = JSON.parse(decodeUtf8(base64UrlDecode(jwtParts[0])));
  const jwtPayload = JSON.parse(decodeUtf8(base64UrlDecode(jwtParts[1])));
  assert.deepEqual(jwtHeader, { typ: 'JWT', alg: 'ES256' });
  assert.equal(jwtPayload.aud, 'https://fcm.googleapis.com');
  assert.equal(jwtPayload.sub, 'mailto:ops@example.com');
  assert.ok(jwtPayload.exp <= Math.floor(base / 1000) + 24 * 3600);

  const body = requests[0].init.body as Uint8Array;
  const payload = await decryptPushPayload(body, subscriber);
  assert.equal(payload.source, 'edgessh');
  assert.equal(payload.event, 'cron.summary');
  assert.equal(payload.counts.offline, 1);
  assert.deepEqual(payload.hosts, summary.offline.hosts);
  assert.equal(payload.hosts.length, 1);
  assert.match(payload.hosts[0], /^[a-f0-9]{16}$/);
  assert.equal(payload.url, '/');
  const serialized = JSON.stringify(payload);
  for (const secret of ['secret-host-a', '10.9.8.7', 'root', 'password', 'host-a']) {
    assert.equal(serialized.includes(secret), false, `push payload leaked ${secret}`);
  }
  assert.deepEqual(summary.notification.push, {
    enabled: true, attempted: 1, sent: 1, failed: 0, removed: 0, gone: 0,
  });
  assert.equal(summary.notification.webhook, undefined);

  // 失效端点清理：7 条均返回 410/404，单轮最多删除 5 条，剩余 2 条下一轮清理。
  const cleanup = fixture({ CRON_ENABLED: 'true', ...vapid });
  context.after(() => cleanup.sqlite.close());
  for (let index = 0; index < 7; index++) {
    const item = await createPushSubscriber();
    insertPushRow(
      cleanup.sqlite, `gone-${index}`,
      `https://updates.push.services.mozilla.com/wpush/v2/gone-${index}`, item,
      'owner', base + index,
    );
  }
  insertRateLimit(cleanup.sqlite, 'auth:ip:203.0.113.9', 25, base - 1000, base + 60_000);
  let goneCalls = 0;
  const goneFetch = (async () => {
    const status = goneCalls % 2 === 0 ? 410 : 404;
    goneCalls += 1;
    return new Response(null, { status });
  }) as typeof fetch;
  const firstRun = await runCron(cleanup.env, { now: base, fetchImpl: goneFetch, sleep: async () => undefined });
  assert.equal(goneCalls, 7);
  assert.deepEqual(firstRun.notification.push, {
    enabled: true, attempted: 7, sent: 0, failed: 0, removed: 5, gone: 7,
  });
  assert.equal((cleanup.sqlite.prepare('SELECT COUNT(*) AS total FROM push_subscriptions').get() as any).total, 2);

  const secondNow = base + 61 * 60_000;
  insertRateLimit(cleanup.sqlite, 'auth:ip:203.0.113.10', 25, secondNow - 1000, secondNow + 60_000);
  const secondRun = await runCron(cleanup.env, { now: secondNow, fetchImpl: goneFetch, sleep: async () => undefined });
  assert.equal(goneCalls, 9);
  assert.deepEqual(secondRun.notification.push, {
    enabled: true, attempted: 2, sent: 0, failed: 0, removed: 2, gone: 2,
  });
  assert.equal((cleanup.sqlite.prepare('SELECT COUNT(*) AS total FROM push_subscriptions').get() as any).total, 0);
});

function backupBucket() {
  const objects = new Map<string, string>();
  const bucket = {
    objects,
    puts: 0,
    async put(key: string, body: string) { bucket.puts += 1; objects.set(key, body); return { key }; },
    async get(key: string) {
      const body = objects.get(key);
      return body === undefined ? null : { async text() { return body; } };
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
  };
  return bucket;
}

async function insertBackupHost(sqlite: DatabaseSync, id: string, accountId = 'owner') {
  const encrypted = await encryptHost({
    name: `host-${id}`, group: 'test', host: '10.0.0.5', port: 22, username: 'root', authMethod: 'password',
    password: 'host-password-secret', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
    fingerprint: '', location: null, sessionPlacement: 'auto',
  }, encryptionKey, accountId, id);
  sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(id, accountId, encrypted, 100);
}

// 备份用例统一注入探测替身，避免单元测试发起真实 TCP 连接。
const noProbe = async (_env: Env, target: any) => ({
  status: 'unknown' as const, scope: target.scope, host: target.host, port: target.port, checkedAt: base,
});

test('云端备份任务默认关闭：跳过且不写 D1/存储', async () => {
  const bucket = backupBucket();
  const { sqlite, env } = fixture({ CRON_ENABLED: 'true', BACKUPS: bucket as unknown as Env['BACKUPS'] });
  await insertBackupHost(sqlite, 'host-backup');
  const summary = await runCron(env, { cron: 'hourly', now: base, probe: noProbe });
  assert.ok(summary.skippedTasks.includes('backup'));
  assert.equal(summary.tasks.backup, undefined);
  assert.deepEqual(summary.backup, { accounts: 0, created: 0, failed: 0, deleted: 0, sizeBytes: 0 });
  assert.equal(bucket.puts, 0);
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS total FROM backup_jobs').get() as any).total, 0);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM cron_state WHERE task = 'backup'").get() as any).total, 0);
});

test('云端备份任务未绑定 R2 时跳过且不写 backup_jobs', async () => {
  const { sqlite, env } = fixture({ CRON_ENABLED: 'true', CRON_BACKUP_ENABLED: 'true' });
  await insertBackupHost(sqlite, 'host-backup');
  const summary = await runCron(env, { cron: 'hourly', now: base, probe: noProbe });
  assert.ok(summary.skippedTasks.includes('backup'));
  assert.equal(summary.tasks.backup, undefined);
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS total FROM backup_jobs').get() as any).total, 0);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM cron_state WHERE task = 'backup'").get() as any).total, 0);
});

test('云端备份任务启用后按间隔快照并写 backup_jobs 与 cron_state', async () => {
  const bucket = backupBucket();
  const { sqlite, env } = fixture({
    CRON_ENABLED: 'true', CRON_BACKUP_ENABLED: 'true', CRON_BACKUP_INTERVAL_MINUTES: '60',
    BACKUPS: bucket as unknown as Env['BACKUPS'],
  });
  await insertBackupHost(sqlite, 'host-backup');
  const first = await runCron(env, { cron: 'hourly', now: base, probe: noProbe });
  assert.equal(first.tasks.backup.status, 'ok');
  assert.equal(first.backup.accounts, 1);
  assert.equal(first.backup.created, 1);
  assert.equal(first.backup.failed, 0);
  assert.ok(first.backup.sizeBytes > 0);
  assert.equal(bucket.puts, 1);
  const row = sqlite.prepare('SELECT * FROM backup_jobs').get() as any;
  assert.equal(row.status, 'ok');
  assert.equal(row.trigger_type, 'cron');
  assert.equal(row.host_count, 1);
  assert.equal(row.keychain_count, 0);
  const state = sqlite.prepare("SELECT * FROM cron_state WHERE task = 'backup'").get() as any;
  assert.equal(state.last_status, 'ok');
  assert.equal(state.last_run_at, base);

  // 未到期：不重复快照。
  const second = await runCron(env, { cron: 'hourly', now: base + 30 * 60_000, probe: noProbe });
  assert.ok(second.skippedTasks.includes('backup'));
  assert.equal(bucket.puts, 1);

  // 到期后再次快照；保留份数默认 7，两份都保留。
  const third = await runCron(env, { cron: 'hourly', now: base + 61 * 60_000, probe: noProbe });
  assert.equal(third.backup.created, 1);
  assert.equal(bucket.puts, 2);
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS total FROM backup_jobs').get() as any).total, 2);
});

test('只开启备份时告警巡检保持跳过', async () => {
  const bucket = backupBucket();
  const { sqlite, env } = fixture({
    CRON_ENABLED: 'false', CRON_BACKUP_ENABLED: 'true', BACKUPS: bucket as unknown as Env['BACKUPS'],
  });
  await insertBackupHost(sqlite, 'host-backup');
  const summary = await runCron(env, { cron: 'hourly', now: base, probe: noProbe });
  assert.equal(summary.enabled, false);
  assert.deepEqual(Object.keys(summary.tasks), ['backup']);
  assert.deepEqual([...summary.skippedTasks].sort(), ['anomaly', 'cert', 'cleanup', 'offline']);
  assert.equal(summary.backup.created, 1);
  assert.equal(summary.notified, false);
  const state = sqlite.prepare('SELECT task FROM cron_state ORDER BY task').all() as any[];
  assert.deepEqual(state.map((row) => row.task), ['backup']);
});

// ---------------------------------------------------------------- 定时批量执行（C3）派发

test('C3 定时任务派发：开关默认关闭、到期读取与配额、轮次状态写入', async () => {
  const { sqlite, env } = fixture({ CRON_SCHEDULED_ENABLED: 'true' });
  sqlite.prepare(
    `INSERT INTO scheduled_jobs(id, account_id, name, command_name, schedule_type, interval_minutes,
       enabled, host_ids, encrypted_payload, next_run_at, created_at, updated_at)
     VALUES (?, 'owner', ?, 'echo hi', 'interval', ?, 1, '[]', 'v1.x.y', ?, ?, ?)`,
  ).run('job-due', '到期任务', 15, base - 1000, base, base);
  sqlite.prepare(
    `INSERT INTO scheduled_jobs(id, account_id, name, command_name, schedule_type, interval_minutes,
       enabled, host_ids, encrypted_payload, next_run_at, created_at, updated_at)
     VALUES (?, 'owner', ?, 'echo hi', 'interval', ?, 1, '[]', 'v1.x.y', ?, ?, ?)`,
  ).run('job-future', '未来任务', 15, base + 3_600_000, base, base);
  sqlite.prepare(
    `INSERT INTO scheduled_jobs(id, account_id, name, command_name, schedule_type, interval_minutes,
       enabled, host_ids, encrypted_payload, next_run_at, created_at, updated_at)
     VALUES (?, 'owner', ?, 'echo hi', 'interval', ?, 0, '[]', 'v1.x.y', ?, ?, ?)`,
  ).run('job-off', '停用任务', 15, base - 1000, base, base);

  // 关闭开关：不读 D1、不投递。
  const off = await runScheduledDispatch({ ...env, CRON_SCHEDULED_ENABLED: 'false' } as Env, { now: base });
  assert.equal(off.skipped, true);
  assert.equal(off.due, 0);

  // 未绑定调度 DO 时同样跳过。
  const noNamespace = await runScheduledDispatch({ ...env, SCHEDULED_JOBS: undefined } as Env, { now: base });
  assert.equal(noNamespace.skipped, true);

  // 正常派发：只投递到期且启用的任务，写入 scheduled_exec 轮次状态。
  const triggers: Array<{ jobId: string; accountId: string; scheduledFor: number }> = [];
  const dispatchEnv = {
    ...env,
    SCHEDULED_JOBS: {
      idFromName: (name: string) => name,
      get(id: string) {
        return {
          async fetch(request: Request) {
            const body = await request.json() as { jobId: string; accountId: string; scheduledFor: number };
            triggers.push(body);
            return Response.json({ queued: true });
          },
        };
      },
    },
  } as unknown as Env;
  const result = await runScheduledDispatch(dispatchEnv, { now: base });
  assert.equal(result.enabled, true);
  assert.equal(result.due, 1);
  assert.equal(result.dispatched, 1);
  assert.equal(result.accepted, 1);
  assert.deepEqual(triggers, [{ jobId: 'job-due', accountId: 'owner', scheduledFor: base }]);
  const state = sqlite.prepare("SELECT last_status, last_summary FROM cron_state WHERE task = 'scheduled_exec'").get() as any;
  assert.equal(state.last_status, 'ok');
  assert.equal(JSON.parse(state.last_summary).due, 1);

  // 配额上限：到期任务多于配额时只投递配额内条数。
  sqlite.prepare('DELETE FROM cron_state WHERE task = ?').run('scheduled_exec');
  for (let index = 0; index < 3; index++) {
    sqlite.prepare(
      `INSERT INTO scheduled_jobs(id, account_id, name, command_name, schedule_type, interval_minutes,
         enabled, host_ids, encrypted_payload, next_run_at, created_at, updated_at)
       VALUES (?, 'owner', ?, 'echo hi', 'interval', ?, 1, '[]', 'v1.x.y', ?, ?, ?)`,
    ).run(`job-quota-${index}`, `配额${index}`, 15, base - 2000 - index, base, base);
  }
  const limited = await runScheduledDispatch({ ...dispatchEnv, CRON_SCHEDULED_MAX_DISPATCH: '2' } as Env, { now: base });
  assert.equal(limited.due, 2);
  assert.equal(limited.dispatched, 2);
  const quotaState = sqlite.prepare("SELECT last_summary FROM cron_state WHERE task = 'scheduled_exec'").get() as any;
  assert.equal(JSON.parse(quotaState.last_summary).dispatched, 2);
});

test('C3 定时任务派发：投递失败计数并记录失败轮次', async () => {
  const { sqlite, env } = fixture({ CRON_SCHEDULED_ENABLED: 'true' });
  sqlite.prepare(
    `INSERT INTO scheduled_jobs(id, account_id, name, command_name, schedule_type, interval_minutes,
       enabled, host_ids, encrypted_payload, next_run_at, created_at, updated_at)
     VALUES (?, 'owner', ?, 'echo hi', 'interval', ?, 1, '[]', 'v1.x.y', ?, ?, ?)`,
  ).run('job-fail', '失败任务', 15, base - 1000, base, base);
  const failingEnv = {
    ...env,
    SCHEDULED_JOBS: {
      idFromName: (name: string) => name,
      get() { throw new Error('do unavailable'); },
    },
  } as unknown as Env;
  const result = await runScheduledDispatch(failingEnv, { now: base });
  assert.equal(result.due, 1);
  assert.equal(result.dispatched, 0);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.errors, ['job-fail']);
  const state = sqlite.prepare("SELECT last_status FROM cron_state WHERE task = 'scheduled_exec'").get() as any;
  assert.equal(state.last_status, 'failed');
});
