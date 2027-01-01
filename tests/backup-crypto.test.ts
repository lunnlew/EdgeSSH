import test from 'node:test';
import { setLanguage } from '../frontend/src/shared/i18n.ts';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import {
  decryptBackupText, encryptBackupPayload, isBackupDataFile, sanitizeBackupData, validateBackupPassphrase,
  type BackupHostData, type BackupKeychainEntry,
} from '../frontend/src/features/hosts/backup/crypto.ts';
import { pemKeyFixture } from './fixtures/pem-keys.ts';

const passphrase = 'correct horse battery staple';
const sampleHost: BackupHostData = {
  name: 'demo', group: '生产', host: '192.0.2.10', port: 2222, username: 'deploy',
  authMethod: 'publickey', keychainId: 'key-old', initialCommand: '', termType: 'xterm-256color',
  encoding: 'utf-8', fingerprint: '',
};
const sampleKeychain: BackupKeychainEntry[] = [{
  id: 'key-old', name: 'deploy key', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nTEST\n-----END OPENSSH PRIVATE KEY-----',
}];

function nodeEncrypt(payload: { hosts: unknown[]; keychain: unknown[] }, password: string): string {
  const plaintext = Buffer.from(JSON.stringify({
    format: 'edgessh-backup-data', version: 1, exportedAt: new Date().toISOString(), ...payload,
  }), 'utf8');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('edgessh-backup:v1'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${JSON.stringify({
    format: 'edgessh-backup', version: 1, createdAt: new Date().toISOString(),
    kdf: { name: 'scrypt', N: 32768, r: 8, p: 1, salt: salt.toString('base64') },
    cipher: { name: 'aes-256-gcm', iv: iv.toString('base64'), tag: tag.toString('base64') },
    ciphertext: ciphertext.toString('base64'),
  }, null, 2)}\n`;
}

function nodeDecrypt(text: string, password: string): any {
  const envelope = JSON.parse(text);
  const key = scryptSync(password, Buffer.from(envelope.kdf.salt, 'base64'), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.cipher.iv, 'base64'));
  decipher.setAAD(Buffer.from('edgessh-backup:v1'));
  decipher.setAuthTag(Buffer.from(envelope.cipher.tag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final(),
  ]).toString('utf8');
  return JSON.parse(plaintext);
}

setLanguage('zh-CN');

test('口令按 UTF-8 字节数校验并拒绝 NUL', () => {
  assert.equal(validateBackupPassphrase(passphrase), passphrase);
  assert.equal(validateBackupPassphrase('一二三四'), '一二三四');
  assert.throws(() => validateBackupPassphrase('short'), /12–1024/);
  assert.throws(() => validateBackupPassphrase('123456789012'.slice(0, 11)), /12–1024/);
  assert.throws(() => validateBackupPassphrase('valid passphrase\0'), /NUL/);
  assert.throws(() => validateBackupPassphrase('x'.repeat(1025)), /12–1024/);
});

test('浏览器加密可按 CLI 格式解密，浏览器解密可读取 CLI 加密备份', async () => {
  const text = await encryptBackupPayload({ hosts: [sampleHost], keychain: sampleKeychain }, passphrase);
  const envelope = JSON.parse(text);
  assert.equal(envelope.format, 'edgessh-backup');
  assert.equal(envelope.version, 1);
  assert.deepEqual({ name: envelope.kdf.name, N: envelope.kdf.N, r: envelope.kdf.r, p: envelope.kdf.p },
    { name: 'scrypt', N: 32768, r: 8, p: 1 });
  assert.equal(envelope.cipher.name, 'aes-256-gcm');
  assert.equal(Buffer.from(envelope.kdf.salt, 'base64').length, 16);
  assert.equal(Buffer.from(envelope.cipher.iv, 'base64').length, 12);
  assert.equal(Buffer.from(envelope.cipher.tag, 'base64').length, 16);
  const cliData = nodeDecrypt(text, passphrase);
  assert.equal(cliData.format, 'edgessh-backup-data');
  assert.equal(cliData.hosts[0].host, sampleHost.host);
  assert.equal(cliData.keychain[0].privateKey, sampleKeychain[0].privateKey);

  const cliText = nodeEncrypt({ hosts: [sampleHost], keychain: sampleKeychain }, passphrase);
  const decoded = await decryptBackupText(cliText, passphrase);
  assert.deepEqual(decoded.hosts, [sampleHost]);
  assert.deepEqual(decoded.keychain, sampleKeychain);
});

test('错误口令或损坏密文被拒绝，非法结构给出明确错误', async () => {
  const text = await encryptBackupPayload({ hosts: [sampleHost], keychain: sampleKeychain }, passphrase);
  await assert.rejects(() => decryptBackupText(text, 'wrong passphrase!!'), /口令错误或备份文件已损坏/);
  const envelope = JSON.parse(text);
  const tampered = Buffer.from(envelope.ciphertext, 'base64');
  tampered[0] ^= 0xff;
  envelope.ciphertext = tampered.toString('base64');
  await assert.rejects(() => decryptBackupText(JSON.stringify(envelope), passphrase), /口令错误或备份文件已损坏/);
  await assert.rejects(() => decryptBackupText('{bad', passphrase), /不是有效的 JSON/);
  await assert.rejects(() => decryptBackupText(JSON.stringify({ ...envelope, format: 'other' }), passphrase), /不支持的备份文件格式/);
  const wrongKdf = { ...JSON.parse(text), kdf: { ...envelope.kdf, N: 16384 } };
  await assert.rejects(() => decryptBackupText(JSON.stringify(wrongKdf), passphrase), /不支持的备份 KDF/);
});

test('备份数据校验引用、跳板链深度与字段白名单', () => {
  const parsed = sanitizeBackupData({
    format: 'edgessh-backup-data', version: 1, exportedAt: new Date().toISOString(),
    hosts: [{ ...sampleHost, extra: 'ignored', jump: {
      host: '203.0.113.10', port: 22, username: 'ops', authMethod: 'password', password: 'secret-secret',
    } }],
    keychain: sampleKeychain,
  });
  assert.equal((parsed.hosts[0] as Record<string, unknown>).extra, undefined);
  assert.equal(parsed.hosts[0].jump?.password, 'secret-secret');
  assert.throws(() => sanitizeBackupData({
    format: 'edgessh-backup-data', version: 1,
    hosts: [{ ...sampleHost, keychainId: 'missing' }], keychain: [],
  }), /不存在的密钥链密钥/);
  const nestedJump = (depth: number): Record<string, unknown> | undefined => depth === 0
    ? undefined
    : { host: '10.0.0.1', port: 22, username: 'ops', authMethod: 'password', password: 'secret-secret', jump: nestedJump(depth - 1) };
  assert.throws(() => sanitizeBackupData({
    format: 'edgessh-backup-data', version: 1,
    hosts: [{ ...sampleHost, password: undefined, keychainId: undefined, authMethod: 'password', jump: nestedJump(5) }],
    keychain: [],
  }), /超过 4 跳/);
});

// ---------------------------------------------------------------------------
// 云端加密备份（C5）：服务端快照 src/backups/snapshot.ts + src/backups/route.ts
// ---------------------------------------------------------------------------

const serverBundle = await build({
  stdin: {
    contents: `export * from './src/backups/snapshot.ts';
      export * from './src/backups/route.ts';
      export { encryptBytes, encryptHost } from './src/accounts/crypto.ts';
      export { default as worker } from './src/worker.ts';
      export { createCliToken } from './src/accounts/cli-tokens.ts';`,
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
  backupEnabled, backupConfig, collectSnapshotData, encryptSnapshot, decryptSnapshotEnvelope,
  runBackupSnapshot, readBackupSnapshot, listBackupJobs, runBackupTask, backupsRoute, encryptHost, encryptBytes,
  worker, createCliToken,
} = server;

/**
 * 网页恢复流程（frontend/src/features/hosts/backup/client.ts）打包：把 shared/cloud-api 换成
 * 指向本地 Worker 的测试替身，使「下载快照 → 导入恢复」在单测里走真实的服务端路由。
 */
const clientBundle = await build({
  stdin: {
    contents: `export { restoreBrowserBackup } from './frontend/src/features/hosts/backup/client.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  plugins: [{
    name: 'stub-cloud-api',
    setup(build2) {
      build2.onResolve({ filter: /shared\/cloud-api$/ }, (args) => ({ path: args.path, namespace: 'cloud-api-stub' }));
      build2.onLoad({ filter: /.*/, namespace: 'cloud-api-stub' }, () => ({
        contents: `export const api = (path: string, method = 'GET', body?: unknown) =>
            (globalThis as any).__edgesshTestApi(path, method, body);
          export const exportKeychainKey = () => { throw new Error('not used in restore'); };
          export const hostCredentials = () => { throw new Error('not used in restore'); };
          export const hostJumpCredentials = () => { throw new Error('not used in restore'); };
          export const listHosts = () => { throw new Error('not used in restore'); };`,
        loader: 'ts',
      }));
    },
  }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { restoreBrowserBackup } = await import(`data:text/javascript;base64,${Buffer.from(clientBundle.outputFiles[0].text).toString('base64')}`) as any;

// 与生产一致地加载全部迁移（含 snippets / forward_rules / scheduled_jobs）。
const SNAPSHOT_MIGRATIONS = readdirSync(new URL('../migrations', import.meta.url))
  .filter((name) => name.endsWith('.sql')).sort();
const snapshotKey = Buffer.alloc(32, 23).toString('base64');
const snapshotAccount = 'owner';
const snapshotNow = 1_800_000_000_000;

const hostSecret = '{{SECRET_x8s5k0yq}}-host-password';
const jumpSecret = '{{SECRET_x8s5k0yq}}-jump-password';
const keySecret = '{{PRIVATE_KEY_9m0m7r4d}}';

function snapshotFixture(overrides: Record<string, unknown> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of SNAPSHOT_MIGRATIONS) {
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
    puts: 0,
    deletes: [] as string[][],
    async put(key: string, body: string) { bucket.puts += 1; objects.set(key, body); return { key }; },
    async get(key: string) {
      const body = objects.get(key);
      return body === undefined ? null : { async text() { return body; } };
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      bucket.deletes.push(list);
      for (const key of list) objects.delete(key);
    },
  };
  const env = {
    ENCRYPTION_KEY: snapshotKey,
    DB: { prepare, batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())) },
    BACKUPS: bucket,
    CRON_BACKUP_ENABLED: 'true',
    ...overrides,
  } as any;
  return { sqlite, env, bucket, objects };
}

