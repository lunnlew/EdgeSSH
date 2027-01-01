/**
 * 定时批量执行调度 Durable Object（C3，SQLite 后端）：
 * - Free 套餐 Workers Cron Trigger 的 CPU 上限为 10ms，不能内联执行批量 SSH（fan-out 多主机）；
 *   因此 Cron Trigger 每 5 分钟只做「读 due 任务并投递到本 DO」的轻量工作，
 *   实际批量执行在本 DO 的 alarm 内完成（DO 每请求 CPU 30s、alarm 墙钟 15min，Free 下可用）；
 * - /trigger 把待运行请求写入 DO 存储（按 jobId 去重）并安排 alarm；alarm 执行前用条件 UPDATE
 *   认领任务（推进 next_run_at），幂等防止 cron 重复派发；
 * - alarm() 每轮最多执行 1 个运行请求（批量总超时上限 600s < alarm 墙钟 15min），余下请求重新
 *   安排 alarm；派发失败有限次重试后丢弃，不影响其他任务；
 * - 执行内核复用 src/accounts/batch.ts 的来源解析 / 主机解析 / DO 响应校验与
 *   src/backend/batch-exec.ts 的编排：经 SSH_SESSIONS DO 的 /batch-exec 内部入口执行；
 * - 危险命令在定时场景默认拒绝（无在线用户，不能二次确认）：仅创建/编辑时显式确认过的
 *   （dangerous_confirmed=1）任务放行；拒绝路径写审计并标记 last_status='refused'；
 * - 结果复用 C2 的 batch_jobs/batch_job_hosts（经 last_job_id 关联，网页历史页可回溯），
 *   运行状态写 scheduled_jobs 与 cron_state（task = 'scheduled:<jobId>'，含 last_status/last_summary）；
 * - 失败按固定间隔有限次重试（重试耗尽后等待下一次计划触发）；可选复用 N-1 sendWebhook
 *   发送运行通知（只含任务名/计数/时长，不含主机地址、凭据或命令输出）。
 */
import type { Env } from '../types.ts';
import type {
  BatchExecRequest, BatchExecResponse, BatchHostPlan,
} from '../shared/batch-contracts.ts';
import type { HostPayload } from '../accounts/host-payload.ts';
import type { DangerousCommandFinding } from '../accounts/runbook.ts';
import type { CronNotification } from '../observability/cron.ts';
import {
  BATCH_DEFAULT_CONCURRENCY, BATCH_DEFAULT_MAX_OUTPUT_BYTES, BATCH_DEFAULT_TASK_TIMEOUT_MS,
  BATCH_DEFAULT_TOTAL_TIMEOUT_MS, BATCH_MAX_CONCURRENCY, BATCH_MAX_OUTPUT_BYTES,
  BATCH_MAX_TASK_TIMEOUT_MS, BATCH_MAX_TOTAL_TIMEOUT_MS, summarizeBatchResults,
} from '../backend/batch-exec.ts';
import { decryptHost } from '../accounts/crypto.ts';
import { ensureMetadataIndex } from '../accounts/metadata-index.ts';
import { recordAudit, recordAuditBatch } from '../accounts/audit.ts';
import { batchHistoryRetentionDays, persistBatchJobHistory } from '../accounts/batch-history.ts';
import {
  collectDangerousSummary, hostConnectConfig, hostContext, resolveHosts, resolveRunbook, validateDoResponse,
} from '../accounts/batch.ts';
import { planRunbookForHost, validateRunbookParams, RunbookError } from '../accounts/runbook.ts';
import { logObservabilityEvent } from '../observability/log.ts';
import { sendWebhook } from '../observability/cron.ts';
import { isWebPushEnabled, notifyWebPush } from '../notifications/webpush.ts';
import { sendAlertEventToAccount } from '../notifications/alert-channels.ts';
import { computeNextRunAt, type ScheduleSpec } from './schedule-time.ts';
import { scheduledCronStateTask, scheduledJobPayloadContext } from './scheduled-context.ts';

