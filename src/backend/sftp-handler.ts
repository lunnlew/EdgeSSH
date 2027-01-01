import type { SSHChannel } from '../ssh/channel';
import {
  SFTPClient,
  SFTPStatusError,
  getSFTPFileKind,
  formatSFTPPermissions,
  type SFTPAttrs,
  type SFTPDirEntry,
} from '../ssh/sftp';
import { TextFileError } from './text-file';
import { SFTPConflictError, SearchCancelledError, SftpOperationError } from './sftp-errors';
import { SftpDownloadManager, type DownloadStreamResult } from './sftp-download';
import { readRemoteFile, scanFolderZip, type FolderExportOptions, type FolderExportStream } from './sftp-download-read';
import { SftpUploadManager, type UploadResumeOptions } from './sftp-upload';
import { SftpDirectoryOperations, parseSymlinkTargetFromLongname } from './sftp-directory-ops';
import { SftpExtractOperations } from './sftp-extract';
import { zipArchiveChunks, zipArchiveSize, type ZipStreamEntry } from './zip-stream';
import {
  MAX_DIRECTORY_ENTRIES,
  MAX_DIRECTORY_RESPONSE_BYTES,
  MAX_FILENAME_BYTES,
  MAX_PATH_BYTES,
} from './sftp-limits';
import type { SendBinary, SendChannelData, SendJSON, SftpAuditSink } from './sftp-types';
import type { SftpListEntry } from '../shared/protocol';

export interface SFTPHandlerOptions {
  audit?: SftpAuditSink;
  hostId?: () => string | undefined;
}

export class SFTPHandler {
  private readonly channel: SSHChannel;
  private readonly client: SFTPClient;
  private readonly sendChannelData: SendChannelData;
  private readonly sendJSON: SendJSON;
  private readonly sendBinary: SendBinary;
  private readonly sendQueue: Array<{ data: Uint8Array; offset: number }> = [];
  private flushing = false;
  private ready = false;
  private disposed = false;
  private readonly downloads: SftpDownloadManager;
  private readonly uploads: SftpUploadManager;
  private readonly directories: SftpDirectoryOperations;
  private readonly extracts: SftpExtractOperations;
  private readonly auditSink?: SftpAuditSink;
  private readonly hostId?: () => string | undefined;
  private readonly searches = new Map<string, AbortController>();

  constructor(
    channel: SSHChannel,
    sendChannelData: SendChannelData,
    sendJSON: SendJSON,
    sendBinary: SendBinary,
    options: SFTPHandlerOptions = {},
  ) {
    this.channel = channel;
    this.sendChannelData = sendChannelData;
    this.sendJSON = sendJSON;
    this.sendBinary = sendBinary;
    this.auditSink = options.audit;
    this.hostId = options.hostId;
    this.client = new SFTPClient((data: Uint8Array) => this.enqueue(data));
    this.downloads = new SftpDownloadManager({
      client: () => this.client,
      sendJSON: (message) => this.sendJSON(message),
      sendBinary: (data) => this.sendBinary(data),
      assertReady: () => this.assertReady(),
      validatePath: (path) => this.validatePath(path),
      safeSize: (attrs) => this.safeSize(attrs),
      reportError: (operation, error, requestId) => this.reportError(operation, error, requestId),
    });
    this.uploads = new SftpUploadManager({
      client: () => this.client,
      assertReady: () => this.assertReady(),
      validatePath: (path) => this.validatePath(path),
      safeSize: (attrs) => this.safeSize(attrs),
      reportError: (operation, error, requestId) => this.reportError(operation, error, requestId),
      sendJSON: (message) => this.sendJSON(message),
    });
    this.directories = new SftpDirectoryOperations({
      client: () => this.client,
      assertReady: () => this.assertReady(),
      validatePath: (path) => this.validatePath(path),
      reportError: (operation, error, requestId) => this.reportError(operation, error, requestId),
      sendJSON: (message) => this.sendJSON(message),
      audit: (event) => this.auditSink?.(event),
      hostId: () => this.hostId?.(),
    });
    this.extracts = new SftpExtractOperations({
      client: () => this.client,
      assertReady: () => this.assertReady(),
      validatePath: (path) => this.validatePath(path),
      reportError: (operation, error, requestId) => this.reportError(operation, error, requestId),
      sendJSON: (message) => this.sendJSON(message),
      audit: (event) => this.auditSink?.(event),
      hostId: () => this.hostId?.(),
    });
  }

