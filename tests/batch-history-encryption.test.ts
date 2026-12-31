import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  BATCH_HISTORY_OUTPUT_BYTES, BATCH_HISTORY_TRUNCATION_MARKER, batchHistoryCsv, getBatchJobDetail,
  persistBatchJobHistory, purgeExpiredBatchJobs, queryBatchJobHistory, queryBatchJobHistoryForExport,
  truncateHistoryOutput, type BatchHistoryEnv,
} from '../src/accounts/batch-history.ts';
import { ciphertextHeader, clearCryptoKeyCache } from '../src/accounts/crypto.ts';
import type { BatchExecResponse } from '../src/shared/batch-contracts.ts';

const keyOld = Buffer.alloc(32, 7).toString('base64');
const keyNew = Buffer.alloc(32, 9).toString('base64');
const hostA = '11111111-1111-4111-8111-111111111111';
const hostB = '22222222-2222-4222-8222-222222222222';
const envelopePattern = /^v2\.[A-Za-z0-9_-]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/;

function fixture(envOverrides: Partial<BatchHistoryEnv> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = readdirSync(new URL('../migrations', import.meta.url))
    .filter((name) => name.endsWith('.sql')).sort();
  for (const name of migrations) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  const prepare = (sql: string) => {
    let params: any[] = [];
    const query = sqlite.prepare(sql);
    const statement: any = {
      sql,
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const baseEnv = {
    DB: { prepare, batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())) },
    ENCRYPTION_KEY: keyOld,
  } as unknown as BatchHistoryEnv;
  const env = { ...baseEnv, ...envOverrides } as BatchHistoryEnv;
  return { sqlite, env, baseEnv };
}

function hostResult(hostId: string, overrides: Record<string, unknown> = {}) {
  return {
    hostId,
    name: 'prod-web',
    ok: false,
    exitCode: 1,
    stdout: 'secret-output',
    stderr: 'secret-stderr',
    durationMs: 12,
    steps: [],
    skipped: [{ id: 'step-a', name: 'secret-step-name', reason: 'condition' }],
    error: 'secret-error',
    ...overrides,
  };
}

function batchResponse(results: any[], overrides: Partial<BatchExecResponse> = {}): BatchExecResponse {
  return { results, timedOut: false, durationMs: 20, ...overrides } as BatchExecResponse;
}

async function persist(
  env: BatchHistoryEnv, jobId: string, commandName: string, results: any[], now?: number,
): Promise<void> {
  await persistBatchJobHistory(env, {
    jobId,
    accountId: 'owner',
    source: 'command',
    commandName,
    response: batchResponse(results),
    retentionDays: 30,
    ...(now === undefined ? {} : { now }),
  });
}

