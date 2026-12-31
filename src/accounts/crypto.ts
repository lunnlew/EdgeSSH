const encoder = new TextEncoder();
const hkdfSalt = encoder.encode('edgessh:v1');
// 每个 isolate 只需保留当前密钥及轮换过渡期的少量条目；上限防止动态密钥撑大常驻内存。
const KEY_CACHE_LIMIT = 4;

/** 一条 ENCRYPTION_KEYS 配置允许同时携带的密钥数量上限。 */
export const MAX_ENCRYPTION_KEYS = 8;
/** 一条 SESSION_SIGNING_KEYS 配置允许同时携带的签名密钥数量上限。 */
export const MAX_SESSION_SIGNING_KEYS = 8;
/** 会话 Cookie 与 step-up JWT 的 HKDF 用途隔离标签（与旧版派生保持兼容）。 */
export const SESSION_SIGNING_INFO = 'github-oauth-cookie';
export const STEP_UP_SIGNING_INFO = 'step-up-token';
// key id 会出现在明文密文头 `v2.<kid>...` 中，只能是 URL 安全的短标识，不得编码密钥内容。
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const BASE64_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=?$/;

const encryptionKeys = new Map<string, Promise<CryptoKey>>();
const hkdfSigningKeys = new Map<string, Promise<CryptoKey>>();
const keyRings = new Map<string, Promise<EncryptionKeyRing>>();
const sessionSigningRings = new Map<string, Promise<SessionSigningKeyRing>>();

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
  keyRings.clear();
  sessionSigningRings.clear();
}

export function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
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

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/**
 * key id 由密钥字节的 SHA-256 前 8 字节（16 位十六进制）派生：
 * 确定性、可校验，且不可逆推出密钥；同一密钥的不同 Base64 写法得到相同 kid。
 */
export async function deriveEncryptionKeyId(secret: string): Promise<string> {
  const bytes = encryptionKeyBytes(secret);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return bytesToHex(hash.slice(0, 8));
}

export interface EncryptionKeyEntry {
  /** 显式配置的 key id；省略时由密钥内容派生。 */
  kid?: string;
  secret: string;
}

function normalizeKeySecret(value: string, label: string): string {
  const secret = value.trim();
  if (!BASE64_KEY_PATTERN.test(secret)) {
    throw new Error(`${label}: key must be 32 bytes encoded as standard base64`);
  }
  const bytes = unbase64(secret);
  if (bytes.length !== 32 || base64(bytes).replace(/=+$/, '') !== secret.replace(/=+$/, '')) {
    throw new Error(`${label}: key must be 32 bytes encoded as standard base64`);
  }
  return secret;
}

function parseKeyEntries(
  raw: string, label: string, kind: 'encryption key' | 'signing key', maxKeys: number,
): EncryptionKeyEntry[] {
  const value = raw.trim();
  if (!value) return [];
  let items: unknown[];
  if (value.startsWith('[')) {
    try {
      items = JSON.parse(value);
    } catch {
      throw new Error(`${label}: invalid JSON array`);
    }
    if (!Array.isArray(items) || items.some((item) => typeof item !== 'string')) {
      throw new Error(`${label}: must be a JSON array of "kid:key" strings or a comma-separated list`);
    }
  } else {
    items = value.split(/[,\r\n]+/).map((item) => item.trim()).filter((item) => item.length > 0);
  }
  if (!items.length) throw new Error(`${label}: at least one key is required`);
  if (items.length > maxKeys) {
    throw new Error(`${label}: at most ${maxKeys} keys are supported`);
  }
  const entries: EncryptionKeyEntry[] = [];
  const kids = new Set<string>();
  const secrets = new Set<string>();
  for (const [index, rawItem] of (items as string[]).entries()) {
    const token = rawItem.trim();
    if (!token) throw new Error(`${label}: entry ${index + 1} is empty`);
    const separator = token.indexOf(':');
    let kid: string | undefined;
    let secretText: string;
    if (separator === -1) {
      secretText = token;
    } else {
      kid = token.slice(0, separator).trim();
      secretText = token.slice(separator + 1).trim();
      if (!KEY_ID_PATTERN.test(kid)) throw new Error(`${label}: entry ${index + 1} has an invalid key id`);
    }
    const secret = normalizeKeySecret(secretText, `${label} entry ${index + 1}`);
    const canonical = secret.replace(/=+$/, '');
    if (secrets.has(canonical)) throw new Error(`${label}: duplicate ${kind} at entry ${index + 1}`);
    secrets.add(canonical);
    if (kid !== undefined) {
      if (kids.has(kid)) throw new Error(`${label}: duplicate key id "${kid}" at entry ${index + 1}`);
      kids.add(kid);
    }
    entries.push(kid === undefined ? { secret } : { kid, secret });
  }
  return entries;
}

