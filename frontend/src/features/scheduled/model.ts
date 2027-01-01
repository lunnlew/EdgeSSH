import { bilingual } from '../../shared/i18n.ts';
/** 与 src/schedule/scheduled-routes.ts 对齐的前端只读视图与表单载荷构造。 */

export interface ScheduledJobSchedule {
  type: 'interval' | 'cron' | 'once';
  minutes?: number;
  expr?: string;
  runAt?: number;
}

export interface ScheduledJobView {
  id: string;
  name: string;
  commandName: string;
  schedule: ScheduledJobSchedule;
  scheduleLabel: string;
  enabled: boolean;
  hostCount: number;
  dangerousConfirmed: boolean;
  lastRunAt: number | null;
  lastJobId: string | null;
  lastStatus: 'ok' | 'failed' | 'refused' | null;
  lastError: string | null;
  nextRunAt: number | null;
  concurrency: number;
  timeoutMs: number;
  taskTimeoutMs: number;
  maxOutputBytes: number;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduledJobsResponse {
  jobs: ScheduledJobView[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
}

export interface ScheduledRunRecord {
  jobId: string | null;
  at: number;
  status: 'ok' | 'failed' | 'refused';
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
  successRate: number | null;
}

export interface ScheduledJobDetail extends ScheduledJobView {
  hostIds: string[];
  command?: string;
  runbookId?: string;
  params: Record<string, string>;
  recentRuns?: ScheduledRunRecord[];
  stats7d?: ScheduledJobStats7d;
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
}

export const SCHEDULED_LIMITS = {
  maxHosts: 20,
  maxNameChars: 80,
  minIntervalMinutes: 1,
  maxIntervalMinutes: 7 * 24 * 60,
  maxCommandBytes: 4096,
  minConcurrency: 1,
  maxConcurrency: 5,
  maxTimeoutSeconds: 600,
  maxTaskTimeoutSeconds: 300,
  maxOutputKiB: 256,
  maxJobs: 200,
  maxOnceFutureDays: 366,
} as const;

export type ScheduleMode = 'interval' | 'daily' | 'weekly' | 'custom' | 'once';

export interface ScheduleFormOptions {
  mode: ScheduleMode;
  intervalMinutes: number;
  dailyTime: string; // HH:MM
  weeklyDay: number; // 0-6（周日=0）
  weeklyTime: string; // HH:MM
  customCron: string;
  /** once 模式：datetime-local 值（浏览器本地时间）。 */
  runAt: string;
}

export interface ScheduledFormOptions {
  name: string;
  hosts: string[];
  source: 'command' | 'runbook';
  command: string;
  runbookId: string;
  params: Record<string, string>;
  schedule: ScheduleFormOptions;
  enabled: boolean;
  concurrency: number;
  timeoutSeconds: number;
  taskTimeoutSeconds: number;
  maxOutputKiB: number;
  confirmDangerous: boolean;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;

/** 内联命令中的 {{param}} 占位符，去重后按出现顺序返回。 */
export function extractInlineParams(command: string): string[] {
  const names: string[] = [];
  for (const match of command.matchAll(PLACEHOLDER)) {
    if (!names.includes(match[1])) names.push(match[1]);
  }
  return names;
}

function integerInRange(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(bilingual(`${label} 必须为 ${min}..${max} 的整数。`, `${label} must be an integer between ${min} and ${max}.`));
  }
  return value;
}

function parseClock(value: string): { minute: number; hour: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) throw new Error(bilingual('时间必须为 HH:MM 格式。', "Time must use the HH:MM format."));
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) throw new Error(bilingual('时间必须为 00:00–23:59。', "Time must be between 00:00 and 23:59."));
  return { minute, hour };
}

