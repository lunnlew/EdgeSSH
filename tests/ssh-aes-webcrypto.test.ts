import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { aes } from '../src/ssh/aes.ts';
import { aesCbcDecryptPkcs7, aesCtrDecrypt } from '../src/ssh/aes-webcrypto.ts';
import { MISSING_SSH_KEYGEN, encryptedKeyFixture, hasSshKeygen } from './fixtures/encrypted-keys.ts';
import { pemKeyFixture } from './fixtures/pem-keys.ts';

/**
 * WebCrypto 替换路径（aes-webcrypto.ts）的语义等价与回归测试。
 *
 * - AES-CTR：与纯 TS aes-js（RFC 4344 128 位大端 counter）逐字节对比，含跨字节进位回绕与各种密钥长度；
 * - AES-CBC + PKCS#7：与纯 TS aes-js 的 PKCS#7 加密/解密逐字节对比，并验证非法填充被拒绝；
 * - 真实 workerd（Miniflare）下验证 AES-CTR counter 语义、加密私钥口令错误映射与指纹一致性。
 */

function bytes(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
}

function pkcs7Pad(data: Uint8Array): Uint8Array {
  const padding = 16 - (data.length % 16);
  const out = new Uint8Array(data.length + padding);
  out.set(data);
  out.fill(padding, data.length);
  return out;
}

test('aesCtrDecrypt 与纯 TS aes-js CTR 逐字节一致（含 128 位 counter 进位回绕）', async () => {
  const carryIv = new Uint8Array(16).fill(0xff);
  const tailCarryIv = new Uint8Array(16);
  tailCarryIv.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 0xff, 0xff, 0xff, 0xff]);
  for (const keyLength of [16, 24, 32]) {
    const key = bytes(keyLength, 17 + keyLength);
    const subtleKey = await crypto.subtle.importKey('raw', key, 'AES-CTR', false, ['encrypt']);
    for (const iv of [bytes(16, 31 + keyLength), carryIv, tailCarryIv]) {
      for (const length of [1, 15, 16, 17, 63, 64, 257, 1024]) {
        const plaintext = bytes(length, 41 + length);
        const pureCiphertext = new Uint8Array(new aes.ModeOfOperation.ctr(key, new aes.Counter(iv)).encrypt(plaintext));
        const webCiphertext = new Uint8Array(await crypto.subtle.encrypt(
          { name: 'AES-CTR', counter: iv, length: 128 }, subtleKey, plaintext,
        ));
        assert.deepEqual(webCiphertext, pureCiphertext, `key=${keyLength} len=${length}`);
        assert.deepEqual(await aesCtrDecrypt(key, iv, pureCiphertext), plaintext, `key=${keyLength} len=${length}`);
      }
    }
  }
});

test('aesCtrDecrypt 拒绝非法密钥或 IV 长度', async () => {
  await assert.rejects(() => aesCtrDecrypt(new Uint8Array(15), new Uint8Array(16), new Uint8Array(16)), /AES key/);
  await assert.rejects(() => aesCtrDecrypt(new Uint8Array(16), new Uint8Array(12), new Uint8Array(16)), /16-byte IV/);
});

test('aesCbcDecryptPkcs7 与纯 TS aes-js PKCS#7 加解密逐字节一致', async () => {
  for (const keyLength of [16, 24, 32]) {
    const key = bytes(keyLength, 53 + keyLength);
    const subtleKey = await crypto.subtle.importKey('raw', key, 'AES-CBC', false, ['encrypt']);
    for (const iv of [bytes(16, 61 + keyLength), new Uint8Array(16).fill(0xff)]) {
      for (const length of [0, 1, 15, 16, 17, 31, 32, 1218]) {
        const plaintext = bytes(length, 71 + length);
        const pureCiphertext = new Uint8Array(
          new aes.ModeOfOperation.cbc(key, iv).encrypt(pkcs7Pad(plaintext)),
        );
        const webCiphertext = new Uint8Array(await crypto.subtle.encrypt(
          { name: 'AES-CBC', iv }, subtleKey, plaintext,
        ));
        assert.deepEqual(webCiphertext, pureCiphertext, `key=${keyLength} len=${length}`);
        assert.deepEqual(await aesCbcDecryptPkcs7(key, iv, pureCiphertext), plaintext, `key=${keyLength} len=${length}`);
      }
    }
  }
});

