import type { Env } from '../types.ts';
import { decryptBytes, encryptBytes } from '../accounts/crypto.ts';
import { APIError, json, readJSON } from '../accounts/http.ts';
import { recordAudit, requestAuditSource } from '../accounts/audit.ts';
import { requireStepUp } from '../accounts/security.ts';
import { assertCliTokenAction, type CliTokenContext } from '../accounts/cli-tokens.ts';
import { isPrivateAddress } from '../backend/security.ts';
import { AUDIT_ACTIONS } from '../shared/audit-actions.ts';
import { logObservabilityEvent } from '../observability/log.ts';

/**
 * D2 事件 Webhook 订阅与出箱投递：
 * - 订阅按账户存储在 D1 `event_subscriptions`，URL / 签名密钥使用现有 v2 加密信封（带 kid，
 *   AAD 绑定 account_id 与 `event-subscription:<id>:url|secret`，与 `alert-channel:<id>:url|token` 并列）；
 *   接口只返回掩码 URL 与 hasSecret，密钥明文仅在创建与 rotate-secret 响应中返回一次；
 * - 审计写入成功后由 `src/accounts/audit.ts` 尽力写入 `event_outbox`（无启用订阅时不写），
 *   由每 5 分钟的 Cron 分支调用 `runEventOutbox()` 排空投递，不在请求路径同步发网络请求；
 * - 每条事件按订阅过滤（`'*'` 或动作名命中），`POST <url>` 携带 HMAC-SHA256 签名
 *   （`sha256=hex(HMAC(secret, "<timestamp>.<rawBody>"))`），失败按 1/5/15 分钟退避、最多 3 次后标 failed；
 * - URL 仅允许 `https://`，禁止 userinfo、localhost/.local/.internal 与私网/保留 IP 字面量（复用 isPrivateAddress，
 *   校验时不做 DNS 解析）；错误信息、日志与审计均不含完整 URL、密钥或响应体。
 */

export const MAX_EVENT_SUBSCRIPTIONS = 10;
export const EVENT_SUBSCRIPTION_NAME_MAX = 80;
export const EVENT_SUBSCRIPTION_URL_MAX = 2048;
export const EVENT_SUBSCRIPTION_EVENTS_MAX = 64;
export const EVENT_DELIVERY_TIMEOUT_MS = 5000;
export const EVENT_WEBHOOK_USER_AGENT = 'EdgeSSH-EventWebhook/1.0';
/** 每轮排空最多处理的到期出箱行数。 */
export const EVENT_OUTBOX_DRAIN_LIMIT = 20;
/** 每条出箱事件最多尝试次数（跨 Cron 轮次）。 */
export const EVENT_OUTBOX_MAX_ATTEMPTS = 3;
/** 失败后的退避间隔：第 1 次失败后 1 分钟、第 2 次失败后 5 分钟（第 3 次失败标 failed）。 */
export const EVENT_OUTBOX_RETRY_DELAYS_MS = [60_000, 300_000, 900_000] as const;
/** 已投递出箱行保留 1 天。 */
export const EVENT_OUTBOX_DELIVERED_RETENTION_MS = 24 * 60 * 60 * 1000;
/** pending 超过 7 天标 failed。 */
export const EVENT_OUTBOX_PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** 每账户 pending 出箱上限，超限丢弃最旧并记日志。 */
export const EVENT_OUTBOX_MAX_PENDING_PER_ACCOUNT = 500;
/** 测试事件的动作名（同时作为 test 响应的 type）。 */
export const EVENT_SUBSCRIPTION_TEST_ACTION = 'event_subscription.test';

