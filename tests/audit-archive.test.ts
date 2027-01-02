import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/**
 * R2 审计归档（C2）已停用：不再读取/写入 R2，不再归档或删除 D1 审计行；
 * 归档列表返回停用状态，下载与归档任务返回明确停用结果。
 */
const bundle = await build({
  stdin: {
    contents: `export {
        auditArchiveBucket, auditArchiveBucketByName, auditArchiveEnabled,
        auditArchiveConfig, encryptAuditArchiveRows, decryptAuditArchiveBody,
        runAuditArchiveForAccount, runAuditArchiveTask, pruneAuditArchives, readAuditArchive, listAuditArchives,
      } from './src/accounts/audit-archive.ts';
      export { auditRoute, syncAuditRetention } from './src/accounts/audit.ts';
      export { apiFailure } from './src/accounts/http.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  plugins: [{
    name: 'no-real-sockets',
    setup(build2) {
      build2.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
      build2.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
        contents: 'export function connect() { throw Error("Real sockets forbidden"); }',
      }));
    },
  }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const archive = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;
const {
  auditArchiveBucket, auditArchiveBucketByName, auditArchiveEnabled, auditArchiveConfig,
  encryptAuditArchiveRows, decryptAuditArchiveBody, runAuditArchiveForAccount, runAuditArchiveTask,
  pruneAuditArchives, readAuditArchive, auditRoute, apiFailure,
} = archive;

const KEY = Buffer.alloc(32, 19).toString('base64');
const OWNER = 'owner';
const NOW = 1_800_000_000_000;

test('归档桶选择与开关恒为停用，配置解析仍可用', () => {
  for (const env of [{}, { BACKUPS: {} }, { RECORDINGS: {} }, { BACKUPS: {}, RECORDINGS: {} }]) {
    assert.equal(auditArchiveBucket(env), null);
    assert.equal(auditArchiveBucketByName(env, 'BACKUPS'), null);
    assert.equal(auditArchiveBucketByName(env, 'RECORDINGS'), null);
    assert.equal(auditArchiveEnabled(env), false);
  }
  assert.deepEqual(auditArchiveConfig({}), { batchSize: 300, retentionDays: 365, retentionCount: 1000 });
  assert.deepEqual(
    auditArchiveConfig({ AUDIT_ARCHIVE_BATCH_SIZE: '7', AUDIT_ARCHIVE_RETENTION_DAYS: '9', AUDIT_ARCHIVE_RETENTION_COUNT: '3' }),
    { batchSize: 7, retentionDays: 9, retentionCount: 3 },
  );
});

test('归档加密/解密格式仍可往返校验（不涉及 R2）', async () => {
  const rows = [{
    id: 'audit-1', accountId: OWNER, action: 'session.create', targetType: 'host', targetId: 'h1',
    createdAt: NOW, source: 'web', seq: 1, prevHash: '0'.repeat(64), hash: 'a'.repeat(64), keyId: 'k1',
  }];
  const encrypted = await encryptAuditArchiveRows({ ENCRYPTION_KEY: KEY } as any, OWNER, 'archive-1', rows, NOW);
  assert.match(encrypted.body, /"format":"edgessh-audit-archive"/);
  assert.equal(encrypted.body.includes('session.create'), false);
  const decrypted = await decryptAuditArchiveBody({ ENCRYPTION_KEY: KEY } as any, OWNER, 'archive-1', encrypted.body);
  assert.deepEqual(decrypted.rows, rows);
  await assert.rejects(() => decryptAuditArchiveBody({ ENCRYPTION_KEY: KEY } as any, 'other', 'archive-1', encrypted.body));
});

test('归档任务、清理与下载入口在停用时被跳过且不访问 D1/R2', async () => {
  let dbCalls = 0;
  const env = {
    ENCRYPTION_KEY: KEY, AUDIT_LIMIT: '200',
    DB: { prepare() { dbCalls += 1; throw new Error('DB must not be touched'); } },
  } as any;
  const task = await runAuditArchiveTask(env, NOW);
  assert.deepEqual(task, {
    accounts: 0, archived: 0, archives: 0, deleted: 0, pruned: 0, bytes: 0, failed: 0, skipped: 'r2_disabled',
  });
  const account = await runAuditArchiveForAccount(env, OWNER, { now: NOW });
  assert.equal(account.status, 'skipped');
  assert.equal(account.skipped, 'r2_disabled');
  assert.equal(account.archived, 0);
  assert.equal(await pruneAuditArchives(env, OWNER, NOW), 0);
  await assert.rejects(() => readAuditArchive(env, OWNER, '11111111-1111-4111-8111-111111111111'),
    (error: any) => error.status === 410 && error.code === 'audit_archive_disabled');
  assert.equal(dbCalls, 0);
});

test('审计归档路由停用：列表返回 enabled=false 与空清单，下载返回 410', async () => {
  let dbCalls = 0;
  const env = {
    ENCRYPTION_KEY: KEY, DB: { prepare() { dbCalls += 1; throw new Error('DB must not be touched'); } },
  } as any;
  const list = await auditRoute(new Request('https://edgessh.internal/api/audit/archives'), env, OWNER, '/api/audit/archives');
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { enabled: false, archives: [] });
  let failure: any;
  try {
    await auditRoute(
      new Request('https://edgessh.internal/api/audit/archives/11111111-1111-4111-8111-111111111111/download'),
      env, OWNER, '/api/audit/archives/11111111-1111-4111-8111-111111111111/download',
    );
  } catch (error) {
    failure = apiFailure(error);
  }
  assert.equal(failure.status, 410);
  assert.equal((await failure.json() as any).code, 'audit_archive_disabled');
  assert.equal(dbCalls, 0);
});