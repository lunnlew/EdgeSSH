import type { Env } from '../types.ts';
import { APIError, json, readJSON } from '../accounts/http.ts';
import { recordAudit } from '../accounts/audit.ts';
import {
  WEBPUSH_MAX_SUBSCRIPTIONS_PER_ACCOUNT, base64UrlDecode, base64UrlEncode, utf8, webPushPublicConfig,
} from './webpush.ts';

/**
 * Web Push 订阅存储与接口（Q6）：
 * - `GET /api/security/push`：返回 VAPID 公钥、功能开关与当前账号订阅摘要（不回传 endpoint 明文或密钥）；
 * - `POST /api/security/push/subscriptions`：登记/刷新当前浏览器订阅（每账号上限 5 条）；
 * - `DELETE /api/security/push/subscriptions/<id>`：退订并删除订阅记录。
 * 订阅变更记录审计动作 `push.subscribe` / `push.unsubscribe`，审计目标只含订阅 ID。
 */

export const PUSH_SUBSCRIPTIONS_PATH = '/api/security/push';
export const PUSH_SUBSCRIPTIONS_BASE = '/api/security/push/subscriptions';

const MAX_ENDPOINT_LENGTH = 4096;
const MAX_SUBSCRIPTION_ID_LENGTH = 64;
const SUBSCRIPTION_MESSAGE_LIMIT = 8 * 1024;

export interface PushSubscriptionSummary {
  id: string;
  /** endpoint 的 16 位 SHA-256 前缀：前端据此判断当前浏览器是否已订阅，不暴露订阅地址。 */
  endpointHash: string;
  endpointHost: string;
  createdAt: number;
  lastSeenAt: number;
}

interface PushSubscriptionRow {
  id: string;
  account_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: number;
  last_seen_at: number;
}

interface ValidatedSubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
}

function endpointHost(endpoint: string): string {
  try { return new URL(endpoint).hostname; } catch { return 'unknown'; }
}

export async function endpointHash(endpoint: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(endpoint) as unknown as BufferSource));
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return hex.slice(0, 16);
}

export function validatePushEndpoint(value: unknown): string {
  if (typeof value !== 'string') throw new APIError('推送订阅地址无效。', 400, 'invalid_push_endpoint');
  const endpoint = value.trim();
  if (!endpoint || endpoint.length > MAX_ENDPOINT_LENGTH) throw new APIError('推送订阅地址无效。', 400, 'invalid_push_endpoint');
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new APIError('推送订阅地址无效。', 400, 'invalid_push_endpoint'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
    throw new APIError('推送订阅地址必须为 HTTPS 地址。', 400, 'invalid_push_endpoint');
  }
  return endpoint;
}

export function validateSubscriptionInput(body: Record<string, unknown>): ValidatedSubscriptionInput {
  const endpoint = validatePushEndpoint(body.endpoint);
  const keys = body.keys;
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) {
    throw new APIError('缺少推送订阅密钥。', 400, 'invalid_push_keys');
  }
  const rawP256dh = (keys as Record<string, unknown>).p256dh;
  const rawAuth = (keys as Record<string, unknown>).auth;
  if (typeof rawP256dh !== 'string' || typeof rawAuth !== 'string') {
    throw new APIError('缺少推送订阅密钥。', 400, 'invalid_push_keys');
  }
  let p256dh: Uint8Array;
  let auth: Uint8Array;
  try {
    p256dh = base64UrlDecode(rawP256dh);
    auth = base64UrlDecode(rawAuth);
  } catch {
    throw new APIError('推送订阅密钥格式无效。', 400, 'invalid_push_keys');
  }
  if (p256dh.length !== 65 || p256dh[0] !== 0x04) throw new APIError('推送订阅公钥无效。', 400, 'invalid_push_keys');
  if (auth.length !== 16) throw new APIError('推送订阅认证密钥无效。', 400, 'invalid_push_keys');
  return { endpoint, p256dh: base64UrlEncode(p256dh), auth: base64UrlEncode(auth) };
}

function toSummary(row: PushSubscriptionRow, hash: string): PushSubscriptionSummary {
  return {
    id: row.id,
    endpointHash: hash,
    endpointHost: endpointHost(row.endpoint),
    createdAt: Number(row.created_at),
    lastSeenAt: Number(row.last_seen_at),
  };
}

export async function listPushSubscriptions(
  env: Pick<Env, 'DB'>, accountId: string,
): Promise<PushSubscriptionSummary[]> {
  const rows = (await env.DB.prepare(
    `SELECT id, account_id, endpoint, p256dh, auth, created_at, last_seen_at
     FROM push_subscriptions WHERE account_id = ? ORDER BY created_at DESC, id ASC LIMIT ?`,
  ).bind(accountId, WEBPUSH_MAX_SUBSCRIPTIONS_PER_ACCOUNT).all<PushSubscriptionRow>()).results ?? [];
  return await Promise.all(rows.map(async (row) => toSummary(row, await endpointHash(row.endpoint))));
}

