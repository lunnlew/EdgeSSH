import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';
import { encryptHost } from '../src/accounts/crypto.ts';
import { createCliToken, type CliTokenContext } from '../src/accounts/cli-tokens.ts';

const bundle = await build({
  stdin: {
    contents: `export { default as worker } from './src/worker.ts';
      export { folderExportRoute, purgeExpiredFolderExports, folderExportLimits, folderExportObjectKey } from './src/exports/folder-export.ts';
      export { runFolderExportTask, FolderExportCancelledError } from './src/backend/folder-export-runner.ts';
      export { FOLDER_EXPORT_HEADER_SIZE, FOLDER_EXPORT_CHUNK_SIZE, FOLDER_EXPORT_TAG_SIZE, FOLDER_EXPORT_MAGIC,
        folderExportEncryptedSize, parseFolderExportHeader, unwrapFolderExportKey } from './src/exports/folder-export-crypto.ts';
      export { enableOtp, issueStepUpToken } from './src/accounts/security.ts';
      export { generateTotpSecret, totpCode } from './src/accounts/totp.ts';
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
  worker, folderExportRoute, purgeExpiredFolderExports, folderExportLimits, folderExportObjectKey,
  runFolderExportTask, FolderExportCancelledError, enableOtp, issueStepUpToken, generateTotpSecret, totpCode, apiFailure,
  FOLDER_EXPORT_HEADER_SIZE, FOLDER_EXPORT_CHUNK_SIZE, FOLDER_EXPORT_TAG_SIZE, FOLDER_EXPORT_MAGIC,
  folderExportEncryptedSize, parseFolderExportHeader, unwrapFolderExportKey,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const encryptionKey = Buffer.alloc(32, 41).toString('base64');
const hostA = '11111111-1111-4111-8111-111111111111';
const hostB = '22222222-2222-4222-8222-222222222222';
const unknownHost = '33333333-3333-4333-8333-333333333333';
const GiB = 1024 * 1024 * 1024;

const hostPayload = {
  name: '生产 A', group: '测试', host: '10.0.0.5', port: 2200, username: 'ops', authMethod: 'password',
  password: 'host-a-secret', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
  location: { city: 'Tokyo', country: 'Japan', countryCode: 'JP', latitude: 35.6762, longitude: 139.6503 },
  locationCheckedAt: Date.now(), sessionPlacement: 'auto',
};

interface StoredObject {
  bytes: Buffer;
  etag: string;
  httpMetadata?: unknown;
  customMetadata?: unknown;
}

class FakeR2 {
  readonly objects = new Map<string, StoredObject>();
  readonly deletes: Array<string | string[]> = [];
  readonly puts: Array<{ key: string; options?: unknown; size: number }> = [];
  private sequence = 0;

  async put(key: string, value: any, options?: any) {
    let bytes: Buffer;
    if (typeof value === 'string') bytes = Buffer.from(value);
    else if (value instanceof Uint8Array) bytes = Buffer.from(value);
    else if (value instanceof ArrayBuffer) bytes = Buffer.from(new Uint8Array(value));
    else if (value && typeof value.getReader === 'function') {
      const reader = value.getReader();
      const parts: Buffer[] = [];
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        parts.push(Buffer.from(chunk));
      }
      bytes = Buffer.concat(parts);
    } else if (value && typeof value.arrayBuffer === 'function') {
      bytes = Buffer.from(await value.arrayBuffer());
    } else {
      throw new Error('Unsupported R2 put value');
    }
    const etag = `etag-${++this.sequence}`;
    this.objects.set(key, {
      bytes, etag, httpMetadata: options?.httpMetadata, customMetadata: options?.customMetadata,
    });
    this.puts.push({ key, options, size: bytes.length });
    return { etag, key, size: bytes.length };
  }

  async get(key: string, options?: { range?: { offset: number; length: number } }) {
    const stored = this.objects.get(key);
    if (!stored) return null;
    let bytes = stored.bytes;
    if (options?.range) {
      bytes = bytes.subarray(options.range.offset, options.range.offset + options.range.length);
    }
    const copy = Buffer.from(bytes);
    return {
      etag: stored.etag,
      size: copy.length,
      body: new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array(copy)); controller.close(); },
      }),
    };
  }

  async head(key: string) {
    const stored = this.objects.get(key);
    if (!stored) return null;
    return { etag: stored.etag, size: stored.bytes.length };
  }

  async delete(keys: string | string[]) {
    this.deletes.push(keys);
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
}

function fixture(overrides: Partial<Env> = {}) {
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
  const bucket = new FakeR2();
  const dispatchCalls: Array<{ path: string; headers: Record<string, string>; body: any }> = [];
  const placements: unknown[] = [];
  let dispatchResponse = () => Response.json({ accepted: true }, { status: 202 });
  let sequence = 0;
  const sessionStub = {
    async fetch(request: Request) {
      const path = new URL(request.url).pathname;
      const body = await request.json();
      dispatchCalls.push({
        path,
        headers: Object.fromEntries(request.headers.entries()),
        body,
      });
      return dispatchResponse();
    },
  };
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-client-secret', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: { prepare, batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())) },
    BACKUPS: bucket as unknown as R2Bucket,
    SSH_SESSIONS: {
      newUniqueId() {
        sequence++;
        return { toString: () => `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}` };
      },
      idFromString(value: string) { return value; },
      get(_id: unknown, options?: unknown) { placements.push(options); return sessionStub; },
    },
    ...overrides,
  } as unknown as Env;
  const insertHost = async (id: string, accountId = 'owner', payload: Record<string, unknown> = hostPayload) => {
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, accountId, await encryptHost(payload, encryptionKey, accountId, id), Date.now());
  };
  const route = async (
    accountId: string, path: string,
    options: { method?: string; token?: CliTokenContext; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['content-type'] = headers['content-type'] ?? 'application/json';
      body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    }
    try {
      const url = new URL(`${origin}${path}`);
      return await folderExportRoute(
        new Request(url, { method: options.method ?? 'GET', headers, ...(body !== undefined ? { body } : {}) }),
        env, accountId, url.pathname, options.token,
      );
    } catch (error) {
      return apiFailure(error);
    }
  };
  const fetchAs = (path: string, token?: string, method = 'GET', body?: unknown) => {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) headers.Origin = origin;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return worker.fetch(new Request(`${origin}${path}`, {
      method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }), env);
  };
  const createToken = (name: string, actions: any[], hostIds: string[] | null = null) => createCliToken(env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name, actions, hostIds, expiresInDays: 7,
  });
  const auditRows = (action?: string) => sqlite.prepare(
    `SELECT action, target_type, target_id, source FROM audit_log
     ${action ? 'WHERE action = ?' : ''} ORDER BY rowid ASC`,
  ).all(...(action ? [action] : [])) as Array<{ action: string; target_type: string; target_id: string; source: string }>;
  return {
    sqlite, env, bucket, dispatchCalls, placements, insertHost, route, fetchAs, createToken, auditRows,
    setDispatchResponse: (handler: () => Response) => { dispatchResponse = handler; },
  };
}

interface SeedRow {
  id?: string;
  accountId?: string;
  hostId?: string;
  path?: string;
  rootName?: string;
  objectKey?: string;
  status?: string;
  maxBytes?: number;
  maxFiles?: number;
  sizeBytes?: number;
  processedBytes?: number;
  fileCount?: number;
  processedFiles?: number;
  error?: string | null;
  etag?: string | null;
  createdAt?: number;
  startedAt?: number | null;
  finishedAt?: number | null;
  expiresAt?: number;
  updatedAt?: number;
}

function insertExportRow(sqlite: DatabaseSync, overrides: SeedRow = {}) {
  const id = overrides.id ?? crypto.randomUUID();
  const accountId = overrides.accountId ?? 'owner';
  const now = Date.now();
  sqlite.prepare(`INSERT INTO folder_exports(id, account_id, host_id, path, root_name, object_key, status,
    max_bytes, max_files, size_bytes, processed_bytes, file_count, processed_files, error, etag,
    created_at, started_at, finished_at, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, accountId, overrides.hostId ?? hostA, overrides.path ?? '/srv/data',
    overrides.rootName ?? 'data', overrides.objectKey ?? `exports/${accountId}/${id}.zip`,
    overrides.status ?? 'ready', overrides.maxBytes ?? GiB, overrides.maxFiles ?? 10_000,
    overrides.sizeBytes ?? 0, overrides.processedBytes ?? 0, overrides.fileCount ?? 0,
    overrides.processedFiles ?? 0, overrides.error ?? null, overrides.etag ?? null,
    overrides.createdAt ?? now, overrides.startedAt === undefined ? now : overrides.startedAt,
    overrides.finishedAt === undefined ? now : overrides.finishedAt,
    overrides.expiresAt ?? now + 60 * 60 * 1000, overrides.updatedAt ?? now,
  );
  return id;
}

test('folderExportLimits 应用默认值、环境变量覆盖与硬上限', () => {
  assert.deepEqual(folderExportLimits({}), {
    maxBytes: GiB, maxFiles: 10_000, concurrency: 1, quotaBytes: 2 * GiB, retentionHours: 24,
  });
  assert.deepEqual(folderExportLimits({
    FOLDER_EXPORT_MAX_BYTES: String(64 * 1024 * 1024),
    FOLDER_EXPORT_MAX_FILES: '50',
    FOLDER_EXPORT_CONCURRENCY: '3',
    FOLDER_EXPORT_QUOTA_BYTES: String(512 * 1024 * 1024),
    FOLDER_EXPORT_RETENTION_HOURS: '6',
  } as any), {
    maxBytes: 64 * 1024 * 1024, maxFiles: 50, concurrency: 3, quotaBytes: 512 * 1024 * 1024, retentionHours: 6,
  });
  // 超出硬上限收敛到上限，非法/负数回退默认值，0 配额保留为禁用。
  assert.deepEqual(folderExportLimits({
    FOLDER_EXPORT_MAX_BYTES: String(99 * GiB),
    FOLDER_EXPORT_MAX_FILES: '999999',
    FOLDER_EXPORT_CONCURRENCY: '99',
    FOLDER_EXPORT_QUOTA_BYTES: '999999999999',
    FOLDER_EXPORT_RETENTION_HOURS: '9999',
  } as any), {
    maxBytes: 4 * GiB - 1024 * 1024, maxFiles: 50_000, concurrency: 4,
    quotaBytes: 10 * GiB, retentionHours: 168,
  });
  assert.deepEqual(folderExportLimits({
    FOLDER_EXPORT_MAX_BYTES: '-1',
    FOLDER_EXPORT_MAX_FILES: 'abc',
    FOLDER_EXPORT_CONCURRENCY: '0',
    FOLDER_EXPORT_QUOTA_BYTES: '0',
    FOLDER_EXPORT_RETENTION_HOURS: '0',
  } as any), {
    maxBytes: GiB, maxFiles: 10_000, concurrency: 1, quotaBytes: 0, retentionHours: 1,
  });
  assert.equal(folderExportObjectKey('owner', 'abc'), 'exports/owner/abc.zip');
});

test('purgeExpiredFolderExports 有界清理过期任务、删除 R2 对象并保留宽限期状态', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  const expiredReady = insertExportRow(f.sqlite, { status: 'ready', expiresAt: now - 1000, sizeBytes: 10 });
  const expiredPending = insertExportRow(f.sqlite, { status: 'pending', expiresAt: now - 1000 });
  const expiredRunning = insertExportRow(f.sqlite, { status: 'running', expiresAt: now - 500 });
  const expiredFailed = insertExportRow(f.sqlite, { status: 'failed', expiresAt: now - 100, error: 'x' });
  const fresh = insertExportRow(f.sqlite, { status: 'ready', expiresAt: now + 60_000 });
  f.bucket.objects.set(`exports/owner/${expiredReady}.zip`, { bytes: Buffer.from('zip'), etag: 'e1' });
  f.bucket.objects.set(`exports/owner/${expiredPending}.zip`, { bytes: Buffer.from('zip'), etag: 'e2' });
  f.bucket.objects.set(`exports/owner/${expiredRunning}.zip`, { bytes: Buffer.from('zip'), etag: 'e3' });
  f.bucket.objects.set(`exports/owner/${fresh}.zip`, { bytes: Buffer.from('zip'), etag: 'e4' });

  const purged = await purgeExpiredFolderExports(f.env, now, 'owner');
  assert.equal(purged, 4);
  const row = (id: string) => f.sqlite.prepare('SELECT * FROM folder_exports WHERE id = ?').get(id) as any;
  assert.equal(row(expiredReady).status, 'expired');
  assert.equal(row(expiredReady).error, '导出已过期，请重新创建。');
  assert.equal(row(expiredReady).expires_at, now + 24 * 60 * 60 * 1000);
  assert.equal(row(expiredPending).status, 'failed');
  assert.equal(row(expiredPending).error, '导出任务超时。');
  assert.equal(row(expiredPending).finished_at, now);
  assert.equal(row(expiredRunning).status, 'failed');
  assert.equal(row(expiredFailed), undefined);
  assert.equal(row(fresh).status, 'ready');
  assert.equal(f.bucket.objects.has(`exports/owner/${expiredReady}.zip`), false);
  assert.equal(f.bucket.objects.has(`exports/owner/${expiredPending}.zip`), false);
  assert.equal(f.bucket.objects.has(`exports/owner/${expiredRunning}.zip`), false);
  assert.equal(f.bucket.objects.has(`exports/owner/${fresh}.zip`), true);

  // 其他账户的过期任务不会被当前账户的清理命中。
  const otherExpired = insertExportRow(f.sqlite, { accountId: 'other', status: 'failed', expiresAt: now - 1 });
  await purgeExpiredFolderExports(f.env, now, 'owner');
  assert.ok(row(otherExpired));

  // 每次最多清理 200 条，剩余的在后续调用中继续清理。
  const f2 = fixture();
  context.after(() => f2.sqlite.close());
  const ids = Array.from({ length: 205 }, () => insertExportRow(f2.sqlite, {
    status: 'failed', expiresAt: now - 10,
  }));
  assert.equal(await purgeExpiredFolderExports(f2.env, now), 200);
  assert.equal((f2.sqlite.prepare('SELECT COUNT(*) AS count FROM folder_exports').get() as any).count, 5);
  assert.equal(await purgeExpiredFolderExports(f2.env, now), 5);
  assert.equal((f2.sqlite.prepare('SELECT COUNT(*) AS count FROM folder_exports').get() as any).count, 0);
  assert.ok(ids.length === 205);

  // 数据库不可用时返回 0，不抛出。
  const broken = { DB: { prepare() { throw new Error('db down'); } } } as any;
  assert.equal(await purgeExpiredFolderExports(broken, now), 0);
});

