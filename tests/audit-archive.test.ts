import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

import {
  AUDIT_ARCHIVE_DEFAULT_BATCH_SIZE, auditArchiveConfig, auditArchiveBucket, auditArchiveObjectKey,
  decryptAuditArchiveBody, encryptAuditArchiveRows, listAuditArchives, parseAuditArchiveEnvelope,
  pruneAuditArchives, readAuditArchive, runAuditArchiveForAccount, runAuditArchiveTask,
} from '../src/accounts/audit-archive.ts';
import { auditRetentionLimit } from '../src/accounts/audit-limits.ts';
import {
  GENESIS_HASH, resetAuditChainFallbackForTests, verifyAuditChain,
} from '../src/accounts/audit-chain.ts';
import { recordAudit, recordAuditBatch, auditRoute } from '../src/accounts/audit.ts';
import { createCliToken } from '../src/accounts/cli-tokens.ts';
import { apiFailure } from '../src/accounts/http.ts';

const bundle = await build({
  stdin: {
    contents: `export { default as worker } from './src/worker.ts';
      export { runCron } from './src/observability/cron.ts';`,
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
const { worker, runCron } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const keyA = Buffer.alloc(32, 21).toString('base64');
const keyB = Buffer.alloc(32, 22).toString('base64');
const origin = 'https://ssh.example.com';

function fixture(overrides: Partial<Env> = {}) {
  resetAuditChainFallbackForTests();
  const sqlite = new DatabaseSync(':memory:');
  const migrations = readdirSync(new URL('../migrations', import.meta.url))
    .filter((name) => name.endsWith('.sql'))
    .sort();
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
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-secret', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: { prepare, batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())) },
    ...overrides,
  } as unknown as Env;
  return { sqlite, env, prepare };
}

class FakeR2 {
  readonly objects = new Map<string, string>();
  readonly deletes: Array<string | string[]> = [];
  readonly puts: string[] = [];
  failNextPut = false;
  failNextDelete = false;

  async put(key: string, body: string) {
    if (this.failNextPut) { this.failNextPut = false; throw new Error('R2 put failed'); }
    this.puts.push(key);
    this.objects.set(key, body);
    return { key };
  }

  async get(key: string) {
    const body = this.objects.get(key);
    return body === undefined ? null : { async text() { return body; } };
  }

  async delete(keys: string | string[]) {
    if (this.failNextDelete) { this.failNextDelete = false; throw new Error('R2 delete failed'); }
    this.deletes.push(keys);
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
}

function chainedCount(sqlite: DatabaseSync): number {
  return Number((sqlite.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE seq IS NOT NULL').get() as any).count);
}

function minSeq(sqlite: DatabaseSync): number | null {
  const row = sqlite.prepare('SELECT MIN(seq) AS min FROM audit_log WHERE seq IS NOT NULL').get() as any;
  return row.min === null ? null : Number(row.min);
}

async function seed(env: Env, count: number): Promise<void> {
  for (let index = 0; index < count; index++) {
    await recordAudit(env, 'owner', 'host.update', 'host', `h-${index}`, 'web');
  }
}

test('归档配置解析与桶选择：优先 BACKUPS，其次 RECORDINGS，都缺失返回 null', () => {
  assert.deepEqual(auditArchiveBucket({}), null);
  assert.deepEqual(auditArchiveBucket({ RECORDINGS: {} as R2Bucket }), { name: 'RECORDINGS', bucket: {} as R2Bucket });
  const backups = {} as R2Bucket;
  const recordings = {} as R2Bucket;
  const result = auditArchiveBucket({ BACKUPS: backups, RECORDINGS: recordings });
  assert.equal(result?.name, 'BACKUPS');
  assert.equal(result?.bucket, backups);
  assert.deepEqual(auditArchiveConfig({}), {
    batchSize: AUDIT_ARCHIVE_DEFAULT_BATCH_SIZE, retentionDays: 365, retentionCount: 1000,
  });
  assert.deepEqual(auditArchiveConfig({ AUDIT_ARCHIVE_BATCH_SIZE: '50', AUDIT_ARCHIVE_RETENTION_DAYS: '30', AUDIT_ARCHIVE_RETENTION_COUNT: '5' }),
    { batchSize: 50, retentionDays: 30, retentionCount: 5 });
  assert.equal(auditArchiveObjectKey('owner', 'id-1'), 'audit/owner/id-1.json');
});

test('归档触发条件：未超阈值不归档；超阈值归档后 D1 行数下降且链可跨归档校验', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '200' });
  context.after(() => f.sqlite.close());
  await seed(f.env, 100);
  const below = await runAuditArchiveForAccount(f.env, 'owner');
  assert.equal(below.status, 'ok');
  assert.equal(below.archived, 0);
  assert.equal(below.archives, 0);
  assert.equal(bucket.objects.size, 0);
  assert.equal(chainedCount(f.sqlite), 100);

  await seed(f.env, 400);
  assert.equal(chainedCount(f.sqlite), 500);
  const result = await runAuditArchiveForAccount(f.env, 'owner', { now: 1_800_000_000_000 });
  assert.equal(result.status, 'ok');
  assert.ok(result.archived >= 300, `archived=${result.archived}`);
  assert.equal(result.archives, 1);
  assert.equal(chainedCount(f.sqlite), 500 - result.archived);
  assert.equal(minSeq(f.sqlite), result.archived + 1);

  // 归档对象在 R2 中无明文敏感字段（target 内容与 action 不出现明文）。
  const manifestRows = (await listAuditArchives(f.env, 'owner')) as any[];
  assert.equal(manifestRows.length, 1);
  const key = auditArchiveObjectKey('owner', manifestRows[0].id);
  const body = bucket.objects.get(key)!;
  assert.equal(body.includes('host.update'), false);
  assert.equal(body.includes('"targetId"'), false);
  assert.equal(body.includes('h-0'), false);
  const envelope = parseAuditArchiveEnvelope(body);
  assert.equal(envelope.payload.startsWith('v2.'), true);

  // 跨归档链校验通过：D1 现存行 + 归档逐份校验 + 锚点衔接。
  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, true);
  assert.equal(verification.archived, result.archived);
  assert.equal(verification.archivedVerified, result.archived);
  assert.equal(verification.archiveCount, 1);
  assert.equal(verification.archivePruned, 0);
  assert.equal(verification.archiveComplete, true);
  assert.equal(verification.startSeq, result.archived + 1);
  assert.equal(verification.archiveStartSeq, 1);
  assert.equal(verification.archiveEndSeq, result.archived);
  assert.equal(verification.archives[0].verified, true);
  assert.equal(verification.archives[0].reason, null);
});

test('R2 put 失败时不删除 D1 行；恢复后可重试成功', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50' });
  context.after(() => f.sqlite.close());
  await seed(f.env, 200);
  bucket.failNextPut = true;
  const failed = await runAuditArchiveForAccount(f.env, 'owner');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'r2_put_failed');
  assert.equal(chainedCount(f.sqlite), 200);
  assert.equal(bucket.objects.size, 0);
  const retried = await runAuditArchiveForAccount(f.env, 'owner');
  assert.equal(retried.status, 'ok');
  assert.ok(retried.archived > 0);
  assert.equal(chainedCount(f.sqlite), 200 - retried.archived);
  assert.equal(bucket.objects.size, 1);
  assert.equal((await verifyAuditChain(f.env, 'owner')).valid, true);
});

