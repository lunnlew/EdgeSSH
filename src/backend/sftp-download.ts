import { SFTP_OPEN_FLAGS, getSFTPFileKind, type SFTPAttrs, type SFTPClient } from '../ssh/sftp';
import { SFTPConflictError } from './sftp-errors';
import { MAX_DOWNLOAD_SIZE } from './sftp-limits';
import { createDownloadStream, readFileChunks, readRemoteFile, scanFolderZip } from './sftp-download-read';
import { assertTextFileSize, TextFileDecoder } from './text-file';
import type { DownloadState, SendBinary, SendJSON } from './sftp-types';
import { zipArchiveChunks, zipArchiveSize, type ZipStreamEntry } from './zip-stream';

export interface DownloadStreamResult {
  stream: ReadableStream<Uint8Array>;
  filename: string;
  size: number | null;
  mtime: number | null;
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

/** SFTP 下载状态机：二进制 CLI 下载、浏览器 HTTP 流、在线文本读取与取消。 */
export class SftpDownloadManager {
  private active: DownloadState | null = null;

  constructor(private readonly host: SftpDownloadHost) {}

  get current(): DownloadState | null {
    return this.active;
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
    const download: DownloadState = { requestId, cancelled: false };
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      if (!Number.isSafeInteger(startOffset) || startOffset < 0) throw new Error('Invalid download offset');
      if (startOffset > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 64 MiB download limit');
      if (this.active) throw new Error('Another download is already in progress');
      this.active = download;
      const attrs = await client.stat(path);
      this.assertDownloadActive(download);
      const kind = getSFTPFileKind(attrs);
      if (kind !== 'file' && kind !== 'unknown') throw new Error('Remote download path is not a regular file');
      const size = this.host.safeSize(attrs);
      if (size !== null && size > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 64 MiB download limit');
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
      for await (const chunk of readFileChunks(client, handle, startOffset, size, () => this.assertDownloadActive(download))) {
        this.assertDownloadActive(download);
        if (offset + chunk.length > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 64 MiB download limit');
        this.host.sendBinary(chunk);
        offset += chunk.length;
        this.host.sendJSON(size === null
          ? { type: 'sftp_download_progress', requestId, loaded: offset }
          : { type: 'sftp_download_progress', requestId, loaded: offset, total: size });
      }
      this.assertDownloadActive(download);
      this.host.sendJSON({ type: 'sftp_download_done', requestId, filename, size: offset });
    } catch (error) {
      if (download.cancelled) this.host.sendJSON({ type: 'sftp_download_cancelled', requestId });
      else this.host.reportError('download', error, requestId);
    } finally {
      if (handle) await client.closeHandle(handle).catch(() => undefined);
      if (this.active === download) this.active = null;
    }
  }

  /** 为浏览器原生 HTTP 下载打开单文件字节流；进度与取消仍通过现有 SFTP WebSocket 通道同步。 */
  async openDownloadStream(requestId: string, path: string): Promise<DownloadStreamResult> {
    const client = this.host.client();
    const download: DownloadState = { requestId, cancelled: false };
    let handle: Uint8Array | null = null;
    let started = false;
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      if (this.active) throw new Error('Another download is already in progress');
      this.active = download;
      const attrs = await client.stat(path);
      this.assertDownloadActive(download);
      const kind = getSFTPFileKind(attrs);
      if (kind !== 'file' && kind !== 'unknown') throw new Error('Remote download path is not a regular file');
      const size = this.host.safeSize(attrs);
      if (size !== null && size > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 64 MiB download limit');
      handle = await client.openFile(path, SFTP_OPEN_FLAGS.READ);
      this.assertDownloadActive(download);
      const filename = path.split('/').filter(Boolean).pop() || 'download';
      const mtime = typeof attrs.mtime === 'number' ? attrs.mtime : null;
      this.host.sendJSON({
        type: 'sftp_download_start', requestId, filename, offset: 0,
        ...(size === null ? {} : { size }),
        ...(mtime === null ? {} : { mtime }),
      });
      started = true;
      return {
        filename, size, mtime,
        stream: this.createStream(download, filename, size === null ? null : size, readFileChunks(client, handle, 0, size, () => this.assertDownloadActive(download)), {
          close: async () => {
            if (handle) {
              const current = handle;
              handle = null;
              await client.closeHandle(current).catch(() => undefined);
            }
            if (this.active === download) this.active = null;
          },
        }),
      };
    } catch (error) {
      if (handle) await client.closeHandle(handle).catch(() => undefined);
      if (this.active === download) this.active = null;
      if (!started) {
        if (download.cancelled) this.host.sendJSON({ type: 'sftp_download_cancelled', requestId });
        else this.host.reportError('download', error, requestId);
      }
      throw error;
    }
  }

  /** 服务端递归扫描目录并流式生成不压缩 ZIP；浏览器只接收最终响应流。 */
  async openFolderDownloadStream(requestId: string, path: string): Promise<DownloadStreamResult> {
    const client = this.host.client();
    const download: DownloadState = { requestId, cancelled: false };
    let started = false;
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      if (this.active) throw new Error('Another download is already in progress');
      this.active = download;
      const folder = await scanFolderZip(
        client,
        path,
        (childPath) => this.host.validatePath(childPath),
        (attrs) => this.host.safeSize(attrs),
        () => this.assertDownloadActive(download),
      );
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
            () => this.assertDownloadActive(download),
          ),
        })),
      ];
      const zipSize = zipArchiveSize(entries);
      const filename = `${folder.rootName}.zip`;
      this.host.sendJSON({ type: 'sftp_download_start', requestId, filename, offset: 0, size: zipSize });
      started = true;
      const chunks = zipArchiveChunks(entries, { assertActive: () => this.assertDownloadActive(download) });
      return {
        filename, size: zipSize, mtime: null,
        stream: this.createStream(download, filename, zipSize, chunks, {
          close: async () => {
            if (this.active === download) this.active = null;
          },
        }),
      };
    } catch (error) {
      if (this.active === download) this.active = null;
      if (!started) {
        if (download.cancelled) this.host.sendJSON({ type: 'sftp_download_cancelled', requestId });
        else this.host.reportError('download', error, requestId);
      }
      throw error;
    }
  }

  cancelDownload(requestId: string): void {
    const download = this.active;
    if (!download || download.requestId !== requestId || download.cancelled) return;
    download.cancelled = true;
    download.onCancel?.();
  }

  /** Stream editor text over the existing binary SFTP socket, with bounded validation. */
  async readText(requestId: string, path: string): Promise<void> {
    const client = this.host.client();
    let handle: Uint8Array | null = null;
    const download: DownloadState = { requestId, cancelled: false };
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      if (this.active) throw new Error('Another download is already in progress');
      this.active = download;
      const attrs = await client.stat(path);
      const size = this.host.safeSize(attrs);
      assertTextFileSize(size);
      handle = await client.openFile(path, SFTP_OPEN_FLAGS.READ);
      this.assertDownloadActive(download);
      this.host.sendJSON({ type: 'sftp_read_text_start', requestId, path });
      const decoder = new TextFileDecoder();
      let offset = 0;
      for await (const chunk of readFileChunks(client, handle, 0, size, () => this.assertDownloadActive(download))) {
        this.assertDownloadActive(download);
        decoder.push(chunk);
        this.host.sendBinary(chunk);
        offset += chunk.length;
      }
      decoder.finish();
      if (size !== null && offset !== size) throw new Error('File changed or was truncated while reading');
      this.host.sendJSON({ type: 'sftp_read_text_result', requestId, path, size: offset, mtime: attrs.mtime ?? null });
    } catch (error) {
      this.host.reportError('read', error, requestId);
    } finally {
      if (handle) await client.closeHandle(handle).catch(() => undefined);
      if (this.active === download) this.active = null;
    }
  }

  dispose(): void {
    this.active = null;
  }

  private createStream(
    download: DownloadState,
    filename: string,
    size: number | null,
    chunks: AsyncGenerator<Uint8Array, void, void>,
    cleanup: { close: () => Promise<void> },
  ): ReadableStream<Uint8Array> {
    return createDownloadStream({
      download,
      filename,
      size,
      chunks,
      cleanup,
      sendJSON: (message) => this.host.sendJSON(message),
      reportError: (operation, error, requestId) => this.host.reportError(operation, error, requestId),
    });
  }

  private assertDownloadActive(download: DownloadState): void {
    if (this.active !== download || download.cancelled) throw new Error('Download cancelled');
  }
}
