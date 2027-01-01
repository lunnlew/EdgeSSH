import type { Env } from '../types.ts';
import { decryptBytes, encryptBytes } from '../accounts/crypto.ts';
import { APIError, json, readJSON } from '../accounts/http.ts';
import { recordAudit, requestAuditSource } from '../accounts/audit.ts';
import { requireStepUp } from '../accounts/security.ts';
import { assertCliTokenAction, type CliTokenContext } from '../accounts/cli-tokens.ts';
import { intEnv } from '../health/host-health-config.ts';
import { logObservabilityEvent } from '../observability/log.ts';

/**
 * C7 告警渠道与事件路由：
 * - 渠道配置按账户存储在 D1 `alert_channels`，URL / 令牌使用现有 v2 加密信封（带 kid，
 *   AAD 绑定 account_id 与 `alert-channel:<id>:url|token`），接口只返回掩码 URL 与 hasToken；
 * - 仅允许 `https://` 与 generic/feishu/slack/discord/telegram 白名单类型，Telegram 必须带 chat_id；
 * - 发送复用现有 Webhook 载荷格式、5 秒超时与有限重试，失败日志只记录受控错误码，不含 URL/令牌/响应体；
 * - 事件路由按渠道的 `events` 字段匹配；未匹配任何启用 UI 渠道时调用方回退现有环境变量配置。
 */

export const ALERT_CHANNEL_TYPES = ['generic', 'feishu', 'slack', 'discord', 'telegram'] as const;
export type AlertChannelType = typeof ALERT_CHANNEL_TYPES[number];

export const ALERT_EVENT_TYPES = [
  'host_offline',
  'host_recovered',
  'host_health_degraded',
  'cert_expiring',
  'cert_expired',
  'cron_alert',
  'scheduled_batch_failed',
  'scheduled_batch_success',
] as const;
export type AlertEventType = typeof ALERT_EVENT_TYPES[number];

export const MAX_ALERT_CHANNELS = 10;
export const ALERT_CHANNEL_NAME_MAX = 80;
export const ALERT_CHANNEL_URL_MAX = 2048;
export const ALERT_CHANNEL_TOKEN_MAX = 512;
export const ALERT_CHANNEL_CHAT_ID_MAX = 128;
export const ALERT_CHANNEL_TEMPLATE_MAX = 2000;
export const ALERT_CHANNEL_EXTRA_MAX = 2000;

export interface AlertNotification {
  title: string;
  text: string;
  timestamp: number;
  counts: Record<string, number>;
  event?: AlertEventType;
}

export interface AlertChannelRecord {
  id: string;
  accountId: string;
  name: string;
  type: AlertChannelType;
  url: string;
  token?: string;
  chatId?: string;
  template?: string;
  extra?: Record<string, unknown>;
  events: AlertEventType[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastTestAt?: number;
  lastResult?: string;
}

export interface AlertChannelView {
  id: string;
  name: string;
  type: AlertChannelType;
  enabled: boolean;
  events: AlertEventType[];
  maskedUrl: string;
  urlHost: string;
  hasToken: boolean;
  chatId?: string;
  template?: string;
  extra?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  lastTestAt?: number;
  lastResult?: string;
}

export interface AlertChannelSendResult {
  sent: boolean;
  attempts: number;
  type?: AlertChannelType;
  status?: number;
  skipped?: string;
}

export interface AlertChannelSendOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface AlertDispatchResult {
  /** 账户/全局是否存在启用中的 UI 渠道。 */
  configured: boolean;
  /** 命中的「渠道 × 事件」发送次数。 */
  matched: number;
  sent: number;
  failed: number;
  attempts: number;
}

interface ChannelRow {
  id: string;
  account_id: string;
  name: string;
  type: string;
  url_encrypted: string;
  token_encrypted: string | null;
  chat_id: string | null;
  template: string | null;
  extra: string | null;
  events: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  last_test_at: number | null;
  last_result: string | null;
}

const CHANNEL_SELECT = `SELECT id, account_id, name, type, url_encrypted, token_encrypted, chat_id,
  template, extra, events, enabled, created_at, updated_at, last_test_at, last_result
  FROM alert_channels`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasControlChars(value: string): boolean {
  // 允许制表/换行/回车的场景由调用方单独处理；默认拒绝所有控制字符。
  return /[\u0000-\u001f\u007f]/.test(value);
}

export function parseAlertEvents(value: unknown): AlertEventType[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new APIError('告警事件路由必须是事件类型数组。', 400);
  if (value.length > ALERT_EVENT_TYPES.length) throw new APIError('告警事件路由包含过多事件。', 400);
  const result: AlertEventType[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !(ALERT_EVENT_TYPES as readonly string[]).includes(item)) {
      throw new APIError('未知的告警事件类型。', 400);
    }
    const event = item as AlertEventType;
    if (!result.includes(event)) result.push(event);
  }
  return result;
}

