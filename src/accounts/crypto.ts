const encoder = new TextEncoder();
const hkdfSalt = encoder.encode('edgessh:v1');
// 每个 isolate 只需保留当前密钥及轮换过渡期的少量条目；上限防止动态密钥撑大常驻内存。
const KEY_CACHE_LIMIT = 4;

const encryptionKeys = new Map<string, Promise<CryptoKey>>();
const hkdfSigningKeys = new Map<string, Promise<CryptoKey>>();

function cached<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit) return hit;
  let pending: Promise<T>;
  pending = load().catch((error) => {
    // 失败不入缓存，避免瞬时错误被永久放大。
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  });
  cache.set(key, pending);
  while (cache.size > KEY_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return pending;
}

/** 仅用于测试隔离：清空当前 isolate 内的密钥缓存，不影响任何已生成的密文或令牌。 */
export function clearCryptoKeyCache(): void {
  encryptionKeys.clear();
  hkdfSigningKeys.clear();
}

export function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function unbase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

export async function digest(value: string): Promise<string> {
  return base64(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
}

export function encryptionKeyBytes(secret: string): Uint8Array<ArrayBuffer> {
  const key = unbase64(secret);
  if (key.length !== 32) throw new Error('ENCRYPTION_KEY must be 32 bytes encoded as base64');
  return key;
}

// 以解码后的密钥字节作为缓存键：同一把密钥的不同 Base64 写法（含/不含填充）共享缓存条目，
// 密钥轮换（ENCRYPTION_KEY 内容变化）时自然未命中并重新导入。
async function encryptionKey(secret: string): Promise<CryptoKey> {
  const bytes = encryptionKeyBytes(secret);
  return cached(encryptionKeys, base64(bytes), () =>
    crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']));
}

/**
 * 从 ENCRYPTION_KEY 经 HKDF 派生用途隔离的 HS256 签名密钥，并按「源密钥字节 + info」缓存导入后的 CryptoKey。
 * 缓存的是 CryptoKey 而非可变的字节数组，调用方（jose）可以直接复用而无需每次重新 importKey。
 */
export async function deriveSigningKey(secret: string, info: string): Promise<CryptoKey> {
  const bytes = encryptionKeyBytes(secret);
  const cacheKey = `${base64(bytes)}\0${info}`;
  return cached(hkdfSigningKeys, cacheKey, async () => {
    const material = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveBits']);
    const derived = await crypto.subtle.deriveBits({
      name: 'HKDF', hash: 'SHA-256', salt: hkdfSalt, info: encoder.encode(info),
    }, material, 256);
    return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  });
}

export async function encryptHost(value: unknown, secret: string, accountId: string, hostId: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv, additionalData: encoder.encode(`edgessh:v1:${accountId}:${hostId}`),
  }, await encryptionKey(secret), encoder.encode(JSON.stringify(value)));
  // AAD 绑定账户与记录，防止数据库中的密文被挪到另一个账户或主机。
  const bytes = new Uint8Array(ciphertext);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `v1.${base64(iv)}.${btoa(binary)}`;
}

export async function decryptHost<T>(value: string, secret: string, accountId: string, hostId: string): Promise<T> {
  const [version, iv, ciphertext] = value.split('.');
  if (version !== 'v1') throw new Error('Unsupported ciphertext version');
  const plaintext = await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: unbase64(iv), additionalData: encoder.encode(`edgessh:v1:${accountId}:${hostId}`),
  }, await encryptionKey(secret), unbase64(ciphertext));
  return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}