/**
 * 解析多密钥配置。支持两种等价写法，每项为 `kid:base64key` 或仅 `base64key`（自动派生 kid）：
 *  - 逗号/换行分隔：`k2:<new>,k1:<old>`
 *  - JSON 字符串数组：`["k2:<new>","k1:<old>"]`
 * 第一项始终是当前写密钥，其余仅用于解密旧密文。
 */
export function parseEncryptionKeyEntries(raw: string, label = 'ENCRYPTION_KEYS'): EncryptionKeyEntry[] {
  return parseKeyEntries(raw, label, 'encryption key', MAX_ENCRYPTION_KEYS);
}

/**
 * 解析会话/step-up 签名密钥列表，写法与 ENCRYPTION_KEYS 相同：
 * 第一项用于签发，其余旧密钥仅用于验签（过渡期保留，移除后对应 kid 令牌立即失效）。
 */
export function parseSessionSigningKeyEntries(raw: string, label = 'SESSION_SIGNING_KEYS'): EncryptionKeyEntry[] {
  return parseKeyEntries(raw, label, 'signing key', MAX_SESSION_SIGNING_KEYS);
}

/** 单密钥配置（SESSION_SIGNING_KEY）的格式校验与规范化：不含 kid，kid 由密钥内容派生。 */
export function normalizeSessionSigningKeySecret(value: string, label = 'SESSION_SIGNING_KEY'): string {
  return normalizeKeySecret(value, label);
}

export interface EncryptionKeyEnv {
  ENCRYPTION_KEY?: string;
  ENCRYPTION_KEYS?: string;
}

export type EncryptionKeyInput = string | EncryptionKeyEnv;

export interface EncryptionKeyRing {
  /** 当前写密钥的 kid。 */
  activeKid: string;
  /** 当前写密钥（Base64）。 */
  activeSecret: string;
  /** 所有可用解密密钥：kid -> Base64 密钥（含显式 kid、派生 kid 与旧的 ENCRYPTION_KEY）。 */
  keys: ReadonlyMap<string, string>;
  /** 兼容解密 v1 密文的候选密钥（按优先顺序去重）。 */
  legacySecrets: readonly string[];
}

function keyInputStrings(input: EncryptionKeyInput): { legacy: string; keys: string } {
  if (typeof input === 'string') return { legacy: input, keys: '' };
  return { legacy: input.ENCRYPTION_KEY ?? '', keys: input.ENCRYPTION_KEYS ?? '' };
}

function resolveRing(legacyRaw: string, keysRaw: string): Promise<EncryptionKeyRing> {
  const legacy = legacyRaw.trim();
  const keys = keysRaw.trim();
  return cached(keyRings, `${keys}\0${legacy}`, async () => {
    const entries = parseEncryptionKeyEntries(keys);
    if (!entries.length && !legacy) throw new Error('ENCRYPTION_KEY is not configured');
    const map = new Map<string, string>();
    const legacySecrets: string[] = [];
    const addLegacy = (secret: string): void => {
      if (!legacySecrets.includes(secret)) legacySecrets.push(secret);
    };
    const register = (kid: string, secret: string, source: string): void => {
      const existing = map.get(kid);
      if (existing !== undefined && existing !== secret) {
        throw new Error(`Encryption key id "${kid}" refers to more than one key (${source})`);
      }
      map.set(kid, secret);
    };

    let legacySecret: string | undefined;
    if (legacy) {
      // 旧的单密钥 ENCRYPTION_KEY 继续用于解密 v1 密文以及历史上以派生 kid 写入的 v2 密文。
      legacySecret = normalizeKeySecret(legacy, 'ENCRYPTION_KEY');
      const derived = await deriveEncryptionKeyId(legacySecret);
      register(derived, legacySecret, 'ENCRYPTION_KEY');
      addLegacy(legacySecret);
    }

    const resolvedEntries: { kid: string; secret: string }[] = [];
    for (const [index, entry] of entries.entries()) {
      const source = `ENCRYPTION_KEYS entry ${index + 1}`;
      const derived = await deriveEncryptionKeyId(entry.secret);
      const kid = entry.kid ?? derived;
      register(kid, entry.secret, source);
      // 显式 kid 之外也登记派生 kid，便于兼容历史上以 ENCRYPTION_KEY 写入的同一把密钥。
      if (derived !== kid) register(derived, entry.secret, source);
      resolvedEntries.push({ kid, secret: entry.secret });
      addLegacy(entry.secret);
    }

    const active = resolvedEntries[0]
      ?? { kid: await deriveEncryptionKeyId(legacySecret!), secret: legacySecret! };
    return {
      activeKid: active.kid,
      activeSecret: active.secret,
      keys: map,
      legacySecrets,
    };
  });
}

