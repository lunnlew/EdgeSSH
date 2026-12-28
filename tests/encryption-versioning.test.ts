import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ciphertextHeader, clearCryptoKeyCache, decryptHost, deriveEncryptionKeyId, encryptHost,
  parseEncryptionKeyEntries, resolveEncryptionKeys, signingSecret,
} from '../src/accounts/crypto.ts';

const legacyKey = Buffer.alloc(32, 5).toString('base64');
// 固定向量：AES-256-GCM(legacyKey, iv=000102030405060708090a0b,
// aad="edgessh:v1:owner-legacy:host-legacy", {"password":"legacy-secret","host":"legacy.example"})，
// 由旧版 encryptHost（v1 格式，AAD edgessh:v1:<account>:<host>）生成。
const legacyVector = 'v1.AAECAwQFBgcICQoL.oYz2yD00G//wxxPN9fu3FWO2ORol+8H9HPMdQw3niPmpGWjQUWJX1Qa2W5Y9TcLwggvNge/OgkQxU/3+vohqajxtziY=';
const legacyPayload = { password: 'legacy-secret', host: 'legacy.example' };
const key1 = Buffer.alloc(32, 7).toString('base64');
const key2 = Buffer.alloc(32, 8).toString('base64');
const key3 = Buffer.alloc(32, 9).toString('base64');

test.beforeEach(() => clearCryptoKeyCache());

test('v1 固定向量仍可用单 ENCRYPTION_KEY 解密，且 AAD 绑定账户与记录', async () => {
  assert.deepEqual(await decryptHost(legacyVector, legacyKey, 'owner-legacy', 'host-legacy'), legacyPayload);
  await assert.rejects(decryptHost(legacyVector, legacyKey, 'owner-other', 'host-legacy'));
  await assert.rejects(decryptHost(legacyVector, legacyKey, 'owner-legacy', 'host-other'));
  await assert.rejects(decryptHost(legacyVector, key1, 'owner-legacy', 'host-legacy'));
});

test('v1 密文在迁移到 ENCRYPTION_KEYS 后仍可解密（旧 ENCRYPTION_KEY 或列表中的旧密钥）', async () => {
  assert.deepEqual(
    await decryptHost(legacyVector, { ENCRYPTION_KEY: legacyKey, ENCRYPTION_KEYS: `new:${key2}` }, 'owner-legacy', 'host-legacy'),
    legacyPayload,
  );
  assert.deepEqual(
    await decryptHost(legacyVector, { ENCRYPTION_KEYS: `new:${key2},old:${legacyKey}` }, 'owner-legacy', 'host-legacy'),
    legacyPayload,
  );
  await assert.rejects(
    decryptHost(legacyVector, { ENCRYPTION_KEYS: `new:${key2}` }, 'owner-legacy', 'host-legacy'),
  );
});

test('v2 密文携带派生 kid，可往返解密且绑定版本、kid、账户与记录', async () => {
  const payload = { password: 'password-秘密', host: 'server.example' };
  const encrypted = await encryptHost(payload, key1, 'owner-a', 'host-a');
  const [version, kid, iv, ciphertext] = encrypted.split('.');
  assert.equal(version, 'v2');
  assert.equal(encrypted.split('.').length, 4);
  assert.equal(kid, await deriveEncryptionKeyId(key1));
  assert.match(kid, /^[0-9a-f]{16}$/);
  assert.ok(iv.length > 0 && ciphertext.length > 0);
  assert.equal(encrypted.includes(payload.password), false);
  assert.deepEqual(ciphertextHeader(encrypted), { version: 'v2', kid });
  assert.deepEqual(await decryptHost(encrypted, key1, 'owner-a', 'host-a'), payload);
  assert.deepEqual(await decryptHost(encrypted, { ENCRYPTION_KEY: key1 }, 'owner-a', 'host-a'), payload);

  await assert.rejects(decryptHost(encrypted, key1, 'owner-b', 'host-a'));
  await assert.rejects(decryptHost(encrypted, key1, 'owner-a', 'host-b'));
  // 密文被篡改（改 ciphertext 或 iv）必须失败。
  const parts = encrypted.split('.');
  parts[3] = (parts[3][0] === 'A' ? 'B' : 'A') + parts[3].slice(1);
  await assert.rejects(decryptHost(parts.join('.'), key1, 'owner-a', 'host-a'));
  const ivParts = encrypted.split('.');
  ivParts[2] = (ivParts[2][0] === 'A' ? 'B' : 'A') + ivParts[2].slice(1);
  await assert.rejects(decryptHost(ivParts.join('.'), key1, 'owner-a', 'host-a'));
});