export function validateChannelName(value: unknown): string {
  if (typeof value !== 'string') throw new APIError('请输入渠道名称。', 400);
  const name = value.trim();
  if (!name || name.length > ALERT_CHANNEL_NAME_MAX || hasControlChars(name)) {
    throw new APIError(`渠道名称需为 1–${ALERT_CHANNEL_NAME_MAX} 个可见字符。`, 400);
  }
  return name;
}

function validateChannelType(value: unknown): AlertChannelType {
  if (typeof value !== 'string' || !(ALERT_CHANNEL_TYPES as readonly string[]).includes(value)) {
    throw new APIError('不支持的告警渠道类型。', 400);
  }
  return value as AlertChannelType;
}

export function validateChannelUrl(value: unknown): string {
  if (typeof value !== 'string') throw new APIError('请输入 Webhook 地址。', 400);
  const raw = value.trim();
  if (!raw || raw.length > ALERT_CHANNEL_URL_MAX || /[\s\u0000-\u001f\u007f]/.test(raw)) {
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
  if (!parsed.hostname) throw new APIError('Webhook 地址格式无效。', 400);
  return raw;
}

export function validateChannelToken(value: unknown): string {
  if (typeof value !== 'string') throw new APIError('令牌格式无效。', 400);
  const token = value.trim();
  if (!token || token.length > ALERT_CHANNEL_TOKEN_MAX || hasControlChars(token)) {
    throw new APIError('令牌格式无效。', 400);
  }
  return token;
}

export function validateChatId(value: unknown): string {
  if (typeof value !== 'string') throw new APIError('Telegram chat_id 格式无效。', 400);
  const chatId = value.trim();
  if (!chatId || chatId.length > ALERT_CHANNEL_CHAT_ID_MAX || !/^(@[A-Za-z0-9_]{5,64}|-?\d{1,20})$/.test(chatId)) {
    throw new APIError('Telegram chat_id 格式无效。', 400);
  }
  return chatId;
}

export function validateTemplate(value: unknown): string {
  if (typeof value !== 'string') throw new APIError('消息模板格式无效。', 400);
  const template = value.trim();
  if (template.length > ALERT_CHANNEL_TEMPLATE_MAX || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(template)) {
    throw new APIError('消息模板格式无效。', 400);
  }
  return template;
}

export function validateExtra(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new APIError('扩展字段必须是 JSON 对象。', 400);
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new APIError('扩展字段无法序列化。', 400);
  }
  if (serialized.length > ALERT_CHANNEL_EXTRA_MAX) throw new APIError('扩展字段内容过大。', 400);
  return JSON.parse(serialized) as Record<string, unknown>;
}

interface ChannelFields {
  name: string;
  type: AlertChannelType;
  url: string;
  token: string | null;
  chatId: string | null;
  template: string | null;
  extra: Record<string, unknown> | null;
  events: AlertEventType[];
  enabled: boolean;
}