/** 解析当前 Worker 环境或脚本传入的密钥集合（有界缓存，避免每请求重复解析/派生 kid）。 */
export function resolveEncryptionKeys(input: EncryptionKeyInput): Promise<EncryptionKeyRing> {
  const { legacy, keys } = keyInputStrings(input);
  return resolveRing(legacy, keys);
}

/**
 * 签名密钥（GitHub 会话、step-up 令牌）所用的源密钥：
 * 有 ENCRYPTION_KEY 时优先沿用旧密钥（轮换资料密钥不强制让已有会话失效）；
 * 仅配置 ENCRYPTION_KEYS 时使用写密钥（第一项）。
 */
export function signingSecret(input: EncryptionKeyEnv): string {
  const legacy = input.ENCRYPTION_KEY?.trim();
  if (legacy) return legacy;
  const raw = input.ENCRYPTION_KEYS?.trim();
  if (!raw) throw new Error('ENCRYPTION_KEY is not configured');
  const entries = parseEncryptionKeyEntries(raw, 'ENCRYPTION_KEYS');
  if (!entries.length) throw new Error('ENCRYPTION_KEYS: at least one key is required');
  return entries[0].secret;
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

/**
 * 会话 / step-up 签名密钥配置（与资料加密密钥分离）：
 *  - SESSION_SIGNING_KEYS：多密钥列表（写法同 ENCRYPTION_KEYS，第一项签发、其余验签）；
 *  - SESSION_SIGNING_KEY：单密钥（kid 自动派生），仅在未配置 SESSION_SIGNING_KEYS 时使用；
 *  - 两者都未配置时沿用旧行为：由 ENCRYPTION_KEY（或 ENCRYPTION_KEYS 第一项）经 HKDF 派生；
 *  - 旧的无 kid 令牌始终按 ENCRYPTION_KEY 派生密钥回退验签，便于升级过渡。
 */
export interface SessionSigningKeyEnv {
  ENCRYPTION_KEY?: string;
  ENCRYPTION_KEYS?: string;
  SESSION_SIGNING_KEY?: string;
  SESSION_SIGNING_KEYS?: string;
}

export interface SessionSigningKeyRing {
  /** 当前签发密钥的 kid。 */
  activeKid: string;
  /** 当前签发密钥（Base64）。 */
  activeSecret: string;
  /** kid -> Base64 密钥（含显式/派生 kid 与旧 ENCRYPTION_KEY 的派生 kid 兼容条目）。 */
  keys: ReadonlyMap<string, string>;
  /** 无 kid 旧令牌与旧派生 kid 的兼容源密钥（由 ENCRYPTION_KEY/ENCRYPTION_KEYS 第一项得到）。 */
  legacySecret: string;
}

function resolveSessionSigningRing(key: string, load: () => Promise<SessionSigningKeyRing>): Promise<SessionSigningKeyRing> {
  return cached(sessionSigningRings, key, load);
}

/** 解析当前环境的签名密钥环（按配置内容有界缓存，避免每请求重复解析与派生 kid）。 */
export function resolveSessionSigningKeys(input: SessionSigningKeyEnv): Promise<SessionSigningKeyRing> {
  const rawKeys = input.SESSION_SIGNING_KEYS?.trim() ?? '';
  const rawSingle = input.SESSION_SIGNING_KEY?.trim() ?? '';
  const legacyKey = input.ENCRYPTION_KEY?.trim() ?? '';
  const legacyKeys = input.ENCRYPTION_KEYS?.trim() ?? '';
  return resolveSessionSigningRing([rawKeys, rawSingle, legacyKey, legacyKeys].join('\0'), async () => {
    const legacySecret = signingSecret({ ENCRYPTION_KEY: legacyKey, ENCRYPTION_KEYS: legacyKeys });
    const keys = new Map<string, string>();
    const register = (kid: string, secret: string, source: string): void => {
      const existing = keys.get(kid);
      if (existing !== undefined && existing !== secret) {
        throw new Error(`Session signing key id "${kid}" refers to more than one key (${source})`);
      }
      keys.set(kid, secret);
    };
    const legacyKid = await deriveEncryptionKeyId(legacySecret);
    // 兼容旧版派生签名（无 kid 走 legacySecret；新代码曾以派生 kid 签发的令牌也能继续验证）。
    register(legacyKid, legacySecret, 'ENCRYPTION_KEY');
    let entries: EncryptionKeyEntry[] = [];
    if (rawKeys) {
      entries = parseSessionSigningKeyEntries(rawKeys, 'SESSION_SIGNING_KEYS');
    } else if (rawSingle) {
      entries = [{ secret: normalizeSessionSigningKeySecret(rawSingle, 'SESSION_SIGNING_KEY') }];
    }
    for (const entry of entries) {
      const derived = await deriveEncryptionKeyId(entry.secret);
      const kid = entry.kid ?? derived;
      register(kid, entry.secret, 'SESSION_SIGNING_KEYS');
      // 显式 kid 之外登记派生 kid，兼容先使用单密钥自动 kid、后显式写成 kid:key 的同一把密钥。
      if (derived !== kid) register(derived, entry.secret, 'SESSION_SIGNING_KEYS');
    }
    const first = entries[0];
    const activeKid = first ? (first.kid ?? await deriveEncryptionKeyId(first.secret)) : legacyKid;
    const activeSecret = first ? first.secret : legacySecret;
    return { activeKid, activeSecret, keys, legacySecret };
  });
}

/** 当前用于签发新令牌的签名密钥与 kid（HKDF 按 info 做用途隔离：会话与 step-up 不共用原始密钥）。 */
export async function activeSessionSigningKey(
  input: SessionSigningKeyEnv, info: string,
): Promise<{ kid: string; key: CryptoKey }> {
  const ring = await resolveSessionSigningKeys(input);
  return { kid: ring.activeKid, key: await deriveSigningKey(ring.activeSecret, info) };
}

/**
 * 按 JWT header 的 kid 选择验签密钥：
 *  - 有 kid：只在当前配置（含派生 kid 兼容条目）中查找，未知 kid 返回 null（不回落旧密钥）；
 *  - 无 kid：回退到旧行为，用 ENCRYPTION_KEY 派生密钥验签，兼容升级过渡期的旧会话/step-up 令牌。
 */
export async function resolveSessionSigningKey(
  input: SessionSigningKeyEnv, info: string, kid: string | undefined,
): Promise<CryptoKey | null> {
  const ring = await resolveSessionSigningKeys(input);
  if (kid === undefined) return deriveSigningKey(ring.legacySecret, info);
  if (!kid) return null;
  const secret = ring.keys.get(kid);
  return secret === undefined ? null : deriveSigningKey(secret, info);
}

export type CiphertextHeader = { version: 'v1' } | { version: 'v2'; kid: string };

/**
 * 账户级加密元数据索引（S-1）在 AAD 中使用的固定记录标识：
 * v2 AAD = `edgessh:v2:<kid>:<accountId>:metadata-index:v1`，绑定账户（防跨账户重放）、
 * 固定用途（防与主机 UUID / `keychain:<id>` / `snippet:<id>` 等密文互换）与内容格式版本。
 * 行级 version 不进入 AAD（由 SQL `WHERE version = ?` 乐观并发保证），rekey 脚本按此统一规则重加密。
 */
export const METADATA_INDEX_AAD_ID = 'metadata-index:v1';

/** 只解析密文头用于分诊/跳过判断，不校验密文或密钥；格式不合法时返回 null。 */
export function ciphertextHeader(value: string): CiphertextHeader | null {
  const parts = value.split('.');
  if (parts[0] === 'v1' && parts.length === 3 && parts[1] && parts[2]) return { version: 'v1' };
  if (parts[0] === 'v2' && parts.length === 4 && parts[1] && parts[2] && parts[3]) {
    return { version: 'v2', kid: parts[1] };
  }
  return null;
}

function aad(version: 'v1' | 'v2', accountId: string, hostId: string, kid?: string): Uint8Array<ArrayBuffer> {
  // AAD 绑定版本、key id（v2）、账户与记录，防止数据库中的密文被挪到另一个账户或记录。
  return encoder.encode(kid === undefined
    ? `edgessh:${version}:${accountId}:${hostId}`
    : `edgessh:${version}:${kid}:${accountId}:${hostId}`);
}

/**
 * 使用当前活跃（写）密钥加密为 `v2.<kid>.<iv>.<ciphertext>`；
 * AAD = `edgessh:v2:<kid>:<accountId>:<hostId>`。
 */
export async function encryptHost(
  value: unknown, keys: EncryptionKeyInput, accountId: string, hostId: string,
): Promise<string> {
  const ring = await resolveEncryptionKeys(keys);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv, additionalData: aad('v2', accountId, hostId, ring.activeKid),
  }, await encryptionKey(ring.activeSecret), encoder.encode(JSON.stringify(value)));
  return `v2.${ring.activeKid}.${base64(iv)}.${base64(new Uint8Array(ciphertext))}`;
}

