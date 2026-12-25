import { SSHChannel, type ChannelDataChunk } from '../ssh/channel';
import {
  SFTPClient,
  SFTPStatusError,
  SFTP_OPEN_FLAGS,
  SFTP_STATUS,
  getSFTPFileKind,
  formatSFTPPermissions,
  type SFTPAttrs,
  type SFTPDirEntry,
} from '../ssh/sftp';
import { TextFileError, assertTextFileSize, TextFileDecoder } from './text-file';

const MAX_PATH_BYTES = 4096;
const MAX_DIRECTORY_ENTRIES = 2000;
const MAX_DIRECTORY_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_FILENAME_BYTES = 1024;
const MAX_RMTREE_ENTRIES = 10_000;
const MAX_RMTREE_DEPTH = 64;
const MAX_DOWNLOAD_SIZE = 64 * 1024 * 1024;
const MAX_UPLOAD_SIZE = 2 * 1024 * 1024 * 1024;
const TRANSFER_CHUNK_SIZE = 64 * 1024;
// 最多 512 KiB 在途，留出 session 的 1 MiB 上传队列余量。
const UPLOAD_WINDOW_CHUNKS = 8;
const UPLOAD_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

type SendChannelData = (channel: SSHChannel, chunk: ChannelDataChunk) => Promise<void>;
type SendJSON = (message: unknown) => void;
type SendBinary = (data: Uint8Array) => void;

interface UploadState {
  requestId: string;
  destinationPath: string;
  uploadPath: string;
  size: number;
  received: number;
  handle: Uint8Array;
  handleClosed: boolean;
  overwrite: boolean;
  expectedMtime?: number | null;
}

export interface UploadResumeOptions {
  uploadId?: string;
  resume?: boolean;
}

interface DownloadState {
  requestId: string;
  cancelled: boolean;
}

/** 打开时的远端 mtime 已变；拒绝写入，由前端提示用户决定是否覆盖。 */
export class SFTPConflictError extends Error {
  constructor(message = 'The remote file changed since it was opened') {
    super(message);
    this.name = 'SFTPConflictError';
  }
}

export interface SftpHandlerOptions {
  /** SSH server identification banner, used to match OpenSSH SFTP wire quirks. */
  serverVersion?: string;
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
  private activeDownload: DownloadState | null = null;
  private upload: UploadState | null = null;

