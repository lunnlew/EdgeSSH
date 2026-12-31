/**
 * 批量执行历史持久化（C2）：每次批量执行在 D1 落一条任务摘要（batch_jobs）与每主机一行
 * 结果（batch_job_hosts），供网页「历史」标签、分页查询与审计复核使用。
 *
 * - 与 recordAuditBatch 同路径：结果校验后单次 D1 batch 聚合写入（按 40 条分批，
 *   不超过 50 子请求/调用），失败只记录服务端日志，不破坏主操作；
 * - 每主机输出仅保存截断后的摘要（每流 ≤ 32 KiB，合计 ≤ 现有 64/256 KiB 输出上限），
 *   完整输出只在当次响应内存中返回；
 * - 保留期 BATCH_HISTORY_RETENTION_DAYS（默认 30 天）写入 expires_at；
 *   列表/详情读取与写入路径均按有界删除清理过期任务，不引入全量 DELETE。
 */
import type { Env } from '../types.ts';
import type { BatchExecResponse, BatchHostResult, BatchSkippedStep, BatchStepResult } from '../shared/batch-contracts.ts';
import { logObservabilityEvent } from '../observability/log.ts';
import { APIError } from './http.ts';
import { csvCell } from './audit-csv.ts';
import { cliTokenAllowsHost, type CliTokenContext } from './cli-tokens.ts';

export const BATCH_HISTORY_DEFAULT_RETENTION_DAYS = 30;
export const BATCH_HISTORY_MIN_RETENTION_DAYS = 1;
export const BATCH_HISTORY_MAX_RETENTION_DAYS = 365;
/** 每主机输出摘要的单流字节上限：合计 64 KiB，等于执行期默认输出上限，低于 256 KiB 硬上限。 */
export const BATCH_HISTORY_OUTPUT_BYTES = 32 * 1024;
export const BATCH_HISTORY_LIST_DEFAULT_LIMIT = 20;
export const BATCH_HISTORY_LIST_MAX_LIMIT = 50;
export const BATCH_HISTORY_MAX_OFFSET = 10_000;
/** 一次读取触发的过期任务有界清理数量（每任务两行 DELETE 按 25 个 id 分批）。 */
export const BATCH_HISTORY_PURGE_LIMIT = 50;
/** 单次 D1 batch 写入的语句数上限：1 条任务行 + ≤20 条主机行远低于该值。 */
export const BATCH_HISTORY_WRITE_CHUNK = 40;
/** 批量历史 CSV 导出单次最多导出的任务行数（按创建时间倒序，与列表同口径）。 */
export const BATCH_HISTORY_EXPORT_LIMIT = 1000;
/** 定时任务详情展示的最近运行条数与 7 天成功率统计窗口。 */
export const SCHEDULED_RUN_RECENT_LIMIT = 10;
export const SCHEDULED_RUN_STATS_WINDOW_MS = 7 * 86_400_000;
const COMMAND_NAME_MAX_CHARS = 200;
export const BATCH_HISTORY_TRUNCATION_MARKER = '…[输出已截断]';
const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();

export type BatchHistoryEnv = Pick<Env, 'DB'> & Partial<Pick<Env, 'BATCH_HISTORY_RETENTION_DAYS'>>;

/** 解析 BATCH_HISTORY_RETENTION_DAYS（1–365 的整数，默认 30）；缺省或非法值回退默认。 */
export function batchHistoryRetentionDays(env: Pick<Env, 'BATCH_HISTORY_RETENTION_DAYS'>): number {
  const raw = env.BATCH_HISTORY_RETENTION_DAYS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return BATCH_HISTORY_DEFAULT_RETENTION_DAYS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)
    || value < BATCH_HISTORY_MIN_RETENTION_DAYS
    || value > BATCH_HISTORY_MAX_RETENTION_DAYS) {
    return BATCH_HISTORY_DEFAULT_RETENTION_DAYS;
  }
  return value;
}

function codeUnitBytes(unit: number): number {
  if (unit < 0x80) return 1;
  if (unit < 0x800) return 2;
  if (unit >= 0xd800 && unit <= 0xdbff) return 4;
  if (unit >= 0xdc00 && unit <= 0xdfff) return 0;
  return 3;
}