test('POST /api/folder-exports 创建任务并派发到 SSHSessionDO，写审计与校验参数', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await f.insertHost(hostA);

  const created = await f.route('owner', '/api/folder-exports', {
    method: 'POST', body: { hostId: hostA, path: '/srv/data/' },
  });
  assert.equal(created.status, 202);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const createdBody = await created.json() as any;
  const task = createdBody.export;
  assert.equal(task.status, 'pending');
  assert.equal(task.hostId, hostA);
  assert.equal(task.path, '/srv/data/');
  assert.equal(task.filename, 'data.zip');
  assert.equal(task.sizeBytes, 0);
  assert.equal(task.processedBytes, 0);
  assert.equal(task.startedAt, null);
  assert.equal(task.finishedAt, null);
  assert.ok(task.expiresAt > Date.now() + 23 * 60 * 60 * 1000);
  assert.match(task.id, /^[a-f0-9-]{36}$/);

  const stored = f.sqlite.prepare('SELECT * FROM folder_exports WHERE id = ?').get(task.id) as any;
  assert.equal(stored.object_key, `exports/owner/${task.id}.zip`);
  assert.equal(stored.max_bytes, GiB);
  assert.equal(stored.max_files, 10_000);

  assert.equal(f.dispatchCalls.length, 1);
  assert.deepEqual(f.placements.at(-1), { locationHint: 'apac-ne' });
  const dispatch = f.dispatchCalls[0];
  assert.equal(dispatch.path, '/folder-export');
  assert.equal(dispatch.headers['x-account-id'], 'owner');
  assert.equal(dispatch.headers['x-host-id'], hostA);
  assert.equal(dispatch.body.taskId, task.id);
  assert.equal(dispatch.body.config.mode, 'sftp');
  assert.equal(dispatch.body.config.host, '10.0.0.5');
  assert.equal(dispatch.body.config.port, 2200);
  assert.equal(dispatch.body.config.username, 'ops');
  assert.equal(dispatch.body.config.password, 'host-a-secret');
  assert.equal(dispatch.body.config.timeoutMs, 24 * 60 * 60 * 1000);

  const audits = f.auditRows('folder_export.create');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].target_type, 'folder_export');
  assert.equal(audits[0].target_id, task.id);
  assert.equal(audits[0].source, 'web');

  // 参数与配置校验。
  const post = (body: unknown, accountId = 'owner') => f.route(accountId, '/api/folder-exports', { method: 'POST', body });
  assert.equal((await post({ hostId: hostA, path: '/srv/data', extra: 1 })).status, 400);
  assert.equal((await post({ hostId: 'not-a-host', path: '/srv/data' })).status, 400);
  assert.equal((await post({ hostId: hostA, path: '' })).status, 400);
  assert.equal((await post({ hostId: hostA, path: '/' })).status, 400);
  assert.equal((await post({ hostId: hostA, path: '/srv/../etc' })).status, 400);
  assert.equal((await post({ hostId: hostA, path: '/srv/bad\\name' })).status, 400);
  assert.equal((await post({ hostId: hostA, path: '/srv/' + 'a'.repeat(5000) })).status, 400);
  assert.equal((await post('not-json')).status, 400);
  const unsupported = await f.route('owner', '/api/folder-exports', {
    method: 'POST', body: { hostId: hostA, path: '/srv/data' }, headers: { 'content-type': 'text/plain' },
  });
  assert.equal(unsupported.status, 415);
  assert.equal((await f.route('owner', '/api/folder-exports', { method: 'PUT' })).status, 405);
  assert.equal((await f.route('owner', '/api/folder-exports/a/b/c')).status, 404);

  // 释放当前任务占用的并发额度后继续校验主机与账户隔离。
  assert.equal((await f.route('owner', `/api/folder-exports/${task.id}/cancel`, { method: 'POST' })).status, 200);
  const missingHost = await post({ hostId: unknownHost, path: '/srv/data' });
  assert.equal(missingHost.status, 404);
  const crossAccountHost = await post({ hostId: hostA, path: '/srv/data' }, 'other');
  assert.equal(crossAccountHost.status, 404);
  // 跨账户且无主机行时也返回 404（不泄漏主机存在性）。
  assert.equal((await f.route('other', `/api/folder-exports/${task.id}`)).status, 404);

  // 未绑定 BACKUPS 桶时明确报错。
  const f2 = fixture({ BACKUPS: undefined });
  context.after(() => f2.sqlite.close());
  await f2.insertHost(hostA);
  const notConfigured = await f2.route('owner', '/api/folder-exports', {
    method: 'POST', body: { hostId: hostA, path: '/srv/data' },
  });
  assert.equal(notConfigured.status, 409);
  assert.equal((await notConfigured.json() as any).code, 'folder_export_not_configured');
});