async function seedWorkspace(sqlite: DatabaseSync, accountId = snapshotAccount) {
  const hostPayload = {
    name: '生产主机', group: '生产', host: '192.0.2.10', port: 2222, username: 'deploy',
    authMethod: 'publickey', keychainId: 'key-1', certificate: undefined,
    initialCommand: 'uptime', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: 'SHA256:host',
    hostCaKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleCAKey',
    location: null, sessionPlacement: 'apac',
    jump: {
      host: '198.51.100.7', port: 22, username: 'ops', authMethod: 'password', password: jumpSecret,
      fingerprint: 'SHA256:jump',
    },
  };
  const hostPayloadRow = await encryptHost(hostPayload, snapshotKey, accountId, 'host-1');
  sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run('host-1', accountId, hostPayloadRow, snapshotNow);
  const keyPayload = {
    name: 'deploy key', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExamplePublicKey',
    privateKey: keySecret, fingerprint: 'SHA256:key',
  };
  const keyPayloadRow = await encryptHost(keyPayload, snapshotKey, accountId, 'keychain:key-1');
  sqlite.prepare('INSERT INTO keychain(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run('key-1', accountId, keyPayloadRow, snapshotNow);
}

test('备份能力关闭或未绑定 R2 时不写 D1、不发存储请求', async () => {
  let prepares = 0;
  const bucket = { puts: 0, async put() { bucket.puts += 1; } };
  const env = (overrides: Record<string, unknown> = {}) => ({
    ENCRYPTION_KEY: snapshotKey,
    DB: { prepare() { prepares += 1; throw new Error('DB must not be touched when backups are disabled'); } },
    BACKUPS: bucket,
    ...overrides,
  }) as any;
  assert.equal(backupEnabled({}), false);
  assert.equal(backupEnabled({ CRON_BACKUP_ENABLED: 'true' }), false);
  assert.equal(backupEnabled({ CRON_BACKUP_ENABLED: 'false', BACKUPS: bucket }), false);
  assert.equal(backupEnabled({ CRON_BACKUP_ENABLED: 'true', BACKUPS: bucket }), true);
  assert.deepEqual(backupConfig({ CRON_BACKUP_ENABLED: 'true', BACKUPS: bucket } as any),
    { enabled: true, intervalMinutes: 1440, retention: 7 });
  assert.deepEqual(backupConfig({ CRON_BACKUP_ENABLED: 'true', BACKUPS: bucket, CRON_BACKUP_INTERVAL_MINUTES: '360', CRON_BACKUP_RETENTION: '3' } as any),
    { enabled: true, intervalMinutes: 360, retention: 3 });

  for (const overrides of [{ CRON_BACKUP_ENABLED: undefined }, { CRON_BACKUP_ENABLED: 'false' }, { CRON_BACKUP_ENABLED: 'true', BACKUPS: undefined }]) {
    const disabledEnv = env(overrides);
    const result = await runBackupSnapshot(disabledEnv, snapshotAccount, { now: snapshotNow });
    assert.deepEqual(result, { status: 'failed', skipped: 'disabled' });
    const task = await runBackupTask(disabledEnv, snapshotNow);
    assert.deepEqual(task, { accounts: 0, created: 0, failed: 0, deleted: 0, sizeBytes: 0 });
    await assert.rejects(
      () => backupsRoute(new Request('https://ssh.example.com/api/backups', { method: 'POST' }), disabledEnv, snapshotAccount, '/api/backups'),
      (error: any) => error.status === 409 && error.code === 'backup_not_configured',
    );
  }
  assert.equal(prepares, 0);
  assert.equal(bucket.puts, 0);
});

test('快照加密往返：对象密文不含明文，下载的数据文件可被既有恢复流程校验', async () => {
  const { sqlite, env, bucket, objects } = snapshotFixture();
  await seedWorkspace(sqlite);
  const result = await runBackupSnapshot(env, snapshotAccount, { trigger: 'manual', now: snapshotNow });
  assert.equal(result.status, 'ok');
  assert.equal(result.hostCount, 1);
  assert.equal(result.keychainCount, 1);
  assert.ok((result.sizeBytes ?? 0) > 0);
  assert.equal(bucket.puts, 1);
  assert.equal(objects.size, 1);

  const objectKey = [...objects.keys()][0];
  assert.match(objectKey, /^backups\/owner\/[0-9a-f-]{36}\.json$/);
  const body = objects.get(objectKey)!;
  for (const secret of [hostSecret, jumpSecret, keySecret, '生产主机', '192.0.2.10']) {
    assert.equal(body.includes(secret), false, `snapshot leaked ${secret}`);
  }
  const wrapper = JSON.parse(body);
  assert.equal(wrapper.format, 'edgessh-r2-backup');
  assert.equal(wrapper.version, 1);
  assert.equal(wrapper.accountId, snapshotAccount);
  assert.match(wrapper.payload, /^v2\.[A-Za-z0-9_-]+\./);

  const row = sqlite.prepare('SELECT * FROM backup_jobs WHERE id = ?').get(result.jobId) as any;
  assert.equal(row.status, 'ok');
  assert.equal(row.trigger_type, 'manual');
  assert.equal(row.host_count, 1);
  assert.equal(row.keychain_count, 1);
  assert.equal(row.object_key, objectKey);
  assert.equal(row.created_at, snapshotNow);

  const { job, data } = await readBackupSnapshot(env, snapshotAccount, result.jobId);
  assert.equal(job.id, result.jobId);
  assert.equal(data.format, 'edgessh-backup-data');
  assert.equal(data.version, 1);
  assert.equal(data.hosts[0].host, '192.0.2.10');
  assert.equal(data.hosts[0].keychainId, 'key-1');
  assert.equal(data.hosts[0].sessionPlacement, 'apac');
  assert.equal(data.hosts[0].jump?.password, jumpSecret);
  assert.equal(data.keychain[0].privateKey, keySecret);

  // 下载的数据文件无需口令即可进入既有恢复流程的字段/引用校验。
  const downloadText = `${JSON.stringify(data, null, 2)}\n`;
  assert.equal(isBackupDataFile(downloadText), true);
  const restored = await decryptBackupText(downloadText, '');
  assert.equal(restored.hosts.length, 1);
  assert.equal(restored.hosts[0].name, '生产主机');
  assert.equal(restored.hosts[0].jump?.password, jumpSecret);
  assert.deepEqual(restored.keychain.map((entry) => entry.id), ['key-1']);
  // 口令备份文件仍需要口令。
  assert.equal(isBackupDataFile(await encryptBackupPayload({ hosts: [sampleHost], keychain: sampleKeychain }, passphrase)), false);
});

test('跨账户、篡改与截断的快照被拒绝且不产生部分恢复', async () => {
  const { sqlite, env, objects } = snapshotFixture();
  await seedWorkspace(sqlite);
  const result = await runBackupSnapshot(env, snapshotAccount, { now: snapshotNow });
  const body = objects.get(`backups/${snapshotAccount}/${result.jobId}.json`)!;

  await assert.rejects(() => decryptSnapshotEnvelope(env, 'other-account', body), /不属于当前工作区/);
  await assert.rejects(() => decryptSnapshotEnvelope(env, snapshotAccount, '{'), /不是有效的 JSON/);
  await assert.rejects(
    () => decryptSnapshotEnvelope(env, snapshotAccount, JSON.stringify({ format: 'other', version: 1, accountId: snapshotAccount, payload: 'v2.x.y.z' })),
    /不支持的备份快照格式/,
  );
  const wrapper = JSON.parse(body);
  const tampered = { ...wrapper, payload: `${wrapper.payload.slice(0, -8)}AAAAAAAA` };
  await assert.rejects(() => decryptSnapshotEnvelope(env, snapshotAccount, JSON.stringify(tampered)), /密文无法解密/);
  // 截断的密文载荷必须明确失败，不能返回部分数据。
  const truncated = { ...wrapper, payload: wrapper.payload.slice(0, Math.floor(wrapper.payload.length / 2)) };
  await assert.rejects(() => decryptSnapshotEnvelope(env, snapshotAccount, JSON.stringify(truncated)), /密文无法解密/);
  await assert.rejects(() => decryptSnapshotEnvelope(env, snapshotAccount, JSON.stringify({ ...wrapper, payload: '' })), /缺少密文载荷/);

  // 明文被截断（例如传输中断写入半个对象）时同样给出明确错误。
  const halfPlaintext = await encryptBytes(
    new TextEncoder().encode('{"format":"edgessh-backup-data","version":1,"hosts":[{"name":"broken"'),
    env, snapshotAccount, 'backup:snapshot:v1',
  );
  await assert.rejects(
    () => decryptSnapshotEnvelope(env, snapshotAccount, JSON.stringify({ ...wrapper, payload: halfPlaintext })),
    /明文不是有效的 JSON/,
  );
  // 内层数据格式被替换时拒绝。
  const wrongData = await encryptBytes(
    new TextEncoder().encode(JSON.stringify({ format: 'other-data', version: 1, hosts: [], keychain: [] })),
    env, snapshotAccount, 'backup:snapshot:v1',
  );
  await assert.rejects(
    () => decryptSnapshotEnvelope(env, snapshotAccount, JSON.stringify({ ...wrapper, payload: wrongData })),
    /数据格式无效/,
  );
});

test('超过上限的快照直接失败，不静默截断', async () => {
  const { env } = snapshotFixture();
  const huge = {
    format: 'edgessh-backup-data', version: 1, exportedAt: new Date(snapshotNow).toISOString(),
    hosts: [{ name: 'x'.repeat(33 * 1024 * 1024), host: '192.0.2.10', port: 22, username: 'root', authMethod: 'password', password: 'p' }],
    keychain: [],
  } as any;
  await assert.rejects(() => encryptSnapshot(env, snapshotAccount, huge), /超过 32 MiB/);
});

test('保留清理：只保留最近 N 份成功快照并删除对应 R2 对象，失败记录超期清理', async () => {
  const { sqlite, env, bucket, objects } = snapshotFixture({ CRON_BACKUP_RETENTION: '2' });
  await seedWorkspace(sqlite);
  const first = await runBackupSnapshot(env, snapshotAccount, { now: snapshotNow });
  const second = await runBackupSnapshot(env, snapshotAccount, { now: snapshotNow + 1_000 });
  assert.equal(objects.size, 2);
  assert.equal(first.deleted, 0);
  const third = await runBackupSnapshot(env, snapshotAccount, { now: snapshotNow + 2_000 });
  assert.equal(third.deleted, 1);
  assert.equal(objects.size, 2);
  assert.equal(objects.has(`backups/${snapshotAccount}/${first.jobId}.json`), false);
  assert.deepEqual(bucket.deletes.flat(), [`backups/${snapshotAccount}/${first.jobId}.json`]);
  const okRows = sqlite.prepare("SELECT id FROM backup_jobs WHERE status = 'ok' ORDER BY created_at DESC").all() as any[];
  assert.deepEqual(okRows.map((row) => row.id), [third.jobId, second.jobId]);

  // 收集失败时写入 failed 元数据且不产生 R2 对象。
  const failed = await runBackupSnapshot(env, snapshotAccount, {
    now: snapshotNow + 3_000,
    collect: async () => { throw new Error('主机密文无法解密'); },
  });
  assert.equal(failed.status, 'failed');
  assert.equal(objects.size, 2);
  const failedRow = sqlite.prepare("SELECT * FROM backup_jobs WHERE status = 'failed'").get() as any;
  assert.equal(failedRow.error, '主机密文无法解密');
  assert.equal(failedRow.object_key, '');

  // 超过 7 天的失败记录在下一轮快照时被清理（同时清理超出保留份数的旧成功快照）。
  sqlite.prepare("UPDATE backup_jobs SET created_at = ? WHERE id = ?").run(snapshotNow - 8 * 86_400_000, failedRow.id);
  const fourth = await runBackupSnapshot(env, snapshotAccount, { now: snapshotNow + 4_000 });
  assert.equal(fourth.deleted, 2);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM backup_jobs WHERE status = 'failed'").get() as any).total, 0);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS total FROM backup_jobs WHERE status = 'ok'").get() as any).total, 2);
  assert.equal(objects.size, 2);
});