test('D1 清单写失败时不删除 D1 行并回滚已上传对象，可重试', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50' });
  context.after(() => f.sqlite.close());
  await seed(f.env, 120);
  const broken = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        if (/INSERT INTO audit_archives/.test(sql)) throw new Error('D1 manifest unavailable');
        return f.env.DB.prepare(sql);
      },
      async batch(statements: any[]) { return Promise.all(statements.map((statement) => statement.run())); },
    },
  } as unknown as Env;
  const failed = await runAuditArchiveForAccount(broken, 'owner');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'manifest_write_failed');
  assert.equal(chainedCount(f.sqlite), 120);
  assert.equal(bucket.objects.size, 0, '已上传对象应回滚删除');
  const retried = await runAuditArchiveForAccount(f.env, 'owner');
  assert.equal(retried.status, 'ok');
  assert.equal(chainedCount(f.sqlite), 120 - retried.archived);
  assert.equal((await verifyAuditChain(f.env, 'owner')).valid, true);
});

test('归档对象加密且可用轮换密钥解密：旧 key 归档在新 key 下仍可校验', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50', ENCRYPTION_KEYS: `k1:${keyA}` });
  context.after(() => f.sqlite.close());
  await seed(f.env, 120);
  const first = await runAuditArchiveForAccount(f.env, 'owner');
  assert.equal(first.status, 'ok');
  const manifest = (await listAuditArchives(f.env, 'owner')) as any[];
  const body = bucket.objects.get(auditArchiveObjectKey('owner', manifest[0].id))!;
  const envelope = parseAuditArchiveEnvelope(body);
  assert.equal(envelope.kid, 'k1');

  // 轮换到 k2（保留 k1 用于解密旧归档）。
  const rotated = { ...f.env, ENCRYPTION_KEY: keyB, ENCRYPTION_KEYS: `k2:${keyB},k1:${keyA}` } as Env;
  const decrypted = await decryptAuditArchiveBody(rotated, 'owner', manifest[0].id, body);
  assert.equal(decrypted.rows.length, first.archived);
  assert.equal((await verifyAuditChain(rotated, 'owner')).valid, true);

  // 移除 k1 后未知密钥被检出。
  const onlyNew = { ...f.env, ENCRYPTION_KEY: keyB, ENCRYPTION_KEYS: `k2:${keyB}` } as Env;
  const missing = await verifyAuditChain(onlyNew, 'owner');
  assert.equal(missing.valid, false);
  assert.ok(missing.reason?.includes('archive_tampered'));
});