/** 把调度表单转换为 API 载荷（interval、5 字段 cron 表达式或一次性 runAt UTC 毫秒）。 */
export function buildSchedulePayload(
  schedule: ScheduleFormOptions,
): { scheduleType: 'interval' | 'cron' | 'once'; intervalMinutes?: number; cron?: string; runAt?: number } {
  if (schedule.mode === 'interval') {
    const minutes = integerInRange(schedule.intervalMinutes, SCHEDULED_LIMITS.minIntervalMinutes, SCHEDULED_LIMITS.maxIntervalMinutes, bilingual('执行间隔', "Interval"));
    return { scheduleType: 'interval', intervalMinutes: minutes };
  }
  if (schedule.mode === 'once') {
    const raw = (schedule.runAt ?? '').trim();
    if (!raw) throw new Error(bilingual('请选择一次性任务的执行时刻。', "Choose the run time for a one-time task."));
    const runAt = Date.parse(raw);
    if (!Number.isFinite(runAt)) throw new Error(bilingual('执行时刻格式无效。', "Invalid run time format."));
    const now = Date.now();
    if (runAt <= now) throw new Error(bilingual('执行时刻必须为未来时间。', "The run time must be in the future."));
    if (runAt > now + SCHEDULED_LIMITS.maxOnceFutureDays * 86_400_000) {
      throw new Error(bilingual(`执行时刻不能超过未来 ${SCHEDULED_LIMITS.maxOnceFutureDays} 天。`, `The run time cannot be more than ${SCHEDULED_LIMITS.maxOnceFutureDays} days in the future.`));
    }
    return { scheduleType: 'once', runAt };
  }
  if (schedule.mode === 'daily') {
    const { minute, hour } = parseClock(schedule.dailyTime);
    return { scheduleType: 'cron', cron: `${minute} ${hour} * * *` };
  }
  if (schedule.mode === 'weekly') {
    const { minute, hour } = parseClock(schedule.weeklyTime);
    if (!Number.isInteger(schedule.weeklyDay) || schedule.weeklyDay < 0 || schedule.weeklyDay > 6) {
      throw new Error(bilingual('星期无效。', "Invalid weekday."));
    }
    return { scheduleType: 'cron', cron: `${minute} ${hour} * * ${schedule.weeklyDay}` };
  }
  const cron = schedule.customCron.trim();
  if (!cron || cron.length > 64 || /\s{2,}/.test(cron) || cron.split(/\s+/).length !== 5) {
    throw new Error(bilingual('自定义 cron 必须为 5 字段 UTC 表达式（分 时 日 月 周）。', "Custom cron must be a 5-field UTC expression (minute hour day month weekday)."));
  }
  return { scheduleType: 'cron', cron };
}

/** 把毫秒时间戳转为 datetime-local 输入值（本地时间，精确到分钟）。 */
export function toDateTimeLocal(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 把存储的调度描述还原为表单模式（编辑回填）。 */
export function scheduleToForm(schedule: ScheduledJobSchedule): ScheduleFormOptions {
  const defaults = { intervalMinutes: 15, dailyTime: '09:00', weeklyDay: 1, weeklyTime: '09:00', customCron: '', runAt: '' };
  if (schedule.type === 'interval') return { ...defaults, mode: 'interval', intervalMinutes: schedule.minutes ?? 15 };
  if (schedule.type === 'once') return { ...defaults, mode: 'once', runAt: toDateTimeLocal(schedule.runAt ?? 0) };
  const expr = (schedule.expr ?? '').trim();
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(expr);
  if (daily) {
    return {
      ...defaults,
      mode: 'daily',
      dailyTime: `${String(Number(daily[2])).padStart(2, '0')}:${String(Number(daily[1])).padStart(2, '0')}`,
    };
  }
  const weekly = /^(\d{1,2}) (\d{1,2}) \* \* (\d)$/.exec(expr);
  if (weekly) {
    const time = `${String(Number(weekly[2])).padStart(2, '0')}:${String(Number(weekly[1])).padStart(2, '0')}`;
    return { ...defaults, mode: 'weekly', weeklyDay: Number(weekly[3]) % 7, weeklyTime: time };
  }
  return { ...defaults, mode: 'custom', customCron: expr };
}

/** 把表单值校验并转换为创建/编辑请求体。 */
export function buildScheduledPayload(form: ScheduledFormOptions): Record<string, unknown> {
  const name = form.name.trim();
  if (!name || name.length > SCHEDULED_LIMITS.maxNameChars) {
    throw new Error(bilingual(`任务名称必须为 1..${SCHEDULED_LIMITS.maxNameChars} 个字符。`, `Task name must be 1..${SCHEDULED_LIMITS.maxNameChars} characters.`));
  }
  if (form.hosts.length < 1 || form.hosts.length > SCHEDULED_LIMITS.maxHosts) {
    throw new Error(bilingual(`请选择 1..${SCHEDULED_LIMITS.maxHosts} 台主机。`, `Select 1..${SCHEDULED_LIMITS.maxHosts} hosts.`));
  }
  const concurrency = integerInRange(form.concurrency, SCHEDULED_LIMITS.minConcurrency, SCHEDULED_LIMITS.maxConcurrency, bilingual('并发数', "Concurrency"));
  const timeoutSeconds = integerInRange(form.timeoutSeconds, 1, SCHEDULED_LIMITS.maxTimeoutSeconds, bilingual('总超时', "Total timeout"));
  const taskTimeoutSeconds = integerInRange(form.taskTimeoutSeconds, 1, SCHEDULED_LIMITS.maxTaskTimeoutSeconds, bilingual('单命令超时', "Per-command timeout"));
  const maxOutputKiB = integerInRange(form.maxOutputKiB, 1, SCHEDULED_LIMITS.maxOutputKiB, bilingual('输出上限', "Output limit"));
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(form.params)) {
    if (typeof value === 'string' && value.length > 0) params[key] = value;
  }
  const payload: Record<string, unknown> = {
    name,
    hosts: [...form.hosts],
    params,
    ...buildSchedulePayload(form.schedule),
    enabled: form.enabled,
    concurrency,
    timeoutMs: timeoutSeconds * 1000,
    taskTimeoutMs: taskTimeoutSeconds * 1000,
    maxOutputBytes: maxOutputKiB * 1024,
  };
  if (form.source === 'command') {
    const command = form.command.trim();
    if (!command) throw new Error(bilingual('请输入要定时执行的命令。', "Enter the command to run on schedule."));
    if (new TextEncoder().encode(command).length > SCHEDULED_LIMITS.maxCommandBytes) {
      throw new Error(bilingual(`命令超过 ${SCHEDULED_LIMITS.maxCommandBytes} 字节上限。`, `The command exceeds the ${SCHEDULED_LIMITS.maxCommandBytes}-byte limit.`));
    }
    payload.command = command;
    if (form.confirmDangerous) payload.confirmDangerous = true;
  } else {
    if (!form.runbookId) throw new Error(bilingual('请选择一个已保存的 Runbook。', "Select a saved Runbook."));
    payload.runbookId = form.runbookId;
  }
  return payload;
}

