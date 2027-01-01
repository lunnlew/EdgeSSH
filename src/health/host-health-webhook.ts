import type { Env } from '../types.ts';
import { hostHash, logObservabilityEvent } from '../observability/log.ts';
import { intEnv } from './host-health-config.ts';
import type { HostHealthAlert } from './host-health.ts';
import {
  sendAlertEventToAccount, type AlertDispatchResult, type AlertEventType,
} from '../notifications/alert-channels.ts';

/**
 * 主机健康提醒 Webhook：
 * - 仅 HTTPS；复用 N-1 的通用 Webhook 类型（generic/feishu/slack/discord/telegram）；
 * - 环境变量优先 HOST_HEALTH_WEBHOOK_*，未配置时兼容回退到 CRON_WEBHOOK_*；
 * - 通知内容只含告警类型、计数与不可逆 hostHash，绝不包含主机名、IP、端口或探测详情。
 */

export type HostHealthWebhookType = 'generic' | 'feishu' | 'slack' | 'discord' | 'telegram';

export interface HostHealthWebhookResult {
  sent: boolean;
  attempts: number;
  skipped?: string;
  type?: HostHealthWebhookType;
  status?: number;
  /** UI 告警渠道发送摘要（C7）；仅当事件路由命中至少一个启用渠道时出现。 */
  channels?: {
    matched: number;
    sent: number;
    failed: number;
    attempts: number;
  };
}

export interface HostHealthWebhookAlert {
  type: HostHealthAlert['type'];
  hostHash: string;
  consecutiveOffline?: number;
  onlineRate?: number | null;
  threshold?: number;
}

export interface HostHealthWebhookNotification {
  title: string;
  text: string;
  timestamp: number;
  alerts: HostHealthWebhookAlert[];
  counts: Record<string, number>;
}

export interface HostHealthWebhookOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const WEBHOOK_TYPES: readonly HostHealthWebhookType[] = ['generic', 'feishu', 'slack', 'discord', 'telegram'];

function envValue(env: Partial<Env>, primary: keyof Env, fallback: keyof Env): string | undefined {
  const first = env[primary];
  if (typeof first === 'string' && first.trim()) return first.trim();
  const second = env[fallback];
  return typeof second === 'string' && second.trim() ? second.trim() : undefined;
}

export function resolveHostHealthWebhookType(env: Partial<Env>): HostHealthWebhookType {
  const configured = envValue(env, 'HOST_HEALTH_WEBHOOK_TYPE', 'CRON_WEBHOOK_TYPE')?.toLowerCase();
  if (configured && (WEBHOOK_TYPES as readonly string[]).includes(configured)) {
    return configured as HostHealthWebhookType;
  }
  const rawUrl = envValue(env, 'HOST_HEALTH_WEBHOOK_URL', 'CRON_WEBHOOK_URL') ?? '';
  let host = '';
  let pathname = '';
  try {
    const parsed = new URL(rawUrl);
    host = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase();
  } catch {
    return 'generic';
  }
  if (
    hostMatchesDomain(host, 'feishu.cn')
    || hostMatchesDomain(host, 'larksuite.com')
    || pathname.includes('/open-apis/bot/')
  ) return 'feishu';
  if (hostMatchesDomain(host, 'slack.com')) return 'slack';
  if (hostMatchesDomain(host, 'discord.com') || hostMatchesDomain(host, 'discordapp.com')) return 'discord';
  if (host === 'api.telegram.org') return 'telegram';
  return 'generic';
}

/** 严格主机名匹配：等于域名本身或其子域（带点前缀），不接受任意前缀/后缀。 */
function hostMatchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

const ALERT_LABELS: Record<HostHealthAlert['type'], string> = {
  offline: '连续离线',
  recovered: '恢复在线',
  degraded: '在线率过低',
  degraded_recovered: '在线率恢复',
};

