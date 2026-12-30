import type { DownloadQueueState, DownloadTask, DownloadTaskInput } from './download-queue';
import type { FileTransferDeps } from './transfer-types';

/** File System Access API 的最小类型面（DOM lib 未内置 showSaveFilePicker）。 */
export interface FileSystemWritableFileStreamLike {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
  truncate(size?: number): Promise<void>;
}
export interface FileSystemFileHandleLike {
  createWritable(): Promise<FileSystemWritableFileStreamLike>;
  remove?(): Promise<void>;
}
export type ShowSaveFilePicker = (options?: { suggestedName?: string }) => Promise<FileSystemFileHandleLike>;

/** 活动流式下载的浏览器端资源；written 为已安全写入磁盘的绝对字节偏移。 */
interface StreamState {
  controller: AbortController;
  writable: FileSystemWritableFileStreamLike;
  handle: FileSystemFileHandleLike;
  written: number;
  finished: boolean;
}

/** DownloadTransfer 提供给流式下载引擎的最小回调面。 */
export interface DownloadStreamHost {
  deps: FileTransferDeps;
  queue(): DownloadQueueState | null;
  isLive(task: DownloadTask): boolean;
  syncProgress(): void;
  settle(): void;
}

/**
 * File System Access API 流式下载引擎：以 fetch + showSaveFilePicker 写入磁盘，
 * 记录已写入偏移并在断线后以 Range 续传；取消时中止句柄并清理临时文件。
 * 按需懒加载（仅单文件下载且浏览器支持该 API 时），避免增大主 chunk。
 */
export class DownloadStreamEngine {
  private readonly streams = new Map<string, StreamState>();

  constructor(private readonly host: DownloadStreamHost) {}

  has(requestId: string): boolean {
    return this.streams.has(requestId);
  }

  /** 单文件下载：用户选择保存位置后流式写入，并跟踪可续传偏移。 */
  async start(job: Omit<DownloadTaskInput, 'requestId'>, picker: Promise<FileSystemFileHandleLike>): Promise<void> {
    const queue = this.host.queue();
    const deps = this.host.deps;
    if (!queue) return;
    const requestId = deps.createRequest('download', job.path);
    const task = queue.add({ requestId, ...job });
    task.streaming = true;
    queue.markDispatched(requestId);
    let handle: FileSystemFileHandleLike;
    try {
      handle = await picker;
    } catch {
      // 用户在保存对话框取消（或 API 不可用）：按本地取消收尾，不发服务端请求。
      deps.deletePending(requestId);
      queue.markedCancelled(requestId);
      this.host.settle();
      return;
    }
    let writable: FileSystemWritableFileStreamLike;
    try {
      writable = await handle.createWritable();
    } catch (error) {
      deps.deletePending(requestId);
      queue.markedFailed(requestId, error instanceof Error ? error.message : String(error));
      this.host.settle();
      return;
    }
    this.streams.set(requestId, { controller: new AbortController(), writable, handle, written: 0, finished: false });
    await this.fetchStream(task, writable, handle, 0, null, null);
  }

  /** SFTP 断线：中止活动流式下载并保留已写入字节；返回是否还有可续传任务。 */
  handleConnectionLost(): boolean {
    const queue = this.host.queue();
    if (!queue) return false;
    let kept = false;
    for (const task of queue.all()) {
      if (!task.streaming || !this.host.isLive(task)) continue;
      const state = this.streams.get(task.requestId);
      if (!state) {
        this.host.deps.deletePending(task.requestId);
        queue.markedCancelled(task.requestId);
        continue;
      }
      state.controller.abort();
      if (state.written > 0) {
        queue.markedResumePending(task.requestId, state.written);
        kept = true;
      } else {
        this.discard(task.requestId);
      }
    }
    return kept;
  }

  /** 断线重连后从已接收偏移续传所有中断的流式下载。 */
  resume(): void {
    const queue = this.host.queue();
    if (!queue) return;
    for (const task of queue.all()) {
      if (!task.streaming || !task.interrupted) continue;
      const state = this.streams.get(task.requestId);
      if (!state) continue;
      queue.markedResumed(task.requestId);
      void this.fetchStream(task, state.writable, state.handle, task.resumeOffset, task.remoteSize, task.remoteMtime);
    }
  }

  /** 用户取消：停止接收字节（保留句柄，待服务端确认后由 cleanup 清理）。 */
  cancel(requestId: string): void {
    this.streams.get(requestId)?.controller.abort();
  }

  /** 取消确认 / 服务端错误 / 中止：丢弃缓冲并尝试删除临时文件。 */
  cleanup(requestId: string): void {
    const state = this.streams.get(requestId);
    if (!state) return;
    state.controller.abort();
    void state.writable.abort().catch(() => undefined);
    void state.handle.remove?.().catch(() => undefined);
    this.streams.delete(requestId);
  }

  /** 全部中止（连接完全关闭 / 会话结束）。 */
  abortAll(): void {
    for (const state of this.streams.values()) {
      state.controller.abort();
      void state.writable.abort().catch(() => undefined);
    }
    this.streams.clear();
  }