export interface EventSubscriptionRecord {
  id: string;
  accountId: string;
  name: string;
  url: string;
  secret: string;
  events: string[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastDeliveryAt?: number;
  lastStatus?: string;
}

export interface EventSubscriptionView {
  id: string;
  name: string;
  maskedUrl: string;
  hasSecret: boolean;
  events: string[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastDeliveryAt: number | null;
  lastStatus: string | null;
}

export interface EventOutboxEvent {
  id: string;
  action: string;
  targetType: string;
  targetId: string | null;
  createdAt: number;
  source: string | null;
  details: string | null;
}

export interface EventWebhookDelivery {
  deliveryId: string;
  subscriptionId: string;
  event: EventOutboxEvent;
}

export interface EventWebhookSendOutcome {
  sent: boolean;
  status?: number;
  /** 受控错误码：`timeout` / `network` / `signing_failed` / `http_<status>`。 */
  errorCode?: string;
}

export interface EventOutboxRunOptions {
  now?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface EventOutboxRunResult {
  /** 本轮查询到的到期 pending 行数。 */
  due: number;
  /** 全部订阅成功（或无需投递）并标记 delivered 的行数。 */
  delivered: number;
  /** 失败但仍有重试额度、已安排下次投递的行数。 */
  retried: number;
  /** 达到尝试上限标记 failed 的行数。 */
  failed: number;
  /** 无匹配启用订阅而直接关闭的行数。 */
  skipped: number;
  /** 实际发起的订阅投递次数（同一事件多个订阅分别计数）。 */
  deliveries: number;
  /** 本轮过期标记 failed 的 pending 行数。 */
  expired: number;
  /** 本轮清理的已投递行数。 */
  purged: number;
  /** 本轮因每账户 pending 上限丢弃的行数。 */
  dropped: number;
}

interface SubscriptionRow {
  id: string;
  account_id: string;
  name: string;
  url_encrypted: string;
  secret_encrypted: string;
  events: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  last_delivery_at: number | null;
  last_status: string | null;
}

interface OutboxRow {
  id: string;
  account_id: string;
  event_id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  source: string | null;
  details: string | null;
  created_at: number;
  attempts: number;
  next_attempt_at: number;
  status: string;
}

interface OutboxDeliveryRow {
  id: string;
  event_id: string;
  action: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: number;
  delivered_at: number | null;
}

const SUBSCRIPTION_SELECT = `SELECT id, account_id, name, url_encrypted, secret_encrypted, events, enabled,
  created_at, updated_at, last_delivery_at, last_status FROM event_subscriptions`;

const OUTBOX_SELECT = `SELECT id, account_id, event_id, action, target_type, target_id, source, details,
  created_at, attempts, next_attempt_at, status FROM event_outbox`;

const OUTBOX_DELIVERY_SELECT = `SELECT id, event_id, action, status, attempts, last_error, created_at, delivered_at
  FROM event_outbox`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function encryptionKeys(env: Partial<Env>): { ENCRYPTION_KEY?: string; ENCRYPTION_KEYS?: string } {
  return { ENCRYPTION_KEY: env.ENCRYPTION_KEY, ENCRYPTION_KEYS: env.ENCRYPTION_KEYS };
}

function urlContext(id: string): string {
  return `event-subscription:${id}:url`;
}

function secretContext(id: string): string {
  return `event-subscription:${id}:secret`;
}

async function encryptSecret(value: string, env: Partial<Env>, accountId: string, context: string): Promise<string> {
  return encryptBytes(new TextEncoder().encode(value), encryptionKeys(env), accountId, context);
}

async function decryptSecret(value: string, env: Partial<Env>, accountId: string, context: string): Promise<string> {
  return new TextDecoder().decode(await decryptBytes(value, encryptionKeys(env), accountId, context));
}

/** 生成 32 字节随机签名密钥（base64url 无填充），仅在创建/rotate-secret 响应中返回一次明文。 */
export function generateEventWebhookSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function isIpLiteral(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '');
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(bare) || bare.includes(':');
}

/**
 * 校验事件订阅 Webhook 地址：仅 https://、禁止 userinfo、host 非空，拒绝 localhost / .local / .internal
 * 与私网/保留 IP 字面量（复用 isPrivateAddress）；校验时不做 DNS 解析（出站由 Cloudflare Workers 网络发起）。
 * 错误信息不回显完整 URL。
 */
export function validateEventSubscriptionUrl(value: unknown): string {
  if (typeof value !== 'string') throw new APIError('请输入 Webhook 地址。', 400);
  const raw = value.trim();
  if (!raw || raw.length > EVENT_SUBSCRIPTION_URL_MAX || /[\s\u0000-\u001f\u007f]/.test(raw)) {
    throw new APIError('Webhook 地址格式无效。', 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new APIError('Webhook 地址格式无效。', 400);
  }
  if (parsed.protocol !== 'https:') throw new APIError('Webhook 地址必须使用 https://。', 400);
  if (parsed.username || parsed.password) throw new APIError('Webhook 地址不能包含用户名或密码。', 400);
  const host = parsed.hostname.toLowerCase();
  if (!host) throw new APIError('Webhook 地址格式无效。', 400);
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new APIError('Webhook 地址不能指向本机或内网主机。', 400);
  }
  if (isIpLiteral(host) && isPrivateAddress(host)) {
    throw new APIError('Webhook 地址不能指向内网或保留地址。', 400);
  }
  return raw;
}

/** 生成安全的 URL 掩码：只保留 scheme 与 host，路径各段（含末段）全部遮蔽，丢弃查询参数与片段。 */
export function maskEventSubscriptionUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const base = `${parsed.protocol}//${parsed.host}`;
    const segments = parsed.pathname.split('/').filter((segment) => segment.length > 0);
    if (segments.length === 0) return `${base}/****`;
    return `${base}/${segments.map(() => '****').join('/')}`;
  } catch {
    return '****';
  }
}