/** 按 UTF-8 字节截断长输出并附加标记，保证不拆散多字节字符与代理对。 */
export function truncateHistoryOutput(text: string, maxBytes = BATCH_HISTORY_OUTPUT_BYTES): string {
  if (maxBytes <= 0) return '';
  const total = encoder.encode(text).length;
  if (total <= maxBytes) return text;
  let bytes = 0;
  let cut = text.length;
  for (let index = 0; index < text.length; index++) {
    const size = codeUnitBytes(text.charCodeAt(index));
    if (size > 0 && bytes + size > maxBytes) { cut = index; break; }
    bytes += size;
  }
  return `${text.slice(0, cut)}${BATCH_HISTORY_TRUNCATION_MARKER}`;
}

/** 单行摘要文本：去掉控制字符与换行，限制长度，避免命令内容多行刷屏。 */
function sanitizeCommandName(text: string): string {
  const singleLine = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return singleLine.slice(0, COMMAND_NAME_MAX_CHARS);
}

function parseSkipped(value: unknown): BatchSkippedStep[] {
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is BatchSkippedStep =>
      Boolean(item) && typeof item === 'object' && !Array.isArray(item)
      && typeof (item as BatchSkippedStep).id === 'string');
  } catch {
    return [];
  }
}

function scanStepsTruncated(steps: readonly BatchStepResult[]): boolean {
  for (const step of steps) {
    if (step.truncated === true || scanStepsTruncated(step.children ?? [])) return true;
  }
  return false;
}

export interface BatchJobHistoryEntry {
  jobId: string;
  source: string;
  commandName: string;
  /** 定时任务来源 ID：定时任务运行（含手动立即执行）非空；手动批量执行与旧行均为 null。 */
  scheduledJobId: string | null;
  hostCount: number;
  okCount: number;
  failedCount: number;
  skippedCount: number;
  timedOut: boolean;
  durationMs: number;
  createdAt: number;
  expiresAt: number;
}

export interface BatchJobHostRecord {
  hostId: string;
  name: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  error: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  skipped: BatchSkippedStep[];
  timedOut: boolean;
}

export interface BatchJobDetail {
  job: BatchJobHistoryEntry;
  hosts: BatchJobHostRecord[];
}

interface BatchJobRow {
  id: string;
  source: string;
  command_name: string;
  scheduled_job_id: string | null;
  host_count: number;
  ok_count: number;
  failed_count: number;
  skipped_count: number;
  timed_out: number;
  duration_ms: number;
  created_at: number;
  expires_at: number;
}

interface BatchJobHostRow {
  host_id: string;
  host_name: string;
  ok: number;
  exit_code: number | null;
  duration_ms: number;
  error: string | null;
  stdout: string | null;
  stderr: string | null;
  truncated: number;
  skipped: string | null;
  timed_out: number;
}

export interface BatchJobPersistInput {
  jobId: string;
  accountId: string;
  source: string;
  commandName: string;
  /** 定时任务运行传入任务 ID；手动批量执行不传（落库为 NULL）。 */
  scheduledJobId?: string | null;
  response: BatchExecResponse;
  retentionDays: number;
  now?: number;
}

function jobRowToEntry(row: BatchJobRow): BatchJobHistoryEntry {
  return {
    jobId: row.id,
    source: row.source,
    commandName: row.command_name,
    scheduledJobId: row.scheduled_job_id ?? null,
    hostCount: Number(row.host_count),
    okCount: Number(row.ok_count),
    failedCount: Number(row.failed_count),
    skippedCount: Number(row.skipped_count),
    timedOut: Number(row.timed_out) === 1,
    durationMs: Number(row.duration_ms),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
  };
}

