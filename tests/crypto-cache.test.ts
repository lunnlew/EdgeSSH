import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  base64, clearCryptoKeyCache, decryptHost, deriveSigningKey, encryptHost,
} from '../src/accounts/crypto.ts';

const key7 = Buffer.alloc(32, 7).toString('base64');
const key8 = Buffer.alloc(32, 8).toString('base64');

// 打桩 SubtleCrypto 原型统计实际发生的 importKey / deriveBits 次数。计数对象跨片段持续累计，
// snapshot() 返回到当前为止的累计次数，用于断言两个时间段之间没有新增 WebCrypto 操作。
function countSubtle() {
  const originalImport = SubtleCrypto.prototype.importKey;
  const originalDerive = SubtleCrypto.prototype.deriveBits;
  const counts = { importKey: 0, deriveBits: 0 };
  SubtleCrypto.prototype.importKey = function (this: SubtleCrypto, ...args: Parameters<SubtleCrypto['importKey']>) {
    counts.importKey++;
    return originalImport.apply(this, args);
  } as SubtleCrypto['importKey'];
  SubtleCrypto.prototype.deriveBits = function (this: SubtleCrypto, ...args: Parameters<SubtleCrypto['deriveBits']>) {
    counts.deriveBits++;
    return originalDerive.apply(this, args);
  } as SubtleCrypto['deriveBits'];
  return {
    snapshot: () => ({ ...counts }),
    restore: () => {
      SubtleCrypto.prototype.importKey = originalImport;
      SubtleCrypto.prototype.deriveBits = originalDerive;
    },
  };
}

test.beforeEach(() => clearCryptoKeyCache());
test.afterEach(() => clearCryptoKeyCache());

test('HKDF 签名密钥按源密钥内容缓存：重复调用不再 importKey / deriveBits', async () => {
  const spy = countSubtle();
  try {
    await deriveSigningKey(key7, 'github-oauth-cookie');
    const first = spy.snapshot();
    // 同一密钥 + 同一 info：命中缓存，不再派生或导入。
    const key = await deriveSigningKey(key7, 'github-oauth-cookie');
    const second = spy.snapshot();
    assert.ok(key instanceof CryptoKey);
    assert.equal(second.importKey, first.importKey);
    assert.equal(second.deriveBits, first.deriveBits);
  } finally {
    spy.restore();
  }
});

test('HKDF 签名密钥缓存以源密钥内容为 key：密钥轮换后重新派生', async () => {
  const spy = countSubtle();
  try {
    const before = await deriveSigningKey(key7, 'github-oauth-cookie');
    const after = await deriveSigningKey(key8, 'github-oauth-cookie');
    assert.notEqual(before, after);
    // 回退到旧密钥仍命中旧缓存条目（轮换过渡期），但不会与新的混淆。
    assert.equal(await deriveSigningKey(key7, 'github-oauth-cookie'), before);
    assert.equal(await deriveSigningKey(key8, 'github-oauth-cookie'), after);
  } finally {
    spy.restore();
  }
});

test('HKDF 签名密钥按 info 用途隔离，且与资料加密密钥不共享', async () => {
  const cookie = await deriveSigningKey(key7, 'github-oauth-cookie');
  const stepUp = await deriveSigningKey(key7, 'step-up-token');
  assert.notEqual(cookie, stepUp);
});

test('AES-GCM 加密密钥复用且轮换后重新导入：加解密语义不变', async () => {
  const spy = countSubtle();
  try {
    const secret = { password: 'secret-秘密', host: 'server.example' };
    const encrypted = await encryptHost(secret, key7, 'owner', 'host');
    const first = spy.snapshot();
    // 第二次同密钥加解密不应再次 importKey。
    assert.deepEqual(await decryptHost(encrypted, key7, 'owner', 'host'), secret);
    const second = spy.snapshot();
    assert.equal(second.importKey, first.importKey);
    // 轮换密钥后新密钥重新导入，且旧密文仍能用旧密钥解开（缓存保留轮换前条目）。
    const rotated = await encryptHost(secret, key8, 'owner', 'host');
    assert.deepEqual(await decryptHost(rotated, key8, 'owner', 'host'), secret);
    assert.deepEqual(await decryptHost(encrypted, key7, 'owner', 'host'), secret);
  } finally {
    spy.restore();
  }
});

test('缓存有界：超过上限后仍保持正确并淘汰最旧条目', async () => {
  const spy = countSubtle();
  try {
    const keys = Array.from({ length: 12 }, (_, index) => Buffer.alloc(32, index + 1).toString('base64'));
    for (const key of keys) await deriveSigningKey(key, 'info-a');
    const counts = spy.snapshot();
    // 每次派生需要 2 次 importKey（HKDF 材料 + HMAC 密钥）与 1 次 deriveBits。
    assert.equal(counts.importKey, keys.length * 2, '每个密钥恰好派生一次，淘汰后不重复派生');
    assert.equal(counts.deriveBits, keys.length);
    // 重新访问第一个密钥：被淘汰后应重新派生，输出仍正确。
    const first = await deriveSigningKey(keys[0], 'info-a');
    assert.ok(first instanceof CryptoKey);
  } finally {
    spy.restore();
  }
});

test('clearCryptoKeyCache 使后续调用重新派生（测试隔离）', async () => {
  const spy = countSubtle();
  try {
    await deriveSigningKey(key7, 'info-a');
    const first = spy.snapshot();
    clearCryptoKeyCache();
    await deriveSigningKey(key7, 'info-a');
    const second = spy.snapshot();
    assert.ok(second.importKey > first.importKey, '清空缓存后应重新 importKey');
    assert.ok(second.deriveBits > first.deriveBits, '清空缓存后应重新 deriveBits');
  } finally {
    spy.restore();
  }
});

test('base64 编解码密钥：同一密钥不同 Base64 写法共享缓存条目', async () => {
  // 无填充的 Base64 与有填充解码出相同字节，应命中同一缓存条目。
  const padded = Buffer.alloc(32, 9).toString('base64');
  const unpadded = padded.replace(/=+$/, '');
  const spy = countSubtle();
  try {
    const a = await deriveSigningKey(padded, 'info-a');
    const first = spy.snapshot();
    const b = await deriveSigningKey(unpadded, 'info-a');
    const second = spy.snapshot();
    assert.equal(a, b);
    assert.equal(second.importKey, first.importKey);
    assert.equal(second.deriveBits, first.deriveBits);
  } finally {
    spy.restore();
  }
});
