import type { Env } from '../types.ts';
import type { CloudHostJump, HostStatusResult } from '../shared/host-contracts.ts';
import { hostProbeTarget, probeHostTarget, type HostProbeTarget } from '../backend/host-status.ts';
import { loadMetadataIndex, type AccountMetadataIndex } from '../accounts/metadata-index.ts';
import { decryptHost } from '../accounts/crypto.ts';
import { HOST_METADATA_SELECT, parseHostMetadataRow, type StoredHostMetadata } from '../accounts/host-metadata.ts';
import { publicHostMetadata, type HostPayload } from '../accounts/host-payload.ts';
import { inspectCertificate } from '../ssh/certificate-expiry.ts';
import { inspectStoredHostCertificate, listHostCertificateRecordsForCron } from '../accounts/host-certificates.ts';
import { RATE_LIMIT_RULES } from '../rate-limit.ts';
import { backupEnabled, runBackupTask, type BackupSnapshotSummary } from '../backups/snapshot.ts';
import { auditArchiveBucket, runAuditArchiveTask, type AuditArchiveTaskSummary } from '../accounts/audit-archive.ts';
import { hostHash, logObservabilityEvent } from './log.ts';
import { jsonError, secureResponse } from '../http-security.ts';
import { isWebPushEnabled, notifyWebPush, type WebPushNotifyResult } from '../notifications/webpush.ts';
import {
  sendAlertEventsToAllAccounts, type AlertDispatchResult, type AlertEventType,
} from '../notifications/alert-channels.ts';

/**
 * 定时任务与告警（N-1）+ 云端加密备份（C5）：
 * - 由 Workers Cron Trigger 的 scheduled handler 或带共享密钥的 POST /__cron?cron=... 触发；
 * - 默认关闭（CRON_ENABLED），关闭时不访问 D1 / 网络；
 * - 每个任务按配置间隔（默认小时/天）在 cron_state 中节流，避免每分钟触发造成 D1 写入放大；
 * - 主机探测每轮只处理最久未检查的有限数量主机，结果批量写入 cron_host_status；
 * - 通知只包含计数与主机哈希，不包含主机地址、IP、凭据或原始主机名；
 * - 备份任务（C5）独立开关 CRON_BACKUP_ENABLED 且必须绑定 BACKUPS 桶：未启用/未绑定时
 *   不写 D1、不发存储请求；告警任务与备份任务互不依赖，可单独开启（备份不需要 CRON_ENABLED）。
 */

export const CRON_DEFAULT_INTERVALS_MINUTES = {
  offline: 60,
  cert: 1440,
  anomaly: 60,
  cleanup: 1440,
  backup: 1440,
} as const;

export type CronTaskName = keyof typeof CRON_DEFAULT_INTERVALS_MINUTES;
export const CRON_TASKS: readonly CronTaskName[] = ['offline', 'cert', 'anomaly', 'cleanup'];

export type WebhookType = 'generic' | 'feishu' | 'slack' | 'discord' | 'telegram';

export interface CronRunOptions {
  cron?: string;
  now?: number;
  /** 测试注入：替换真实 TCP 探测。 */
  probe?: (env: Env, target: HostProbeTarget, timeoutMs: number) => Promise<HostStatusResult>;
  /** 测试注入：替换 Webhook 与 Web Push fetch。 */
  fetchImpl?: typeof fetch;
  /** 测试注入：替换重试退避等待。 */
  sleep?: (ms: number) => Promise<void>;
}

export interface CronTaskResult {
  status: 'ok' | 'failed';
  durationMs: number;
}

export interface OfflineSummary {
  checked: number;
  online: number;
  offline: number;
  newlyOffline: number;
  unknown: number;
  /** 当前离线主机标识的不可逆哈希（不含主机名/IP）。 */
  hosts: string[];
}

export interface HostCertificateSummary {
  /** 已观测到的主机证书行数（每账号每主机一行）。 */
  checked: number;
  expiring: number;
  expired: number;
  /** 临期/过期主机证书所属主机标识的不可逆哈希。 */
  hosts: string[];
}

export interface CertificateSummary {
  checked: number;
  expiring: number;
  expired: number;
  invalid: number;
  /** 临期/过期证书所属主机标识的不可逆哈希（含用户证书与主机证书）。 */
  hosts: string[];
  /** KEX 观测到的主机证书到期汇总（B1），与用户证书共用窗口与告警语义。 */
  hostCertificates: HostCertificateSummary;
}

export interface RuleAnomaly {
  windows: number;
  exceededWindows: number;
  rejectedRequests: number;
}

export interface AnomalySummary {
  windowMinutes: number;
  rateLimitWindows: number;
  exceededWindows: number;
  rejectedRequests: number;
  /** 认证/CLI 授权入口被限流的拒绝次数（登录失败的聚合信号）。 */
  loginFailures: number;
  /** 审计表中的成功登录次数（仅计数）。 */
  loginEvents: number;
  byRule: Record<string, RuleAnomaly>;
}

export interface CleanupSummary {
  rateLimits: number;
  stepUpUses: number;
  revokedSessions: number;
  cliAuthCodes: number;
  cliTokens: number;
  auditLog: number;
  orphanHostStatus: number;
  orphanHostCertificates: number;
}

export interface WebhookResult {
  sent: boolean;
  attempts: number;
  status?: number;
  type?: WebhookType;
  skipped?: string;
}

