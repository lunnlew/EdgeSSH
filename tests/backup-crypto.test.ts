import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import {
  decryptBackupText, encryptBackupPayload, isBackupDataFile, sanitizeBackupData, validateBackupPassphrase,
  type BackupHostData, type BackupKeychainEntry,
} from '../frontend/src/features/hosts/backup/crypto.ts';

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
      export { encryptBytes, encryptHost } from './src/accounts/crypto.ts';`,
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
} = server;

const SNAPSHOT_MIGRATIONS = [
  '0001_accounts.sql', '0005_keychain.sql', '0006_security_audit.sql', '0012_audit_retention.sql',
  '0015_audit_source.sql', '0017_step_up_uses.sql', '0020_audit_chain_and_recordings.sql', '0022_backup_jobs.sql',
];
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

