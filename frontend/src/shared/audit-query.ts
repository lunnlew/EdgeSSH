export interface AuditQueryFilters {
  actions?: readonly string[];
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

/** 把审计筛选条件序列化为查询字符串；空值省略，动作去重后以逗号连接。 */
export function buildAuditQueryString(filters: AuditQueryFilters): string {
  const params = new URLSearchParams();
  const actions = [...new Set((filters.actions ?? []).map((action) => action.trim()).filter(Boolean))];
  if (actions.length > 0) params.set('action', actions.join(','));
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (filters.limit !== undefined) params.set('limit', String(filters.limit));
  if (filters.offset !== undefined) params.set('offset', String(filters.offset));
  const query = params.toString();
  return query ? `?${query}` : '';
}

export type AuditTimeRange = 'all' | 'today' | '7d' | '30d' | 'custom';

export interface AuditRangeBounds {
  from?: string;
  to?: string;
  error?: 'invalid-date' | 'invalid-range';
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function parseLocalDate(value: string): Date | null {
  const match = DATE_ONLY.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
}

/**
 * 把界面时间范围转换为 ISO 时间边界：
 * today 从本地零点开始；7d/30d 为滚动窗口；custom 的日期按本地自然日解释，
 * 结束日期含当天整天（到本地 23:59:59.999）。后端 from/to 均为闭区间。
 */
export function auditTimeRangeBounds(
  range: AuditTimeRange, now: Date | number, fromDate = '', toDate = '',
): AuditRangeBounds {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  if (!Number.isFinite(nowMs)) return { error: 'invalid-date' };
  if (range === 'all') return {};
  if (range === 'today') {
    const start = new Date(nowMs);
    start.setHours(0, 0, 0, 0);
    return { from: start.toISOString() };
  }
  if (range === '7d') return { from: new Date(nowMs - 7 * DAY_MS).toISOString() };
  if (range === '30d') return { from: new Date(nowMs - 30 * DAY_MS).toISOString() };
  const from = fromDate ? parseLocalDate(fromDate) : null;
  const to = toDate ? parseLocalDate(toDate) : null;
  if ((fromDate && !from) || (toDate && !to)) return { error: 'invalid-date' };
  if (!from && !to) return {};
  if (from && to && from.getTime() > to.getTime()) return { error: 'invalid-range' };
  const bounds: AuditRangeBounds = {};
  if (from) bounds.from = from.toISOString();
  if (to) {
    const end = new Date(to.getTime());
    end.setHours(23, 59, 59, 999);
    bounds.to = end.toISOString();
  }
  return bounds;
}