  /** 单次流式读取：从 offset 请求剩余字节并写入目标文件；中断/截断转为可续传状态。 */
  private async fetchStream(
    task: DownloadTask,
    writable: FileSystemWritableFileStreamLike,
    handle: FileSystemFileHandleLike,
    offset: number,
    expectedSize: number | null,
    expectedMtime: number | null,
  ): Promise<void> {
    const queue = this.host.queue();
    const deps = this.host.deps;
    const state = this.streams.get(task.requestId);
    if (!state) return;
    const base = deps.downloadUrl(task.kind, task.path, task.requestId);
    if (!base) {
      this.fail(task, deps.localize({ zh: '无法生成下载地址。', en: 'Could not create the download address.' }));
      return;
    }
    const url = new URL(base);
    if (offset > 0) {
      url.searchParams.set('offset', String(offset));
      if (expectedSize !== null && expectedSize !== undefined) url.searchParams.set('expectedSize', String(expectedSize));
      if (expectedMtime !== null && expectedMtime !== undefined) url.searchParams.set('expectedMtime', String(expectedMtime));
    }
    const headers: Record<string, string> = {};
    if (offset > 0) headers.Range = `bytes=${offset}-`;
    const controller = new AbortController();
    state.controller = controller;
    state.written = offset;
    let response: Response;
    try {
      response = await fetch(url.toString(), { headers, signal: controller.signal });
    } catch {
      if (task.cancelling) return;
      if (offset > 0 || state.written > 0) this.interrupt(task, state.written);
      else this.fail(task, deps.localize({ zh: '下载连接中断。', en: 'The download connection was interrupted.' }));
      return;
    }
    if (response.status === 416 || response.status === 409) {
      await this.promptRedownload(task, writable, handle);
      return;
    }
    if (!response.ok || !response.body) {
      this.fail(task, deps.localize({ zh: '下载失败。', en: 'Download failed.' }));
      return;
    }
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        await writable.write(value);
        state.written += value.length;
        queue?.markedProgress(task.requestId, state.written, task.total);
        this.host.syncProgress();
      }
    } catch {
      if (task.cancelling) return;
      if (offset > 0 || state.written > 0) this.interrupt(task, state.written);
      else this.fail(task, deps.localize({ zh: '下载连接中断。', en: 'The download connection was interrupted.' }));
      return;
    }
    // 流提前结束（截断/断线）：保留已写入字节等待续传；否则正常完成。
    if (task.total !== null && state.written !== task.total) {
      this.interrupt(task, state.written);
      return;
    }
    this.finish(task, writable);
  }

  /** 续传前置校验失败（409/416）：远端已变化或已接收数据越界，提示用户重新下载。 */
  private async promptRedownload(
    task: DownloadTask,
    writable: FileSystemWritableFileStreamLike,
    handle: FileSystemFileHandleLike,
  ): Promise<void> {
    if (task.cancelling) return;
    const confirm = await this.host.deps.confirmAction(this.host.deps.localize({
      zh: '远端文件已变化或已接收的数据不再有效，是否重新下载？',
      en: 'The remote file changed or the received data is no longer valid. Redownload from the start?',
    }));
    if (!confirm) {
      this.cancelLocal(task);
      return;
    }
    await writable.truncate(0).catch(() => undefined);
    const state = this.streams.get(task.requestId);
    if (state) state.written = 0;
    this.host.queue()?.markedResumed(task.requestId);
    await this.fetchStream(task, writable, handle, 0, null, null);
  }

  private interrupt(task: DownloadTask, offset: number): void {
    if (task.cancelling) return;
    const wasInterrupted = task.interrupted;
    this.host.queue()?.markedResumePending(task.requestId, offset);
    if (!wasInterrupted) {
      this.host.deps.setStatus({
        zh: '下载已中断，已保留已接收字节，等待续传。',
        en: 'Download interrupted; keeping received bytes and waiting to resume.',
      });
    }
    this.host.syncProgress();
    this.host.settle();
  }

  private finish(task: DownloadTask, writable: FileSystemWritableFileStreamLike): void {
    const state = this.streams.get(task.requestId);
    if (state && !state.finished) {
      state.finished = true;
      void writable.close().catch(() => undefined);
      this.streams.delete(task.requestId);
    }
    this.host.deps.deletePending(task.requestId);
    this.host.queue()?.markedDone(task.requestId);
    this.host.settle();
  }

  private fail(task: DownloadTask, message: string): void {
    const state = this.streams.get(task.requestId);
    if (state) {
      state.controller.abort();
      void state.writable.abort().catch(() => undefined);
      this.streams.delete(task.requestId);
    }
    this.host.deps.deletePending(task.requestId);
    this.host.queue()?.markedFailed(task.requestId, message);
    this.host.settle();
  }

  /** 取消流式任务：中止写入、丢弃缓冲并尝试删除临时文件。 */
  private cancelLocal(task: DownloadTask): void {
    this.cleanup(task.requestId);
    this.host.deps.deletePending(task.requestId);
    this.host.queue()?.markedCancelled(task.requestId);
    this.host.settle();
  }

  private discard(requestId: string): void {
    const state = this.streams.get(requestId);
    if (state) {
      state.controller.abort();
      void state.writable.abort().catch(() => undefined);
      this.streams.delete(requestId);
    }
    this.host.deps.deletePending(requestId);
    this.host.queue()?.markedCancelled(requestId);
  }
}
