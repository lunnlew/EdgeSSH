import type { Env } from '../types.ts';
import { logObservabilityEvent } from '../observability/log.ts';
import { validatePushEndpointValue } from './push-endpoint.ts';

/**
 * Web Push 告警通道（Q6）：VAPID JWT（RFC 8292，ES256）+ RFC 8291 aes128gcm 载荷加密。
 * - `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` 走部署 Secret；未配置（或格式无效）时整体静默关闭，
 *   不访问 D1、不发起任何外部请求；
 * - 载荷仅包含告警标题/计数/主机哈希与时间，与 Webhook 保持同一隐私口径；
 * - 订阅端点返回 404/410 视为失效：每次通知最多清理 `WEBPUSH_MAX_CLEANUP_PER_SEND` 条，
 *   避免异常端点造成 D1 删除放大；
 * - 单次通知最多处理 `WEBPUSH_MAX_SUBSCRIPTIONS_PER_RUN` 条订阅（Free 套餐子请求预算内）。
 */

export const WEBPUSH_MAX_SUBSCRIPTIONS_PER_ACCOUNT = 5;
export const WEBPUSH_MAX_SUBSCRIPTIONS_PER_RUN = 20;
export const WEBPUSH_MAX_CLEANUP_PER_SEND = 5;
export const WEBPUSH_MAX_PAYLOAD_BYTES = 3000;
export const WEBPUSH_RECORD_SIZE = 4096;
export const WEBPUSH_TTL_SECONDS = 86_400;
export const WEBPUSH_VAPID_TOKEN_SECONDS = 12 * 3600;
export const WEBPUSH_DEFAULT_SUBJECT = 'mailto:admin@edgessh.invalid';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface WebPushVapidConfig {
  /** base64url 无填充的未压缩 P-256 公钥（65 字节，0x04 开头）。 */
  publicKey: string;
  /** base64url 无填充的 P-256 私钥标量（32 字节）。 */
  privateKey: string;
  subject: string;
  publicKeyBytes: Uint8Array;
  privateKeyBytes: Uint8Array;
}