function validateChannelFields(body: Record<string, unknown>, existing?: AlertChannelRecord): ChannelFields {
  const name = body.name !== undefined ? validateChannelName(body.name) : existing?.name;
  if (name === undefined) throw new APIError('请输入渠道名称。', 400);
  const type = body.type !== undefined ? validateChannelType(body.type) : existing?.type;
  if (type === undefined) throw new APIError('请选择告警渠道类型。', 400);

  // URL 属于敏感字段：更新时留空（或省略）表示保持原值。
  let url: string | undefined;
  if (body.url !== undefined && body.url !== null && body.url !== '') {
    url = validateChannelUrl(body.url);
  } else if (existing?.url) {
    url = existing.url;
  }
  if (url === undefined) throw new APIError('请输入 Webhook 地址。', 400);

  let token: string | null = existing?.token ?? null;
  if (body.clearToken === true) {
    token = null;
  } else if (body.token !== undefined && body.token !== null && body.token !== '') {
    token = validateChannelToken(body.token);
  } else if (body.token !== undefined && body.token !== null && typeof body.token !== 'string') {
    throw new APIError('令牌格式无效。', 400);
  }

  let chatId: string | null = existing?.chatId ?? null;
  if (body.chatId !== undefined) {
    chatId = body.chatId === null || body.chatId === '' ? null : validateChatId(body.chatId);
  }
  if (type === 'telegram' && !chatId) throw new APIError('Telegram 渠道需要填写 chat_id。', 400);

  let template: string | null = existing?.template ?? null;
  if (body.template !== undefined) {
    template = body.template === null || body.template === '' ? null : validateTemplate(body.template);
  }

  let extra: Record<string, unknown> | null = existing?.extra ?? null;
  if (body.extra !== undefined) {
    extra = body.extra === null ? null : validateExtra(body.extra);
  }

  const events = body.events !== undefined ? parseAlertEvents(body.events) : (existing?.events ?? []);
  let enabled = existing?.enabled ?? true;
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new APIError('启用状态必须是布尔值。', 400);
    enabled = body.enabled;
  }

  return { name, type, url, token, chatId, template, extra, events, enabled };
}

/**
 * 生成安全的 URL 掩码：只保留协议、主机与已知平台的固定路径前缀，
 * 不回传可能包含令牌的路径片段或查询参数（例如 Telegram URL 路径中的 bot token）。
 */
export function maskAlertUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const base = `${parsed.protocol}//${parsed.host}`;
    const host = parsed.hostname.toLowerCase();
    if (host === 'api.telegram.org') return `${base}/****`;
    if (host === 'slack.com' || host.endsWith('.slack.com')) return `${base}/services/****`;
    if (host === 'discord.com' || host.endsWith('.discord.com')
      || host === 'discordapp.com' || host.endsWith('.discordapp.com')) return `${base}/api/webhooks/****`;
    if (host === 'feishu.cn' || host.endsWith('.feishu.cn')
      || host === 'larksuite.com' || host.endsWith('.larksuite.com')) return `${base}/open-apis/bot/****`;
    return `${base}/****`;
  } catch {
    return '****';
  }
}

function rowEvents(row: Pick<ChannelRow, 'events'>): AlertEventType[] {
  try {
    return parseAlertEvents(JSON.parse(row.events || '[]'));
  } catch {
    return [];
  }
}

function encryptionKeys(env: Partial<Env>): { ENCRYPTION_KEY?: string; ENCRYPTION_KEYS?: string } {
  return { ENCRYPTION_KEY: env.ENCRYPTION_KEY, ENCRYPTION_KEYS: env.ENCRYPTION_KEYS };
}

/** 告警渠道 URL / 令牌密文的 AAD 上下文（快照收集/恢复复用同一标识，避免两处漂移）。 */
export function alertChannelUrlContext(id: string): string {
  return `alert-channel:${id}:url`;
}

export function alertChannelTokenContext(id: string): string {
  return `alert-channel:${id}:token`;
}

async function encryptSecret(value: string, env: Partial<Env>, accountId: string, context: string): Promise<string> {
  return encryptBytes(new TextEncoder().encode(value), encryptionKeys(env), accountId, context);
}

async function decryptSecret(value: string, env: Partial<Env>, accountId: string, context: string): Promise<string> {
  return new TextDecoder().decode(await decryptBytes(value, encryptionKeys(env), accountId, context));
}

