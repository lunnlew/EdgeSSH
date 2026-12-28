import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'smol-toml';
import { CloudflareApi } from '../scripts/cloudflare-api.ts';
import { readDeploymentSettings } from '../scripts/deployment-config.ts';
import { prepareEncryptionSecret } from '../scripts/deployment-secrets.ts';
import { nodeEncryptionKeyId, validateEncryptionKeyConfig } from '../scripts/encryption-keys.ts';
import { deriveEncryptionKeyId } from '../src/accounts/crypto.ts';
import type { DeploymentSettings } from '../scripts/deployment-config.ts';

const template = parse(await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8'));
const key1 = Buffer.alloc(32, 1).toString('base64');
const key2 = Buffer.alloc(32, 2).toString('base64');
const key3 = Buffer.alloc(32, 3).toString('base64');
const baseEnv = {
  CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
  CLOUDFLARE_API_TOKEN: 'token',
  ENCRYPTION_KEY: key1,
  ACCESS_TEAM_DOMAIN: 'example.cloudflareaccess.com',
  ACCESS_AUD: 'test-audience',
};
const settings: DeploymentSettings = {
  accountId: 'a'.repeat(32), apiToken: 'token', workerName: 'edgessh',
  databaseName: 'edgessh-accounts', adminEmail: 'admin@example.com',
  authProvider: 'cloudflare', identityProviderIds: [], observabilityEnabled: false, secrets: {},
};
const database = { uuid: 'test-database', name: settings.databaseName };
const json = (result: unknown) => Response.json({ success: true, result });

test('ENCRYPTION_KEYS 支持逗号分隔与 JSON 数组，并随部署配置一起校验', () => {
  const comma = readDeploymentSettings(template, { ...baseEnv, ENCRYPTION_KEYS: `new:${key2},old:${key1}` });
  assert.equal(comma.secrets.ENCRYPTION_KEYS, `new:${key2},old:${key1}`);
  assert.equal(comma.secrets.ENCRYPTION_KEY, key1);

  const jsonList = readDeploymentSettings(template, {
    ...baseEnv, ENCRYPTION_KEY: '', ENCRYPTION_KEYS: JSON.stringify([`new:${key2}`, key1]),
  });
  assert.equal(jsonList.secrets.ENCRYPTION_KEYS, JSON.stringify([`new:${key2}`, key1]));
  assert.equal(jsonList.secrets.ENCRYPTION_KEY, undefined);

  // 仅配置 ENCRYPTION_KEYS 也合法（多密钥部署可不再设置旧 ENCRYPTION_KEY）。
  const onlyKeys = readDeploymentSettings(template, { ...baseEnv, ENCRYPTION_KEY: '', ENCRYPTION_KEYS: `new:${key2}` });
  assert.equal(onlyKeys.secrets.ENCRYPTION_KEYS, `new:${key2}`);
  assert.equal(onlyKeys.secrets.ENCRYPTION_KEY, undefined);
});

test('ENCRYPTION_KEYS 格式、数量、重复与冲突在部署校验阶段拒绝且不泄露密钥', () => {
  const invalid: Array<[string, RegExp]> = [
    [`k1:${Buffer.alloc(16).toString('base64')}`, /ENCRYPTION_KEYS.*32 bytes/],
    [`bad kid:${key1}`, /ENCRYPTION_KEYS.*invalid key id/],
    [`k1:${key1},k1:${key2}`, /ENCRYPTION_KEYS.*duplicate key id/],
    [`k1:${key1},k2:${key1}`, /ENCRYPTION_KEYS.*duplicate encryption key/],
    ['[not-json', /ENCRYPTION_KEYS.*invalid JSON/],
    ['[]', /ENCRYPTION_KEYS.*at least one key/],
    [Array.from({ length: 9 }, (_, index) => `k${index}:${Buffer.alloc(32, index + 10).toString('base64')}`).join(','),
      /ENCRYPTION_KEYS.*at most 8 keys/],
  ];
  for (const [value, pattern] of invalid) {
    assert.throws(
      () => readDeploymentSettings(template, { ...baseEnv, ENCRYPTION_KEY: '', ENCRYPTION_KEYS: value }),
      (error: Error) => {
        assert.match(error.message, pattern);
        assert.equal(error.message.includes(key1), false);
        assert.equal(error.message.includes(key2), false);
        return true;
      },
      value,
    );
  }
  // ENCRYPTION_KEY 派生 kid 与 ENCRYPTION_KEYS 显式 kid 冲突（不同密钥）。
  const legacyKid = nodeEncryptionKeyId(key1);
  assert.throws(
    () => readDeploymentSettings(template, { ...baseEnv, ENCRYPTION_KEYS: `${legacyKid}:${key2}` }),
    /ENCRYPTION_KEYS/,
  );
  // ENCRYPTION_KEYS 不得放到 wrangler.toml 的 vars。
  assert.throws(
    () => readDeploymentSettings({ ...template, vars: { ENCRYPTION_KEYS: `k:${key1}` } }, baseEnv),
    /Secret/,
  );
});

test('Node 侧同步 kid 派生与 Worker WebCrypto 派生一致，且第一项优先作为写密钥', async () => {
  for (const secret of [key1, key2, key3]) {
    assert.equal(nodeEncryptionKeyId(secret), await deriveEncryptionKeyId(secret));
  }
  const config = validateEncryptionKeyConfig({ ENCRYPTION_KEY: key1, ENCRYPTION_KEYS: `new:${key2},old:${key3}` });
  assert.equal(config.active.kid, 'new');
  assert.equal(config.active.secret, key2);
  assert.equal(config.legacyKid, nodeEncryptionKeyId(key1));
  assert.deepEqual(config.keys.map((entry) => entry.kid), ['new', 'old']);

  const onlyKeys = validateEncryptionKeyConfig({ ENCRYPTION_KEYS: key3 });
  assert.equal(onlyKeys.active.kid, nodeEncryptionKeyId(key3));
  const single = validateEncryptionKeyConfig({ ENCRYPTION_KEY: key1 });
  assert.equal(single.active.kid, nodeEncryptionKeyId(key1));
  assert.deepEqual(single.keys, []);
  assert.throws(() => validateEncryptionKeyConfig({}), /缺少 ENCRYPTION_KEY 或 ENCRYPTION_KEYS/);
});

test('部署脚本保留已有密钥：ENCRYPTION_KEY 不被覆盖，ENCRYPTION_KEYS 由显式配置同步', async () => {
  const untouched = new CloudflareApi('token', async () => { throw Error('must not query'); });
  // Worker 已有 ENCRYPTION_KEY：显式提供 ENCRYPTION_KEYS 时只同步该 Secret，旧密钥保留在 Worker。
  const rotating = { ...settings, secrets: { ENCRYPTION_KEYS: `new:${key2},old:${key1}` } };
  assert.deepEqual(await prepareEncryptionSecret(untouched, rotating, database, new Set(['ENCRYPTION_KEY'])), {
    ENCRYPTION_KEYS: `new:${key2},old:${key1}`,
  });
  // Worker 已有 ENCRYPTION_KEYS 且未提供新配置：不生成也不改写。
  assert.deepEqual(await prepareEncryptionSecret(untouched, settings, database, new Set(['ENCRYPTION_KEYS'])), {});
  assert.deepEqual(await prepareEncryptionSecret(untouched, settings, database, new Set(['ENCRYPTION_KEY', 'ENCRYPTION_KEYS'])), {});
  // 旧规则不变：遗留的 Actions ENCRYPTION_KEY 不覆盖 Worker 上的 ENCRYPTION_KEY。
  assert.deepEqual(await prepareEncryptionSecret(untouched, {
    ...settings, secrets: { ENCRYPTION_KEY: key2 },
  }, database, new Set(['ENCRYPTION_KEY'])), {});
  // 全新 Worker 提供 ENCRYPTION_KEYS 时直接写入，无需探测 D1。
  assert.deepEqual(await prepareEncryptionSecret(untouched, rotating, database, new Set()), {
    ENCRYPTION_KEYS: `new:${key2},old:${key1}`,
  });
  // 同时提供 ENCRYPTION_KEY 与 ENCRYPTION_KEYS 且 Worker 尚无密钥时两者一并写入。
  assert.deepEqual(await prepareEncryptionSecret(untouched, {
    ...settings, secrets: { ENCRYPTION_KEY: key1, ENCRYPTION_KEYS: `new:${key2},old:${key1}` },
  }, database, new Set()), {
    ENCRYPTION_KEY: key1, ENCRYPTION_KEYS: `new:${key2},old:${key1}`,
  });
});

test('D1 已有密文（含仅 workspace_security 行）且无任何密钥 Secret 时仍拒绝自动生成', async () => {
  for (const table of ['hosts', 'keychain', 'snippets', 'forward_rules', 'workspace_security']) {
    let checkedTable = '';
    const api = new CloudflareApi('token', async (_url, init) => {
      const { sql } = JSON.parse(String(init?.body));
      if (sql.includes('sqlite_master')) {
        assert.ok(sql.includes(`'${table}'`), `白名单应包含 ${table}`);
        return json([{ success: true, results: [{ name: table }] }]);
      }
      checkedTable = table;
      return json([{ success: true, results: [{ value: 1 }] }]);
    });
    await assert.rejects(prepareEncryptionSecret(api, settings, database, new Set()), /恢复原密钥/);
    assert.equal(checkedTable, table);
  }
  // 空表仍允许首次生成 32 字节 ENCRYPTION_KEY。
  const empty = new CloudflareApi('token', async () => json([{ success: true, results: [] }]));
  const generated = await prepareEncryptionSecret(empty, settings, database, new Set());
  assert.equal(Buffer.from(generated.ENCRYPTION_KEY!, 'base64').length, 32);
  assert.equal(generated.ENCRYPTION_KEYS, undefined);
});
