import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';
import type { CliTokenContext } from '../src/accounts/cli-tokens.ts';

const bundle = await build({
  stdin: {
    contents: `export { folderExportRoute, purgeExpiredFolderExports, folderExportLimits, folderExportObjectKey } from './src/exports/folder-export.ts';
      export { runFolderExportTask } from './src/backend/folder-export-runner.ts';
      export { apiFailure } from './src/accounts/http.ts';`,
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
  folderExportRoute, purgeExpiredFolderExports, folderExportLimits, folderExportObjectKey, runFolderExportTask, apiFailure,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const accountId = 'owner';
const hostA = '11111111-1111-4111-8111-111111111111';
const hostB = '22222222-2222-4222-8222-222222222222';
const taskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0027_folder_exports.sql', '0029_folder_export_encryption.sql']) {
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
    DB: { prepare, batch: async (statements: any[]) => Promise.all(statements.map((statement: any) => statement.run())) },
  } as unknown as Env;
  const readToken: CliTokenContext = {
    id: 't1', name: 'Reader', actions: ['read'], hostIds: null, expiresAt: Date.now() + 60_000, createdAt: Date.now(),
  };
  const sftpToken: CliTokenContext = { ...readToken, name: 'SFTP', actions: ['sftp'] };
  const call = async (path: string, token: CliTokenContext | undefined, method = 'GET', body?: unknown) => {
    try {
      const url = new URL(path, origin);
      const response = await folderExportRoute(
        new Request(url, {
          method,
          ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
        }),
        env, accountId, url.pathname, token,
      );
      return { status: response.status, body: await response.json() as any };
    } catch (error) {
      const response = apiFailure(error);
      return { status: response.status, body: await response.json() as any };
    }
  };
  return { sqlite, env, readToken, sftpToken, call };
}

function seedTask(sqlite: DatabaseSync, id: string, status: string, expiresAt: number, hostId = hostA, objectKey = '') {
  sqlite.prepare(
    `INSERT INTO folder_exports(id, account_id, host_id, path, root_name, object_key, status, max_bytes, max_files,
      size_bytes, processed_bytes, file_count, processed_files, error, etag, encryption, encryption_key,
      encrypted_size_bytes, created_at, started_at, finished_at, expires_at, updated_at)
     VALUES (?, ?, ?, '/data', 'data', ?, ?, 1024, 100, 0, 0, 0, 0, NULL, NULL, 'none', NULL, 0, 100, NULL, NULL, ?, 100)`,
  ).run(id, accountId, hostId, objectKey, status, expiresAt);
}

test('folderExportLimits 应用默认值、环境变量覆盖与硬上限，对象键按账号/任务隔离', () => {
  assert.deepEqual(folderExportLimits({}), {
    maxBytes: 1024 * 1024 * 1024, maxFiles: 10_000, concurrency: 1,
    quotaBytes: 2 * 1024 * 1024 * 1024, retentionHours: 24,
  });
  const custom = folderExportLimits({
    FOLDER_EXPORT_MAX_BYTES: '2048', FOLDER_EXPORT_MAX_FILES: '20', FOLDER_EXPORT_CONCURRENCY: '9',
    FOLDER_EXPORT_QUOTA_BYTES: '9999999999999', FOLDER_EXPORT_RETENTION_HOURS: '999',
  } as Env);
  assert.equal(custom.maxBytes, 2048);
  assert.equal(custom.maxFiles, 20);
  assert.equal(custom.concurrency, 4);
  assert.equal(custom.quotaBytes, 10 * 1024 ** 3);
  assert.equal(custom.retentionHours, 168);
  assert.equal(folderExportObjectKey('owner', taskId), `exports/owner/${taskId}.zip`);
});

test('purgeExpiredFolderExports 仅清理 D1 任务行与状态，不访问 R2', async () => {
  const f = fixture();
  let storageCalls = 0;
  (f.env as any).BACKUPS = { async delete() { storageCalls += 1; } };
  const now = 10_000;
  seedTask(f.sqlite, 'ready-old', 'ready', now - 1, hostA, 'exports/owner/ready-old.zip');
  seedTask(f.sqlite, 'pending-old', 'pending', now - 1, hostA, 'exports/owner/pending-old.zip');
  seedTask(f.sqlite, 'failed-old', 'failed', now - 1);
  seedTask(f.sqlite, 'ready-live', 'ready', now + 60_000);
  assert.equal(await purgeExpiredFolderExports(f.env, now, accountId), 3);
  const rows = f.sqlite.prepare('SELECT id, status FROM folder_exports ORDER BY id').all() as Array<{ id: string; status: string }>;
  assert.deepEqual(rows.map((row) => [row.id, row.status]), [
    ['pending-old', 'failed'], ['ready-live', 'ready'], ['ready-old', 'expired'],
  ]);
  assert.equal(storageCalls, 0);
});

test('创建/重试/下载入口已停用：返回明确 409 且不访问 D1/R2', async () => {
  const f = fixture();
  let dbCalls = 0;
  const forbidden = {
    DB: { prepare() { dbCalls += 1; throw new Error('DB must not be touched'); } },
  } as unknown as Env;
  const call = async (path: string, method: string, body?: unknown) => {
    const token: CliTokenContext = {
      id: 't2', name: 'SFTP', actions: ['sftp'], hostIds: null, expiresAt: Date.now() + 60_000, createdAt: Date.now(),
    };
    try {
      await folderExportRoute(
        new Request(`${origin}${path}`, {
          method,
          ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
        }),
        forbidden, accountId, path, token,
      );
      assert.fail('expected disabled error');
    } catch (error) {
      const response = apiFailure(error);
      return { status: response.status, body: await response.json() as any };
    }
  };
  for (const [path, method, body] of [
    ['/api/folder-exports', 'POST', { hostId: hostA, path: '/data' }],
    [`/api/folder-exports/${taskId}/retry`, 'POST', {}],
    [`/api/folder-exports/${taskId}/download`, 'GET', undefined],
  ] as const) {
    const result = await call(path, method, body);
    assert.equal(result.status, 409, path);
    assert.equal(result.body.code, 'folder_export_disabled', path);
    assert.match(result.body.error, /已停用/);
  }
  assert.equal(dbCalls, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS count FROM folder_exports').get() as any).count, 0);
});

test('列表与状态查询仍只读可用：read 权限、hostId 过滤、主机范围与跨账户隔离', async () => {
  const f = fixture();
  seedTask(f.sqlite, taskId, 'ready', Date.now() + 60_000, hostA);
  seedTask(f.sqlite, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'ready', Date.now() + 60_000, hostB);
  assert.equal((await f.call('/api/folder-exports', f.readToken)).status, 200);
  const listed = await f.call(`/api/folder-exports?hostId=${hostA}`, f.readToken);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.exports.map((item: any) => item.id), [taskId]);
  const detail = await f.call(`/api/folder-exports/${taskId}`, f.readToken);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.export.id, taskId);
  assert.equal((await f.call(`/api/folder-exports/${taskId}`, f.sftpToken)).status, 403);
});

test('runFolderExportTask 已停用：直接把 pending/running 任务标记 failed，不连接 SSH 或写入存储', async () => {
  const f = fixture();
  const now = 50_000;
  seedTask(f.sqlite, taskId, 'pending', now + 10_000);
  let pipelineCalls = 0;
  let storageCalls = 0;
  (f.env as any).BACKUPS = { async put() { storageCalls += 1; }, async delete() { storageCalls += 1; } };
  await runFolderExportTask(f.env, {
    async establishHeadless() { pipelineCalls += 1; throw new Error('must not connect'); },
  } as any, {} as any, {
    id: taskId, accountId, hostId: hostA, path: '/data', objectKey: `exports/${accountId}/${taskId}.zip`,
    maxBytes: 1024, maxFiles: 10, retentionMs: 60_000,
  }, { now: () => now });
  const row = f.sqlite.prepare('SELECT status, error, finished_at FROM folder_exports WHERE id = ?').get(taskId) as any;
  assert.equal(row.status, 'failed');
  assert.match(row.error, /已停用/);
  assert.equal(row.finished_at, now);
  assert.equal(pipelineCalls, 0);
  assert.equal(storageCalls, 0);
});
