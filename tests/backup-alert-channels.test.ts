/**
 * D7：云端快照/恢复覆盖告警渠道（alert_channels）测试。
 *
 * 覆盖：
 * - 快照收集：2 个渠道（generic 带 token、telegram 带 chatId）进入 alertChannels 段，
 *   解密快照载荷字段白名单与明文 URL/令牌正确，R2 对象不泄漏明文；0 渠道为空数组；
 *   密文损坏整体失败（backup_decrypt_failed）；超过 20 条上限整体失败（backup_invalid_source）；
 *   仅持有告警渠道的账户也会被定时备份入口纳入。
 * - 恢复校验：非法 type/url（http、userinfo）/events/超上限/非法 extra/重复 id 等按
 *   backup_invalid_data 拒绝整个快照；旧快照缺少 alertChannels 段视为空且保持现状。
 * - 一键恢复：新增/更新/删除（与 hosts/keychain/snippets 的按 id 增改删语义一致）、
 *   dryRun 不写库、恢复后 AAD `alert-channel:<id>:url|token` 可解密、URL 掩码正常、
 *   事件路由与 sendAlertChannelMessage 用恢复出的 URL/令牌发送、created_at/updated_at 保留、
 *   last_test_at/last_result 置 NULL、跨账户隔离、密钥轮换后用新写密钥重新加密。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const serverBundle = await build({
  stdin: {
    contents: `export * from './src/backups/snapshot.ts';
      export * from './src/backups/route.ts';
      export * from './src/notifications/alert-channels.ts';
      export { encryptHost, decryptHost, encryptBytes, decryptBytes } from './src/accounts/crypto.ts';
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
const server = await import(`data:text/javascript;base64,${Buffer.from(serverBundle.outputFiles[0].text).toString('base64')}`) as any;
const {
  backupsRoute, collectSnapshotData, readBackupSnapshot, encryptSnapshot, decryptSnapshotEnvelope,
  validateRestoreData, runBackupSnapshot, runBackupTask,
  encryptHost, decryptHost, encryptBytes, decryptBytes,
  alertChannelsRoute, sendAlertEventToAccount, sendAlertChannelMessage,
  apiFailure,
} = server;

const MIGRATIONS = readdirSync(new URL('../migrations', import.meta.url))
  .filter((name) => name.endsWith('.sql')).sort();
const KEY = Buffer.alloc(32, 41).toString('base64');
const OWNER = 'owner';
const OTHER = 'other';
const NOW = 1_800_000_000_000;
const ORIGIN = 'https://ssh.example.com';

const ids = {
  generic: '11111111-1111-4111-8111-111111111111',
  telegram: '22222222-2222-4222-8222-222222222222',
  extra: '33333333-3333-4333-8333-333333333333',
  host: '44444444-4444-4444-8444-444444444444',
  hostOther: '55555555-5555-4555-8555-555555555555',
};

const genericUrl = 'https://hooks.example.com/services/SECRETPATH?token=SECRETQUERY';
const genericToken = '{{SECRET_2k9s4v1m}}';
const telegramUrl = 'https://api.telegram.org/botBOTSECRETTOKEN/sendMessage';

interface SeedChannel {
  id: string;
  accountId?: string;
  name: string;
  type: string;
  url: string;
  token?: string | null;
  chatId?: string | null;
  template?: string | null;
  extra?: Record<string, unknown> | null;
  events: string[];
  enabled?: boolean;
  createdAt: number;
  updatedAt: number;
  lastTestAt?: number | null;
  lastResult?: string | null;
}

function fixture(overrides: Record<string, unknown> = {}) {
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
  const objects = new Map<string, string>();
  const bucket = {
    async put(key: string, body: string) { objects.set(key, body); return { key }; },
    async get(key: string) {
      const body = objects.get(key);
      return body === undefined ? null : { async text() { return body; } };
    },
    async delete(keys: string | string[]) {
      for (const key of (Array.isArray(keys) ? keys : [keys])) objects.delete(key);
    },
  };
  const batch = async (statements: any[]) => {
    sqlite.exec('BEGIN');
    try {
      const results: unknown[] = [];
      for (const statement of statements) results.push(await statement.run());
      sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      try { sqlite.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  };
  const env = {
    ENCRYPTION_KEY: KEY,
    DB: { prepare, batch },
    BACKUPS: bucket,
    CRON_BACKUP_ENABLED: 'true',
    ...overrides,
  } as any;
  return { sqlite, env, bucket, objects, prepare };
}

async function insertAlertChannel(sqlite: DatabaseSync, env: any, channel: SeedChannel): Promise<void> {
  const accountId = channel.accountId ?? OWNER;
  const urlEncrypted = await encryptBytes(
    new TextEncoder().encode(channel.url), env, accountId, `alert-channel:${channel.id}:url`,
  );
  const tokenEncrypted = channel.token === undefined || channel.token === null
    ? null
    : await encryptBytes(new TextEncoder().encode(channel.token), env, accountId, `alert-channel:${channel.id}:token`);
  sqlite.prepare(
    `INSERT INTO alert_channels(id, account_id, name, type, url_encrypted, token_encrypted, chat_id,
       template, extra, events, enabled, created_at, updated_at, last_test_at, last_result)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    channel.id, accountId, channel.name, channel.type, urlEncrypted, tokenEncrypted,
    channel.chatId ?? null, channel.template ?? null,
    channel.extra === undefined || channel.extra === null ? null : JSON.stringify(channel.extra),
    JSON.stringify(channel.events), channel.enabled === false ? 0 : 1,
    channel.createdAt, channel.updatedAt, channel.lastTestAt ?? null, channel.lastResult ?? null,
  );
}

function genericSeed(overrides: Partial<SeedChannel> = {}): SeedChannel {
  return {
    id: ids.generic,
    name: 'Ops Generic',
    type: 'generic',
    url: genericUrl,
    token: genericToken,
    chatId: null,
    template: '{{title}} :: {{body}} :: {{counts}}',
    extra: { channel: 'ops', nested: { level: 2 } },
    events: ['host_offline', 'cert_expiring'],
    enabled: true,
    createdAt: NOW - 10_000,
    updatedAt: NOW - 5_000,
    lastTestAt: NOW - 2_000,
    lastResult: 'ok',
    ...overrides,
  };
}

function telegramSeed(overrides: Partial<SeedChannel> = {}): SeedChannel {
  return {
    id: ids.telegram,
    name: 'TG Ops',
    type: 'telegram',
    url: telegramUrl,
    token: null,
    chatId: '-1001234567890',
    template: null,
    extra: null,
    events: ['scheduled_batch_failed'],
    enabled: false,
    createdAt: NOW - 8_000,
    updatedAt: NOW - 4_000,
    lastTestAt: null,
    lastResult: null,
    ...overrides,
  };
}

async function seedChannels(sqlite: DatabaseSync, env: any): Promise<void> {
  await insertAlertChannel(sqlite, env, genericSeed());
  await insertAlertChannel(sqlite, env, telegramSeed());
}

async function seedHost(sqlite: DatabaseSync, env: any, accountId = OWNER, id = ids.host): Promise<void> {
  const encrypted = await encryptHost({
    name: '主机', group: '', host: '192.0.2.10', port: 22, username: 'ops', authMethod: 'password',
    password: 'secret', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
    location: null,
  }, env, accountId, id);
  sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(id, accountId, encrypted, NOW);
}

async function callRoute(
  env: any, accountId: string, method: string, pathname: string, body?: unknown,
): Promise<Response> {
  const headers = new Headers();
  let requestBody: string | undefined;
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json');
    requestBody = JSON.stringify(body);
  }
  const request = new Request(`${ORIGIN}${pathname}`, { method, headers, body: requestBody });
  try {
    return await backupsRoute(request, env, accountId, pathname);
  } catch (error) {
    return apiFailure(error);
  }
}

async function createSnapshot(f: ReturnType<typeof fixture>, accountId = OWNER): Promise<{ jobId: string; data: any }> {
  const response = await callRoute(f.env, accountId, 'POST', '/api/backups');
  assert.equal(response.status, 201, '手动创建快照应成功');
  const body = await response.json() as any;
  const { data } = await readBackupSnapshot(f.env, accountId, body.backup.id);
  return { jobId: body.backup.id, data };
}

async function createRawSnapshot(f: ReturnType<typeof fixture>, accountId: string, data: unknown): Promise<string> {
  const body = await encryptSnapshot(f.env, accountId, data as any);
  const jobId = crypto.randomUUID();
  const objectKey = `backups/${accountId}/${jobId}.json`;
  await f.bucket.put(objectKey, body);
  f.sqlite.prepare(
    `INSERT INTO backup_jobs(id, account_id, object_key, trigger_type, status, size_bytes, host_count, keychain_count, error, created_at)
     VALUES (?, ?, ?, 'manual', 'ok', ?, 0, 0, NULL, ?)`,
  ).run(jobId, accountId, objectKey, body.length, NOW);
  return jobId;
}

function channelRows(sqlite: DatabaseSync, accountId = OWNER): any[] {
  return sqlite.prepare('SELECT * FROM alert_channels WHERE account_id = ? ORDER BY id').all(accountId) as any[];
}

async function decryptRowSecret(env: any, accountId: string, id: string, kind: 'url' | 'token', ciphertext: string): Promise<string> {
  const bytes = await decryptBytes(ciphertext, env, accountId, `alert-channel:${id}:${kind}`);
  return new TextDecoder().decode(bytes);
}

test('D7 快照收集：2 个告警渠道进入 alertChannels 段，字段白名单与明文 URL/令牌正确且对象不泄漏', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedHost(f.sqlite, f.env);
  await seedChannels(f.sqlite, f.env);

  const result = await runBackupSnapshot(f.env, OWNER, { trigger: 'manual', now: NOW });
  assert.equal(result.status, 'ok');
  assert.equal(result.alertChannelCount, 2);
  assert.equal(result.hostCount, 1);

  // R2 对象为整体密文：URL/令牌/名称/chatId 均不以明文出现。
  const body = f.objects.get(`backups/${OWNER}/${result.jobId}.json`)!;
  for (const secret of [genericUrl, genericToken, telegramUrl, 'BOTSECRETTOKEN', 'Ops Generic', 'TG Ops', '-1001234567890']) {
    assert.equal(body.includes(secret), false, `snapshot leaked ${secret}`);
  }

  const { data } = await readBackupSnapshot(f.env, OWNER, result.jobId);
  assert.equal(data.alertChannels?.length, 2);
  const [generic, telegram] = data.alertChannels!;
  assert.deepEqual(generic, {
    id: ids.generic,
    name: 'Ops Generic',
    type: 'generic',
    url: genericUrl,
    token: genericToken,
    template: '{{title}} :: {{body}} :: {{counts}}',
    extra: { channel: 'ops', nested: { level: 2 } },
    events: ['host_offline', 'cert_expiring'],
    enabled: true,
    createdAt: NOW - 10_000,
    updatedAt: NOW - 5_000,
  });
  assert.deepEqual(telegram, {
    id: ids.telegram,
    name: 'TG Ops',
    type: 'telegram',
    url: telegramUrl,
    chatId: '-1001234567890',
    events: ['scheduled_batch_failed'],
    enabled: false,
    createdAt: NOW - 8_000,
    updatedAt: NOW - 4_000,
  });
  // 可选字段为 null 时省略（字段白名单不包含未设置的 chatId/token 等）。
  assert.equal('chatId' in generic, false);
  assert.equal('token' in telegram, false);
  assert.equal('extra' in telegram, false);

  // 0 个渠道：alertChannels 为空数组，计数为 0。
  f.sqlite.exec('DELETE FROM alert_channels');
  const emptyData = await collectSnapshotData(f.env, OWNER, NOW + 1_000);
  assert.deepEqual(emptyData.alertChannels, []);
  const emptyRun = await runBackupSnapshot(f.env, OWNER, { now: NOW + 2_000 });
  assert.equal(emptyRun.alertChannelCount, 0);

  // 仅持有告警渠道的账户也会被定时备份入口纳入。
  await seedChannels(f.sqlite, f.env);
  f.sqlite.exec('DELETE FROM hosts');
  const summary = await runBackupTask(f.env, NOW + 3_000);
  assert.equal(summary.accounts, 1);
  assert.equal(summary.created, 1);
});

test('D7 快照收集：渠道密文损坏整体失败，超过上限整体失败，不产出缺渠道快照', async (context) => {
  for (const kind of ['url', 'token'] as const) {
    const f = fixture();
    context.after(() => f.sqlite.close());
    await seedHost(f.sqlite, f.env);
    await seedChannels(f.sqlite, f.env);
    const column = kind === 'url' ? 'url_encrypted' : 'token_encrypted';
    f.sqlite.prepare(`UPDATE alert_channels SET ${column} = ? WHERE id = ?`).run('v2.kid.broken.cipher', ids.generic);
    const result = await runBackupSnapshot(f.env, OWNER, { now: NOW });
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', new RegExp(`告警渠道 ${ids.generic} 的密文无法解密`));
    assert.equal(f.objects.size, 0, '失败时不应写入 R2 对象');
    const row = f.sqlite.prepare("SELECT status, error, object_key FROM backup_jobs ORDER BY created_at DESC LIMIT 1").get() as any;
    assert.equal(row.status, 'failed');
    assert.equal(row.object_key, '');
    const collected = await collectSnapshotData(f.env, OWNER, NOW).catch((error: any) => error);
    assert.equal(collected.code, 'backup_decrypt_failed');
    assert.match(collected.message, new RegExp(`告警渠道 ${ids.generic} 的密文无法解密`));
  }

  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedHost(f.sqlite, f.env);
  for (let index = 0; index < 21; index++) {
    await insertAlertChannel(f.sqlite, f.env, genericSeed({
      id: `aaaaaaaa-0000-4000-8000-${String(index).padStart(12, '0')}`,
      name: `渠道 ${index}`,
      token: null,
    }));
  }
  const tooMany = await runBackupSnapshot(f.env, OWNER, { now: NOW });
  assert.equal(tooMany.status, 'failed');
  assert.match(tooMany.error ?? '', /告警渠道超过 20 条上限/);
  assert.equal(f.objects.size, 0);

  // 源行数据不完整（非法类型）同样整体失败并给出 backup_invalid_source。
  f.sqlite.exec('DELETE FROM alert_channels');
  await insertAlertChannel(f.sqlite, f.env, genericSeed({ type: 'email' }));
  const invalid = await collectSnapshotData(f.env, OWNER, NOW).catch((error: any) => error);
  assert.equal(invalid.code, 'backup_invalid_source');
  assert.match(invalid.message, new RegExp(`告警渠道 ${ids.generic} 的数据不完整`));
});

test('D7 恢复校验：非法 type/url/events/extra/超上限/重复 id 等按 backup_invalid_data 整体拒绝', async (context) => {
  const validChannel = {
    id: ids.generic,
    name: 'Ops Generic',
    type: 'generic',
    url: genericUrl,
    token: genericToken,
    chatId: null,
    template: null,
    extra: { a: 1 },
    events: ['host_offline'],
    enabled: true,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const base = () => ({
    format: 'edgessh-backup-data', version: 1, exportedAt: new Date(NOW).toISOString(),
    hosts: [], keychain: [], alertChannels: [structuredClone(validChannel)],
  });
  // 合法条目（含 null 可选字段）与缺失 alertChannels 段均通过。
  validateRestoreData(base());
  validateRestoreData({ format: 'edgessh-backup-data', version: 1, exportedAt: new Date(NOW).toISOString(), hosts: [], keychain: [] });

  const tooMany = Array.from({ length: 21 }, (_, index) => ({
    ...validChannel, id: `aaaaaaaa-0000-4000-8000-${String(index).padStart(12, '0')}`,
  }));
  const cases: Array<[string, (data: any) => void]> = [
    ['type', (data) => { data.alertChannels[0].type = 'email'; }],
    ['url http', (data) => { data.alertChannels[0].url = 'http://hooks.example.com/x'; }],
    ['url userinfo', (data) => { data.alertChannels[0].url = 'https://user:password@hooks.example.com/x'; }],
    ['events unknown', (data) => { data.alertChannels[0].events = ['unknown_event']; }],
    ['events not array', (data) => { data.alertChannels[0].events = 'host_offline'; }],
    ['over limit', (data) => { data.alertChannels = tooMany; }],
    ['extra not object', (data) => { data.alertChannels[0].extra = 'nope'; }],
    ['extra array', (data) => { data.alertChannels[0].extra = [1, 2]; }],
    ['extra too large', (data) => { data.alertChannels[0].extra = { blob: 'x'.repeat(2001) }; }],
    ['name empty', (data) => { data.alertChannels[0].name = '   '; }],
    ['name too long', (data) => { data.alertChannels[0].name = 'x'.repeat(81); }],
    ['id not uuid', (data) => { data.alertChannels[0].id = 'not-a-uuid'; }],
    ['duplicate id', (data) => { data.alertChannels = [data.alertChannels[0], { ...data.alertChannels[0] }]; }],
    ['token too long', (data) => { data.alertChannels[0].token = 'x'.repeat(513); }],
    ['chatId invalid', (data) => { data.alertChannels[0].chatId = 'not a chat id'; }],
    ['template too long', (data) => { data.alertChannels[0].template = 'x'.repeat(2001); }],
    ['enabled not bool', (data) => { data.alertChannels[0].enabled = 'yes'; }],
    ['createdAt not number', (data) => { data.alertChannels[0].createdAt = 'now'; }],
    ['updatedAt negative', (data) => { data.alertChannels[0].updatedAt = -1; }],
    ['telegram missing chatId', (data) => { data.alertChannels[0].type = 'telegram'; }],
    ['alertChannels not array', (data) => { data.alertChannels = 'nope'; }],
  ];
  for (const [label, mutate] of cases) {
    const data = base();
    mutate(data);
    assert.throws(
      () => validateRestoreData(data),
      (error: any) => error?.code === 'backup_invalid_data' && error?.status === 500,
      `应拒绝：${label}`,
    );
  }

  // 快照信封解密阶段也校验可选段必须是数组且不超上限。
  const f = fixture();
  context.after(() => f.sqlite.close());
  const notArray = await encryptSnapshot(f.env, OWNER, {
    format: 'edgessh-backup-data', version: 1, exportedAt: new Date(NOW).toISOString(),
    hosts: [], keychain: [], alertChannels: 'nope',
  } as any);
  await assert.rejects(() => decryptSnapshotEnvelope(f.env, OWNER, notArray), (error: any) => error.code === 'backup_invalid_data');
  const overLimit = await encryptSnapshot(f.env, OWNER, {
    format: 'edgessh-backup-data', version: 1, exportedAt: new Date(NOW).toISOString(),
    hosts: [], keychain: [], alertChannels: tooMany,
  } as any);
  await assert.rejects(() => decryptSnapshotEnvelope(f.env, OWNER, overLimit), (error: any) => error.code === 'backup_invalid_data');
});

test('D7 一键恢复：按 id 增改删告警渠道、AAD 重新加密、掩码/路由/发送可用、dryRun 不写库、跨账户隔离', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedHost(f.sqlite, f.env);
  await seedChannels(f.sqlite, f.env);
  await insertAlertChannel(f.sqlite, f.env, telegramSeed({
    id: ids.hostOther, accountId: OTHER, name: '其他账户渠道', chatId: '-100999',
  }));
  const otherBefore = channelRows(f.sqlite, OTHER);

  const { jobId, data: originalData } = await createSnapshot(f);
  assert.equal(originalData.alertChannels?.length, 2);

  // 改删 owner 渠道：篡改 generic、删除 telegram、新增 extra。
  const tamperedUrl = await encryptBytes(
    new TextEncoder().encode('https://hooks.example.com/tampered'), f.env, OWNER, `alert-channel:${ids.generic}:url`,
  );
  f.sqlite.prepare(
    `UPDATE alert_channels SET name = '被篡改', url_encrypted = ?, events = '[]', enabled = 0,
       last_test_at = ?, last_result = 'http_500', created_at = ?, updated_at = ? WHERE id = ? AND account_id = ?`,
  ).run(tamperedUrl, NOW + 123, NOW + 50, NOW + 60, ids.generic, OWNER);
  f.sqlite.prepare('DELETE FROM alert_channels WHERE id = ? AND account_id = ?').run(ids.telegram, OWNER);
  await insertAlertChannel(f.sqlite, f.env, genericSeed({
    id: ids.extra, name: '多余渠道', token: 'extra-token', events: ['cron_alert'], createdAt: NOW + 1, updatedAt: NOW + 1,
  }));

  const beforeDryRun = channelRows(f.sqlite);
  const dryResponse = await callRoute(f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true, dryRun: true });
  assert.equal(dryResponse.status, 200);
  const dry = await dryResponse.json() as any;
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.applied, []);
  assert.deepEqual(dry.tables.alertChannels, { current: 2, snapshot: 2, toAdd: 1, toUpdate: 1, toDelete: 1 });
  assert.deepEqual(channelRows(f.sqlite), beforeDryRun, 'dryRun 不应写库');

  const preview = await (await callRoute(f.env, OWNER, 'GET', `/api/backups/${jobId}/preview-restore`)).json() as any;
  assert.deepEqual(preview.tables, dry.tables);
  assert.deepEqual(channelRows(f.sqlite), beforeDryRun, 'preview 不应写库');

  // 跨账户：other 不能读取/恢复 owner 的快照（统一 404），owner 恢复也不触碰 other 的渠道。
  const cross = await callRoute(f.env, OTHER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true });
  assert.equal(cross.status, 404);
  const body = f.objects.get(`backups/${OWNER}/${jobId}.json`)!;
  await assert.rejects(() => decryptSnapshotEnvelope(f.env, OTHER, body), /不属于当前工作区/);

  const restoreResponse = await callRoute(f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true });
  assert.equal(restoreResponse.status, 200);
  const restored = await restoreResponse.json() as any;
  assert.equal(restored.ok, true);
  assert.equal(restored.dryRun, false);
  assert.deepEqual(restored.tables, dry.tables);
  assert.deepEqual([...restored.applied].sort(), ['alertChannels', 'forwardRules', 'hosts', 'keychain', 'scheduledJobs', 'snippets']);

  // 渠道恢复为快照状态：generic 更新、telegram 新增、extra 删除；other 不受影响。
  const rows = channelRows(f.sqlite);
  assert.deepEqual(rows.map((row) => row.id), [ids.generic, ids.telegram]);
  const genericRow = rows[0];
  const telegramRow = rows[1];
  assert.equal(genericRow.name, 'Ops Generic');
  assert.equal(genericRow.type, 'generic');
  assert.equal(genericRow.enabled, 1);
  assert.equal(genericRow.chat_id, null);
  assert.equal(genericRow.template, '{{title}} :: {{body}} :: {{counts}}');
  assert.deepEqual(JSON.parse(genericRow.extra), { channel: 'ops', nested: { level: 2 } });
  assert.deepEqual(JSON.parse(genericRow.events), ['host_offline', 'cert_expiring']);
  assert.equal(genericRow.created_at, NOW - 10_000, 'created_at 应保留快照值');
  assert.equal(genericRow.updated_at, NOW - 5_000, 'updated_at 应保留快照值');
  assert.equal(genericRow.last_test_at, null, 'last_test_at 恢复为 NULL');
  assert.equal(genericRow.last_result, null, 'last_result 恢复为 NULL');
  assert.match(String(genericRow.url_encrypted), /^v2\./);
  assert.match(String(genericRow.token_encrypted), /^v2\./);
  assert.equal(
    await decryptRowSecret(f.env, OWNER, ids.generic, 'url', genericRow.url_encrypted), genericUrl,
  );
  assert.equal(
    await decryptRowSecret(f.env, OWNER, ids.generic, 'token', genericRow.token_encrypted), genericToken,
  );
  assert.equal(telegramRow.name, 'TG Ops');
  assert.equal(telegramRow.type, 'telegram');
  assert.equal(telegramRow.enabled, 0);
  assert.equal(telegramRow.chat_id, '-1001234567890');
  assert.equal(telegramRow.token_encrypted, null, 'token 为 null 时写 NULL');
  assert.deepEqual(JSON.parse(telegramRow.events), ['scheduled_batch_failed']);
  assert.equal(telegramRow.created_at, NOW - 8_000);
  assert.equal(telegramRow.updated_at, NOW - 4_000);
  assert.equal(
    await decryptRowSecret(f.env, OWNER, ids.telegram, 'url', telegramRow.url_encrypted), telegramUrl,
  );
  assert.deepEqual(channelRows(f.sqlite, OTHER), otherBefore, '其他账户的告警渠道不应被修改');

  // 收集结果与快照一致（逐字段比对）。
  const after = await collectSnapshotData(f.env, OWNER, NOW + 1_000);
  assert.deepEqual(after.alertChannels, originalData.alertChannels);

  // 列表接口：掩码 URL、hasToken、事件与数量正常，且不回显明文 URL/令牌。
  const listedResponse = await alertChannelsRoute(
    new Request(`${ORIGIN}/api/alert-channels`, { method: 'GET' }), f.env, OWNER, '/api/alert-channels',
  );
  assert.equal(listedResponse.status, 200);
  const listed = await listedResponse.json() as any;
  assert.equal(listed.channels.length, 2);
  assert.equal(listed.channels[0].maskedUrl, 'https://hooks.example.com/****');
  assert.equal(listed.channels[0].hasToken, true);
  assert.deepEqual(listed.channels[0].events, ['host_offline', 'cert_expiring']);
  assert.equal(listed.channels[1].maskedUrl, 'https://api.telegram.org/****');
  assert.equal(listed.channels[1].hasToken, false);
  const listedText = JSON.stringify(listed);
  for (const secret of [genericUrl, 'SECRETPATH', genericToken, 'BOTSECRETTOKEN']) {
    assert.equal(listedText.includes(secret), false, `list leaked ${secret}`);
  }

  // 事件路由生效：host_offline 只命中 generic，使用恢复出的 URL 与 Bearer 令牌发送。
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const fetchStub = (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return new Response('{}', { status: 200 });
  }) as any;
  const dispatched = await sendAlertEventToAccount(
    f.env, OWNER, 'host_offline',
    { title: '主机离线', text: '主机离线告警', timestamp: NOW, counts: { offline: 1 } },
    { fetchImpl: fetchStub, sleep: async () => {} },
  );
  assert.equal(dispatched.configured, true);
  assert.equal(dispatched.matched, 1);
  assert.equal(dispatched.sent, 1);
  assert.equal(dispatched.failed, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, genericUrl);
  assert.equal(calls[0].headers.Authorization, `Bearer ${genericToken}`);
  assert.equal(JSON.parse(calls[0].body).event, 'host_offline');

  // sendAlertChannelMessage：用恢复出的 URL/令牌构造渠道发送，断言 Bearer 头与 URL 来自恢复数据。
  const directCalls: Array<{ url: string; headers: Record<string, string> }> = [];
  const directFetch = (async (url: string, init: any) => {
    directCalls.push({ url, headers: init.headers });
    return new Response('ok', { status: 200 });
  }) as any;
  const sent = await sendAlertChannelMessage(f.env, {
    id: ids.generic,
    accountId: OWNER,
    name: genericRow.name,
    type: 'generic',
    url: await decryptRowSecret(f.env, OWNER, ids.generic, 'url', genericRow.url_encrypted),
    token: await decryptRowSecret(f.env, OWNER, ids.generic, 'token', genericRow.token_encrypted),
    events: JSON.parse(genericRow.events),
    enabled: true,
    createdAt: genericRow.created_at,
    updatedAt: genericRow.updated_at,
  }, {
    title: '测试', text: '测试消息', timestamp: NOW, counts: {}, event: 'cron_alert',
  }, { fetchImpl: directFetch, sleep: async () => {} });
  assert.equal(sent.sent, true);
  assert.equal(sent.attempts, 1);
  assert.equal(directCalls.length, 1);
  assert.equal(directCalls[0].url, genericUrl);
  assert.equal(directCalls[0].headers.Authorization, `Bearer ${genericToken}`);
});

test('D7 旧快照（无 alertChannels 段）恢复成功且不动现有渠道', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedChannels(f.sqlite, f.env);
  const before = channelRows(f.sqlite);
  const legacyData = {
    format: 'edgessh-backup-data', version: 1, exportedAt: new Date(NOW).toISOString(),
    hosts: [{
      id: ids.host, name: '旧主机', group: '', host: '10.0.0.9', port: 22, username: 'ops',
      authMethod: 'password', password: 'legacy', initialCommand: '',
      termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
    }],
    keychain: [],
  };
  const legacyJobId = await createRawSnapshot(f, OWNER, legacyData);
  const dry = await (await callRoute(f.env, OWNER, 'POST', `/api/backups/${legacyJobId}/restore`, { confirm: true, dryRun: true })).json() as any;
  assert.deepEqual(dry.tables.alertChannels, { current: 2, snapshot: 2, toAdd: 0, toUpdate: 0, toDelete: 0 });
  assert.deepEqual(dry.applied, []);

  const restored = await callRoute(f.env, OWNER, 'POST', `/api/backups/${legacyJobId}/restore`, { confirm: true });
  assert.equal(restored.status, 200);
  const result = await restored.json() as any;
  assert.deepEqual([...result.applied].sort(), ['hosts', 'keychain']);
  assert.deepEqual(channelRows(f.sqlite), before, '旧快照恢复不应改动现有告警渠道');
  const after = await collectSnapshotData(f.env, OWNER, NOW + 1_000);
  assert.equal(after.alertChannels?.length, 2);
});

test('D7 密钥轮换：旧快照可恢复告警渠道，写回 D1 用当前写密钥重新加密', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedHost(f.sqlite, f.env);
  await seedChannels(f.sqlite, f.env);
  const { jobId } = await createSnapshot(f);
  f.sqlite.exec('DELETE FROM alert_channels');

  const newKey = Buffer.alloc(32, 88).toString('base64');
  const rotatingEnv = { ...f.env, ENCRYPTION_KEY: '', ENCRYPTION_KEYS: `new:${newKey},old:${KEY}` };
  const restored = await callRoute(rotatingEnv, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true });
  assert.equal(restored.status, 200);
  const rows = channelRows(f.sqlite);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.match(String(row.url_encrypted), /^v2\.new\./);
  }
  assert.match(String(rows[0].token_encrypted), /^v2\.new\./);

  // 仅保留新密钥也能解密恢复后的渠道密文（AAD 仍绑定账户与 alert-channel:<id>:url|token）。
  const newOnlyEnv = { ...f.env, ENCRYPTION_KEY: '', ENCRYPTION_KEYS: `new:${newKey}` };
  assert.equal(await decryptRowSecret(newOnlyEnv, OWNER, ids.generic, 'url', rows[0].url_encrypted), genericUrl);
  assert.equal(await decryptRowSecret(newOnlyEnv, OWNER, ids.generic, 'token', rows[0].token_encrypted), genericToken);
  assert.equal(await decryptRowSecret(newOnlyEnv, OWNER, ids.telegram, 'url', rows[1].url_encrypted), telegramUrl);
});
