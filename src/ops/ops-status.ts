import type { Env } from '../types.ts';
import type { CloudHostJump, HostStatusScope } from '../shared/host-contracts.ts';
import { APIError, json } from '../accounts/http.ts';
import { assertCliTokenAction, type CliTokenContext } from '../accounts/cli-tokens.ts';
import { listHostMetadata } from '../accounts/hosts.ts';
import type { StoredHostMetadata } from '../accounts/host-metadata.ts';
import { hostHealthConfigFromEnv, intEnv } from '../health/host-health-config.ts';
import { dayKey, onlineRate, type HostHealthStatus } from '../health/host-health.ts';
import { inspectCertificate, type CertificateValidityState } from '../ssh/certificate-expiry.ts';
import {
  inspectStoredHostCertificate, listHostCertificateRecords, type StoredHostCertificate,
} from '../accounts/host-certificates.ts';
import { CRON_TASKS, cronEnabled, type CronTaskName } from '../observability/cron.ts';

/**
 * 运维状态中心（C-4）只读汇总接口：
 * - GET /api/ops/status 返回当前账号的健康总览、离线事件、证书临期汇总与四个巡检任务最近运行状态；
 * - 全部只读：不写 D1、不触发探测、不调用 Durable Object；
 * - 账号隔离：主机/健康/证书/离线计数全部按 account_id 过滤；CLI 令牌按 hostIds 进一步收窄；
 * - 不暴露敏感配置：不返回 Webhook URL/令牌、加密密钥或任何环境变量值；cron_state 只取
 *   last_run_at/last_status（全局运行元数据，非账号数据），各任务计数由账号内数据重新计算，
 *   不转发全局 last_summary（避免跨账号聚合计数泄漏）。
 */

export const OPS_HEALTH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const OPS_OFFLINE_EVENT_LIMIT = 50;
const OPS_CRON_CERT_WARNING_DAYS_DEFAULT = 14;

// 存储水位（B3）：只读、有界、账号隔离的估算口径。
export const OPS_STORAGE_CACHE_MS = 60_000;
export const OPS_STORAGE_WARN_RATIO = 0.8;
export const OPS_STORAGE_D1_QUOTA_BYTES = 5 * 1024 * 1024 * 1024;
export const OPS_STORAGE_R2_QUOTA_BYTES = 10 * 1024 * 1024 * 1024;
export const OPS_STORAGE_D1_TABLE_ROW_CAP = 1000;
export const OPS_STORAGE_R2_PAGE_SIZE = 500;
export const OPS_STORAGE_R2_MAX_PAGES = 4;

export interface OpsStorageD1Summary {
  /** 始终为估算值：按当前账号关键表有界行数 × 每行保守字节数推算，非 SQLite 物理页大小。 */
  approximate: true;
  /** 有表计数达到行数上限，行数与字节数为下界。 */
  truncated: boolean;
  /** 关键表有界行数合计（每表最多 OPS_STORAGE_D1_TABLE_ROW_CAP 行）。 */
  rows: number;
  estimatedBytes: number;
  quotaBytes: number;
  /** 估算用量 / Free 配额（0–1，四位小数）。 */
  ratio: number;
  /** 占比达到 warningRatio 时告警。 */
  warning: boolean;
}

export interface OpsStorageR2BucketUsage {
  bucket: 'RECORDINGS' | 'BACKUPS';
  /** 是否绑定对应 R2 桶；未绑定不代表错误，计数为 0。 */
  configured: boolean;
  /** 当前账号前缀下已列举对象数。 */
  objects: number;
  /** 当前账号前缀下已列举对象字节数合计。 */
  bytes: number;
  /** 达到分页/对象上限，objects/bytes 为下界（至少）。 */
  truncated: boolean;
  /** list 查询失败；不影响其它桶与 D1 展示。 */
  unavailable: boolean;
}

export interface OpsStorageR2Summary {
  objects: number;
  bytes: number;
  /** 任一桶达到上限时为 true，合计与占比为下界。 */
  truncated: boolean;
  buckets: OpsStorageR2BucketUsage[];
  quotaBytes: number;
  ratio: number;
  warning: boolean;
}

