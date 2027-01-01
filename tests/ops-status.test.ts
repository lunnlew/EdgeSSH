import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import { generateSSHCertificate } from './fixtures/ssh-certificates.ts';

// ops-status 模块间接依赖 cloudflare:sockets（hosts.ts -> host-status.ts），
// 与其他 cron/host-health 测试一致，经 esbuild 打包并用桩屏蔽真实套接字。
const bundle = await build({
  stdin: {
    contents: `export { loadOpsStatus, loadOpsStorage, opsStatusRoute, resetOpsStorageCache, OPS_STORAGE_CACHE_MS, OPS_STORAGE_D1_TABLE_ROW_CAP, OPS_STORAGE_R2_MAX_PAGES, OPS_STORAGE_R2_PAGE_SIZE } from './src/ops/ops-status.ts';`,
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
  loadOpsStatus, loadOpsStorage, opsStatusRoute, resetOpsStorageCache,
  OPS_STORAGE_CACHE_MS, OPS_STORAGE_D1_TABLE_ROW_CAP, OPS_STORAGE_R2_MAX_PAGES, OPS_STORAGE_R2_PAGE_SIZE,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const HOST_A = '11111111-1111-4111-8111-111111111111';
const HOST_B = '22222222-2222-4222-8222-222222222222';
const HOST_C = '33333333-3333-4333-8333-333333333333';
const ACCOUNT = 'owner';
const OTHER_ACCOUNT = 'other';
const encryptionKey = Buffer.alloc(32, 17).toString('base64');
const now = Date.UTC(2026, 0, 10, 12, 0, 0);
const nowSec = Math.floor(now / 1000);

const expiredCert = generateSSHCertificate('expired-cert', 'ed25519', {}, {
  validAfter: BigInt(nowSec - 3600), validBefore: BigInt(nowSec - 10),
}).certificate;
const expiringCert = generateSSHCertificate('expiring-cert', 'ed25519', {}, {
  validAfter: BigInt(nowSec - 3600), validBefore: BigInt(nowSec + 3 * 86_400),
}).certificate;
const validCert = generateSSHCertificate('valid-cert', 'ed25519', {}, {
  validAfter: BigInt(nowSec - 3600), validBefore: BigInt(nowSec + 60 * 86_400),
}).certificate;

const MIGRATIONS = [
  '0001_accounts.sql', '0005_keychain.sql', '0006_security_audit.sql', '0010_host_metadata.sql', '0016_metadata_index.sql',
  '0018a_cron.sql', '0018b_host_health.sql', '0021_batch_jobs.sql', '0023_scheduled_jobs.sql',
  '0024_scheduled_once_and_batch_scheduled_job.sql', '0026_host_certificates.sql', '0031_audit_details.sql',
];

interface HostSeed {
  id: string;
  accountId?: string;
  name?: string;
  group?: string;
  certificate?: string;
  jump?: { host: string; port: number; certificate?: string };
}

function hostMetadata(seed: HostSeed) {
  return {
    name: seed.name ?? `host-${seed.id}`,
    group: seed.group ?? 'test',
    host: '8.8.8.8',
    port: 22,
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

function mockR2Bucket(entries: Array<{ key: string; size: number }>) {
  let listCalls = 0;
  return {
    bucket: {
      async list(options: { prefix?: string; cursor?: string; limit?: number } = {}) {
        listCalls += 1;
        const prefix = options.prefix ?? '';
        const limit = options.limit ?? 1000;
        const filtered = entries.filter((entry) => entry.key.startsWith(prefix));
        const start = options.cursor ? Number(options.cursor) : 0;
        const page = filtered.slice(start, start + limit);
        const next = start + limit;
        const truncated = next < filtered.length;
        return {
          objects: page.map((entry) => ({ key: entry.key, size: entry.size })),
          truncated,
          ...(truncated ? { cursor: String(next) } : {}),
        };
      },
    },
    calls: () => listCalls,
  };
}

function fixture(overrides: Record<string, unknown> = {}) {
  resetOpsStorageCache();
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
  };
  return { sqlite, env };
}

function insertHost(sqlite: DatabaseSync, seed: HostSeed) {
  const accountId = seed.accountId ?? ACCOUNT;
  const metadata = hostMetadata(seed);
  sqlite.prepare(`INSERT INTO hosts(id, account_id, updated_at, name, group_name, host, port, username, auth_method, metadata_json, encrypted_payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    seed.id, accountId, 100, metadata.name, metadata.group, metadata.host, metadata.port,
    metadata.username, metadata.authMethod, JSON.stringify(metadata), 'cipher',
  );
  return { accountId, metadata };
}

function insertDaily(sqlite: DatabaseSync, hostId: string, day: string, delta: {
  samples?: number; online?: number; offline?: number; events?: number; offlineMs?: number;
}, accountId = ACCOUNT, updatedAt = now) {
  sqlite.prepare(`INSERT INTO host_health_daily
      (host_id, account_id, day, samples, online_samples, offline_samples, unknown_samples, offline_events, offline_ms, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`).run(
    hostId, accountId, day,
    delta.samples ?? 0, delta.online ?? 0, delta.offline ?? 0,
    delta.events ?? 0, delta.offlineMs ?? 0, updatedAt,
  );
}

function insertState(sqlite: DatabaseSync, hostId: string, status: string, checkedAt: number, accountId = ACCOUNT) {
  sqlite.prepare(`INSERT INTO host_health_state
      (host_id, account_id, status, consecutive_offline, offline_alerted, degraded_alerted, last_checked_at, updated_at)
    VALUES (?, ?, ?, 0, 0, 0, ?, ?)`).run(hostId, accountId, status, checkedAt, now);
}

function insertEvent(sqlite: DatabaseSync, id: string, hostId: string, startedAt: number, endedAt: number | null, samples = 1, detail: string | null = null, accountId = ACCOUNT) {
  sqlite.prepare(`INSERT INTO host_health_events
      (id, account_id, host_id, started_at, ended_at, duration_ms, samples, detail, updated_at)
    VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`).run(
    id, accountId, hostId, startedAt, endedAt, samples, detail, now,
  );
}

function insertOfflineStatus(sqlite: DatabaseSync, hostId: string, status: string, checkedAt: number, accountId = ACCOUNT) {
  sqlite.prepare(`INSERT INTO cron_host_status
      (host_id, account_id, status, consecutive_failures, last_checked_at, offline_since)
    VALUES (?, ?, ?, 3, ?, ?)`).run(hostId, accountId, status, checkedAt, status === 'offline' ? checkedAt - 60_000 : null);
}

function insertCronState(sqlite: DatabaseSync, task: string, lastRunAt: number, lastStatus: string) {
  sqlite.prepare('INSERT INTO cron_state(task, last_run_at, last_status, last_summary) VALUES (?, ?, ?, ?)')
    .run(task, lastRunAt, lastStatus, JSON.stringify({ checked: 1 }));
}

function insertScheduledJob(
  sqlite: DatabaseSync, id: string, name: string, hostIds: string[], lastRunAt: number | null,
  lastStatus: string | null, accountId = ACCOUNT, updatedAt = now - 60_000,
) {
  sqlite.prepare(`INSERT INTO scheduled_jobs
      (id, account_id, name, command_name, schedule_type, interval_minutes, enabled, host_ids, encrypted_payload,
       last_run_at, last_status, next_run_at, created_at, updated_at)
    VALUES (?, ?, ?, 'echo hi', 'interval', 15, 1, ?, 'cipher', ?, ?, NULL, ?, ?)`).run(
    id, accountId, name, JSON.stringify(hostIds), lastRunAt, lastStatus, updatedAt, updatedAt,
  );
}

function seedOwnerAccount(sqlite: DatabaseSync) {
  insertHost(sqlite, { id: HOST_A, name: 'web-prod', group: 'prod', certificate: expiredCert });
  insertHost(sqlite, { id: HOST_B, name: 'db-backup', group: 'backup', certificate: validCert });
  const today = new Date(now).toISOString().slice(0, 10);
  const twoDaysAgo = new Date(now - 2 * 86_400_000).toISOString().slice(0, 10);
  insertDaily(sqlite, HOST_A, today, { samples: 10, online: 9, offline: 1, events: 1, offlineMs: 300_000 });
  insertDaily(sqlite, HOST_A, twoDaysAgo, { samples: 10, online: 10 });
  insertDaily(sqlite, HOST_B, today, { samples: 5, online: 5 });
  insertState(sqlite, HOST_A, 'online', now - 60_000);
  insertState(sqlite, HOST_B, 'offline', now - 120_000);
  insertEvent(sqlite, 'e-ongoing', HOST_A, now - 3_600_000, null, 4, '连接超时');
  insertEvent(sqlite, 'e-ended', HOST_B, now - 2 * 86_400_000, now - 2 * 86_400_000 + 3_600_000, 2, '连接被拒绝');
  insertOfflineStatus(sqlite, HOST_B, 'offline', now - 60_000);
}

test('运维状态汇总：账号内主机在线率、离线事件、证书临期与巡检任务状态', async () => {
  const { sqlite, env } = fixture({ CRON_ENABLED: 'true' });
  seedOwnerAccount(sqlite);
  insertHost(sqlite, { id: HOST_C, accountId: OTHER_ACCOUNT, name: 'other-host', certificate: expiringCert });
  insertDaily(sqlite, HOST_C, new Date(now).toISOString().slice(0, 10), { samples: 100, online: 50, offline: 50 }, OTHER_ACCOUNT);
  insertState(sqlite, HOST_C, 'offline', now - 60_000, OTHER_ACCOUNT);
  insertEvent(sqlite, 'e-other', HOST_C, now - 3_600_000, null, 1, '连接超时', OTHER_ACCOUNT);
  insertOfflineStatus(sqlite, HOST_C, 'offline', now - 60_000, OTHER_ACCOUNT);
  for (const [task, status] of [['offline', 'ok'], ['cert', 'ok'], ['anomaly', 'ok'], ['cleanup', 'failed']] as const) {
    insertCronState(sqlite, task, now - 3_600_000, status);
  }

  const status = await loadOpsStatus(env, ACCOUNT, null, now);
  assert.equal(status.hostHealthEnabled, false);
  assert.equal(status.cronEnabled, true);

  assert.equal(status.hosts.length, 2);
  const [hostA, hostB] = status.hosts;
  assert.equal(hostA.id, HOST_A);
  assert.equal(hostA.name, 'web-prod');
  assert.equal(hostA.group, 'prod');
  // 9/10 在线 + 10/10 在线 -> 19/20 = 95%
  assert.equal(hostA.onlineRate, 95);
  assert.equal(hostA.samples, 20);
  assert.equal(hostA.offlineEvents, 1);
  assert.equal(hostA.offlineDurationMs, 300_000);
  assert.equal(hostA.status, 'online');
  assert.equal(hostA.lastCheckedAt, now - 60_000);
  assert.equal(hostB.onlineRate, 100);
  assert.equal(hostB.samples, 5);
  assert.equal(hostB.status, 'offline');

  assert.equal(status.offlineEvents.length, 2);
  const ongoing = status.offlineEvents.find((event: any) => event.id === 'e-ongoing');
  assert.equal(ongoing.hostName, 'web-prod');
  assert.equal(ongoing.ongoing, true);
  assert.equal(ongoing.detail, '连接超时');
  const ended = status.offlineEvents.find((event: any) => event.id === 'e-ended');
  assert.equal(ended.hostName, 'db-backup');
  assert.equal(ended.ongoing, false);
  assert.equal(ended.durationMs, 3_600_000);

  assert.deepEqual(status.certificates, {
    checked: 2, expiring: 0, expired: 1, invalid: 0,
    flagged: [{ id: HOST_A, name: 'web-prod', group: 'prod' }],
    hostCertificates: { checked: 0, expiring: 0, expired: 0, items: [] },
  });

  assert.deepEqual(status.cronTasks.map((task: any) => task.task), ['offline', 'cert', 'anomaly', 'cleanup']);
  const offlineTask = status.cronTasks[0];
  assert.equal(offlineTask.lastRunAt, now - 3_600_000);
  assert.equal(offlineTask.lastStatus, 'ok');
  assert.deepEqual(offlineTask.counts, { offline: 1, offlineCheckedAt: now - 60_000 });
  const certTask = status.cronTasks[1];
  assert.deepEqual(certTask.counts, {
    certChecked: 2, certExpiring: 0, certExpired: 1,
    hostCertChecked: 0, hostCertExpiring: 0, hostCertExpired: 0,
  });
  const cleanupTask = status.cronTasks[3];
  assert.equal(cleanupTask.lastStatus, 'failed');
  assert.equal(cleanupTask.counts, undefined);
  assert.equal(status.generatedAt, now);
});

test('账号隔离：另一账号只看到自己的主机、事件、证书与离线计数', async () => {
  const { sqlite, env } = fixture({ CRON_ENABLED: 'true' });
  seedOwnerAccount(sqlite);
  insertHost(sqlite, { id: HOST_C, accountId: OTHER_ACCOUNT, name: 'other-host', certificate: expiringCert });
  insertDaily(sqlite, HOST_C, new Date(now).toISOString().slice(0, 10), { samples: 100, online: 50, offline: 50 }, OTHER_ACCOUNT);
  insertState(sqlite, HOST_C, 'offline', now - 60_000, OTHER_ACCOUNT);
  insertEvent(sqlite, 'e-other', HOST_C, now - 3_600_000, null, 1, '连接超时', OTHER_ACCOUNT);
  insertOfflineStatus(sqlite, HOST_C, 'offline', now - 60_000, OTHER_ACCOUNT);

  const status = await loadOpsStatus(env, OTHER_ACCOUNT, null, now);
  assert.deepEqual(status.hosts.map((host: any) => host.id), [HOST_C]);
  assert.equal(status.hosts[0].onlineRate, 50);
  assert.equal(status.offlineEvents.length, 1);
  assert.equal(status.offlineEvents[0].hostId, HOST_C);
  assert.deepEqual(status.certificates, {
    checked: 1, expiring: 1, expired: 0, invalid: 0,
    flagged: [{ id: HOST_C, name: 'other-host', group: 'test' }],
    hostCertificates: { checked: 0, expiring: 0, expired: 0, items: [] },
  });
  assert.equal(status.cronTasks.find((task: any) => task.task === 'offline').counts.offline, 1);

  const ownerView = await loadOpsStatus(env, ACCOUNT, null, now);
  assert.equal(ownerView.hosts.some((host: any) => host.id === HOST_C), false);
  assert.equal(ownerView.offlineEvents.some((event: any) => event.hostId === HOST_C), false);
});

test('开关缺省为关闭，空数据返回空汇总且不崩溃', async () => {
  const { env } = fixture();
  // 空数据的完整响应结构：deepEqual 证明除白名单字段外不返回任何其他内容。
  assert.deepEqual(await loadOpsStatus(env, ACCOUNT, null, now), {
    hostHealthEnabled: false,
    cronEnabled: false,
    hosts: [],
    offlineEvents: [],
    certificates: {
      checked: 0, expiring: 0, expired: 0, invalid: 0, flagged: [],
      hostCertificates: { checked: 0, expiring: 0, expired: 0, items: [] },
    },
    cronTasks: [
      { task: 'offline', lastRunAt: null, lastStatus: null, counts: { offline: 0 } },
      { task: 'cert', lastRunAt: null, lastStatus: null, counts: {
        certChecked: 0, certExpiring: 0, certExpired: 0,
        hostCertChecked: 0, hostCertExpiring: 0, hostCertExpired: 0,
      } },
      { task: 'anomaly', lastRunAt: null, lastStatus: null },
      { task: 'cleanup', lastRunAt: null, lastStatus: null },
    ],
    scheduledTasks: [],
    storage: {
      d1: {
        approximate: true, truncated: false, rows: 0, estimatedBytes: 0,
        quotaBytes: 5 * 1024 * 1024 * 1024, ratio: 0, warning: false,
      },
      r2: {
        objects: 0, bytes: 0, truncated: false,
        buckets: [
          { bucket: 'RECORDINGS', configured: false, objects: 0, bytes: 0, truncated: false, unavailable: false },
          { bucket: 'BACKUPS', configured: false, objects: 0, bytes: 0, truncated: false, unavailable: false },
        ],
        quotaBytes: 10 * 1024 * 1024 * 1024, ratio: 0, warning: false,
      },
      warningRatio: 0.8,
      cached: false,
      cacheTtlMs: 60_000,
      measuredAt: now,
    },
    generatedAt: now,
  });
});

test('路由：仅 GET、CLI 令牌 read 动作、主机范围收窄且不泄漏敏感配置', async () => {
  const { sqlite, env } = fixture({ CRON_ENABLED: 'true', CRON_WEBHOOK_URL: 'https://hooks.example.com/secret-token' });
  seedOwnerAccount(sqlite);

  const ok = await opsStatusRoute(new Request(`https://ssh.example.com/api/ops/status`), env, ACCOUNT);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Cache-Control'), 'no-store');
  const body = await ok.json() as any;
  assert.equal(body.hosts.length, 2);
  // 白名单断言：响应只暴露汇总字段；CRON_WEBHOOK_URL 等配置不在其中。
  assert.deepEqual(Object.keys(body).sort(),
    ['certificates', 'cronEnabled', 'cronTasks', 'generatedAt', 'hostHealthEnabled', 'hosts', 'offlineEvents', 'scheduledTasks', 'storage']);
  assert.deepEqual(Object.keys(body.certificates).sort(), ['checked', 'expired', 'expiring', 'flagged', 'hostCertificates', 'invalid']);

  await assert.rejects(
    opsStatusRoute(new Request('https://ssh.example.com/api/ops/status', { method: 'POST' }), env, ACCOUNT),
    (error: any) => error.status === 405,
  );
  await assert.rejects(
    opsStatusRoute(new Request('https://ssh.example.com/api/ops/status'), env, ACCOUNT, {
      id: 'token-1', name: 'cli', actions: ['connect'], hostIds: null, expiresAt: now + 60_000, createdAt: now,
    }),
    (error: any) => error.status === 403,
  );

  const scoped = await opsStatusRoute(new Request('https://ssh.example.com/api/ops/status'), env, ACCOUNT, {
    id: 'token-1', name: 'cli', actions: ['read'], hostIds: [HOST_A], expiresAt: now + 60_000, createdAt: now,
  });
  assert.equal(scoped.status, 200);
  const scopedBody = await scoped.json() as any;
  assert.deepEqual(scopedBody.hosts.map((host: any) => host.id), [HOST_A]);
  assert.deepEqual(scopedBody.offlineEvents.map((event: any) => event.hostId), [HOST_A]);
  assert.deepEqual(scopedBody.certificates.flagged.map((host: any) => host.id), [HOST_A]);
});

test('定时任务状态段：包含派发轮次与任务最近状态/时间，跨账号与令牌主机范围不泄漏', async () => {
  const { sqlite, env } = fixture({ CRON_ENABLED: 'true' });
  seedOwnerAccount(sqlite);
  const jobMine = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const jobScopedOut = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const jobOther = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  insertScheduledJob(sqlite, jobMine, '我的巡检', [HOST_A], now - 10_000, 'ok', ACCOUNT, now - 10_000);
  insertScheduledJob(sqlite, jobScopedOut, '跨主机任务', [HOST_A, HOST_B], now - 20_000, 'refused', ACCOUNT, now - 20_000);
  insertScheduledJob(sqlite, jobOther, '别人家的任务', [HOST_C], now - 5_000, 'ok', OTHER_ACCOUNT, now - 5_000);
  insertCronState(sqlite, 'scheduled_exec', now - 30_000, 'ok');
  insertCronState(sqlite, `scheduled:${jobMine}`, now - 10_000, 'ok');
  insertCronState(sqlite, `scheduled:${jobScopedOut}`, now - 20_000, 'refused');
  insertCronState(sqlite, `scheduled:${jobOther}`, now - 5_000, 'ok');

  const status = await loadOpsStatus(env, ACCOUNT, null, now);
  assert.deepEqual(status.scheduledTasks.map((task: any) => task.task), [
    'scheduled_exec', `scheduled:${jobMine}`, `scheduled:${jobScopedOut}`,
  ]);
  assert.deepEqual(status.scheduledTasks[0], {
    task: 'scheduled_exec', jobId: null, name: '定时任务派发', lastRunAt: now - 30_000, lastStatus: 'ok',
  });
  assert.deepEqual(status.scheduledTasks[1], {
    task: `scheduled:${jobMine}`, jobId: jobMine, name: '我的巡检', lastRunAt: now - 10_000, lastStatus: 'ok',
  });
  assert.equal(status.scheduledTasks[2].lastStatus, 'refused');
  assert.equal(JSON.stringify(status).includes('别人家的任务'), false, '跨账号任务不泄漏');

  // 范围令牌只看到主机集完全落在范围内的定时任务。
  const scoped = await loadOpsStatus(env, ACCOUNT, [HOST_A], now);
  assert.deepEqual(scoped.scheduledTasks.map((task: any) => task.jobId), [null, jobMine]);
});

test('存储水位：D1 按账号行数估算、R2 按账号前缀计数、短缓存复用且不泄露对象名', async () => {
  const recordings = mockR2Bucket([
    { key: 'recordings/owner/rec1/000000.enc', size: 100 },
    { key: 'recordings/owner/rec1/000001.enc', size: 200 },
    { key: 'recordings/other/rec2/000000.enc', size: 999 },
    { key: 'misc/ignore.bin', size: 1 },
  ]);
  const backups = mockR2Bucket([
    { key: 'backups/owner/job1.json', size: 500 },
    { key: 'backups/other/job2.json', size: 777 },
  ]);
  const { sqlite, env } = fixture({ RECORDINGS: recordings.bucket, BACKUPS: backups.bucket });
  insertHost(sqlite, { id: HOST_A });
  const today = new Date(now).toISOString().slice(0, 10);
  insertDaily(sqlite, HOST_A, today, { samples: 1, online: 1 });
  insertState(sqlite, HOST_A, 'online', now);
  insertEvent(sqlite, 'e-storage', HOST_A, now, null);
  insertHost(sqlite, { id: HOST_B, accountId: OTHER_ACCOUNT });

  const first = await loadOpsStorage(env, ACCOUNT, now);
  assert.equal(first.d1.approximate, true);
  assert.equal(first.d1.truncated, false);
  assert.equal(first.d1.rows, 4);
  assert.equal(first.d1.estimatedBytes, 4096 + 512 + 1024 + 512);
  assert.equal(first.d1.quotaBytes, 5 * 1024 * 1024 * 1024);
  assert.equal(first.d1.warning, false);
  assert.equal(first.r2.objects, 3);
  assert.equal(first.r2.bytes, 800);
  assert.equal(first.r2.truncated, false);
  assert.equal(first.r2.warning, false);
  assert.deepEqual(first.r2.buckets, [
    { bucket: 'RECORDINGS', configured: true, objects: 2, bytes: 300, truncated: false, unavailable: false },
    { bucket: 'BACKUPS', configured: true, objects: 1, bytes: 500, truncated: false, unavailable: false },
  ]);
  assert.equal(first.cached, false);
  assert.equal(first.cacheTtlMs, 60_000);
  assert.equal(first.measuredAt, now);
  // 仅返回计数/字节数，不含对象名或前缀细节。
  const serialized = JSON.stringify(first);
  for (const secret of ['rec1', 'rec2', 'job1', 'job2', 'misc/ignore']) {
    assert.equal(serialized.includes(secret), false, '存储水位不应返回对象名');
  }

  // 缓存窗口内复用结果，不重复 list。
  const callsBefore = recordings.calls() + backups.calls();
  const cached = await loadOpsStorage(env, ACCOUNT, now + 5_000);
  assert.equal(cached.cached, true);
  assert.equal(cached.measuredAt, now);
  assert.equal(cached.d1.estimatedBytes, first.d1.estimatedBytes);
  assert.equal(recordings.calls() + backups.calls(), callsBefore);
  // 超过缓存窗口后重新采集。
  const refreshed = await loadOpsStorage(env, ACCOUNT, now + OPS_STORAGE_CACHE_MS);
  assert.equal(refreshed.cached, false);
  assert.equal(refreshed.measuredAt, now + OPS_STORAGE_CACHE_MS);
  assert.equal(recordings.calls() + backups.calls(), callsBefore + 2);

  // 另一账号只统计自己的 D1 行与 R2 前缀对象。
  const other = await loadOpsStorage(env, OTHER_ACCOUNT, now);
  assert.equal(other.d1.rows, 1);
  assert.equal(other.d1.estimatedBytes, 4096);
  assert.equal(other.r2.objects, 2);
  assert.equal(other.r2.bytes, 999 + 777);
  assert.deepEqual(other.r2.buckets.map((bucket: any) => bucket.objects), [1, 1]);
});

test('存储水位：D1 单表计数与 R2 分页达到上限时标注下界（至少）', async () => {
  const total = OPS_STORAGE_R2_MAX_PAGES * OPS_STORAGE_R2_PAGE_SIZE + 10;
  const recordings = mockR2Bucket(Array.from({ length: total }, (_, index) => ({
    key: `recordings/owner/r/${String(index).padStart(5, '0')}`, size: 2,
  })));
  const { sqlite, env } = fixture({ RECORDINGS: recordings.bucket });
  const insert = sqlite.prepare(
    'INSERT INTO audit_log(id, account_id, action, target_type, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  for (let index = 0; index < OPS_STORAGE_D1_TABLE_ROW_CAP + 5; index += 1) {
    insert.run(`audit-${index}`, ACCOUNT, 'session.create', 'host', now);
  }
  const storage = await loadOpsStorage(env, ACCOUNT, now);
  assert.equal(storage.d1.truncated, true);
  assert.equal(storage.d1.rows, OPS_STORAGE_D1_TABLE_ROW_CAP);
  assert.equal(storage.d1.estimatedBytes, OPS_STORAGE_D1_TABLE_ROW_CAP * 512);
  const rec = storage.r2.buckets.find((bucket: any) => bucket.bucket === 'RECORDINGS');
  assert.equal(rec.objects, OPS_STORAGE_R2_MAX_PAGES * OPS_STORAGE_R2_PAGE_SIZE);
  assert.equal(rec.bytes, OPS_STORAGE_R2_MAX_PAGES * OPS_STORAGE_R2_PAGE_SIZE * 2);
  assert.equal(rec.truncated, true);
  assert.equal(storage.r2.truncated, true);
  assert.equal(recordings.calls(), OPS_STORAGE_R2_MAX_PAGES);
});

test('存储水位：R2 用量达到配额 80% 阈值时告警', async () => {
  const backups = mockR2Bucket([{ key: 'backups/owner/big.json', size: 8 * 1024 * 1024 * 1024 }]);
  const { env } = fixture({ BACKUPS: backups.bucket });
  const storage = await loadOpsStorage(env, ACCOUNT, now);
  assert.equal(storage.r2.bytes, 8 * 1024 * 1024 * 1024);
  assert.equal(storage.r2.ratio, 0.8);
  assert.equal(storage.r2.warning, true);
  assert.equal(storage.warningRatio, 0.8);
});

test('存储水位：CLI 令牌主机范围不影响账号存储统计，跨账号隔离', async () => {
  const recordings = mockR2Bucket([
    { key: 'recordings/owner/rec/000000.enc', size: 100 },
    { key: 'recordings/other/rec/000000.enc', size: 900 },
  ]);
  const { sqlite, env } = fixture({ RECORDINGS: recordings.bucket });
  seedOwnerAccount(sqlite);
  insertHost(sqlite, { id: HOST_C, accountId: OTHER_ACCOUNT });
  const scoped = await opsStatusRoute(new Request('https://ssh.example.com/api/ops/status'), env, ACCOUNT, {
    id: 'token-1', name: 'cli', actions: ['read'], hostIds: [HOST_A], expiresAt: now + 60_000, createdAt: now,
  });
  const scopedBody = await scoped.json() as any;
  assert.equal(scopedBody.storage.r2.buckets.find((bucket: any) => bucket.bucket === 'RECORDINGS').bytes, 100);
  assert.equal(scopedBody.storage.d1.rows > 0, true);
  assert.equal(JSON.stringify(scopedBody).includes('recordings/other'), false);

  const otherResponse = await opsStatusRoute(new Request('https://ssh.example.com/api/ops/status'), env, OTHER_ACCOUNT);
  const otherBody = await otherResponse.json() as any;
  assert.equal(otherBody.storage.r2.bytes, 900);
  assert.equal(otherBody.storage.d1.rows, 1);
});

test('证书扫描覆盖主机与跳板机证书：临期/过期/无效计数', async () => {
  const { sqlite, env } = fixture();
  insertHost(sqlite, { id: HOST_A, name: 'expiring-host', certificate: expiringCert });
  insertHost(sqlite, { id: HOST_B, name: 'jump-host', certificate: validCert, jump: { host: '10.0.0.5', port: 22, certificate: expiredCert } });
  insertHost(sqlite, { id: HOST_C, name: 'invalid-host', certificate: 'not-an-ssh-certificate' });

  const status = await loadOpsStatus(env, ACCOUNT, null, now);
  assert.equal(status.certificates.checked, 3);
  assert.equal(status.certificates.expiring, 1);
  assert.equal(status.certificates.expired, 1);
  assert.equal(status.certificates.invalid, 1);
  const flaggedIds = status.certificates.flagged.map((host: any) => host.id).sort();
  assert.deepEqual(flaggedIds, [HOST_A, HOST_B]);
});