/** 每次运行请求在 DO 存储中的键前缀。 */
const PENDING_PREFIX = 'run:';
/** alarm 单轮最多执行的运行请求数：批量总超时上限 600s，必须小于 alarm 墙钟 15min。 */
const MAX_RUNS_PER_ALARM = 1;
/** alarm 单轮读取的待处理请求上限，超出部分等待下一轮。 */
const MAX_PENDING_PER_ALARM = 50;
/** 派发请求在 DO 内的最大尝试次数（D1 临时不可用等），超出后丢弃等待下一次 cron 投递。 */
const MAX_DISPATCH_ATTEMPTS = 3;
/** 执行失败后的重试间隔；重试耗尽后等待下一次计划触发。 */
export const SCHEDULED_RETRY_DELAY_MS = 120_000;
/** 失败重试上限（不含首次执行）；耗尽后本轮放弃，等待下一次计划触发。 */
export const SCHEDULED_RETRY_LIMIT = 2;
/** alarm 提前量：登记待运行请求后尽快执行。 */
const ALARM_LEAD_MS = 1_000;
const CRON_STATE_SUMMARY_MAX_CHARS = 2000;
const ERROR_MAX_CHARS = 300;

/** 任务加密载荷（AAD 绑定账户与任务 ID）。 */
export interface ScheduledJobPayload {
  command?: string;
  runbookId?: string;
  params?: Record<string, string>;
}

interface ScheduledJobRow {
  id: string;
  account_id: string;
  name: string;
  command_name: string;
  schedule_type: string;
  interval_minutes: number | null;
  cron_expr: string | null;
  run_at: number | null;
  enabled: number;
  host_ids: string;
  encrypted_payload: string;
  concurrency: number;
  timeout_ms: number;
  task_timeout_ms: number;
  max_output_bytes: number;
  dangerous_confirmed: number;
  retry_count: number;
}

export interface ScheduledJob {
  id: string;
  accountId: string;
  name: string;
  commandName: string;
  schedule: ScheduleSpec;
  enabled: boolean;
  hostIds: string[];
  payload: ScheduledJobPayload;
  concurrency: number;
  timeoutMs: number;
  taskTimeoutMs: number;
  maxOutputBytes: number;
  dangerousConfirmed: boolean;
  retryCount: number;
}

export interface PendingRun {
  jobId: string;
  accountId: string;
  scheduledFor: number;
  attempts: number;
}

export interface ScheduledRunSummary {
  status: 'ok' | 'failed' | 'refused' | 'skipped' | 'missing';
  runJobId?: string;
  total?: number;
  ok?: number;
  failed?: number;
  skipped?: number;
  durationMs?: number;
  error?: string;
  webhookSent?: boolean;
  pushSent?: boolean;
}

/** 批量执行入口（生产：SSH_SESSIONS DO /batch-exec；测试可注入替身）。 */
export type BatchExecutor = (request: BatchExecRequest, accountId: string) => Promise<BatchExecResponse>;

// 记录级标识（密文 AAD 上下文 / cron_state 键）定义在 scheduled-context.ts，
// 供只读路径（如云端备份快照）复用；此处继续导出以保持既有调用方不变。
export { scheduledCronStateTask, scheduledJobPayloadContext };

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function rowToJob(row: ScheduledJobRow, payload: ScheduledJobPayload): ScheduledJob {
  const schedule: ScheduleSpec = row.schedule_type === 'once'
    ? { type: 'once', runAt: row.run_at === null || row.run_at === undefined ? Number.NaN : Number(row.run_at) }
    : row.schedule_type === 'cron' && row.cron_expr
      ? { type: 'cron', expr: row.cron_expr }
      : { type: 'interval', minutes: clamp(Number(row.interval_minutes), 1, 7 * 24 * 60, 1) };
  let hostIds: string[] = [];
  try {
    const parsed = JSON.parse(row.host_ids) as unknown;
    if (Array.isArray(parsed)) hostIds = parsed.filter((id): id is string => typeof id === 'string' && id.length > 0);
  } catch {
    // 主机列表损坏按空处理，运行时按「无有效主机」失败并记录状态。
  }
  return {
    id: row.id,
    accountId: row.account_id,
    name: row.name,
    commandName: row.command_name,
    schedule,
    enabled: row.enabled === 1,
    hostIds,
    payload,
    concurrency: clamp(Number(row.concurrency), 1, BATCH_MAX_CONCURRENCY, BATCH_DEFAULT_CONCURRENCY),
    timeoutMs: clamp(Number(row.timeout_ms), 1_000, BATCH_MAX_TOTAL_TIMEOUT_MS, BATCH_DEFAULT_TOTAL_TIMEOUT_MS),
    taskTimeoutMs: clamp(Number(row.task_timeout_ms), 1_000, BATCH_MAX_TASK_TIMEOUT_MS, BATCH_DEFAULT_TASK_TIMEOUT_MS),
    maxOutputBytes: clamp(Number(row.max_output_bytes), 1, BATCH_MAX_OUTPUT_BYTES, BATCH_DEFAULT_MAX_OUTPUT_BYTES),
    dangerousConfirmed: row.dangerous_confirmed === 1,
    retryCount: Math.max(0, Number(row.retry_count) || 0),
  };
}