test('跨归档链：篡改归档对象、删除归档对象、断链均被检出', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50', AUDIT_ARCHIVE_BATCH_SIZE: '100' });
  context.after(() => f.sqlite.close());
  await seed(f.env, 400);
  const result = await runAuditArchiveForAccount(f.env, 'owner');
  assert.equal(result.status, 'ok');
  assert.ok(result.archives >= 2, `archives=${result.archives}`);
  const manifests = (await listAuditArchives(f.env, 'owner')) as any[];
  const firstKey = auditArchiveObjectKey('owner', manifests[0].id);
  const body = bucket.objects.get(firstKey)!;

  // 篡改 R2 对象（翻转密文）。
  bucket.objects.set(firstKey, body.slice(0, body.length - 4) + 'AAAA');
  let verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, false);
  assert.ok(verification.reason?.includes('archive_tampered'));
  assert.ok(verification.archiveErrors.some((item) => item.archiveId === manifests[0].id && item.reason === 'archive_tampered'));

  // 恢复对象后删除归档对象。
  bucket.objects.set(firstKey, body);
  bucket.objects.delete(firstKey);
  verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, false);
  assert.ok(verification.reason?.includes('archive_missing'));
  assert.ok(verification.archiveErrors.some((item) => item.reason === 'archive_missing'));
});

test('定时任务在无 R2 绑定时安全降级，不删除 D1 行', async (context) => {
  const f = fixture({ AUDIT_LIMIT: '50' });
  context.after(() => f.sqlite.close());
  await seed(f.env, 120);
  const summary = await runAuditArchiveTask(f.env);
  assert.equal(summary.skipped, 'no_r2_binding');
  assert.equal(chainedCount(f.sqlite), 120);
  assert.equal((await verifyAuditChain(f.env, 'owner')).valid, true);
});