export interface WebPushSubscriptionRow {
  id: string;
  account_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface WebPushSendOptions {
  fetchImpl?: typeof fetch;
  now?: number;
  ttlSeconds?: number;
  urgency?: 'very-low' | 'low' | 'normal' | 'high';
}

export interface WebPushSendResult {
  sent: boolean;
  status?: number;
  gone: boolean;
  skipped?: string;
}

export interface WebPushNotifyOptions extends WebPushSendOptions {
  /** 仅推送给指定账号（定时任务通知按账号隔离）；缺省向全部订阅广播。 */
  accountId?: string;
  maxCleanup?: number;
}

export interface WebPushNotifyResult {
  enabled: boolean;
  attempted: number;
  sent: number;
  failed: number;
  removed: number;
  gone: number;
  skipped?: string;
}

export interface WebPushEncryptionInput {
  plaintext: Uint8Array;
  /** 浏览器订阅公钥 p256dh（65 字节未压缩点）。 */
  uaPublicKey: Uint8Array;
  /** 浏览器订阅认证密钥 auth（16 字节）。 */
  authSecret: Uint8Array;
  /** 测试向量注入；生产为空时随机生成。 */
  salt?: Uint8Array;
  senderPrivateKeyJwk?: JsonWebKey;
  senderPublicKey?: Uint8Array;
}

export function utf8(value: string): Uint8Array {
  return encoder.encode(value);
}

export function decodeUtf8(value: Uint8Array): string {
  return decoder.decode(value);
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

export function toBytes(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array(value);
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index++) binary += String.fromCharCode(bytes[index]);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function base64UrlDecode(value: string): Uint8Array {
  const normalized = value.trim().replaceAll('-', '+').replaceAll('_', '/');
  if (!normalized || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) throw new Error('Invalid base64url value');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function cryptoBytes(bytes: Uint8Array): BufferSource {
  return bytes as unknown as BufferSource;
}

function normalizeVapidSubject(value: string | undefined): string {
  const raw = value?.trim();
  if (raw && (raw.startsWith('mailto:') || raw.startsWith('https://'))) return raw;
  return WEBPUSH_DEFAULT_SUBJECT;
}

function isValidUncompressedP256Point(bytes: Uint8Array): boolean {
  return bytes.length === 65 && bytes[0] === 0x04;
}

/** 解析 VAPID 配置；任一密钥缺失或格式无效均返回 null（功能整体关闭）。 */
export function parseVapidConfig(
  env: Pick<Env, 'VAPID_PUBLIC_KEY' | 'VAPID_PRIVATE_KEY' | 'VAPID_SUBJECT' | 'APP_ORIGIN'>,
): WebPushVapidConfig | null {
  const rawPublic = env.VAPID_PUBLIC_KEY?.trim();
  const rawPrivate = env.VAPID_PRIVATE_KEY?.trim();
  if (!rawPublic || !rawPrivate) return null;
  try {
    const publicKeyBytes = base64UrlDecode(rawPublic);
    const privateKeyBytes = base64UrlDecode(rawPrivate);
    if (!isValidUncompressedP256Point(publicKeyBytes) || privateKeyBytes.length !== 32) return null;
    const subject = normalizeVapidSubject(
      env.VAPID_SUBJECT ?? (env.APP_ORIGIN?.trim().startsWith('https://') ? env.APP_ORIGIN.trim() : undefined),
    );
    return {
      publicKey: base64UrlEncode(publicKeyBytes),
      privateKey: base64UrlEncode(privateKeyBytes),
      subject,
      publicKeyBytes,
      privateKeyBytes,
    };
  } catch {
    return null;
  }
}

export function isWebPushEnabled(env: Pick<Env, 'VAPID_PUBLIC_KEY' | 'VAPID_PRIVATE_KEY' | 'VAPID_SUBJECT' | 'APP_ORIGIN'>): boolean {
  return parseVapidConfig(env) !== null;
}

export function webPushPublicConfig(
  env: Pick<Env, 'VAPID_PUBLIC_KEY' | 'VAPID_PRIVATE_KEY' | 'VAPID_SUBJECT' | 'APP_ORIGIN'>,
): { enabled: boolean; publicKey?: string } {
  const config = parseVapidConfig(env);
  return config ? { enabled: true, publicKey: config.publicKey } : { enabled: false };
}

const signingKeyCache = new Map<string, Promise<CryptoKey>>();

function vapidSigningKey(config: WebPushVapidConfig): Promise<CryptoKey> {
  const cacheKey = `${config.publicKey}:${config.privateKey}`;
  let cached = signingKeyCache.get(cacheKey);
  if (!cached) {
    const jwk: JsonWebKey = {
      kty: 'EC', crv: 'P-256',
      x: base64UrlEncode(config.publicKeyBytes.slice(1, 33)),
      y: base64UrlEncode(config.publicKeyBytes.slice(33, 65)),
      d: config.privateKey,
      ext: true,
    };
    cached = crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    signingKeyCache.set(cacheKey, cached);
    cached.catch(() => { signingKeyCache.delete(cacheKey); });
  }
  return cached;
}

/** 生成 RFC 8292 VAPID JWT：ES256 签名，aud 为推送端点 origin，exp 不超过 24 小时。 */
export async function buildVapidJwt(
  config: WebPushVapidConfig, endpoint: string, nowMs = Date.now(),
): Promise<string> {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:') throw new Error('Push endpoint must use https');
  const issuedAt = Math.floor(nowMs / 1000);
  const header = { typ: 'JWT', alg: 'ES256' };
  const payload = { aud: url.origin, exp: issuedAt + WEBPUSH_VAPID_TOKEN_SECONDS, sub: config.subject };
  const signingInput = `${base64UrlEncode(utf8(JSON.stringify(header)))}.${base64UrlEncode(utf8(JSON.stringify(payload)))}`;
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, await vapidSigningKey(config), cryptoBytes(utf8(signingInput)),
  );
  return `${signingInput}.${base64UrlEncode(toBytes(signature))}`;
}

async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey('raw', cryptoBytes(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toBytes(await crypto.subtle.sign('HMAC', cryptoKey, cryptoBytes(data)));
}

/** HKDF-Expand 单块（本项目所有派生长度 ≤ 32 字节，只需 T1）。 */
async function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  if (length > 32) throw new Error('HKDF output too long');
  const block = await hmacSha256(prk, concatBytes(info, new Uint8Array([0x01])));
  return block.slice(0, length);
}

/**
 * RFC 8291 / RFC 8188 `aes128gcm` 单记录加密：
 * ECDH(P-256) → HKDF-SHA256（auth_secret + WebPush: info）→ AES-128-GCM。
 * 返回可直接作为 HTTP body 的 `salt || rs || idlen || as_public || ciphertext`。
 */
export async function encryptWebPushPayload(input: WebPushEncryptionInput): Promise<Uint8Array> {
  const { plaintext, uaPublicKey, authSecret } = input;
  if (!isValidUncompressedP256Point(uaPublicKey)) throw new Error('Invalid p256dh key');
  if (authSecret.length !== 16) throw new Error('Invalid auth secret');
  if (plaintext.length > WEBPUSH_RECORD_SIZE - 16 - 1) throw new Error('Payload too large');

  let senderPrivateKey: CryptoKey;
  let senderPublicKeyBytes: Uint8Array;
  if (input.senderPrivateKeyJwk && input.senderPublicKey) {
    if (!isValidUncompressedP256Point(input.senderPublicKey)) throw new Error('Invalid sender public key');
    senderPrivateKey = await crypto.subtle.importKey(
      'jwk', input.senderPrivateKeyJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'],
    );
    senderPublicKeyBytes = input.senderPublicKey;
  } else {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'],
    ) as CryptoKeyPair;
    senderPrivateKey = pair.privateKey;
    senderPublicKeyBytes = toBytes(await crypto.subtle.exportKey('raw', pair.publicKey));
    if (!isValidUncompressedP256Point(senderPublicKeyBytes)) throw new Error('Invalid generated sender key');
  }
  const salt = input.salt ?? crypto.getRandomValues(new Uint8Array(16));
  if (salt.length !== 16) throw new Error('Invalid salt');

  const uaKey = await crypto.subtle.importKey(
    'raw', cryptoBytes(uaPublicKey), { name: 'ECDH', namedCurve: 'P-256' }, false, [],
  );
  const ecdhSecret = toBytes(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: uaKey }, senderPrivateKey, 256,
  ));

  // RFC 8291 §3.4：PRK_key = HKDF-Extract(auth_secret, ecdh_secret)；IKM = HKDF-Expand(PRK_key, key_info, 32)
  const keyInfo = concatBytes(utf8('WebPush: info\0'), uaPublicKey, senderPublicKeyBytes);
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const ikm = await hkdfExpand(prkKey, keyInfo, 32);

  // RFC 8188：PRK = HKDF-Extract(salt, IKM)；CEK/NONCE 分别从固定 info 派生
  const prk = await hmacSha256(salt, ikm);
  const cek = await hkdfExpand(prk, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdfExpand(prk, utf8('Content-Encoding: nonce\0'), 12);

  const aesKey = await crypto.subtle.importKey('raw', cryptoBytes(cek), { name: 'AES-GCM' }, false, ['encrypt']);
  const record = concatBytes(plaintext, new Uint8Array([0x02]));
  const ciphertext = toBytes(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: cryptoBytes(nonce) }, aesKey, cryptoBytes(record)));

  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, WEBPUSH_RECORD_SIZE, false);
  header[20] = 65;
  header.set(senderPublicKeyBytes, 21);
  return concatBytes(header, ciphertext);
}

