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

/** 组装运维状态中心数据；不写 D1、不发起网络请求。 */
export async function loadOpsStatus(
  env: Env, accountId: string, allowedHosts: readonly string[] | null = null, now = Date.now(),
): Promise<OpsStatusResponse> {
  const config = hostHealthConfigFromEnv(env);
  const hosts = await listHostMetadata(env, accountId, allowedHosts, { syncIndex: false });
  const from = now - OPS_HEALTH_WINDOW_MS;
  const fromDay = dayKey(from);

  const [dailyRows, stateRows, eventRows, cronStateRows, offlineCountRow, scheduledTasks, hostCertificateRecords] = await Promise.all([
    queryDailyAggregation(env, accountId, allowedHosts, fromDay),
    queryHealthStates(env, accountId, allowedHosts),
    queryOfflineEvents(env, accountId, allowedHosts, from),
    env.DB.prepare('SELECT task, last_run_at, last_status FROM cron_state WHERE task IN (?, ?, ?, ?)')
      .bind(...CRON_TASKS).all<CronStateRow>(),
    queryOfflineCount(env, accountId, allowedHosts),
    queryScheduledTasks(env, accountId, allowedHosts),
    listHostCertificateRecords(env, accountId, allowedHosts).catch(() => []),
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
