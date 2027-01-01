import { bilingual } from '../../shared/i18n.ts';
export function formatTokenTime(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export function formatTokenLastUsed(lastUsedAt: number | null | undefined): string {
  const used = typeof lastUsedAt === 'number' && Number.isFinite(lastUsedAt)
    ? formatTokenTime(lastUsedAt) : null;
  return bilingual(`最后使用：${used ?? '从未使用'}`, `Last used: ${used ?? 'never used'}`);
}
