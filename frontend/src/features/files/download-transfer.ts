import type {
  DownloadProgressView, DownloadQueueState, DownloadTask, DownloadTaskInput,
} from './download-queue';
import {
  validateName, entryPath, joinPath, numberValue, sizeExceedsLimit, transferSize,
  type JsonRecord, type SFTPEntry,
} from './model';
import type { FileTransferDeps, TransferHost } from './transfer-types';
import type { DownloadStreamEngine, FileSystemFileHandleLike, ShowSaveFilePicker } from './download-stream';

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
  /** File System Access API 流式下载引擎：仅在需要时懒加载，避免增大主 chunk。 */
  private engine: DownloadStreamEngine | null = null;
  private engineLoading: Promise<DownloadStreamEngine> | null = null;

  constructor(deps: FileTransferDeps, host: TransferHost) {
    this.deps = deps;
    this.host = host;
  }

  hasWork(): boolean {
    return this.queue?.hasLive() === true;
  }

  /** 是否有可断线续传的流式下载（连接断开后等待重连续传）。 */
  hasResumable(): boolean {
    return this.queue?.all().some((task) => task.streaming && this.module?.isLiveTask(task) === true) === true;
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
    const job = planned.jobs[0];
    // 单个文件 + File System Access API：流式写入并支持断点续传；其余回退原生下载。
    if (this.canStreamResume() && planned.jobs.length === 1 && job.kind === 'file') {
      const picker = this.openSavePicker(job.name);
      void this.startStreaming(job, picker)
        .catch(() => this.deps.showError(this.deps.localize({ zh: '下载失败。', en: 'Download failed.' })))
        .finally(() => { this.loadingSelected = false; });
      return;
    }
    this.deps.setStatus({
      zh: '此浏览器不支持断点续传，已用原生下载。',
      en: 'Resumable downloads unsupported; using the native download.',
    });
    void this.startSelected(planned.jobs)
      .catch(() => this.deps.showError(this.deps.localize({ zh: '下载失败。', en: 'Download failed.' })))
      .finally(() => { this.loadingSelected = false; });
  }

  abort(): void {
    this.engine?.abortAll();
    this.queue?.clear();
    this.deps.closeDownloads();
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
      this.cancelStreaming(task);
      return true;
    }
    if (this.queue.activeTask()?.requestId === requestId) {
      this.deps.setStatus({ zh: '正在取消传输…', en: 'Cancelling transfer…' });
    }
    // 流式下载立即停止接收字节（保留待清理的句柄），服务端确认后再清理。
    this.engine?.cancel(requestId);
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
    const mtime = numberValue(message.mtime);
    this.queue.markedStarted(task.requestId, size, mtime);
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
    this.engine?.cleanup(requestId);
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
    this.engine?.cleanup(requestId);
    this.deps.deletePending(requestId);
    this.queue.markedCancelled(requestId);
    this.deps.closeDownload(requestId);
    this.pump();
    this.settle();
  }

  /**
   * SFTP 断线：中止活动流式下载并保留已写入字节（等待重连续传），
   * 无 File System Access API 的原生下载无法续传，直接收尾。
   * 返回是否还有可续传任务。
   */
  handleConnectionLost(): boolean {
    if (!this.queue) return false;
    let kept = false;
    for (const task of this.queue.all()) {
      if (task.streaming) continue;
      if (this.isLive(task)) {
        this.deps.deletePending(task.requestId);
        this.queue.markedCancelled(task.requestId);
      }
    }
    this.deps.closeDownloads();
    if (this.engine) kept = this.engine.handleConnectionLost();
    this.settle();
    return kept;
  }

  /** 断线重连后从已接收偏移续传所有中断的流式下载。 */
  resume(): void {
    this.engine?.resume();
  }

  /** 取消尚未派发的流式任务（用户取消保存对话框等）：本地清理并标记取消。 */
  private cancelStreaming(task: DownloadTask): void {
    this.engine?.cleanup(task.requestId);
    this.deps.deletePending(task.requestId);
    this.queue?.markedCancelled(task.requestId);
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

  private async startStreaming(job: Omit<DownloadTaskInput, 'requestId'>, picker: Promise<FileSystemFileHandleLike>): Promise<void> {
    try {
      await this.ensureQueue();
      if (!this.engine && !this.engineLoading) {
        this.engineLoading = import('./download-stream').then((module) => {
          this.engine = new module.DownloadStreamEngine({
            deps: this.deps,
            queue: () => this.queue,
            isLive: (task) => this.module?.isLiveTask(task) === true,
            syncProgress: () => this.syncProgress(),
            settle: () => this.settle(),
          });
          return this.engine;
        }).catch((error: unknown) => {
          this.engineLoading = null;
          throw error;
        });
      }
      const engine = this.engine ?? await this.engineLoading!;
      await engine.start(job, picker);
    } catch {
      this.deps.showError(this.deps.localize({ zh: '无法加载下载队列。', en: 'Could not load the download queue.' }));
    }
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

  private canStreamResume(): boolean {
    return typeof window !== 'undefined' && typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function';
  }

  private openSavePicker(name: string): Promise<FileSystemFileHandleLike> {
    const picker = (window as unknown as { showSaveFilePicker?: ShowSaveFilePicker }).showSaveFilePicker;
    if (!picker) return Promise.reject(new Error('File System Access API is not available'));
    return picker({ suggestedName: name });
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