test('创建任务执行并发与配额限流，取消后释放占用', async (context) => {
  const f = fixture({
    FOLDER_EXPORT_MAX_BYTES: '1000',
    FOLDER_EXPORT_MAX_FILES: '5',
    FOLDER_EXPORT_QUOTA_BYTES: '1500',
    FOLDER_EXPORT_CONCURRENCY: '2',
  });
  context.after(() => f.sqlite.close());
  await f.insertHost(hostA);
  const post = (path = '/srv/data') => f.route('owner', '/api/folder-exports', {
    method: 'POST', body: { hostId: hostA, path },
  });

  const first = await post();
  assert.equal(first.status, 202);
  const firstTask = (await first.json() as any).export;
  const storedLimits = f.sqlite.prepare('SELECT max_bytes, max_files FROM folder_exports WHERE id = ?')
    .get(firstTask.id) as any;
  assert.equal(storedLimits.max_bytes, 1000);
  assert.equal(storedLimits.max_files, 5);

  // 第二个任务占用 1000，已用 1000 + 1000 > 配额 1500 → 配额不足。
  const second = await post('/srv/other');
  assert.equal(second.status, 429);
  const secondBody = await second.json() as any;
  assert.equal(secondBody.code, 'folder_export_quota_exceeded');
  assert.match(secondBody.error, /配额不足/);

  // 提高配额后可以创建第二个，随后并发达到 2 上限。
  (f.env as any).FOLDER_EXPORT_QUOTA_BYTES = '3000';
  const secondOk = await post('/srv/other');
  assert.equal(secondOk.status, 202);
  const third = await post('/srv/third');
  assert.equal(third.status, 429);
  const thirdBody = await third.json() as any;
  assert.equal(thirdBody.code, 'folder_export_concurrency_limit');
  assert.match(thirdBody.error, /进行中的后台导出任务/);

  // 取消第一个任务释放并发与配额占用。
  const cancel = await f.route('owner', `/api/folder-exports/${firstTask.id}/cancel`, { method: 'POST' });
  assert.equal(cancel.status, 200);
  assert.equal((await cancel.json() as any).export.status, 'cancelled');
  const afterCancel = await post('/srv/third');
  assert.equal(afterCancel.status, 202);

  // 已就绪任务按实际大小计入配额；配额为 0 时禁用。
  const f2 = fixture({
    FOLDER_EXPORT_MAX_BYTES: '1000',
    FOLDER_EXPORT_QUOTA_BYTES: '1500',
  });
  context.after(() => f2.sqlite.close());
  await f2.insertHost(hostA);
  insertExportRow(f2.sqlite, { status: 'ready', sizeBytes: 900 });
  const quotaReady = await f2.route('owner', '/api/folder-exports', {
    method: 'POST', body: { hostId: hostA, path: '/srv/data' },
  });
  assert.equal(quotaReady.status, 429);
  assert.equal((await quotaReady.json() as any).code, 'folder_export_quota_exceeded');

  const f3 = fixture({ FOLDER_EXPORT_QUOTA_BYTES: '0' });
  context.after(() => f3.sqlite.close());
  await f3.insertHost(hostA);
  const disabled = await f3.route('owner', '/api/folder-exports', {
    method: 'POST', body: { hostId: hostA, path: '/srv/data' },
  });
  assert.equal(disabled.status, 429);
  assert.equal((await disabled.json() as any).code, 'folder_export_quota_exceeded');
});

test('创建/重试派发失败时标记任务 failed 并返回 502', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await f.insertHost(hostA);
  f.setDispatchResponse(() => Response.json({ error: 'DO 不可用' }, { status: 503 }));
  const response = await f.route('owner', '/api/folder-exports', {
    method: 'POST', body: { hostId: hostA, path: '/srv/data' },
  });
  assert.equal(response.status, 502);
  const body = await response.json() as any;
  assert.equal(body.code, 'folder_export_dispatch_failed');
  assert.equal(body.error, 'DO 不可用');
  const row = f.sqlite.prepare('SELECT * FROM folder_exports').get() as any;
  assert.equal(row.status, 'failed');
  assert.equal(row.error, 'DO 不可用');
  assert.ok(row.finished_at > 0);
  assert.ok(row.expires_at > row.finished_at);
  // 派发失败仍记录了创建审计。
  assert.equal(f.auditRows('folder_export.create').length, 1);

  // 非 JSON 错误响应沿用默认文案。
  const f2 = fixture();
  context.after(() => f2.sqlite.close());
  await f2.insertHost(hostA);
  f2.setDispatchResponse(() => new Response('gateway error', { status: 500 }));
  const response2 = await f2.route('owner', '/api/folder-exports', {
    method: 'POST', body: { hostId: hostA, path: '/srv/data' },
  });
  assert.equal(response2.status, 502);
  assert.match((await response2.json() as any).error, /派发失败（500）/);
});

test('列表与状态查询：read 权限、hostId 过滤、主机范围与跨账户隔离', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const rowA = insertExportRow(f.sqlite, { hostId: hostA, rootName: 'alpha', status: 'ready', sizeBytes: 10 });
  const rowB = insertExportRow(f.sqlite, { hostId: hostB, rootName: 'beta', status: 'running' });
  const rowOther = insertExportRow(f.sqlite, { accountId: 'other', hostId: hostA, rootName: 'other' });
  const expired = insertExportRow(f.sqlite, { hostId: hostA, status: 'failed', expiresAt: Date.now() - 1000 });
  f.bucket.objects.set(`exports/owner/${expired}.zip`, { bytes: Buffer.from('x'), etag: 'e' });

  const list = await f.route('owner', '/api/folder-exports');
  assert.equal(list.status, 200);
  const listBody = await list.json() as any;
  assert.deepEqual(new Set(listBody.exports.map((item: any) => item.id)), new Set([rowA, rowB]));
  assert.equal(listBody.exports.find((item: any) => item.id === rowA).filename, 'alpha.zip');
  assert.equal(f.bucket.objects.has(`exports/owner/${expired}.zip`), false);
  // 终态过期任务（failed）清理后整行删除，不再出现在列表中。
  assert.equal(f.sqlite.prepare('SELECT status FROM folder_exports WHERE id = ?').get(expired), undefined);

  const filtered = await f.route('owner', `/api/folder-exports?hostId=${hostB}`);
  assert.equal(filtered.status, 200);
  assert.deepEqual((await filtered.json() as any).exports.map((item: any) => item.id), [rowB]);
  assert.equal((await f.route('owner', '/api/folder-exports?hostId=bad')).status, 400);

  const status = await f.route('owner', `/api/folder-exports/${rowA}`);
  assert.equal(status.status, 200);
  const statusBody = await status.json() as any;
  assert.equal(statusBody.export.id, rowA);
  assert.equal(statusBody.export.status, 'ready');
  assert.equal(statusBody.export.sizeBytes, 10);
  assert.equal(statusBody.export.filename, 'alpha.zip');
  assert.equal((await f.route('owner', `/api/folder-exports/${rowOther}`)).status, 404);
  assert.equal((await f.route('other', `/api/folder-exports/${rowA}`)).status, 404);
  assert.equal((await f.route('owner', '/api/folder-exports/not-a-uuid')).status, 404);
  assert.equal((await f.route('owner', `/api/folder-exports/${rowA}`, { method: 'POST' })).status, 405);

  const readAll = await f.createToken('Reader', ['read']);
  const readHostA = await f.createToken('Host A reader', ['read'], [hostA]);
  const execOnly = await f.createToken('Runner', ['exec']);
  const manageOnly = await f.createToken('Manager', ['manage']);

  const tokenList = await f.route('owner', '/api/folder-exports', { token: readHostA });
  assert.equal(tokenList.status, 200);
  assert.deepEqual((await tokenList.json() as any).exports.map((item: any) => item.id), [rowA]);
  assert.equal((await f.route('owner', `/api/folder-exports/${rowA}`, { token: readHostA })).status, 200);
  assert.equal((await f.route('owner', `/api/folder-exports/${rowB}`, { token: readHostA })).status, 403);
  assert.equal((await f.route('owner', '/api/folder-exports', { token: execOnly })).status, 403);
  assert.equal((await f.route('owner', `/api/folder-exports/${rowA}`, { token: execOnly })).status, 403);
  assert.equal((await f.route('owner', '/api/folder-exports', { token: manageOnly })).status, 200);
  assert.equal((await f.route('owner', `/api/folder-exports/${rowA}`, { token: readAll })).status, 200);
});

