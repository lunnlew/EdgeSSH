import type {
  DownloadProgressView, DownloadQueueState, DownloadTask, DownloadTaskInput,
} from './download-queue';
import {
  validateName, entryPath, joinPath, numberValue, sizeExceedsLimit, transferSize,
  type JsonRecord, type SFTPEntry,
} from './model';
import type { FileTransferDeps, TransferHost } from './transfer-types';

type DownloadQueueModule = typeof import('./download-queue');

/** 下载通道：交给浏览器原生 HTTP 下载，支持浏览器端调度与服务端有界队列，并跟踪批量聚合进度。 */
export class DownloadTransfer {
  private readonly deps: FileTransferDeps;
  private readonly host: TransferHost;
  /** 队列模块按需懒加载，避免首次打开文件管理器就增加主 chunk 体积。 */
  private module: DownloadQueueModule | null = null;
  private queue: DownloadQueueState | null = null;
  private queueLoading: Promise<DownloadQueueState> | null = null;
  private loadingSelected = false;

  constructor(deps: FileTransferDeps, host: TransferHost) {
    this.deps = deps;
    this.host = host;
  }

  hasWork(): boolean {
    return this.queue?.hasLive() === true;
  }

  stateCancelling(): boolean | null {
    const active = this.queue?.activeTask();
    return active ? active.cancelling : null;
  }

  progressFlags(): { cancelling: boolean; endSent: boolean } {
    return { cancelling: this.queue?.activeTask()?.cancelling === true, endSent: false };
  }

  requestId(): string | null {
    return this.queue?.activeTask()?.requestId ?? null;
  }

  setLanguage(): void {
    this.syncProgress();
  }

  downloadSelected(): void {
    if (this.loadingSelected) return;
    if (!this.deps.isReady() || !this.host.canQueueDownload()) return;
    const entries = this.deps.selectedEntries();
    if (entries.length === 0) return;
    const planned = this.planJobs(entries);
    if (planned.jobs.length === 0) {
      if (planned.oversized) {
        this.deps.showError(this.deps.localize({ zh: '文件不能超过 2 GiB。', en: 'Files cannot exceed 2 GiB.' }));
      } else if (planned.invalidFolder) {
        this.deps.showError(this.deps.localize({ zh: '文件夹名称无效。', en: 'The folder name is invalid.' }));
      }
      return;
    }
    this.loadingSelected = true;
    void this.startSelected(planned.jobs)
      .catch(() => this.deps.showError(this.deps.localize({ zh: '下载失败。', en: 'Download failed.' })))
      .finally(() => { this.loadingSelected = false; });
  }

  abort(): void {
    this.queue?.clear();
    this.deps.renderDownloadProgress(null);
  }

  /** 取消当前进度条对应的活跃/排队任务（工具栏取消按钮）。 */
  requestCancel(): boolean {
    const task = this.queue?.activeTask();
    if (!task) return false;
    return this.cancelTask(task.requestId);
  }

  /** 取消指定任务：排队/活跃任务通知服务端；浏览器端等待中的任务直接移除。 */
  cancelTask(requestId: string): boolean {
    if (!this.queue) return false;
    const result = this.queue.requestCancel(requestId);
    if (!result) return false;
    const { task, immediate } = result;
    if (immediate) {
      this.deps.deletePending(requestId);
      this.pump();
      this.settle();
      return true;
    }
    if (this.queue.activeTask()?.requestId === requestId) {
      this.deps.setStatus({ zh: '正在取消传输…', en: 'Cancelling transfer…' });
    }
    this.sendCancel(task);
    this.syncProgress();
    return true;
  }

  handleDownloadQueued(message: JsonRecord): void {
    const task = this.match(message);
    if (!task || !this.queue) return;
    const position = numberValue(message.position);
    const queueLength = numberValue(message.queueLength);
    this.queue.markedQueued(
      task.requestId,
      position !== null && position > 0 ? position : 1,
      queueLength !== null && queueLength > 0 ? queueLength : 1,
    );
    if (task.cancelling) this.sendCancel(task);
    this.syncProgress();
  }

  handleDownloadActive(message: JsonRecord): void {
    const task = this.match(message);
    if (!task || !this.queue) return;
    this.queue.markedActive(task.requestId);
    if (task.cancelling) this.sendCancel(task);
    this.syncProgress();
  }

  handleDownloadStart(message: JsonRecord): void {
    const task = this.match(message);
    if (!task || !this.queue) return;
    const size = numberValue(message.size);
    this.queue.markedStarted(task.requestId, size);
    if (task.cancelling) this.sendCancel(task);
    this.syncProgress();
  }

  handleDownloadProgress(message: JsonRecord): void {
    const task = this.match(message);
    if (!task || !this.queue || task.cancelling) return;
    const loaded = numberValue(message.loaded) ?? numberValue(message.transferred)
      ?? numberValue(message.sent) ?? numberValue(message.bytes) ?? 0;
    const total = numberValue(message.total) ?? numberValue(message.size) ?? task.expectedSize;
    this.queue.markedProgress(task.requestId, loaded, total);
    this.syncProgress();
  }

  handleDownloadDone(message: JsonRecord): void {
    const task = this.match(message);
    if (!task || !this.queue) return;
    this.deps.deletePending(task.requestId);
    if (task.cancelling) {
      this.queue.markedCancelled(task.requestId);
      this.deps.closeDownload(task.requestId);
    } else {
      this.queue.markedDone(task.requestId);
    }
    this.pump();
    this.settle();
  }