async function decryptChannel(row: ChannelRow, env: Partial<Env>): Promise<AlertChannelRecord> {
  const url = await decryptSecret(row.url_encrypted, env, row.account_id, alertChannelUrlContext(row.id));
  const token = row.token_encrypted
    ? await decryptSecret(row.token_encrypted, env, row.account_id, alertChannelTokenContext(row.id))
    : undefined;
  let extra: Record<string, unknown> | undefined;
  if (row.extra) {
    try {
      const parsed = JSON.parse(row.extra);
      if (isRecord(parsed)) extra = parsed;
    } catch {
      extra = undefined;
    }
  }
  return {
    id: row.id,
    accountId: row.account_id,
    name: row.name,
    type: row.type as AlertChannelType,
    url,
    ...(token === undefined ? {} : { token }),
    ...(row.chat_id ? { chatId: row.chat_id } : {}),
    ...(row.template ? { template: row.template } : {}),
    ...(extra === undefined ? {} : { extra }),
    events: rowEvents(row),
    enabled: Number(row.enabled) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(row.last_test_at === null || row.last_test_at === undefined ? {} : { lastTestAt: Number(row.last_test_at) }),
    ...(row.last_result ? { lastResult: row.last_result } : {}),
  };
}

function channelView(record: AlertChannelRecord): AlertChannelView {
  let urlHost = '';
  try {
    urlHost = new URL(record.url).host;
  } catch {
    urlHost = '';
  }
  return {
    id: record.id,
    name: record.name,
    type: record.type,
    enabled: record.enabled,
    events: record.events,
    maskedUrl: maskAlertUrl(record.url),
    urlHost,
    hasToken: Boolean(record.token),
    ...(record.chatId ? { chatId: record.chatId } : {}),
    ...(record.template ? { template: record.template } : {}),
    ...(record.extra ? { extra: record.extra } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.lastTestAt === undefined ? {} : { lastTestAt: record.lastTestAt }),
    ...(record.lastResult ? { lastResult: record.lastResult } : {}),
  };
}

function rowViewFallback(row: ChannelRow): AlertChannelView {
  return {
    id: row.id,
    name: row.name,
    type: row.type as AlertChannelType,
    enabled: Number(row.enabled) === 1,
    events: rowEvents(row),
    maskedUrl: '****',
    urlHost: '',
    hasToken: Boolean(row.token_encrypted),
    ...(row.chat_id ? { chatId: row.chat_id } : {}),
    ...(row.template ? { template: row.template } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(row.last_test_at === null || row.last_test_at === undefined ? {} : { lastTestAt: Number(row.last_test_at) }),
    ...(row.last_result ? { lastResult: row.last_result } : {}),
  };
}

export function renderAlertTemplate(template: string | undefined, notification: AlertNotification): string {
  if (!template) return notification.text;
  const time = new Date(notification.timestamp).toISOString();
  return template
    .replaceAll('{{title}}', () => notification.title)
    .replaceAll('{{body}}', () => notification.text)
    .replaceAll('{{time}}', () => time)
    .replaceAll('{{counts}}', () => JSON.stringify(notification.counts))
    .slice(0, 4000);
}

export function buildAlertChannelPayload(
  type: AlertChannelType, notification: AlertNotification, chatId?: string,
): Record<string, unknown> {
  const text = notification.text;
  switch (type) {
    case 'feishu':
      return { msg_type: 'text', content: { text } };
    case 'slack':
      return { text };
    case 'discord':
      return { content: text.slice(0, 2000) };
    case 'telegram':
      return { chat_id: chatId ?? '', text: text.slice(0, 4096) };
    default:
      return {
        source: 'edgessh',
        event: notification.event ?? 'alert',
        title: notification.title,
        text,
        counts: notification.counts,
        timestamp: notification.timestamp,
      };
  }
}

/** 发送单条告警渠道消息：仅 https、类型白名单、Telegram 必须带 chat_id；失败有限重试并记受控日志。 */
export async function sendAlertChannelMessage(
  env: Partial<Env>, channel: AlertChannelRecord, notification: AlertNotification,
  options: AlertChannelSendOptions = {},
): Promise<AlertChannelSendResult> {
  const type = channel.type;
  let parsed: URL;
  try {
    parsed = new URL(channel.url);
  } catch {
    logObservabilityEvent({
      event: 'alert_channel.send_failed', level: 'warn', stage: 'alert_channels',
      errorKind: 'config', errorCode: 'invalid_url', operation: 'send', mode: type, retryable: false,
    });
    return { sent: false, attempts: 0, type, skipped: 'invalid_url' };
  }
  if (parsed.protocol !== 'https:') {
    logObservabilityEvent({
      event: 'alert_channel.send_failed', level: 'warn', stage: 'alert_channels',
      errorKind: 'config', errorCode: 'insecure_url', operation: 'send', mode: type, retryable: false,
    });
    return { sent: false, attempts: 0, type, skipped: 'insecure_url' };
  }
  if (!(ALERT_CHANNEL_TYPES as readonly string[]).includes(type)) {
    return { sent: false, attempts: 0, skipped: 'unsupported_type' };
  }
  if (type === 'telegram' && !channel.chatId) {
    logObservabilityEvent({
      event: 'alert_channel.send_failed', level: 'warn', stage: 'alert_channels',
      errorKind: 'config', errorCode: 'missing_chat_id', operation: 'send', mode: type, retryable: false,
    });
    return { sent: false, attempts: 0, type, skipped: 'missing_chat_id' };
  }
  const text = renderAlertTemplate(channel.template, notification);
  const payload = buildAlertChannelPayload(type, { ...notification, text }, channel.chatId);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'EdgeSSH-AlertChannel/1.0',
  };
  if (channel.token && type === 'generic') headers.Authorization = `Bearer ${channel.token}`;
  const retries = intEnv(env.CRON_WEBHOOK_RETRIES, 2, 0, 5);
  const delayMs = intEnv(env.CRON_WEBHOOK_RETRY_DELAY_MS, 250, 0, 10_000);
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxAttempts = retries + 1;
  let lastStatus: number | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetchImpl(channel.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      lastStatus = response.status;
      if (response.ok) return { sent: true, attempts: attempt, status: response.status, type };
    } catch {
      lastStatus = undefined;
    }
    if (attempt < maxAttempts) await sleep(delayMs * attempt);
  }
  logObservabilityEvent({
    event: 'alert_channel.send_failed', level: 'error', stage: 'alert_channels',
    errorKind: 'webhook', errorCode: lastStatus === undefined ? 'network' : `http_${lastStatus}`,
    operation: 'send', mode: type, retryable: true,
  });
  return {
    sent: false, attempts: maxAttempts, type,
    ...(lastStatus === undefined ? {} : { status: lastStatus }),
  };
}