  constructor(
    channel: SSHChannel,
    sendChannelData: SendChannelData,
    sendJSON: SendJSON,
    sendBinary: SendBinary,
    options: SftpHandlerOptions = {},
  ) {
    this.channel = channel;
    this.sendChannelData = sendChannelData;
    this.sendJSON = sendJSON;
    this.sendBinary = sendBinary;
    this.client = new SFTPClient((data: Uint8Array) => this.enqueue(data), {
      serverIdentification: options.serverVersion,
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
      const entries: Record<string, unknown>[] = [];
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

  async download(
    requestId: string,
    path: string,
    startOffset = 0,
    expectedSize?: number | null,
    expectedMtime?: number | null,
  ): Promise<void> {
    let handle: Uint8Array | null = null;
    const download: DownloadState = { requestId, cancelled: false };
    try {
      this.assertReady();
      this.validatePath(path);
      if (!Number.isSafeInteger(startOffset) || startOffset < 0) throw new Error('Invalid download offset');
      if (startOffset > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 64 MiB download limit');
      if (this.activeDownload) throw new Error('Another download is already in progress');
      this.activeDownload = download;
      const attrs = await this.client.stat(path);
      this.assertDownloadActive(download);
      const size = this.safeSize(attrs);
      if (size !== null && size > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 64 MiB download limit');
      if (expectedSize !== undefined && expectedSize !== null && (size === null || size !== expectedSize)) {
        throw new SFTPConflictError('The remote file size changed since the download started');
      }
      if (expectedMtime !== undefined && expectedMtime !== null
        && (typeof attrs.mtime !== 'number' || attrs.mtime !== expectedMtime)) {
        throw new SFTPConflictError('The remote file was modified since the download started');
      }
      if (size !== null && startOffset > size) throw new Error('Invalid download offset');
      handle = await this.client.openFile(path, SFTP_OPEN_FLAGS.READ);
      this.assertDownloadActive(download);
      const filename = path.split('/').filter(Boolean).pop() || 'download';
      this.sendJSON({
        type: 'sftp_download_start', requestId, filename, offset: startOffset,
        ...(size === null ? {} : { size }),
        ...(typeof attrs.mtime === 'number' ? { mtime: attrs.mtime } : {}),
      });
      let offset = startOffset;
      while (size === null || offset < size) {
        this.assertDownloadActive(download);
        const length = size === null ? TRANSFER_CHUNK_SIZE : Math.min(TRANSFER_CHUNK_SIZE, size - offset);
        if (length === 0) break;
        const chunk = await this.client.readFile(handle, offset, length);
        this.assertDownloadActive(download);
        if (chunk === null || chunk.length === 0) break;
        if (offset + chunk.length > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 64 MiB download limit');
        this.sendBinary(chunk);
        offset += chunk.length;
        this.sendJSON(size === null
          ? { type: 'sftp_download_progress', requestId, loaded: offset }
          : { type: 'sftp_download_progress', requestId, loaded: offset, total: size });
      }
      this.assertDownloadActive(download);
      this.sendJSON({ type: 'sftp_download_done', requestId, filename, size: offset });
    } catch (error) {
      if (download.cancelled) this.sendJSON({ type: 'sftp_download_cancelled', requestId });
      else this.reportError('download', error, requestId);
    } finally {
      if (handle) await this.client.closeHandle(handle).catch(() => undefined);
      if (this.activeDownload === download) this.activeDownload = null;
    }
  }

  cancelDownload(requestId: string): void {
    if (this.activeDownload?.requestId === requestId) this.activeDownload.cancelled = true;
  }

  /** Stream editor text over the existing binary SFTP socket, with bounded validation. */
  async readText(requestId: string, path: string): Promise<void> {
    let handle: Uint8Array | null = null;
    const download: DownloadState = { requestId, cancelled: false };
    try {
      this.assertReady();
      this.validatePath(path);
      if (this.activeDownload) throw new Error('Another download is already in progress');
      this.activeDownload = download;
      const attrs = await this.client.stat(path);
      const size = this.safeSize(attrs);
      assertTextFileSize(size);
      handle = await this.client.openFile(path, SFTP_OPEN_FLAGS.READ);
      this.assertDownloadActive(download);
      this.sendJSON({ type: 'sftp_read_text_start', requestId, path });
      const decoder = new TextFileDecoder();
      let offset = 0;
      while (size === null || offset < size) {
        this.assertDownloadActive(download);
        const length = size === null ? TRANSFER_CHUNK_SIZE : Math.min(TRANSFER_CHUNK_SIZE, size - offset);
        const chunk = await this.client.readFile(handle, offset, length);
        this.assertDownloadActive(download);
        if (chunk === null || chunk.length === 0) break;
        decoder.push(chunk);
        this.sendBinary(chunk);
        offset += chunk.length;
      }
      decoder.finish();
      if (size !== null && offset !== size) throw new Error('File changed or was truncated while reading');
      this.sendJSON({ type: 'sftp_read_text_result', requestId, path, size: offset, mtime: attrs.mtime ?? null });
    } catch (error) {
      this.reportError('read', error, requestId);
    } finally {
      if (handle) await this.client.closeHandle(handle).catch(() => undefined);
      if (this.activeDownload === download) this.activeDownload = null;
    }
  }

  async startUpload(
    requestId: string,
    path: string,
    size: number,
    overwrite: boolean,
    expectedMtime?: number | null,
    resumeOptions: UploadResumeOptions = {},
  ): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(path);
      if (this.upload) throw new Error('Another upload is already in progress');
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_UPLOAD_SIZE) throw new Error('Invalid upload size or file exceeds the 2 GiB upload limit');
      const uploadId = resumeOptions.uploadId;
      if (uploadId !== undefined && !UPLOAD_ID_PATTERN.test(uploadId)) throw new Error('Invalid upload identifier');
      const resume = resumeOptions.resume === true;
      let permissions: number | undefined;
      if (overwrite) {
        permissions = await this.destinationPermissionsForUpload(path, expectedMtime, uploadId, resume);
      } else {
        try {
          await this.assertDestinationAbsent(path);
        } catch (error) {
          if (resume && uploadId !== undefined) {
            await this.client.removeFile(this.uploadPath(path, uploadId)).catch(() => undefined);
          }
          throw error;
        }
      }
      // 所有上传先写隐藏临时文件，完成时再原子落位：覆盖写用 posix-rename，
      // 非覆盖写用 SFTP v3 RENAME（目标已存在时失败），中断后可凭同一临时文件续传。
      const uploadPath = this.uploadPath(path, uploadId);
      const existing = resume ? await this.existingUploadOffset(uploadPath, size) : null;
      // 覆盖写：临时文件直接按原文件权限位创建，rename 后权限与创建前一致。
      // 续传则只以 WRITE 打开已确认大小一致的远端半文件，不重新截断。
      const handle = existing === null
        ? await this.client.openFile(
          uploadPath,
          SFTP_OPEN_FLAGS.WRITE | SFTP_OPEN_FLAGS.CREATE | SFTP_OPEN_FLAGS.TRUNCATE | SFTP_OPEN_FLAGS.EXCLUSIVE,
          permissions === undefined ? undefined : { permissions },
        )
        : await this.client.openFile(uploadPath, SFTP_OPEN_FLAGS.WRITE);
      const offset = existing ?? 0;
      this.upload = {
        requestId,
        destinationPath: path,
        uploadPath,
        size,
        received: offset,
        handle,
        handleClosed: false,
        overwrite,
        expectedMtime,
      };
      this.sendJSON({
        type: 'sftp_upload_ready', requestId, path, size, offset,
        maxInFlightChunks: UPLOAD_WINDOW_CHUNKS,
      });
    } catch (error) {
      this.reportError('upload', error, requestId);
    }
  }

  async uploadChunk(data: Uint8Array): Promise<void> {
    const upload = this.upload;
    if (!upload) throw new Error('No upload is in progress');
    if (data.length === 0 || data.length > TRANSFER_CHUNK_SIZE || upload.received + data.length > upload.size) {
      const requestId = upload.requestId;
      await this.abortUpload(upload, true);
      this.reportError('upload', new Error('Invalid upload chunk'), requestId);
      return;
    }
    try {
      await this.client.writeFile(upload.handle, upload.received, data);
      upload.received += data.length;
      this.sendJSON({ type: 'sftp_upload_progress', requestId: upload.requestId, loaded: upload.received, total: upload.size });
    } catch (error) {
      const requestId = upload.requestId;
      await this.abortUpload(upload, true);
      this.reportError('upload', error, requestId);
    }
  }

  async finishUpload(requestId: string): Promise<void> {
    const upload = this.upload;
    try {
      if (!upload || upload.requestId !== requestId) throw new Error('No matching upload is in progress');
      if (upload.received !== upload.size) throw new Error('Upload ended before the declared size was received');
      await this.client.closeHandle(upload.handle);
      upload.handleClosed = true;
      if (upload.overwrite) {
        if (upload.expectedMtime !== undefined && upload.expectedMtime !== null) {
          await this.destinationPermissions(upload.destinationPath, upload.expectedMtime);
        }
        await this.client.rename(upload.uploadPath, upload.destinationPath, true);
      } else {
        // 先确认目标不存在；SFTP v3 RENAME 在合规服务器上也会拒绝覆盖。
        await this.assertDestinationAbsent(upload.destinationPath);
        await this.client.rename(upload.uploadPath, upload.destinationPath);
      }
      this.upload = null;
      let mtime: number | undefined;
      try {
        const attrs: SFTPAttrs = upload.expectedMtime === undefined ? { flags: 0 } : await this.client.stat(upload.destinationPath);
        if (typeof attrs.mtime === 'number') mtime = attrs.mtime;
      } catch { /* An unknown version pauses editor autosave until the user confirms. */ }
      this.sendJSON({
        type: 'sftp_upload_complete', requestId, path: upload.destinationPath, size: upload.received,
        ...(mtime === undefined ? {} : { mtime }),
      });
    } catch (error) {
      if (upload) await this.abortUpload(upload, true);
      this.reportError('upload', error, requestId);
    }
  }

  async cancelUpload(requestId: string): Promise<void> {
    const upload = this.upload;
    if (!upload || upload.requestId !== requestId) return;
    await this.abortUpload(upload, true);
    this.sendJSON({ type: 'sftp_upload_cancelled', requestId });
  }

  async remove(requestId: string, path: string, directory: boolean): Promise<void> {
    const operation = directory ? 'rmdir' : 'delete';
    try {
      this.assertReady();
      this.validatePath(path);
      if (directory) await this.client.rmdir(path);
      else await this.client.removeFile(path);
      this.sendJSON({ type: `sftp_${operation}_result`, requestId, path, success: true });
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
      const directories: string[] = [];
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
                directories.push(child);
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
      for (const file of files) await this.client.removeFile(file);
      for (const directory of directories.reverse()) await this.client.rmdir(directory);
      await this.client.rmdir(target);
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
      let current = '';
      for (const segment of segments) {
        current = current === ''
          ? (absolute ? `/${segment}` : segment)
          : `${current}/${segment}`;
        this.validatePath(current);
        try {
          await this.client.mkdir(current, { permissions: 0o755 });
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
      this.sendJSON({ type: 'sftp_rename_result', requestId, oldPath, newPath, success: true });
    } catch (error) {
      this.reportError('rename', error, requestId);
    }
  }

  async stat(requestId: string, path: string, followSymlink = false): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(path);
      const attrs = followSymlink ? await this.client.stat(path) : await this.client.lstat(path);
      let target: string | undefined;
      if (!followSymlink && getSFTPFileKind(attrs) === 'symlink') {
        try { target = await this.client.readlink(path); } catch { /* info remains usable even without readlink support */ }
      }
      this.sendJSON({
        type: 'sftp_stat_result', requestId, path, followSymlink,
        fileType: getSFTPFileKind(attrs),
        size: attrs.size ?? null,
        mode: attrs.permissions ?? null,
        permissions: formatSFTPPermissions(attrs),
        uid: attrs.uid ?? null,
        gid: attrs.gid ?? null,
        atime: attrs.atime ?? null,
        mtime: attrs.mtime ?? null,
        ...(target === undefined ? {} : { target }),
      });
    } catch (error) {
      this.reportError('stat', error, requestId);
    }
  }

  private async collectRecursiveEntries(target: string): Promise<{
    rootIsDirectory: boolean; files: string[]; directories: string[]; skipped: number;
  }> {
    const files: string[] = [];
    const directories: string[] = [];
    let skipped = 0;
    let count = 0;
    const encoder = new TextEncoder();
    const rootKind = getSFTPFileKind(await this.client.lstat(target));
    if (rootKind === 'file') return { rootIsDirectory: false, files, directories, skipped };
    if (rootKind !== 'directory') throw new Error('Recursive operation requires a directory or regular file');
    const walk = async (directory: string, depth: number): Promise<void> => {
      if (depth > MAX_RMTREE_DEPTH) throw new Error('Directory tree is too deep for recursive operation');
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
              throw new Error(`Directory contains more than ${MAX_RMTREE_ENTRIES} entries; refusing recursive operation`);
            }
            const child = directory.endsWith('/') ? `${directory}${entry.filename}` : `${directory}/${entry.filename}`;
            this.validatePath(child);
            let kind = getSFTPFileKind(entry.attrs);
            if (kind === 'unknown') kind = getSFTPFileKind(await this.client.lstat(child));
            if (kind === 'directory') {
              directories.push(child);
              await walk(child, depth + 1);
            } else if (kind === 'file') {
              files.push(child);
            } else {
              skipped++;
            }
          }
        }
      } finally {
        await this.client.closeHandle(handle).catch(() => undefined);
      }
    };
    await walk(target, 0);
    return { rootIsDirectory: true, files, directories, skipped };
  }

  async chmod(requestId: string, path: string, mode: number, recursive = false): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(path);
      if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
        throw new Error('Invalid permission mode');
      }
      if (!recursive) {
        await this.client.setstat(path, { permissions: mode });
        this.sendJSON({ type: 'sftp_chmod_result', requestId, path, mode, success: true });
        return;
      }
      const tree = await this.collectRecursiveEntries(path);
      for (const file of tree.files) await this.client.setstat(file, { permissions: mode });
      for (const directory of tree.directories.reverse()) await this.client.setstat(directory, { permissions: mode });
      await this.client.setstat(path, { permissions: mode });
      this.sendJSON({
        type: 'sftp_chmod_result', requestId, path, mode, recursive: true,
        files: tree.rootIsDirectory ? tree.files.length : 1,
        directories: tree.rootIsDirectory ? tree.directories.length + 1 : 0,
        skipped: tree.skipped, success: true,
      });
    } catch (error) {
      this.reportError('chmod', error, requestId);
    }
  }

  async chown(requestId: string, path: string, uid?: number, gid?: number, recursive = false): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(path);
      const validateId = (value: number | undefined, label: string): void => {
        if (value === undefined) return;
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error(`Invalid ${label}`);
      };
      validateId(uid, 'uid');
      validateId(gid, 'gid');
      if (uid === undefined && gid === undefined) throw new Error('A uid or gid is required');
      if (!recursive) {
        let targetUid = uid;
        let targetGid = gid;
        if (targetUid === undefined || targetGid === undefined) {
          const attrs = await this.client.stat(path);
          if (targetUid === undefined) {
            if (typeof attrs.uid !== 'number') throw new Error('Remote server did not report a numeric uid');
            targetUid = attrs.uid;
          }
          if (targetGid === undefined) {
            if (typeof attrs.gid !== 'number') throw new Error('Remote server did not report a numeric gid');
            targetGid = attrs.gid;
          }
        }
        await this.client.setstat(path, { uid: targetUid, gid: targetGid });
        this.sendJSON({
          type: 'sftp_chown_result', requestId, path, uid: targetUid, gid: targetGid, success: true,
        });
        return;
      }
      const tree = await this.collectRecursiveEntries(path);
      const apply = async (target: string): Promise<{ uid: number; gid: number }> => {
        let targetUid = uid;
        let targetGid = gid;
        if (targetUid === undefined || targetGid === undefined) {
          const attrs = await this.client.lstat(target);
          if (targetUid === undefined) {
            if (typeof attrs.uid !== 'number') throw new Error('Remote server did not report a numeric uid');
            targetUid = attrs.uid;
          }
          if (targetGid === undefined) {
            if (typeof attrs.gid !== 'number') throw new Error('Remote server did not report a numeric gid');
            targetGid = attrs.gid;
          }
        }
        await this.client.setstat(target, { uid: targetUid, gid: targetGid });
        return { uid: targetUid, gid: targetGid };
      };
      for (const file of tree.files) await apply(file);
      for (const directory of tree.directories.reverse()) await apply(directory);
      const root = await apply(path);
      this.sendJSON({
        type: 'sftp_chown_result', requestId, path, uid: root.uid, gid: root.gid, recursive: true,
        files: tree.rootIsDirectory ? tree.files.length : 1,
        directories: tree.rootIsDirectory ? tree.directories.length + 1 : 0,
        skipped: tree.skipped, success: true,
      });
    } catch (error) {
      this.reportError('chown', error, requestId);
    }
  }

  async settime(requestId: string, path: string, atime: number, mtime: number): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(path);
      if (!Number.isInteger(atime) || atime < 0 || atime > 0xffffffff || !Number.isInteger(mtime) || mtime < 0 || mtime > 0xffffffff) {
        throw new Error('Invalid file time');
      }
      await this.client.setstat(path, { atime, mtime });
      this.sendJSON({ type: 'sftp_settime_result', requestId, path, atime, mtime, success: true });
    } catch (error) {
      this.reportError('settime', error, requestId);
    }
  }

  async readlink(requestId: string, path: string): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(path);
      const target = await this.client.readlink(path);
      this.validatePath(target);
      this.sendJSON({ type: 'sftp_readlink_result', requestId, path, target });
    } catch (error) {
      this.reportError('readlink', error, requestId);
    }
  }

  async symlink(requestId: string, target: string, linkPath: string): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(target);
      this.validatePath(linkPath);
      if (target === linkPath) throw new Error('Symlink target and link path must differ');
      await this.client.symlink(target, linkPath);
      this.sendJSON({ type: 'sftp_symlink_result', requestId, path: linkPath, target, success: true });
    } catch (error) {
      this.reportError('symlink', error, requestId);
    }
  }

  async statvfs(requestId: string, path: string): Promise<void> {
    try {
      this.assertReady();
      this.validatePath(path);
      const stats = await this.client.statvfs(path);
      this.sendJSON({ type: 'sftp_statvfs_result', requestId, path, ...stats });
    } catch (error) {
      this.reportError('statvfs', error, requestId);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    // 连接中断时保留远端半文件与临时文件，供重连后按偏移续传；显式取消/错误才清理。
    this.upload = null;
    this.activeDownload = null;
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

  private async abortUpload(upload: UploadState, removePartial: boolean): Promise<void> {
    if (this.upload === upload) this.upload = null;
    if (!upload.handleClosed) {
      await this.client.closeHandle(upload.handle).catch(() => undefined);
      upload.handleClosed = true;
    }
    if (removePartial) await this.client.removeFile(upload.uploadPath).catch(() => undefined);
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

  private assertDownloadActive(download: DownloadState): void {
    if (this.activeDownload !== download || download.cancelled) throw new Error('Download cancelled');
  }

  /**
   * 覆盖写前读取目标权限位；带 expectedMtime 时同时做并发冲突校验，
   * 不一致直接抛 SFTPConflictError（只在控制消息里回报，不创建任何文件）。
   */
  private async destinationPermissions(path: string, expectedMtime?: number | null): Promise<number | undefined> {
    const checkMtime = expectedMtime !== undefined && expectedMtime !== null;
    let attrs: SFTPAttrs;
    try {
      attrs = await this.client.stat(path);
    } catch (error) {
      if (!checkMtime) return undefined;
      if (error instanceof SFTPStatusError && error.code === SFTP_STATUS.NO_SUCH_FILE) {
        throw new SFTPConflictError('The remote file was removed since it was opened');
      }
      throw error;
    }
    if (checkMtime && attrs.mtime !== expectedMtime) {
      throw new SFTPConflictError();
    }
    return attrs.permissions === undefined ? undefined : attrs.permissions & 0o7777;
  }

  private temporaryUploadPath(path: string): string {
    const separator = path.lastIndexOf('/');
    const parent = separator >= 0 ? path.slice(0, separator + 1) : '';
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const temporary = `${parent}.cf-webssh-upload-${suffix}`;
    this.validatePath(temporary);
    return temporary;
  }

  private uploadPath(path: string, uploadId?: string): string {
    if (uploadId === undefined) return this.temporaryUploadPath(path);
    const separator = path.lastIndexOf('/');
    const parent = separator >= 0 ? path.slice(0, separator + 1) : '';
    const temporary = `${parent}.cf-webssh-upload-${uploadId}`;
    this.validatePath(temporary);
    if (temporary === path) throw new Error('Upload temporary path conflicts with destination');
    return temporary;
  }

  /**
   * 续传覆盖上传时先校验目标是否仍满足 expectedMtime；校验失败说明本次上传无法继续，
   * 清理已留下的临时半文件，避免冲突后残留。
   */
  private async destinationPermissionsForUpload(
    path: string,
    expectedMtime: number | null | undefined,
    uploadId: string | undefined,
    resume: boolean,
  ): Promise<number | undefined> {
    try {
      return await this.destinationPermissions(path, expectedMtime);
    } catch (error) {
      if (resume && uploadId !== undefined) {
        await this.client.removeFile(this.uploadPath(path, uploadId)).catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * 读取可续传的半文件现有大小；不存在返回 null。拒绝符号链接等非普通文件，
   * 以及比声明上传大小还大的不匹配状态。
   */
  private async existingUploadOffset(path: string, size: number): Promise<number | null> {
    let attrs: SFTPAttrs;
    try {
      attrs = await this.client.lstat(path);
    } catch (error) {
      if (error instanceof SFTPStatusError && error.code === SFTP_STATUS.NO_SUCH_FILE) return null;
      throw error;
    }
    if (getSFTPFileKind(attrs) !== 'file') throw new Error('Remote upload path is not a regular file');
    const existing = this.safeSize(attrs);
    if (existing === null || existing > size) throw new Error('Remote partial upload does not match the declared size');
    return existing;
  }

  private async assertDestinationAbsent(path: string): Promise<void> {
    try {
      await this.client.lstat(path);
    } catch (error) {
      if (error instanceof SFTPStatusError && error.code === SFTP_STATUS.NO_SUCH_FILE) return;
      throw error;
    }
    throw new SFTPConflictError('The destination file already exists');
  }

  private formatEntry(entry: SFTPDirEntry): Record<string, unknown> {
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