export interface OpsStorageSummary {
  d1: OpsStorageD1Summary;
  r2: OpsStorageR2Summary;
  warningRatio: number;
  /** 是否命中进程内短缓存。 */
  cached: boolean;
  cacheTtlMs: number;
  /** 最近一次实际采集时间（缓存命中时保持不变）。 */
  measuredAt: number;
}

interface D1StorageTableSpec {
  table: string;
  rowBytes: number;
  /** 非 account_id 直连的表（录制分片）使用有界 JOIN 子查询。 */
  join?: string;
}

const D1_STORAGE_TABLES: readonly D1StorageTableSpec[] = [
  { table: 'hosts', rowBytes: 4096 },
  { table: 'keychain', rowBytes: 4096 },
  { table: 'snippets', rowBytes: 2048 },
  { table: 'forward_rules', rowBytes: 1024 },
  { table: 'account_metadata_index', rowBytes: 2048 },
  { table: 'audit_log', rowBytes: 512 },
  { table: 'recordings', rowBytes: 512 },
  {
    table: 'recording_chunks',
    rowBytes: 8192,
    join: 'recording_chunks c JOIN recordings r ON r.id = c.recording_id WHERE r.account_id = ?',
  },
  { table: 'batch_jobs', rowBytes: 512 },
  { table: 'batch_job_hosts', rowBytes: 2048 },
  { table: 'backup_jobs', rowBytes: 512 },
  { table: 'scheduled_jobs', rowBytes: 1024 },
  { table: 'host_health_daily', rowBytes: 512 },
  { table: 'host_health_events', rowBytes: 512 },
  { table: 'host_health_state', rowBytes: 1024 },
  { table: 'host_certificates', rowBytes: 512 },
  { table: 'push_subscriptions', rowBytes: 512 },
  { table: 'workspace_security', rowBytes: 512 },
];

interface StorageCacheEntry {
  measuredAt: number;
  value: OpsStorageSummary;
}

const storageCache = new Map<string, StorageCacheEntry>();

/** 测试与大轮换场景可主动清空存储水位短缓存。 */
export function resetOpsStorageCache(): void {
  storageCache.clear();
}

export interface OpsHostStatus {
  id: string;
  name: string;
  group: string;
  /** 最近 7 天在线率（0–100，仅统计已知在线/离线采样；无数据为 null）。 */
  onlineRate: number | null;
  /** 最近 7 天采样数。 */
  samples: number;
  /** 最近 7 天离线事件数。 */
  offlineEvents: number;
  /** 最近 7 天离线时长（毫秒）。 */
  offlineDurationMs: number;
  /** 健康状态机最近状态。 */
  status: HostHealthStatus;
  /** 健康状态机最近探测时间。 */
  lastCheckedAt: number;
}

export interface OpsOfflineEvent {
  id: string;
  hostId: string;
  hostName: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  ongoing: boolean;
  samples: number;
  detail?: string;
  scope?: HostStatusScope;
}

export interface OpsFlaggedHost {
  id: string;
  name: string;
  group: string;
}

export interface OpsHostCertificateItem {
  hostId: string;
  hostName: string | null;
  group: string | null;
  keyType: string;
  state: CertificateValidityState;
  validBeforeMs?: number;
  daysRemaining?: number;
  observedAt: number;
}

export interface OpsHostCertificateSummary {
  /** 账号内（或令牌主机范围内）已观测到的主机证书数量。 */
  checked: number;
  expiring: number;
  expired: number;
  /** 有界展示列表（仅按账号与令牌主机范围过滤后的主机）。 */
  items: OpsHostCertificateItem[];
}

export interface OpsCertificateSummary {
  checked: number;
  expiring: number;
  expired: number;
  invalid: number;
  /** 临期/过期证书所属主机（账号内解析，仅名称/分组/ID）。 */
  flagged: OpsFlaggedHost[];
  /** KEX 观测到的主机证书到期汇总（B1），只读有界。 */
  hostCertificates: OpsHostCertificateSummary;
}

export interface OpsCronTaskCounts {
  /** offline 任务：账号内当前判定离线的主机数与其最近探测时间。 */
  offline?: number;
  offlineCheckedAt?: number;
  /** cert 任务：账号内证书检查计数（与 certificates 汇总一致）。 */
  certChecked?: number;
  certExpiring?: number;
  certExpired?: number;
  /** 主机证书观测汇总计数（B1，与 certificates.hostCertificates 一致）。 */
  hostCertChecked?: number;
  hostCertExpiring?: number;
  hostCertExpired?: number;
}

