/**
 * 定时任务调度时间计算（C3，纯逻辑无运行时依赖，便于单测）：
 * - 支持三种调度：固定间隔（分钟）、5 字段 UTC cron 表达式（分 时 日 月 周）
 *   与一次性指定时刻（once，run_at 为 UTC 毫秒时间戳，到点只执行一次）；
 * - cron 支持每字段星号、步进（星号/n 或 a-b/n）、单值、区间与逗号列表；周字段 0-7（7 视为周日）；
 * - computeNextRunAt 返回严格晚于给定时间的下一次触发点（分钟对齐，UTC），
 *   用于 due 判定与运行完成后的下一次排程；表达式无效、once 已到点或 5 年内无触发时返回 null；
 * - once 的 runAt 必须在未来且不超过未来 366 天（SCHEDULE_ONCE_MAX_FUTURE_DAYS）。
 */

export const SCHEDULE_INTERVAL_MIN = 1;
export const SCHEDULE_INTERVAL_MAX = 7 * 24 * 60;
export const CRON_EXPR_MAX_CHARS = 64;
/** 一次性任务执行时刻允许的最大提前量（天）：避免误填远古时间戳或超长预约。 */
export const SCHEDULE_ONCE_MAX_FUTURE_DAYS = 366;
export const SCHEDULE_ONCE_MAX_FUTURE_MS = SCHEDULE_ONCE_MAX_FUTURE_DAYS * 86_400_000;
const NEXT_FIRE_SCAN_DAYS = 5 * 366;

export type ScheduleSpec =
  | { type: 'interval'; minutes: number }
  | { type: 'cron'; expr: string }
  | { type: 'once'; runAt: number };

export interface CronFields {
  minutes: readonly number[];
  hours: readonly number[];
  daysOfMonth: readonly number[] | null;
  months: readonly number[];
  daysOfWeek: readonly number[] | null;
}

function parseCronField(raw: string, min: number, max: number): number[] | null {
  const values = new Set<number>();
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (!token) return null;
    let body = token;
    let step = 1;
    const slash = token.indexOf('/');
    if (slash >= 0) {
      body = token.slice(0, slash);
      const stepRaw = token.slice(slash + 1);
      if (!/^\d+$/.test(stepRaw) || Number(stepRaw) < 1) return null;
      step = Number(stepRaw);
    }
    let start = min;
    let end = max;
    if (body !== '*' && body !== '?') {
      const dash = body.indexOf('-');
      if (dash >= 0) {
        const left = body.slice(0, dash);
        const right = body.slice(dash + 1);
        if (!/^\d+$/.test(left) || !/^\d+$/.test(right)) return null;
        start = Number(left);
        end = Number(right);
      } else {
        if (!/^\d+$/.test(body)) return null;
        start = Number(body);
        end = slash >= 0 ? max : Number(body);
      }
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
    if (start < min || end > max || start > end) return null;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  if (values.size === 0) return null;
  return [...values].sort((a, b) => a - b);
}

/** 解析 5 字段 cron 表达式；不支持秒/年/月名/星期名与 @ 简写，格式非法返回 null。 */
export function parseCronExpression(expr: string): CronFields | null {
  const raw = expr.trim();
  if (!raw || raw.length > CRON_EXPR_MAX_CHARS || /\s{2,}/.test(raw)) return null;
  const fields = raw.split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const daysOfMonth = fields[2] === '*' ? null : parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12);
  let daysOfWeek: readonly number[] | null = null;
  if (fields[4] !== '*') {
    const parsed = parseCronField(fields[4]!, 0, 7);
    if (!parsed) return null;
    // 0 与 7 都表示周日；7 折叠为 0，保持集合语义一致。
    daysOfWeek = [...new Set(parsed.map((value) => value % 7))].sort((a, b) => a - b);
  }
  if (!minutes || !hours || daysOfMonth === undefined || !months) return null;
  if (fields[2] !== '*' && daysOfMonth === null) return null;
  return { minutes, hours, daysOfMonth, months, daysOfWeek };
}