async function loadJob(env: Env, jobId: string, accountId: string): Promise<ScheduledJob | null> {
  const row = await env.DB.prepare(
    `SELECT id, account_id, name, command_name, schedule_type, interval_minutes, cron_expr, run_at, enabled,
       host_ids, encrypted_payload, concurrency, timeout_ms, task_timeout_ms, max_output_bytes,
       dangerous_confirmed, retry_count
     FROM scheduled_jobs WHERE id = ? AND account_id = ?`,
  ).bind(jobId, accountId).first<ScheduledJobRow>();
  if (!row) return null;
  let payload: ScheduledJobPayload = {};
  try {
    payload = await decryptHost<ScheduledJobPayload>(
      row.encrypted_payload, env, accountId, scheduledJobPayloadContext(jobId),
    );
  } catch {
    throw new Error('任务内容解密失败');
  }
  return rowToJob(row, payload);
}

function cronStateSummary(summary: ScheduledRunSummary): string {
  const counts = {
    ...(summary.runJobId ? { jobId: summary.runJobId } : {}),
    ...(summary.total !== undefined
      ? { total: summary.total, ok: summary.ok, failed: summary.failed, skipped: summary.skipped }
      : {}),
    ...(summary.durationMs !== undefined ? { durationMs: summary.durationMs } : {}),
    ...(summary.error ? { error: summary.error.slice(0, 300) } : {}),
  };
  return JSON.stringify(counts).slice(0, CRON_STATE_SUMMARY_MAX_CHARS);
}

/** 定时任务运行通知：复用 N-1 CronNotification 结构与 Webhook 语义，只含任务名与计数。 */
export function buildScheduledNotification(job: ScheduledJob, summary: ScheduledRunSummary, now: number): CronNotification {
  const title = 'EdgeSSH 定时任务';
  const lines: string[] = [];
  const counts: Record<string, number> = {};
  if (summary.status === 'refused') {
    lines.push(`任务「${job.name}」被拒绝：${summary.error ?? '危险命令未确认'}`);
    counts.refused = 1;
  } else if (summary.total !== undefined) {
    lines.push(
      `任务「${job.name}」：共 ${summary.total} 台，成功 ${summary.ok}，失败 ${summary.failed}`
      + (summary.skipped ? `，条件跳过 ${summary.skipped}` : '')
      + `，耗时 ${((summary.durationMs ?? 0) / 1000).toFixed(1)}s`,
    );
    counts.total = summary.total;
    counts.ok = summary.ok ?? 0;
    counts.failed = summary.failed ?? 0;
    counts.skipped = summary.skipped ?? 0;
  } else {
    lines.push(`任务「${job.name}」执行失败：${summary.error ?? '未知错误'}`);
    counts.failed = 1;
  }
  if (summary.status === 'ok') counts.ok = summary.ok ?? 1;
  const text = `${title}（${new Date(now).toISOString()}）\n${lines.join('\n')}`;
  return { title, text: text.slice(0, 4000), counts, timestamp: now };
}

