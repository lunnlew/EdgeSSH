/**
 * 批量运维（Q3）的 API 客户端与导出下载。
 * 只被按需加载的批量面板引用，不进入入口 chunk，避免首屏体积增长。
 */
import { api, APIError } from '../../../shared/cloud-api';
import { bilingual } from '../../../shared/i18n.ts';
import { clearStepUpToken } from '../../../shared/step-up';

/** 批量修改/删除主机：逐台结果回执，越权或不存在的主机单独列明，不影响其余主机。 */
export interface HostBulkFailure { id: string; status: number; reason: string }
export interface HostBulkUpdateResult { updated: number; total: number; failed: HostBulkFailure[] }
export interface HostBulkDeleteResult { deleted: number; total: number; failed: HostBulkFailure[] }

/** 批量打标签（合并语义：与既有标签取并集）/ 改分组（替换）；未提供的字段保持不变。 */
export const bulkUpdateHosts = (ids: string[], input: { tags?: string[]; group?: string }): Promise<HostBulkUpdateResult> =>
  api('/api/hosts/bulk', 'PATCH', { ids, ...input });

/** 批量删除：需要显式确认参数；删除会清除该主机保存的凭据并逐台写入审计。 */
export const bulkDeleteHosts = (ids: string[]): Promise<HostBulkDeleteResult> =>
  api('/api/hosts/bulk', 'DELETE', { ids, confirm: true });

/** 主机库导出路径：csv 元数据清单 / ssh-config 连接配置；两者均不含任何凭据。 */
export function hostsExportPath(format: 'csv' | 'ssh-config'): string {
  return `/api/hosts/export?format=${format}`;
}

export async function fetchHostsExport(format: 'csv' | 'ssh-config'): Promise<{ filename: string; blob: Blob }> {
  const response = await fetch(hostsExportPath(format), { credentials: 'same-origin' });
  if (!response.ok) {
    let message = bilingual('导出主机清单失败，请重试。', "Failed to export the host inventory. Please try again.");
    try {
      const data = await response.json() as { error?: string };
      if (typeof data.error === 'string' && data.error) message = data.error;
    } catch { /* 非 JSON 错误响应沿用默认文案。 */ }
    if (response.status === 401) {
      clearStepUpToken();
      window.dispatchEvent(new Event('auth-required'));
    }
    throw new APIError(message, response.status);
  }
  const disposition = response.headers.get('Content-Disposition') ?? '';
  const match = /filename="([^"]+)"/.exec(disposition);
  return {
    filename: match?.[1] ?? (format === 'csv' ? 'edgessh-hosts.csv' : 'edgessh-hosts.sshconfig'),
    blob: await response.blob(),
  };
}

/** 触发浏览器下载（与审计/备份导出一致的 Blob 下载方式）。 */
export async function downloadHostsExport(format: 'csv' | 'ssh-config'): Promise<void> {
  const { filename, blob } = await fetchHostsExport(format);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
