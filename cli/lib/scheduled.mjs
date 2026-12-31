import { usageError } from './errors.mjs';

/**
 * 定时批量任务（C3）CLI 面：edgessh scheduled list|show|toggle|run。
 * 只封装现有 /api/scheduled/jobs 路由的请求构造与参数校验；权限、审计来源（cli:<令牌名>）
 * 与危险命令门禁全部由服务端按同一套 CLI 令牌上下文处理，CLI 不在本地判定令牌范围。
 */
export const SCHEDULED_SUBCOMMANDS = ['list', 'show', 'toggle', 'run'];
const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 解析 `scheduled` 之后的参数：list 无参数；show/toggle/run 需要一个任务 UUID。
 * 任务 ID 只用于拼接固定路由，先本地校验避免把任意字符串带进请求路径。
 */
export function parseScheduledArgs(args) {
  const entries = Array.isArray(args) ? args : [];
  const [sub, jobId, ...rest] = entries;
  if (!SCHEDULED_SUBCOMMANDS.includes(sub)) {
    throw usageError('Usage: edgessh scheduled list|show <jobId>|toggle <jobId> --enable|--disable|run <jobId>');
  }
  if (sub === 'list') {
    if (jobId !== undefined) throw usageError('Usage: edgessh scheduled list');
    return { sub };
  }
  if (rest.length > 0) throw usageError(`Usage: edgessh scheduled ${sub} <jobId>`);
  return { sub, jobId: normalizeJobId(jobId) };
}

/** 任务 ID 必须是 UUID（大小写均可），统一转小写后再拼进请求路径。 */
function normalizeJobId(jobId) {
  if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) {
    throw usageError('Invalid scheduled job id: expected a UUID');
  }
  return jobId.toLowerCase();
}

/**
 * 构造请求：list/show 为 GET，toggle/run 为 POST（run 发送空对象以保持与网页一致的 POST 语义）。
 * toggle 必须显式给出目标状态（--enable/--disable），不做「读取后再翻转」，避免竞态与误操作。
 */
export function buildScheduledRequest(parsed, options = {}) {
  const { sub } = parsed ?? {};
  if (sub === 'list') return { sub, path: '/api/scheduled/jobs', body: undefined };
  if (sub === 'show') return { sub, path: `/api/scheduled/jobs/${normalizeJobId(parsed.jobId)}`, body: undefined };
  if (sub === 'toggle') {
    if (typeof options.enabled !== 'boolean') throw usageError('scheduled toggle requires --enable or --disable');
    return { sub, path: `/api/scheduled/jobs/${normalizeJobId(parsed.jobId)}/toggle`, body: { enabled: options.enabled } };
  }
  if (sub === 'run') return { sub, path: `/api/scheduled/jobs/${normalizeJobId(parsed.jobId)}/run`, body: {} };
  throw usageError('Usage: edgessh scheduled list|show <jobId>|toggle <jobId> --enable|--disable|run <jobId>');
}

/**
 * 手动执行结果（ScheduledRunSummary）只有 status === 'ok' 视为成功；
 * failed/refused/skipped/missing 都表示本次运行没有按计划完成，调用方据此返回 remote 退出码。
 */
export function scheduledRunFailed(summary) {
  return !summary || typeof summary !== 'object' || summary.status !== 'ok';
}