test('未知 kid、错密钥、畸形与不支持的版本均 fail closed 且报错清晰', async () => {
  const encrypted = await encryptHost({ password: 'secret' }, key1, 'owner', 'host');
  const [version, kid, iv, ciphertext] = encrypted.split('.');

  await assert.rejects(
    decryptHost(`v2.unknownkid.${iv}.${ciphertext}`, key1, 'owner', 'host'),
    /Unknown encryption key id: unknownkid/,
  );
  // 同名 kid 但配置了不同密钥：已知 kid，AES-GCM 认证失败。
  await assert.rejects(
    decryptHost(encrypted, { ENCRYPTION_KEYS: `${kid}:${key2}` }, 'owner', 'host'),
  );
  await assert.rejects(decryptHost(`v2.${kid}.${iv}`, key1, 'owner', 'host'), /Malformed v2 ciphertext/);
  await assert.rejects(decryptHost('v1.onlytwo', key1, 'owner', 'host'), /Malformed v1 ciphertext/);
  await assert.rejects(decryptHost('v3.foo.bar', key1, 'owner', 'host'), /Unsupported ciphertext version/);
  await assert.rejects(decryptHost(`${version}.${kid}.${iv}.${ciphertext}.extra`, key1, 'owner', 'host'), /Malformed v2 ciphertext/);
  await assert.rejects(decryptHost(encrypted, '', 'owner', 'host'), /ENCRYPTION_KEY is not configured/);
});

test('多密钥列表支持逗号分隔、JSON 数组与自动派生 kid', async () => {
  const derived = await deriveEncryptionKeyId(key1);
  assert.deepEqual(parseEncryptionKeyEntries(`${key1}`), [{ secret: key1 }]);
  assert.deepEqual(parseEncryptionKeyEntries(`k1:${key1}`), [{ kid: 'k1', secret: key1 }]);
  assert.deepEqual(
    parseEncryptionKeyEntries(` new : ${key2} ,\nold:${key1} `),
    [{ kid: 'new', secret: key2 }, { kid: 'old', secret: key1 }],
  );
  assert.deepEqual(
    parseEncryptionKeyEntries(JSON.stringify([`k2:${key2}`, key1])),
    [{ kid: 'k2', secret: key2 }, { secret: key1 }],
  );
  assert.equal(derived.length, 16);
  const ring = await resolveEncryptionKeys({ ENCRYPTION_KEYS: `k2:${key2},${key1}` });
  assert.equal(ring.activeKid, 'k2');
  assert.equal(ring.activeSecret, key2);
  assert.equal(ring.keys.get('k2'), key2);
  assert.equal(ring.keys.get(derived), key1);
  // 同一密钥带/不带 Base64 填充解析为同一密钥，不报重复。
  assert.deepEqual(parseEncryptionKeyEntries(key1.replace(/=+$/, '')), [{ secret: key1.replace(/=+$/, '') }]);
});

test('多密钥配置校验格式、数量、重复与冲突', async () => {
  assert.deepEqual(parseEncryptionKeyEntries(''), []);
  await assert.rejects(resolveEncryptionKeys({}), /ENCRYPTION_KEY is not configured/);
  await assert.rejects(resolveEncryptionKeys({ ENCRYPTION_KEYS: '  ' }), /ENCRYPTION_KEY is not configured/);
  assert.throws(() => parseEncryptionKeyEntries('[]'), /at least one key/);
  assert.throws(() => parseEncryptionKeyEntries(' , '), /at least one key/);
  assert.throws(() => parseEncryptionKeyEntries('[not-json', 'ENCRYPTION_KEYS'), /invalid JSON array/);
  assert.throws(() => parseEncryptionKeyEntries('[{"kid":"k","key":"x"}]'), /JSON array/);
  assert.throws(() => parseEncryptionKeyEntries(`k:${Buffer.alloc(16).toString('base64')}`), /32 bytes/);
  assert.throws(() => parseEncryptionKeyEntries(`bad kid!:${key1}`), /invalid key id/);
  assert.throws(() => parseEncryptionKeyEntries(`bad/kid:${key1}`), /invalid key id/);
  assert.throws(() => parseEncryptionKeyEntries(`k1:${key1},k1:${key2}`), /duplicate key id/);
  assert.throws(() => parseEncryptionKeyEntries(`k1:${key1},k2:${key1}`), /duplicate encryption key/);
  const tooMany = Array.from({ length: 9 }, (_, index) => `k${index}:${Buffer.alloc(32, index + 1).toString('base64')}`).join(',');
  assert.throws(() => parseEncryptionKeyEntries(tooMany), /at most 8 keys/);

  // ENCRYPTION_KEY 与 ENCRYPTION_KEYS 的 kid 冲突（不同密钥复用同一 kid）必须拒绝。
  const legacyKid = await deriveEncryptionKeyId(legacyKey);
  await assert.rejects(
    resolveEncryptionKeys({ ENCRYPTION_KEY: legacyKey, ENCRYPTION_KEYS: `${legacyKid}:${key1}` }),
    /refers to more than one key/,
  );
});