function hostRowToRecord(row: BatchJobHostRow): BatchJobHostRecord {
  return {
    hostId: row.host_id,
    name: row.host_name,
    ok: Number(row.ok) === 1,
    exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
    durationMs: Number(row.duration_ms),
    error: row.error ?? null,
    stdout: row.stdout ?? '',
    stderr: row.stderr ?? '',
    truncated: Number(row.truncated) === 1,
    skipped: parseSkipped(row.skipped),
    timedOut: Number(row.timed_out) === 1,
  };
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

/**
 * 结果校验后落库：任务摘要 + 每主机行，单次 D1 batch 聚合写入（按 BATCH_HISTORY_WRITE_CHUNK
 * 分批）。失败只记录服务端日志，不破坏已完成的批量执行。
 */
export async function persistBatchJobHistory(env: BatchHistoryEnv, input: BatchJobPersistInput): Promise<void> {
  const now = input.now ?? Date.now();
  const expiresAt = now + input.retentionDays * 86_400_000;
  const okCount = input.response.results.filter((result) => result.ok).length;
  const timedOut = input.response.timedOut || input.response.results.some((result) => result.timedOut === true);
  try {
    const statements = [
      env.DB.prepare(
        `INSERT INTO batch_jobs(id, account_id, source, command_name, scheduled_job_id, host_count, ok_count,
           failed_count, skipped_count, timed_out, duration_ms, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        input.jobId,
        input.accountId,
        input.source,
        sanitizeCommandName(input.commandName),
        input.scheduledJobId ?? null,
        input.response.results.length,
        okCount,
        input.response.results.length - okCount,
        input.response.results.reduce((sum, result) => sum + result.skipped.length, 0),
        timedOut ? 1 : 0,
        input.response.durationMs,
        now,
        expiresAt,
      ),
    ];
    for (const result of input.response.results) {
      const storedStdout = truncateHistoryOutput(result.stdout);
      const storedStderr = truncateHistoryOutput(result.stderr);
      const truncated = storedStdout !== result.stdout || storedStderr !== result.stderr
        || scanStepsTruncated(result.steps);
      statements.push(env.DB.prepare(
        `INSERT INTO batch_job_hosts(job_id, account_id, host_id, host_name, ok, exit_code, duration_ms,
           error, stdout, stderr, truncated, skipped, timed_out, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        input.jobId,
        input.accountId,
        result.hostId,
        sanitizeCommandName(result.name),
        result.ok ? 1 : 0,
        result.exitCode,
        result.durationMs,
        result.error ? sanitizeCommandName(result.error) : null,
        storedStdout,
        storedStderr,
        truncated ? 1 : 0,
        result.skipped.length > 0 ? JSON.stringify(result.skipped) : null,
        result.timedOut ? 1 : 0,
        now,
      ));
    }
    if (typeof env.DB.batch === 'function') {
      for (const chunk of chunks(statements, BATCH_HISTORY_WRITE_CHUNK)) await env.DB.batch(chunk);
    } else {
      for (const statement of statements) await statement.run();
    }
  } catch {
    logObservabilityEvent({
      event: 'batch_history.write_failed',
      level: 'error',
      stage: 'batch_history',
      operation: 'persist',
      errorKind: 'storage',
      errorCode: 'batch_history_write_failed',
      retryable: true,
    });
  }
}

/** 有界清理过期任务（含每主机行）：单次最多 BATCH_HISTORY_PURGE_LIMIT 条，避免大事务。 */
export async function purgeExpiredBatchJobs(env: BatchHistoryEnv, now = Date.now(), accountId?: string): Promise<number> {
  const where = accountId ? 'WHERE expires_at <= ? AND account_id = ?' : 'WHERE expires_at <= ?';
  const binds: Array<string | number> = accountId ? [now, accountId] : [now];
  let expired: Array<{ id: string }>;
  try {
    expired = (await env.DB.prepare(
      `SELECT id FROM batch_jobs ${where} ORDER BY expires_at ASC LIMIT ${BATCH_HISTORY_PURGE_LIMIT}`,
    ).bind(...binds).all<{ id: string }>()).results ?? [];
  } catch {
    return 0;
  }
  if (expired.length === 0) return 0;
  let purged = 0;
  for (const chunk of chunks(expired, 25)) {
    const ids = chunk.map((row) => row.id);
    const placeholders = ids.map(() => '?').join(', ');
    try {
      if (typeof env.DB.batch === 'function') {
        await env.DB.batch([
          env.DB.prepare(`DELETE FROM batch_job_hosts WHERE job_id IN (${placeholders})`).bind(...ids),
          env.DB.prepare(`DELETE FROM batch_jobs WHERE id IN (${placeholders})`).bind(...ids),
        ]);
      } else {
        await env.DB.prepare(`DELETE FROM batch_job_hosts WHERE job_id IN (${placeholders})`).bind(...ids).run();
        await env.DB.prepare(`DELETE FROM batch_jobs WHERE id IN (${placeholders})`).bind(...ids).run();
      }
      purged += ids.length;
    } catch {
      // 单批清理失败不阻塞其余分批；下次读取会重试。
    }
  }
  return purged;
}

function scopeFilter(cliToken: CliTokenContext | undefined): { clause: string; binds: string[] } {
  if (!cliToken || cliToken.hostIds === null) return { clause: '', binds: [] };
  const hostIds = [...cliToken.hostIds];
  if (hostIds.length === 0) {
    // 空范围令牌按语义不可见任何主机数据。
    return { clause: ' AND 1 = 0', binds: [] };
  }
  const placeholders = hostIds.map(() => '?').join(', ');
  return {
    clause: ` AND NOT EXISTS (
      SELECT 1 FROM batch_job_hosts h WHERE h.job_id = j.id AND h.host_id NOT IN (${placeholders})
    )`,
    binds: hostIds,
  };
}

export interface BatchHistoryPage {
  jobs: BatchJobHistoryEntry[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
}

export interface BatchHistoryReadOptions {
  /** 默认 true；只读调用（如 MCP）可关闭过期清理，保证读取路径不写 D1。 */
  purgeExpired?: boolean;
}

/** 分页列出保留窗口内的任务摘要；CLI 令牌按主机范围过滤（包含范围外主机的任务不出现）。 */
export async function queryBatchJobHistory(
  env: BatchHistoryEnv, accountId: string,
  pagination: { limit: number; offset: number },
  cliToken?: CliTokenContext,
  options: BatchHistoryReadOptions = {},
): Promise<BatchHistoryPage> {
  const now = Date.now();
  if (options.purgeExpired !== false) await purgeExpiredBatchJobs(env, now, accountId);
  const scope = scopeFilter(cliToken);
  const where = `WHERE j.account_id = ? AND j.expires_at > ?${scope.clause}`;
  const listBinds: Array<string | number> = [accountId, now, ...scope.binds];
  const rows = (await env.DB.prepare(
    `SELECT j.id, j.source, j.command_name, j.scheduled_job_id, j.host_count, j.ok_count, j.failed_count,
            j.skipped_count, j.timed_out, j.duration_ms, j.created_at, j.expires_at
     FROM batch_jobs j ${where}
     ORDER BY j.created_at DESC, j.rowid DESC LIMIT ? OFFSET ?`,
  ).bind(...listBinds, pagination.limit, pagination.offset).all<BatchJobRow>()).results ?? [];
  const countRow = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM batch_jobs j ${where}`,
  ).bind(...listBinds).first<{ total: number }>();
  const jobs = rows.map(jobRowToEntry);
  const total = Number(countRow?.total ?? 0);
  const nextOffset = pagination.offset + jobs.length < total ? pagination.offset + jobs.length : null;
  return { jobs, total, limit: pagination.limit, offset: pagination.offset, hasMore: nextOffset !== null, nextOffset };
}

/**
 * 单任务详情：跨账号 / 未知 / 过期返回 404；CLI 令牌范围内存在越权主机时返回 403
 * （与录制访问语义一致：范围令牌不可见任何包含范围外主机的任务）。
 */
export async function getBatchJobDetail(
  env: BatchHistoryEnv, accountId: string, jobId: string, cliToken?: CliTokenContext,
  options: BatchHistoryReadOptions = {},
): Promise<BatchJobDetail> {
  if (!JOB_ID_PATTERN.test(jobId)) throw new APIError('批量任务不存在。', 404);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT id, source, command_name, scheduled_job_id, host_count, ok_count, failed_count,
            skipped_count, timed_out, duration_ms, created_at, expires_at
     FROM batch_jobs WHERE id = ? AND account_id = ?`,
  ).bind(jobId, accountId).first<BatchJobRow>();
  if (!row) throw new APIError('批量任务不存在。', 404);
  if (Number(row.expires_at) <= now) {
    if (options.purgeExpired !== false) await purgeExpiredBatchJobs(env, now, accountId);
    throw new APIError('批量任务不存在或已过期。', 404);
  }
  const hostRows = (await env.DB.prepare(
    `SELECT host_id, host_name, ok, exit_code, duration_ms, error, stdout, stderr,
            truncated, skipped, timed_out
     FROM batch_job_hosts WHERE job_id = ? AND account_id = ? ORDER BY rowid`,
  ).bind(jobId, accountId).all<BatchJobHostRow>()).results ?? [];
  const hosts = hostRows.map(hostRowToRecord);
  if (cliToken && cliToken.hostIds !== null && hosts.some((host) => !cliTokenAllowsHost(cliToken, host.hostId))) {
    throw new APIError('CLI 令牌无权访问此批量任务。', 403);
  }
  return { job: jobRowToEntry(row), hosts };
}

/** 批量历史 CSV 表头（B6，与 audit-csv 相同的 CRLF 行尾与单元格转义/公式注入防护）。 */
export const BATCH_HISTORY_CSV_HEADER = [
  'jobId', 'createdAt', 'source', 'commandName', 'scheduledJobId', 'hostCount', 'okCount',
  'failedCount', 'skippedCount', 'timedOut', 'durationMs', 'expiresAt',
] as const;

/** 序列化批量历史为 CSV：复用 csvCell 的 RFC 4180 转义与公式注入前置单引号防护。 */
export function batchHistoryCsv(entries: readonly BatchJobHistoryEntry[]): string {
  const lines = [BATCH_HISTORY_CSV_HEADER.join(',')];
  for (const entry of entries) {
    lines.push([
      csvCell(entry.jobId),
      csvCell(entry.createdAt),
      csvCell(entry.source),
      csvCell(entry.commandName),
      csvCell(entry.scheduledJobId),
      csvCell(entry.hostCount),
      csvCell(entry.okCount),
      csvCell(entry.failedCount),
      csvCell(entry.skippedCount),
      csvCell(entry.timedOut ? 'true' : 'false'),
      csvCell(entry.durationMs),
      csvCell(entry.expiresAt),
    ].join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * 导出保留窗口内的批量历史（B6）：按账号过滤，CLI 令牌按主机范围过滤，
 * 最多导出 BATCH_HISTORY_EXPORT_LIMIT 条（创建时间倒序）。
 */
export async function queryBatchJobHistoryForExport(
  env: BatchHistoryEnv, accountId: string, cliToken?: CliTokenContext,
  options: BatchHistoryReadOptions = {},
): Promise<BatchJobHistoryEntry[]> {
  const now = Date.now();
  if (options.purgeExpired !== false) await purgeExpiredBatchJobs(env, now, accountId);
  const scope = scopeFilter(cliToken);
  const where = `WHERE j.account_id = ? AND j.expires_at > ?${scope.clause}`;
  const rows = (await env.DB.prepare(
    `SELECT j.id, j.source, j.command_name, j.scheduled_job_id, j.host_count, j.ok_count, j.failed_count,
            j.skipped_count, j.timed_out, j.duration_ms, j.created_at, j.expires_at
     FROM batch_jobs j ${where}
     ORDER BY j.created_at DESC, j.rowid DESC LIMIT ?`,
  ).bind(accountId, now, ...scope.binds, BATCH_HISTORY_EXPORT_LIMIT).all<BatchJobRow>()).results ?? [];
  return rows.map(jobRowToEntry);
}

export type ScheduledRunStatus = 'ok' | 'failed' | 'refused';

/** 定时任务单次运行摘要（来自 batch_jobs；refused 来自 scheduled_jobs 最近状态）。 */
export interface ScheduledRunRecord {
  jobId: string | null;
  at: number;
  status: ScheduledRunStatus;
  total: number;
  ok: number;
  failed: number;
  skipped: number;
  durationMs: number;
  error?: string;
}

export interface ScheduledJobStats7d {
  ok: number;
  failed: number;
  refused: number;
  total: number;
  /** 0–100；仅按 ok/(ok+failed) 计算，refused 不入分母；没有 ok/failed 时为 null。 */
  successRate: number | null;
}

export interface ScheduledJobRunStats {
  recentRuns: ScheduledRunRecord[];
  stats7d: ScheduledJobStats7d;
}

export interface ScheduledJobRunStatsOptions {
  now?: number;
  /**
   * 最近一次 refused 运行（scheduled_jobs.last_status='refused' 时由调用方传入）：
   * refused 不产生 batch_jobs 行，仅将最近一次 refused 并入近 10 次与 7 天计数。
   */
  latestRefused?: { at: number; error?: string | null } | null;
}

/**
 * 定时任务运行历史聚合（Q4）：近 10 次运行 + 7 天成功率/计数，
 * 仅统计当前账号、未过期的 batch_jobs 行（scheduled_job_id = 任务 ID）。
 */
export async function queryScheduledJobRunStats(
  env: BatchHistoryEnv, accountId: string, scheduledJobId: string,
  options: ScheduledJobRunStatsOptions = {},
): Promise<ScheduledJobRunStats> {
  const now = options.now ?? Date.now();
  const since = now - SCHEDULED_RUN_STATS_WINDOW_MS;
  const rows = (await env.DB.prepare(
    `SELECT id, source, command_name, scheduled_job_id, host_count, ok_count, failed_count,
            skipped_count, timed_out, duration_ms, created_at, expires_at
     FROM batch_jobs
     WHERE account_id = ? AND scheduled_job_id = ? AND expires_at > ?
     ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  ).bind(accountId, scheduledJobId, now, SCHEDULED_RUN_RECENT_LIMIT).all<BatchJobRow>()).results ?? [];
  const windowRow = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN failed_count = 0 AND timed_out = 0 THEN 1 ELSE 0 END), 0) AS ok_count,
            COALESCE(SUM(CASE WHEN failed_count = 0 AND timed_out = 0 THEN 0 ELSE 1 END), 0) AS failed_count
     FROM batch_jobs
     WHERE account_id = ? AND scheduled_job_id = ? AND created_at >= ? AND expires_at > ?`,
  ).bind(accountId, scheduledJobId, since, now).first<{ total: number; ok_count: number; failed_count: number }>();

  const recentRuns: ScheduledRunRecord[] = rows.map((row) => {
    const failed = Number(row.failed_count) > 0 || Number(row.timed_out) === 1;
    return {
      jobId: row.id,
      at: Number(row.created_at),
      status: failed ? 'failed' : 'ok',
      total: Number(row.host_count),
      ok: Number(row.ok_count),
      failed: Number(row.failed_count),
      skipped: Number(row.skipped_count),
      durationMs: Number(row.duration_ms),
    };
  });
  const refused = options.latestRefused;
  if (refused && Number.isFinite(refused.at)) {
    recentRuns.unshift({
      jobId: null,
      at: refused.at,
      status: 'refused',
      total: 0,
      ok: 0,
      failed: 0,
      skipped: 0,
      durationMs: 0,
      ...(refused.error ? { error: refused.error } : {}),
    });
    recentRuns.length = Math.min(recentRuns.length, SCHEDULED_RUN_RECENT_LIMIT);
  }
  const ok = Number(windowRow?.ok_count ?? 0);
  const failed = Number(windowRow?.failed_count ?? 0);
  const refused7d = refused && Number.isFinite(refused.at) && refused.at >= since ? 1 : 0;
  const decided = ok + failed;
  return {
    recentRuns,
    stats7d: {
      ok,
      failed,
      refused: refused7d,
      total: decided + refused7d,
      successRate: decided > 0 ? Math.round((ok / decided) * 100) : null,
    },
  };
}

/** 解析 /api/batch/history 分页参数：limit 1..50（默认 20），offset 0..10000。 */
export function parseBatchHistoryPagination(params: URLSearchParams): { limit: number; offset: number } {
  const limitRaw = params.get('limit');
  let limit = BATCH_HISTORY_LIST_DEFAULT_LIMIT;
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) {
      throw new APIError(`limit 必须为 1 到 ${BATCH_HISTORY_LIST_MAX_LIMIT} 的整数。`, 400);
    }
    limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > BATCH_HISTORY_LIST_MAX_LIMIT) {
      throw new APIError(`limit 必须为 1 到 ${BATCH_HISTORY_LIST_MAX_LIMIT} 的整数。`, 400);
    }
  }
  const offsetRaw = params.get('offset');
  let offset = 0;
  if (offsetRaw !== null) {
    if (!/^\d+$/.test(offsetRaw)) throw new APIError('offset 必须为非负整数。', 400);
    offset = Number(offsetRaw);
    if (!Number.isSafeInteger(offset) || offset > BATCH_HISTORY_MAX_OFFSET) {
      throw new APIError('offset 必须为非负整数。', 400);
    }
  }
  return { limit, offset };
}
