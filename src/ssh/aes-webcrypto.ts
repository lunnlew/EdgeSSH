import { toBufferSource } from './utils.ts';

/**
 * 私钥解密用到的 WebCrypto AES 一次性解密封装。
 *
 * 只放语义与 WebCrypto 原生模式完全一致、可以用 native 实现替代纯 TS 的路径：
 * - `aesCtrDecrypt`：AES-CTR，counter 是 16 字节大端整数，WebCrypto 的 `length: 128`
 *   表示整块 128 位按大端递增（溢出回绕），与 RFC 4344 / OpenSSH CTR 语义一致。
 * - `aesCbcDecryptPkcs7`：AES-CBC + 标准 PKCS#7 填充（PKCS#8 PBES2 使用）。
 *
 * OpenSSH 新格式私钥的 aes*-cbc 使用递增计数器填充（1,2,...,N）而非 PKCS#7，
 * WebCrypto AES-CBC 会按 PKCS#7 校验并抛错，因此那条路径继续使用纯 TS 实现（aes.ts）。
 */

function assertAesKey(key: Uint8Array): void {
  if (key.length !== 16 && key.length !== 24 && key.length !== 32) {
    throw new Error(`AES key must be 16, 24 or 32 bytes, got ${key.length}`);
  }
}

export async function aesCtrDecrypt(
  key: Uint8Array,
  iv: Uint8Array,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  assertAesKey(key);
  if (iv.length !== 16) throw new Error(`AES-CTR requires a 16-byte IV, got ${iv.length}`);
  const cryptoKey = await crypto.subtle.importKey(
    'raw', toBufferSource(key), { name: 'AES-CTR' }, false, ['decrypt'],
  );
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-CTR', counter: toBufferSource(iv), length: 128 },
    cryptoKey,
    toBufferSource(ciphertext),
  ));
}

/**
 * AES-CBC 解密并校验/剥离 PKCS#7 填充。
 * 填充非法（包括口令错误导致的随机明文）时 WebCrypto 会抛 OperationError，由调用方映射为业务错误。
 */
export async function aesCbcDecryptPkcs7(
  key: Uint8Array,
  iv: Uint8Array,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  assertAesKey(key);
  if (iv.length !== 16) throw new Error(`AES-CBC requires a 16-byte IV, got ${iv.length}`);
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error('AES-CBC ciphertext must be a non-empty multiple of 16 bytes');
  }
  const cryptoKey = await crypto.subtle.importKey(
    'raw', toBufferSource(key), { name: 'AES-CBC' }, false, ['decrypt'],
  );
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: toBufferSource(iv) },
    cryptoKey,
    toBufferSource(ciphertext),
  ));
}