test('多账户隔离：每账户独立归档、清单与前缀，清单查询按账户过滤', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50' });
  context.after(() => f.sqlite.close());
  for (let index = 0; index < 120; index++) {
    await recordAudit(f.env, 'owner', 'host.update', 'host', `o-${index}`, 'web');
  }
  for (let index = 0; index < 120; index++) {
    await recordAudit(f.env, 'other', 'host.create', 'host', `x-${index}`, 'web');
  }
  await runAuditArchiveForAccount(f.env, 'owner');
  await runAuditArchiveForAccount(f.env, 'other');
  const ownerArchives = (await listAuditArchives(f.env, 'owner')) as any[];
  const otherArchives = (await listAuditArchives(f.env, 'other')) as any[];
  assert.ok(ownerArchives.length > 0);
  assert.ok(otherArchives.length > 0);
  assert.ok(bucket.puts.some((key) => key.startsWith('audit/owner/')));
  assert.ok(bucket.puts.some((key) => key.startsWith('audit/other/')));
  const ownerBody = bucket.objects.get(auditArchiveObjectKey('owner', ownerArchives[0].id))!;
  const otherBody = bucket.objects.get(auditArchiveObjectKey('other', otherArchives[0].id))!;
  assert.equal(ownerBody.includes('"accountId":"other"'), false);
  assert.equal(otherBody.includes('"accountId":"owner"'), false);
  const ownerVerification = await verifyAuditChain(f.env, 'owner');
  const otherVerification = await verifyAuditChain(f.env, 'other');
  assert.equal(ownerVerification.valid, true);
  assert.equal(otherVerification.valid, true);
  assert.equal(ownerVerification.archiveStartSeq, 1);
  assert.equal(otherVerification.archiveStartSeq, 1);
});

test('保留期清理：删除 R2 对象后仅标记清单，锚点保留且校验报告 pruned', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({
    BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50',
    AUDIT_ARCHIVE_RETENTION_COUNT: '1', AUDIT_ARCHIVE_RETENTION_DAYS: '3650',
  });
  context.after(() => f.sqlite.close());
  await seed(f.env, 500);
  const first = await runAuditArchiveForAccount(f.env, 'owner');
  assert.ok(first.archives >= 2, `archives=${first.archives}`);
  // 归档循环结束时的保留期清理已按份数删除更旧对象并标记清单。
  assert.ok(first.pruned >= 1, `pruned=${first.pruned}`);
  const after = (await listAuditArchives(f.env, 'owner')) as any[];
  assert.ok(after.length >= 2);
  assert.ok(after.some((item) => item.pruned));
  const prunedManifest = after.find((item) => item.pruned)!;
  assert.equal(bucket.objects.has(auditArchiveObjectKey('owner', prunedManifest.id)), false);
  // 已清理对象清单仍保留锚点：跨归档连续性仍可判定，但该份无法逐条校验。
  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.archivePruned, after.filter((item) => item.pruned).length);
  assert.equal(verification.archiveComplete, false);
});

test('归档保留窗口同步不提前裁剪：绑定 R2 时列出审计不删除未归档行', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50' });
  context.after(() => f.sqlite.close());
  await seed(f.env, 120);
  const page = await auditRoute(new Request(`${origin}/api/audit?limit=200`), f.env, 'owner', '/api/audit', { syncRetention: false });
  const body = await page.json() as any;
  // 列表只展示保留窗口（50 条），但绑定 R2 时不应删除未归档行。
  assert.equal(body.entries.length, 50);
  assert.equal(chainedCount(f.sqlite), 120);
  const run = await runAuditArchiveForAccount(f.env, 'owner');
  assert.ok(run.archived > 0);
  assert.equal(chainedCount(f.sqlite), 120 - run.archived);
});

