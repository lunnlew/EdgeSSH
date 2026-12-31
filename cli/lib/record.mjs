import { usageError } from './errors.mjs';

/**
 * 会话录制导出（B4）CLI 面：edgessh record export <id> -o <file>。
 * 只读取 GET /api/recording/<id>/export 返回的 asciicast v2（.cast）文本；
 * 录制 ID 白名单校验与服务端一致，避免把任意路径片段拼进请求。
 */
export const RECORD_SUBCOMMANDS = ['export'];
const RECORD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function parseRecordArgs(args, options = {}) {
  const entries = Array.isArray(args) ? args : [];
  const [sub, id, ...rest] = entries;
  if (!RECORD_SUBCOMMANDS.includes(sub)) {
    throw usageError('Usage: edgessh record export <id> -o <file>');
  }
  if (id === undefined || rest.length > 0) throw usageError('Usage: edgessh record export <id> -o <file>');
  if (typeof id !== 'string' || !RECORD_ID_PATTERN.test(id)) {
    throw usageError('Invalid recording id: expected 1..64 characters of [A-Za-z0-9_-]');
  }
  const output = options.output;
  if (typeof output !== 'string' || output.length === 0) {
    throw usageError('record export requires -o <file> (use - for stdout)');
  }
  if (output.length > 4096 || /[\u0000-\u001f\u007f]/.test(output)) {
    throw usageError('Invalid output path for -o');
  }
  return { sub, id, output, path: `/api/recording/${id}/export` };
}