test('S7 批量历史写入 D1 的敏感字段均为带版本/kid 的密文，列表/详情/导出/CSV 透明解密', async (context) => {
  clearCryptoKeyCache();
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  const jobId = crypto.randomUUID();
  await persist(f.env, jobId, 'echo SECRET-COMMAND', [
    hostResult(hostA),
    hostResult(hostB, { name: 'prod-db', stdout: '', stderr: 'db-secret-err', error: undefined, ok: true, exitCode: 0 }),
  ], now);

  const rawJob = f.sqlite.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(jobId) as any;
  assert.match(rawJob.command_name, envelopePattern);
  assert.equal(ciphertextHeader(rawJob.command_name)?.version, 'v2');
  assert.equal(rawJob.command_name.includes('SECRET-COMMAND'), false);
  const rawHosts = f.sqlite.prepare(
    'SELECT * FROM batch_job_hosts WHERE job_id = ? ORDER BY rowid',
  ).all(jobId) as any[];
  assert.equal(rawHosts.length, 2);
  for (const raw of rawHosts) {
    for (const column of ['host_name', 'stdout', 'stderr'] as const) {
      assert.match(raw[column], envelopePattern, `${column} 应为 v2 密文信封`);
      assert.notEqual(ciphertextHeader(raw[column]), null);
    }
    if (raw.error !== null) assert.match(raw.error, envelopePattern);
    if (raw.skipped !== null) assert.match(raw.skipped, envelopePattern);
  }
  assert.equal(rawHosts[0].host_name.includes('prod-web'), false);
  assert.equal(rawHosts[0].stdout.includes('secret-output'), false);
  assert.equal(rawHosts[0].stderr.includes('secret-stderr'), false);
  assert.equal(rawHosts[0].error.includes('secret-error'), false);
  assert.equal(rawHosts[0].skipped.includes('secret-step-name'), false);
  assert.equal(rawHosts[1].error, null, '空 error 仍为 NULL，不伪造密文');
  // 非敏感列保持既有语义（用于范围过滤、计数与排序）。
  assert.deepEqual([rawJob.source, rawJob.host_count, rawJob.ok_count, rawJob.failed_count], ['command', 2, 1, 1]);
  assert.deepEqual([rawHosts[0].host_id, rawHosts[0].ok, rawHosts[0].exit_code], [hostA, 0, 1]);

  // 列表：commandName 解密为明文；无 corrupted 标记。
  const page = await queryBatchJobHistory(f.env, 'owner', { limit: 20, offset: 0 });
  assert.equal(page.total, 1);
  assert.equal(page.jobs[0]!.jobId, jobId);
  assert.equal(page.jobs[0]!.commandName, 'echo SECRET-COMMAND');
  assert.equal(page.jobs[0]!.corrupted, undefined);

  // 详情：每主机字段（含 skipped）透明解密；空 stdout 往返为空字符串。
  const detail = await getBatchJobDetail(f.env, 'owner', jobId);
  assert.equal(detail.job.commandName, 'echo SECRET-COMMAND');
  assert.equal(detail.job.corrupted, undefined);
  assert.equal(detail.hosts.length, 2);
  assert.deepEqual(
    [detail.hosts[0]!.hostId, detail.hosts[0]!.name, detail.hosts[0]!.error, detail.hosts[0]!.stdout,
      detail.hosts[0]!.stderr, detail.hosts[0]!.corrupted],
    [hostA, 'prod-web', 'secret-error', 'secret-output', 'secret-stderr', undefined],
  );
  assert.deepEqual(detail.hosts[0]!.skipped, [{ id: 'step-a', name: 'secret-step-name', reason: 'condition' }]);
  assert.deepEqual(
    [detail.hosts[1]!.name, detail.hosts[1]!.stdout, detail.hosts[1]!.stderr, detail.hosts[1]!.error],
    ['prod-db', '', 'db-secret-err', null],
  );

  // 导出/CSV：透明解密后的 commandName 进入 CSV，不出现密文原文。
  const exported = await queryBatchJobHistoryForExport(f.env, 'owner');
  assert.equal(exported.length, 1);
  assert.equal(exported[0]!.commandName, 'echo SECRET-COMMAND');
  assert.equal(exported[0]!.corrupted, undefined);
  const csv = batchHistoryCsv(exported);
  assert.ok(csv.includes('echo SECRET-COMMAND'));
  assert.equal(csv.includes('v2.'), false);
});