test('归档期间持续写入不丢行：写入路径裁剪与归档共存', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50' });
  context.after(() => f.sqlite.close());
  await seed(f.env, 300);
  await Promise.all([
    runAuditArchiveForAccount(f.env, 'owner'),
    (async () => {
      for (let index = 0; index < 80; index++) {
        await recordAudit(f.env, 'owner', 'host.update', 'host', `live-${index}`, 'web');
      }
    })(),
  ]);
  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, true);
  const total = Number((f.sqlite.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE seq IS NOT NULL').get() as any).count);
  assert.ok(total <= 1000);
});

test('GET /api/audit/archives 与下载接口：manage 令牌权限与跨账户隔离', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50' });
  context.after(() => f.sqlite.close());
  await seed(f.env, 120);
  await runAuditArchiveForAccount(f.env, 'owner');
  const archives = await auditRoute(new Request(`${origin}/api/audit/archives`), f.env, 'owner', '/api/audit/archives');
  assert.equal(archives.status, 200);
  const listBody = await archives.json() as any;
  assert.equal(listBody.enabled, true);
  assert.ok(listBody.archives.length > 0);
  const id = listBody.archives[0].id;
  const download = await auditRoute(new Request(`${origin}/api/audit/archives/${id}/download`), f.env, 'owner', `/api/audit/archives/${id}/download`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('Content-Type'), 'application/x-ndjson; charset=utf-8');
  const text = await download.text();
  assert.ok(text.includes('"action":"host.update"'));
  assert.ok(text.includes('"prevHash"'));
  // 另一账户读取 owner 的归档清单为空且下载 404。
  const otherList = await auditRoute(new Request(`${origin}/api/audit/archives`), f.env, 'other', '/api/audit/archives');
  assert.deepEqual((await otherList.json() as any).archives, []);
  let otherDownload;
  try {
    otherDownload = await auditRoute(new Request(`${origin}/api/audit/archives/${id}/download`), f.env, 'other', `/api/audit/archives/${id}/download`);
  } catch (error) {
    otherDownload = apiFailure(error);
  }
  assert.equal(otherDownload.status, 404);
});

test('单批拆分与多份归档锚点连续：跨归档链校验通过且范围完整', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({
    BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50', AUDIT_ARCHIVE_BATCH_SIZE: '100',
  });
  context.after(() => f.sqlite.close());
  await seed(f.env, 400);
  const result = await runAuditArchiveForAccount(f.env, 'owner');
  assert.equal(result.status, 'ok');
  assert.equal(result.archives, 4);
  assert.equal(result.archived, 350);
  assert.equal(chainedCount(f.sqlite), 50);
  const manifests = (await listAuditArchives(f.env, 'owner')) as any[];
  const ordered = [...manifests].sort((a, b) => a.fromSeq - b.fromSeq);
  assert.deepEqual(ordered.map((item) => [item.fromSeq, item.toSeq]), [
    [1, 100], [101, 200], [201, 300], [301, 350],
  ]);
  assert.equal(ordered[0].prevHash, GENESIS_HASH);
  for (let index = 1; index < ordered.length; index++) {
    assert.equal(ordered[index].prevHash, ordered[index - 1].lastHash);
  }
  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, true);
  assert.equal(verification.archiveComplete, true);
  assert.equal(verification.archived, 350);
  assert.equal(verification.archivedVerified, 350);
  assert.equal(verification.archiveCount, 4);
  assert.deepEqual(verification.archives.map((item) => [item.fromSeq, item.toSeq]), [
    [1, 100], [101, 200], [201, 300], [301, 350],
  ]);
});