export interface OpsCronTaskState {
  task: CronTaskName;
  lastRunAt: number | null;
  lastStatus: 'ok' | 'failed' | null;
  counts?: OpsCronTaskCounts;
}

export type OpsScheduledRunStatus = 'ok' | 'failed' | 'refused' | 'skipped' | 'missing';

/**
 * 定时任务状态段（Q4）：只读展示当前账号定时任务的最近运行状态与时间，
 * 以及全局 scheduled_exec 派发轮次的最近状态/时间（不含 last_summary，避免跨账号计数泄漏）。
 */
export interface OpsScheduledTaskState {
  /** 'scheduled_exec'（派发轮次）或 'scheduled:<jobId>'（定时任务）。 */
  task: string;
  /** 定时任务 ID；派发轮次为 null。 */
  jobId: string | null;
  /** 定时任务名；派发轮次固定为「定时任务派发」。 */
  name: string;
  lastRunAt: number | null;
  lastStatus: OpsScheduledRunStatus | null;
}

export interface OpsStatusResponse {
  hostHealthEnabled: boolean;
  cronEnabled: boolean;
  hosts: OpsHostStatus[];
  offlineEvents: OpsOfflineEvent[];
  certificates: OpsCertificateSummary;
  cronTasks: OpsCronTaskState[];
  scheduledTasks: OpsScheduledTaskState[];
  /** 存储水位（B3）：当前账号 D1 行数估算与 R2 两桶有界 list 计数，短缓存节流。 */
  storage: OpsStorageSummary;
  generatedAt: number;
}

interface DailyAggRow {
  host_id: string;
  samples: number;
  online_samples: number;
  offline_samples: number;
  unknown_samples: number;
  offline_events: number;
  offline_ms: number;
}

interface HealthStateRow {
  host_id: string;
  status: string;
  consecutive_offline: number;
  last_checked_at: number;
}

interface HealthEventRow {
  id: string;
  host_id: string;
  started_at: number;
  ended_at: number | null;
  duration_ms: number;
  samples: number;
  detail: string | null;
  scope: string | null;
}

interface CronStateRow {
  task: string;
  last_run_at: number | null;
  last_status: string | null;
}

interface OfflineCountRow {
  total: number;
  last_checked_at: number | null;
}

interface ScheduledJobStateRow {
  id: string;
  name: string;
  host_ids: string;
  last_run_at: number | null;
  last_status: string | null;
}

function parseScheduledStatus(value: unknown): OpsScheduledRunStatus | null {
  return value === 'ok' || value === 'failed' || value === 'refused'
    || value === 'skipped' || value === 'missing' ? value : null;
}

function parseJobHostIds(value: unknown): string[] {
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase());
  } catch {
    return [];
  }
}

/** 查询当前账号定时任务及其 cron_state 行：scheduled_exec 派发轮次 + 本账号任务的 scheduled:<jobId>。 */
async function queryScheduledTasks(
  env: Pick<Env, 'DB'>, accountId: string, allowedHosts: readonly string[] | null,
): Promise<OpsScheduledTaskState[]> {
  const jobRows = (await env.DB.prepare(
    `SELECT id, name, host_ids, last_run_at, last_status FROM scheduled_jobs
     WHERE account_id = ? ORDER BY updated_at DESC, rowid DESC`,
  ).bind(accountId).all<ScheduledJobStateRow>()).results ?? [];
  const allowed = allowedHosts === null ? null : new Set(allowedHosts.map((id) => id.toLowerCase()));
  const visibleJobs = jobRows.filter((job) => {
    if (!allowed) return true;
    const hostIds = parseJobHostIds(job.host_ids);
    return hostIds.length > 0 && hostIds.every((id) => allowed.has(id));
  });
  const cronRows: CronStateRow[] = [];
  const execRow = await env.DB.prepare(
    "SELECT task, last_run_at, last_status FROM cron_state WHERE task = 'scheduled_exec'",
  ).first<CronStateRow>();
  if (execRow) cronRows.push(execRow);
  for (const chunk of chunks(visibleJobs.map((job) => job.id), 50)) {
    const placeholders = chunk.map(() => '?').join(', ');
    cronRows.push(...(await env.DB.prepare(
      `SELECT task, last_run_at, last_status FROM cron_state WHERE task IN (${placeholders})`,
    ).bind(...chunk.map((id) => `scheduled:${id}`)).all<CronStateRow>()).results);
  }
  const stateByTask = new Map(cronRows.map((row) => [row.task, row]));
  const result: OpsScheduledTaskState[] = [];
  const execState = stateByTask.get('scheduled_exec');
  if (execState) {
    result.push({
      task: 'scheduled_exec',
      jobId: null,
      name: '定时任务派发',
      lastRunAt: asNullableNumber(execState.last_run_at),
      lastStatus: execState.last_status === 'ok' ? 'ok' : execState.last_status === 'failed' ? 'failed' : null,
    });
  }
  for (const job of visibleJobs) {
    const task = `scheduled:${job.id}`;
    const state = stateByTask.get(task);
    result.push({
      task,
      jobId: job.id,
      name: job.name,
      lastRunAt: asNullableNumber(state?.last_run_at ?? job.last_run_at),
      lastStatus: parseScheduledStatus(state?.last_status ?? job.last_status),
    });
  }
  return result;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) result.push(items.slice(offset, offset + size));
  return result;
}

function asNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseStatus(value: unknown): HostHealthStatus {
  return value === 'online' || value === 'offline' || value === 'unknown' ? value : 'unknown';
}

function parseScope(value: unknown): HostStatusScope | null {
  return value === 'target' || value === 'gateway' || value === 'mesh' ? value : null;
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

/** 按账号扫描主机证书（与 N-1 cert 任务同一语义，但不跨账号），返回临期/过期主机集合。 */
function scanCertificates(
  hosts: readonly (StoredHostMetadata & { id: string })[], now: number, warningDays: number,
): OpsCertificateSummary {
  const warningMs = warningDays * 86_400_000;
  const summary: OpsCertificateSummary = {
    checked: 0, expiring: 0, expired: 0, invalid: 0, flagged: [],
    hostCertificates: { checked: 0, expiring: 0, expired: 0, items: [] },
  };
  const flagged = new Set<string>();
  for (const host of hosts) {
    summary.checked += 1;
    for (const certificate of hostCertificates(host)) {
      const info = inspectCertificate(certificate, now, warningMs);
      if (!info) continue;
      if (info.state === 'expired') {
        summary.expired += 1;
        flagged.add(host.id);
      } else if (info.state === 'expiring') {
        summary.expiring += 1;
        flagged.add(host.id);
      } else if (info.state === 'invalid') {
        summary.invalid += 1;
      }
    }
  }
  summary.flagged = hosts
    .filter((host) => flagged.has(host.id))
    .map((host) => ({ id: host.id, name: host.name, group: host.group }));
  return summary;
}

/** 把已落库的主机证书观测整理成运维中心有界展示数据；只保留当前账号可见主机。 */
function summarizeHostCertificates(
  records: readonly StoredHostCertificate[],
  hosts: readonly (StoredHostMetadata & { id: string })[],
  now: number, warningDays: number,
): OpsHostCertificateSummary {
  const warningMs = warningDays * 86_400_000;
  const hostById = new Map(hosts.map((host) => [host.id.toLowerCase(), host]));
  const summary: OpsHostCertificateSummary = { checked: 0, expiring: 0, expired: 0, items: [] };
  for (const record of records) {
    const host = hostById.get(record.hostId.toLowerCase());
    if (!host) continue;
    const validity = inspectStoredHostCertificate(record, now, warningMs);
    if (!validity) continue;
    summary.checked += 1;
    if (validity.state === 'expired') summary.expired += 1;
    else if (validity.state === 'expiring') summary.expiring += 1;
    summary.items.push({
      hostId: host.id,
      hostName: host.name ?? null,
      group: host.group ?? null,
      keyType: record.keyType,
      state: validity.state,
      ...(validity.validBeforeMs !== undefined ? { validBeforeMs: validity.validBeforeMs } : {}),
      ...(validity.daysRemaining !== undefined ? { daysRemaining: validity.daysRemaining } : {}),
      observedAt: record.observedAt,
    });
  }
  summary.items.sort((left, right) => (left.validBeforeMs ?? Number.MAX_SAFE_INTEGER)
    - (right.validBeforeMs ?? Number.MAX_SAFE_INTEGER) || left.hostId.localeCompare(right.hostId));
  return summary;
}

async function queryDailyAggregation(
  env: Pick<Env, 'DB'>, accountId: string, allowedHosts: readonly string[] | null, fromDay: string,
): Promise<DailyAggRow[]> {
  const baseSql = `SELECT host_id,
       COALESCE(SUM(samples), 0) AS samples,
       COALESCE(SUM(online_samples), 0) AS online_samples,
       COALESCE(SUM(offline_samples), 0) AS offline_samples,
       COALESCE(SUM(unknown_samples), 0) AS unknown_samples,
       COALESCE(SUM(offline_events), 0) AS offline_events,
       COALESCE(SUM(offline_ms), 0) AS offline_ms
     FROM host_health_daily WHERE account_id = ? AND day >= ?`;
  const rows: DailyAggRow[] = [];
  if (!allowedHosts) {
    rows.push(...(await env.DB.prepare(`${baseSql} GROUP BY host_id`).bind(accountId, fromDay).all<DailyAggRow>()).results);
    return rows;
  }
  for (const chunk of chunks(allowedHosts, 90)) {
    const placeholders = chunk.map(() => '?').join(', ');
    rows.push(...(await env.DB.prepare(`${baseSql} AND host_id IN (${placeholders}) GROUP BY host_id`)
      .bind(accountId, fromDay, ...chunk).all<DailyAggRow>()).results);
  }
  return rows;
}

async function queryHealthStates(
  env: Pick<Env, 'DB'>, accountId: string, allowedHosts: readonly string[] | null,
): Promise<HealthStateRow[]> {
  const baseSql = `SELECT host_id, status, consecutive_offline, last_checked_at
     FROM host_health_state WHERE account_id = ?`;
  const rows: HealthStateRow[] = [];
  if (!allowedHosts) {
    rows.push(...(await env.DB.prepare(baseSql).bind(accountId).all<HealthStateRow>()).results);
    return rows;
  }
  for (const chunk of chunks(allowedHosts, 90)) {
    const placeholders = chunk.map(() => '?').join(', ');
    rows.push(...(await env.DB.prepare(`${baseSql} AND host_id IN (${placeholders})`).bind(accountId, ...chunk).all<HealthStateRow>()).results);
  }
  return rows;
}

async function queryOfflineEvents(
  env: Pick<Env, 'DB'>, accountId: string, allowedHosts: readonly string[] | null, from: number,
): Promise<HealthEventRow[]> {
  const baseSql = `SELECT id, host_id, started_at, ended_at, duration_ms, samples, detail, scope, updated_at
     FROM host_health_events
     WHERE account_id = ? AND (started_at >= ? OR ended_at IS NULL OR ended_at >= ?)`;
  const rows: HealthEventRow[] = [];
  if (!allowedHosts) {
    rows.push(...(await env.DB.prepare(`${baseSql} ORDER BY started_at DESC LIMIT ?`)
      .bind(accountId, from, from, OPS_OFFLINE_EVENT_LIMIT).all<HealthEventRow>()).results);
    return rows;
  }
  for (const chunk of chunks(allowedHosts, 90)) {
    const placeholders = chunk.map(() => '?').join(', ');
    rows.push(...(await env.DB.prepare(`${baseSql} AND host_id IN (${placeholders}) ORDER BY started_at DESC LIMIT ?`)
      .bind(accountId, from, from, ...chunk, OPS_OFFLINE_EVENT_LIMIT).all<HealthEventRow>()).results);
  }
  return rows;
}

async function queryOfflineCount(
  env: Pick<Env, 'DB'>, accountId: string, allowedHosts: readonly string[] | null,
): Promise<OfflineCountRow | null> {
  const baseSql = `SELECT COUNT(*) AS total, MAX(last_checked_at) AS last_checked_at
     FROM cron_host_status WHERE account_id = ? AND status = 'offline'`;
  if (!allowedHosts) return (await env.DB.prepare(baseSql).bind(accountId).first<OfflineCountRow>()) ?? null;
  // 令牌主机范围最多 200 台：按 90 一批查询后合并计数与最近探测时间。
  let total = 0;
  let lastCheckedAt: number | null = null;
  for (const chunk of chunks(allowedHosts, 90)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const row = await env.DB.prepare(`${baseSql} AND host_id IN (${placeholders})`).bind(accountId, ...chunk).first<OfflineCountRow>();
    total += asNumber(row?.total ?? 0);
    const checkedAt = asNullableNumber(row?.last_checked_at);
    if (checkedAt !== null) lastCheckedAt = lastCheckedAt === null ? checkedAt : Math.max(lastCheckedAt, checkedAt);
  }
  return { total, last_checked_at: lastCheckedAt };
}

function storageRatio(bytes: number, quota: number): number {
  if (!Number.isFinite(bytes) || !Number.isFinite(quota) || quota <= 0) return 0;
  return Math.round((Math.max(0, bytes) / quota) * 10000) / 10000;
}

/** D1 账号内用量估算：逐表有界 COUNT，避免全表扫描；缺失表/未迁移表跳过。 */
async function estimateD1Storage(
  env: Pick<Env, 'DB'>, accountId: string,
): Promise<{ rows: number; estimatedBytes: number; truncated: boolean }> {
  const results = await Promise.all(D1_STORAGE_TABLES.map(async (spec) => {
    try {
      const sql = spec.join
        ? `SELECT COUNT(*) AS rows FROM (SELECT 1 FROM ${spec.join} LIMIT ?)`
        : `SELECT COUNT(*) AS rows FROM (SELECT 1 FROM ${spec.table} WHERE account_id = ? LIMIT ?)`;
      const row = await env.DB.prepare(sql).bind(accountId, OPS_STORAGE_D1_TABLE_ROW_CAP).first<{ rows: number }>();
      const rows = Math.max(0, asNumber(row?.rows ?? 0));
      return { rows, bytes: rows * spec.rowBytes, truncated: rows >= OPS_STORAGE_D1_TABLE_ROW_CAP };
    } catch {
      return null;
    }
  }));
  let rows = 0;
  let estimatedBytes = 0;
  let truncated = false;
  for (const result of results) {
    if (!result) continue;
    rows += result.rows;
    estimatedBytes += result.bytes;
    if (result.truncated) truncated = true;
  }
  return { rows, estimatedBytes, truncated };
}

type R2ListBucket = Pick<Env, 'RECORDINGS' | 'BACKUPS'>[keyof Pick<Env, 'RECORDINGS' | 'BACKUPS'>];

/** R2 当前账号前缀下有界分页计数；只返回计数/字节数，不泄露对象名。 */
async function listBucketUsage(
  bucket: R2ListBucket, prefix: string,
): Promise<{ objects: number; bytes: number; truncated: boolean; unavailable: boolean }> {
  if (!bucket) return { objects: 0, bytes: 0, truncated: false, unavailable: false };
  let objects = 0;
  let bytes = 0;
  let cursor: string | undefined;
  let truncated = false;
  try {
    for (let pageIndex = 0; pageIndex < OPS_STORAGE_R2_MAX_PAGES; pageIndex += 1) {
      const page = await bucket.list({
        prefix,
        limit: OPS_STORAGE_R2_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
      for (const object of page.objects ?? []) {
        objects += 1;
        bytes += Math.max(0, asNumber(object.size));
      }
      if (!page.truncated) {
        truncated = false;
        break;
      }
      truncated = true;
      if (!page.cursor) break;
      cursor = page.cursor;
    }
  } catch {
    return { objects: 0, bytes: 0, truncated: false, unavailable: true };
  }
  return { objects, bytes, truncated, unavailable: false };
}

function pruneStorageCache(now: number): void {
  if (storageCache.size <= 256) return;
  for (const [key, entry] of storageCache) {
    if (now - entry.measuredAt >= OPS_STORAGE_CACHE_MS) storageCache.delete(key);
  }
  while (storageCache.size > 512) {
    const oldest = storageCache.keys().next().value;
    if (oldest === undefined) break;
    storageCache.delete(oldest);
  }
}

/**
 * 读取存储水位（B3）：当前账号 D1 估算 + RECORDINGS/BACKUPS 桶当前账号前缀有界 list 计数。
 * 结果按账号在进程内短缓存 OPS_STORAGE_CACHE_MS（多实例不要求强一致），不写 D1、不调用 DO。
 */
export async function loadOpsStorage(
  env: Pick<Env, 'DB' | 'RECORDINGS' | 'BACKUPS'>, accountId: string, now = Date.now(),
): Promise<OpsStorageSummary> {
  const cached = storageCache.get(accountId);
  if (cached && now >= cached.measuredAt && now - cached.measuredAt < OPS_STORAGE_CACHE_MS) {
    return { ...cached.value, cached: true };
  }
  const [d1, recordings, backups] = await Promise.all([
    estimateD1Storage(env, accountId),
    listBucketUsage(env.RECORDINGS, `recordings/${accountId}/`),
    listBucketUsage(env.BACKUPS, `backups/${accountId}/`),
  ]);
  const d1Ratio = storageRatio(d1.estimatedBytes, OPS_STORAGE_D1_QUOTA_BYTES);
  const r2Bytes = recordings.bytes + backups.bytes;
  const r2Truncated = recordings.truncated || backups.truncated;
  const r2Ratio = storageRatio(r2Bytes, OPS_STORAGE_R2_QUOTA_BYTES);
  const summary: OpsStorageSummary = {
    d1: {
      approximate: true,
      truncated: d1.truncated,
      rows: d1.rows,
      estimatedBytes: d1.estimatedBytes,
      quotaBytes: OPS_STORAGE_D1_QUOTA_BYTES,
      ratio: d1Ratio,
      warning: d1.estimatedBytes >= OPS_STORAGE_D1_QUOTA_BYTES * OPS_STORAGE_WARN_RATIO,
    },
    r2: {
      objects: recordings.objects + backups.objects,
      bytes: r2Bytes,
      truncated: r2Truncated,
      quotaBytes: OPS_STORAGE_R2_QUOTA_BYTES,
      ratio: r2Ratio,
      warning: r2Bytes >= OPS_STORAGE_R2_QUOTA_BYTES * OPS_STORAGE_WARN_RATIO,
      buckets: [
        { bucket: 'RECORDINGS', configured: Boolean(env.RECORDINGS), ...recordings },
        { bucket: 'BACKUPS', configured: Boolean(env.BACKUPS), ...backups },
      ],
    },
    warningRatio: OPS_STORAGE_WARN_RATIO,
    cached: false,
    cacheTtlMs: OPS_STORAGE_CACHE_MS,
    measuredAt: now,
  };
  storageCache.set(accountId, { measuredAt: now, value: summary });
  pruneStorageCache(now);
  return summary;
}

/** 组装运维状态中心数据；不写 D1、不发起网络请求。 */
export async function loadOpsStatus(
  env: Env, accountId: string, allowedHosts: readonly string[] | null = null, now = Date.now(),
): Promise<OpsStatusResponse> {
  const config = hostHealthConfigFromEnv(env);
  const hosts = await listHostMetadata(env, accountId, allowedHosts, { syncIndex: false });
  const from = now - OPS_HEALTH_WINDOW_MS;
  const fromDay = dayKey(from);

  const [dailyRows, stateRows, eventRows, cronStateRows, offlineCountRow, scheduledTasks, hostCertificateRecords, storage] = await Promise.all([
    queryDailyAggregation(env, accountId, allowedHosts, fromDay),
    queryHealthStates(env, accountId, allowedHosts),
    queryOfflineEvents(env, accountId, allowedHosts, from),
    env.DB.prepare('SELECT task, last_run_at, last_status FROM cron_state WHERE task IN (?, ?, ?, ?)')
      .bind(...CRON_TASKS).all<CronStateRow>(),
    queryOfflineCount(env, accountId, allowedHosts),
    queryScheduledTasks(env, accountId, allowedHosts),
    listHostCertificateRecords(env, accountId, allowedHosts).catch(() => []),
    loadOpsStorage(env, accountId, now),
  ]);
  // 分批查询可能超过单批 LIMIT：合并后统一按开始时间倒序截断。
  eventRows.sort((left, right) => asNumber(right.started_at) - asNumber(left.started_at));
  eventRows.length = Math.min(eventRows.length, OPS_OFFLINE_EVENT_LIMIT);

  const dailyByHost = new Map<string, DailyAggRow>();
  for (const row of dailyRows) dailyByHost.set(row.host_id, row);
  const stateByHost = new Map<string, HealthStateRow>();
  for (const row of stateRows) stateByHost.set(row.host_id, row);
  const hostNameById = new Map(hosts.map((host) => [host.id, host.name]));

  const hostStatuses: OpsHostStatus[] = hosts.map((host) => {
    const daily = dailyByHost.get(host.id);
    const state = stateByHost.get(host.id);
    return {
      id: host.id,
      name: host.name,
      group: host.group,
      onlineRate: daily ? onlineRate(asNumber(daily.online_samples), asNumber(daily.offline_samples)) : null,
      samples: daily ? asNumber(daily.samples) : 0,
      offlineEvents: daily ? asNumber(daily.offline_events) : 0,
      offlineDurationMs: daily ? asNumber(daily.offline_ms) : 0,
      status: state ? parseStatus(state.status) : 'unknown',
      lastCheckedAt: state ? asNumber(state.last_checked_at) : 0,
    };
  });

  const offlineEvents: OpsOfflineEvent[] = eventRows.map((row) => {
    const ongoing = row.ended_at === null;
    const durationMs = ongoing
      ? Math.max(0, now - asNumber(row.started_at))
      : Math.max(0, (asNullableNumber(row.ended_at) ?? asNumber(row.started_at)) - asNumber(row.started_at));
    return {
      id: row.id,
      hostId: row.host_id,
      hostName: hostNameById.get(row.host_id) ?? null,
      startedAt: asNumber(row.started_at),
      endedAt: asNullableNumber(row.ended_at),
      durationMs,
      ongoing,
      samples: asNumber(row.samples),
      ...(row.detail ? { detail: row.detail } : {}),
      ...(parseScope(row.scope) ? { scope: parseScope(row.scope)! } : {}),
    };
  });

  const warningDays = intEnv(env.CRON_CERT_WARNING_DAYS, OPS_CRON_CERT_WARNING_DAYS_DEFAULT, 1, 365);
  const certificates = scanCertificates(hosts, now, warningDays);
  certificates.hostCertificates = summarizeHostCertificates(hostCertificateRecords, hosts, now, warningDays);

  const offlineTotal = asNumber(offlineCountRow?.total ?? 0);
  const offlineCheckedAt = asNullableNumber(offlineCountRow?.last_checked_at);
  const cronStateByTask = new Map(cronStateRows.results.map((row) => [row.task, row]));
  const cronTasks: OpsCronTaskState[] = CRON_TASKS.map((task) => {
    const state = cronStateByTask.get(task);
    const entry: OpsCronTaskState = {
      task,
      lastRunAt: state ? asNullableNumber(state.last_run_at) : null,
      lastStatus: state && state.last_status === 'failed' ? 'failed'
        : state && state.last_status === 'ok' ? 'ok' : null,
    };
    if (task === 'offline') {
      entry.counts = {
        offline: offlineTotal,
        ...(offlineCheckedAt !== null ? { offlineCheckedAt } : {}),
      };
    } else if (task === 'cert') {
      entry.counts = {
        certChecked: certificates.checked,
        certExpiring: certificates.expiring,
        certExpired: certificates.expired,
        hostCertChecked: certificates.hostCertificates.checked,
        hostCertExpiring: certificates.hostCertificates.expiring,
        hostCertExpired: certificates.hostCertificates.expired,
      };
    }
    return entry;
  });

  return {
    hostHealthEnabled: config.enabled,
    cronEnabled: cronEnabled(env),
    hosts: hostStatuses,
    offlineEvents,
    certificates,
    cronTasks,
    scheduledTasks,
    storage,
    generatedAt: now,
  };
}

/**
 * GET /api/ops/status：只读运维状态汇总。仅接受 GET；
 * CLI 令牌需要 read 动作，且按令牌允许的主机范围收窄结果。
 */
export async function opsStatusRoute(
  request: Request, env: Env, accountId: string, cliToken?: CliTokenContext,
): Promise<Response> {
  if (request.method !== 'GET') throw new APIError('不支持此请求方法。', 405);
  assertCliTokenAction(cliToken, 'read');
  const status = await loadOpsStatus(env, accountId, cliToken?.hostIds ?? null);
  return json(status);
}