test('下载就绪 ZIP：完整内容、Range/ETag/Content-Length、安全响应头与错误状态', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const payload = Buffer.from('0123456789');
  const ready = insertExportRow(f.sqlite, { status: 'ready', sizeBytes: payload.length, etag: 'row-etag' });
  f.bucket.objects.set(`exports/owner/${ready}.zip`, { bytes: payload, etag: 'object-etag' });

  const full = await f.route('owner', `/api/folder-exports/${ready}/download`);
  assert.equal(full.status, 200);
  assert.equal(await full.text(), '0123456789');
  assert.equal(full.headers.get('content-type'), 'application/zip');
  assert.equal(full.headers.get('content-length'), '10');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('etag'), '"row-etag"');
  assert.equal(full.headers.get('cache-control'), 'no-store');
  assert.equal(full.headers.get('content-disposition'),
    `attachment; filename="data.zip"; filename*=UTF-8''data.zip`);
  assert.equal(full.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(f.auditRows('folder_export.download').length, 1);

  const range = await f.route('owner', `/api/folder-exports/${ready}/download`, { headers: { Range: 'bytes=2-5' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), '2345');
  assert.equal(range.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(range.headers.get('content-length'), '4');
  assert.equal(range.headers.get('etag'), '"row-etag"');
  assert.equal(range.headers.get('cache-control'), 'no-store');

  const openEnded = await f.route('owner', `/api/folder-exports/${ready}/download`, { headers: { Range: 'bytes=7-' } });
  assert.equal(openEnded.status, 206);
  assert.equal(await openEnded.text(), '789');
  assert.equal(openEnded.headers.get('content-range'), 'bytes 7-9/10');

  const suffix = await f.route('owner', `/api/folder-exports/${ready}/download`, { headers: { Range: 'bytes=-3' } });
  assert.equal(suffix.status, 206);
  assert.equal(await suffix.text(), '789');
  assert.equal(suffix.headers.get('content-range'), 'bytes 7-9/10');

  const clamped = await f.route('owner', `/api/folder-exports/${ready}/download`, { headers: { Range: 'bytes=8-99' } });
  assert.equal(clamped.status, 206);
  assert.equal(await clamped.text(), '89');
  assert.equal(clamped.headers.get('content-range'), 'bytes 8-9/10');

  const suffixTooLong = await f.route('owner', `/api/folder-exports/${ready}/download`, { headers: { Range: 'bytes=-99' } });
  assert.equal(suffixTooLong.status, 206);
  assert.equal(await suffixTooLong.text(), '0123456789');
  assert.equal(suffixTooLong.headers.get('content-range'), 'bytes 0-9/10');

  const unsatisfiable = await f.route('owner', `/api/folder-exports/${ready}/download`, { headers: { Range: 'bytes=5-2' } });
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get('content-range'), 'bytes */10');
  assert.equal(unsatisfiable.headers.get('cache-control'), 'no-store');
  assert.equal((await unsatisfiable.json() as any).code, 'range_not_satisfiable');

  const pastEnd = await f.route('owner', `/api/folder-exports/${ready}/download`, { headers: { Range: 'bytes=10-' } });
  assert.equal(pastEnd.status, 416);
  const badSuffix = await f.route('owner', `/api/folder-exports/${ready}/download`, { headers: { Range: 'bytes=-0' } });
  assert.equal(badSuffix.status, 416);
  const malformed = await f.route('owner', `/api/folder-exports/${ready}/download`, { headers: { Range: 'items=1-2' } });
  assert.equal(malformed.status, 200);
  assert.equal(await malformed.text(), '0123456789');
  const emptyBoth = await f.route('owner', `/api/folder-exports/${ready}/download`, { headers: { Range: 'bytes=-' } });
  assert.equal(emptyBoth.status, 200);

  // 行内没有 etag 时回退到 R2 对象 etag，并加引号。
  const noEtag = insertExportRow(f.sqlite, { status: 'ready', sizeBytes: 4, etag: null, rootName: '中文/目录' });
  f.bucket.objects.set(`exports/owner/${noEtag}.zip`, { bytes: Buffer.from('abcd'), etag: 'obj-1' });
  const noEtagResponse = await f.route('owner', `/api/folder-exports/${noEtag}/download`);
  assert.equal(noEtagResponse.headers.get('etag'), '"obj-1"');
  assert.match(noEtagResponse.headers.get('content-disposition')!, /filename="export-/);

  const pending = insertExportRow(f.sqlite, { status: 'pending' });
  const pendingResponse = await f.route('owner', `/api/folder-exports/${pending}/download`);
  assert.equal(pendingResponse.status, 409);
  assert.equal((await pendingResponse.json() as any).code, 'folder_export_not_ready');
  const running = insertExportRow(f.sqlite, { status: 'running' });
  assert.equal((await f.route('owner', `/api/folder-exports/${running}/download`)).status, 409);
  const failed = insertExportRow(f.sqlite, { status: 'failed', error: '磁盘已满' });
  const failedResponse = await f.route('owner', `/api/folder-exports/${failed}/download`);
  assert.equal(failedResponse.status, 409);
  assert.match((await failedResponse.json() as any).error, /磁盘已满/);
  const failedNoError = insertExportRow(f.sqlite, { status: 'failed', error: null });
  assert.match((await (await f.route('owner', `/api/folder-exports/${failedNoError}/download`)).json() as any).error, /导出任务失败/);
  const cancelled = insertExportRow(f.sqlite, { status: 'cancelled' });
  assert.equal((await f.route('owner', `/api/folder-exports/${cancelled}/download`)).status, 409);
  const expired = insertExportRow(f.sqlite, { status: 'expired', expiresAt: Date.now() + 60_000 });
  const expiredResponse = await f.route('owner', `/api/folder-exports/${expired}/download`);
  assert.equal(expiredResponse.status, 410);
  assert.equal((await expiredResponse.json() as any).code, 'folder_export_expired');
  const missingObject = insertExportRow(f.sqlite, { status: 'ready', sizeBytes: 5 });
  const missingResponse = await f.route('owner', `/api/folder-exports/${missingObject}/download`);
  assert.equal(missingResponse.status, 404);
  assert.equal((await missingResponse.json() as any).code, 'folder_export_missing');
  assert.equal((await f.route('owner', `/api/folder-exports/${ready}/download`, { method: 'POST' })).status, 405);
  assert.equal((await f.route('owner', `/api/folder-exports/${missingObject}/download`)).status, 404);

  const f2 = fixture({ BACKUPS: undefined });
  context.after(() => f2.sqlite.close());
  const ready2 = insertExportRow(f2.sqlite, { status: 'ready', sizeBytes: 1 });
  const notConfigured = await f2.route('owner', `/api/folder-exports/${ready2}/download`);
  assert.equal(notConfigured.status, 409);
  assert.equal((await notConfigured.json() as any).code, 'folder_export_not_configured');
});

test('取消与重试：状态校验、清理对象、重新派发与审计', async (context) => {
  const f = fixture({
    FOLDER_EXPORT_MAX_BYTES: '1048576',
    FOLDER_EXPORT_QUOTA_BYTES: String(10 * GiB),
    FOLDER_EXPORT_CONCURRENCY: '5',
  });
  context.after(() => f.sqlite.close());
  await f.insertHost(hostA);
  const pending = insertExportRow(f.sqlite, { status: 'pending' });
  f.bucket.objects.set(`exports/owner/${pending}.zip`, { bytes: Buffer.from('partial'), etag: 'e' });

  const cancel = await f.route('owner', `/api/folder-exports/${pending}/cancel`, { method: 'POST' });
  assert.equal(cancel.status, 200);
  const cancelled = (await cancel.json() as any).export;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.error, '已取消。');
  assert.equal(f.bucket.objects.has(`exports/owner/${pending}.zip`), false);
  assert.equal(f.auditRows('folder_export.cancel').length, 1);
  // 重复取消幂等，不重复写审计。
  const cancelAgain = await f.route('owner', `/api/folder-exports/${pending}/cancel`, { method: 'POST' });
  assert.equal(cancelAgain.status, 200);
  assert.equal((await cancelAgain.json() as any).export.status, 'cancelled');
  assert.equal(f.auditRows('folder_export.cancel').length, 1);
  assert.equal((await f.route('owner', `/api/folder-exports/${pending}/cancel`)).status, 405);

  const ready = insertExportRow(f.sqlite, { status: 'ready', sizeBytes: 3 });
  const cancelReady = await f.route('owner', `/api/folder-exports/${ready}/cancel`, { method: 'POST' });
  assert.equal(cancelReady.status, 409);
  assert.equal((await cancelReady.json() as any).code, 'folder_export_not_cancellable');
  const failed = insertExportRow(f.sqlite, { status: 'failed', error: 'boom' });
  assert.equal((await f.route('owner', `/api/folder-exports/${failed}/cancel`, { method: 'POST' })).status, 409);
  assert.equal((await f.route('owner', `/api/folder-exports/${crypto.randomUUID()}/cancel`, { method: 'POST' })).status, 404);

  // 重试 failed / cancelled / expired：重置字段、删除残留对象、重新派发并写审计。
  f.bucket.objects.set(`exports/owner/${failed}.zip`, { bytes: Buffer.from('bad'), etag: 'e' });
  const retry = await f.route('owner', `/api/folder-exports/${failed}/retry`, { method: 'POST' });
  assert.equal(retry.status, 202);
  const retried = (await retry.json() as any).export;
  assert.equal(retried.status, 'pending');
  assert.equal(retried.error, null);
  assert.equal(retried.sizeBytes, 0);
  assert.equal(retried.etag, null);
  assert.equal(retried.startedAt, null);
  assert.equal(retried.finishedAt, null);
  const retriedEncryption = f.sqlite.prepare(
    'SELECT encryption, encryption_key, encrypted_size_bytes FROM folder_exports WHERE id = ?',
  ).get(failed) as any;
  assert.equal(retriedEncryption.encryption, 'none');
  assert.equal(retriedEncryption.encryption_key, null);
  assert.equal(retriedEncryption.encrypted_size_bytes, 0);
  assert.equal(f.bucket.objects.has(`exports/owner/${failed}.zip`), false);
  assert.equal(f.dispatchCalls.length, 1);
  assert.equal(f.dispatchCalls[0].body.taskId, failed);
  assert.equal(f.auditRows('folder_export.retry').length, 1);

  const retryCancelled = await f.route('owner', `/api/folder-exports/${pending}/retry`, { method: 'POST' });
  assert.equal(retryCancelled.status, 202);
  const expired = insertExportRow(f.sqlite, { status: 'expired', expiresAt: Date.now() + 60_000 });
  assert.equal((await f.route('owner', `/api/folder-exports/${expired}/retry`, { method: 'POST' })).status, 202);

  // 进行中或已就绪的任务不可重试。
  const running = insertExportRow(f.sqlite, { status: 'running' });
  const retryRunning = await f.route('owner', `/api/folder-exports/${running}/retry`, { method: 'POST' });
  assert.equal(retryRunning.status, 409);
  assert.equal((await retryRunning.json() as any).code, 'folder_export_not_retryable');
  const retryReady = await f.route('owner', `/api/folder-exports/${ready}/retry`, { method: 'POST' });
  assert.equal(retryReady.status, 409);
  assert.equal((await retryReady.json() as any).code, 'folder_export_not_retryable');
  assert.equal((await f.route('owner', `/api/folder-exports/${crypto.randomUUID()}/retry`, { method: 'POST' })).status, 404);
  assert.equal((await f.route('owner', `/api/folder-exports/${failed}/retry`)).status, 405);

  // 并发已满时重试被限流；派发失败时回写 failed。
  const f2 = fixture({ FOLDER_EXPORT_CONCURRENCY: '1' });
  context.after(() => f2.sqlite.close());
  await f2.insertHost(hostA);
  const failed2 = insertExportRow(f2.sqlite, { status: 'failed', error: 'x' });
  insertExportRow(f2.sqlite, { status: 'running' });
  const throttled = await f2.route('owner', `/api/folder-exports/${failed2}/retry`, { method: 'POST' });
  assert.equal(throttled.status, 429);
  assert.equal((await throttled.json() as any).code, 'folder_export_concurrency_limit');

  const f3 = fixture();
  context.after(() => f3.sqlite.close());
  await f3.insertHost(hostA);
  const failed3 = insertExportRow(f3.sqlite, { status: 'failed', error: 'x' });
  f3.setDispatchResponse(() => Response.json({ error: '派发失败' }, { status: 503 }));
  const retryFailed = await f3.route('owner', `/api/folder-exports/${failed3}/retry`, { method: 'POST' });
  assert.equal(retryFailed.status, 502);
  const row3 = f3.sqlite.prepare('SELECT * FROM folder_exports WHERE id = ?').get(failed3) as any;
  assert.equal(row3.status, 'failed');
  assert.equal(row3.error, '派发失败');

  const f4 = fixture({ BACKUPS: undefined });
  context.after(() => f4.sqlite.close());
  const failed4 = insertExportRow(f4.sqlite, { status: 'failed' });
  const noBucket = await f4.route('owner', `/api/folder-exports/${failed4}/retry`, { method: 'POST' });
  assert.equal(noBucket.status, 409);
  assert.equal((await noBucket.json() as any).code, 'folder_export_not_configured');
});

