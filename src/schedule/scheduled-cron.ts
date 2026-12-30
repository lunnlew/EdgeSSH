/**
 * 定时批量执行的 Cron 派发（C3）：
 * - Free 套餐 Workers Cron Trigger CPU 上限 10ms，本模块只做轻量工作：
 *   读 due 任务（enabled + next_run_at），逐条投递到账户维度的 ScheduledJobsDO；
 *   实际批量执行在 DO 的 alarm 内完成（复用 SSH_SESSIONS DO 的 /batch-exec 内核）；
 * - 由 CRON_SCHEDULED_ENABLED 开关控制（默认关闭）；每轮投递条数受
 *   CRON_SCHEDULED_MAX_DISPATCH 配额约束（默认 3，1..10），避免单轮超出 Cron CPU 预算；
 * - 单个任务投递失败不阻塞其他任务；有到期任务时把轮次摘要写入 cron_state
 *   （task = 'scheduled_exec'，last_status/last_summary），无到期任务不写 D1。
 */
import type { Env } from '../types.ts';
import { logObservabilityEvent } from '../observability/log.ts';
import { boolEnv } from '../observability/cron.ts';

export const SCHEDULED_DISPATCH_DEFAULT_QUOTA = 3;
export const SCHEDULED_DISPATCH_MIN_QUOTA = 1;
export const SCHEDULED_DISPATCH_MAX_QUOTA = 10;

export interface ScheduledDispatchOptions {
  now?: number;
}

export interface ScheduledDispatchResult {
  enabled: boolean;
  skipped?: boolean;
  reason?: string;
  due: number;
  dispatched: number;
  accepted: number;
  failed: number;
  errors: string[];
  durationMs: number;
}

export function scheduledDispatchEnabled(env: Pick<Env, 'CRON_SCHEDULED_ENABLED' | 'SCHEDULED_JOBS'>): boolean {
  return boolEnv(env.CRON_SCHEDULED_ENABLED, false) && Boolean(env.SCHEDULED_JOBS);
}

function dispatchQuota(env: Pick<Env, 'CRON_SCHEDULED_MAX_DISPATCH'>): number {
  const raw = env.CRON_SCHEDULED_MAX_DISPATCH?.trim();
  if (!raw || !/^\d+$/.test(raw)) return SCHEDULED_DISPATCH_DEFAULT_QUOTA;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return SCHEDULED_DISPATCH_DEFAULT_QUOTA;
  return Math.min(SCHEDULED_DISPATCH_MAX_QUOTA, Math.max(SCHEDULED_DISPATCH_MIN_QUOTA, value));
}

interface DueJobRow {
  id: string;
  account_id: string;
}

/** 读取 due 任务并逐条投递到调度 DO；不执行任何 SSH 或批量工作。 */
export async function runScheduledDispatch(env: Env, options: ScheduledDispatchOptions = {}): Promise<ScheduledDispatchResult> {
  const startedAt = Date.now();
  const now = options.now ?? startedAt;
  const empty: ScheduledDispatchResult = {
    enabled: scheduledDispatchEnabled(env), due: 0, dispatched: 0, accepted: 0, failed: 0, errors: [],
    durationMs: 0,
  };
  if (!scheduledDispatchEnabled(env)) return { ...empty, skipped: true, reason: 'disabled' };

  let dueJobs: DueJobRow[] = [];
  try {
    dueJobs = (await env.DB.prepare(
      `SELECT id, account_id FROM scheduled_jobs
       WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
       ORDER BY next_run_at ASC, account_id ASC, id ASC LIMIT ?`,
    ).bind(now, dispatchQuota(env)).all<DueJobRow>()).results ?? [];
  } catch {
    logObservabilityEvent({
      event: 'scheduled.dispatch_failed', level: 'error', stage: 'scheduled',
      errorKind: 'storage', errorCode: 'due_query_failed', retryable: true,
    });
    return { ...empty, skipped: true, reason: 'due_query_failed', durationMs: Date.now() - startedAt };
  }

  let dispatched = 0;
  let accepted = 0;
  let failed = 0;
  const errors: string[] = [];
  for (const job of dueJobs) {
    try {
      const namespace = env.SCHEDULED_JOBS!;
      const stub = namespace.get(namespace.idFromName(job.account_id));
      const response = await stub.fetch(new Request('https://scheduled-jobs.internal/trigger', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.id, accountId: job.account_id, scheduledFor: now }),
      }));
      if (!response.ok) throw new Error(`do_http_${response.status}`);
      const result = await response.json() as { queued?: boolean };
      dispatched += 1;
      if (result.queued !== false) accepted += 1;
    } catch {
      failed += 1;
      errors.push(job.id);
      logObservabilityEvent({
        event: 'scheduled.dispatch_failed', level: 'error', stage: 'scheduled',
        operation: job.id, errorKind: 'do', errorCode: 'trigger_failed', retryable: true,
      });
    }
  }

  // 有到期任务时记录轮次摘要（cron_state last_status/last_summary）；无到期任务不写 D1。
  if (dueJobs.length > 0) {
    const summary = JSON.stringify({ due: dueJobs.length, dispatched, accepted, failed });
    try {
      await env.DB.prepare(
        `INSERT INTO cron_state(task, last_run_at, last_status, last_summary) VALUES (?, ?, ?, ?)
         ON CONFLICT(task) DO UPDATE SET
           last_run_at = excluded.last_run_at,
           last_status = excluded.last_status,
           last_summary = excluded.last_summary`,
      ).bind('scheduled_exec', now, failed > 0 ? 'failed' : 'ok', summary).run();
    } catch {
      // 状态写入失败不影响投递结果。
    }
  }
  return {
    enabled: true,
    due: dueJobs.length,
    dispatched,
    accepted,
    failed,
    errors,
    durationMs: Date.now() - startedAt,
  };
}