export function parseEventSubscriptionEvents(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new APIError('订阅事件必须是事件动作数组。', 400);
  if (value.length > EVENT_SUBSCRIPTION_EVENTS_MAX) throw new APIError('订阅事件包含过多事件。', 400);
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || (item !== '*' && !(AUDIT_ACTIONS as readonly string[]).includes(item))) {
      throw new APIError('未知的订阅事件动作。', 400);
    }
    if (!result.includes(item)) result.push(item);
  }
  return result;
}

function rowEvents(row: Pick<SubscriptionRow, 'events'>): string[] {
  try {
    const parsed: unknown = JSON.parse(row.events || '[]');
    return parseEventSubscriptionEvents(parsed);
  } catch {
    return [];
  }
}

function validateSubscriptionName(value: unknown): string {
  if (typeof value !== 'string') throw new APIError('请输入订阅名称。', 400);
  const name = value.trim();
  if (!name || name.length > EVENT_SUBSCRIPTION_NAME_MAX || hasControlChars(name)) {
    throw new APIError(`订阅名称需为 1–${EVENT_SUBSCRIPTION_NAME_MAX} 个可见字符。`, 400);
  }
  return name;
}

interface SubscriptionFields {
  name: string;
  url: string;
  events: string[];
  enabled: boolean;
}

function validateSubscriptionFields(body: Record<string, unknown>, existing?: EventSubscriptionRecord): SubscriptionFields {
  const name = body.name !== undefined ? validateSubscriptionName(body.name) : existing?.name;
  if (name === undefined) throw new APIError('请输入订阅名称。', 400);

  // URL 属于敏感字段：更新时留空（或省略）表示保持原值。
  let url: string | undefined;
  if (body.url !== undefined && body.url !== null && body.url !== '') {
    url = validateEventSubscriptionUrl(body.url);
  } else if (existing?.url) {
    url = existing.url;
  }
  if (url === undefined) throw new APIError('请输入 Webhook 地址。', 400);

  const events = body.events !== undefined
    ? parseEventSubscriptionEvents(body.events)
    : (existing?.events ?? ['*']);

  let enabled = existing?.enabled ?? true;
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new APIError('启用状态必须是布尔值。', 400);
    enabled = body.enabled;
  }
  return { name, url, events, enabled };
}

async function decryptSubscription(row: SubscriptionRow, env: Partial<Env>): Promise<EventSubscriptionRecord> {
  const url = await decryptSecret(row.url_encrypted, env, row.account_id, urlContext(row.id));
  const secret = await decryptSecret(row.secret_encrypted, env, row.account_id, secretContext(row.id));
  return {
    id: row.id,
    accountId: row.account_id,
    name: row.name,
    url,
    secret,
    events: rowEvents(row),
    enabled: Number(row.enabled) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(row.last_delivery_at === null || row.last_delivery_at === undefined
      ? {} : { lastDeliveryAt: Number(row.last_delivery_at) }),
    ...(row.last_status ? { lastStatus: row.last_status } : {}),
  };
}

function subscriptionView(record: EventSubscriptionRecord): EventSubscriptionView {
  return {
    id: record.id,
    name: record.name,
    maskedUrl: maskEventSubscriptionUrl(record.url),
    hasSecret: true,
    events: record.events,
    enabled: record.enabled,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastDeliveryAt: record.lastDeliveryAt ?? null,
    lastStatus: record.lastStatus ?? null,
  };
}

function rowViewFallback(row: SubscriptionRow): EventSubscriptionView {
  return {
    id: row.id,
    name: row.name,
    maskedUrl: '****',
    hasSecret: Boolean(row.secret_encrypted),
    events: rowEvents(row),
    enabled: Number(row.enabled) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastDeliveryAt: row.last_delivery_at === null || row.last_delivery_at === undefined
      ? null : Number(row.last_delivery_at),
    lastStatus: row.last_status ?? null,
  };
}

/** 构造事件 Webhook 请求体（JSON 字符串）。 */
export function buildEventWebhookBody(delivery: EventWebhookDelivery): string {
  return JSON.stringify({
    type: 'audit.event',
    version: 1,
    deliveryId: delivery.deliveryId,
    subscriptionId: delivery.subscriptionId,
    event: {
      id: delivery.event.id,
      action: delivery.event.action,
      targetType: delivery.event.targetType,
      targetId: delivery.event.targetId,
      createdAt: delivery.event.createdAt,
      source: delivery.event.source,
      details: delivery.event.details,
    },
  });
}