test('MFA step-up：创建/下载/重试需二次验证，令牌单次使用且审计仅在成功后写入', async (context) => {
  const f = fixture({
    FOLDER_EXPORT_MAX_BYTES: '1048576',
    FOLDER_EXPORT_QUOTA_BYTES: String(10 * GiB),
    FOLDER_EXPORT_CONCURRENCY: '5',
  });
  context.after(() => f.sqlite.close());
  await f.insertHost(hostA);
  const now = Date.now();
  const secret = generateTotpSecret();
  const enrollAt = now - 120_000;
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, enrollAt), enrollAt);

  const createBody = { hostId: hostA, path: '/srv/data' };
  const deniedCreate = await f.route('owner', '/api/folder-exports', { method: 'POST', body: createBody });
  assert.equal(deniedCreate.status, 403);
  assert.deepEqual(await deniedCreate.json(), { error: '此操作需要二次验证码。', code: 'step_up_required', stepUp: 'otp' });
  assert.equal(f.auditRows('folder_export.create').length, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS count FROM folder_exports').get() as any).count, 0);

  const issue = async (offsetMs: number) => {
    const at = now + offsetMs;
    return (await issueStepUpToken(f.env, 'owner', await totpCode(secret, at), at)).token as string;
  };
  const token1 = await issue(30_000);
  const allowedCreate = await f.route('owner', '/api/folder-exports', {
    method: 'POST', body: createBody, headers: { 'X-Step-Up-Token': token1 },
  });
  assert.equal(allowedCreate.status, 202);
  assert.equal(f.auditRows('folder_export.create').length, 1);
  const reused = await f.route('owner', '/api/folder-exports', {
    method: 'POST', body: createBody, headers: { 'X-Step-Up-Token': token1 },
  });
  assert.equal(reused.status, 403);
  assert.equal((await reused.json() as any).code, 'step_up_reused');
  assert.equal(f.auditRows('folder_export.create').length, 1);

  // 下载：未验证 403 且不写审计；带令牌成功写审计；复用令牌失败。
  const ready = insertExportRow(f.sqlite, { status: 'ready', sizeBytes: 4 });
  f.bucket.objects.set(`exports/owner/${ready}.zip`, { bytes: Buffer.from('zip!'), etag: 'e' });
  const deniedDownload = await f.route('owner', `/api/folder-exports/${ready}/download`);
  assert.equal(deniedDownload.status, 403);
  assert.deepEqual(await deniedDownload.json(), { error: '此操作需要二次验证码。', code: 'step_up_required', stepUp: 'otp' });
  assert.equal(f.auditRows('folder_export.download').length, 0);
  const token2 = await issue(60_000);
  const allowedDownload = await f.route('owner', `/api/folder-exports/${ready}/download`, {
    headers: { 'X-Step-Up-Token': token2 },
  });
  assert.equal(allowedDownload.status, 200);
  assert.equal(await allowedDownload.text(), 'zip!');
  assert.equal(f.auditRows('folder_export.download').length, 1);
  const reusedDownload = await f.route('owner', `/api/folder-exports/${ready}/download`, {
    headers: { 'X-Step-Up-Token': token2 },
  });
  assert.equal(reusedDownload.status, 403);
  assert.equal((await reusedDownload.json() as any).code, 'step_up_reused');
  assert.equal(f.auditRows('folder_export.download').length, 1);

  // 重试同样需要 step-up。
  const failed = insertExportRow(f.sqlite, { status: 'failed', error: 'x' });
  const deniedRetry = await f.route('owner', `/api/folder-exports/${failed}/retry`, { method: 'POST' });
  assert.equal(deniedRetry.status, 403);
  assert.equal((await deniedRetry.json() as any).code, 'step_up_required');
  const token3 = await issue(90_000);
  const allowedRetry = await f.route('owner', `/api/folder-exports/${failed}/retry`, {
    method: 'POST', headers: { 'X-Step-Up-Token': token3 },
  });
  assert.equal(allowedRetry.status, 202);
  assert.equal(f.auditRows('folder_export.retry').length, 1);

  // 取消不属于需要 step-up 的操作。
  const pending = insertExportRow(f.sqlite, { status: 'pending' });
  const cancel = await f.route('owner', `/api/folder-exports/${pending}/cancel`, { method: 'POST' });
  assert.equal(cancel.status, 200);
});

test('Worker 路由与 CLI 令牌：未登录 401、read/sftp 权限、主机范围与审计来源', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await f.insertHost(hostA);
  await f.insertHost(hostB, 'owner', { ...hostPayload, name: '生产 B', host: '10.0.0.6' });
  const rowA = insertExportRow(f.sqlite, { hostId: hostA, status: 'ready', sizeBytes: 4 });
  const rowB = insertExportRow(f.sqlite, { hostId: hostB, status: 'ready', sizeBytes: 4 });
  f.bucket.objects.set(`exports/owner/${rowA}.zip`, { bytes: Buffer.from('aaaa'), etag: 'e1' });
  f.bucket.objects.set(`exports/owner/${rowB}.zip`, { bytes: Buffer.from('bbbb'), etag: 'e2' });

  assert.equal((await f.fetchAs('/api/folder-exports')).status, 401);
  assert.equal((await f.fetchAs(`/api/folder-exports/${rowA}/download`)).status, 401);
  assert.equal((await f.fetchAs('/api/folder-exports', undefined, 'POST', { hostId: hostA, path: '/srv/data' })).status, 401);

  const readAll = await f.createToken('Reader', ['read']);
  const readHostA = await f.createToken('Host A reader', ['read'], [hostA]);
  const sftpAll = await f.createToken('SFTP', ['sftp']);
  const sftpHostA = await f.createToken('SFTP A', ['sftp'], [hostA]);
  const sftpHostB = await f.createToken('SFTP B', ['sftp'], [hostB]);
  const execOnly = await f.createToken('Runner', ['exec']);

  const list = await f.fetchAs('/api/folder-exports', readHostA.token);
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json() as any).exports.map((item: any) => item.id), [rowA]);
  assert.equal((await f.fetchAs('/api/folder-exports', execOnly.token)).status, 403);
  assert.equal((await f.fetchAs(`/api/folder-exports/${rowA}`, readHostA.token)).status, 200);
  assert.equal((await f.fetchAs(`/api/folder-exports/${rowB}`, readHostA.token)).status, 403);
  assert.equal((await f.fetchAs('/api/folder-exports', readAll.token)).status, 200);

  // 创建需要 sftp 动作与主机范围；审计来源标记为 cli:<令牌名称>。
  assert.equal((await f.fetchAs('/api/folder-exports', readAll.token, 'POST', { hostId: hostA, path: '/srv/data' })).status, 403);
  assert.equal((await f.fetchAs('/api/folder-exports', sftpHostB.token, 'POST', { hostId: hostA, path: '/srv/data' })).status, 403);
  const created = await f.fetchAs('/api/folder-exports', sftpHostA.token, 'POST', { hostId: hostA, path: '/srv/data' });
  assert.equal(created.status, 202);
  const createdTask = (await created.json() as any).export;
  assert.equal(createdTask.status, 'pending');
  const createAudit = f.auditRows('folder_export.create');
  assert.equal(createAudit.length, 1);
  assert.equal(createAudit[0].source, 'cli:SFTP A');
  assert.equal(f.dispatchCalls.length, 1);
  assert.equal(f.dispatchCalls[0].headers['x-account-id'], 'owner');

  // 下载/取消/重试同样受 sftp 动作与主机范围约束。
  const download = await f.fetchAs(`/api/folder-exports/${rowA}/download`, sftpHostA.token);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'aaaa');
  assert.equal((await f.fetchAs(`/api/folder-exports/${rowA}/download`, readAll.token)).status, 403);
  assert.equal((await f.fetchAs(`/api/folder-exports/${rowA}/download`, sftpHostB.token)).status, 403);
  assert.equal((await f.fetchAs(`/api/folder-exports/${rowA}/download`, sftpAll.token)).status, 200);
  const downloadAudit = f.auditRows('folder_export.download');
  assert.equal(downloadAudit.length, 2);
  assert.equal(downloadAudit[0].source, 'cli:SFTP A');
  assert.equal(downloadAudit[1].source, 'cli:SFTP');

  assert.equal((await f.fetchAs(`/api/folder-exports/${createdTask.id}/cancel`, readAll.token, 'POST')).status, 403);
  assert.equal((await f.fetchAs(`/api/folder-exports/${createdTask.id}/cancel`, sftpHostB.token, 'POST')).status, 403);
  const cancelled = await f.fetchAs(`/api/folder-exports/${createdTask.id}/cancel`, sftpHostA.token, 'POST');
  assert.equal(cancelled.status, 200);
  assert.equal(f.auditRows('folder_export.cancel')[0].source, 'cli:SFTP A');

  assert.equal((await f.fetchAs(`/api/folder-exports/${createdTask.id}/retry`, sftpHostB.token, 'POST')).status, 403);
  const retried = await f.fetchAs(`/api/folder-exports/${createdTask.id}/retry`, sftpHostA.token, 'POST');
  assert.equal(retried.status, 202);
  assert.equal(f.auditRows('folder_export.retry')[0].source, 'cli:SFTP A');

  assert.equal((await f.fetchAs('/api/folder-exports/not-a-uuid', sftpAll.token)).status, 404);
  assert.equal((await f.fetchAs('/api/folder-exports', sftpAll.token, 'DELETE')).status, 405);
});