/**
 * 按密文版本与 kid 选择密钥解密：
 *  - `v2.<kid>.<iv>.<ciphertext>`：按 kid 精确匹配配置中的密钥（未知 kid 直接报错）；
 *  - `v1.<iv>.<ciphertext>`：沿用 AAD `edgessh:v1:<accountId>:<hostId>`，依次尝试旧密钥候选。
 */
export async function decryptHost<T>(
  value: string, keys: EncryptionKeyInput, accountId: string, hostId: string,
): Promise<T> {
  return JSON.parse(new TextDecoder().decode(await decryptBytes(value, keys, accountId, hostId))) as T;
}

/**
 * 通用二进制加密（N-4 录制分片复用现有 AES-256-GCM 密钥体系）：
 * 输出仍为 `v2.<kid>.<iv>.<ciphertext>`，AAD 绑定 accountId 与用途上下文，防止跨账户/跨分片重放。
 */
export async function encryptBytes(
  data: Uint8Array, keys: EncryptionKeyInput, accountId: string, context: string,
): Promise<string> {
  const ring = await resolveEncryptionKeys(keys);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv, additionalData: aad('v2', accountId, context, ring.activeKid),
  }, await encryptionKey(ring.activeSecret), data as Uint8Array<ArrayBuffer>);
  return `v2.${ring.activeKid}.${base64(iv)}.${base64(new Uint8Array(ciphertext))}`;
}