async function loadEnabledRows(env: Partial<Env>, accountId?: string): Promise<ChannelRow[] | null> {
  if (!env.DB) return null;
  try {
    const statement = accountId
      ? env.DB.prepare(`${CHANNEL_SELECT} WHERE account_id = ? AND enabled = 1 ORDER BY created_at ASC, id ASC`).bind(accountId)
      : env.DB.prepare(`${CHANNEL_SELECT} WHERE enabled = 1 ORDER BY account_id ASC, created_at ASC, id ASC`);
    return (await statement.all<ChannelRow>()).results;
  } catch {
    // 旧库尚未应用迁移或 D1 瞬时不可用时视为未配置 UI 渠道，调用方回退环境变量行为。
    return null;
  }
}

function emptyDispatch(configured = false): AlertDispatchResult {
  return { configured, matched: 0, sent: 0, failed: 0, attempts: 0 };
}

/** 向指定账户中订阅了该事件的启用渠道逐条发送；单渠道失败只记录受控日志，不影响其余渠道。 */
export async function sendAlertEventToAccount(
  env: Partial<Env>, accountId: string, event: AlertEventType, notification: AlertNotification,
  options: AlertChannelSendOptions = {},
): Promise<AlertDispatchResult> {
  const rows = await loadEnabledRows(env, accountId);
  if (!rows || !rows.length) return emptyDispatch(false);
  const result = emptyDispatch(true);
  const matchedRows = rows.filter((row) => rowEvents(row).includes(event));
  for (const row of matchedRows) {
    result.matched += 1;
    let channel: AlertChannelRecord;
    try {
      channel = await decryptChannel(row, env);
    } catch {
      result.failed += 1;
      logObservabilityEvent({
        event: 'alert_channel.send_failed', level: 'error', stage: 'alert_channels',
        errorKind: 'crypto', errorCode: 'decrypt_failed', operation: 'send',
        mode: row.type, retryable: false,
      });
      continue;
    }
    try {
      const sent = await sendAlertChannelMessage(env, channel, { ...notification, event }, options);
      result.attempts += sent.attempts;
      if (sent.sent) result.sent += 1;
      else result.failed += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

/** 全局 Cron 告警：向所有账户中订阅了任一触发事件的启用渠道发送（事件匹配才发送，无匹配时调用方回退环境变量）。 */
export async function sendAlertEventsToAllAccounts(
  env: Partial<Env>, events: readonly AlertEventType[], notification: AlertNotification,
  options: AlertChannelSendOptions = {},
): Promise<AlertDispatchResult> {
  if (!events.length) return emptyDispatch(false);
  const rows = await loadEnabledRows(env);
  if (!rows || !rows.length) return emptyDispatch(false);
  const result = emptyDispatch(true);
  for (const row of rows) {
    const subscribed = rowEvents(row).filter((event) => events.includes(event));
    if (!subscribed.length) continue;
    let channel: AlertChannelRecord;
    try {
      channel = await decryptChannel(row, env);
    } catch {
      result.matched += subscribed.length;
      result.failed += subscribed.length;
      logObservabilityEvent({
        event: 'alert_channel.send_failed', level: 'error', stage: 'alert_channels',
        errorKind: 'crypto', errorCode: 'decrypt_failed', operation: 'send',
        mode: row.type, retryable: false,
      });
      continue;
    }
    for (const event of subscribed) {
      result.matched += 1;
      try {
        const sent = await sendAlertChannelMessage(env, channel, { ...notification, event }, options);
        result.attempts += sent.attempts;
        if (sent.sent) result.sent += 1;
        else result.failed += 1;
      } catch {
        result.failed += 1;
      }
    }
  }
  return result;
}

function routesFromRows(rows: readonly Pick<ChannelRow, 'id' | 'events'>[]): Record<AlertEventType, string[]> {
  const routes = Object.fromEntries(ALERT_EVENT_TYPES.map((event) => [event, [] as string[]])) as Record<AlertEventType, string[]>;
  for (const row of rows) {
    for (const event of rowEvents(row)) routes[event].push(row.id);
  }
  return routes;
}

function parseRouteUpdate(body: Record<string, unknown>): Map<string, AlertEventType[]> {
  if (!isRecord(body.routes)) throw new APIError('请求缺少告警路由配置。', 400);
  const assignments = new Map<string, AlertEventType[]>();
  for (const [event, ids] of Object.entries(body.routes)) {
    if (!(ALERT_EVENT_TYPES as readonly string[]).includes(event)) throw new APIError('未知的告警事件类型。', 400);
    if (!Array.isArray(ids)) throw new APIError('告警路由配置必须是渠道 ID 数组。', 400);
    for (const id of ids) {
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new APIError('告警渠道不存在。', 404);
      const list = assignments.get(id) ?? [];
      if (!list.includes(event as AlertEventType)) list.push(event as AlertEventType);
      assignments.set(id, list);
    }
  }
  return assignments;
}

export async function alertChannelsRoute(
  request: Request, env: Env, accountId: string, pathname: string, cliToken?: CliTokenContext,
): Promise<Response> {
  const auditSource = requestAuditSource(env, cliToken);
  const isRead = request.method === 'GET';
  assertCliTokenAction(cliToken, isRead ? 'read' : 'manage');

  if (pathname === '/api/alert-routes') {
    if (request.method === 'GET') {
      const rows = (await env.DB.prepare('SELECT id, events FROM alert_channels WHERE account_id = ? ORDER BY created_at ASC, id ASC')
        .bind(accountId).all<Pick<ChannelRow, 'id' | 'events'>>()).results;
      return json({ events: [...ALERT_EVENT_TYPES], routes: routesFromRows(rows) });
    }
    if (request.method !== 'PUT') throw new APIError('不支持的请求方法。', 405);
    const assignments = parseRouteUpdate(await readJSON(request, 64 * 1024));
    const rows = (await env.DB.prepare('SELECT id FROM alert_channels WHERE account_id = ?')
      .bind(accountId).all<{ id: string }>()).results;
    const known = new Set(rows.map((row) => row.id));
    for (const id of assignments.keys()) {
      if (!known.has(id)) throw new APIError('告警渠道不存在。', 404);
    }
    const now = Date.now();
    for (const row of rows) {
      const events = assignments.get(row.id) ?? [];
      await env.DB.prepare('UPDATE alert_channels SET events = ?, updated_at = ? WHERE id = ? AND account_id = ?')
        .bind(JSON.stringify(events), now, row.id, accountId).run();
    }
    await recordAudit(env, accountId, 'alert_routes.update', 'alert_routes', undefined, auditSource);
    const updated = (await env.DB.prepare('SELECT id, events FROM alert_channels WHERE account_id = ? ORDER BY created_at ASC, id ASC')
      .bind(accountId).all<Pick<ChannelRow, 'id' | 'events'>>()).results;
    return json({ events: [...ALERT_EVENT_TYPES], routes: routesFromRows(updated) });
  }

  const match = /^\/api\/alert-channels(?:\/([a-f0-9-]{36})(?:\/(test))?)?$/.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const [, id, action] = match;

  if (!id && request.method === 'GET') {
    const rows = (await env.DB.prepare(`${CHANNEL_SELECT} WHERE account_id = ? ORDER BY created_at ASC, id ASC`)
      .bind(accountId).all<ChannelRow>()).results;
    const channels: AlertChannelView[] = [];
    for (const row of rows) {
      try {
        channels.push(channelView(await decryptChannel(row, env)));
      } catch {
        channels.push(rowViewFallback(row));
      }
    }
    return json({
      channels, events: [...ALERT_EVENT_TYPES], types: [...ALERT_CHANNEL_TYPES], limit: MAX_ALERT_CHANNELS,
    });
  }

  if (!id && request.method === 'POST') {
    await requireStepUp(request, env, accountId);
    const fields = validateChannelFields(await readJSON(request, 64 * 1024));
    const channelId = crypto.randomUUID();
    const now = Date.now();
    const urlEncrypted = await encryptSecret(fields.url, env, accountId, alertChannelUrlContext(channelId));
    const tokenEncrypted = fields.token === null
      ? null
      : await encryptSecret(fields.token, env, accountId, alertChannelTokenContext(channelId));
    const result = await env.DB.prepare(
      `INSERT INTO alert_channels(id, account_id, name, type, url_encrypted, token_encrypted, chat_id, template, extra, events, enabled, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM alert_channels WHERE account_id = ?) < ${MAX_ALERT_CHANNELS}`,
    ).bind(
      channelId, accountId, fields.name, fields.type, urlEncrypted, tokenEncrypted,
      fields.chatId, fields.template, fields.extra === null ? null : JSON.stringify(fields.extra),
      JSON.stringify(fields.events), fields.enabled ? 1 : 0, now, now, accountId,
    ).run();
    if (!result.meta.changes) throw new APIError(`最多保存 ${MAX_ALERT_CHANNELS} 个告警渠道。`, 409);
    await recordAudit(env, accountId, 'alert_channel.create', 'alert_channel', channelId, auditSource);
    const record: AlertChannelRecord = {
      id: channelId, accountId, name: fields.name, type: fields.type, url: fields.url,
      ...(fields.token === null ? {} : { token: fields.token }),
      ...(fields.chatId === null ? {} : { chatId: fields.chatId }),
      ...(fields.template === null ? {} : { template: fields.template }),
      ...(fields.extra === null ? {} : { extra: fields.extra }),
      events: fields.events, enabled: fields.enabled, createdAt: now, updatedAt: now,
    };
    return json({ channel: channelView(record) }, 201);
  }

  if (id && !action && request.method === 'GET') {
    const row = await env.DB.prepare(`${CHANNEL_SELECT} WHERE id = ? AND account_id = ?`)
      .bind(id, accountId).first<ChannelRow>();
    if (!row) throw new APIError('告警渠道不存在。', 404);
    try {
      return json({ channel: channelView(await decryptChannel(row, env)) });
    } catch {
      return json({ channel: rowViewFallback(row) });
    }
  }

  if (id && !action && (request.method === 'PUT' || request.method === 'PATCH')) {
    await requireStepUp(request, env, accountId);
    const row = await env.DB.prepare(`${CHANNEL_SELECT} WHERE id = ? AND account_id = ?`)
      .bind(id, accountId).first<ChannelRow>();
    if (!row) throw new APIError('告警渠道不存在。', 404);
    let existing: AlertChannelRecord;
    try {
      existing = await decryptChannel(row, env);
    } catch {
      throw new APIError('告警渠道凭据无法解密，请重新创建。', 500);
    }
    const fields = validateChannelFields(await readJSON(request, 64 * 1024), existing);
    const urlEncrypted = await encryptSecret(fields.url, env, accountId, alertChannelUrlContext(id));
    const tokenEncrypted = fields.token === null
      ? null
      : await encryptSecret(fields.token, env, accountId, alertChannelTokenContext(id));
    const now = Date.now();
    const result = await env.DB.prepare(
      `UPDATE alert_channels SET name = ?, type = ?, url_encrypted = ?, token_encrypted = ?, chat_id = ?,
         template = ?, extra = ?, events = ?, enabled = ?, updated_at = ?
       WHERE id = ? AND account_id = ?`,
    ).bind(
      fields.name, fields.type, urlEncrypted, tokenEncrypted, fields.chatId, fields.template,
      fields.extra === null ? null : JSON.stringify(fields.extra),
      JSON.stringify(fields.events), fields.enabled ? 1 : 0, now, id, accountId,
    ).run();
    if (!result.meta.changes) throw new APIError('告警渠道不存在。', 404);
    await recordAudit(env, accountId, 'alert_channel.update', 'alert_channel', id, auditSource);
    const record: AlertChannelRecord = {
      ...existing,
      name: fields.name, type: fields.type, url: fields.url,
      token: fields.token ?? undefined,
      chatId: fields.chatId ?? undefined,
      template: fields.template ?? undefined,
      extra: fields.extra ?? undefined,
      events: fields.events, enabled: fields.enabled, updatedAt: now,
    };
    return json({ channel: channelView(record) });
  }

  if (id && !action && request.method === 'DELETE') {
    await requireStepUp(request, env, accountId);
    const result = await env.DB.prepare('DELETE FROM alert_channels WHERE id = ? AND account_id = ?')
      .bind(id, accountId).run();
    if (!result.meta.changes) throw new APIError('告警渠道不存在。', 404);
    await recordAudit(env, accountId, 'alert_channel.delete', 'alert_channel', id, auditSource);
    return json({ ok: true });
  }

  if (id && action === 'test' && request.method === 'POST') {
    await requireStepUp(request, env, accountId);
    const row = await env.DB.prepare(`${CHANNEL_SELECT} WHERE id = ? AND account_id = ?`)
      .bind(id, accountId).first<ChannelRow>();
    if (!row) throw new APIError('告警渠道不存在。', 404);
    let channel: AlertChannelRecord;
    try {
      channel = await decryptChannel(row, env);
    } catch {
      throw new APIError('告警渠道凭据无法解密，请重新创建。', 500);
    }
    const now = Date.now();
    const time = new Date(now).toISOString();
    const notification: AlertNotification = {
      title: 'EdgeSSH 告警渠道测试',
      text: `EdgeSSH 告警渠道测试（${time}）\n这是一条测试消息，用于验证渠道「${channel.name}」是否可用。`,
      timestamp: now,
      counts: {},
      event: 'cron_alert',
    };
    const result = await sendAlertChannelMessage(env, channel, notification);
    const lastResult = result.sent
      ? 'ok'
      : result.skipped ?? (result.status === undefined ? 'network' : `http_${result.status}`);
    await env.DB.prepare('UPDATE alert_channels SET last_test_at = ?, last_result = ? WHERE id = ? AND account_id = ?')
      .bind(now, lastResult, id, accountId).run();
    await recordAudit(env, accountId, 'alert_channel.test', 'alert_channel', id, auditSource);
    return json({
      sent: result.sent,
      attempts: result.attempts,
      ...(result.status === undefined ? {} : { status: result.status }),
      result: lastResult,
    });
  }

  if (id && !action) throw new APIError('不支持的请求方法。', 405);
  if (!id) throw new APIError('不支持的请求方法。', 405);
  throw new APIError('接口不存在。', 404);
}