test('S7 旧明文行按 legacy 兼容读取，可与新密文行混排并随保留期清理', async (context) => {
  clearCryptoKeyCache();
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  const legacyJobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const legacyExpires = now + 30 * 86_400_000;
  f.sqlite.prepare(
    `INSERT INTO batch_jobs(id, account_id, source, command_name, scheduled_job_id, host_count, ok_count, failed_count,
       skipped_count, timed_out, duration_ms, created_at, expires_at)
     VALUES (?, 'owner', 'command', ?, NULL, 1, 0, 1, 1, 0, 9, ?, ?)`,
  ).run(legacyJobId, 'legacy-command --flag', now - 1000, legacyExpires);
  f.sqlite.prepare(
    `INSERT INTO batch_job_hosts(job_id, account_id, host_id, host_name, ok, exit_code, duration_ms,
       error, stdout, stderr, truncated, skipped, timed_out, created_at)
     VALUES (?, 'owner', ?, ?, 0, 2, 9, ?, ?, ?, 0, ?, 0, ?)`,
  ).run(
    legacyJobId, hostA, 'legacy-host', 'legacy-error', 'legacy-stdout', 'legacy-stderr',
    JSON.stringify([{ id: 'legacy-step', name: '旧步骤', reason: 'condition' }]), now - 1000,
  );

  const newJobId = crypto.randomUUID();
  await persist(f.env, newJobId, 'new-encrypted-command', [hostResult(hostB)], now);
  // 关键：新行确实为密文，旧行保持明文，两者共存。
  const rawLegacy = f.sqlite.prepare('SELECT command_name FROM batch_jobs WHERE id = ?').get(legacyJobId) as any;
  const rawNew = f.sqlite.prepare('SELECT command_name FROM batch_jobs WHERE id = ?').get(newJobId) as any;
  assert.equal(rawLegacy.command_name, 'legacy-command --flag');
  assert.match(rawNew.command_name, envelopePattern);

  const page = await queryBatchJobHistory(f.env, 'owner', { limit: 20, offset: 0 });
  assert.equal(page.total, 2);
  const byId = new Map(page.jobs.map((job) => [job.jobId, job]));
  assert.equal(byId.get(legacyJobId)!.commandName, 'legacy-command --flag');
  assert.equal(byId.get(legacyJobId)!.corrupted, undefined);
  assert.equal(byId.get(newJobId)!.commandName, 'new-encrypted-command');
  assert.equal(byId.get(newJobId)!.corrupted, undefined);

  const legacyDetail = await getBatchJobDetail(f.env, 'owner', legacyJobId);
  assert.equal(legacyDetail.job.commandName, 'legacy-command --flag');
  assert.equal(legacyDetail.hosts[0]!.name, 'legacy-host');
  assert.equal(legacyDetail.hosts[0]!.error, 'legacy-error');
  assert.equal(legacyDetail.hosts[0]!.stdout, 'legacy-stdout');
  assert.equal(legacyDetail.hosts[0]!.stderr, 'legacy-stderr');
  assert.deepEqual(legacyDetail.hosts[0]!.skipped, [{ id: 'legacy-step', name: '旧步骤', reason: 'condition' }]);
  assert.equal(legacyDetail.hosts[0]!.corrupted, undefined);

  const csv = batchHistoryCsv(await queryBatchJobHistoryForExport(f.env, 'owner'));
  assert.ok(csv.includes('legacy-command --flag'));
  assert.ok(csv.includes('new-encrypted-command'));
  assert.equal(csv.includes('v2.'), false);

  // 保留期清理：过期任务（含新密文行与主机行）仍按既有 DELETE 路径删除。
  f.sqlite.prepare('UPDATE batch_jobs SET expires_at = ? WHERE id = ?').run(now - 1, newJobId);
  const purged = await purgeExpiredBatchJobs(f.env, now, 'owner');
  assert.equal(purged, 1);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS c FROM batch_jobs WHERE id = ?').get(newJobId) as any).c, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS c FROM batch_job_hosts WHERE job_id = ?').get(newJobId) as any).c, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS c FROM batch_jobs WHERE id = ?').get(legacyJobId) as any).c, 1);
});

