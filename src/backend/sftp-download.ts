import { SFTP_OPEN_FLAGS, getSFTPFileKind, type SFTPAttrs, type SFTPClient } from '../ssh/sftp';
import { DOWNLOAD_TIMEOUT_MESSAGE, SFTPConflictError, SFTPRangeNotSatisfiableError } from './sftp-errors';
import { MAX_DOWNLOAD_DURATION_MS, MAX_DOWNLOAD_SIZE, MAX_QUEUED_DOWNLOADS } from './sftp-limits';
import { createDownloadStream, readFileChunks, readRemoteFile, scanFolderZip } from './sftp-download-read';
import { assertTextFileSize, TextFileDecoder } from './text-file';
import type { DownloadState, SendBinary, SendJSON } from './sftp-types';
import { zipArchiveChunks, zipArchiveSize, type ZipStreamEntry } from './zip-stream';

export interface DownloadStreamResult {
  stream: ReadableStream<Uint8Array>;
  filename: string;
  size: number | null;
  mtime: number | null;
  /** 本次响应从该绝对字节偏移开始输出（浏览器 Range 续传）。 */
  offset: number;
}

interface QueuedDownload {
  state: DownloadState;
  resolve: (state: DownloadState) => void;
  reject: (error: Error) => void;
  announcedPosition?: number;
  announcedLength?: number;
}

/** 任务在等待队列中被取消；取消消息已在 cancelDownload 中发送，操作流程不再重复报错。 */
class DownloadQueueCancelledError extends Error {
  constructor() {
    super('Download cancelled');
    this.name = 'DownloadQueueCancelledError';
  }
}

export interface SftpDownloadHost {
  client(): SFTPClient;
  sendJSON: SendJSON;
  sendBinary: SendBinary;
  assertReady(): void;
  validatePath(path: string): void;
  safeSize(attrs: SFTPAttrs): number | null;
  reportError(operation: string, error: unknown, requestId?: string): void;
}

/** SFTP 下载状态机：有界排队、单活跃下载、二进制 CLI 下载、浏览器 HTTP 流、在线文本读取与取消。 */
export class SftpDownloadManager {
  private active: DownloadState | null = null;
  private activeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly queue: QueuedDownload[] = [];
  private maxQueued: number;

  constructor(
    private readonly host: SftpDownloadHost,
    private readonly maxDurationMs = MAX_DOWNLOAD_DURATION_MS,
    maxQueued = MAX_QUEUED_DOWNLOADS,
  ) {
    this.maxQueued = Number.isFinite(maxQueued) ? Math.max(0, Math.floor(maxQueued)) : MAX_QUEUED_DOWNLOADS;
  }

  get current(): DownloadState | null {
    return this.active;
  }

  /** 等待队列中的任务数（不含活跃任务）。 */
  get queuedCount(): number {
    return this.queue.length;
  }