export type ScheduledJobStatus = 'ok' | 'failed' | 'refused' | 'pending';

export function jobStatus(job: ScheduledJobView): ScheduledJobStatus {
  if (!job.lastRunAt) return 'pending';
  return job.lastStatus === 'ok' ? 'ok' : job.lastStatus === 'refused' ? 'refused' : 'failed';
}

export function jobStatusLabel(status: ScheduledJobStatus): string {
  if (status === 'ok') return bilingual('上次成功', "Last OK");
  if (status === 'refused') return bilingual('已拒绝', "Refused");
  if (status === 'failed') return bilingual('上次失败', "Last failed");
  return bilingual('未运行', "Not run");
}

export const SCHEDULED_JOB_PAGE_SIZE = 20;

export function buildScheduledJobsQuery(offset: number): string {
  return `/api/scheduled/jobs?limit=${SCHEDULED_JOB_PAGE_SIZE}&offset=${Math.max(0, offset)}`;
}

export function formatTime(ms: number | null): string {
  if (!Number.isFinite(ms) || !ms) return '—';
  return new Date(ms).toLocaleString();
}

export function formatRunDuration(ms: number | undefined): string {
  if (!Number.isFinite(ms) || !ms) return '';
  return bilingual(` · 耗时 ${(ms / 1000).toFixed(1)}s`, ` · ${(ms / 1000).toFixed(1)}s`);
}

export function runSummaryText(summary: ScheduledRunSummary): string {
  if (summary.status === 'ok') {
    return bilingual(`手动执行完成：成功 ${summary.ok ?? 0} / ${summary.total ?? 0}${formatRunDuration(summary.durationMs)}。`, `Manual run complete: ${summary.ok ?? 0} of ${summary.total ?? 0} succeeded${formatRunDuration(summary.durationMs)}.`);
  }
  if (summary.status === 'refused') return bilingual(`手动执行被拒绝：${summary.error ?? '危险命令未确认'}。`, `Manual run refused: ${summary.error ?? 'dangerous command not confirmed'}.`);
  return bilingual(`手动执行失败：${summary.error ?? '请稍后重试。'}`, `Manual run failed: ${summary.error ?? 'Please try again later.'}`);
}

export function scheduledRunStatusLabel(status: ScheduledRunRecord['status']): string {
  if (status === 'ok') return bilingual('成功', "OK");
  if (status === 'refused') return bilingual('已拒绝', "Refused");
  return bilingual('失败', "Failed");
}

/** 7 天成功率摘要：无 ok/failed 数据时显示「暂无」。 */
export function formatSuccessRate(stats: ScheduledJobStats7d | undefined): string {
  if (!stats || stats.successRate === null) return bilingual('7 天成功率：暂无数据', "7-day success rate: no data yet");
  return bilingual(`7 天成功率：${stats.successRate}%（成功 ${stats.ok} · 失败 ${stats.failed} · 拒绝 ${stats.refused}）`, `7-day success rate: ${stats.successRate}% (${stats.ok} OK · ${stats.failed} failed · ${stats.refused} refused)`);
}