test('定时任务入口按账户快照，损坏数据导致整份快照失败', async () => {
  const { sqlite, env, objects } = snapshotFixture();
  await seedWorkspace(sqlite);
  const summary = await runBackupTask(env, snapshotNow);
  assert.deepEqual(summary, { accounts: 1, created: 1, failed: 0, deleted: 0, sizeBytes: summary.sizeBytes });
  assert.ok(summary.sizeBytes > 0);
  assert.equal(objects.size, 1);

  // 破坏一台主机的密文：整份快照失败并记录原因，不产出缺主机的快照。
  sqlite.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ?').run('v2.kid.broken.cipher', 'host-1');
  const failed = await runBackupTask(env, snapshotNow + 1_000);
  assert.equal(failed.created, 0);
  assert.equal(failed.failed, 1);
  assert.equal(objects.size, 1);
  const row = sqlite.prepare("SELECT error FROM backup_jobs WHERE status = 'failed' ORDER BY created_at DESC LIMIT 1").get() as any;
  assert.match(row.error, /主机 host-1 的密文无法解密/);
  const collected = await collectSnapshotData(env, snapshotAccount, snapshotNow).catch((error: Error) => error);
  assert.match((collected as Error).message, /密文无法解密/);
});

test('备份路由：列表、手动触发与下载', async () => {
  const { sqlite, env, objects } = snapshotFixture();
  await seedWorkspace(sqlite);
  const origin = 'https://ssh.example.com';
  const call = (method: string, pathname: string) =>
    backupsRoute(new Request(`${origin}${pathname}`, { method }), env, snapshotAccount, pathname);

  const listBefore = await (await call('GET', '/api/backups')).json() as any;
  assert.equal(listBefore.enabled, true);
  assert.equal(listBefore.configured, true);
  assert.equal(listBefore.intervalMinutes, 1440);
  assert.equal(listBefore.retention, 7);
  assert.deepEqual(listBefore.backups, []);

  const triggered = await call('POST', '/api/backups');
  assert.equal(triggered.status, 201);
  const triggeredBody = await triggered.json() as any;
  assert.equal(triggeredBody.ok, true);
  assert.equal(triggeredBody.backup.trigger, 'manual');
  assert.equal(triggeredBody.backup.hostCount, 1);
  assert.equal(objects.size, 1);

  const listAfter = await (await call('GET', '/api/backups')).json() as any;
  assert.equal(listAfter.backups.length, 1);
  assert.equal(listAfter.backups[0].id, triggeredBody.backup.id);
  assert.equal(listAfter.backups[0].status, 'ok');

  const download = await call('POST', `/api/backups/${triggeredBody.backup.id}/download`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('Content-Disposition') ?? '', /^attachment; filename="edgessh-backup-data-.*\.json"$/);
  assert.match(download.headers.get('Content-Type') ?? '', /application\/json/);
  const downloadedText = await download.text();
  const downloaded = JSON.parse(downloadedText);
  assert.equal(downloaded.format, 'edgessh-backup-data');
  assert.equal(downloaded.hosts[0].host, '192.0.2.10');
  assert.equal(downloaded.keychain[0].privateKey, keySecret);
  assert.equal(isBackupDataFile(downloadedText), true);

  const actions = sqlite.prepare('SELECT action FROM audit_log ORDER BY rowid').all() as any[];
  assert.deepEqual(actions.map((row) => row.action), ['backup.create', 'backup.download']);

  // 路由层抛出 APIError，由 Worker 入口统一转换为 HTTP 响应（apiFailure）。
  await assert.rejects(
    () => call('POST', '/api/backups/00000000-0000-4000-8000-000000000000/download'),
    (error: any) => error.status === 404,
  );
  await assert.rejects(() => call('POST', '/api/backups/unknown/download'), (error: any) => error.status === 404);
  await assert.rejects(() => call('DELETE', '/api/backups'), (error: any) => error.status === 405);
});