function dayMatches(fields: CronFields, date: Date): boolean {
  if (!fields.months.includes(date.getUTCMonth() + 1)) return false;
  const domOk = fields.daysOfMonth?.includes(date.getUTCDate()) ?? false;
  const dowOk = fields.daysOfWeek?.includes(date.getUTCDay()) ?? false;
  if (fields.daysOfMonth === null && fields.daysOfWeek === null) return true;
  if (fields.daysOfMonth === null) return dowOk;
  if (fields.daysOfWeek === null) return domOk;
  // 标准 cron 语义：日与周都受限时二者之一命中即可。
  return domOk || dowOk;
}

/** 计算严格晚于 afterMs 的下一次 cron 触发点（分钟对齐，UTC）；5 年内无触发返回 null。 */
export function nextCronFire(fields: CronFields, afterMs: number): number | null {
  if (!Number.isFinite(afterMs)) return null;
  const aligned = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const start = new Date(aligned);
  let day = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  for (let scanned = 0; scanned < NEXT_FIRE_SCAN_DAYS; scanned++) {
    const date = new Date(day);
    if (dayMatches(fields, date)) {
      for (const hour of fields.hours) {
        for (const minute of fields.minutes) {
          const candidate = day + hour * 3_600_000 + minute * 60_000;
          if (candidate >= aligned) return candidate;
        }
      }
    }
    day += 86_400_000;
  }
  return null;
}

/** 校验调度参数并返回规范化后的调度描述；非法输入抛出带用户可读信息的错误。 */
export function parseScheduleSpec(
  input: { scheduleType?: unknown; intervalMinutes?: unknown; cron?: unknown; runAt?: unknown },
  now = Date.now(),
): ScheduleSpec {
  const type = input.scheduleType;
  if (type === 'interval') {
    const minutes = input.intervalMinutes;
    if (typeof minutes !== 'number' || !Number.isInteger(minutes)
      || minutes < SCHEDULE_INTERVAL_MIN || minutes > SCHEDULE_INTERVAL_MAX) {
      throw new Error(`intervalMinutes 必须为 ${SCHEDULE_INTERVAL_MIN}..${SCHEDULE_INTERVAL_MAX} 的整数（分钟）。`);
    }
    return { type: 'interval', minutes };
  }
  if (type === 'cron') {
    if (typeof input.cron !== 'string' || !parseCronExpression(input.cron)) {
      throw new Error('cron 必须为合法的 5 字段 UTC 表达式（分 时 日 月 周）。');
    }
    return { type: 'cron', expr: input.cron.trim() };
  }
  if (type === 'once') {
    const runAt = input.runAt;
    if (typeof runAt !== 'number' || !Number.isSafeInteger(runAt) || runAt <= 0) {
      throw new Error('runAt 必须为 UTC 毫秒时间戳（正整数）。');
    }
    if (runAt <= now) {
      throw new Error('runAt 必须为未来时间。');
    }
    if (runAt > now + SCHEDULE_ONCE_MAX_FUTURE_MS) {
      throw new Error(`runAt 不能超过未来 ${SCHEDULE_ONCE_MAX_FUTURE_DAYS} 天。`);
    }
    return { type: 'once', runAt };
  }
  throw new Error('scheduleType 必须是 interval、cron 或 once。');
}

/** 计算下一次触发点：interval 为 afterMs + N 分钟，cron 为其后首个匹配分钟，once 为未到点的 runAt；无效或已到点返回 null。 */
export function computeNextRunAt(spec: ScheduleSpec, afterMs: number): number | null {
  if (!Number.isFinite(afterMs) || afterMs < 0) return null;
  if (spec.type === 'once') {
    if (!Number.isFinite(spec.runAt) || spec.runAt <= 0) return null;
    return spec.runAt > afterMs ? spec.runAt : null;
  }
  if (spec.type === 'interval') return afterMs + spec.minutes * 60_000;
  const fields = parseCronExpression(spec.expr);
  if (!fields) return null;
  return nextCronFire(fields, afterMs);
}

/** 单行调度摘要：前端列表与 last_summary 复用，不泄露命令内容。 */
export function describeSchedule(spec: ScheduleSpec): string {
  if (spec.type === 'interval') return `每 ${spec.minutes} 分钟`;
  if (spec.type === 'once') {
    return Number.isFinite(spec.runAt) && spec.runAt > 0
      ? `指定时刻 ${new Date(spec.runAt).toISOString()}`
      : '指定时刻（无效）';
  }
  return `cron ${spec.expr}`;
}