export interface NotificationResult {
  notified: boolean;
  skipped?: string;
  webhook?: WebhookResult;
  email?: boolean;
  push?: WebPushNotifyResult;
  /** UI 告警渠道发送摘要（C7）；事件路由命中启用渠道时出现。 */
  channels?: AlertDispatchResult;
}

export interface CronSummary {
  enabled: boolean;
  skipped?: boolean;
  reason?: string;
  cron: string;
  startedAt: number;
  durationMs: number;
  tasks: Record<string, CronTaskResult>;
  skippedTasks: string[];
  errors: string[];
  offline: OfflineSummary;
  certificates: CertificateSummary;
  anomalies: AnomalySummary;
  cleanup: CleanupSummary;
  /** 云端加密备份（C5）：本轮快照汇总（未启用/跳过时全为 0）。 */
  backup: BackupSnapshotSummary;
  /** 审计日志自动归档（C2）：本轮归档/清理汇总（无 R2 绑定时 skipped=no_r2_binding）。 */
  auditArchive: AuditArchiveTaskSummary;
  hasAlerts: boolean;
  notified: boolean;
  notification: NotificationResult;
}

export interface CronNotification {
  title: string;
  text: string;
  counts: Record<string, number>;
  timestamp: number;
}

function intEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  const raw = value?.trim();
  if (!raw || !/^-?\d+$/.test(raw)) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function boolEnv(value: string | undefined, fallback = false): boolean {
  const raw = value?.trim().toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'on', 'yes'].includes(raw)) return true;
  if (['0', 'false', 'off', 'no'].includes(raw)) return false;
  return fallback;
}

export function cronEnabled(env: Pick<Env, 'CRON_ENABLED'>): boolean {
  return boolEnv(env.CRON_ENABLED, false);
}