  async download(
    requestId: string,
    path: string,
    startOffset = 0,
    expectedSize?: number | null,
    expectedMtime?: number | null,
  ): Promise<void> {
    const client = this.host.client();
    let handle: Uint8Array | null = null;
    let download: DownloadState | null = null;
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      if (!Number.isSafeInteger(startOffset) || startOffset < 0) throw new Error('Invalid download offset');
      if (startOffset > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 2 GiB download limit');
      if (expectedSize !== undefined && expectedSize !== null && expectedSize > MAX_DOWNLOAD_SIZE) {
        throw new Error('File exceeds the 2 GiB download limit');
      }
      download = await this.beginDownload(requestId);
      const attrs = await client.stat(path);
      this.assertDownloadActive(download);
      const kind = getSFTPFileKind(attrs);
      if (kind !== 'file' && kind !== 'unknown') throw new Error('Remote download path is not a regular file');
      const size = this.host.safeSize(attrs);
      if (size !== null && size > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 2 GiB download limit');
      if (expectedSize !== undefined && expectedSize !== null && (size === null || size !== expectedSize)) {
        throw new SFTPConflictError('The remote file size changed since the download started');
      }
      if (expectedMtime !== undefined && expectedMtime !== null
        && (typeof attrs.mtime !== 'number' || attrs.mtime !== expectedMtime)) {
        throw new SFTPConflictError('The remote file was modified since the download started');
      }
      if (size !== null && startOffset > size) throw new Error('Invalid download offset');
      handle = await client.openFile(path, SFTP_OPEN_FLAGS.READ);
      this.assertDownloadActive(download);
      const filename = path.split('/').filter(Boolean).pop() || 'download';
      this.host.sendJSON({
        type: 'sftp_download_start', requestId, filename, offset: startOffset,
        ...(size === null ? {} : { size }),
        ...(typeof attrs.mtime === 'number' ? { mtime: attrs.mtime } : {}),
        ...(attrs.permissions === undefined ? {} : { permissions: attrs.permissions & 0o777 }),
      });
      let offset = startOffset;
      for await (const chunk of readFileChunks(client, handle, startOffset, size, () => this.assertDownloadActive(download!))) {
        this.assertDownloadActive(download);
        if (offset + chunk.length > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 2 GiB download limit');
        this.host.sendBinary(chunk);
        offset += chunk.length;
        this.host.sendJSON(size === null
          ? { type: 'sftp_download_progress', requestId, loaded: offset }
          : { type: 'sftp_download_progress', requestId, loaded: offset, total: size });
      }
      this.assertDownloadActive(download);
      this.host.sendJSON({ type: 'sftp_download_done', requestId, filename, size: offset });
    } catch (error) {
      const active = download;
      if (error instanceof DownloadQueueCancelledError) { /* 取消消息已在 cancelDownload 发送 */ }
      else if (active?.timedOut) this.host.reportError('download', new Error(DOWNLOAD_TIMEOUT_MESSAGE), requestId);
      else if (active?.cancelled) this.host.sendJSON({ type: 'sftp_download_cancelled', requestId });
      else this.host.reportError('download', error, requestId);
    } finally {
      if (handle) await client.closeHandle(handle).catch(() => undefined);
      if (download) this.releaseDownload(download);
    }
  }

  /** 为浏览器原生 HTTP 下载打开单文件字节流；进度与取消仍通过现有 SFTP WebSocket 通道同步。 */
  async openDownloadStream(
    requestId: string,
    path: string,
    startOffset = 0,
    expectedSize?: number | null,
    expectedMtime?: number | null,
  ): Promise<DownloadStreamResult> {
    const client = this.host.client();
    let download: DownloadState | null = null;
    let handle: Uint8Array | null = null;
    let started = false;
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      if (!Number.isSafeInteger(startOffset) || startOffset < 0) throw new Error('Invalid download offset');
      download = await this.beginDownload(requestId);
      const attrs = await client.stat(path);
      this.assertDownloadActive(download);
      const kind = getSFTPFileKind(attrs);
      if (kind !== 'file' && kind !== 'unknown') throw new Error('Remote download path is not a regular file');
      const size = this.host.safeSize(attrs);
      if (size !== null && size > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 2 GiB download limit');
      if (expectedSize !== undefined && expectedSize !== null && (size === null || size !== expectedSize)) {
        throw new SFTPConflictError('The remote file size changed since the download started');
      }
      if (expectedMtime !== undefined && expectedMtime !== null
        && (typeof attrs.mtime !== 'number' || attrs.mtime !== expectedMtime)) {
        throw new SFTPConflictError('The remote file was modified since the download started');
      }
      if (size !== null && startOffset > size) throw new SFTPRangeNotSatisfiableError(size);
      if (startOffset > MAX_DOWNLOAD_SIZE) throw new SFTPRangeNotSatisfiableError(size);
      handle = await client.openFile(path, SFTP_OPEN_FLAGS.READ);
      this.assertDownloadActive(download);
      const filename = path.split('/').filter(Boolean).pop() || 'download';
      const mtime = typeof attrs.mtime === 'number' ? attrs.mtime : null;
      this.host.sendJSON({
        type: 'sftp_download_start', requestId, filename, offset: startOffset,
        ...(size === null ? {} : { size }),
        ...(mtime === null ? {} : { mtime }),
      });
      started = true;
      const active = download;
      return {
        filename, size, mtime, offset: startOffset,
        stream: this.createStream(active, filename, size === null ? null : size, readFileChunks(client, handle, startOffset, size, () => this.assertDownloadActive(active)), {
          close: async () => {
            if (handle) {
              const current = handle;
              handle = null;
              await client.closeHandle(current).catch(() => undefined);
            }
            this.releaseDownload(active);
          },
        }, startOffset),
      };
    } catch (error) {
      if (handle) await client.closeHandle(handle).catch(() => undefined);
      if (download) this.releaseDownload(download);
      if (!started && !(error instanceof DownloadQueueCancelledError) && !(error instanceof SFTPRangeNotSatisfiableError)) {
        if (download?.timedOut) this.host.reportError('download', new Error(DOWNLOAD_TIMEOUT_MESSAGE), requestId);
        else if (download?.cancelled) this.host.sendJSON({ type: 'sftp_download_cancelled', requestId });
        else this.host.reportError('download', error, requestId);
      }
      throw error;
    }
  }

  /** 服务端递归扫描目录并流式生成不压缩 ZIP；浏览器只接收最终响应流。 */
  async openFolderDownloadStream(requestId: string, path: string): Promise<DownloadStreamResult> {
    const client = this.host.client();
    let download: DownloadState | null = null;
    let started = false;
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      download = await this.beginDownload(requestId);
      const folder = await scanFolderZip(
        client,
        path,
        (childPath) => this.host.validatePath(childPath),
        (attrs) => this.host.safeSize(attrs),
        () => this.assertDownloadActive(download!),
      );
      const active = download;
      const entries: ZipStreamEntry[] = [
        { name: `${folder.rootName}/`, size: 0, directory: true },
        ...folder.directories.map((relative): ZipStreamEntry => ({
          name: `${folder.rootName}/${relative}/`, size: 0, directory: true,
        })),
        ...folder.files.map((file): ZipStreamEntry => ({
          name: `${folder.rootName}/${file.relative}`,
          mtime: file.mtime,
          size: file.size,
          open: () => readRemoteFile(
            client,
            file.remotePath,
            file.size,
            (remotePath) => this.host.validatePath(remotePath),
            () => this.assertDownloadActive(active),
          ),
        })),
      ];
      const zipSize = zipArchiveSize(entries);
      const filename = `${folder.rootName}.zip`;
      this.host.sendJSON({ type: 'sftp_download_start', requestId, filename, offset: 0, size: zipSize });
      started = true;
      const chunks = zipArchiveChunks(entries, { assertActive: () => this.assertDownloadActive(active) });
      return {
        filename, size: zipSize, mtime: null, offset: 0,
        stream: this.createStream(active, filename, zipSize, chunks, {
          close: async () => {
            this.releaseDownload(active);
          },
        }),
      };
    } catch (error) {
      if (download) this.releaseDownload(download);
      if (!started && !(error instanceof DownloadQueueCancelledError)) {
        if (download?.timedOut) this.host.reportError('download', new Error(DOWNLOAD_TIMEOUT_MESSAGE), requestId);
        else if (download?.cancelled) this.host.sendJSON({ type: 'sftp_download_cancelled', requestId });
        else this.host.reportError('download', error, requestId);
      }
      throw error;
    }
  }

  /** 取消活跃任务（中断当前传输）或排队中的任务（移出队列并立即通知）。 */
  cancelDownload(requestId: string): void {
    const download = this.active;
    if (download && download.requestId === requestId) {
      if (download.cancelled) return;
      download.cancelled = true;
      download.onCancel?.();
      return;
    }
    const index = this.queue.findIndex((entry) => entry.state.requestId === requestId);
    if (index < 0) return;
    const [entry] = this.queue.splice(index, 1);
    entry.state.cancelled = true;
    this.host.sendJSON({ type: 'sftp_download_cancelled', requestId });
    entry.reject(new DownloadQueueCancelledError());
    this.notifyQueueState();
  }

  /** Stream editor text over the existing binary SFTP socket, with bounded validation. */
  async readText(requestId: string, path: string): Promise<void> {
    const client = this.host.client();
    let handle: Uint8Array | null = null;
    let download: DownloadState | null = null;
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      download = await this.beginDownload(requestId);
      const attrs = await client.stat(path);
      const size = this.host.safeSize(attrs);
      assertTextFileSize(size);
      handle = await client.openFile(path, SFTP_OPEN_FLAGS.READ);
      this.assertDownloadActive(download);
      this.host.sendJSON({ type: 'sftp_read_text_start', requestId, path });
      const decoder = new TextFileDecoder();
      let offset = 0;
      for await (const chunk of readFileChunks(client, handle, 0, size, () => this.assertDownloadActive(download!))) {
        this.assertDownloadActive(download);
        decoder.push(chunk);
        this.host.sendBinary(chunk);
        offset += chunk.length;
      }
      decoder.finish();
      if (size !== null && offset !== size) throw new Error('File changed or was truncated while reading');
      this.host.sendJSON({ type: 'sftp_read_text_result', requestId, path, size: offset, mtime: attrs.mtime ?? null });
    } catch (error) {
      if (!(error instanceof DownloadQueueCancelledError)) {
        this.host.reportError('read', download?.timedOut ? new Error(DOWNLOAD_TIMEOUT_MESSAGE) : error, requestId);
      }
    } finally {
      if (handle) await client.closeHandle(handle).catch(() => undefined);
      if (download) this.releaseDownload(download);
    }
  }