function fakePipeline(options: {
  open: (path: string, options: any, hooks: any, session: any) => Promise<any>;
  ready?: Promise<void>;
  onEstablish?: (session: any, hooks: any, options: any) => void;
}) {
  const calls = { established: 0, closed: 0, signals: [] as AbortSignal[], hooks: [] as any[], opens: [] as any[] };
  const pipeline = {
    async establishHeadless(config: any, accountId: string, hooks: any, establishOptions: any) {
      calls.established++;
      calls.hooks.push(hooks);
      calls.signals.push(establishOptions.signal);
      let attached: any = null;
      const session = {
        ready: options.ready ?? Promise.resolve(),
        attachSFTPWebSocket(ws: any) { attached = ws; },
        async handleSFTPClientMessage(message: string) {
          const frame = JSON.parse(String(message));
          if (frame.type === 'sftp_init') attached.send(JSON.stringify({ type: 'sftp_ready', version: 3 }));
        },
        async openFolderExport(path: string, openOptions: any) {
          calls.opens.push({ path, options: openOptions });
          return await options.open(path, openOptions, hooks, session);
        },
        close() { calls.closed++; },
      };
      options.onEstablish?.(session, hooks, establishOptions);
      return session;
    },
  };
  return { pipeline, calls };
}

function makeChunks(chunks: string[], hooks: { beforeYield?: (index: number) => void | Promise<void> } = {}) {
  const list = chunks.map((chunk) => Buffer.from(chunk));
  const size = list.reduce((sum, chunk) => sum + chunk.length, 0);
  return {
    size,
    list,
    async *generator() {
      for (let index = 0; index < list.length; index++) {
        if (hooks.beforeYield) await hooks.beforeYield(index);
        yield new Uint8Array(list[index]);
      }
    },
  };
}

function runnerFixture() {
  const f = fixture();
  return {
    ...f,
    insertTask: (overrides: SeedRow = {}) => insertExportRow(f.sqlite, { status: 'pending', ...overrides }),
    taskFor: (id: string, overrides: Record<string, unknown> = {}) => ({
      id, accountId: 'owner', hostId: hostA, path: '/srv/data', objectKey: `exports/owner/${id}.zip`,
      maxBytes: 1024 * 1024, maxFiles: 100, retentionMs: 3600_000, ...overrides,
    }),
    row: (id: string) => f.sqlite.prepare('SELECT * FROM folder_exports WHERE id = ?').get(id) as any,
  };
}

test('runFolderExportTask 流式写入 R2、持续落库进度并标记就绪', async (context) => {
  const f = runnerFixture();
  context.after(() => f.sqlite.close());
  const id = f.insertTask();
  const task = f.taskFor(id);
  const chunks = makeChunks(['hello ', 'streamed ', 'zip']);
  let progressCalls = 0;
  let completedFiles = 0;
  const { pipeline, calls } = fakePipeline({
    async open(path, options) {
      assert.equal(path, '/srv/data');
      assert.equal(options.maxBytes, task.maxBytes);
      assert.equal(options.maxFiles, task.maxFiles);
      options.onProgress?.(chunks.size, 1);
      return {
        filename: 'data.zip', rootName: 'data', size: chunks.size, fileCount: 3, totalBytes: chunks.size,
        chunks: (async function* () {
          for (let index = 0; index < chunks.list.length; index++) {
            completedFiles = index + 1;
            options.onProgress?.(chunks.list.slice(0, index + 1).reduce((sum, chunk) => sum + chunk.length, 0), completedFiles);
            progressCalls++;
            yield new Uint8Array(chunks.list[index]);
          }
        })(),
      };
    },
  });
  let clock = Date.now();
  await runFolderExportTask(f.env, pipeline as any, {} as any, task as any, {
    cancelCheckMs: 0, progressIntervalMs: 0, now: () => (clock += 10),
  });

  const row = f.row(id);
  assert.equal(row.status, 'ready');
  assert.equal(row.error, null);
  assert.equal(row.root_name, 'data');
  assert.equal(row.file_count, 3);
  assert.equal(row.size_bytes, chunks.size);
  assert.equal(row.processed_bytes, chunks.size);
  assert.equal(row.processed_files, 3);
  assert.ok(row.started_at > 0);
  assert.ok(row.finished_at >= row.started_at);
  assert.equal(row.expires_at, row.finished_at + task.retentionMs);
  assert.equal(row.etag, 'etag-1');
  assert.ok(progressCalls === 3);
  assert.equal(row.encryption, 'v1');
  assert.match(row.encryption_key, /^v2\.[^.]+\.[^.]+\.[^.]+$/);
  const expectedCipherSize = FOLDER_EXPORT_HEADER_SIZE + chunks.size + FOLDER_EXPORT_TAG_SIZE;
  assert.equal(row.encrypted_size_bytes, expectedCipherSize);
  const stored = f.bucket.objects.get(task.objectKey)!;
  assert.equal(stored.bytes.length, expectedCipherSize);
  assert.equal(stored.bytes.subarray(0, 8).toString('utf8'), FOLDER_EXPORT_MAGIC);
  assert.notEqual(stored.bytes.toString('utf8'), 'hello streamed zip');
  assert.deepEqual(stored.httpMetadata, { contentType: 'application/octet-stream' });
  assert.deepEqual(stored.customMetadata, { accountId: 'owner', taskId: id });
  // 解密下载得到原始 ZIP 明文。
  const download = await f.route('owner', `/api/folder-exports/${id}/download`);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'hello streamed zip');
  assert.equal(calls.established, 1);
  assert.equal(calls.closed, 1);
});

test('runFolderExportTask 失败时删除 R2 对象并标记 failed，覆盖流中断与大小不一致', async (context) => {
  const f = runnerFixture();
  context.after(() => f.sqlite.close());

  // 1) 扫描/打开阶段失败（如超出任务上限）。
  const id1 = f.insertTask();
  const p1 = fakePipeline({
    async open() { throw new Error('The folder exceeds the 1 GiB export limit and cannot be exported as a ZIP.'); },
  });
  await runFolderExportTask(f.env, p1.pipeline as any, {} as any, f.taskFor(id1) as any, {
    cancelCheckMs: 0, progressIntervalMs: 0,
  });
  const row1 = f.row(id1);
  assert.equal(row1.status, 'failed');
  assert.match(row1.error, /1 GiB export limit/);
  assert.equal(row1.size_bytes, 0);
  assert.equal(f.bucket.objects.has(`exports/owner/${id1}.zip`), false);
  assert.ok(f.bucket.deletes.some((entry) => entry === `exports/owner/${id1}.zip`));

  // 2) 读取流中途失败：R2 上传被中止，半成品对象被删除。
  const id2 = f.insertTask();
  const p2 = fakePipeline({
    async open() {
      return {
        filename: 'data.zip', rootName: 'data', size: 100, fileCount: 2, totalBytes: 100,
        chunks: (async function* () {
          yield new Uint8Array(Buffer.from('partial'));
          throw new Error('SFTP read failed');
        })(),
      };
    },
  });
  await runFolderExportTask(f.env, p2.pipeline as any, {} as any, f.taskFor(id2) as any, {
    cancelCheckMs: 0, progressIntervalMs: 0,
  });
  const row2 = f.row(id2);
  assert.equal(row2.status, 'failed');
  assert.equal(row2.error, 'SFTP read failed');
  assert.ok(row2.processed_bytes >= 7);
  assert.equal(f.bucket.objects.has(`exports/owner/${id2}.zip`), false);
  assert.ok(f.bucket.deletes.some((entry) => entry === `exports/owner/${id2}.zip`));

  // 3) 输出字节数与声明不一致：写入完成后校验失败并清理对象。
  const id3 = f.insertTask();
  const p3 = fakePipeline({
    async open() {
      return {
        filename: 'data.zip', rootName: 'data', size: 99, fileCount: 1, totalBytes: 3,
        chunks: (async function* () { yield new Uint8Array(Buffer.from('abc')); })(),
      };
    },
  });
  await runFolderExportTask(f.env, p3.pipeline as any, {} as any, f.taskFor(id3) as any, {
    cancelCheckMs: 0, progressIntervalMs: 0,
  });
  const row3 = f.row(id3);
  assert.equal(row3.status, 'failed');
  assert.equal(row3.error, 'ZIP 输出大小与声明不一致。');
  assert.equal(f.bucket.objects.has(`exports/owner/${id3}.zip`), false);
});