export function cronTaskIntervalMs(env: Env, task: CronTaskName): number {
  const specific: Record<CronTaskName, string | undefined> = {
    offline: env.CRON_OFFLINE_INTERVAL_MINUTES,
    cert: env.CRON_CERT_INTERVAL_MINUTES,
    anomaly: env.CRON_ANOMALY_INTERVAL_MINUTES,
    cleanup: env.CRON_CLEANUP_INTERVAL_MINUTES,
    backup: env.CRON_BACKUP_INTERVAL_MINUTES,
  };
  const raw = specific[task] ?? env.CRON_INTERVAL_MINUTES;
  return intEnv(raw, CRON_DEFAULT_INTERVALS_MINUTES[task], 1, 7 * 24 * 60) * 60_000;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

/** `/__cron` 只接受带 `x-cron-secret` 且与 CRON_SECRET 常量时间相等的请求；未配置密钥时始终拒绝。 */
export function authorizeCronRequest(request: Request, env: Pick<Env, 'CRON_SECRET'>): boolean {
  const secret = env.CRON_SECRET?.trim();
  const provided = request.headers.get('x-cron-secret')?.trim();
  if (!secret || !provided) return false;
  return timingSafeEqual(secret, provided);
}

interface HostSourceRow {
  id: string;
  account_id: string;
  updated_at: number;
  name: string | null;
  group_name: string | null;
  host: string | null;
  port: number | null;
  username: string | null;
  auth_method: string | null;
  keychain_id: string | null;
  keychain_refs: string | null;
  has_certificate: number | null;
  location_checked_at: number | null;
  metadata_json: string | null;
  encrypted_payload: string;
  last_checked_at?: number | null;
  consecutive_failures?: number | null;
  prev_status?: string | null;
  prev_offline_since?: number | null;
}

/**
 * 复用 S-1 加密元数据索引（每账户一次 AES-GCM）解析主机公开元数据；
 * 索引条目缺失/过期时回退旧明文列或单条解密，失败的主机跳过而不阻断其他主机。
 */
async function resolveHostMetadata(env: Env, rows: readonly HostSourceRow[]): Promise<Map<string, StoredHostMetadata>> {
  const resolved = new Map<string, StoredHostMetadata>();
  const indexByAccount = new Map<string, AccountMetadataIndex | null>();
  for (const row of rows) {
    if (indexByAccount.has(row.account_id)) continue;
    try {
      const state = await loadMetadataIndex(env, row.account_id);
      indexByAccount.set(row.account_id, state ? state.index : null);
    } catch {
      indexByAccount.set(row.account_id, null);
    }
  }
  for (const row of rows) {
    const index = indexByAccount.get(row.account_id);
    const entry = index?.hosts[row.id];
    if (entry && entry.updatedAt === row.updated_at) {
      resolved.set(row.id, entry.metadata);
      continue;
    }
    const legacy = parseHostMetadataRow(row);
    if (legacy) {
      resolved.set(row.id, legacy);
      continue;
    }
    try {
      const payload = await decryptHost<HostPayload>(row.encrypted_payload, env, row.account_id, row.id);
      resolved.set(row.id, publicHostMetadata(payload));
    } catch {
      // 密文损坏或缺少密钥：跳过该主机。
    }
  }
  return resolved;
}

async function runStatements(env: Env, statements: D1PreparedStatement[]): Promise<void> {
  if (!statements.length) return;
  const batch = (env.DB as { batch?: (items: D1PreparedStatement[]) => Promise<unknown> }).batch;
  if (typeof batch === 'function') {
    await batch.call(env.DB, statements);
    return;
  }
  for (const statement of statements) await statement.run();
}

function emptyOffline(): OfflineSummary {
  return { checked: 0, online: 0, offline: 0, newlyOffline: 0, unknown: 0, hosts: [] };
}

function emptyCertificates(): CertificateSummary {
  return {
    checked: 0, expiring: 0, expired: 0, invalid: 0, hosts: [],
    hostCertificates: { checked: 0, expiring: 0, expired: 0, hosts: [] },
  };
}

function emptyAnomalies(windowMinutes = 60): AnomalySummary {
  return {
    windowMinutes, rateLimitWindows: 0, exceededWindows: 0, rejectedRequests: 0,
    loginFailures: 0, loginEvents: 0, byRule: {},
  };
}

function emptyCleanup(): CleanupSummary {
  return {
    rateLimits: 0, stepUpUses: 0, revokedSessions: 0, cliAuthCodes: 0, cliTokens: 0, auditLog: 0,
    orphanHostStatus: 0, orphanHostCertificates: 0,
  };
}

function emptyBackup(): BackupSnapshotSummary {
  return { accounts: 0, created: 0, failed: 0, deleted: 0, sizeBytes: 0 };
}

function emptyAuditArchive(): AuditArchiveTaskSummary {
  return { accounts: 0, archived: 0, archives: 0, deleted: 0, pruned: 0, bytes: 0, failed: 0 };
}

/** 主机离线探测：每轮只检查最久未探测的有限数量主机（CRON_MAX_PROBES），批量写回状态。 */
export async function runOfflineTask(env: Env, now: number, options: CronRunOptions = {}): Promise<OfflineSummary> {
  const limit = intEnv(env.CRON_MAX_PROBES, 8, 1, 10);
  const threshold = intEnv(env.CRON_OFFLINE_THRESHOLD, 3, 1, 20);
  const timeoutMs = intEnv(env.CRON_PROBE_TIMEOUT_MS, 4000, 100, 10_000);
  const rows = (await env.DB.prepare(
    `SELECT h.id, h.account_id, h.updated_at, h.name, h.group_name, h.host, h.port, h.username,
       h.auth_method, h.keychain_id, h.keychain_refs, h.has_certificate, h.location_checked_at,
       h.metadata_json, h.encrypted_payload,
       COALESCE(s.last_checked_at, 0) AS last_checked_at,
       COALESCE(s.consecutive_failures, 0) AS consecutive_failures,
       s.status AS prev_status,
       s.offline_since AS prev_offline_since
     FROM hosts h LEFT JOIN cron_host_status s ON s.host_id = h.id
     ORDER BY COALESCE(s.last_checked_at, 0) ASC, h.account_id ASC, h.id ASC
     LIMIT ?`,
  ).bind(limit).all<HostSourceRow>()).results;
  const metadataByHost = await resolveHostMetadata(env, rows);
  const probe = options.probe ?? ((targetEnv: Env, target: HostProbeTarget, timeout: number) =>
    probeHostTarget(targetEnv, target, timeout));
  const summary = emptyOffline();
  const offlineHashes = new Set<string>();
  const statements: D1PreparedStatement[] = [];
  for (const row of rows) {
    const metadata = metadataByHost.get(row.id);
    if (!metadata || typeof metadata.host !== 'string' || !metadata.host || typeof metadata.port !== 'number' || !metadata.port) continue;
    const target = hostProbeTarget({
      host: metadata.host,
      port: metadata.port,
      ...(metadata.jump ? { jump: { host: metadata.jump.host, port: metadata.jump.port } } : {}),
    });
    const result = await probe(env, target, timeoutMs);
    summary.checked += 1;
    const previousFailures = Math.max(0, Number(row.consecutive_failures ?? 0) || 0);
    const previousStatus = row.prev_status ?? null;
    const previousOfflineSince = row.prev_offline_since ?? null;
    let status: 'online' | 'offline' | 'unverified' | 'unknown';
    let failures = previousFailures;
    let offlineSince: number | null = previousOfflineSince;
    if (result.status === 'online') {
      status = 'online';
      failures = 0;
      offlineSince = null;
      summary.online += 1;
    } else if (result.status === 'offline') {
      failures = previousFailures + 1;
      if (failures >= threshold) {
        status = 'offline';
        offlineSince = previousOfflineSince ?? now;
        summary.offline += 1;
        offlineHashes.add(hostHash(`${row.account_id}:${row.id}`));
        if (previousStatus !== 'offline') summary.newlyOffline += 1;
      } else {
        status = 'unverified';
      }
    } else {
      // 未知结果不累计失败；若此前已判定离线则保留离线状态，避免因无法探测而抖动。
      if (previousStatus === 'offline' && previousFailures >= threshold) {
        status = 'offline';
        summary.offline += 1;
        offlineHashes.add(hostHash(`${row.account_id}:${row.id}`));
      } else {
        status = 'unknown';
        summary.unknown += 1;
      }
    }
    statements.push(env.DB.prepare(
      `INSERT INTO cron_host_status
         (host_id, account_id, status, consecutive_failures, last_checked_at, last_detail, offline_since)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(host_id) DO UPDATE SET
         account_id = excluded.account_id,
         status = excluded.status,
         consecutive_failures = excluded.consecutive_failures,
         last_checked_at = excluded.last_checked_at,
         last_detail = excluded.last_detail,
         offline_since = excluded.offline_since`,
    ).bind(
      row.id, row.account_id, status, failures, now,
      typeof result.detail === 'string' ? result.detail.slice(0, 120) : null,
      offlineSince,
    ));
  }
  await runStatements(env, statements);
  summary.hosts = [...offlineHashes].sort();
  return summary;
}

function hostCertificates(metadata: StoredHostMetadata): string[] {
  const certificates: string[] = [];
  if (typeof metadata.certificate === 'string' && metadata.certificate) certificates.push(metadata.certificate);
  let jump: CloudHostJump | undefined = metadata.jump;
  while (jump) {
    if (typeof jump.certificate === 'string' && jump.certificate) certificates.push(jump.certificate);
    jump = jump.jump;
  }
  return certificates;
}

/** 证书临期汇总：复用 T-23 的 parseSSHCertificate/inspectCertificate 语义，不修改连接校验。 */
export async function runCertificateTask(env: Env, now: number): Promise<CertificateSummary> {
  const warningDays = intEnv(env.CRON_CERT_WARNING_DAYS, 14, 1, 365);
  const warningMs = warningDays * 86_400_000;
  const rows = (await env.DB.prepare(
    `SELECT ${HOST_METADATA_SELECT}, account_id, encrypted_payload FROM hosts ORDER BY account_id, id LIMIT 1000`,
  ).all<HostSourceRow>()).results;
  const metadataByHost = await resolveHostMetadata(env, rows);
  const summary = emptyCertificates();
  const flagged = new Set<string>();
  for (const row of rows) {
    const metadata = metadataByHost.get(row.id);
    if (!metadata) continue;
    summary.checked += 1;
    for (const certificate of hostCertificates(metadata)) {
      const info = inspectCertificate(certificate, now, warningMs);
      if (!info) continue;
      if (info.state === 'expired') {
        summary.expired += 1;
        flagged.add(hostHash(`${row.account_id}:${row.id}`));
      } else if (info.state === 'expiring') {
        summary.expiring += 1;
        flagged.add(hostHash(`${row.account_id}:${row.id}`));
      } else if (info.state === 'invalid') {
        summary.invalid += 1;
      }
    }
  }
  const hostCertificateFlags = new Set<string>();
  const hostCertSummary: HostCertificateSummary = { checked: 0, expiring: 0, expired: 0, hosts: [] };
  try {
    for (const record of await listHostCertificateRecordsForCron(env)) {
      const validity = inspectStoredHostCertificate(record, now, warningMs);
      if (!validity) continue;
      hostCertSummary.checked += 1;
      if (validity.state === 'expired' || validity.state === 'expiring') {
        if (validity.state === 'expired') hostCertSummary.expired += 1;
        else hostCertSummary.expiring += 1;
        const hash = hostHash(`${record.accountId}:${record.hostId}`);
        flagged.add(hash);
        hostCertificateFlags.add(hash);
      }
    }
  } catch {
    // 旧库尚无 host_certificates 表或读取失败时不影响用户证书检查。
  }
  hostCertSummary.hosts = [...hostCertificateFlags].sort();
  summary.hostCertificates = hostCertSummary;
  summary.hosts = [...flagged].sort();
  return summary;
}

interface RateLimitRow {
  key: string;
  window_start: number;
  count: number;
  expires_at: number;
}

/**
 * 登录/限流异常汇总：按时间窗口聚合 rate_limits 中超过规则阈值的窗口
 * （认证/CLI 授权规则的超限拒绝作为登录失败信号），并统计审计表中的登录事件计数。
 * 不读取或输出 IP/账号键值。
 */
export async function runAnomalyTask(env: Env, now: number): Promise<AnomalySummary> {
  const windowMinutes = intEnv(env.CRON_ANOMALY_WINDOW_MINUTES, 60, 1, 7 * 24 * 60);
  const since = now - windowMinutes * 60_000;
  const rows = (await env.DB.prepare(
    'SELECT key, window_start, count, expires_at FROM rate_limits WHERE window_start >= ? ORDER BY window_start DESC LIMIT 2000',
  ).bind(since).all<RateLimitRow>()).results;
  const rules = new Map<string, { limit: number }>(
    Object.values(RATE_LIMIT_RULES).map((rule) => [rule.name, rule]),
  );
  const summary = emptyAnomalies(windowMinutes);
  for (const row of rows) {
    const key = typeof row.key === 'string' ? row.key : '';
    const separator = key.indexOf(':');
    if (separator <= 0) continue;
    const rule = rules.get(key.slice(0, separator));
    if (!rule) continue;
    const count = Number(row.count);
    if (!Number.isFinite(count) || count < 0) continue;
    const entry = summary.byRule[key.slice(0, separator)] ?? { windows: 0, exceededWindows: 0, rejectedRequests: 0 };
    entry.windows += 1;
    summary.rateLimitWindows += 1;
    if (count > rule.limit) {
      entry.exceededWindows += 1;
      entry.rejectedRequests += count - rule.limit;
      summary.exceededWindows += 1;
      summary.rejectedRequests += count - rule.limit;
    }
    summary.byRule[key.slice(0, separator)] = entry;
  }
  summary.loginFailures = (summary.byRule.auth?.rejectedRequests ?? 0) + (summary.byRule['cli-auth']?.rejectedRequests ?? 0);
  try {
    const auditRows = (await env.DB.prepare(
      `SELECT action, COUNT(*) AS total FROM audit_log
       WHERE created_at >= ? AND action IN ('auth.login', 'auth.logout', 'auth.session_revoke')
       GROUP BY action LIMIT 10`,
    ).bind(since).all<{ action: string; total: number }>()).results;
    const logins = auditRows.find((row) => row.action === 'auth.login');
    summary.loginEvents = Number(logins?.total ?? 0) || 0;
  } catch {
    // 审计表读取失败不影响限流异常汇总。
  }
  return summary;
}

/** 清理过期记录：每类有界删除（LIMIT 500），一次任务只执行一轮，不引入每请求写入。 */
export async function runCleanupTask(env: Env, now: number): Promise<CleanupSummary> {
  const nowSeconds = Math.floor(now / 1000);
  const maxAgeDays = intEnv(env.CRON_AUDIT_MAX_AGE_DAYS, 90, 1, 3650);
  const auditCutoff = now - maxAgeDays * 86_400_000;
  const deletes: Array<[keyof CleanupSummary, string, Array<number | string>]> = [
    ['rateLimits', 'DELETE FROM rate_limits WHERE key IN (SELECT key FROM rate_limits WHERE expires_at <= ? LIMIT 500)', [now]],
    ['stepUpUses', 'DELETE FROM step_up_uses WHERE jti IN (SELECT jti FROM step_up_uses WHERE expires_at <= ? LIMIT 500)', [nowSeconds]],
    ['revokedSessions', 'DELETE FROM revoked_sessions WHERE jti IN (SELECT jti FROM revoked_sessions WHERE expires_at <= ? LIMIT 500)', [nowSeconds]],
    ['cliAuthCodes', 'DELETE FROM cli_auth_codes WHERE code_hash IN (SELECT code_hash FROM cli_auth_codes WHERE expires_at <= ? LIMIT 500)', [now]],
    ['cliTokens', 'DELETE FROM cli_tokens WHERE token_hash IN (SELECT token_hash FROM cli_tokens WHERE expires_at <= ? LIMIT 500)', [now]],
    ['orphanHostStatus', 'DELETE FROM cron_host_status WHERE host_id IN (SELECT host_id FROM cron_host_status WHERE host_id NOT IN (SELECT id FROM hosts) LIMIT 500)', []],
    ['orphanHostCertificates', `DELETE FROM host_certificates WHERE rowid IN (SELECT hc.rowid FROM host_certificates hc WHERE NOT EXISTS (SELECT 1 FROM hosts h WHERE h.id = hc.host_id AND h.account_id = hc.account_id) LIMIT 500)`, []],
  ];
  // 配置了 R2 归档桶时，审计行只由归档任务在成功写入 R2 对象与清单后删除，避免清理任务先删未归档行。
  if (!auditArchiveBucket(env)) {
    deletes.splice(5, 0, ['auditLog', 'DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE created_at < ? LIMIT 500)', [auditCutoff]]);
  }
  const summary = emptyCleanup();
  for (const [key, sql, binds] of deletes) {
    const statement = env.DB.prepare(sql);
    const result = await (binds.length ? statement.bind(...binds) : statement).run();
    summary[key] = Number(result?.meta?.changes ?? 0) || 0;
  }
  return summary;
}

export function resolveWebhookType(env: Pick<Env, 'CRON_WEBHOOK_TYPE' | 'CRON_WEBHOOK_URL'>): WebhookType {
  const configured = env.CRON_WEBHOOK_TYPE?.trim().toLowerCase();
  if (configured === 'generic' || configured === 'feishu' || configured === 'slack'
    || configured === 'discord' || configured === 'telegram') return configured;
  const url = env.CRON_WEBHOOK_URL?.trim() ?? '';
  let host = '';
  let pathname = '';
  try {
    const parsed = new URL(url);
    host = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase();
  } catch {
    return 'generic';
  }
  const matchesHost = (domain: string): boolean => host === domain || host.endsWith(`.${domain}`);
  if (matchesHost('feishu.cn') || matchesHost('larksuite.com') || pathname.includes('/open-apis/bot/')) return 'feishu';
  if (matchesHost('slack.com')) return 'slack';
  if (matchesHost('discord.com') || matchesHost('discordapp.com')) return 'discord';
  if (host === 'api.telegram.org') return 'telegram';
  return 'generic';
}

export function buildWebhookPayload(
  type: WebhookType, notification: CronNotification, chatId?: string,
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
        event: 'cron.summary',
        title: notification.title,
        text: notification.text,
        counts: notification.counts,
        timestamp: notification.timestamp,
      };
  }
}