  dispose(): void {
    if (this.activeTimer !== null) clearTimeout(this.activeTimer);
    this.activeTimer = null;
    this.active = null;
    const queued = this.queue.splice(0);
    for (const entry of queued) {
      entry.state.cancelled = true;
      entry.reject(new Error('SFTP session closed'));
    }
  }

  private async beginDownload(requestId: string): Promise<DownloadState> {
    if (this.active?.requestId === requestId || this.queue.some((entry) => entry.state.requestId === requestId)) {
      throw new Error('A download with this request ID is already in progress');
    }
    if (!this.active) return this.activateDownload({ requestId, cancelled: false });
    if (this.queue.length >= this.maxQueued) {
      throw new Error(`Download queue is full (at most ${this.maxQueued} queued download${this.maxQueued === 1 ? '' : 's'})`);
    }
    const state: DownloadState = { requestId, cancelled: false };
    const waiting = new Promise<DownloadState>((resolve, reject) => {
      this.queue.push({ state, resolve, reject });
    });
    this.notifyQueueState();
    return waiting;
  }

  private activateDownload(download: DownloadState): DownloadState {
    this.active = download;
    if (this.maxDurationMs > 0) {
      this.activeTimer = setTimeout(() => {
        if (this.active !== download || download.cancelled) return;
        download.timedOut = true;
        download.cancelled = true;
        download.onCancel?.();
      }, this.maxDurationMs);
    }
    return download;
  }