function alertLine(alert: HostHealthWebhookAlert): string {
  const label = ALERT_LABELS[alert.type];
  const base = `[${label}] 主机 ${alert.hostHash}`;
  if (alert.type === 'offline') return `${base} 连续离线 ${alert.consecutiveOffline ?? 0} 次（阈值 ${alert.threshold ?? 0}）`;
  if (alert.type === 'degraded') return `${base} 在线率 ${alert.onlineRate ?? 0}% 低于阈值 ${alert.threshold ?? 0}%`;
  if (alert.type === 'degraded_recovered') return `${base} 在线率恢复至 ${alert.onlineRate ?? 0}%`;
  return `${base} 已恢复在线`;
}

export function buildHostHealthNotification(
  alerts: readonly HostHealthAlert[], now: number,
): HostHealthWebhookNotification {
  const mapped: HostHealthWebhookAlert[] = alerts.map((alert) => ({
    type: alert.type,
    hostHash: hostHash(`${alert.accountId}:${alert.hostId}`),
    ...(alert.consecutiveOffline === undefined ? {} : { consecutiveOffline: alert.consecutiveOffline }),
    ...(alert.onlineRate === undefined ? {} : { onlineRate: alert.onlineRate }),
    ...(alert.threshold === undefined ? {} : { threshold: alert.threshold }),
  }));
  const counts: Record<string, number> = {};
  for (const alert of mapped) counts[alert.type] = (counts[alert.type] ?? 0) + 1;
  const title = `EdgeSSH 主机健康提醒（${mapped.length} 条）`;
  const text = [title, ...mapped.map(alertLine)].join('\n');
  return { title, text, timestamp: now, alerts: mapped, counts };
}

export function buildHostHealthWebhookPayload(
  type: HostHealthWebhookType, notification: HostHealthWebhookNotification, chatId?: string,
): Record<string, unknown> {
  switch (type) {
    case 'feishu':
      return { msg_type: 'text', content: { text: notification.text } };
    case 'slack':
      return { text: notification.text };
    case 'discord':
      return { content: notification.text.slice(0, 2000) };
    case 'telegram':
      return { chat_id: chatId ?? '', text: notification.text.slice(0, 4096) };
    default:
      return {
        source: 'edgessh',
        event: 'host_health.alert',
        title: notification.title,
        text: notification.text,
        alerts: notification.alerts,
        counts: notification.counts,
        timestamp: notification.timestamp,
      };
  }
}

export function alertEventForHostHealth(type: HostHealthAlert['type']): AlertEventType {
  if (type === 'offline') return 'host_offline';
  if (type === 'recovered') return 'host_recovered';
  return 'host_health_degraded';
}

/** 发送主机健康提醒：无告警不发送；事件路由命中启用 UI 渠道时发往渠道，否则回退环境变量 Webhook。 */
export async function sendHostHealthWebhook(
  env: Partial<Env>, alerts: readonly HostHealthAlert[], now: number,
  options: HostHealthWebhookOptions = {},
): Promise<HostHealthWebhookResult> {
  if (!alerts.length) return { sent: false, attempts: 0, skipped: 'no_alerts' };
  const fallbackAlerts: HostHealthAlert[] = [];
  let matched = 0;
  let uiSent = 0;
  let uiFailed = 0;
  let uiAttempts = 0;
  if (env.DB) {
    // 按「账户 × 路由事件」分组：命中启用 UI 渠道的告警发往渠道，未命中的告警回退环境变量配置。
    const groups = new Map<string, { accountId: string; event: AlertEventType; alerts: HostHealthAlert[] }>();
    for (const alert of alerts) {
      const event = alertEventForHostHealth(alert.type);
      const key = `${alert.accountId}\u0000${event}`;
      const group = groups.get(key) ?? { accountId: alert.accountId, event, alerts: [] };
      group.alerts.push(alert);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      let result: AlertDispatchResult;
      try {
        result = await sendAlertEventToAccount(
          env, group.accountId, group.event, buildHostHealthNotification(group.alerts, now), options,
        );
      } catch {
        result = { configured: false, matched: 0, sent: 0, failed: 0, attempts: 0 };
      }
      if (result.matched > 0) {
        matched += result.matched;
        uiSent += result.sent;
        uiFailed += result.failed;
        uiAttempts += result.attempts;
      } else {
        fallbackAlerts.push(...group.alerts);
      }
    }
  } else {
    fallbackAlerts.push(...alerts);
  }
  const envResult = fallbackAlerts.length
    ? await sendHostHealthEnvWebhook(env, fallbackAlerts, now, options)
    : undefined;
  if (matched === 0) return envResult ?? { sent: false, attempts: 0, skipped: 'not_configured' };
  return {
    sent: uiSent > 0 || Boolean(envResult?.sent),
    attempts: uiAttempts + (envResult?.attempts ?? 0),
    ...(envResult?.type ? { type: envResult.type } : {}),
    ...(envResult?.status === undefined ? {} : { status: envResult.status }),
    channels: { matched, sent: uiSent, failed: uiFailed, attempts: uiAttempts },
  };
}