/** 便捷入口：使用 base64url 编码的订阅密钥加密载荷。 */
export async function encryptWebPush(
  plaintext: Uint8Array, p256dh: string, auth: string,
  options: Pick<WebPushEncryptionInput, 'salt' | 'senderPrivateKeyJwk' | 'senderPublicKey'> = {},
): Promise<Uint8Array> {
  return encryptWebPushPayload({
    plaintext,
    uaPublicKey: base64UrlDecode(p256dh),
    authSecret: base64UrlDecode(auth),
    ...options,
  });
}

export function encodeWebPushPayload(value: unknown): { bytes: Uint8Array; tooLarge: boolean } {
  const initial = utf8(JSON.stringify(value));
  if (initial.length <= WEBPUSH_MAX_PAYLOAD_BYTES) return { bytes: initial, tooLarge: false };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.body === 'string') {
      let length = Math.floor(record.body.length * 0.8);
      for (let round = 0; round < 24 && length >= 0; round++) {
        const bytes = utf8(JSON.stringify({ ...record, body: record.body.slice(0, length) }));
        if (bytes.length <= WEBPUSH_MAX_PAYLOAD_BYTES) return { bytes, tooLarge: false };
        length = Math.floor(length * 0.8);
      }
      const minimal = utf8(JSON.stringify({ ...record, body: '' }));
      if (minimal.length <= WEBPUSH_MAX_PAYLOAD_BYTES) return { bytes: minimal, tooLarge: false };
    }
  }
  return { bytes: initial, tooLarge: true };
}

