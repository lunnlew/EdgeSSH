import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse, stringify } from 'smol-toml';
import { createDeploymentConfig, readDeploymentSettings } from '../scripts/deployment-config.ts';
import { prepareSessionSigningSecrets } from '../scripts/deployment-secrets.ts';
import { nodeEncryptionKeyId } from '../scripts/encryption-keys.ts';
import type { DeploymentSettings } from '../scripts/deployment-config.ts';

const template = parse(await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8'));
const key1 = Buffer.alloc(32, 1).toString('base64');
const key2 = Buffer.alloc(32, 2).toString('base64');
const baseEnv = {
  CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
  CLOUDFLARE_API_TOKEN: 'token',
  ENCRYPTION_KEY: key1,
  ACCESS_TEAM_DOMAIN: 'example.cloudflareaccess.com',
  ACCESS_AUD: 'test-audience',
};
const database = { uuid: '00000000-0000-4000-8000-000000000001', name: 'edgessh-accounts' };
const settings: DeploymentSettings = {
  accountId: 'a'.repeat(32), apiToken: 'token', workerName: 'edgessh',
  databaseName: 'edgessh-accounts', adminEmail: 'admin@example.com',
  authProvider: 'cloudflare', identityProviderIds: [], observabilityEnabled: false, secrets: {},
};

test('SESSION_SIGNING_KEYS 支持逗号分隔与 JSON 数组，单密钥与空闲超时配置随部署校验', () => {
  const comma = readDeploymentSettings(template, {
    ...baseEnv, SESSION_SIGNING_KEYS: `new:${key2},old:${key1}`,
  });
  assert.equal(comma.secrets.SESSION_SIGNING_KEYS, `new:${key2},old:${key1}`);
  assert.equal(comma.secrets.SESSION_SIGNING_KEY, undefined);

  const single = readDeploymentSettings(template, { ...baseEnv, SESSION_SIGNING_KEY: key2 });
  assert.equal(single.secrets.SESSION_SIGNING_KEY, key2);

  const jsonList = readDeploymentSettings(template, {
    ...baseEnv, ENCRYPTION_KEY: '', ENCRYPTION_KEYS: key1,
    SESSION_SIGNING_KEYS: JSON.stringify([`new:${key2}`, key1]),
  });
  assert.equal(jsonList.secrets.SESSION_SIGNING_KEYS, JSON.stringify([`new:${key2}`, key1]));
  assert.equal(jsonList.secrets.ENCRYPTION_KEYS, key1);

  for (const value of ['5', '60', '1440', '43200']) {
    const prepared = readDeploymentSettings(template, { ...baseEnv, SESSION_IDLE_TIMEOUT_MINUTES: value });
    assert.equal(prepared.sessionIdleTimeoutMinutes, value);
    const config = createDeploymentConfig(template, prepared, database);
    assert.equal((config.vars as Record<string, string>).SESSION_IDLE_TIMEOUT_MINUTES, value);
  }
  const defaultConfig = createDeploymentConfig(template, settings, database);
  assert.equal((defaultConfig.vars as Record<string, string>).SESSION_IDLE_TIMEOUT_MINUTES, '1440');
});

test('签名密钥与空闲超时非法配置在部署校验阶段拒绝且不泄露密钥', () => {
  const invalidKeys: Array<[Record<string, string>, RegExp]> = [
    [{ SESSION_SIGNING_KEYS: `k1:${Buffer.alloc(16).toString('base64')}` }, /SESSION_SIGNING_KEYS.*32 bytes/],
    [{ SESSION_SIGNING_KEYS: `bad kid:${key1}` }, /SESSION_SIGNING_KEYS.*invalid key id/],
    [{ SESSION_SIGNING_KEYS: `k1:${key1},k1:${key2}` }, /SESSION_SIGNING_KEYS.*duplicate key id/],
    [{ SESSION_SIGNING_KEYS: `k1:${key1},k2:${key1}` }, /SESSION_SIGNING_KEYS.*duplicate signing key/],
    [{ SESSION_SIGNING_KEYS: '[not-json' }, /SESSION_SIGNING_KEYS.*invalid JSON/],
    [{ SESSION_SIGNING_KEYS: '[]' }, /SESSION_SIGNING_KEYS.*at least one key/],
    [{ SESSION_SIGNING_KEY: 'short' }, /SESSION_SIGNING_KEY.*32 bytes/],
    [{ SESSION_SIGNING_KEY: `k1:${key1}` }, /SESSION_SIGNING_KEY.*32 bytes/],
  ];
  for (const [env, pattern] of invalidKeys) {
    assert.throws(
      () => readDeploymentSettings(template, { ...baseEnv, ...env }),
      (error: Error) => {
        assert.match(error.message, pattern);
        assert.equal(error.message.includes(key1), false);
        assert.equal(error.message.includes(key2), false);
        return true;
      },
      JSON.stringify(env),
    );
  }
  for (const value of ['4', '43201', 'abc', '5.5', '-1']) {
    assert.throws(
      () => readDeploymentSettings(template, { ...baseEnv, SESSION_IDLE_TIMEOUT_MINUTES: value }),
      /SESSION_IDLE_TIMEOUT_MINUTES/,
      value,
    );
  }
  // 显式签名 kid 与旧 ENCRYPTION_KEY 派生 kid 冲突（不同密钥）时部署阶段拒绝。
  const legacyKid = nodeEncryptionKeyId(key1);
  assert.throws(
    () => readDeploymentSettings(template, { ...baseEnv, SESSION_SIGNING_KEYS: `${legacyKid}:${key2}` }),
    /SESSION_SIGNING_KEYS.*冲突/,
  );
  // 同一把密钥显式写成旧派生 kid 合法（与运行时兼容条目一致）。
  assert.equal(
    readDeploymentSettings(template, { ...baseEnv, SESSION_SIGNING_KEYS: `${legacyKid}:${key1}` }).secrets.SESSION_SIGNING_KEYS,
    `${legacyKid}:${key1}`,
  );
  assert.throws(
    () => readDeploymentSettings({ ...template, vars: { SESSION_SIGNING_KEYS: `k:${key1}` } }, baseEnv),
    /Secret/,
  );
  assert.throws(
    () => readDeploymentSettings({ ...template, vars: { SESSION_SIGNING_KEY: key1 } }, baseEnv),
    /Secret/,
  );
});

test('部署脚本仅显式同步会话签名密钥，保留 Worker 已有值且不写入普通变量', () => {
  assert.deepEqual(prepareSessionSigningSecrets(settings), {});
  assert.deepEqual(prepareSessionSigningSecrets({
    ...settings, secrets: { SESSION_SIGNING_KEYS: `new:${key2},old:${key1}` },
  }), { SESSION_SIGNING_KEYS: `new:${key2},old:${key1}` });
  assert.deepEqual(prepareSessionSigningSecrets({
    ...settings, secrets: { SESSION_SIGNING_KEY: key2 },
  }), { SESSION_SIGNING_KEY: key2 });

  const configured = readDeploymentSettings(template, {
    ...baseEnv, SESSION_SIGNING_KEYS: `new:${key2}`, SESSION_SIGNING_KEY: key1,
  });
  const serialized = stringify(createDeploymentConfig(template, configured, database));
  assert.equal(serialized.includes(key1), false);
  assert.equal(serialized.includes(key2), false);
});