/** 既有环境变量 Webhook 发送路径（HOST_HEALTH_WEBHOOK_* 优先，回退 CRON_WEBHOOK_*），行为保持不变。 */
async function sendHostHealthEnvWebhook(
  env: Partial<Env>, alerts: readonly HostHealthAlert[], now: number,
  options: HostHealthWebhookOptions = {},
): Promise<HostHealthWebhookResult> {
  if (!alerts.length) return { sent: false, attempts: 0, skipped: 'no_alerts' };
  const rawUrl = envValue(env, 'HOST_HEALTH_WEBHOOK_URL', 'CRON_WEBHOOK_URL');
  if (!rawUrl) return { sent: false, attempts: 0, skipped: 'not_configured' };
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    logObservabilityEvent({
      event: 'host_health.webhook_failed', level: 'warn', stage: 'host_health',
      errorKind: 'config', errorCode: 'invalid_url', retryable: false,
    });
    return { sent: false, attempts: 0, skipped: 'invalid_url' };
  }
  if (parsed.protocol !== 'https:') {
    logObservabilityEvent({
      event: 'host_health.webhook_failed', level: 'warn', stage: 'host_health',
      errorKind: 'config', errorCode: 'insecure_url', retryable: false,
    });
    return { sent: false, attempts: 0, skipped: 'insecure_url' };
  }
  const type = resolveHostHealthWebhookType(env);
  if (!WEBHOOK_TYPES.includes(type)) return { sent: false, attempts: 0, skipped: 'unsupported_type' };
  const chatId = envValue(env, 'HOST_HEALTH_WEBHOOK_CHAT_ID', 'CRON_WEBHOOK_CHAT_ID');
  if (type === 'telegram' && !chatId) {
    logObservabilityEvent({
      event: 'host_health.webhook_failed', level: 'warn', stage: 'host_health',
      errorKind: 'config', errorCode: 'missing_chat_id', retryable: false,
    });
    return { sent: false, attempts: 0, type, skipped: 'missing_chat_id' };
  }
  const notification = buildHostHealthNotification(alerts, now);
  const payload = buildHostHealthWebhookPayload(type, notification, chatId);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'EdgeSSH-HostHealth/1.0',
  };
  const token = envValue(env, 'HOST_HEALTH_WEBHOOK_TOKEN', 'CRON_WEBHOOK_TOKEN');
  if (token && type === 'generic') headers.Authorization = `Bearer ${token}`;
  const retries = intEnv(
    envValue(env, 'HOST_HEALTH_WEBHOOK_RETRIES', 'CRON_WEBHOOK_RETRIES'), 2, 0, 5,
  );
  const delayMs = intEnv(
    envValue(env, 'HOST_HEALTH_WEBHOOK_RETRY_DELAY_MS', 'CRON_WEBHOOK_RETRY_DELAY_MS'), 250, 0, 10_000,
  );
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxAttempts = retries + 1;
  let lastStatus: number | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetchImpl(rawUrl, {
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
    event: 'host_health.webhook_failed', level: 'error', stage: 'host_health',
    errorKind: 'webhook', errorCode: lastStatus === undefined ? 'network' : `http_${lastStatus}`, retryable: true,
  });
  return {
    sent: false, attempts: maxAttempts, type,
    ...(lastStatus === undefined ? {} : { status: lastStatus }),
  };
}