  isReady(): boolean {
    return this.ready;
  }

  async initialize(): Promise<boolean> {
    try {
      const versionInfo = await this.client.initialize();
      const version = versionInfo.version;
      if (version !== 3) throw new Error(`Unsupported SFTP version ${version}`);
      this.ready = true;
      let cwd = '.';
      try { cwd = await this.client.realpath('.'); } catch { /* Listing will surface any path error. */ }
      this.sendJSON({ type: 'sftp_ready', version, cwd });
      return true;
    } catch (error) {
      this.reportError('init', error);
      return false;
    }
  }

  announceReady(): void {
    if (this.ready) this.sendJSON({ type: 'sftp_ready', version: 3 });
  }

  feed(data: Uint8Array): void {
    this.client.feed(data);
  }

  onWindowAdjust(): void {
    void this.flush();
  }

  onClosed(message = 'SFTP channel closed'): void {
    this.ready = false;
    this.sendJSON({ type: 'sftp_closed', message });
    this.dispose();
  }

  async list(requestId: string, path: string): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(path);
      const resolvedPath = await this.client.realpath(path || '.');
      const handle = await this.client.openDir(resolvedPath);
      this.directories.remember(resolvedPath);
      const entries: SftpListEntry[] = [];
      let responseBytes = 0;
      let isTruncated = false;
      try {
        while (entries.length < MAX_DIRECTORY_ENTRIES) {
          const batch = await this.client.readDir(handle);
          if (batch === null || batch.length === 0) break;
          for (const entry of batch) {
            if (entry.filename === '.' || entry.filename === '..') continue;
            if (entries.length === MAX_DIRECTORY_ENTRIES) { isTruncated = true; break; }
            const filenameBytes = new TextEncoder().encode(entry.filename).length;
            if (filenameBytes < 1 || filenameBytes > MAX_FILENAME_BYTES || entry.filename.includes('\0')) {
              throw new Error('SFTP server returned an invalid filename');
            }
            const formatted = this.formatEntry(entry);
            const estimatedBytes = filenameBytes + String(formatted.owner ?? '').length + String(formatted.group ?? '').length + 256;
            if (responseBytes + estimatedBytes > MAX_DIRECTORY_RESPONSE_BYTES) { isTruncated = true; break; }
            responseBytes += estimatedBytes;
            entries.push(formatted);
          }
          if (isTruncated) break;
        }
        if (entries.length === MAX_DIRECTORY_ENTRIES) isTruncated = true;
      } finally {
        await this.client.closeHandle(handle).catch(() => undefined);
      }
      this.sendJSON({
        type: 'sftp_list_result', requestId, path: resolvedPath, isTruncated,
        entries,
      });
    } catch (error) {
      this.reportError('list', error, requestId);
    }
  }

  async search(requestId: string, path: string, query: string): Promise<void> {
    this.searches.get(requestId)?.abort();
    const controller = new AbortController();
    this.searches.set(requestId, controller);
    try {
      await this.directories.search(requestId, path, query, controller.signal);
    } catch (error) {
      if (this.disposed) return;
      if (error instanceof SearchCancelledError) {
        if (this.searches.get(requestId) === controller) {
          this.sendJSON({ type: 'sftp_search_cancelled', requestId });
        }
      } else {
        this.reportError('search', error, requestId);
      }
    } finally {
      if (this.searches.get(requestId) === controller) this.searches.delete(requestId);
    }
  }

  cancelSearch(requestId: string): void {
    this.searches.get(requestId)?.abort();
  }

  download(
    requestId: string,
    path: string,
    startOffset = 0,
    expectedSize?: number | null,
    expectedMtime?: number | null,
  ): Promise<void> {
    return this.downloads.download(requestId, path, startOffset, expectedSize, expectedMtime);
  }

  openDownloadStream(
    requestId: string,
    path: string,
    startOffset = 0,
    expectedSize?: number | null,
    expectedMtime?: number | null,
  ): Promise<DownloadStreamResult> {
    return this.downloads.openDownloadStream(requestId, path, startOffset, expectedSize, expectedMtime);
  }

  openFolderDownloadStream(requestId: string, path: string): Promise<DownloadStreamResult> {
    return this.downloads.openFolderDownloadStream(requestId, path);
  }

  /**
   * 后台大目录导出：按调用方给定的上限扫描目录并产出 store 模式 ZIP 块。
   * 不占用同步下载队列，也不向 WebSocket 发送下载事件；进度与取消由调用方通过回调/assertActive 驱动。
   */
  async openFolderExport(path: string, options: FolderExportOptions): Promise<FolderExportStream> {
    this.assertReady();
    this.validatePath(path);
    const client = this.client;
    const assertActive = (): void => { options.assertActive?.(); };
    const folder = await scanFolderZip(
      client,
      path,
      (childPath) => this.validatePath(childPath),
      (attrs) => this.safeSize(attrs),
      assertActive,
      { maxFileBytes: options.maxBytes, maxTotalBytes: options.maxBytes, maxEntries: options.maxFiles, maxDepth: options.maxDepth },
    );
    let filesDone = 0;
    let lastWritten = 0;
    const entries: ZipStreamEntry[] = [
      { name: `${folder.rootName}/`, size: 0, directory: true },
      ...folder.directories.map((relative): ZipStreamEntry => ({
        name: `${folder.rootName}/${relative}/`, size: 0, directory: true,
      })),
      ...folder.files.map((file): ZipStreamEntry => ({
        name: `${folder.rootName}/${file.relative}`,
        mtime: file.mtime,
        size: file.size,
        open: () => {
          const source = readRemoteFile(
            client,
            file.remotePath,
            file.size,
            (remotePath) => this.validatePath(remotePath),
            assertActive,
          );
          return (async function* () {
            try {
              yield* source;
            } finally {
              filesDone++;
              options.onProgress?.(lastWritten, filesDone);
            }
          })();
        },
      })),
    ];
    const size = zipArchiveSize(entries);
    const totalBytes = folder.files.reduce((sum, file) => sum + file.size, 0);
    const chunks = zipArchiveChunks(entries, {
      assertActive,
      onProgress: (written) => {
        lastWritten = written;
        options.onProgress?.(written, filesDone);
      },
    });
    return {
      filename: `${folder.rootName}.zip`,
      rootName: folder.rootName,
      size,
      fileCount: folder.files.length,
      totalBytes,
      chunks,
    };
  }

  cancelDownload(requestId: string): void {
    this.downloads.cancelDownload(requestId);
  }

  readText(requestId: string, path: string): Promise<void> {
    return this.downloads.readText(requestId, path);
  }

  startUpload(
    requestId: string,
    path: string,
    size: number,
    overwrite: boolean,
    expectedMtime?: number | null,
    resumeOptions: UploadResumeOptions = {},
    sourceMtime?: number,
  ): Promise<void> {
    return this.uploads.startUpload(requestId, path, size, overwrite, expectedMtime, resumeOptions, sourceMtime);
  }

  uploadChunk(data: Uint8Array): Promise<void> {
    return this.uploads.uploadChunk(data);
  }

  finishUpload(requestId: string): Promise<void> {
    return this.uploads.finishUpload(requestId);
  }

  cancelUpload(requestId: string): Promise<void> {
    return this.uploads.cancelUpload(requestId);
  }

  remove(requestId: string, path: string, directory: boolean): Promise<void> {
    return this.directories.remove(requestId, path, directory);
  }

  rmtree(requestId: string, path: string): Promise<void> {
    return this.directories.rmtree(requestId, path);
  }

  mkdir(requestId: string, path: string): Promise<void> {
    return this.directories.mkdir(requestId, path);
  }

  mkdirp(requestId: string, path: string): Promise<void> {
    return this.directories.mkdirp(requestId, path);
  }

  rename(requestId: string, oldPath: string, newPath: string): Promise<void> {
    return this.directories.rename(requestId, oldPath, newPath);
  }

  chmod(requestId: string, path: string, mode: number): Promise<void> {
    return this.directories.chmod(requestId, path, mode);
  }

  chown(requestId: string, path: string, uid?: number, gid?: number): Promise<void> {
    return this.directories.chown(requestId, path, uid, gid);
  }

  extract(requestId: string, path: string, targetDir?: string): Promise<void> {
    return this.extracts.extract(requestId, path, targetDir);
  }

  readlink(requestId: string, path: string): Promise<void> {
    return this.directories.readlink(requestId, path);
  }

  symlink(requestId: string, linkPath: string, target: string): Promise<void> {
    return this.directories.symlink(requestId, linkPath, target);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    for (const controller of this.searches.values()) controller.abort();
    this.searches.clear();
    // 连接中断时保留远端半文件与临时文件，供重连后按偏移续传；显式取消/错误才清理。
    this.uploads.dispose();
    this.downloads.dispose();
    this.directories.clearKnownDirectories();
    this.sendQueue.length = 0;
    this.client.dispose();
  }

  private enqueue(data: Uint8Array): void {
    if (this.disposed) return;
    this.sendQueue.push({ data, offset: 0 });
    void this.flush();
  }

  private async flush(): Promise<void> {
    if (this.flushing || this.disposed) return;
    this.flushing = true;
    try {
      while (this.sendQueue.length > 0 && !this.disposed) {
        const current = this.sendQueue[0];
        const chunk = this.channel.takeChannelDataChunk(current.data, current.offset);
        if (!chunk) return;
        await this.sendChannelData(this.channel, chunk);
        current.offset += chunk.bytesConsumed;
        if (current.offset === current.data.length) this.sendQueue.shift();
      }
    } catch (error) {
      this.reportError('protocol', error);
    } finally {
      this.flushing = false;
    }
  }

  private assertReady(): void {
    if (!this.ready || this.disposed) throw new Error('SFTP is not ready');
  }

  private validatePath(path: string): void {
    const length = new TextEncoder().encode(path).length;
    if (length < 1 || length > MAX_PATH_BYTES || path.includes('\0')) throw new Error('Invalid remote path');
  }

  private safeSize(attrs: SFTPAttrs): number | null {
    if (attrs.size === undefined) return null;
    if (typeof attrs.size === 'string') throw new Error('File is too large for this client');
    const size = attrs.size;
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid remote file size');
    return size;
  }

  private formatEntry(entry: SFTPDirEntry): SftpListEntry {
    const attrs = entry.attrs;
    const kind = getSFTPFileKind(attrs);
    const type = kind === 'directory' || kind === 'symlink' ? kind : kind === 'file' ? 'file' : 'other';
    const identity = this.parseLongnameIdentity(entry.longname);
    return {
      name: entry.filename,
      type,
      size: attrs.size ?? 0,
      mtime: attrs.mtime ?? 0,
      permissions: formatSFTPPermissions(attrs),
      permissionsRaw: attrs.permissions ?? 0,
      uid: attrs.uid,
      gid: attrs.gid,
      owner: identity.owner,
      group: identity.group,
      ...(kind === 'symlink' ? { target: parseSymlinkTargetFromLongname(entry.longname) } : {}),
    };
  }

  private parseLongnameIdentity(longname: string): { owner?: string; group?: string } {
    if (longname.length > 4096) return {};
    const fields = longname.trim().split(/\s+/);
    if (fields.length < 4 || !/^[bcdlps-][rwxStTs-]{9}[+@.]?$/.test(fields[0])) return {};
    return { owner: fields[2], group: fields[3] };
  }

  private reportError(operation: string, error: unknown, requestId?: string): void {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof SFTPStatusError
      ? error.code
      : error instanceof SftpOperationError ? error.code : undefined;
    const errorCode = error instanceof SftpOperationError ? error.errorCode : undefined;
    const reason = error instanceof TextFileError ? error.reason : undefined;
    const conflict = error instanceof SFTPConflictError ? true : undefined;
    this.sendJSON({ type: 'sftp_error', requestId, operation, code, errorCode, reason, conflict, message });
  }
}