test('S7 ENCRYPTION_KEYS 轮换：旧密文按 kid 解密，新写入使用新写密钥 kid', async (context) => {
  clearCryptoKeyCache();
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  const oldJobId = crypto.randomUUID();
  await persist(f.baseEnv, oldJobId, 'old-key-command', [hostResult(hostA)], now);
  const rawOld = f.sqlite.prepare('SELECT command_name FROM batch_jobs WHERE id = ?').get(oldJobId) as any;
  const oldHeader = ciphertextHeader(rawOld.command_name);
  assert.equal(oldHeader?.version, 'v2');

  // 轮换为 ENCRYPTION_KEYS（第一项新写密钥，第二项旧密钥仅解密）；移除单密钥 ENCRYPTION_KEY。
  const rotated = { ...f.baseEnv, ENCRYPTION_KEY: undefined, ENCRYPTION_KEYS: `k2:${keyNew},k1:${keyOld}` } as unknown as BatchHistoryEnv;
  const oldDetail = await getBatchJobDetail(rotated, 'owner', oldJobId);
  assert.equal(oldDetail.job.commandName, 'old-key-command');
  assert.equal(oldDetail.hosts[0]!.stdout, 'secret-output');
  assert.equal(oldDetail.job.corrupted, undefined);

  const newJobId = crypto.randomUUID();
  await persist(rotated, newJobId, 'new-key-command', [hostResult(hostB)], now + 1);
  const rawNew = f.sqlite.prepare('SELECT command_name FROM batch_jobs WHERE id = ?').get(newJobId) as any;
  assert.equal(ciphertextHeader(rawNew.command_name)?.version, 'v2');
  assert.ok(rawNew.command_name.startsWith('v2.k2.'), '新写入应使用第一项写密钥的显式 kid');

  const page = await queryBatchJobHistory(rotated, 'owner', { limit: 20, offset: 0 });
  const byId = new Map(page.jobs.map((job) => [job.jobId, job]));
  assert.equal(byId.get(oldJobId)!.commandName, 'old-key-command');
  assert.equal(byId.get(newJobId)!.commandName, 'new-key-command');

  // 旧密钥移除后：旧密文标记 corrupted（空值、不崩溃），新密文仍可读。
  const newOnly = { ...f.baseEnv, ENCRYPTION_KEY: undefined, ENCRYPTION_KEYS: `k2:${keyNew}` } as unknown as BatchHistoryEnv;
  const pageWithoutOld = await queryBatchJobHistory(newOnly, 'owner', { limit: 20, offset: 0 });
  const withoutOldById = new Map(pageWithoutOld.jobs.map((job) => [job.jobId, job]));
  assert.equal(withoutOldById.get(oldJobId)!.commandName, '');
  assert.equal(withoutOldById.get(oldJobId)!.corrupted, true);
  assert.equal(withoutOldById.get(newJobId)!.commandName, 'new-key-command');
  assert.equal(withoutOldById.get(newJobId)!.corrupted, undefined);
  const oldWithoutKey = await getBatchJobDetail(newOnly, 'owner', oldJobId);
  assert.equal(oldWithoutKey.job.corrupted, true);
  assert.equal(oldWithoutKey.hosts[0]!.corrupted, true);
  assert.equal(oldWithoutKey.hosts[0]!.stdout, '');
});

function tamperEnvelope(value: string): string {
  const parts = value.split('.');
  const body = parts[parts.length - 1]!;
  const replacement = body[Math.floor(body.length / 2)] === 'A' ? 'B' : 'A';
  parts[parts.length - 1] = body.slice(0, Math.floor(body.length / 2)) + replacement + body.slice(Math.floor(body.length / 2) + 1);
  return parts.join('.');
}