async function deliverPush(
  config: WebPushVapidConfig,
  subscription: Pick<WebPushSubscriptionRow, 'endpoint' | 'p256dh' | 'auth'>,
  plaintext: Uint8Array,
  tokenCache: Map<string, string>,
  options: WebPushSendOptions,
): Promise<WebPushSendResult> {
  // 发送前再次校验：防止历史订阅行或绕过创建接口写入的地址让 Worker 访问任意目标。
  const validated = validatePushEndpointValue(subscription.endpoint);
  if (!validated.ok) return { sent: false, gone: false, skipped: 'invalid_endpoint' };
  const url = validated.url;
  const fetchImpl = options.fetchImpl ?? fetch;
  let token = tokenCache.get(url.origin);
  if (!token) {
    token = await buildVapidJwt(config, validated.endpoint, options.now);
    tokenCache.set(url.origin, token);
  }
  let body: Uint8Array;
  try {
    body = await encryptWebPush(plaintext, subscription.p256dh, subscription.auth);
  } catch {
    return { sent: false, gone: false, skipped: 'invalid_subscription' };
  }
  try {
    const response = await fetchImpl(validated.endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `vapid t=${token}, k=${config.publicKey}`,
        'Content-Encoding': 'aes128gcm',
        TTL: String(options.ttlSeconds ?? WEBPUSH_TTL_SECONDS),
        Urgency: options.urgency ?? 'normal',
        'Content-Type': 'application/octet-stream',
        'User-Agent': 'EdgeSSH-WebPush/1.0',
      },
      body: body as unknown as BodyInit,
      signal: AbortSignal.timeout(5000),
    });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      logObservabilityEvent({
        event: 'cron.webpush_failed', level: 'warn', stage: 'cron',
        errorKind: 'webpush', errorCode: 'redirect_blocked', retryable: false, operation: 'webpush',
      });
      return { sent: false, status: response.status, gone: false, skipped: 'redirect_blocked' };
    }
    if (response.ok) return { sent: true, status: response.status, gone: false };
    const gone = response.status === 404 || response.status === 410;
    if (!gone) {
      logObservabilityEvent({
        event: 'cron.webpush_failed', level: 'warn', stage: 'cron',
        errorKind: 'webpush', errorCode: `http_${response.status}`, retryable: true, operation: 'webpush',
      });
    }
    return { sent: false, status: response.status, gone };
  } catch {
    logObservabilityEvent({
      event: 'cron.webpush_failed', level: 'warn', stage: 'cron',
      errorKind: 'webpush', errorCode: 'network', retryable: true, operation: 'webpush',
    });
    return { sent: false, gone: false };
  }
}

