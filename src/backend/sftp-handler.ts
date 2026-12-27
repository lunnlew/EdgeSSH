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
import { SFTPConflictError } from './sftp-errors';
import { SftpDownloadManager, type DownloadStreamResult } from './sftp-download';
import { SftpUploadManager, type UploadResumeOptions } from './sftp-upload';
import {
  MAX_DIRECTORY_ENTRIES,
  MAX_DIRECTORY_RESPONSE_BYTES,
  MAX_FILENAME_BYTES,
  MAX_KNOWN_DIRECTORIES,
  MAX_PATH_BYTES,
  MAX_RMTREE_DEPTH,
  MAX_RMTREE_ENTRIES,
  RMTREE_CONCURRENCY,
} from './sftp-limits';
import type { SendBinary, SendChannelData, SendJSON } from './sftp-types';
import type { SftpListEntry } from '../shared/protocol';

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
  /** 近期已确认存在的目录，避免批量建目录 / 上传目录时重复 mkdir+lstat。 */
  private readonly knownDirectories = new Set<string>();

  constructor(channel: SSHChannel, sendChannelData: SendChannelData, sendJSON: SendJSON, sendBinary: SendBinary) {
    this.channel = channel;
    this.sendChannelData = sendChannelData;
    this.sendJSON = sendJSON;
    this.sendBinary = sendBinary;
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
      this.rememberKnownDirectory(resolvedPath);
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

  download(
    requestId: string,
    path: string,
    startOffset = 0,
    expectedSize?: number | null,
    expectedMtime?: number | null,
  ): Promise<void> {
    return this.downloads.download(requestId, path, startOffset, expectedSize, expectedMtime);
  }

  openDownloadStream(requestId: string, path: string): Promise<DownloadStreamResult> {
    return this.downloads.openDownloadStream(requestId, path);
  }

  openFolderDownloadStream(requestId: string, path: string): Promise<DownloadStreamResult> {
    return this.downloads.openFolderDownloadStream(requestId, path);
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
  ): Promise<void> {
    return this.uploads.startUpload(requestId, path, size, overwrite, expectedMtime, resumeOptions);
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

  async remove(requestId: string, path: string, directory: boolean): Promise<void> {
    const operation = directory ? 'rmdir' : 'delete';
    try {
      this.assertReady();
      this.validatePath(path);
      if (directory) {
        await this.client.rmdir(path);
        this.forgetKnownDirectories(path);
      } else {
        await this.client.removeFile(path);
      }
      this.sendJSON(directory
        ? { type: 'sftp_rmdir_result', requestId, path, success: true }
        : { type: 'sftp_delete_result', requestId, path, success: true });
    } catch (error) {
      this.reportError(operation, error, requestId);
    }
  }

  /**
   * 递归删除目录。先遍历收集全部子项，超过上限时不删除任何内容；
   * 删除阶段不跟随符号链接，目录按由深到浅的顺序移除。
   */
  async rmtree(requestId: string, path: string): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(path);
      const target = path.replace(/\/+$/, '');
      if (!target) throw new Error('Refusing to delete the remote root directory');
      const segments = target.split('/');
      if (segments.includes('.') || segments.includes('..')) throw new Error('Invalid remote path for recursive delete');
      this.validatePath(target);
      if (getSFTPFileKind(await this.client.lstat(target)) !== 'directory') {
        throw new Error('Recursive delete requires a directory');
      }
      if (/^\/+$/.test(await this.client.realpath(target))) throw new Error('Refusing to delete the remote root directory');
      const encoder = new TextEncoder();
      const files: string[] = [];
      const directories: Array<{ path: string; depth: number; order: number }> = [];
      let count = 0;
      const walk = async (directory: string, depth: number): Promise<void> => {
        if (depth > MAX_RMTREE_DEPTH) throw new Error('Directory tree is too deep to delete recursively');
        if (getSFTPFileKind(await this.client.lstat(directory)) !== 'directory') {
          throw new Error('Remote directory changed during recursive delete');
        }
        const handle = await this.client.openDir(directory);
        try {
          for (;;) {
            const batch = await this.client.readDir(handle);
            if (batch === null || batch.length === 0) break;
            for (const entry of batch) {
              if (entry.filename === '.' || entry.filename === '..') continue;
              const filenameBytes = encoder.encode(entry.filename).length;
              if (filenameBytes < 1 || filenameBytes > MAX_FILENAME_BYTES || entry.filename.includes('\0') || entry.filename.includes('/')) {
                throw new Error('SFTP server returned an invalid filename');
              }
              if (++count > MAX_RMTREE_ENTRIES) {
                throw new Error(`Directory contains more than ${MAX_RMTREE_ENTRIES} entries; refusing to delete recursively`);
              }
              const child = directory.endsWith('/') ? `${directory}${entry.filename}` : `${directory}/${entry.filename}`;
              this.validatePath(child);
              let kind = getSFTPFileKind(entry.attrs);
              if (kind === 'unknown') kind = getSFTPFileKind(await this.client.lstat(child));
              if (kind === 'directory') {
                directories.push({ path: child, depth: depth + 1, order: directories.length });
                await walk(child, depth + 1);
              } else {
                files.push(child);
              }
            }
          }
        } finally {
          await this.client.closeHandle(handle).catch(() => undefined);
        }
      };
      await walk(target, 0);
      // 同级条目可并发删除，但目录按深度从深到浅分波执行，保证子目录先于父目录移除。
      await this.runBoundedTasks(files, RMTREE_CONCURRENCY, async (file) => {
        await this.client.removeFile(file);
      });
      const orderedDirectories = [...directories].sort((left, right) => (
        right.depth - left.depth || right.order - left.order
      ));
      for (let index = 0; index < orderedDirectories.length;) {
        const depth = orderedDirectories[index].depth;
        const level: string[] = [];
        while (index < orderedDirectories.length && orderedDirectories[index].depth === depth) {
          level.push(orderedDirectories[index].path);
          index++;
        }
        await this.runBoundedTasks(level, RMTREE_CONCURRENCY, async (directory) => {
          await this.client.rmdir(directory);
        });
      }
      await this.client.rmdir(target);
      this.forgetKnownDirectories(target);
      this.sendJSON({ type: 'sftp_rmtree_result', requestId, path: target, success: true, deleted: count });
    } catch (error) {
      this.reportError('rmtree', error, requestId);
    }
  }

  async mkdir(requestId: string, path: string): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(path);
      await this.client.mkdir(path, { permissions: 0o755 });
      this.rememberKnownDirectory(path);
      this.sendJSON({ type: 'sftp_mkdir_result', requestId, path, success: true });
    } catch (error) {
      this.reportError('mkdir', error, requestId);
    }
  }

  /** 递归创建目录；已存在的目录跳过，符号链接或普通文件占用路径时明确拒绝。 */
  async mkdirp(requestId: string, path: string): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(path);
      const absolute = path.startsWith('/');
      const segments = path.split('/').filter((segment) => segment !== '' && segment !== '.');
      if (segments.includes('..')) throw new Error('Invalid remote path for recursive directory creation');
      // 复用本连接内已确认存在的目录：上传目录时后续每个子目录只需 1 次 mkdir。
      // 若命中缓存但实际已被外部删除，清空缓存后从头按原始流程重试一次。
      for (let attempt = 0; ; attempt++) {
        let skippedKnown = false;
        try {
          let current = '';
          for (const segment of segments) {
            current = current === ''
              ? (absolute ? `/${segment}` : segment)
              : `${current}/${segment}`;
            this.validatePath(current);
            if (this.knownDirectories.has(current)) {
              skippedKnown = true;
              continue;
            }
            try {
              await this.client.mkdir(current, { permissions: 0o755 });
              this.rememberKnownDirectory(current);
            } catch (error) {
              if (!(error instanceof SFTPStatusError)) throw error;
              let attrs: SFTPAttrs;
              try {
                attrs = await this.client.lstat(current);
              } catch {
                throw error;
              }
              if (getSFTPFileKind(attrs) !== 'directory') {
                throw new SFTPConflictError('A remote path component exists and is not a directory');
              }
              this.rememberKnownDirectory(current);
            }
          }
          break;
        } catch (error) {
          if (!skippedKnown || attempt > 0) throw error;
          this.knownDirectories.clear();
        }
      }
      this.sendJSON({ type: 'sftp_mkdirp_result', requestId, path, success: true });
    } catch (error) {
      this.reportError('mkdirp', error, requestId);
    }
  }

  async rename(requestId: string, oldPath: string, newPath: string): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(oldPath);
      this.validatePath(newPath);
      await this.client.rename(oldPath, newPath);
      this.forgetKnownDirectories(oldPath);
      this.sendJSON({ type: 'sftp_rename_result', requestId, oldPath, newPath, success: true });
    } catch (error) {
      this.reportError('rename', error, requestId);
    }
  }

  async chmod(requestId: string, path: string, mode: number): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(path);
      if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
        throw new Error('Invalid permission mode');
      }
      await this.client.setstat(path, { permissions: mode });
      this.sendJSON({ type: 'sftp_chmod_result', requestId, path, mode, success: true });
    } catch (error) {
      this.reportError('chmod', error, requestId);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    // 连接中断时保留远端半文件与临时文件，供重连后按偏移续传；显式取消/错误才清理。
    this.uploads.dispose();
    this.downloads.dispose();
    this.knownDirectories.clear();
    this.sendQueue.length = 0;
    this.client.dispose();
  }

  private rememberKnownDirectory(path: string): void {
    if (!path || path === '.') return;
    if (this.knownDirectories.has(path)) this.knownDirectories.delete(path);
    else if (this.knownDirectories.size >= MAX_KNOWN_DIRECTORIES) {
      const oldest = this.knownDirectories.values().next().value;
      if (oldest !== undefined) this.knownDirectories.delete(oldest);
    }
    this.knownDirectories.add(path);
  }

  private forgetKnownDirectories(path: string): void {
    const prefix = path === '/' ? '/' : `${path.replace(/\/+$/, '')}/`;
    const trimmed = path.replace(/\/+$/, '') || '/';
    for (const known of this.knownDirectories) {
      if (known === trimmed || known === path || known.startsWith(prefix)) this.knownDirectories.delete(known);
    }
  }

  private async runBoundedTasks<T>(
    items: readonly T[],
    limit: number,
    task: (item: T) => Promise<void>,
  ): Promise<void> {
    if (items.length === 0) return;
    let cursor = 0;
    let failure: unknown;
    let failed = false;
    const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
      while (!failed) {
        const index = cursor++;
        if (index >= items.length) return;
        try {
          await task(items[index]);
        } catch (error) {
          if (!failed) {
            failed = true;
            failure = error;
          }
        }
      }
    });
    await Promise.all(workers);
    if (failed) throw failure;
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
    const code = error instanceof SFTPStatusError ? error.code : undefined;
    const reason = error instanceof TextFileError ? error.reason : undefined;
    const conflict = error instanceof SFTPConflictError ? true : undefined;
    this.sendJSON({ type: 'sftp_error', requestId, operation, code, reason, conflict, message });
  }
}
