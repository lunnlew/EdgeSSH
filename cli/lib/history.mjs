import { usageError } from './errors.mjs';

/**
 * 批量执行历史（C2）CLI 面：edgessh history list [--limit N] / edgessh history show <jobId>。
 * 只读取现有 GET /api/batch/history 与 GET /api/batch/history/<id>，输出与接口字段一致
 * （每主机结果为服务端截断后的摘要，truncated 标记原样保留）。
 */
export const HISTORY_SUBCOMMANDS = ['list', 'show'];
export const HISTORY_DEFAULT_LIMIT = 20;
export const HISTORY_MAX_LIMIT = 50;
const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 解析 `history` 之后的参数：list 无参数；show 需要一个任务 UUID。 */
export function parseHistoryArgs(args) {
  const entries = Array.isArray(args) ? args : [];
  const [sub, jobId, ...rest] = entries;
  if (!HISTORY_SUBCOMMANDS.includes(sub)) {
    throw usageError('Usage: edgessh history list [--limit N]|show <jobId>');
  }
  if (sub === 'list') {
    if (jobId !== undefined) throw usageError('Usage: edgessh history list [--limit N]');
    return { sub };
  }
  if (rest.length > 0) throw usageError('Usage: edgessh history show <jobId>');
  return { sub, jobId: normalizeJobId(jobId) };
}

/** 任务 ID 必须是 UUID（大小写均可），统一转小写后再拼进请求路径。 */
function normalizeJobId(jobId) {
  if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) {
    throw usageError('Invalid batch job id: expected a UUID');
  }
  return jobId.toLowerCase();
}

/** --limit 校验：与服务端分页上限一致（1..50），省略时使用服务端默认值。 */
export function parseHistoryLimit(value) {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) throw usageError(`--limit must be an integer in 1..${HISTORY_MAX_LIMIT}`);
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > HISTORY_MAX_LIMIT) {
    throw usageError(`--limit must be an integer in 1..${HISTORY_MAX_LIMIT}`);
  }
  return parsed;
}

/** 构造只读 GET 请求路径；limit 仅用于 list。 */
export function buildHistoryRequest(parsed, options = {}) {
  const { sub } = parsed ?? {};
  if (sub === 'list') {
    const limit = parseHistoryLimit(options.limit);
    return { sub, path: limit === undefined ? '/api/batch/history' : `/api/batch/history?limit=${limit}`, body: undefined };
  }
  if (sub === 'show') return { sub, path: `/api/batch/history/${normalizeJobId(parsed.jobId)}`, body: undefined };
  throw usageError('Usage: edgessh history list [--limit N]|show <jobId>');
}