test('断链检测：删除中间归档清单或归档与 D1 间缺行均报告 archive_chain_broken', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({
    BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50', AUDIT_ARCHIVE_BATCH_SIZE: '100',
  });
  context.after(() => f.sqlite.close());
  await seed(f.env, 400);
  await runAuditArchiveForAccount(f.env, 'owner');
  // 删除中间归档（101..200）清单，形成归档区间空洞。
  f.sqlite.prepare('DELETE FROM audit_archives WHERE from_seq = 101').run();
  const broken = await verifyAuditChain(f.env, 'owner');
  assert.equal(broken.valid, false);
  assert.ok(broken.reason?.includes('archive_chain_broken'));
  assert.equal(broken.archiveComplete, false);
  assert.ok(broken.archiveErrors.some((item) => item.reason === 'archive_chain_broken'));

  // 新 fixture：归档与 D1 最早行之间缺行（删除 D1 最早 5 行）。
  const bucket2 = new FakeR2();
  const f2 = fixture({ BACKUPS: bucket2 as unknown as R2Bucket, AUDIT_LIMIT: '50' });
  context.after(() => f2.sqlite.close());
  await seed(f2.env, 120);
  await runAuditArchiveForAccount(f2.env, 'owner');
  assert.equal(minSeq(f2.sqlite), 71);
  f2.sqlite.prepare('DELETE FROM audit_log WHERE seq IN (71, 72, 73, 74, 75)').run();
  const gap = await verifyAuditChain(f2.env, 'owner');
  assert.equal(gap.valid, false);
  assert.ok(gap.reason?.includes('archive_chain_broken'));
  assert.equal(gap.archiveComplete, false);
});

test('legacy 行与归档共存时仍按 S6 语义报告 legacy_rows', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50' });
  context.after(() => f.sqlite.close());
  await seed(f.env, 120);
  await runAuditArchiveForAccount(f.env, 'owner');
  f.sqlite.prepare(`INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at, source)
    VALUES ('legacy-row', 'owner', 'auth.login', 'auth', 'github', ?, 'web')`).run(9_999_999_999_999);
  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, false);
  assert.equal(verification.needsAttention, true);
  assert.match(verification.reason ?? '', /legacy_rows:1/);
  assert.equal(verification.legacy, 1);
  assert.equal(verification.archivedVerified, verification.archived);
  assert.equal(verification.archiveComplete, true);
});

test('R2 绑定 RECORDINGS 时回退使用 RECORDINGS 桶归档并可校验/下载', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ RECORDINGS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50' });
  context.after(() => f.sqlite.close());
  await seed(f.env, 120);
  const result = await runAuditArchiveForAccount(f.env, 'owner');
  assert.equal(result.status, 'ok');
  const archives = (await listAuditArchives(f.env, 'owner')) as any[];
  assert.equal(archives[0].bucket, 'RECORDINGS');
  assert.ok(bucket.puts.every((key) => key.startsWith('audit/owner/')));
  assert.equal((await verifyAuditChain(f.env, 'owner')).valid, true);
  const read = await readAuditArchive(f.env, 'owner', archives[0].id);
  assert.equal(read.rows.length, result.archived);
});