/** 计算 `sha256=<hex>` 签名：HMAC-SHA256(secret, `${timestamp}.${rawBody}`)。 */
export async function signEventWebhookPayload(
  secret: string, timestampSeconds: number, rawBody: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestampSeconds}.${rawBody}`));
  let hex = '';
  for (const byte of new Uint8Array(signature)) hex += byte.toString(16).padStart(2, '0');
  return `sha256=${hex}`;
}

/** 单次事件 Webhook 投递（5 秒超时）：失败只返回受控状态码/错误码，不读取或记录响应体、URL 或密钥。 */
export async function sendEventWebhook(
  url: string,
  secret: string,
  delivery: EventWebhookDelivery,
  options: { fetchImpl?: typeof fetch; timestamp?: number } = {},
): Promise<EventWebhookSendOutcome> {
  const rawBody = buildEventWebhookBody(delivery);
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  let signature: string;
  try {
    signature = await signEventWebhookPayload(secret, timestamp, rawBody);
  } catch {
    return { sent: false, errorCode: 'signing_failed' };
  }
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': EVENT_WEBHOOK_USER_AGENT,
        'X-EdgeSSH-Event': delivery.event.action,
        'X-EdgeSSH-Delivery': delivery.deliveryId,
        'X-EdgeSSH-Timestamp': String(timestamp),
        'X-EdgeSSH-Signature': signature,
      },
      body: rawBody,
      signal: AbortSignal.timeout(EVENT_DELIVERY_TIMEOUT_MS),
    });
    if (response.ok) return { sent: true, status: response.status };
    return { sent: false, status: response.status, errorCode: `http_${response.status}` };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    return {
      sent: false,
      errorCode: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network',
    };
  }
}

/** 订阅 last_status 受控值：`ok:<status>`、`http:<status>`、`error:<code>`（不含 URL/密钥）。 */
export function eventDeliveryStatusLabel(outcome: EventWebhookSendOutcome): string {
  if (outcome.sent) return `ok:${outcome.status ?? 200}`;
  if (outcome.status !== undefined) return `http:${outcome.status}`;
  return `error:${outcome.errorCode ?? 'network'}`;
}

function eventDeliveryErrorCode(outcome: EventWebhookSendOutcome): string {
  if (outcome.status !== undefined) return `http_${outcome.status}`;
  return outcome.errorCode ?? 'network';
}

async function updateSubscriptionStatus(
  db: D1Database, accountId: string, id: string, now: number, status: string,
): Promise<void> {
  try {
    await db.prepare(
      'UPDATE event_subscriptions SET last_delivery_at = ?, last_status = ? WHERE id = ? AND account_id = ?',
    ).bind(now, status, id, accountId).run();
  } catch {
    // 状态回写失败不影响投递结果。
  }
}

async function expireStaleOutboxRows(db: D1Database, now: number): Promise<number> {
  const result = await db.prepare(
    `UPDATE event_outbox SET status = 'failed', last_error = 'expired', next_attempt_at = ?
     WHERE status = 'pending' AND created_at <= ?`,
  ).bind(now, now - EVENT_OUTBOX_PENDING_MAX_AGE_MS).run();
  return Number(result.meta.changes ?? 0);
}

async function purgeDeliveredOutboxRows(db: D1Database, now: number): Promise<number> {
  const result = await db.prepare(
    `DELETE FROM event_outbox WHERE status = 'delivered' AND COALESCE(delivered_at, created_at) <= ?`,
  ).bind(now - EVENT_OUTBOX_DELIVERED_RETENTION_MS).run();
  return Number(result.meta.changes ?? 0);
}

async function trimAccountPendingOutbox(db: D1Database): Promise<number> {
  const accounts = (await db.prepare(
    `SELECT account_id, COUNT(*) AS pending FROM event_outbox WHERE status = 'pending'
     GROUP BY account_id HAVING COUNT(*) > ?`,
  ).bind(EVENT_OUTBOX_MAX_PENDING_PER_ACCOUNT).all<{ account_id: string; pending: number }>()).results ?? [];
  let dropped = 0;
  for (const account of accounts) {
    const excess = Number(account.pending) - EVENT_OUTBOX_MAX_PENDING_PER_ACCOUNT;
    if (excess <= 0) continue;
    const result = await db.prepare(
      `DELETE FROM event_outbox WHERE id IN (
         SELECT id FROM event_outbox WHERE account_id = ? AND status = 'pending'
         ORDER BY created_at ASC, rowid ASC LIMIT ?
       )`,
    ).bind(account.account_id, excess).run();
    dropped += Number(result.meta.changes ?? 0);
    logObservabilityEvent({
      event: 'event_outbox.dropped',
      level: 'warn',
      stage: 'event_outbox',
      errorKind: 'capacity',
      errorCode: 'pending_limit',
      operation: 'trim',
      retryable: false,
    });
  }
  return dropped;
}

function matchesSubscriptionEvent(events: readonly string[], action: string): boolean {
  return events.includes('*') || events.includes(action);
}

/**
 * 排空到期的事件出箱行（由每 5 分钟的 Cron 分支调用，不依赖 CRON_ENABLED）：
 * 先按保留策略清理（pending 超 7 天标 failed、已投递保留 1 天、每账户 pending 上限 500 丢最旧），
 * 再按 `next_attempt_at <= now` 取最多 20 条，对匹配的启用订阅逐个投递；
 * 同一事件多个订阅各自投递，全部成功（或无需投递）才标 delivered，任一失败则 attempts+1 并设退避，
 * 达到 3 次标 failed。返回汇总计数（不含 URL/密钥等敏感内容）。
 */
export async function runEventOutbox(
  env: Partial<Env>, options: EventOutboxRunOptions = {},
): Promise<EventOutboxRunResult> {
  const result: EventOutboxRunResult = {
    due: 0, delivered: 0, retried: 0, failed: 0, skipped: 0, deliveries: 0,
    expired: 0, purged: 0, dropped: 0,
  };
  if (!env.DB) return result;
  const db = env.DB;
  const now = options.now ?? Date.now();

  try {
    result.expired = await expireStaleOutboxRows(db, now);
    result.purged = await purgeDeliveredOutboxRows(db, now);
    result.dropped = await trimAccountPendingOutbox(db);
  } catch (error) {
    // 旧库尚未应用迁移 0034（表不存在）时静默跳过。
    if (!(error instanceof Error && /no such table/i.test(error.message))) {
      logObservabilityEvent({
        event: 'event_outbox.cleanup_failed',
        level: 'warn',
        stage: 'event_outbox',
        errorKind: 'storage',
        errorCode: 'cleanup_failed',
        operation: 'cleanup',
        retryable: true,
      });
    }
  }

  let rows: OutboxRow[];
  try {
    rows = (await db.prepare(
      `${OUTBOX_SELECT} WHERE status = 'pending' AND next_attempt_at <= ?
       ORDER BY next_attempt_at ASC, created_at ASC, rowid ASC LIMIT ${EVENT_OUTBOX_DRAIN_LIMIT}`,
    ).bind(now).all<OutboxRow>()).results ?? [];
  } catch {
    return result;
  }
  result.due = rows.length;

  const subscriptionCache = new Map<string, SubscriptionRow[] | null>();
  const loadSubscriptions = async (accountId: string): Promise<SubscriptionRow[] | null> => {
    const cached = subscriptionCache.get(accountId);
    if (cached !== undefined) return cached;
    try {
      const loaded = (await db.prepare(
        `${SUBSCRIPTION_SELECT} WHERE account_id = ? AND enabled = 1 ORDER BY created_at ASC, id ASC`,
      ).bind(accountId).all<SubscriptionRow>()).results ?? [];
      subscriptionCache.set(accountId, loaded);
      return loaded;
    } catch {
      subscriptionCache.set(accountId, null);
      return null;
    }
  };

  for (const row of rows) {
    try {
      const subscriptions = await loadSubscriptions(row.account_id);
      const matched = (subscriptions ?? []).filter((sub) => matchesSubscriptionEvent(rowEvents(sub), row.action));
      if (matched.length === 0) {
        await db.prepare(
          `UPDATE event_outbox SET status = 'delivered', delivered_at = ?, last_error = NULL
           WHERE id = ? AND status = 'pending'`,
        ).bind(now, row.id).run();
        result.skipped += 1;
        continue;
      }

      let allOk = true;
      let lastError: string | null = null;
      let attempted = 0;
      const delivery: EventWebhookDelivery = {
        deliveryId: row.id,
        subscriptionId: '',
        event: {
          id: row.event_id,
          action: row.action,
          targetType: row.target_type,
          targetId: row.target_id,
          createdAt: Number(row.created_at),
          source: row.source,
          details: row.details,
        },
      };

      for (const sub of matched) {
        let url: string;
        let secret: string;
        try {
          url = await decryptSecret(sub.url_encrypted, env, sub.account_id, urlContext(sub.id));
          secret = await decryptSecret(sub.secret_encrypted, env, sub.account_id, secretContext(sub.id));
        } catch {
          allOk = false;
          lastError = lastError ?? 'decrypt_failed';
          await updateSubscriptionStatus(db, sub.account_id, sub.id, now, 'error:decrypt_failed');
          logObservabilityEvent({
            event: 'event_outbox.delivery_failed',
            level: 'warn',
            stage: 'event_outbox',
            errorKind: 'crypto',
            errorCode: 'decrypt_failed',
            operation: 'deliver',
            retryable: false,
          });
          continue;
        }
        attempted += 1;
        const outcome = await sendEventWebhook(url, secret, { ...delivery, subscriptionId: sub.id }, {
          fetchImpl: options.fetchImpl,
          timestamp: Math.floor(now / 1000),
        });
        result.deliveries += 1;
        await updateSubscriptionStatus(db, sub.account_id, sub.id, now, eventDeliveryStatusLabel(outcome));
        if (!outcome.sent) {
          allOk = false;
          const code = eventDeliveryErrorCode(outcome);
          lastError = lastError ?? code;
          logObservabilityEvent({
            event: 'event_outbox.delivery_failed',
            level: 'warn',
            stage: 'event_outbox',
            errorKind: 'webhook',
            errorCode: code,
            operation: 'deliver',
            mode: outcome.status === undefined ? 'network' : 'http',
            retryable: true,
          });
        }
      }

      if (allOk) {
        await db.prepare(
          `UPDATE event_outbox SET status = 'delivered', delivered_at = ?, attempts = ?, last_error = NULL
           WHERE id = ? AND status = 'pending'`,
        ).bind(now, Number(row.attempts) + (attempted > 0 ? 1 : 0), row.id).run();
        result.delivered += 1;
        continue;
      }

      const attempts = Number(row.attempts) + 1;
      if (attempts >= EVENT_OUTBOX_MAX_ATTEMPTS) {
        await db.prepare(
          `UPDATE event_outbox SET status = 'failed', attempts = ?, last_error = ?, next_attempt_at = ?
           WHERE id = ? AND status = 'pending'`,
        ).bind(attempts, lastError, now, row.id).run();
        result.failed += 1;
      } else {
        const delay = EVENT_OUTBOX_RETRY_DELAYS_MS[Math.min(attempts - 1, EVENT_OUTBOX_RETRY_DELAYS_MS.length - 1)]!;
        await db.prepare(
          `UPDATE event_outbox SET attempts = ?, last_error = ?, next_attempt_at = ?
           WHERE id = ? AND status = 'pending'`,
        ).bind(attempts, lastError, now + delay, row.id).run();
        result.retried += 1;
      }
    } catch {
      logObservabilityEvent({
        event: 'event_outbox.delivery_failed',
        level: 'error',
        stage: 'event_outbox',
        errorKind: 'internal',
        errorCode: 'delivery_error',
        operation: 'deliver',
        retryable: true,
      });
    }
  }

  if (result.deliveries > 0 || result.delivered > 0 || result.failed > 0 || result.retried > 0) {
    logObservabilityEvent({
      event: 'event_outbox.drained',
      level: 'info',
      stage: 'event_outbox',
      operation: 'drain',
      retryable: false,
    });
  }
  return result;
}

function parseDeliveriesLimit(params: URLSearchParams): number {
  const raw = params.get('limit');
  if (raw === null || raw === '') return 20;
  if (!/^\d+$/.test(raw)) throw new APIError('limit 必须为 1 到 50 的整数。', 400);
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new APIError('limit 必须为 1 到 50 的整数。', 400);
  }
  return limit;
}

/**
 * 事件订阅 REST 路由（挂载于 `/api/event-subscriptions`）：
 * - `GET /api/event-subscriptions`（`read` 令牌）：列表（掩码 URL + hasSecret + actions + limit）；
 * - `POST /api/event-subscriptions`（`manage` + step-up）：创建，201 `{ subscription, secret }`（secret 仅此一次）；
 * - `GET /api/event-subscriptions/:id`（`read`）：单条（不返回 secret）；
 * - `PUT`/`PATCH /api/event-subscriptions/:id`（`manage` + step-up）：更新 name/url/events/enabled（url 留空保持，secret 不变）；
 * - `DELETE /api/event-subscriptions/:id`（`manage` + step-up）；
 * - `POST /api/event-subscriptions/:id/rotate-secret`（`manage` + step-up）：轮换密钥并返回一次明文；
 * - `POST /api/event-subscriptions/:id/test`（`manage` + step-up）：直接发送一条签名测试事件（不走出箱，5s 超时）；
 * - `GET /api/event-subscriptions/:id/deliveries?limit=N`（`read`）：该订阅相关的最近出箱/投递状态（最多 50 条）。
 * 所有写操作写入 `event_subscription.*` 审计（只含订阅 ID 与来源，不含 URL/密钥）。
 */
export async function eventSubscriptionsRoute(
  request: Request, env: Env, accountId: string, pathname: string, cliToken?: CliTokenContext,
): Promise<Response> {
  const auditSource = requestAuditSource(env, cliToken);
  const isRead = request.method === 'GET';
  assertCliTokenAction(cliToken, isRead ? 'read' : 'manage');

  const match = /^\/api\/event-subscriptions(?:\/([a-f0-9-]{36})(?:\/(rotate-secret|test|deliveries))?)?$/.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const [, id, action] = match;

  if (!id && request.method === 'GET') {
    const rows = (await env.DB.prepare(`${SUBSCRIPTION_SELECT} WHERE account_id = ? ORDER BY created_at ASC, id ASC`)
      .bind(accountId).all<SubscriptionRow>()).results;
    const subscriptions: EventSubscriptionView[] = [];
    for (const row of rows) {
      try {
        subscriptions.push(subscriptionView(await decryptSubscription(row, env)));
      } catch {
        subscriptions.push(rowViewFallback(row));
      }
    }
    return json({
      subscriptions,
      actions: [...AUDIT_ACTIONS],
      limit: MAX_EVENT_SUBSCRIPTIONS,
    });
  }

  if (!id && request.method === 'POST') {
    await requireStepUp(request, env, accountId);
    const fields = validateSubscriptionFields(await readJSON(request, 64 * 1024));
    const subscriptionId = crypto.randomUUID();
    const now = Date.now();
    const secret = generateEventWebhookSecret();
    const urlEncrypted = await encryptSecret(fields.url, env, accountId, urlContext(subscriptionId));
    const secretEncrypted = await encryptSecret(secret, env, accountId, secretContext(subscriptionId));
    const result = await env.DB.prepare(
      `INSERT INTO event_subscriptions(id, account_id, name, url_encrypted, secret_encrypted, events, enabled, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM event_subscriptions WHERE account_id = ?) < ${MAX_EVENT_SUBSCRIPTIONS}`,
    ).bind(
      subscriptionId, accountId, fields.name, urlEncrypted, secretEncrypted,
      JSON.stringify(fields.events), fields.enabled ? 1 : 0, now, now, accountId,
    ).run();
    if (!result.meta.changes) throw new APIError(`最多保存 ${MAX_EVENT_SUBSCRIPTIONS} 个事件订阅。`, 409);
    await recordAudit(env, accountId, 'event_subscription.create', 'event_subscription', subscriptionId, auditSource);
    const record: EventSubscriptionRecord = {
      id: subscriptionId, accountId, name: fields.name, url: fields.url, secret,
      events: fields.events, enabled: fields.enabled, createdAt: now, updatedAt: now,
    };
    return json({ subscription: subscriptionView(record), secret }, 201);
  }

  if (id && !action && request.method === 'GET') {
    const row = await env.DB.prepare(`${SUBSCRIPTION_SELECT} WHERE id = ? AND account_id = ?`)
      .bind(id, accountId).first<SubscriptionRow>();
    if (!row) throw new APIError('事件订阅不存在。', 404);
    try {
      return json({ subscription: subscriptionView(await decryptSubscription(row, env)) });
    } catch {
      return json({ subscription: rowViewFallback(row) });
    }
  }

  if (id && !action && (request.method === 'PUT' || request.method === 'PATCH')) {
    await requireStepUp(request, env, accountId);
    const row = await env.DB.prepare(`${SUBSCRIPTION_SELECT} WHERE id = ? AND account_id = ?`)
      .bind(id, accountId).first<SubscriptionRow>();
    if (!row) throw new APIError('事件订阅不存在。', 404);
    let existing: EventSubscriptionRecord;
    try {
      existing = await decryptSubscription(row, env);
    } catch {
      throw new APIError('事件订阅凭据无法解密，请重新创建。', 500);
    }
    const fields = validateSubscriptionFields(await readJSON(request, 64 * 1024), existing);
    const urlEncrypted = fields.url === existing.url
      ? row.url_encrypted
      : await encryptSecret(fields.url, env, accountId, urlContext(id));
    const now = Date.now();
    const result = await env.DB.prepare(
      `UPDATE event_subscriptions SET name = ?, url_encrypted = ?, events = ?, enabled = ?, updated_at = ?
       WHERE id = ? AND account_id = ?`,
    ).bind(fields.name, urlEncrypted, JSON.stringify(fields.events), fields.enabled ? 1 : 0, now, id, accountId).run();
    if (!result.meta.changes) throw new APIError('事件订阅不存在。', 404);
    await recordAudit(env, accountId, 'event_subscription.update', 'event_subscription', id, auditSource);
    const record: EventSubscriptionRecord = {
      ...existing,
      name: fields.name, url: fields.url, events: fields.events, enabled: fields.enabled, updatedAt: now,
    };
    return json({ subscription: subscriptionView(record) });
  }

  if (id && !action && request.method === 'DELETE') {
    await requireStepUp(request, env, accountId);
    const result = await env.DB.prepare('DELETE FROM event_subscriptions WHERE id = ? AND account_id = ?')
      .bind(id, accountId).run();
    if (!result.meta.changes) throw new APIError('事件订阅不存在。', 404);
    await recordAudit(env, accountId, 'event_subscription.delete', 'event_subscription', id, auditSource);
    return json({ ok: true });
  }

  if (id && action === 'rotate-secret' && request.method === 'POST') {
    await requireStepUp(request, env, accountId);
    const row = await env.DB.prepare(`${SUBSCRIPTION_SELECT} WHERE id = ? AND account_id = ?`)
      .bind(id, accountId).first<SubscriptionRow>();
    if (!row) throw new APIError('事件订阅不存在。', 404);
    const now = Date.now();
    const secret = generateEventWebhookSecret();
    const secretEncrypted = await encryptSecret(secret, env, accountId, secretContext(id));
    await env.DB.prepare('UPDATE event_subscriptions SET secret_encrypted = ?, updated_at = ? WHERE id = ? AND account_id = ?')
      .bind(secretEncrypted, now, id, accountId).run();
    await recordAudit(env, accountId, 'event_subscription.secret_rotate', 'event_subscription', id, auditSource);
    let view: EventSubscriptionView;
    try {
      view = subscriptionView({ ...(await decryptSubscription(row, env)), secret, updatedAt: now });
    } catch {
      view = rowViewFallback(row);
    }
    return json({ subscription: view, secret });
  }

  if (id && action === 'test' && request.method === 'POST') {
    await requireStepUp(request, env, accountId);
    const row = await env.DB.prepare(`${SUBSCRIPTION_SELECT} WHERE id = ? AND account_id = ?`)
      .bind(id, accountId).first<SubscriptionRow>();
    if (!row) throw new APIError('事件订阅不存在。', 404);
    let record: EventSubscriptionRecord;
    try {
      record = await decryptSubscription(row, env);
    } catch {
      throw new APIError('事件订阅凭据无法解密，请重新创建。', 500);
    }
    const now = Date.now();
    const outcome = await sendEventWebhook(record.url, record.secret, {
      deliveryId: crypto.randomUUID(),
      subscriptionId: id,
      event: {
        id: crypto.randomUUID(),
        action: EVENT_SUBSCRIPTION_TEST_ACTION,
        targetType: 'event_subscription',
        targetId: id,
        createdAt: now,
        source: auditSource,
        details: null,
      },
    }, { timestamp: Math.floor(now / 1000) });
    await updateSubscriptionStatus(env.DB, accountId, id, now, eventDeliveryStatusLabel(outcome));
    await recordAudit(env, accountId, 'event_subscription.test', 'event_subscription', id, auditSource);
    return json({
      sent: outcome.sent,
      ...(outcome.status === undefined ? {} : { status: outcome.status }),
      type: EVENT_SUBSCRIPTION_TEST_ACTION,
    });
  }

  if (id && action === 'deliveries' && request.method === 'GET') {
    const limit = parseDeliveriesLimit(new URL(request.url).searchParams);
    const row = await env.DB.prepare(`${SUBSCRIPTION_SELECT} WHERE id = ? AND account_id = ?`)
      .bind(id, accountId).first<SubscriptionRow>();
    if (!row) throw new APIError('事件订阅不存在。', 404);
    const events = rowEvents(row);
    let rows: OutboxDeliveryRow[];
    if (events.includes('*')) {
      rows = (await env.DB.prepare(
        `${OUTBOX_DELIVERY_SELECT} WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ).bind(accountId, limit).all<OutboxDeliveryRow>()).results;
    } else if (events.length === 0) {
      rows = [];
    } else {
      const placeholders = events.map(() => '?').join(', ');
      rows = (await env.DB.prepare(
        `${OUTBOX_DELIVERY_SELECT} WHERE account_id = ? AND action IN (${placeholders})
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ).bind(accountId, ...events, limit).all<OutboxDeliveryRow>()).results;
    }
    return json({
      deliveries: rows.map((item) => ({
        id: item.id,
        eventId: item.event_id,
        action: item.action,
        status: item.status,
        attempts: Number(item.attempts),
        lastError: item.last_error ?? null,
        createdAt: Number(item.created_at),
        deliveredAt: item.delivered_at === null || item.delivered_at === undefined ? null : Number(item.delivered_at),
      })),
      limit,
    });
  }

  if (!id) throw new APIError('不支持的请求方法。', 405);
  if (!action) throw new APIError('不支持的请求方法。', 405);
  throw new APIError('接口不存在。', 404);
}