test('aesCbcDecryptPkcs7 拒绝非法 PKCS#7 填充（口令错误路径）与非法输入', async () => {
  const key = bytes(32, 91);
  const iv = bytes(16, 92);
  const encryptBlock = (block: Uint8Array) =>
    new Uint8Array(new aes.ModeOfOperation.cbc(key, iv).encrypt(block));
  const blockWithLast = (last: number) => {
    const block = new Uint8Array(16).fill(0x41);
    block[15] = last;
    return block;
  };
  const badPaddingBlocks = [
    blockWithLast(0x41), // pad=0x41 越界
    new Uint8Array(16).fill(0), // pad=0 非法
    blockWithLast(2), // pad=2 但倒数第二字节不匹配
    blockWithLast(17), // pad=17 越界
  ];
  for (const block of badPaddingBlocks) {
    await assert.rejects(() => aesCbcDecryptPkcs7(key, iv, encryptBlock(block)), /./);
  }
  await assert.rejects(() => aesCbcDecryptPkcs7(key, iv, new Uint8Array(15)), /multiple of 16/);
  await assert.rejects(() => aesCbcDecryptPkcs7(key, iv, new Uint8Array(0)), /multiple of 16/);
  await assert.rejects(() => aesCbcDecryptPkcs7(new Uint8Array(17), iv, encryptBlock(new Uint8Array(16))), /AES key/);
  await assert.rejects(() => aesCbcDecryptPkcs7(key, new Uint8Array(8), encryptBlock(new Uint8Array(16))), /16-byte IV/);
});

test('真实 workerd 下 WebCrypto AES-CTR/CBC 与 OpenSSH/PKCS#8 解密行为一致', async (context) => {
  if (typeof crypto.subtle?.decrypt !== 'function') return context.skip('需要 WebCrypto');
  const canSsh = hasSshKeygen();
  const ctrKi = canSsh ? encryptedKeyFixture('ed25519Ctr') : null;
  const cbcKi = canSsh ? encryptedKeyFixture('rsaCbc') : null;
  const pkcs8 = pemKeyFixture('ed25519Pkcs8Encrypted');

  const ctrKey = bytes(32, 101);
  const ctrIv = new Uint8Array(16).fill(0xff);
  const ctrPlain = bytes(97, 102);
  const ctrCipher = new Uint8Array(new aes.ModeOfOperation.ctr(ctrKey, new aes.Counter(ctrIv)).encrypt(ctrPlain));

  const bundle = await build({
    stdin: { contents: `
      import { SSHAuth } from './src/ssh/auth.ts';
      import { aesCtrDecrypt } from './src/ssh/aes-webcrypto.ts';
      function decode(value) {
        const binary = atob(value);
        return Uint8Array.from(binary, (c) => c.charCodeAt(0));
      }
      export default { async fetch(request) {
        const input = await request.json();
        const ctrResult = await aesCtrDecrypt(decode(input.ctrKey), decode(input.ctrIv), decode(input.ctrCipher));
        const results = [];
        for (const item of input.keys) {
          try {
            const info = await SSHAuth.publicKeyInfo(item.pem, item.passphrase);
            results.push({ ok: true, fingerprint: info.fingerprint, publicKey: info.publicKey });
          } catch (error) {
            results.push({ ok: false, message: error instanceof Error ? error.message : String(error) });
          }
        }
        return Response.json({ ctr: Array.from(ctrResult), results });
      } };`,
    resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const mf = new Miniflare({ workers: [{ config: {
    name: 'aes-webcrypto-test', compatibilityDate: '2026-07-01',
    manifest: { mainModule: 'worker.js', modulesRoot: process.cwd(), modules: { 'worker.js': { type: 'esm', contents: bundle.outputFiles[0].text } } },
  } }] });
  try {
    const keys = [
      { pem: pkcs8.pem, passphrase: pkcs8.passphrase, expectedFingerprint: pkcs8.fingerprint },
      { pem: pkcs8.pem, passphrase: 'definitely-wrong', expectError: /Incorrect private key passphrase/ },
      ...(ctrKi ? [
        { pem: ctrKi.pem, passphrase: ctrKi.passphrase, expectedFingerprint: ctrKi.fingerprint },
        { pem: ctrKi.pem, passphrase: 'definitely-wrong', expectError: /Incorrect private key passphrase/ },
      ] : []),
      ...(cbcKi ? [
        { pem: cbcKi.pem, passphrase: cbcKi.passphrase, expectedFingerprint: cbcKi.fingerprint },
        { pem: cbcKi.pem, passphrase: 'definitely-wrong', expectError: /Incorrect private key passphrase/ },
      ] : []),
    ];
    const response = await mf.dispatchFetch('https://test.example', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ctrKey: Buffer.from(ctrKey).toString('base64'),
        ctrIv: Buffer.from(ctrIv).toString('base64'),
        ctrCipher: Buffer.from(ctrCipher).toString('base64'),
        keys: keys.map((key) => ({ pem: key.pem, passphrase: key.passphrase })),
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json() as {
      ctr: number[];
      results: { ok: boolean; fingerprint?: string; message?: string }[];
    };
    assert.deepEqual(Uint8Array.from(payload.ctr), ctrPlain, 'workerd AES-CTR counter 进位不匹配');
    assert.equal(payload.results.length, keys.length);
    payload.results.forEach((result, index) => {
      const expected = keys[index];
      if ('expectedFingerprint' in expected && expected.expectedFingerprint) {
        assert.equal(result.ok, true, result.message);
        assert.equal(result.fingerprint, expected.expectedFingerprint, `case ${index}`);
      } else if ('expectError' in expected && expected.expectError) {
        assert.equal(result.ok, false, `case ${index} 应失败`);
        assert.match(result.message ?? '', expected.expectError, `case ${index}`);
      }
    });
  } finally {
    await mf.dispose();
  }
});