  /** 处理下载相关的服务端错误；返回 false 表示不属于下载请求。 */
  handleServerError(_message: JsonRecord, requestId: string, serverMessage: string): boolean {
    const task = this.match(requestId);
    if (!task || !this.queue || !this.isLive(task)) return false;
    this.deps.deletePending(requestId);
    this.queue.markedFailed(requestId, serverMessage);
    this.deps.closeDownload(requestId);
    this.pump();
    this.settle();
    return true;
  }

  handleTransferCancelled(message: JsonRecord): void {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const task = this.match(requestId);
    if (!task || !this.queue || !this.isLive(task)) return;
    this.deps.deletePending(requestId);
    this.queue.markedCancelled(requestId);
    this.deps.closeDownload(requestId);
    this.pump();
    this.settle();
  }

  private async startSelected(jobs: Array<Omit<DownloadTaskInput, 'requestId'>>): Promise<void> {
    let queue: DownloadQueueState;
    try {
      queue = await this.ensureQueue();
    } catch {
      this.deps.showError(this.deps.localize({ zh: '无法加载下载队列。', en: 'Could not load the download queue.' }));
      return;
    }
    if (!this.deps.isReady() || !this.host.canQueueDownload()) return;
    if (!queue.hasLive()) this.deps.closeDownloads();
    for (const job of jobs) {
      const requestId = this.deps.createRequest('download', job.path);
      queue.add({ requestId, ...job });
    }
    this.pump();
    this.settle();
  }

  private ensureQueue(): Promise<DownloadQueueState> {
    if (this.queue) return Promise.resolve(this.queue);
    if (!this.queueLoading) {
      this.queueLoading = import('./download-queue').then((module) => {
        this.module = module;
        this.queue = new module.DownloadQueueState();
        return this.queue;
      }).catch((error: unknown) => {
        this.queueLoading = null;
        throw error;
      });
    }
    return this.queueLoading;
  }

  private isLive(task: DownloadTask): boolean {
    return this.module?.isLiveTask(task) === true;
  }

  private planJobs(entries: readonly SFTPEntry[]): {
    jobs: Array<Omit<DownloadTaskInput, 'requestId'>>;
    oversized: boolean;
    invalidFolder: boolean;
  } {
    const jobs: Array<Omit<DownloadTaskInput, 'requestId'>> = [];
    let oversized = false;
    let invalidFolder = false;
    for (const entry of entries) {
      if (entry.type === 'file') {
        if (sizeExceedsLimit(entry.size)) {
          oversized = true;
          continue;
        }
        let path: string;
        try { path = entryPath(this.deps.cwd(), entry); } catch { continue; }
        jobs.push({
          kind: 'file', path, name: entry.name, folderRoot: null, expectedSize: transferSize(entry.size),
        });
      } else if (entry.type === 'directory') {
        try {
          const rootName = validateName(entry.name);
          jobs.push({
            kind: 'folder', path: joinPath(this.deps.cwd(), rootName), name: `${rootName}.zip`,
            folderRoot: rootName, expectedSize: null,
          });
        } catch {
          invalidFolder = true;
        }
      }
    }
    return { jobs, oversized, invalidFolder };
  }

  /** 按服务端容量（1 活跃 + 3 排队）派发 HTTP 下载请求，多余任务保留在浏览器端等待。 */
  private pump(): void {
    const queue = this.queue;
    if (!queue) return;
    for (;;) {
      const task = queue.nextToDispatch();
      if (!task) break;
      queue.markDispatched(task.requestId);
      const url = this.deps.downloadUrl(task.kind, task.path, task.requestId);
      if (!url) {
        this.deps.deletePending(task.requestId);
        queue.markedFailed(task.requestId, this.deps.localize({
          zh: '无法生成下载地址。', en: 'Could not create the download address.',
        }));
        continue;
      }
      this.deps.openDownload(url, task.requestId);
    }
  }

  private sendCancel(task: DownloadTask): void {
    if (task.cancelSent || !task.dispatched || task.phase === 'pending' || !this.deps.isSocketOpen()) return;
    task.cancelSent = true;
    this.deps.send({ type: 'sftp_download_cancel', requestId: task.requestId });
  }

  private settle(): void {
    if (!this.queue) return;
    if (this.queue.hasLive()) {
      this.syncProgress();
    } else {
      this.finishBatch();
    }
    this.deps.updateControls();
  }

  private syncProgress(): void {
    if (!this.queue || !this.module) return;
    const view: DownloadProgressView | null = this.module.buildDownloadProgressView(this.queue.all());
    this.deps.renderDownloadProgress(view);
  }

  private finishBatch(): void {
    if (!this.queue || !this.module) return;
    const tasks = this.queue.all();
    this.deps.renderDownloadProgress(null);
    if (tasks.length === 1 && tasks[0].phase === 'failed') {
      this.deps.showError(tasks[0].error ?? this.deps.localize({ zh: '下载失败。', en: 'Download failed.' }));
      return;
    }
    const status = this.module.finalDownloadStatus(tasks);
    if (status) this.deps.setStatus(status);
  }

  private match(message: JsonRecord | string): DownloadTask | undefined {
    const requestId = typeof message === 'string'
      ? message
      : typeof message.requestId === 'string' ? message.requestId : '';
    return this.queue?.find(requestId);
  }
}