  /** 通知排队任务当前的位置；位置或队列长度变化时才重发。 */
  private notifyQueueState(): void {
    const length = this.queue.length;
    this.queue.forEach((entry, index) => {
      const position = index + 1;
      if (entry.announcedPosition === position && entry.announcedLength === length) return;
      entry.announcedPosition = position;
      entry.announcedLength = length;
      this.host.sendJSON({
        type: 'sftp_download_queued',
        requestId: entry.state.requestId,
        position,
        queueLength: length,
      });
    });
  }

  private releaseDownload(download: DownloadState): void {
    if (this.active !== download) return;
    if (this.activeTimer !== null) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
    this.active = null;
    this.promoteNext();
  }

  /** 活跃任务完成/失败/取消后自动推进队列中的下一个任务。 */
  private promoteNext(): void {
    const next = this.queue.shift();
    if (!next) {
      this.notifyQueueState();
      return;
    }
    if (next.state.cancelled) {
      next.reject(new DownloadQueueCancelledError());
      this.promoteNext();
      return;
    }
    this.activateDownload(next.state);
    this.host.sendJSON({ type: 'sftp_download_active', requestId: next.state.requestId });
    next.resolve(next.state);
    this.notifyQueueState();
  }

  private createStream(
    download: DownloadState,
    filename: string,
    size: number | null,
    chunks: AsyncGenerator<Uint8Array, void, void>,
    cleanup: { close: () => Promise<void> },
    offset = 0,
  ): ReadableStream<Uint8Array> {
    return createDownloadStream({
      download,
      filename,
      size,
      chunks,
      cleanup,
      sendJSON: (message) => this.host.sendJSON(message),
      reportError: (operation, error, requestId) => this.host.reportError(operation, error, requestId),
      offset,
    });
  }

  private assertDownloadActive(download: DownloadState): void {
    if (this.active !== download) throw new Error('Download cancelled');
    if (download.timedOut) throw new Error(DOWNLOAD_TIMEOUT_MESSAGE);
    if (download.cancelled) throw new Error('Download cancelled');
  }
}
