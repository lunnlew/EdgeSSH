import type { Env } from '../types.ts';

/** 默认每账号保留条数（也是列表分页的默认/最大页大小）。 */
export const AUDIT_LIMIT = 200;
/** AUDIT_LIMIT 可配置范围与数据库硬上限（迁移 0015/0030 的触发器以此兜底）。 */
export const AUDIT_MIN_LIMIT = 50;
export const AUDIT_HARD_LIMIT = 1000;
export const AUDIT_MAX_PAGE_SIZE = 200;
export const AUDIT_MAX_OFFSET = 100_000;

/** 解析 AUDIT_LIMIT（50–1000 的整数，默认 200）；缺省或非法值回退默认 200。 */
export function auditRetentionLimit(env: Pick<Env, 'AUDIT_LIMIT'>): number {
  const raw = env.AUDIT_LIMIT?.trim();
  if (!raw || !/^\d+$/.test(raw)) return AUDIT_LIMIT;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < AUDIT_MIN_LIMIT || value > AUDIT_HARD_LIMIT) return AUDIT_LIMIT;
  return value;
}