// ---------------------------------------------------------------------------
// Q1：自动化资产（片段/转发规则/定时任务）纳入快照与恢复
// ---------------------------------------------------------------------------

const q1HostA = '11111111-1111-4111-8111-111111111111';
const q1HostB = '22222222-2222-4222-8222-222222222222';
const q1SnippetIds = [
  'aaaaaaaa-0000-4000-8000-000000000001',
  'aaaaaaaa-0000-4000-8000-000000000002',
  'aaaaaaaa-0000-4000-8000-000000000003',
];
const q1RuleIds = [
  'bbbbbbbb-0000-4000-8000-000000000001',
  'bbbbbbbb-0000-4000-8000-000000000002',
];
const q1JobId = 'cccccccc-0000-4000-8000-000000000001';
const q1RunbookSecret = 'df -h {{params.path}} on {{host.name}}';

function runbookYaml(name: string, command: string): string {
  return `name: ${name}
params:
  - name: path
    default: /tmp
steps:
  - id: main
    command: ${command}
`;
}

const q1Snippets = [
  { id: q1SnippetIds[0], name: '每日巡检', command: '', runbook: runbookYaml('daily-check', q1RunbookSecret) },
  { id: q1SnippetIds[1], name: '磁盘巡检', command: '', runbook: runbookYaml('disk-usage', 'du -sh {{params.path}}') },
  { id: q1SnippetIds[2], name: '负载巡检', command: '', runbook: runbookYaml('load-check', 'uptime') },
];