export async function decryptBytes(
  value: string, keys: EncryptionKeyInput, accountId: string, context: string,
): Promise<Uint8Array> {
  const parts = value.split('.');
  const version = parts[0];
  if (version !== 'v1' && version !== 'v2') throw new Error('Unsupported ciphertext version');
  if (version === 'v1' && (parts.length !== 3 || !parts[1] || !parts[2])) {
    throw new Error('Malformed v1 ciphertext');
  }
  if (version === 'v2' && (parts.length !== 4 || !parts[1] || !parts[2] || !parts[3])) {
    throw new Error('Malformed v2 ciphertext');
  }
  const ring = await resolveEncryptionKeys(keys);

  if (version === 'v1') {
    const iv = unbase64(parts[1]);
    const ciphertext = unbase64(parts[2]);
    const additionalData = aad('v1', accountId, context);
    let plaintext: ArrayBuffer | undefined;
    let lastError: unknown;
    for (const secret of ring.legacySecrets) {
      try {
        plaintext = await crypto.subtle.decrypt({
          name: 'AES-GCM', iv, additionalData,
        }, await encryptionKey(secret), ciphertext);
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (plaintext === undefined) {
      throw lastError instanceof Error ? lastError : new Error('Failed to decrypt v1 ciphertext');
    }
    return new Uint8Array(plaintext);
  }

  const kid = parts[1];
  const secret = ring.keys.get(kid);
  if (secret === undefined) throw new Error(`Unknown encryption key id: ${kid}`);
  const plaintext = await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: unbase64(parts[2]), additionalData: aad('v2', accountId, context, kid),
  }, await encryptionKey(secret), unbase64(parts[3]));
  return new Uint8Array(plaintext);
}