export async function savePushSubscription(
  env: Pick<Env, 'DB'>, accountId: string, body: Record<string, unknown>, now = Date.now(),
): Promise<{ subscription: PushSubscriptionSummary; created: boolean }> {
  const input = validateSubscriptionInput(body);
  const existing = await env.DB.prepare(
    'SELECT id, account_id, endpoint, p256dh, auth, created_at, last_seen_at FROM push_subscriptions WHERE endpoint = ?',
  ).bind(input.endpoint).first<PushSubscriptionRow>();
  if (existing) {
    if (existing.account_id !== accountId) {
      throw new APIError('该推送订阅已绑定到其他账号。', 409, 'push_endpoint_conflict');
    }
    await env.DB.prepare(
      'UPDATE push_subscriptions SET p256dh = ?, auth = ?, last_seen_at = ? WHERE id = ? AND account_id = ?',
    ).bind(input.p256dh, input.auth, now, existing.id, accountId).run();
    const updated: PushSubscriptionRow = {
      ...existing, p256dh: input.p256dh, auth: input.auth, last_seen_at: now,
    };
    return { subscription: toSummary(updated, await endpointHash(updated.endpoint)), created: false };
  }
  const count = await env.DB.prepare(
    'SELECT COUNT(*) AS total FROM push_subscriptions WHERE account_id = ?',
  ).bind(accountId).first<{ total: number }>();
  if (Number(count?.total ?? 0) >= WEBPUSH_MAX_SUBSCRIPTIONS_PER_ACCOUNT) {
    throw new APIError(
      `每个账号最多保留 ${WEBPUSH_MAX_SUBSCRIPTIONS_PER_ACCOUNT} 个推送订阅，请先退订不再使用的设备。`,
      409, 'push_subscription_limit',
    );
  }
  const row: PushSubscriptionRow = {
    id: crypto.randomUUID(),
    account_id: accountId,
    endpoint: input.endpoint,
    p256dh: input.p256dh,
    auth: input.auth,
    created_at: now,
    last_seen_at: now,
  };
  await env.DB.prepare(
    `INSERT INTO push_subscriptions (id, account_id, endpoint, p256dh, auth, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(row.id, row.account_id, row.endpoint, row.p256dh, row.auth, row.created_at, row.last_seen_at).run();
  return { subscription: toSummary(row, await endpointHash(row.endpoint)), created: true };
}

export async function deletePushSubscription(
  env: Pick<Env, 'DB'>, accountId: string, id: string,
): Promise<boolean> {
  if (!id || id.length > MAX_SUBSCRIPTION_ID_LENGTH) return false;
  const result = await env.DB.prepare(
    'DELETE FROM push_subscriptions WHERE id = ? AND account_id = ?',
  ).bind(id, accountId).run();
  return Number(result?.meta?.changes ?? 0) > 0;
}

export async function pushSecurityRoute(
  request: Request, env: Env, accountId: string, pathname: string, source?: string | null, now = Date.now(),
): Promise<Response> {
  if (pathname === PUSH_SUBSCRIPTIONS_PATH) {
    if (request.method !== 'GET') throw new APIError('不支持的请求方法。', 405);
    const config = webPushPublicConfig(env);
    return json({
      ...config,
      maxSubscriptions: WEBPUSH_MAX_SUBSCRIPTIONS_PER_ACCOUNT,
      subscriptions: config.enabled ? await listPushSubscriptions(env, accountId) : [],
    });
  }
  if (pathname === PUSH_SUBSCRIPTIONS_BASE) {
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    if (!webPushPublicConfig(env).enabled) throw new APIError('Web Push 未启用，请先配置 VAPID 密钥。', 409, 'webpush_disabled');
    const body = await readJSON(request, SUBSCRIPTION_MESSAGE_LIMIT);
    const result = await savePushSubscription(env, accountId, body, now);
    await recordAudit(env, accountId, 'push.subscribe', 'push', result.subscription.id, source);
    return json(result);
  }
  if (pathname.startsWith(`${PUSH_SUBSCRIPTIONS_BASE}/`)) {
    if (request.method !== 'DELETE') throw new APIError('不支持的请求方法。', 405);
    let id: string;
    try { id = decodeURIComponent(pathname.slice(PUSH_SUBSCRIPTIONS_BASE.length + 1)); }
    catch { throw new APIError('推送订阅标识无效。', 400, 'invalid_push_subscription'); }
    if (!id || id.length > MAX_SUBSCRIPTION_ID_LENGTH) {
      throw new APIError('推送订阅标识无效。', 400, 'invalid_push_subscription');
    }
    const deleted = await deletePushSubscription(env, accountId, id);
    if (!deleted) throw new APIError('未找到该推送订阅。', 404, 'push_subscription_not_found');
    await recordAudit(env, accountId, 'push.unsubscribe', 'push', id, source);
    return json({ ok: true });
  }
  throw new APIError('接口不存在。', 404);
}
