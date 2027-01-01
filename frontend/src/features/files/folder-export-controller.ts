import type { LocalizedText, SFTPEntry } from './model';
import { bilingual } from '../../shared/i18n.ts';
import { entryPath } from './model';

export interface FolderExportDeps {
  elements: { queue: HTMLElement };
  getLanguage: () => string;
  localize: (copy: LocalizedText) => string;
  setStatus: (copy: LocalizedText) => void;
  showError: (message: string) => void;
  cwd: () => string;
  selectedEntry: () => SFTPEntry | null;
  selectedEntries: () => SFTPEntry[];
}

interface FolderExportTask {
  id: string;
  hostId: string;
  path: string;
  filename: string;
  status: 'pending' | 'running' | 'ready' | 'failed' | 'cancelled' | 'expired';
  sizeBytes: number;
  processedBytes: number;
  fileCount: number;
  processedFiles: number;
  error: string | null;
  createdAt: number;
  finishedAt: number | null;
  expiresAt: number;
  updatedAt: number;
}

type ExportApi = typeof import('./folder-export-api');

const POLL_INTERVAL_MS = 1500;

function formatBytes(bytes: number): string {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${Math.round(value)} B`;
}

/**
 * 大目录后台导出（B2）控制器：文件页按需懒加载 API 模块，管理任务列表、
 * 轮询进度与下载/取消/重试操作，状态渲染在文件状态栏的导出队列中。
 */
export class FolderExportController {
  private readonly deps: FolderExportDeps;
  private hostId: string | null = null;
  private tasks: FolderExportTask[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private modulePromise: Promise<ExportApi> | null = null;
  private refreshing = false;
  private creating = false;
  private destroyed = false;

  constructor(deps: FolderExportDeps) {
    this.deps = deps;
  }

  setHostId(hostId: string | null): void {
    if (this.hostId === hostId) return;
    this.hostId = hostId;
    this.tasks = [];
    this.stopPolling();
    this.render();
    if (hostId) void this.refresh();
  }

  setLanguage(): void {
    this.render();
  }

  destroy(): void {
    this.destroyed = true;
    this.stopPolling();
  }

  canExportSelected(): boolean {
    if (!this.hostId) return false;
    const selected = this.deps.selectedEntries();
    return selected.length === 1 && selected[0]?.type === 'directory';
  }

  async exportSelected(): Promise<void> {
    if (this.creating) return;
    if (!this.hostId) {
      this.deps.showError(this.deps.localize({
        zh: '后台打包导出需要连接已保存的主机（临时连接不支持）。',
        en: 'Background export requires a saved host connection (temporary connections are not supported).',
      }));
      return;
    }
    const selected = this.deps.selectedEntries();
    const entry = selected.length === 1 ? selected[0] : null;
    if (!entry || entry.type !== 'directory') {
      this.deps.showError(this.deps.localize({
        zh: '请选择单个目录后再使用后台打包导出。',
        en: 'Select a single folder to use background export.',
      }));
      return;
    }
    this.creating = true;
    const hostId = this.hostId;
    this.deps.setStatus({ zh: '正在创建后台导出任务…', en: 'Creating background export task…' });
    try {
      const api = await this.loadApi();
      const result = await api.createFolderExport(hostId, entryPath(this.deps.cwd(), entry));
      if (this.destroyed || this.hostId !== hostId) return;
      this.upsert(result.export);
      this.deps.setStatus({
        zh: `已创建后台导出任务：${result.export.filename}，打包完成后可在此下载。`,
        en: `Background export created: ${result.export.filename}. Download it here once ready.`,
      });
      this.schedulePoll();
    } catch (error) {
      this.deps.showError(error instanceof Error ? error.message : this.deps.localize({
        zh: '创建后台导出任务失败，请稍后重试。',
        en: 'Failed to create the background export task; try again later.',
      }));
    } finally {
      this.creating = false;
    }
  }

  async refresh(): Promise<void> {
    if (this.refreshing || !this.hostId || this.destroyed) return;
    this.refreshing = true;
    const hostId = this.hostId;
    try {
      const api = await this.loadApi();
      const result = await api.listFolderExports(hostId);
      if (this.destroyed || this.hostId !== hostId) return;
      this.tasks = Array.isArray(result?.exports) ? result.exports : [];
      this.render();
    } catch {
      // 后台轮询失败不弹出错误横幅，保留已有任务列表并稍后重试。
    } finally {
      this.refreshing = false;
      if (this.hasActiveTask()) this.schedulePoll();
    }
  }

  private loadApi(): Promise<ExportApi> {
    this.modulePromise ??= import('./folder-export-api').catch((error: unknown) => {
      this.modulePromise = null;
      throw error;
    });
    return this.modulePromise;
  }

  private upsert(task: FolderExportTask): void {
    const index = this.tasks.findIndex((item) => item.id === task.id);
    if (index >= 0) this.tasks[index] = task;
    else this.tasks = [task, ...this.tasks];
    this.render();
  }

  private hasActiveTask(): boolean {
    return this.tasks.some((task) => task.status === 'pending' || task.status === 'running');
  }

  private schedulePoll(): void {
    if (this.destroyed || !this.hostId || !this.hasActiveTask()) {
      this.stopPolling();
      return;
    }
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh().then(() => {
        if (!this.destroyed && this.hasActiveTask()) this.schedulePoll();
      });
    }, POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async cancelTask(id: string): Promise<void> {
    try {
      const api = await this.loadApi();
      const result = await api.cancelFolderExport(id);
      this.upsert(result.export);
      this.deps.setStatus({ zh: '已取消后台导出任务。', en: 'Background export cancelled.' });
    } catch (error) {
      this.deps.showError(error instanceof Error ? error.message : this.deps.localize({
        zh: '取消后台导出失败，请稍后重试。',
        en: 'Failed to cancel the background export; try again later.',
      }));
    }
  }

  private async retryTask(id: string): Promise<void> {
    try {
      const api = await this.loadApi();
      const result = await api.retryFolderExport(id);
      this.upsert(result.export);
      this.deps.setStatus({ zh: '已重新提交后台导出任务。', en: 'Background export queued again.' });
      this.schedulePoll();
    } catch (error) {
      this.deps.showError(error instanceof Error ? error.message : this.deps.localize({
        zh: '重试后台导出失败，请稍后重试。',
        en: 'Failed to retry the background export; try again later.',
      }));
    }
  }

  private async downloadTask(id: string): Promise<void> {
    this.deps.setStatus({ zh: '正在下载后台导出…', en: 'Downloading background export…' });
    try {
      const api = await this.loadApi();
      await api.downloadFolderExport(id);
      this.deps.setStatus({ zh: '后台导出下载已开始。', en: 'Background export download started.' });
    } catch (error) {
      this.deps.showError(error instanceof Error ? error.message : this.deps.localize({
        zh: '下载后台导出失败，请稍后重试。',
        en: 'Failed to download the background export; try again later.',
      }));
    }
  }

  private statusText(task: FolderExportTask): string {
    const zh = this.deps.getLanguage().toLowerCase().startsWith('zh');
    if (task.status === 'pending') return zh ? '排队中' : 'Queued';
    if (task.status === 'running') {
      const percent = task.sizeBytes > 0
        ? Math.min(100, Math.round((task.processedBytes / task.sizeBytes) * 100))
        : 0;
      const files = task.fileCount > 0 ? `${task.processedFiles}/${task.fileCount}` : `${task.processedFiles}`;
      return zh
        ? `打包中 ${percent}% · ${files} 文件 · ${formatBytes(task.processedBytes)}`
        : `Packing ${percent}% · ${files} files · ${formatBytes(task.processedBytes)}`;
    }
    if (task.status === 'ready') {
      return zh
        ? `已就绪 · ${formatBytes(task.sizeBytes)} · 有效至 ${new Date(task.expiresAt).toLocaleString()}`
        : `Ready · ${formatBytes(task.sizeBytes)} · until ${new Date(task.expiresAt).toLocaleString()}`;
    }
    if (task.status === 'failed') {
      return zh ? `失败：${task.error || bilingual('未知错误', "Unknown error")}` : `Failed: ${task.error || 'Unknown error'}`;
    }
    if (task.status === 'cancelled') return zh ? '已取消' : 'Cancelled';
    return zh ? '已过期' : 'Expired';
  }

  private render(): void {
    const container = this.deps.elements.queue;
    if (this.tasks.length === 0) {
      container.hidden = true;
      container.replaceChildren();
      return;
    }
    container.hidden = false;
    const zh = this.deps.getLanguage().toLowerCase().startsWith('zh');
    const fragment = document.createDocumentFragment();
    for (const task of this.tasks) {
      const item = document.createElement('div');
      item.className = 'file-download-queue-row file-export-queue-row';
      item.dataset.exportId = task.id;
      item.setAttribute('role', 'listitem');
      const name = document.createElement('span');
      name.className = 'file-download-queue-name';
      name.textContent = task.filename;
      name.title = task.path;
      const status = document.createElement('span');
      status.className = 'file-download-queue-status';
      status.textContent = this.statusText(task);
      status.title = status.textContent;
      const actions = document.createElement('div');
      actions.className = 'file-export-actions';
      const addButton = (label: LocalizedText, aria: LocalizedText, action: () => void): void => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'file-download-queue-cancel';
        button.textContent = this.deps.localize(label);
        button.setAttribute('aria-label', `${this.deps.localize(aria)} ${task.filename}`);
        button.addEventListener('click', action);
        actions.append(button);
      };
      if (task.status === 'ready') {
        addButton({ zh: '下载', en: 'Download' }, { zh: '下载后台导出', en: 'Download background export' }, () => {
          void this.downloadTask(task.id);
        });
      } else if (task.status === 'pending' || task.status === 'running') {
        addButton({ zh: '取消', en: 'Cancel' }, { zh: '取消后台导出', en: 'Cancel background export' }, () => {
          void this.cancelTask(task.id);
        });
      } else {
        addButton({ zh: '重试', en: 'Retry' }, { zh: '重试后台导出', en: 'Retry background export' }, () => {
          void this.retryTask(task.id);
        });
      }
      item.append(name, status, actions);
      fragment.append(item);
    }
    container.replaceChildren(fragment);
  }
}
