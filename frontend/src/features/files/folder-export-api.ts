/**
 * 大目录后台导出（B2）的客户端 API：文件页按需懒加载，避免增加入口 chunk。
 * 创建/重试/下载在服务端启用 MFA 时要求 step-up，复用 shared/cloud-api 的自动二次验证流程。
 */
import { api, APIError, performRequest } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import { clearStepUpToken, requestStepUpToken } from '../../shared/step-up';

export type FolderExportStatus = 'pending' | 'running' | 'ready' | 'failed' | 'cancelled' | 'expired';

export interface FolderExportTask {
  id: string;
  hostId: string;
  path: string;
  filename: string;
  status: FolderExportStatus;
  sizeBytes: number;
  processedBytes: number;
  fileCount: number;
  processedFiles: number;
  error: string | null;
  etag: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  expiresAt: number;
  updatedAt: number;
}

export const createFolderExport = (hostId: string, path: string): Promise<{ export: FolderExportTask }> =>
  api('/api/folder-exports', 'POST', { hostId, path });

export const listFolderExports = (hostId: string): Promise<{ exports: FolderExportTask[] }> =>
  api(`/api/folder-exports?hostId=${encodeURIComponent(hostId)}`);

export const getFolderExport = (id: string): Promise<{ export: FolderExportTask }> =>
  api(`/api/folder-exports/${encodeURIComponent(id)}`);

export const cancelFolderExport = (id: string): Promise<{ export: FolderExportTask }> =>
  api(`/api/folder-exports/${encodeURIComponent(id)}/cancel`, 'POST', {});

export const retryFolderExport = (id: string): Promise<{ export: FolderExportTask }> =>
  api(`/api/folder-exports/${encodeURIComponent(id)}/retry`, 'POST', {});

interface WritableLike {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}
interface FileHandleLike {
  createWritable(): Promise<WritableLike>;
}
type SavePicker = (options?: { suggestedName?: string }) => Promise<FileHandleLike>;

function filenameFromDisposition(disposition: string, fallback: string): string {
  const extended = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (extended) {
    try { return decodeURIComponent(extended[1].trim()); } catch { /* 回退 ASCII 文件名 */ }
  }
  const plain = /filename="([^"]+)"/.exec(disposition);
  return plain?.[1] || fallback;
}

async function errorFromResponse(response: Response, fallback: string): Promise<APIError> {
  let message = fallback;
  let code: string | undefined;
  try {
    const data = await response.json() as { error?: unknown; code?: unknown };
    if (typeof data.error === 'string' && data.error) message = data.error;
    if (typeof data.code === 'string') code = data.code;
  } catch { /* 非 JSON 错误响应沿用默认文案。 */ }
  if (response.status === 401) {
    clearStepUpToken();
    window.dispatchEvent(new Event('auth-required'));
  }
  return new APIError(message, response.status, code);
}

/**
 * 下载已就绪的后台导出 ZIP：遇到 403 step_up_required 自动完成二次验证并重试一次。
 * 支持 File System Access API 时流式写入磁盘（不在内存聚合大文件）；否则回退为 Blob 下载。
 */
export async function downloadFolderExport(id: string): Promise<void> {
  const path = `/api/folder-exports/${encodeURIComponent(id)}/download`;
  const perform = () => performRequest(path, 'GET', undefined, true);
  let response = await perform();
  if (response.status === 403) {
    const data = await response.clone().json().catch(() => ({}) as Record<string, unknown>) as Record<string, unknown>;
    if (data.code === 'step_up_required' || data.stepUp === 'otp') {
      const token = await requestStepUpToken();
      if (!token) throw new APIError(bilingual('已取消二次验证，请稍后重试。', "Verification was cancelled. Please try again later."), 403);
      response = await perform();
    }
  }
  if (!response.ok) throw await errorFromResponse(response, bilingual('下载后台导出失败，请重试。', "Failed to download the background export. Please try again."));
  clearStepUpToken();
  const filename = filenameFromDisposition(
    response.headers.get('Content-Disposition') ?? '',
    `export-${id.slice(0, 8)}.zip`,
  );
  const picker = typeof window === 'undefined'
    ? undefined
    : (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  if (typeof picker === 'function' && response.body) {
    let handle: FileHandleLike;
    try {
      handle = await picker({ suggestedName: filename });
    } catch {
      await response.body.cancel().catch(() => undefined);
      return;
    }
    const writable = await handle.createWritable();
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) await writable.write(value);
      }
      await writable.close();
    } catch (error) {
      await writable.abort().catch(() => undefined);
      throw error instanceof Error ? error : new Error(bilingual('下载后台导出失败，请重试。', "Failed to download the background export. Please try again."));
    }
    return;
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