const WEBHOOK_TYPES: readonly WebhookType[] = ['generic', 'feishu', 'slack', 'discord', 'telegram'];

/** 发送通用 Webhook（飞书/Slack/Discord/Telegram/generic），失败有限重试后静默返回并记结构化日志。 */
export async function sendWebhook(
  env: Env, notification: CronNotification, options: Pick<CronRunOptions, 'fetchImpl' | 'sleep'> = {},
): Promise<WebhookResult> {
  const rawUrl = env.CRON_WEBHOOK_URL?.trim();
  if (!rawUrl) return { sent: false, attempts: 0, skipped: 'not_configured' };
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    logObservabilityEvent({
      event: 'cron.webhook_failed', level: 'warn', stage: 'cron',
      errorKind: 'config', errorCode: 'invalid_url', retryable: false,
    });
    return { sent: false, attempts: 0, skipped: 'invalid_url' };
  }
  if (parsed.protocol !== 'https:') {
    logObservabilityEvent({
      event: 'cron.webhook_failed', level: 'warn', stage: 'cron',
      errorKind: 'config', errorCode: 'insecure_url', retryable: false,
    });
    return { sent: false, attempts: 0, skipped: 'insecure_url' };
  }
  const type = resolveWebhookType(env);
  if (!WEBHOOK_TYPES.includes(type)) return { sent: false, attempts: 0, skipped: 'unsupported_type' };
  const chatId = env.CRON_WEBHOOK_CHAT_ID?.trim();
  if (type === 'telegram' && !chatId) {
    logObservabilityEvent({
      event: 'cron.webhook_failed', level: 'warn', stage: 'cron',
      errorKind: 'config', errorCode: 'missing_chat_id', retryable: false,
    });
    return { sent: false, attempts: 0, type, skipped: 'missing_chat_id' };
  }
  const payload = buildWebhookPayload(type, notification, chatId);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'EdgeSSH-Cron/1.0',
  };
  const token = env.CRON_WEBHOOK_TOKEN?.trim();
  if (token && type === 'generic') headers.Authorization = `Bearer ${token}`;
  const retries = intEnv(env.CRON_WEBHOOK_RETRIES, 2, 0, 5);
  const delayMs = intEnv(env.CRON_WEBHOOK_RETRY_DELAY_MS, 250, 0, 10_000);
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
    event: 'cron.webhook_failed', level: 'error', stage: 'cron',
    errorKind: 'webhook', errorCode: lastStatus === undefined ? 'network' : `http_${lastStatus}`, retryable: true,
  });
  return {
    sent: false, attempts: maxAttempts, type,
    ...(lastStatus === undefined ? {} : { status: lastStatus }),
  };
}

