import test from 'node:test';
import { setLanguage } from '../frontend/src/shared/i18n.ts';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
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
  id: 'key-old', name: 'deploy key', privateKey: pemKeyFixture('rsaPkcs8').pem,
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
  assert.equal(isBackupDataFile(JSON.stringify({ format: 'edgessh-backup-data', version: 1 })), true);
});

// ---------------------------------------------------------------------------
// 云端加密备份（C5）已停用：不依赖 R2、不访问 D1/存储，仅返回明确停用状态。
// ---------------------------------------------------------------------------

const serverBundle = await build({
  stdin: {
    contents: `export * from './src/backups/snapshot.ts';
      export * from './src/backups/route.ts';
      export { default as worker } from './src/worker.ts';
      export { createCliToken } from './src/accounts/cli-tokens.ts';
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
  backupEnabled, backupConfig, listBackupJobs, runBackupSnapshot, runBackupTask, readBackupSnapshot,
  restoreBackupSnapshot, backupsRoute, worker, createCliToken, apiFailure,
} = server;

test('云端备份已停用：始终不启用、不访问 D1/R2，列表与写入入口返回明确状态', async () => {
  let dbTouched = 0;
  let storageTouched = 0;
  const forbiddenDb = { prepare() { dbTouched += 1; throw new Error('DB must not be touched'); } };
  const legacyBucket = { async put() { storageTouched += 1; }, async delete() { storageTouched += 1; } };
  const env = {
    ENCRYPTION_KEY: Buffer.alloc(32, 23).toString('base64'),
    DB: forbiddenDb,
    CRON_BACKUP_ENABLED: 'true',
    BACKUPS: legacyBucket,
    RECORDINGS: legacyBucket,
  } as any;

  assert.equal(backupEnabled(env), false);
  assert.equal(backupConfig(env).enabled, false);
  assert.equal(backupConfig({ CRON_BACKUP_INTERVAL_MINUTES: '360', CRON_BACKUP_RETENTION: '3' } as any).intervalMinutes, 360);
  const listed = await listBackupJobs(env, 'owner');
  assert.deepEqual(listed, { enabled: false, configured: false, intervalMinutes: 1440, retention: 7, backups: [] });
  assert.deepEqual(await runBackupSnapshot(env, 'owner', { trigger: 'manual' }), { status: 'failed', skipped: 'disabled' });
  assert.deepEqual(await runBackupTask(env, Date.now()), { accounts: 0, created: 0, failed: 0, deleted: 0, sizeBytes: 0 });
  await assert.rejects(() => readBackupSnapshot(env, 'owner', '11111111-1111-4111-8111-111111111111'),
    (error: any) => error.status === 409 && error.code === 'backup_disabled');
  await assert.rejects(() => restoreBackupSnapshot(env, 'owner', '11111111-1111-4111-8111-111111111111', true),
    (error: any) => error.status === 409 && error.code === 'backup_disabled');
  assert.equal(dbTouched, 0);
  assert.equal(storageTouched, 0);

  const token = 'test-token';
  env.DB = { prepare: () => { dbTouched += 1; throw new Error('DB must not be touched'); } };
  const route = async (request: Request, path: string) => {
    try {
      return await backupsRoute(request, env, 'owner', path);
    } catch (error) {
      return apiFailure(error);
    }
  };
  const get = await route(new Request('https://edgessh.internal/api/backups'), '/api/backups');
  assert.equal(get.status, 200);
  assert.deepEqual(await get.json(), { enabled: false, configured: false, intervalMinutes: 1440, retention: 7, backups: [] });
  const create = await route(new Request('https://edgessh.internal/api/backups', { method: 'POST' }), '/api/backups');
  assert.equal(create.status, 409);
  assert.equal((await create.json() as any).code, 'backup_disabled');
  const id = '11111111-1111-4111-8111-111111111111';
  for (const [method, path] of [
    ['POST', `/api/backups/${id}/download`],
    ['POST', `/api/backups/${id}/restore`],
    ['GET', `/api/backups/${id}/preview-restore`],
  ] as const) {
    const response = await route(new Request(`https://edgessh.internal${path}`, { method }), path);
    assert.equal(response.status, 409);
  }
  assert.equal(dbTouched, 0);
  assert.equal(storageTouched, 0);
  void worker;
  void createCliToken;
  void token;
});