/** 发送单条 Web Push（未配置 VAPID 时直接跳过，不发起任何请求）。 */
export async function sendWebPush(
  env: Pick<Env, 'VAPID_PUBLIC_KEY' | 'VAPID_PRIVATE_KEY' | 'VAPID_SUBJECT' | 'APP_ORIGIN'>,
  subscription: Pick<WebPushSubscriptionRow, 'endpoint' | 'p256dh' | 'auth'>,
  payload: string | Uint8Array,
  options: WebPushSendOptions = {},
): Promise<WebPushSendResult> {
  const config = parseVapidConfig(env);
  if (!config) return { sent: false, gone: false, skipped: 'not_configured' };
  const plaintext = typeof payload === 'string' ? utf8(payload) : payload;
  if (plaintext.length > WEBPUSH_MAX_PAYLOAD_BYTES) return { sent: false, gone: false, skipped: 'payload_too_large' };
  try {
    return await deliverPush(config, subscription, plaintext, new Map(), options);
  } catch {
    return { sent: false, gone: false, skipped: 'crypto_error' };
  }
}

/**
 * 向已保存订阅投递告警：未配置 VAPID 时不查询 D1、不发请求；
 * 404/410 订阅按本次调用上限有界清理；单轮发送数受 `WEBPUSH_MAX_SUBSCRIPTIONS_PER_RUN` 约束。
 */
export async function notifyWebPush(
  env: Pick<Env, 'DB' | 'VAPID_PUBLIC_KEY' | 'VAPID_PRIVATE_KEY' | 'VAPID_SUBJECT' | 'APP_ORIGIN'>,
  payload: unknown,
  options: WebPushNotifyOptions = {},
): Promise<WebPushNotifyResult> {
  const empty = { enabled: false, attempted: 0, sent: 0, failed: 0, removed: 0, gone: 0 };
  const config = parseVapidConfig(env);
  if (!config) return { ...empty, skipped: 'not_configured' };
  const encoded = encodeWebPushPayload(payload);
  if (encoded.tooLarge) return { ...empty, enabled: true, skipped: 'payload_too_large' };

  const accountId = options.accountId?.trim();
  let rows: WebPushSubscriptionRow[];
  try {
    const statement = accountId
      ? env.DB.prepare(
        `SELECT id, account_id, endpoint, p256dh, auth FROM push_subscriptions
         WHERE account_id = ? ORDER BY created_at ASC, id ASC LIMIT ?`,
      ).bind(accountId, WEBPUSH_MAX_SUBSCRIPTIONS_PER_RUN)
      : env.DB.prepare(
        `SELECT id, account_id, endpoint, p256dh, auth FROM push_subscriptions
         ORDER BY account_id ASC, created_at ASC, id ASC LIMIT ?`,
      ).bind(WEBPUSH_MAX_SUBSCRIPTIONS_PER_RUN);
    rows = (await statement.all<WebPushSubscriptionRow>()).results ?? [];
  } catch {
    return { ...empty, enabled: true, skipped: 'storage_error' };
  }
  if (!rows.length) return { ...empty, enabled: true, skipped: 'no_subscriptions' };

  const result: WebPushNotifyResult = { ...empty, enabled: true };
  const tokenCache = new Map<string, string>();
  const maxCleanup = Math.max(0, options.maxCleanup ?? WEBPUSH_MAX_CLEANUP_PER_SEND);
  for (const row of rows) {
    result.attempted += 1;
    let delivery: WebPushSendResult;
    try {
      delivery = await deliverPush(config, row, encoded.bytes, tokenCache, options);
    } catch {
      delivery = { sent: false, gone: false, skipped: 'crypto_error' };
    }
    if (delivery.sent) {
      result.sent += 1;
      continue;
    }
    if (delivery.gone) {
      result.gone += 1;
      if (result.removed < maxCleanup) {
        try {
          const deleted = await env.DB.prepare(
            'DELETE FROM push_subscriptions WHERE id = ? AND account_id = ?',
          ).bind(row.id, row.account_id).run();
          if (Number(deleted?.meta?.changes ?? 0) > 0) result.removed += 1;
        } catch {
          // 清理失败留待下一轮；不放大删除或阻断其它订阅。
        }
      }
      continue;
    }
    if (!delivery.skipped) result.failed += 1;
  }
  return result;
}