test('ENCRYPTION_KEYS 第一项为写密钥，其余仅解密；轮换后新写旧读，移除旧密钥后旧密文不可读', async () => {
  const oldCiphertext = await encryptHost({ password: 'old' }, { ENCRYPTION_KEYS: `old:${key1}` }, 'owner', 'host');
  assert.equal(ciphertextHeader(oldCiphertext)?.version, 'v2');
  assert.equal((ciphertextHeader(oldCiphertext) as { kid: string }).kid, 'old');

  const rotating = { ENCRYPTION_KEYS: `new:${key2},old:${key1}` };
  // 轮换过渡期：新写入使用第一项 new，旧密文仍可用第二项解密。
  const newCiphertext = await encryptHost({ password: 'new' }, rotating, 'owner', 'host');
  assert.equal((ciphertextHeader(newCiphertext) as { kid: string }).kid, 'new');
  assert.deepEqual(await decryptHost(oldCiphertext, rotating, 'owner', 'host'), { password: 'old' });
  assert.deepEqual(await decryptHost(newCiphertext, rotating, 'owner', 'host'), { password: 'new' });

  // 移除旧密钥后：只剩 new，旧密文因 kid 未配置而明确报错。
  const rotatedOnly = { ENCRYPTION_KEYS: `new:${key2}` };
  assert.deepEqual(await decryptHost(newCiphertext, rotatedOnly, 'owner', 'host'), { password: 'new' });
  await assert.rejects(
    decryptHost(oldCiphertext, rotatedOnly, 'owner', 'host'),
    /Unknown encryption key id: old/,
  );
});

test('单 ENCRYPTION_KEY 写入的 v2 密文在新增 ENCRYPTION_KEYS 轮换后仍可解密', async () => {
  // 旧部署：只有 ENCRYPTION_KEY，已写出带派生 kid 的 v2 密文。
  const oldCiphertext = await encryptHost({ password: 'old' }, key1, 'owner', 'host');
  const derivedKid = await deriveEncryptionKeyId(key1);
  assert.equal((ciphertextHeader(oldCiphertext) as { kid: string }).kid, derivedKid);

  // 轮换：新增 ENCRYPTION_KEYS（新密钥在前），旧 ENCRYPTION_KEY 仍在 Worker 中仅作解密。
  const rotating = { ENCRYPTION_KEY: key1, ENCRYPTION_KEYS: `new:${key2}` };
  assert.deepEqual(await decryptHost(oldCiphertext, rotating, 'owner', 'host'), { password: 'old' });
  const fresh = await encryptHost({ password: 'new' }, rotating, 'owner', 'host');
  assert.equal((ciphertextHeader(fresh) as { kid: string }).kid, 'new');

  // 只在 ENCRYPTION_KEYS 中列出旧密钥（显式 kid 或派生 kid 均可）也能解密旧 v2。
  assert.deepEqual(
    await decryptHost(oldCiphertext, { ENCRYPTION_KEYS: `new:${key2},old:${key1}` }, 'owner', 'host'),
    { password: 'old' },
  );
  assert.deepEqual(
    await decryptHost(oldCiphertext, { ENCRYPTION_KEYS: `new:${key2}`, ENCRYPTION_KEY: key1 }, 'owner', 'host'),
    { password: 'old' },
  );
});

test('kid 由密钥内容确定性派生，且与 Base64 填充写法无关', async () => {
  const padded = await deriveEncryptionKeyId(key1);
  const unpadded = await deriveEncryptionKeyId(key1.replace(/=+$/, ''));
  assert.equal(padded, unpadded);
  assert.notEqual(padded, await deriveEncryptionKeyId(key2));
  assert.notEqual(padded, await deriveEncryptionKeyId(key3));
  // kid 不包含原密钥内容。
  assert.equal(padded.includes(key1.slice(0, 8)), false);
});

test('signingSecret 优先沿用 ENCRYPTION_KEY，仅配置 ENCRYPTION_KEYS 时使用写密钥', () => {
  assert.equal(signingSecret({ ENCRYPTION_KEY: key1 }), key1);
  assert.equal(signingSecret({ ENCRYPTION_KEY: key1, ENCRYPTION_KEYS: `new:${key2}` }), key1);
  assert.equal(signingSecret({ ENCRYPTION_KEYS: `new:${key2},old:${key1}` }), key2);
  assert.equal(signingSecret({ ENCRYPTION_KEYS: JSON.stringify([`new:${key2}`]) }), key2);
  assert.throws(() => signingSecret({}), /ENCRYPTION_KEY is not configured/);
});