async function sendEmailNotification(env: Env, notification: CronNotification): Promise<boolean | undefined> {
  const to = env.CRON_EMAIL_TO?.trim();
  const from = env.CRON_EMAIL_FROM?.trim();
  if (!env.EMAIL || !to || !from) return undefined;
  try {
    await env.EMAIL.send({ from, to, subject: notification.title, text: notification.text });
    return true;
  } catch {
    logObservabilityEvent({
      event: 'cron.email_failed', level: 'error', stage: 'cron',
      errorKind: 'email', errorCode: 'send_failed', retryable: true,
    });
    return false;
  }
}

function totalCleanup(cleanup: CleanupSummary): number {
  return cleanup.rateLimits + cleanup.stepUpUses + cleanup.revokedSessions + cleanup.cliAuthCodes
    + cleanup.cliTokens + cleanup.auditLog + cleanup.orphanHostStatus + cleanup.orphanHostCertificates;
}

export function buildCronNotification(env: Pick<Env, 'CRON_WEBHOOK_TEMPLATE'>, summary: CronSummary, now: number): CronNotification {
  const title = 'EdgeSSH 定时巡检';
  const lines: string[] = [];
  if (summary.offline.checked > 0) {
    lines.push(`主机探测：检查 ${summary.offline.checked}，在线 ${summary.offline.online}，离线 ${summary.offline.offline}（新增 ${summary.offline.newlyOffline}）`);
  }
  if (summary.certificates.checked > 0) {
    lines.push(`证书：检查 ${summary.certificates.checked}，临期 ${summary.certificates.expiring}，过期 ${summary.certificates.expired}`);
  }
  if (summary.certificates.hostCertificates.checked > 0) {
    lines.push(`主机证书：检查 ${summary.certificates.hostCertificates.checked}，临期 ${summary.certificates.hostCertificates.expiring}，过期 ${summary.certificates.hostCertificates.expired}`);
  }
  if (summary.anomalies.rateLimitWindows > 0 || summary.anomalies.loginEvents > 0) {
    lines.push(`异常：超限窗口 ${summary.anomalies.exceededWindows}，拒绝请求 ${summary.anomalies.rejectedRequests}，登录失败(限流) ${summary.anomalies.loginFailures}`);
  }
  const cleaned = totalCleanup(summary.cleanup);
  if (cleaned > 0) lines.push(`清理过期记录：${cleaned} 条`);
  const body = lines.length ? lines.join('\n') : '本次巡检未发现异常。';
  const counts = {
    offline: summary.offline.offline,
    newlyOffline: summary.offline.newlyOffline,
    certExpiring: summary.certificates.expiring,
    certExpired: summary.certificates.expired,
    hostCertExpiring: summary.certificates.hostCertificates.expiring,
    hostCertExpired: summary.certificates.hostCertificates.expired,
    rateLimitExceeded: summary.anomalies.exceededWindows,
    loginFailures: summary.anomalies.loginFailures,
    cleaned,
  };
  const time = new Date(now).toISOString();
  const template = env.CRON_WEBHOOK_TEMPLATE?.trim();
  const text = template
    ? template.replaceAll('{{title}}', () => title).replaceAll('{{body}}', () => body)
      .replaceAll('{{time}}', () => time).replaceAll('{{counts}}', () => JSON.stringify(counts))
    : `${title}（${time}）\n${body}`;
  return { title, text: text.slice(0, 4000), counts, timestamp: now };
}