test('runFolderExportTask 取消：任务状态改为 cancelled 后停止读取、删除对象并保留取消状态', async (context) => {
  const f = runnerFixture();
  context.after(() => f.sqlite.close());
  const id = f.insertTask();
  const task = f.taskFor(id);
  const chunks = makeChunks(['first-chunk', 'second-chunk'], {
    beforeYield(index) {
      if (index === 1) {
        f.sqlite.prepare("UPDATE folder_exports SET status = 'cancelled', error = '已取消。', expires_at = ? WHERE id = ?")
          .run(Date.now() + 3600_000, id);
      }
    },
  });
  const { pipeline } = fakePipeline({
    async open() {
      return {
        filename: 'data.zip', rootName: 'data', size: chunks.size, fileCount: 2, totalBytes: chunks.size,
        chunks: chunks.generator(),
      };
    },
  });
  await runFolderExportTask(f.env, pipeline as any, {} as any, task as any, {
    cancelCheckMs: 0, progressIntervalMs: 0,
  });
  const row = f.row(id);
  assert.equal(row.status, 'cancelled');
  assert.equal(row.error, '已取消。');
  assert.ok(row.processed_bytes >= 11);
  assert.equal(f.bucket.objects.has(task.objectKey), false);
  assert.ok(f.bucket.deletes.some((entry) => entry === task.objectKey));

  // 扫描阶段被取消（元数据更新时已不是 running）同样转为 cancelled。
  const id2 = f.insertTask();
  const { pipeline: p2Pipeline } = fakePipeline({
    async open() {
      f.sqlite.prepare("UPDATE folder_exports SET status = 'cancelled', error = '已取消。' WHERE id = ?").run(id2);
      return {
        filename: 'data.zip', rootName: 'data', size: 1, fileCount: 0, totalBytes: 0,
        chunks: (async function* () { yield new Uint8Array(1); })(),
      };
    },
  });
  await runFolderExportTask(f.env, p2Pipeline as any, {} as any, f.taskFor(id2) as any, {
    cancelCheckMs: 0, progressIntervalMs: 0,
  });
  assert.equal(f.row(id2).status, 'cancelled', JSON.stringify(f.row(id2)));
  assert.equal(f.bucket.objects.has(`exports/owner/${id2}.zip`), false);
});

test('runFolderExportTask 处理未配置桶、非 pending 任务、连接断开/超时与取消信号', async (context) => {
  // 未配置 BACKUPS 桶：直接标记 failed。
  const noBucket = fixture({ BACKUPS: undefined });
  context.after(() => noBucket.sqlite.close());
  const id0 = insertExportRow(noBucket.sqlite, { status: 'pending' });
  const p0 = fakePipeline({ async open() { throw new Error('should not connect'); } });
  await runFolderExportTask(noBucket.env, p0.pipeline as any, {} as any, {
    id: id0, accountId: 'owner', hostId: hostA, path: '/srv/data', objectKey: `exports/owner/${id0}.zip`,
    maxBytes: 1024, maxFiles: 10, retentionMs: 1000,
  }, { cancelCheckMs: 0, progressIntervalMs: 0 });
  const row0 = noBucket.sqlite.prepare('SELECT * FROM folder_exports WHERE id = ?').get(id0) as any;
  assert.equal(row0.status, 'failed');
  assert.match(row0.error, /BACKUPS/);
  assert.equal(p0.calls.established, 0);

  // 非 pending 任务不重复执行。
  const f = runnerFixture();
  context.after(() => f.sqlite.close());
  const readyId = insertExportRow(f.sqlite, { status: 'ready', sizeBytes: 1 });
  const pReady = fakePipeline({ async open() { throw new Error('should not connect'); } });
  await runFolderExportTask(f.env, pReady.pipeline as any, {} as any, f.taskFor(readyId) as any, {
    cancelCheckMs: 0, progressIntervalMs: 0,
  });
  assert.equal(pReady.calls.established, 0);
  assert.equal(f.row(readyId).status, 'ready');

  // SSH 会话在就绪前关闭：标记 failed 并触发 abort 信号。
  const id1 = f.insertTask();
  const closedId = f.insertTask();
  const p1 = fakePipeline({
    async open() { throw new Error('should not open'); },
    ready: new Promise<void>(() => {}),
    onEstablish(_session, hooks, establishOptions) {
      assert.equal(establishOptions.hostId, hostA);
      setTimeout(() => hooks.onClose({}), 5);
    },
  });
  await runFolderExportTask(f.env, p1.pipeline as any, {} as any, f.taskFor(id1) as any, {
    cancelCheckMs: 0, progressIntervalMs: 0, connectTimeoutMs: 1000,
  });
  const row1 = f.row(id1);
  assert.equal(row1.status, 'failed');
  assert.equal(row1.error, 'SSH 会话在导出开始前已断开。');
  assert.equal(p1.calls.signals[0].aborted, true);
  assert.equal(p1.calls.closed, 1);

  // 连接超时。
  const p2 = fakePipeline({
    async open() { throw new Error('should not open'); },
    ready: new Promise<void>(() => {}),
  });
  await runFolderExportTask(f.env, p2.pipeline as any, {} as any, f.taskFor(closedId) as any, {
    cancelCheckMs: 0, progressIntervalMs: 0, connectTimeoutMs: 10,
  });
  assert.equal(f.row(closedId).status, 'failed');
  assert.equal(f.row(closedId).error, '连接 SSH 超时。');

  // 会话建立后 assertActive 在关闭时抛错；onClose 中止信号并关闭虚拟通道。
  const id3 = f.insertTask();
  const p3 = fakePipeline({
    async open(_path, options, hooks) {
      options.assertActive();
      hooks.onClose({});
      assert.equal(p3.calls.signals[0].aborted, true);
      assert.throws(() => options.assertActive(), /SSH 会话已断开/);
      throw new Error('closed during scan');
    },
  });
  await runFolderExportTask(f.env, p3.pipeline as any, {} as any, f.taskFor(id3) as any, {
    cancelCheckMs: 0, progressIntervalMs: 0, connectTimeoutMs: 1000,
  });
  assert.equal(f.row(id3).status, 'failed');
  assert.equal(f.row(id3).error, 'closed during scan');

  // FolderExportCancelledError 在非 cancelled 状态下也会被归一为 cancelled。
  const id4 = f.insertTask();
  const p4 = fakePipeline({
    async open() { throw new FolderExportCancelledError(); },
  });
  await runFolderExportTask(f.env, p4.pipeline as any, {} as any, f.taskFor(id4) as any, {
    cancelCheckMs: 0, progressIntervalMs: 0,
  });
  assert.equal(f.row(id4).status, 'cancelled');
  assert.equal(f.row(id4).error, '已取消。');
});

class FakeFixedLengthStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;

  constructor(length: number) {
    let total = 0;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    this.readable = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    this.writable = new WritableStream<Uint8Array>({
      write(chunk) {
        total += chunk.length;
        if (total > length) throw new Error('FixedLengthStream overflow');
        controller.enqueue(chunk);
      },
      close() {
        if (total !== length) controller.error(new Error('FixedLengthStream length mismatch'));
        else controller.close();
      },
      abort(reason) {
        try { controller.error(reason); } catch { /* 已关闭 */ }
      },
    });
  }
}

test('runFolderExportTask 经 FixedLengthStream 按密文总长上传并传播加密流错误', async (context) => {
  const scope = globalThis as any;
  const original = scope.FixedLengthStream;
  scope.FixedLengthStream = FakeFixedLengthStream;
  context.after(() => {
    if (original === undefined) delete scope.FixedLengthStream;
    else scope.FixedLengthStream = original;
  });
  const f = runnerFixture();
  context.after(() => f.sqlite.close());

  const id = f.insertTask();
  const chunks = makeChunks(['fixed-', 'length-', 'path']);
  const { pipeline } = fakePipeline({
    async open() {
      return {
        filename: 'data.zip', rootName: 'data', size: chunks.size, fileCount: 3, totalBytes: chunks.size,
        chunks: chunks.generator(),
      };
    },
  });
  await runFolderExportTask(f.env, pipeline as any, {} as any, f.taskFor(id) as any, {
    cancelCheckMs: 0, progressIntervalMs: 0,
  });
  const row = f.row(id);
  assert.equal(row.status, 'ready');
  assert.equal(row.encrypted_size_bytes, folderExportEncryptedSize(chunks.size));
  const stored = f.bucket.objects.get(`exports/owner/${id}.zip`)!;
  assert.equal(stored.bytes.length, row.encrypted_size_bytes);
  const download = await f.route('owner', `/api/folder-exports/${id}/download`);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'fixed-length-path');

  // 流中途失败时 FixedLengthStream 可读端收到错误，任务清理半成品对象。
  const id2 = f.insertTask();
  const p2 = fakePipeline({
    async open() {
      return {
        filename: 'data.zip', rootName: 'data', size: 100, fileCount: 1, totalBytes: 100,
        chunks: (async function* () {
          yield new Uint8Array(Buffer.from('partial'));
          throw new Error('SFTP read failed');
        })(),
      };
    },
  });
  await runFolderExportTask(f.env, p2.pipeline as any, {} as any, f.taskFor(id2) as any, {
    cancelCheckMs: 0, progressIntervalMs: 0,
  });
  assert.equal(f.row(id2).status, 'failed');
  assert.equal(f.row(id2).error, 'SFTP read failed');
  assert.equal(f.bucket.objects.has(`exports/owner/${id2}.zip`), false);
});