test('清单与下载接口权限：manage 令牌可用、read 令牌 403、匿名 401，下载写审计事件', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50' });
  context.after(() => f.sqlite.close());
  await seed(f.env, 120);
  await runAuditArchiveForAccount(f.env, 'owner');
  const manage = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Auditor',
    actions: ['manage'], hostIds: null, expiresInDays: 7,
  });
  const read = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Reader',
    actions: ['read'], hostIds: null, expiresInDays: 7,
  });
  const authHeaders = (token?: string) => (token ? { Authorization: `Bearer ${token}` } : {});

  const list = await worker.fetch(new Request(`${origin}/api/audit/archives`, { headers: authHeaders(manage.token) }), f.env);
  assert.equal(list.status, 200);
  const listBody = await list.json() as any;
  assert.equal(listBody.enabled, true);
  assert.ok(listBody.archives.length > 0);
  const id = listBody.archives[0].id;

  assert.equal((await worker.fetch(new Request(`${origin}/api/audit/archives`, { headers: authHeaders(read.token) }), f.env)).status, 403);
  assert.equal((await worker.fetch(new Request(`${origin}/api/audit/archives`), f.env)).status, 401);
  assert.equal((await worker.fetch(new Request(`${origin}/api/audit/archives/${id}/download`, { headers: authHeaders(read.token) }), f.env)).status, 403);
  assert.equal((await worker.fetch(new Request(`${origin}/api/audit/archives/${id}/download`), f.env)).status, 401);

  const download = await worker.fetch(new Request(`${origin}/api/audit/archives/${id}/download`, {
    headers: authHeaders(manage.token),
  }), f.env);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('Content-Type'), 'application/x-ndjson; charset=utf-8');
  assert.equal(download.headers.get('Cache-Control'), 'no-store');
  assert.match(await download.text(), /"action":"host.update"/);
  const audit = f.sqlite.prepare(
    `SELECT action, target_type, target_id, source FROM audit_log WHERE action = 'audit.archive.download' ORDER BY rowid DESC LIMIT 1`,
  ).get() as any;
  assert.deepEqual([audit.action, audit.target_type, audit.target_id, audit.source],
    ['audit.archive.download', 'audit_archive', id, 'cli:Auditor']);

  // 清理后的归档下载返回 410。
  f.sqlite.prepare('UPDATE audit_archives SET pruned_at = ? WHERE id = ?').run(Date.now(), id);
  const prunedDownload = await worker.fetch(new Request(`${origin}/api/audit/archives/${id}/download`, {
    headers: authHeaders(manage.token),
  }), f.env);
  assert.equal(prunedDownload.status, 410);
});

test('现有 cron 集成：CRON_ENABLED 且绑定 R2 时自动归档；未绑定时安全跳过', async (context) => {
  const bucket = new FakeR2();
  const f = fixture({ CRON_ENABLED: 'true', BACKUPS: bucket as unknown as R2Bucket, AUDIT_LIMIT: '50' });
  context.after(() => f.sqlite.close());
  await seed(f.env, 120);
  const summary = await runCron(f.env, { cron: '0 * * * *', now: 1_800_000_000_000 });
  assert.equal(summary.tasks.cleanup.status, 'ok');
  assert.equal(summary.auditArchive.archived, 70);
  assert.equal(summary.auditArchive.archives, 1);
  assert.equal(summary.tasks.auditArchive, undefined, '不改变既有 cron 任务列表键');
  assert.equal(chainedCount(f.sqlite), 50);
  assert.equal((await verifyAuditChain(f.env, 'owner')).valid, true);

  const noBucket = fixture({ CRON_ENABLED: 'true', AUDIT_LIMIT: '50' });
  context.after(() => noBucket.sqlite.close());
  await seed(noBucket.env, 120);
  const skipped = await runCron(noBucket.env, { cron: '0 * * * *', now: 1_800_000_000_000 });
  assert.equal(skipped.auditArchive.skipped, 'no_r2_binding');
  assert.equal(chainedCount(noBucket.sqlite), 120);

  // 绑定 R2 归档桶时即使 CRON_ENABLED 关闭，每小时 Cron 仍自动归档（仅处理超阈值账户）。
  const bucketOnly = new FakeR2();
  const noCron = fixture({ BACKUPS: bucketOnly as unknown as R2Bucket, AUDIT_LIMIT: '50' });
  context.after(() => noCron.sqlite.close());
  await seed(noCron.env, 120);
  const automatic = await runCron(noCron.env, { cron: '0 * * * *', now: 1_800_000_000_000 });
  assert.equal(automatic.enabled, false);
  assert.equal(automatic.auditArchive.archived, 70);
  assert.equal(chainedCount(noCron.sqlite), 50);
  assert.equal((await verifyAuditChain(noCron.env, 'owner')).valid, true);
});