export interface CronPushPayload {
  source: 'edgessh';
  event: 'cron.summary';
  title: string;
  body: string;
  counts: Record<string, number>;
  /** 仅主机标识的 16 位不可逆哈希（与 Webhook/摘要同隐私口径）。 */
  hosts: string[];
  timestamp: number;
  url: string;
}

/** 构造 Web Push 告警载荷：只含计数与主机哈希，不含主机名、地址、凭据或原始限流键。 */
export function buildWebPushPayload(
  notification: CronNotification,
  summary?: Pick<CronSummary, 'offline' | 'certificates'>,
): CronPushPayload {
  const hosts = [...new Set([
    ...(summary?.offline.hosts ?? []),
    ...(summary?.certificates.hosts ?? []),
  ])].sort().slice(0, 32);
  return {
    source: 'edgessh',
    event: 'cron.summary',
    title: notification.title,
    body: notification.text,
    counts: notification.counts,
    hosts,
    timestamp: notification.timestamp,
    url: '/',
  };
}

/** 从巡检汇总推导 C7 事件路由事件类型（仅计数，不含主机标识）。 */
export function cronAlertEvents(summary: Pick<CronSummary, 'offline' | 'certificates' | 'anomalies'>): AlertEventType[] {
  const events: AlertEventType[] = [];
  if (summary.offline.offline > 0 || summary.offline.newlyOffline > 0) events.push('host_offline');
  if (summary.certificates.expiring > 0 || summary.certificates.hostCertificates.expiring > 0) events.push('cert_expiring');
  if (summary.certificates.expired > 0 || summary.certificates.hostCertificates.expired > 0) events.push('cert_expired');
  if (summary.anomalies.exceededWindows > 0 || summary.anomalies.loginFailures > 0) events.push('cron_alert');
  return events;
}