test('旧明文导出行（migration 默认 encryption=none）仍可完整与 Range 下载', async (context) => {  const f = fixture();
  context.after(() => f.sqlite.close());
  const plaintext = Buffer.from('legacy-plain-zip-bytes-0123456789');
  const legacy = insertExportRow(f.sqlite, { status: 'ready', sizeBytes: plaintext.length, etag: 'legacy-etag' });
  const storedRow = f.sqlite.prepare('SELECT encryption, encryption_key, encrypted_size_bytes FROM folder_exports WHERE id = ?')
    .get(legacy) as any;
  assert.equal(storedRow.encryption, 'none');
  assert.equal(storedRow.encryption_key, null);
  assert.equal(storedRow.encrypted_size_bytes, 0);
  f.bucket.objects.set(`exports/owner/${legacy}.zip`, { bytes: plaintext, etag: 'legacy-etag' });

  const full = await f.route('owner', `/api/folder-exports/${legacy}/download`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-length'), String(plaintext.length));
  assert.equal(await full.text(), plaintext.toString('utf8'));

  const range = await f.route('owner', `/api/folder-exports/${legacy}/download`, {
    headers: { Range: 'bytes=7-15' },
  });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range'), `bytes 7-15/${plaintext.length}`);
  assert.equal(range.headers.get('content-length'), '9');
  assert.equal(await range.text(), plaintext.subarray(7, 16).toString('utf8'));
});

test('S3 流式分块加密导出：多块往返、Range 首/中/尾/单字节、完整性与密钥不泄露', async (context) => {
  const f = runnerFixture();
  context.after(() => f.sqlite.close());
  const total = FOLDER_EXPORT_CHUNK_SIZE * 2 + 7777;
  const plaintext = new Uint8Array(total);
  for (let i = 0; i < total; i++) plaintext[i] = (i * 31 + 17) & 0xff;
  const id = f.insertTask({ maxBytes: total + 1024, maxFiles: 10 });
  const task = f.taskFor(id, { maxBytes: total + 1024 });
  const sourceChunkSize = 64 * 1024;
  const { pipeline } = fakePipeline({
    async open() {
      return {
        filename: 'data.zip', rootName: 'data', size: total, fileCount: 5, totalBytes: total,
        chunks: (async function* () {
          for (let offset = 0; offset < total; offset += sourceChunkSize) {
            yield plaintext.slice(offset, Math.min(total, offset + sourceChunkSize));
          }
        })(),
      };
    },
  });
  await runFolderExportTask(f.env, pipeline as any, {} as any, task as any, {
    cancelCheckMs: 0, progressIntervalMs: 0,
  });

  const row = f.row(id);
  assert.equal(row.status, 'ready');
  assert.equal(row.encryption, 'v1');
  assert.equal(row.size_bytes, total);
  assert.equal(row.processed_bytes, total);
  const chunkCount = Math.ceil(total / FOLDER_EXPORT_CHUNK_SIZE);
  assert.ok(chunkCount > 2);
  const expectedCipherSize = FOLDER_EXPORT_HEADER_SIZE + total + chunkCount * FOLDER_EXPORT_TAG_SIZE;
  assert.equal(row.encrypted_size_bytes, expectedCipherSize);
  const stored = f.bucket.objects.get(task.objectKey)!;
  assert.equal(stored.bytes.length, expectedCipherSize);
  const header = parseFolderExportHeader(new Uint8Array(stored.bytes.subarray(0, FOLDER_EXPORT_HEADER_SIZE)));
  assert.equal(header.plaintextSize, total);
  assert.equal(header.chunkSize, FOLDER_EXPORT_CHUNK_SIZE);

  // 对象为密文：不包含明文前缀，也不包含包装密钥或原始文件密钥；任务 API 同样不返回密钥。
  assert.equal(stored.bytes.includes(Buffer.from(plaintext.subarray(0, 128))), false);
  assert.equal(JSON.stringify(stored.customMetadata).includes(row.encryption_key), false);
  const statusResponse = await f.route('owner', `/api/folder-exports/${id}`);
  const statusText = await statusResponse.text();
  assert.equal(statusText.includes(row.encryption_key), false);
  assert.equal(statusText.includes('encryption_key'), false);
  assert.equal(statusText.includes('v2.'), false);
  const rawKey = await unwrapFolderExportKey(row.encryption_key, f.env, 'owner', id);
  assert.equal(rawKey.length, 32);
  assert.equal(stored.bytes.includes(Buffer.from(rawKey)), false);
  assert.equal(statusText.includes(Buffer.from(rawKey).toString('base64')), false);
  rawKey.fill(0);

  // 完整下载流式解密后与明文完全一致。
  const full = await f.route('owner', `/api/folder-exports/${id}/download`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'application/zip');
  assert.equal(full.headers.get('content-length'), String(total));
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  const fullBytes = new Uint8Array(await full.arrayBuffer());
  assert.equal(fullBytes.length, total);
  assert.equal(Buffer.compare(Buffer.from(fullBytes), Buffer.from(plaintext)), 0);

  // Range：首部 / 跨块中部 / 尾部 / 单字节（块首与末尾）/ 后缀，均与整包切片一致。
  const ranges = [
    { header: 'bytes=0-1023', start: 0, end: 1023 },
    {
      header: `bytes=${FOLDER_EXPORT_CHUNK_SIZE - 100}-${FOLDER_EXPORT_CHUNK_SIZE + 5000}`,
      start: FOLDER_EXPORT_CHUNK_SIZE - 100,
      end: FOLDER_EXPORT_CHUNK_SIZE + 5000,
    },
    { header: `bytes=${total - 500}-`, start: total - 500, end: total - 1 },
    { header: `bytes=${FOLDER_EXPORT_CHUNK_SIZE}-${FOLDER_EXPORT_CHUNK_SIZE}`, start: FOLDER_EXPORT_CHUNK_SIZE, end: FOLDER_EXPORT_CHUNK_SIZE },
    { header: `bytes=${total - 1}-${total - 1}`, start: total - 1, end: total - 1 },
    { header: 'bytes=-777', start: total - 777, end: total - 1 },
  ];
  for (const { header: rangeHeader, start, end } of ranges) {
    const response = await f.route('owner', `/api/folder-exports/${id}/download`, {
      headers: { Range: rangeHeader },
    });
    assert.equal(response.status, 206, rangeHeader);
    assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${total}`, rangeHeader);
    assert.equal(response.headers.get('content-length'), String(end - start + 1), rangeHeader);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(bytes.length, end - start + 1, rangeHeader);
    assert.equal(
      Buffer.compare(Buffer.from(bytes), Buffer.from(plaintext.subarray(start, end + 1))),
      0,
      rangeHeader,
    );
  }
  const unsatisfiable = await f.route('owner', `/api/folder-exports/${id}/download`, {
    headers: { Range: `bytes=${total}-` },
  });
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get('content-range'), `bytes */${total}`);

  // 错误密钥下载明确失败且错误响应不回显密文/包装密钥。
  const originalKey = (f.env as any).ENCRYPTION_KEY;
  (f.env as any).ENCRYPTION_KEY = Buffer.alloc(32, 99).toString('base64');
  const wrongKey = await f.route('owner', `/api/folder-exports/${id}/download`);
  assert.equal(wrongKey.status, 500);
  const wrongKeyText = await wrongKey.text();
  assert.match(wrongKeyText, /解密失败/);
  assert.equal(wrongKeyText.includes(row.encryption_key), false);
  (f.env as any).ENCRYPTION_KEY = originalKey;

  // 篡改块 1：完整下载与覆盖该块的 Range 都失败并给出明确错误，不静默输出损坏数据。
  const chunk1Start = FOLDER_EXPORT_HEADER_SIZE + FOLDER_EXPORT_CHUNK_SIZE + FOLDER_EXPORT_TAG_SIZE;
  const tampered = Buffer.from(stored.bytes);
  tampered[chunk1Start + 10] ^= 0xff;
  f.bucket.objects.set(task.objectKey, { bytes: tampered, etag: stored.etag });
  const tamperedFull = await f.route('owner', `/api/folder-exports/${id}/download`);
  assert.equal(tamperedFull.status, 200);
  await assert.rejects(async () => { await tamperedFull.arrayBuffer(); }, /数据块 #1|篡改/);
  const tamperedRange = await f.route('owner', `/api/folder-exports/${id}/download`, {
    headers: { Range: `bytes=${FOLDER_EXPORT_CHUNK_SIZE + 100}-${FOLDER_EXPORT_CHUNK_SIZE + 200}` },
  });
  assert.equal(tamperedRange.status, 206);
  await assert.rejects(async () => { await tamperedRange.arrayBuffer(); }, /数据块 #1|篡改/);
  // 未覆盖篡改块的 Range 仍可正常解密。
  const untouchedRange = await f.route('owner', `/api/folder-exports/${id}/download`, {
    headers: { Range: 'bytes=0-15' },
  });
  assert.equal(untouchedRange.status, 206);
  assert.equal(
    Buffer.compare(Buffer.from(new Uint8Array(await untouchedRange.arrayBuffer())), Buffer.from(plaintext.subarray(0, 16))),
    0,
  );

  // 截断对象在响应前被拒绝（头部/总长校验）。
  f.bucket.objects.set(task.objectKey, { bytes: stored.bytes.subarray(0, stored.bytes.length - 20), etag: stored.etag });
  const truncated = await f.route('owner', `/api/folder-exports/${id}/download`);
  assert.equal(truncated.status, 500);
  assert.equal((await truncated.json() as any).code, 'folder_export_corrupted');

  // 篡改对象头部魔数同样在响应前明确拒绝。
  const badHeader = Buffer.from(stored.bytes);
  badHeader[0] = 0x00;
  f.bucket.objects.set(task.objectKey, { bytes: badHeader, etag: stored.etag });
  const badHeaderResponse = await f.route('owner', `/api/folder-exports/${id}/download`);
  assert.equal(badHeaderResponse.status, 500);
  assert.equal((await badHeaderResponse.json() as any).code, 'folder_export_corrupted');
});
