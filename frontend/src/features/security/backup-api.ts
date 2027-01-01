/**
 * 云端加密备份（C5）的 API 客户端：只有懒加载的「安全与审计」面板使用。
 * 单独成模块避免把这些函数随 shared/cloud-api 带进入口 chunk。
 */
import { api, APIError, performRequest } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import { clearStepUpToken, requestStepUpToken } from '../../shared/step-up';

/** 快照元数据（不含凭据，服务端只保留时间/大小/计数/结果）。 */
export interface BackupJobSummary {
  id: string;
  trigger: 'cron' | 'manual';
  status: 'ok' | 'failed';
  sizeBytes: number;
  hostCount: number;
  keychainCount: number;
  /** 自动化资产三段计数：仅手动触发响应返回（列表读取的是 D1 元数据列，不含这三段）。 */
  snippetCount?: number;
  forwardRuleCount?: number;
  scheduledJobCount?: number;
  error?: string;
  createdAt: number;
}

export interface BackupListStatus {
  enabled: boolean;
  configured: boolean;
  intervalMinutes: number;
  retention: number;
  backups: BackupJobSummary[];
}

export const listBackups = (): Promise<BackupListStatus> => api('/api/backups');
export const triggerBackup = (): Promise<{ ok: boolean; backup: BackupJobSummary; deleted: number }> =>
  api('/api/backups', 'POST', {});

/**
 * 下载云端快照数据文件（edgessh-backup-data）：服务端解密后经 HTTPS 返回，
 * 与导出私钥同属敏感操作；403 step_up_required 时自动完成二次验证并重试。
 */
export async function fetchBackupSnapshot(id: string): Promise<{ filename: string; text: string }> {
  const perform = () => performRequest(`/api/backups/${encodeURIComponent(id)}/download`, 'POST', {}, true);
  let response = await perform();
  if (response.status === 403) {
    const data = await response.json().catch(() => ({}) as Record<string, unknown>) as Record<string, unknown>;
    if (data.code === 'step_up_required' || data.stepUp === 'otp') {
      const token = await requestStepUpToken();
      if (!token) throw new APIError(bilingual('已取消二次验证，请稍后重试。', "Verification was cancelled. Please try again later."), 403);
      response = await perform();
    }
  }
  if (!response.ok) {
    let message = bilingual('下载备份快照失败，请重试。', "Failed to download the backup snapshot. Please try again.");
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
    filename: match?.[1] ?? `edgessh-backup-data-${id}.json`,
    text: await response.text(),
  };
}