async function notifyCron(
  env: Env, notification: CronNotification, summary: CronSummary, options: CronRunOptions,
): Promise<NotificationResult> {
  const webhookConfigured = Boolean(env.CRON_WEBHOOK_URL?.trim());
  const emailConfigured = Boolean(env.EMAIL && env.CRON_EMAIL_TO?.trim() && env.CRON_EMAIL_FROM?.trim());
  const pushConfigured = isWebPushEnabled(env);
  // C7：仅当存在触发事件时查询账户 UI 渠道；未配置或未命中时完全保持现有环境变量通知行为。
  const events = cronAlertEvents(summary);
  let ui: AlertDispatchResult | undefined;
  if (events.length && env.DB) {
    try {
      ui = await sendAlertEventsToAllAccounts(env, events, notification, {
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.sleep ? { sleep: options.sleep } : {}),
      });
    } catch {
      ui = undefined;
    }
  }
  const uiMatched = Boolean(ui && ui.matched > 0);
  if (!webhookConfigured && !emailConfigured && !pushConfigured && !uiMatched) {
    return { notified: false, skipped: 'not_configured' };
  }
  const result: NotificationResult = { notified: false };
  if (ui && ui.matched > 0) {
    result.channels = ui;
    if (ui.sent > 0) result.notified = true;
  }
  if (webhookConfigured && !uiMatched) {
    const webhook = await sendWebhook(env, notification, options);
    result.webhook = webhook;
    if (webhook.sent) result.notified = true;
  }
  if (emailConfigured) {
    const email = await sendEmailNotification(env, notification);
    result.email = email;
    if (email === true) result.notified = true;
  }
  if (pushConfigured) {
    const push = await notifyWebPush(env, buildWebPushPayload(notification, summary), {
      fetchImpl: options.fetchImpl,
      now: options.now ?? notification.timestamp,
    });
    result.push = push;
    if (push.sent > 0) result.notified = true;
  }
  return result;
}

function disabledSummary(cron: string, startedAt: number): CronSummary {
  return {
    enabled: false,
    skipped: true,
    reason: 'disabled',
    cron,
    startedAt,
    durationMs: 0,
    tasks: {},
    skippedTasks: [...CRON_TASKS, 'backup'],
    errors: [],
    offline: emptyOffline(),
    certificates: emptyCertificates(),
    anomalies: emptyAnomalies(),
    cleanup: emptyCleanup(),
    backup: emptyBackup(),
    auditArchive: emptyAuditArchive(),
    hasAlerts: false,
    notified: false,
    notification: { notified: false, skipped: 'disabled' },
  };
}

