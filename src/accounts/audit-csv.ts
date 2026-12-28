export interface AuditCsvEntry {
  id: string;
  action: string;
  targetType: string;
  targetId: string | null;
  createdAt: number;
  source: string | null;
}

export const AUDIT_CSV_HEADER = ['id', 'createdAt', 'action', 'targetType', 'targetId', 'source'] as const;
const FORMULA_PREFIX = /^[=+\-@\t\r\n]/;
const NEEDS_QUOTING = /[",\r\n]/;

/**
 * CSV 单元格转义：
 * - 以 = + - @（以及制表符/换行）开头的内容前置单引号，降低电子表格公式注入风险；
 * - 含引号、逗号或换行的值按 RFC 4180 用双引号包裹并把引号转义为双引号。
 */
export function csvCell(value: string | number | null | undefined): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const guarded = FORMULA_PREFIX.test(raw) ? `'${raw}` : raw;
  return NEEDS_QUOTING.test(guarded) ? `"${guarded.replaceAll('"', '""')}"` : guarded;
}

export function auditCsv(entries: readonly AuditCsvEntry[]): string {
  const lines = [AUDIT_CSV_HEADER.join(',')];
  for (const entry of entries) {
    lines.push([
      csvCell(entry.id),
      csvCell(entry.createdAt),
      csvCell(entry.action),
      csvCell(entry.targetType),
      csvCell(entry.targetId),
      csvCell(entry.source),
    ].join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