export class ScheduledJobsDO implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private readonly execBatch: BatchExecutor;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(state: DurableObjectState, env: Env, options?: { execBatch?: BatchExecutor }) {
    this.state = state;
    this.env = env;
    this.execBatch = options?.execBatch ?? ((request, accountId) => this.defaultBatchExecutor(request, accountId));
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405 });
    if (url.pathname === '/trigger') {
      return this.serialize(async () => {
        try {
          const body = await request.json() as { jobId?: unknown; accountId?: unknown; scheduledFor?: unknown };
          const result = await this.enqueueTrigger(
            String(body.jobId ?? ''), String(body.accountId ?? ''), Number(body.scheduledFor) || Date.now(),
          );
          return Response.json(result);
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : 'trigger_failed' }, { status: 500 });
        }
      });
    }
    if (url.pathname === '/run') {
      // 手动触发：认领后立即同步执行并返回运行摘要（网页「立即执行」使用）。
      return this.serialize(async () => {
        try {
          const body = await request.json() as {
            jobId?: unknown; accountId?: unknown; scheduledFor?: unknown; force?: unknown;
          };
          const summary = await this.executeClaimed(
            String(body.jobId ?? ''), String(body.accountId ?? ''),
            Number(body.scheduledFor) || Date.now(), body.force === true,
          );
          return Response.json(summary);
        } catch (error) {
          return Response.json({
            status: 'failed',
            error: error instanceof Error ? error.message.slice(0, ERROR_MAX_CHARS) : 'run_failed',
          } satisfies ScheduledRunSummary);
        }
      });
    }
    return Response.json({ error: 'not_found' }, { status: 404 });
  }

  /** /trigger：登记待运行请求（按 jobId 去重，保留既有重试计数）并安排 alarm；不做认领，幂等可重复投递。 */
  private async enqueueTrigger(jobId: string, accountId: string, scheduledFor: number): Promise<{ queued: boolean; alarmAt?: number }> {
    if (!jobId || jobId.length > 128) return { queued: false };
    const key = `${PENDING_PREFIX}${jobId}`;
    const existing = await this.state.storage.get<PendingRun>(key);
    if (!existing) {
      await this.state.storage.put<PendingRun>(key, { jobId, accountId, scheduledFor, attempts: 0 });
    }
    const alarmAt = await this.ensureAlarm();
    return { queued: true, alarmAt };
  }

  /** 已有更早 alarm 时保留；否则安排到当前时间 + ALARM_LEAD_MS。 */
  private async ensureAlarm(): Promise<number> {
    const target = Date.now() + ALARM_LEAD_MS;
    const current = await this.state.storage.getAlarm();
    if (current !== null && current <= target) return current;
    await this.state.storage.setAlarm(target);
    return target;
  }

  async alarm(): Promise<void> {
    await this.serialize(async () => {
      for (let index = 0; index < MAX_RUNS_PER_ALARM; index++) {
        const pending = await this.collectPending();
        if (pending.length === 0) return;
        const next = pending[0]!;
        const summary = await this.executePending(next, false);
        await this.state.storage.delete(`${PENDING_PREFIX}${next.jobId}`);
        logObservabilityEvent({
          event: 'scheduled.run_finished',
          level: summary.status === 'ok' ? 'info' : 'warn',
          stage: 'scheduled',
          operation: next.jobId,
          errorCode: summary.status,
          retryable: summary.status === 'failed',
        });
      }
      if ((await this.collectPending()).length > 0) await this.state.storage.setAlarm(Date.now() + ALARM_LEAD_MS);
    });
  }

  private async collectPending(): Promise<PendingRun[]> {
    const entries = await this.state.storage.list<PendingRun>({ prefix: PENDING_PREFIX, limit: MAX_PENDING_PER_ALARM });
    return [...entries.values()]
      .filter((run) => Boolean(run) && typeof run.jobId === 'string')
      .sort((a, b) => a.scheduledFor - b.scheduledFor || a.jobId.localeCompare(b.jobId));
  }

  private async executePending(run: PendingRun, force: boolean): Promise<ScheduledRunSummary> {
    try {
      return await this.executeClaimed(run.jobId, run.accountId, run.scheduledFor, force);
    } catch (error) {
      // 认领/执行抛错（D1 临时不可用等）：保留待处理请求有限次重试，不影响其他任务。
      const attempts = run.attempts + 1;
      const summary: ScheduledRunSummary = {
        status: 'failed',
        error: error instanceof Error ? error.message.slice(0, ERROR_MAX_CHARS) : 'dispatch_failed',
      };
      if (attempts >= MAX_DISPATCH_ATTEMPTS) {
        await this.state.storage.delete(`${PENDING_PREFIX}${run.jobId}`);
        logObservabilityEvent({
          event: 'scheduled.dispatch_failed', level: 'error', stage: 'scheduled',
          operation: run.jobId, errorKind: 'internal', errorCode: 'dispatch_exhausted', retryable: true,
        });
        return summary;
      }
      await this.state.storage.put<PendingRun>(`${PENDING_PREFIX}${run.jobId}`, { ...run, attempts });
      return summary;
    }
  }

  /**
   * 认领并执行一次运行：条件 UPDATE 推进 next_run_at 实现幂等认领；
   * 执行结果更新 scheduled_jobs 最近状态与 cron_state，失败按重试策略回退 next_run_at。
   */
  private async executeClaimed(
    jobId: string, accountId: string, scheduledFor: number, force = false,
  ): Promise<ScheduledRunSummary> {
    if (!jobId) return { status: 'skipped' };
    const job = await this.probeJob(jobId, accountId);
    if (!job) {
      // 任务已被删除：清掉孤儿 cron_state 行，丢弃本次请求。
      await this.env.DB.prepare('DELETE FROM cron_state WHERE task = ?')
        .bind(scheduledCronStateTask(jobId)).run().catch(() => undefined);
      return { status: 'missing' };
    }
    const now = Math.max(Date.now(), scheduledFor);
    const once = job.schedule.type === 'once';
    const onceRunAt = job.schedule.type === 'once' ? job.schedule.runAt : Number.NaN;
    // once：未到点的手动 force 执行保留原定时刻（不消费一次性计划）；到期认领或到点后的 force
    // 执行把 next_run_at 置空作为执行中锁，结束（成功/拒绝/重试耗尽）后自动停用。
    const nextRunAt = once
      ? (force && now < onceRunAt ? onceRunAt : null)
      : computeNextRunAt(job.schedule, now);
    if (once ? !Number.isFinite(onceRunAt) : nextRunAt === null) {
      // 调度不可计算（损坏的表达式/run_at）：停用任务并记录状态，避免每轮重复失败。
      await this.env.DB.prepare(
        'UPDATE scheduled_jobs SET enabled = 0, next_run_at = NULL, last_status = ?, last_error = ?, updated_at = ? WHERE id = ? AND account_id = ?',
      ).bind('failed', '调度表达式无效，任务已停用', now, jobId, job.accountId).run();
      return { status: 'failed', error: '调度表达式无效，任务已停用' };
    }
    const claim = force
      ? await this.env.DB.prepare(
        'UPDATE scheduled_jobs SET next_run_at = ? WHERE id = ? AND account_id = ? AND enabled = 1',
      ).bind(nextRunAt, jobId, job.accountId).run()
      : await this.env.DB.prepare(
        'UPDATE scheduled_jobs SET next_run_at = ? WHERE id = ? AND account_id = ? AND enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?',
      ).bind(nextRunAt, jobId, job.accountId, scheduledFor).run();
    if (Number(claim?.meta?.changes ?? 0) === 0) return { status: 'skipped' };

    let summary: ScheduledRunSummary;
    try {
      summary = await this.runJob(job, now);
    } catch (error) {
      summary = {
        status: 'failed',
        error: error instanceof Error ? error.message.slice(0, ERROR_MAX_CHARS) : '批量执行失败',
      };
    }
    await this.finalizeRun(job, summary, now, nextRunAt, force);
    return summary;
  }

  private async probeJob(jobId: string, accountIdHint: string): Promise<ScheduledJob | null> {
    if (accountIdHint) return loadJob(this.env, jobId, accountIdHint);
    // 未携带账户（旧投递方）：按 ID 查找（ID 全局唯一）。
    const row = await this.env.DB.prepare('SELECT account_id FROM scheduled_jobs WHERE id = ?')
      .bind(jobId).first<{ account_id: string }>();
    if (!row) return null;
    return loadJob(this.env, jobId, row.account_id);
  }

  /** 执行单个定时任务：来源解析 → 主机计划 → 危险命令门禁 → SSH_SESSIONS 批量执行 → 审计与落库。 */
  private async runJob(job: ScheduledJob, now: number): Promise<ScheduledRunSummary> {
    if (!job.enabled) return { status: 'skipped' };
    // 有效主机预过滤：已删除的主机跳过，不阻塞其余主机；全部失效按失败处理。
    const index = await ensureMetadataIndex(this.env, job.accountId);
    const validIds = job.hostIds.filter((id) => index.hosts[id] !== undefined);
    if (validIds.length === 0) {
      return { status: 'failed', error: '主机集内没有可用主机（可能已全部删除）' };
    }
    const body: Record<string, unknown> = job.payload.command !== undefined
      ? { command: job.payload.command }
      : { runbookId: job.payload.runbookId };
    let resolved;
    try {
      resolved = await resolveRunbook(this.env, job.accountId, body, job.payload.params ?? {});
      validateRunbookParams(resolved.runbook, job.payload.params ?? {});
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message.slice(0, ERROR_MAX_CHARS) : '来源解析失败' };
    }
    let hosts: Array<{ id: string; payload: HostPayload }>;
    try {
      hosts = await resolveHosts(this.env, job.accountId, validIds, undefined);
    } catch {
      // 单台主机解析失败（已删除/密文损坏）不阻塞其余主机：逐台解析，全部失败才按失败处理。
      hosts = [];
      for (const id of validIds) {
        try {
          hosts.push(...await resolveHosts(this.env, job.accountId, [id], undefined));
        } catch { /* 该主机跳过 */ }
      }
      if (hosts.length === 0) {
        return { status: 'failed', error: '主机集内没有可用主机（可能已全部删除）' };
      }
    }
    const plans: BatchHostPlan[] = [];
    const dangerous: DangerousCommandFinding[] = [];
    for (const { id, payload } of hosts) {
      let plan;
      try {
        plan = planRunbookForHost(resolved.runbook, hostContext(id, payload), job.payload.params ?? {});
      } catch (error) {
        if (error instanceof RunbookError) return { status: 'failed', error: error.message.slice(0, ERROR_MAX_CHARS) };
        throw error;
      }
      dangerous.push(...plan.dangerous);
      plans.push({
        hostId: id,
        name: payload.name,
        config: hostConnectConfig(payload),
        steps: plan.steps,
        skipped: plan.skipped,
      });
    }

    // 危险命令门禁：定时场景没有在线用户，未在创建/编辑时显式确认的任务默认拒绝并标记失败。
    if (dangerous.length > 0 && !job.dangerousConfirmed) {
      await recordAudit(this.env, job.accountId, 'dangerous_command', 'scheduled', job.id, 'scheduled');
      const summary: ScheduledRunSummary = {
        status: 'refused',
        error: `危险命令未确认（${collectDangerousSummary(dangerous)}），本次运行已拒绝`,
      };
      await this.notifyRun(job, summary, now);
      return summary;
    }

    const runJobId = crypto.randomUUID();
    const request: BatchExecRequest = {
      jobId: runJobId,
      concurrency: job.concurrency,
      timeoutMs: job.timeoutMs,
      taskTimeoutMs: job.taskTimeoutMs,
      maxOutputBytes: job.maxOutputBytes,
      hosts: plans,
    };
    let result: BatchExecResponse;
    try {
      result = await this.execBatch(request, job.accountId);
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message.slice(0, ERROR_MAX_CHARS) : '批量执行服务不可用' };
    }
    const batchSummary = summarizeBatchResults(result.results);
    // 与手动批量执行同路径聚合审计（来源标记 scheduled，便于在审计页区分自动化运行）。
    await recordAuditBatch(this.env, job.accountId, [
      { action: 'batch.exec', targetType: 'batch', targetId: runJobId },
      ...result.results.map((hostResult) => ({
        action: hostResult.ok ? ('batch.exec.host_ok' as const) : ('batch.exec.host_failed' as const),
        targetType: 'host',
        targetId: hostResult.hostId,
      })),
    ], 'scheduled');
    // 复用 C2 批量执行历史落库（batch_jobs/batch_job_hosts），失败不影响运行结果。
    // 定时任务的所有运行（含手动立即执行）都带 scheduled_job_id，供任务级历史/成功率聚合；
    // 手动批量执行（/api/batch/exec）不经过本路径，该列保持 NULL。
    await persistBatchJobHistory(this.env, {
      jobId: runJobId,
      accountId: job.accountId,
      source: resolved.source,
      commandName: resolved.commandName,
      scheduledJobId: job.id,
      response: result,
      retentionDays: batchHistoryRetentionDays(this.env),
    });
    const summary: ScheduledRunSummary = {
      status: batchSummary.failed === 0 && !result.timedOut ? 'ok' : 'failed',
      runJobId,
      total: batchSummary.total,
      ok: batchSummary.ok,
      failed: batchSummary.failed,
      skipped: batchSummary.skipped,
      durationMs: result.durationMs,
      ...(result.timedOut
        ? { error: '批次总超时' }
        : batchSummary.failed > 0 ? { error: `${batchSummary.failed} 台主机执行失败` } : {}),
    };
    await this.notifyRun(job, summary, now);
    return summary;
  }

  /**
   * 运行结束后的状态写回：last_status/last_error/重试计数与 cron_state（last_status/last_summary）。
   * - 定时运行失败按 SCHEDULED_RETRY_DELAY_MS 重试 SCHEDULED_RETRY_LIMIT 次；耗尽后计数清零，
   *   interval/cron 回到 claimedNextRunAt 等待下一次计划触发，once 自动停用（enabled=0, next_run_at=NULL）；
   * - once 成功/拒绝（终态）后自动停用；成功后 next_run_at 置空；
   * - force（手动立即执行）不消耗重试预算、不进入自动重试、不改变原计划：未到点的 once 保持
   *   enabled=1 与 next_run_at=run_at；已到点的 once 视为消费该计划并停用。
   */
  private async finalizeRun(
    job: ScheduledJob, summary: ScheduledRunSummary, now: number, claimedNextRunAt: number | null, force: boolean,
  ): Promise<void> {
    const once = job.schedule.type === 'once';
    const failed = summary.status === 'failed';
    const retryCount = !force && failed ? job.retryCount + 1 : job.retryCount;
    const willRetry = !force && failed && retryCount <= SCHEDULED_RETRY_LIMIT;
    // 重试耗尽：本轮放弃，计数清零，下一次计划触发获得全新重试预算；force 保持计数不变。
    const storedRetryCount = willRetry ? retryCount : force ? job.retryCount : 0;
    let nextRunAt: number | null;
    if (willRetry) nextRunAt = now + SCHEDULED_RETRY_DELAY_MS;
    else if (once) nextRunAt = force && claimedNextRunAt !== null ? claimedNextRunAt : null;
    else nextRunAt = claimedNextRunAt;
    // once 在重试窗口内保持启用；未到点的 force 保持启用；其余终态自动停用。
    const enabled = once ? (willRetry || (force && claimedNextRunAt !== null) ? 1 : 0) : 1;
    const statements = [
      this.env.DB.prepare(
        `UPDATE scheduled_jobs SET last_run_at = ?, last_job_id = ?, last_status = ?, last_error = ?,
           retry_count = ?, enabled = ?, next_run_at = ?, updated_at = ?
         WHERE id = ? AND account_id = ?`,
      ).bind(
        now,
        summary.runJobId ?? null,
        summary.status,
        summary.error ? summary.error.slice(0, ERROR_MAX_CHARS) : null,
        storedRetryCount,
        enabled,
        nextRunAt,
        now,
        job.id,
        job.accountId,
      ),
      this.env.DB.prepare(
        `INSERT INTO cron_state(task, last_run_at, last_status, last_summary) VALUES (?, ?, ?, ?)
         ON CONFLICT(task) DO UPDATE SET
           last_run_at = excluded.last_run_at,
           last_status = excluded.last_status,
           last_summary = excluded.last_summary`,
      ).bind(scheduledCronStateTask(job.id), now, summary.status, cronStateSummary(summary)),
    ];
    await this.runStatements(statements);
  }

  private async runStatements(statements: D1PreparedStatement[]): Promise<void> {
    if (!statements.length) return;
    const batch = (this.env.DB as { batch?: (items: D1PreparedStatement[]) => Promise<unknown> }).batch;
    if (typeof batch === 'function') {
      try {
        await batch.call(this.env.DB, statements);
        return;
      } catch {
        // batch 不可用时退回逐条执行。
      }
    }
    for (const statement of statements) await statement.run();
  }

  /**
   * 可选通知：失败/拒绝必发，成功仅在 CRON_SCHEDULED_WEBHOOK_NOTIFY_SUCCESS 开启时发送（环境变量 Webhook/Push）。
   * C7：账户配置的启用 UI 渠道按事件路由发送（成功事件显式路由即发送，不受环境变量开关限制）；
   * 事件未命中任何启用 UI 渠道时回退原有环境变量 Webhook 行为，通知失败不影响运行结果。
   */
  private async notifyRun(job: ScheduledJob, summary: ScheduledRunSummary, now: number): Promise<void> {
    try {
      const successStatus = summary.status === 'ok' || summary.status === 'skipped' || summary.status === 'missing';
      const notifySuccess = ['1', 'true', 'on', 'yes']
        .includes((this.env.CRON_SCHEDULED_WEBHOOK_NOTIFY_SUCCESS ?? '').trim().toLowerCase());
      const notification = buildScheduledNotification(job, summary, now);
      const event = successStatus ? 'scheduled_batch_success' : 'scheduled_batch_failed';
      let uiMatched = false;
      try {
        const ui = await sendAlertEventToAccount(this.env, job.accountId, event, notification);
        if (ui.matched > 0) {
          uiMatched = true;
          if (ui.sent > 0) summary.webhookSent = true;
        }
      } catch {
        uiMatched = false;
      }
      if (successStatus && !notifySuccess) return;
      const webhookConfigured = Boolean(this.env.CRON_WEBHOOK_URL?.trim());
      const pushConfigured = isWebPushEnabled(this.env);
      if (!uiMatched && webhookConfigured) {
        const result = await sendWebhook(this.env, notification);
        summary.webhookSent = result.sent;
      }
      if (pushConfigured) {
        const result = await notifyWebPush(this.env, {
          source: 'edgessh',
          event: 'scheduled.run',
          title: notification.title,
          body: notification.text,
          counts: notification.counts,
          timestamp: notification.timestamp,
          url: '/scheduled',
        }, { accountId: job.accountId, now });
        if (result.sent > 0) summary.pushSent = true;
      }
    } catch {
      // 通知失败不影响运行结果。
    }
  }

  private async defaultBatchExecutor(request: BatchExecRequest, accountId: string): Promise<BatchExecResponse> {
    const sessions = this.env.SSH_SESSIONS;
    if (!sessions) throw new Error('SSH_SESSIONS 未绑定');
    const id = sessions.newUniqueId();
    const response = await sessions.get(id).fetch(new Request('https://session.internal/batch-exec', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-account-id': accountId },
      body: JSON.stringify(request),
    }));
    if (!response.ok) {
      let message = `批量执行服务暂时不可用（HTTP ${response.status}）。`;
      try {
        const errorBody = await response.json<{ error?: string }>();
        if (typeof errorBody?.error === 'string' && errorBody.error) message = errorBody.error;
      } catch { /* ignore */ }
      throw new Error(message);
    }
    return validateDoResponse(await response.json());
  }
}