/** 执行一次定时巡检/备份；CRON_ENABLED 与 CRON_BACKUP_ENABLED 均缺省/非真值时直接返回且不访问 D1/网络。 */
export async function runCron(env: Env, options: CronRunOptions = {}): Promise<CronSummary> {
  const wallStartedAt = Date.now();
  const now = options.now ?? wallStartedAt;
  const cron = options.cron?.trim() || 'manual';
  const backupOn = backupEnabled(env);
  const archiveOn = auditArchiveBucket(env) !== null;
  if (!cronEnabled(env) && !backupOn && !archiveOn) return disabledSummary(cron, now);

  let lastRun = new Map<string, number>();
  try {
    const state = await env.DB.prepare('SELECT task, last_run_at FROM cron_state')
      .all<{ task: string; last_run_at: number }>();
    lastRun = new Map(state.results.map((row) => [String(row.task), Number(row.last_run_at) || 0]));
  } catch {
    // 状态表不可读时按全部到期处理，后续写入失败不影响任务结果。
  }
  const isDue = (task: CronTaskName): boolean => {
    const previous = lastRun.get(task);
    if (previous === undefined) return true;
    return now < previous || now - previous >= cronTaskIntervalMs(env, task);
  };

  const tasks: Record<string, CronTaskResult> = {};
  const skippedTasks: string[] = [];
  const errors: string[] = [];
  const stateStatements: D1PreparedStatement[] = [];
  let offline = emptyOffline();
  let certificates = emptyCertificates();
  let anomalies = emptyAnomalies(intEnv(env.CRON_ANOMALY_WINDOW_MINUTES, 60, 1, 7 * 24 * 60));
  let cleanup = emptyCleanup();
  let backup = emptyBackup();
  let auditArchive = emptyAuditArchive();

  const execute = async <T>(task: CronTaskName, run: () => Promise<T>): Promise<T | undefined> => {
    if (!isDue(task)) {
      skippedTasks.push(task);
      return undefined;
    }
    const startedAt = Date.now();
    let status: 'ok' | 'failed' = 'ok';
    let result: T | undefined;
    try {
      result = await run();
    } catch {
      status = 'failed';
      errors.push(task);
      logObservabilityEvent({
        event: 'cron.task_failed', level: 'error', stage: 'cron',
        operation: task, errorKind: 'internal', errorCode: 'task_failed', retryable: true,
      });
    }
    tasks[task] = { status, durationMs: Date.now() - startedAt };
    try {
      stateStatements.push(env.DB.prepare(
        `INSERT INTO cron_state(task, last_run_at, last_status, last_summary) VALUES (?, ?, ?, ?)
         ON CONFLICT(task) DO UPDATE SET
           last_run_at = excluded.last_run_at,
           last_status = excluded.last_status,
           last_summary = excluded.last_summary`,
      ).bind(task, now, status, result === undefined ? null : JSON.stringify(result).slice(0, 2000)));
    } catch {
      // 状态语句构造失败不阻断其他任务。
    }
    return result;
  };

  // 告警巡检任务跟随 CRON_ENABLED；只开备份时跳过巡检，避免为备份启用探测/通知链路。
  if (cronEnabled(env)) {
    const offlineResult = await execute('offline', () => runOfflineTask(env, now, options));
    if (offlineResult) offline = offlineResult;
    const certificateResult = await execute('cert', () => runCertificateTask(env, now));
    if (certificateResult) certificates = certificateResult;
    const anomalyResult = await execute('anomaly', () => runAnomalyTask(env, now));
    if (anomalyResult) anomalies = anomalyResult;
    const cleanupResult = await execute('cleanup', () => runCleanupTask(env, now));
    if (cleanupResult) cleanup = cleanupResult;
  } else {
    skippedTasks.push(...CRON_TASKS);
  }

  // 云端加密备份（C5）：独立开关 + BACKUPS 绑定；关闭时只记录 skipped，不访问 D1/存储。
  if (backupOn) {
    const backupResult = await execute('backup', () => runBackupTask(env, now));
    if (backupResult) backup = backupResult;
  } else {
    skippedTasks.push('backup');
  }

  // 审计日志自动归档（C2）：随定时巡检或绑定 R2 归档桶时运行（不改变既有任务列表/状态键）；
  // 无 R2 绑定时安全降级（跳过且不删除 D1 行），失败由归档任务记录结构化日志并下轮重试。
  if (cronEnabled(env) || archiveOn) {
    try {
      auditArchive = await runAuditArchiveTask(env, now);
    } catch {
      auditArchive = { ...emptyAuditArchive(), failed: 1 };
      logObservabilityEvent({
        event: 'audit.archive_failed', level: 'error', stage: 'cron', operation: 'archive',
        errorKind: 'internal', errorCode: 'task_failed', retryable: true,
      });
    }
  }

  if (stateStatements.length) {
    try {
      await runStatements(env, stateStatements);
    } catch {
      logObservabilityEvent({
        event: 'cron.state_write_failed', level: 'error', stage: 'cron',
        errorKind: 'storage', errorCode: 'state_write_failed', retryable: true,
      });
    }
  }

  const hasAlerts = offline.offline > 0 || certificates.expiring > 0 || certificates.expired > 0
    || certificates.hostCertificates.expiring > 0 || certificates.hostCertificates.expired > 0
    || anomalies.exceededWindows > 0 || anomalies.loginFailures > 0;
  const summary: CronSummary = {
    // enabled 仍表示告警巡检（CRON_ENABLED）是否开启；只开备份时巡检任务全部跳过。
    enabled: cronEnabled(env),
    cron,
    startedAt: now,
    durationMs: Math.max(0, Date.now() - wallStartedAt),
    tasks,
    skippedTasks,
    errors,
    offline,
    certificates,
    anomalies,
    cleanup,
    backup,
    auditArchive,
    hasAlerts,
    notified: false,
    notification: { notified: false, skipped: 'no_alerts' },
  };
  const notifyEmpty = boolEnv(env.CRON_NOTIFY_EMPTY, false);
  if (hasAlerts || notifyEmpty) {
    const notification = buildCronNotification(env, summary, now);
    const result = await notifyCron(env, notification, summary, options);
    summary.notified = result.notified;
    summary.notification = result;
  }
  return summary;
}

/** POST /__cron?cron=<trigger>：仅接受带正确 x-cron-secret 的内部/手动触发，不暴露为普通 HTTP 路由。 */
export async function cronRoute(request: Request, env: Env, options: CronRunOptions = {}): Promise<Response> {
  if (request.method !== 'POST') return jsonError('Method not allowed', 405);
  const cron = new URL(request.url).searchParams.get('cron')?.trim();
  if (!cron) return jsonError('Missing cron trigger', 400);
  if (!authorizeCronRequest(request, env)) return jsonError('Forbidden', 403);
  const summary = await runCron(env, { ...options, cron });
  return secureResponse(Response.json({ ok: true, ...summary }, { headers: { 'Cache-Control': 'no-store' } }));
}