async function insertEncryptedRow(
  sqlite: DatabaseSync, table: 'hosts' | 'keychain' | 'snippets' | 'forward_rules',
  id: string, payload: unknown, context: string, accountId = snapshotAccount,
): Promise<void> {
  const encrypted = await encryptHost(payload, snapshotKey, accountId, context);
  sqlite.prepare(`INSERT INTO ${table}(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)`)
    .run(id, accountId, encrypted, snapshotNow);
}

async function insertScheduledJobRow(
  sqlite: DatabaseSync, id: string, overrides: Record<string, unknown> = {}, accountId = snapshotAccount,
): Promise<void> {
  const payload = overrides.payload ?? { runbookId: q1SnippetIds[0], params: { path: '/var/log' } };
  sqlite.prepare(
    `INSERT INTO scheduled_jobs(id, account_id, name, command_name, schedule_type, interval_minutes, cron_expr,
       enabled, host_ids, encrypted_payload, concurrency, timeout_ms, task_timeout_ms, max_output_bytes,
       dangerous_confirmed, retry_count, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    id, accountId,
    overrides.name ?? '夜间巡检',
    overrides.command_name ?? '每日巡检',
    overrides.schedule_type ?? 'interval',
    overrides.interval_minutes === undefined ? 15 : overrides.interval_minutes,
    overrides.cron_expr === undefined ? null : overrides.cron_expr,
    overrides.enabled === undefined ? 1 : overrides.enabled,
    overrides.host_ids ?? JSON.stringify([q1HostA, q1HostB]),
    await encryptHost(payload, snapshotKey, accountId, `scheduled:${id}`),
    overrides.concurrency ?? 2,
    overrides.timeout_ms ?? 5000,
    overrides.task_timeout_ms ?? 2000,
    overrides.max_output_bytes ?? 4096,
    overrides.dangerous_confirmed ?? 0,
    snapshotNow + 900_000,
    snapshotNow,
    snapshotNow,
  );
}

/** 3 个 Runbook、2 条转发规则、1 个定时任务（引用第一个 Runbook 与给定主机集）。 */
async function seedAutomation(sqlite: DatabaseSync, hostIds: string[], accountId = snapshotAccount): Promise<void> {
  for (const snippet of q1Snippets) {
    await insertEncryptedRow(sqlite, 'snippets', snippet.id, snippet, `snippet:${snippet.id}`, accountId);
  }
  const rules = [
    { name: '生产面板', hostId: hostIds[0], port: 8080, mode: 'trusted' },
    { name: '隔离预览', hostId: hostIds[1] ?? hostIds[0], port: 9090, mode: 'isolated' },
  ];
  for (const [index, rule] of rules.entries()) {
    await insertEncryptedRow(sqlite, 'forward_rules', q1RuleIds[index], rule, `forward-rule:${q1RuleIds[index]}`, accountId);
  }
  await insertScheduledJobRow(sqlite, q1JobId, { host_ids: JSON.stringify(hostIds) }, accountId);
}

test('Q1 快照覆盖自动化资产：三段计数与源数据一致，下载文件可直接进入恢复校验', async () => {
  const { sqlite, env, objects } = snapshotFixture();
  await seedWorkspace(sqlite);
  await seedAutomation(sqlite, ['host-1']);
  const result = await runBackupSnapshot(env, snapshotAccount, { trigger: 'manual', now: snapshotNow });
  assert.equal(result.status, 'ok');
  assert.equal(result.snippetCount, 3);
  assert.equal(result.forwardRuleCount, 2);
  assert.equal(result.scheduledJobCount, 1);

  // R2 对象仍是整段密文：片段/规则/任务的名称与内容不以明文出现。
  const body = objects.get(`backups/${snapshotAccount}/${result.jobId}.json`)!;
  for (const secret of ['每日巡检', '生产面板', '夜间巡检', 'df -h', '/var/log', 'host-1']) {
    assert.equal(body.includes(secret), false, `snapshot leaked ${secret}`);
  }

  const { data } = await readBackupSnapshot(env, snapshotAccount, result.jobId);
  assert.equal(data.hosts[0].id, 'host-1');
  assert.equal(data.snippets?.length, 3);
  assert.deepEqual(data.snippets?.map((snippet) => [snippet.id, snippet.name, snippet.command, snippet.runbook]), q1Snippets.map((snippet) => [snippet.id, snippet.name, snippet.command, snippet.runbook]));
  assert.equal(data.forwardRules?.length, 2);
  assert.deepEqual(data.forwardRules, [
    { name: '生产面板', hostId: 'host-1', port: 8080, mode: 'trusted' },
    { name: '隔离预览', hostId: 'host-1', port: 9090, mode: 'isolated' },
  ]);
  assert.equal(data.scheduledJobs?.length, 1);
  assert.deepEqual(data.scheduledJobs?.[0], {
    name: '夜间巡检',
    scheduleType: 'interval',
    intervalMinutes: 15,
    enabled: true,
    hostIds: ['host-1'],
    runbookId: q1SnippetIds[0],
    runbookName: '每日巡检',
    params: { path: '/var/log' },
    concurrency: 2,
    timeoutMs: 5000,
    taskTimeoutMs: 2000,
    maxOutputBytes: 4096,
    dangerousConfirmed: false,
  });

  // 下载的数据文件无需口令即可通过既有恢复流程的字段白名单校验。
  const restored = await decryptBackupText(`${JSON.stringify(data, null, 2)}\n`, '');
  assert.equal(restored.snippets?.length, 3);
  assert.equal(restored.forwardRules?.length, 2);
  assert.equal(restored.scheduledJobs?.length, 1);
  assert.equal(restored.hosts[0].id, 'host-1');
  assert.equal(restored.scheduledJobs?.[0].runbookName, '每日巡检');
});

test('Q1 自动化资产密文损坏：整份快照失败并记录 backup_decrypt_failed，不产出缺段快照', async () => {
  const cases: Array<['snippets' | 'forward_rules' | 'scheduled_jobs', string, string]> = [
    ['snippets', q1SnippetIds[1], '片段'],
    ['forward_rules', q1RuleIds[0], '转发规则'],
    ['scheduled_jobs', q1JobId, '定时任务'],
  ];
  for (const [table, id, label] of cases) {
    const { sqlite, env, objects } = snapshotFixture();
    await seedWorkspace(sqlite);
    await seedAutomation(sqlite, ['host-1']);
    sqlite.prepare(`UPDATE ${table} SET encrypted_payload = ? WHERE id = ?`).run('v2.kid.broken.cipher', id);
    const result = await runBackupSnapshot(env, snapshotAccount, { now: snapshotNow });
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', new RegExp(`${label} ${id} 的密文无法解密`));
    assert.equal(objects.size, 0);
    const row = sqlite.prepare("SELECT status, error, object_key FROM backup_jobs ORDER BY created_at DESC LIMIT 1").get() as any;
    assert.equal(row.status, 'failed');
    assert.equal(row.object_key, '');
    assert.match(row.error, /密文无法解密/);
    const collected = await collectSnapshotData(env, snapshotAccount, snapshotNow).catch((error: any) => error);
    assert.equal(collected.code, 'backup_decrypt_failed');
    assert.match(collected.message, new RegExp(`${label} ${id} 的密文无法解密`));
  }
});

test('Q1 自动化资产超过上限或数据不完整时整体失败，不静默截断', async () => {
  const { sqlite, env, objects } = snapshotFixture();
  await seedWorkspace(sqlite);
  for (let index = 0; index < 201; index++) {
    await insertScheduledJobRow(sqlite, `dddddddd-0000-4000-8000-${String(index).padStart(12, '0')}`, {
      name: `任务 ${index}`, host_ids: JSON.stringify(['host-1']),
    });
  }
  const tooMany = await runBackupSnapshot(env, snapshotAccount, { now: snapshotNow });
  assert.equal(tooMany.status, 'failed');
  assert.match(tooMany.error ?? '', /定时任务超过 200 条上限/);
  assert.equal(objects.size, 0);

  sqlite.exec('DELETE FROM scheduled_jobs');
  await insertScheduledJobRow(sqlite, q1JobId, { host_ids: 'not-json' });
  const brokenHosts = await runBackupSnapshot(env, snapshotAccount, { now: snapshotNow + 1_000 });
  assert.equal(brokenHosts.status, 'failed');
  assert.match(brokenHosts.error ?? '', /定时任务 .* 的数据不完整/);
  assert.equal(objects.size, 0);

  sqlite.exec('DELETE FROM scheduled_jobs');
  await insertEncryptedRow(sqlite, 'forward_rules', q1RuleIds[0], { name: '生产面板', hostId: 'host-1', port: 8080, mode: 'other' }, `forward-rule:${q1RuleIds[0]}`);
  const brokenRule = await runBackupSnapshot(env, snapshotAccount, { now: snapshotNow + 2_000 });
  assert.equal(brokenRule.status, 'failed');
  assert.match(brokenRule.error ?? '', /转发规则 .* 的数据不完整/);
  assert.equal(objects.size, 0);
});

test('C5 主机字段：tags 与 hostPublicKey 随备份导入保留，非法值拒绝', () => {
  const hostPublicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyOnlyForValidation';
  const parsed = sanitizeBackupData({
    format: 'edgessh-backup-data', version: 1, keychain: sampleKeychain,
    hosts: [{ ...sampleHost, id: 'host-1', tags: ['prod', 'web'], hostPublicKey }],
  });
  assert.deepEqual(parsed.hosts[0].tags, ['prod', 'web']);
  assert.equal(parsed.hosts[0].hostPublicKey, hostPublicKey);
  assert.throws(() => sanitizeBackupData({
    format: 'edgessh-backup-data', version: 1, keychain: sampleKeychain,
    hosts: [{ ...sampleHost, tags: 'prod' }],
  }), /主机标签/);
  assert.throws(() => sanitizeBackupData({
    format: 'edgessh-backup-data', version: 1, keychain: sampleKeychain,
    hosts: [{ ...sampleHost, tags: ['x'.repeat(33)] }],
  }), /主机标签/);
  assert.throws(() => sanitizeBackupData({
    format: 'edgessh-backup-data', version: 1, keychain: sampleKeychain,
    hosts: [{ ...sampleHost, hostPublicKey: 'bad\nkey' }],
  }), /主机公钥/);
});

test('Q1 自动化资产字段白名单：非法条目整体拒绝，未知字段被丢弃', () => {
  const base = {
    format: 'edgessh-backup-data', version: 1,
    hosts: [{ ...sampleHost, id: 'host-1', extra: 'ignored' }], keychain: sampleKeychain,
  };
  const job = {
    name: '夜间巡检', scheduleType: 'cron', cronExpr: '0 2 * * *', enabled: false, hostIds: ['host-1'],
    command: 'uptime', params: { path: '/var/log' }, concurrency: 2, timeoutMs: 5000, taskTimeoutMs: 2000,
    maxOutputBytes: 4096, dangerousConfirmed: true, extra: 'ignored',
  };
  const parsed = sanitizeBackupData({
    ...base,
    snippets: [{ id: 'snippet-1', name: '每日巡检', command: '', runbook: 'name: daily', extra: 'ignored' }],
    forwardRules: [{ name: '生产面板', hostId: 'host-1', port: 8080, mode: 'trusted', extra: 'ignored' }],
    scheduledJobs: [job],
  });
  assert.equal(parsed.hosts[0].id, 'host-1');
  assert.equal((parsed.hosts[0] as Record<string, unknown>).extra, undefined);
  assert.deepEqual(parsed.snippets, [{ id: 'snippet-1', name: '每日巡检', command: '', runbook: 'name: daily' }]);
  assert.deepEqual(parsed.forwardRules, [{ name: '生产面板', hostId: 'host-1', port: 8080, mode: 'trusted' }]);
  assert.deepEqual(parsed.scheduledJobs, [{
    name: '夜间巡检', scheduleType: 'cron', cronExpr: '0 2 * * *', enabled: false, hostIds: ['host-1'],
    command: 'uptime', params: { path: '/var/log' }, concurrency: 2, timeoutMs: 5000, taskTimeoutMs: 2000,
    maxOutputBytes: 4096, dangerousConfirmed: true,
  }]);

  const invalid: Array<[Record<string, unknown>, RegExp]> = [
    [{ snippets: 'nope' }, /片段列表无效/],
    [{ snippets: [{ id: 's', name: 'a', command: '' }, { id: 's', name: 'b', command: '' }] }, /片段标识无效/],
    [{ snippets: [{ id: 's', name: 'a' }] }, /片段条目无效/],
    [{ forwardRules: [{ name: 'a', hostId: 'host-1', port: 8080, mode: 'other' }] }, /转发规则条目无效/],
    [{ forwardRules: [{ name: 'a', hostId: 'host-1', port: 70000, mode: 'trusted' }] }, /端口/],
    [{ scheduledJobs: [{ ...job, command: 'uptime', runbookId: 'snippet-1' }] }, /定时任务条目无效/],
    [{ scheduledJobs: [{ ...job, command: undefined }] }, /定时任务条目无效/],
    [{ scheduledJobs: [{ ...job, hostIds: [] }] }, /定时任务条目无效/],
    [{ scheduledJobs: [{ ...job, concurrency: 99 }] }, /定时任务条目无效/],
    [{ scheduledJobs: [{ ...job, scheduleType: 'cron', cronExpr: undefined }] }, /定时任务条目无效/],
    [{ scheduledJobs: [{ ...job, params: { path: 1 } }] }, /定时任务条目无效/],
    [{ hosts: [{ ...sampleHost, id: 'dup' }, { ...sampleHost, id: 'dup' }] }, /主机标识无效/],
  ];
  for (const [section, message] of invalid) {
    assert.throws(() => sanitizeBackupData({ ...base, ...section }), message);
  }
});

// ---------------------------------------------------------------------------
// Q1 端到端：真实 Worker 路由 + 网页恢复流程（client.ts）
// ---------------------------------------------------------------------------

const e2eOrigin = 'https://ssh.example.com';

async function workerFixture() {
  const fixture = snapshotFixture();
  const { sqlite, env } = fixture;
  sqlite.prepare(
    `UPDATE workspace_state SET account_id = 'owner', auth_provider = 'github', auth_revision = 1,
       access_not_before = 0, access_admin_email = 'admin@example.com', github_admin_id = '123' WHERE id = 1`,
  ).run();
  Object.assign(env, {
    AUTH_PROVIDER: 'github', APP_ORIGIN: e2eOrigin,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-secret', GH_ADMIN_ID: '123',
  });
  const batchCalls: any[] = [];
  env.SSH_SESSIONS = {
    newUniqueId: () => ({ toString: () => 'batch-session' }),
    get: () => ({
      async fetch(request: Request): Promise<Response> {
        const body = await request.json() as any;
        batchCalls.push(body);
        return Response.json({
          results: body.hosts.map((host: any) => ({
            hostId: host.hostId, name: host.name, ok: true, exitCode: 0, stdout: 'ok', stderr: '',
            durationMs: 1, steps: [], skipped: host.skipped ?? [],
          })),
          timedOut: false, durationMs: 2,
        });
      },
    }),
  };
  const created = await createCliToken(env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'restore bot',
    actions: ['read', 'connect', 'exec', 'sftp', 'credentials', 'manage'], hostIds: null, expiresInDays: 30,
  });
  const requests: string[] = [];
  const writes: Array<{ method: string; pathname: string; body: any }> = [];
  const call = async (method: string, pathname: string, body?: unknown): Promise<Response> => {
    requests.push(`${method} ${pathname}`);
    if (body !== undefined) writes.push({ method, pathname, body });
    const headers = new Headers({ Authorization: `Bearer ${created.token}`, Origin: e2eOrigin });
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    return worker.fetch(new Request(`${e2eOrigin}${pathname}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
  };
  (globalThis as any).__edgesshTestApi = async (path: string, method = 'GET', body?: unknown) => {
    const response = await call(method, path, body);
    const data = await response.json() as any;
    if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`);
    return data;
  };
  return { ...fixture, requests, writes, call, batchCalls };
}

test('Q1 端到端恢复：下载快照 → 删除三类自动化资产 → 导入后 Runbook 可执行、规则与定时任务指向新主机', async () => {
  const f = await workerFixture();
  const key = pemKeyFixture('ed25519Pkcs8');
  await insertEncryptedRow(f.sqlite, 'keychain', 'key-1', {
    name: '部署密钥', privateKey: key.pem, publicKey: key.publicKey, fingerprint: key.fingerprint,
  }, 'keychain:key-1', 'owner');
  const hostBase = { group: '生产', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '', location: null };
  await insertEncryptedRow(f.sqlite, 'hosts', q1HostA, {
    ...hostBase, name: '生产 Web', host: '10.0.0.5', port: 22, username: 'ops', authMethod: 'publickey', keychainId: 'key-1',
  }, q1HostA, 'owner');
  await insertEncryptedRow(f.sqlite, 'hosts', q1HostB, {
    ...hostBase, name: '生产 DB', host: '10.0.0.6', port: 2222, username: 'dba', authMethod: 'password', password: '{{SECRET_dbpass12}}',
  }, q1HostB, 'owner');
  // 片段库已初始化：恢复时不会再补默认片段，计数可直接核对。
  f.sqlite.prepare('INSERT INTO snippet_libraries(account_id) VALUES (?)').run('owner');
  await seedAutomation(f.sqlite, [q1HostA, q1HostB], 'owner');

  const created = await (await f.call('POST', '/api/backups', {})).json() as any;
  assert.equal(created.backup.status, 'ok');
  assert.equal(created.backup.snippetCount, 3);
  assert.equal(created.backup.forwardRuleCount, 2);
  assert.equal(created.backup.scheduledJobCount, 1);
  const download = await f.call('POST', `/api/backups/${created.backup.id}/download`);
  assert.equal(download.status, 200);
  const text = await download.text();
  assert.equal(isBackupDataFile(text), true);

  // 模拟 D1 中这三类自动化资产丢失。
  f.sqlite.exec('DELETE FROM snippets; DELETE FROM forward_rules; DELETE FROM scheduled_jobs;');
  f.requests.length = 0;
  f.writes.length = 0;
  const restored = await restoreBrowserBackup(text, '');
  assert.deepEqual(restored.failures, []);
  assert.equal(restored.restoredKeychain, 1);
  assert.equal(restored.restoredHosts, 2);
  assert.equal(restored.restoredSnippets, 3);
  assert.equal(restored.restoredForwardRules, 2);
  assert.equal(restored.restoredScheduledJobs, 1);
  // 恢复顺序：密钥链 → 主机 → 片段/Runbook → 转发规则 → 定时任务。
  assert.deepEqual(f.requests, [
    'POST /api/keychain',
    'POST /api/hosts', 'POST /api/hosts',
    'POST /api/snippets', 'POST /api/snippets', 'POST /api/snippets',
    'POST /api/forward-rules', 'POST /api/forward-rules',
    'POST /api/scheduled/jobs',
  ]);
  // 源主机 ID 只用于重映射，不会提交给创建接口。
  for (const write of f.writes.filter((entry) => entry.pathname === '/api/hosts')) {
    assert.equal('id' in write.body, false);
  }

  const hosts = (await (await f.call('GET', '/api/hosts')).json() as any).hosts as any[];
  const newWeb = hosts.find((host) => host.host === '10.0.0.5' && host.id !== q1HostA);
  const newDb = hosts.find((host) => host.host === '10.0.0.6' && host.id !== q1HostB);
  assert.ok(newWeb && newDb, '恢复后应出现两台新主机');
  const keys = (await (await f.call('GET', '/api/keychain')).json() as any).keys as any[];
  const newKey = keys.find((entry) => entry.name === '部署密钥' && entry.id !== 'key-1');
  assert.ok(newKey, '恢复后应出现新的密钥链密钥');
  assert.equal(newWeb.keychainId, newKey.id);
  assert.equal(newDb.keychainId, undefined);

  const rules = (await (await f.call('GET', '/api/forward-rules')).json() as any).rules as any[];
  assert.equal(rules.length, 2);
  const rulesByName = new Map(rules.map((rule) => [rule.name, rule]));
  assert.deepEqual(
    { hostId: rulesByName.get('生产面板')!.hostId, port: rulesByName.get('生产面板')!.port, mode: rulesByName.get('生产面板')!.mode },
    { hostId: newWeb.id, port: 8080, mode: 'trusted' },
  );
  assert.deepEqual(
    { hostId: rulesByName.get('隔离预览')!.hostId, port: rulesByName.get('隔离预览')!.port, mode: rulesByName.get('隔离预览')!.mode },
    { hostId: newDb.id, port: 9090, mode: 'isolated' },
  );

  const runbooks = (await (await f.call('GET', '/api/runbooks')).json() as any).runbooks as any[];
  assert.deepEqual(runbooks.map((runbook) => runbook.name).sort(), ['负载巡检', '每日巡检', '磁盘巡检'].sort());
  const daily = runbooks.find((runbook) => runbook.name === '每日巡检')!;
  assert.notEqual(daily.id, q1SnippetIds[0]);
  assert.equal(daily.runbook, q1Snippets[0].runbook);

  const jobs = await (await f.call('GET', '/api/scheduled/jobs')).json() as any;
  assert.equal(jobs.total, 1);
  const detail = await (await f.call('GET', `/api/scheduled/jobs/${jobs.jobs[0].id}`)).json() as any;
  assert.deepEqual(detail.hostIds, [newWeb.id, newDb.id]);
  assert.equal(detail.runbookId, daily.id);
  assert.deepEqual(detail.params, { path: '/var/log' });
  assert.deepEqual(detail.schedule, { type: 'interval', minutes: 15 });
  assert.equal(detail.enabled, true);
  assert.deepEqual(
    { concurrency: detail.concurrency, timeoutMs: detail.timeoutMs, taskTimeoutMs: detail.taskTimeoutMs, maxOutputBytes: detail.maxOutputBytes },
    { concurrency: 2, timeoutMs: 5000, taskTimeoutMs: 2000, maxOutputBytes: 4096 },
  );

  // Runbook 可执行：恢复后的 Runbook 能在新主机上被批量执行入口解析、替换参数并规划出命令步骤。
  const execution = await f.call('POST', '/api/batch/exec', { runbookId: daily.id, hosts: [newWeb.id], params: { path: '/var/log' } });
  assert.equal(execution.status, 200);
  assert.equal((await execution.json() as any).summary.ok, 1);
  assert.equal(f.batchCalls.length, 1);
  assert.deepEqual(f.batchCalls[0].hosts[0].steps.map((step: any) => step.command), ['df -h /var/log on 生产 Web']);

  // 手动备份与下载写审计；定时快照不写审计。
  const auditActions = (): string[] => (f.sqlite.prepare("SELECT action FROM audit_log WHERE action LIKE 'backup.%' ORDER BY rowid").all() as any[]).map((row) => row.action);
  assert.deepEqual(auditActions(), ['backup.create', 'backup.download']);
  const cron = await runBackupTask(f.env, Date.now());
  assert.equal(cron.created, 1);
  assert.deepEqual(auditActions(), ['backup.create', 'backup.download']);
});

test('Q1 旧格式快照（无自动化三段）导入行为与此前完全一致', async () => {
  const f = await workerFixture();
  const oldData = {
    format: 'edgessh-backup-data', version: 1, exportedAt: new Date(snapshotNow).toISOString(),
    hosts: [{
      name: '旧主机', group: '生产', host: '10.0.0.9', port: 22, username: 'ops', authMethod: 'password',
      password: '{{SECRET_oldpass12}}', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
    }],
    keychain: [],
  };
  // 服务端：旧格式的 R2 对象仍可解密，且不含新三段。
  const decrypted = await decryptSnapshotEnvelope(f.env, 'owner', await encryptSnapshot(f.env, 'owner', oldData as any));
  assert.equal(decrypted.snippets, undefined);
  assert.equal(decrypted.forwardRules, undefined);
  assert.equal(decrypted.scheduledJobs, undefined);
  // 前端：旧格式数据只保留 hosts + keychain 两个键。
  assert.deepEqual(Object.keys(sanitizeBackupData(oldData)).sort(), ['hosts', 'keychain']);

  f.requests.length = 0;
  const restored = await restoreBrowserBackup(`${JSON.stringify(oldData, null, 2)}\n`, '');
  assert.deepEqual(f.requests, ['POST /api/hosts']);
  assert.deepEqual(restored, {
    dryRun: false, hosts: 1, keychain: 0, snippets: 0, forwardRules: 0, scheduledJobs: 0,
    restoredHosts: 1, restoredKeychain: 0, restoredSnippets: 0, restoredForwardRules: 0, restoredScheduledJobs: 0,
    failures: [],
  });
  const dryRun = await restoreBrowserBackup(`${JSON.stringify(oldData, null, 2)}\n`, '', { dryRun: true });
  assert.equal(dryRun.dryRun, true);
  assert.deepEqual(f.requests, ['POST /api/hosts']);
  const hosts = (await (await f.call('GET', '/api/hosts')).json() as any).hosts as any[];
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].name, '旧主机');
});

test('Q1 体积实测：200 主机 + 200 片段（各带 32 KiB Runbook）量级的快照在 32 MiB 上限内余量充足', async () => {
  const { sqlite, env } = snapshotFixture();
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(3800)}\n-----END PRIVATE KEY-----\n`;
  const runbook = `name: bench\nsteps:\n${Array.from({ length: 400 }, (_, index) => `  - id: step-${index}\n    command: echo ${index} ${'x'.repeat(40)}\n`).join('')}`;
  assert.ok(runbook.length <= 32 * 1024 && runbook.length > 30 * 1024);
  for (let index = 0; index < 200; index++) {
    const id = `eeeeeeee-0000-4000-8000-${String(index).padStart(12, '0')}`;
    await insertEncryptedRow(sqlite, 'hosts', id, {
      name: `主机 ${index}`, group: '压测', host: `10.1.${Math.floor(index / 250)}.${(index % 250) + 1}`, port: 22, username: 'ops',
      authMethod: 'publickey', privateKey, initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '', location: null,
    }, id);
    await insertEncryptedRow(sqlite, 'snippets', `ffffffff-0000-4000-8000-${String(index).padStart(12, '0')}`, {
      name: `Runbook ${index}`, command: '', runbook,
    }, `snippet:ffffffff-0000-4000-8000-${String(index).padStart(12, '0')}`);
  }
  const result = await runBackupSnapshot(env, snapshotAccount, { now: snapshotNow });
  assert.equal(result.status, 'ok');
  assert.equal(result.hostCount, 200);
  assert.equal(result.snippetCount, 200);
  const { data } = await readBackupSnapshot(env, snapshotAccount, result.jobId);
  const plaintextBytes = new TextEncoder().encode(JSON.stringify(data)).length;
  const objectBytes = result.sizeBytes ?? 0;
  const limit = 32 * 1024 * 1024;
  console.log(`[Q1 体积实测] 200 主机 + 200 片段：明文 ${(plaintextBytes / 1024 / 1024).toFixed(2)} MiB，R2 对象 ${(objectBytes / 1024 / 1024).toFixed(2)} MiB（上限 32 MiB）`);
  assert.ok(plaintextBytes < limit / 2, `明文 ${plaintextBytes} 应远低于 32 MiB`);
  assert.ok(objectBytes < limit / 2, `R2 对象 ${objectBytes} 应远低于 32 MiB`);
  // 下载文件（缩进 JSON）同样在网页导入的 32 MiB 上限内。
  assert.ok(new TextEncoder().encode(JSON.stringify(data, null, 2)).length < limit);
});