test('S7 篡改/损坏密文：按字段降级空值并标记 corrupted，不崩溃列表且日志不含明文', async (context) => {
  clearCryptoKeyCache();
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  const jobId = crypto.randomUUID();
  await persist(f.env, jobId, 'secret-command-for-tamper', [
    hostResult(hostA, { stdout: 'secret-stdout-A', stderr: 'secret-stderr-A' }),
    hostResult(hostB, { name: 'prod-db', stdout: 'secret-stdout-B', error: 'secret-error-B' }),
  ], now);
  const rawJob = f.sqlite.prepare('SELECT command_name FROM batch_jobs WHERE id = ?').get(jobId) as any;
  f.sqlite.prepare('UPDATE batch_jobs SET command_name = ? WHERE id = ?').run(tamperEnvelope(rawJob.command_name), jobId);
  const rawHosts = f.sqlite.prepare(
    'SELECT host_id, host_name, stdout, stderr, error FROM batch_job_hosts WHERE job_id = ? ORDER BY rowid',
  ).all(jobId) as any[];
  // 主机 A：篡改 stdout（GCM 校验失败），其余字段完好。
  f.sqlite.prepare('UPDATE batch_job_hosts SET stdout = ? WHERE job_id = ? AND host_id = ?')
    .run(tamperEnvelope(rawHosts[0].stdout), jobId, hostA);
  // 主机 B：截断 host_name 为畸形信封（缺少段），error 使用未知 kid。
  f.sqlite.prepare('UPDATE batch_job_hosts SET host_name = ?, error = ? WHERE job_id = ? AND host_id = ?')
    .run('v2.unknown-kid.truncated', 'v2.unknownkid.AAAA.BBBB', jobId, hostB);

  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  try {
    const page = await queryBatchJobHistory(f.env, 'owner', { limit: 20, offset: 0 });
    assert.equal(page.total, 1, '单条损坏不应导致列表失败或丢弃计数');
    assert.equal(page.jobs[0]!.jobId, jobId);
    assert.equal(page.jobs[0]!.commandName, '');
    assert.equal(page.jobs[0]!.corrupted, true);

    const detail = await getBatchJobDetail(f.env, 'owner', jobId);
    assert.equal(detail.job.commandName, '');
    assert.equal(detail.job.corrupted, true);
    assert.equal(detail.hosts.length, 2);
    // 主机 A：仅 stdout 降级为空，stderr 仍可解密。
    assert.equal(detail.hosts[0]!.stdout, '');
    assert.equal(detail.hosts[0]!.stderr, 'secret-stderr-A');
    assert.equal(detail.hosts[0]!.name, 'prod-web');
    assert.equal(detail.hosts[0]!.corrupted, true);
    // 主机 B：畸形 host_name 与未知 kid error 降级为空/null，stdout 仍可解密。
    assert.equal(detail.hosts[1]!.name, '');
    assert.equal(detail.hosts[1]!.error, null);
    assert.equal(detail.hosts[1]!.stdout, 'secret-stdout-B');
    assert.equal(detail.hosts[1]!.corrupted, true);

    const exported = await queryBatchJobHistoryForExport(f.env, 'owner');
    assert.equal(exported.length, 1);
    assert.equal(exported[0]!.commandName, '');
    assert.equal(exported[0]!.corrupted, true);
  } finally {
    console.error = originalError;
  }
  assert.ok(logged.length > 0, '解密失败应记录受控结构化日志');
  for (const line of logged) {
    assert.ok(!line.includes('secret-command-for-tamper'));
    assert.ok(!line.includes('secret-stdout'));
    assert.ok(!line.includes('secret-stderr'));
    assert.ok(!line.includes('secret-error'));
    assert.ok(!line.includes('prod-web'));
    assert.ok(line.includes('batch_history.decrypt_failed'));
  }
});

test('S7 截断与大小限制保持：先按 32 KiB 明文截断再加密，解密后保留截断标记', async (context) => {
  clearCryptoKeyCache();
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  const jobId = crypto.randomUUID();
  const stdout = 'x'.repeat(40 * 1024);
  const stderr = 'e'.repeat(33 * 1024);
  const longCommand = 'c'.repeat(300);
  await persist(f.env, jobId, longCommand, [
    hostResult(hostA, { name: 'n'.repeat(260), stdout, stderr }),
  ], now);

  const rawJob = f.sqlite.prepare('SELECT command_name FROM batch_jobs WHERE id = ?').get(jobId) as any;
  assert.match(rawJob.command_name, envelopePattern);
  assert.equal(rawJob.command_name.includes('ccc'), false);
  const rawHost = f.sqlite.prepare(
    'SELECT host_name, stdout, stderr, truncated FROM batch_job_hosts WHERE job_id = ?',
  ).get(jobId) as any;
  assert.equal(rawHost.truncated, 1);
  assert.match(rawHost.stdout, envelopePattern);
  assert.match(rawHost.stderr, envelopePattern);
  assert.equal(rawHost.stdout.includes('xxxx'), false);
  assert.equal(rawHost.stderr.includes('eeee'), false);

  const detail = await getBatchJobDetail(f.env, 'owner', jobId);
  assert.equal(detail.job.commandName.length, 200, 'command_name 仍按既有 200 字符上限清洗');
  assert.equal(detail.hosts[0]!.name.length, 200);
  assert.equal(detail.hosts[0]!.truncated, true);
  assert.ok(detail.hosts[0]!.stdout.endsWith(BATCH_HISTORY_TRUNCATION_MARKER));
  assert.ok(detail.hosts[0]!.stderr.endsWith(BATCH_HISTORY_TRUNCATION_MARKER));
  assert.ok(Buffer.byteLength(detail.hosts[0]!.stdout, 'utf8') <= BATCH_HISTORY_OUTPUT_BYTES + 64);
  assert.ok(Buffer.byteLength(detail.hosts[0]!.stderr, 'utf8') <= BATCH_HISTORY_OUTPUT_BYTES + 64);
  assert.equal(truncateHistoryOutput('short'), 'short');
});
