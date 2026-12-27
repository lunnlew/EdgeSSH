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
import { zipArchiveChunks, zipArchiveSize, type ZipStreamEntry } from './zip-stream';
import type { SftpListEntry, SftpServerMessage } from '../shared/protocol';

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
// 下载端同样保持有界预读窗口，按顺序向客户端发送，协议语义不变。
const DOWNLOAD_WINDOW_CHUNKS = 8;
const RMTREE_CONCURRENCY = 16;
const MAX_KNOWN_DIRECTORIES = 4096;
const UPLOAD_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

type SendChannelData = (channel: SSHChannel, chunk: ChannelDataChunk) => Promise<void>;
type SendJSON = (message: SftpServerMessage) => void;
type SendBinary = (data: Uint8Array) => void;

interface UploadState {
  requestId: string;
  destinationPath: string;
  uploadPath: string;
  size: number;
  /** 已分配给写入请求的累计字节数（下一块的写入偏移）。 */
  received: number;
  /** 已按顺序确认完成、可以回报给客户端的累计字节数。 */
  acked: number;
  /** 串行化写入结果确认与进度消息，保证进度严格按块顺序到达。 */
  ackChain: Promise<void>;
  cancelled: boolean;
  failed: Error | null;
  handle: Uint8Array;
  handleClosed: boolean;
  overwrite: boolean;
  expectedMtime?: number | null;
}

export interface UploadResumeOptions {
  uploadId?: string;
  resume?: boolean;
  /** Source file's ordinary permission bits (0..0o777), used only for new destinations. */
  permissions?: number;
}

interface DownloadState {
  requestId: string;
  cancelled: boolean;
  onCancel?: () => void;
}

interface FolderZipFile {
  relative: string;
  remotePath: string;
  size: number;
  mtime: number | null;
}

export interface DownloadStreamResult {
  stream: ReadableStream<Uint8Array>;
  filename: string;
  size: number | null;
  mtime: number | null;
}

/** 打开时的远端 mtime 已变；拒绝写入，由前端提示用户决定是否覆盖。 */
export class SFTPConflictError extends Error {
  constructor(message = 'The remote file changed since it was opened') {
    super(message);
    this.name = 'SFTPConflictError';
  }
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
  /** 近期已确认存在的目录，避免批量建目录 / 上传目录时重复 mkdir+lstat。 */
  private readonly knownDirectories = new Set<string>();

  constructor(channel: SSHChannel, sendChannelData: SendChannelData, sendJSON: SendJSON, sendBinary: SendBinary) {
    this.channel = channel;
    this.sendChannelData = sendChannelData;
    this.sendJSON = sendJSON;
    this.sendBinary = sendBinary;
    this.client = new SFTPClient((data: Uint8Array) => this.enqueue(data));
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
      const kind = getSFTPFileKind(attrs);
      if (kind !== 'file' && kind !== 'unknown') throw new Error('Remote download path is not a regular file');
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
        ...(attrs.permissions === undefined ? {} : { permissions: attrs.permissions & 0o777 }),
      });
      let offset = startOffset;
      for await (const chunk of this.readFileChunks(handle, startOffset, size, () => this.assertDownloadActive(download))) {
        this.assertDownloadActive(download);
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

  /** 为浏览器原生 HTTP 下载打开单文件字节流；进度与取消仍通过现有 SFTP WebSocket 通道同步。 */
  async openDownloadStream(requestId: string, path: string): Promise<DownloadStreamResult> {
    const download: DownloadState = { requestId, cancelled: false };
    let handle: Uint8Array | null = null;
    let started = false;
    try {
      this.assertReady();
      this.validatePath(path);
      if (this.activeDownload) throw new Error('Another download is already in progress');
      this.activeDownload = download;
      const attrs = await this.client.stat(path);
      this.assertDownloadActive(download);
      const kind = getSFTPFileKind(attrs);
      if (kind !== 'file' && kind !== 'unknown') throw new Error('Remote download path is not a regular file');
      const size = this.safeSize(attrs);
      if (size !== null && size > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 64 MiB download limit');
      handle = await this.client.openFile(path, SFTP_OPEN_FLAGS.READ);
      this.assertDownloadActive(download);
      const filename = path.split('/').filter(Boolean).pop() || 'download';
      const mtime = typeof attrs.mtime === 'number' ? attrs.mtime : null;
      this.sendJSON({
        type: 'sftp_download_start', requestId, filename, offset: 0,
        ...(size === null ? {} : { size }),
        ...(mtime === null ? {} : { mtime }),
      });
      started = true;
      return {
        filename, size, mtime,
        stream: this.createDownloadStream(download, filename, size === null ? null : size, this.readFileChunks(handle, 0, size, () => this.assertDownloadActive(download)), {
          close: async () => {
            if (handle) {
              const current = handle;
              handle = null;
              await this.client.closeHandle(current).catch(() => undefined);
            }
            if (this.activeDownload === download) this.activeDownload = null;
          },
        }),
      };
    } catch (error) {
      if (handle) await this.client.closeHandle(handle).catch(() => undefined);
      if (this.activeDownload === download) this.activeDownload = null;
      if (!started) {
        if (download.cancelled) this.sendJSON({ type: 'sftp_download_cancelled', requestId });
        else this.reportError('download', error, requestId);
      }
      throw error;
    }
  }

  /** 服务端递归扫描目录并流式生成不压缩 ZIP；浏览器只接收最终响应流。 */
  async openFolderDownloadStream(requestId: string, path: string): Promise<DownloadStreamResult> {
    const download: DownloadState = { requestId, cancelled: false };
    let started = false;
    try {
      this.assertReady();
      this.validatePath(path);
      if (this.activeDownload) throw new Error('Another download is already in progress');
      this.activeDownload = download;
      const folder = await this.scanFolderZip(path, () => this.assertDownloadActive(download));
      const entries: ZipStreamEntry[] = [
        { name: `${folder.rootName}/`, size: 0, directory: true },
        ...folder.directories.map((relative): ZipStreamEntry => ({
          name: `${folder.rootName}/${relative}/`, size: 0, directory: true,
        })),
        ...folder.files.map((file): ZipStreamEntry => ({
          name: `${folder.rootName}/${file.relative}`,
          mtime: file.mtime,
          size: file.size,
          open: () => this.readRemoteFile(file.remotePath, file.size, () => this.assertDownloadActive(download)),
        })),
      ];
      const zipSize = zipArchiveSize(entries);
      const filename = `${folder.rootName}.zip`;
      this.sendJSON({ type: 'sftp_download_start', requestId, filename, offset: 0, size: zipSize });
      started = true;
      const chunks = zipArchiveChunks(entries, { assertActive: () => this.assertDownloadActive(download) });
      return {
        filename, size: zipSize, mtime: null,
        stream: this.createDownloadStream(download, filename, zipSize, chunks, {
          close: async () => {
            if (this.activeDownload === download) this.activeDownload = null;
          },
        }),
      };
    } catch (error) {
      if (this.activeDownload === download) this.activeDownload = null;
      if (!started) {
        if (download.cancelled) this.sendJSON({ type: 'sftp_download_cancelled', requestId });
        else this.reportError('download', error, requestId);
      }
      throw error;
    }
  }

  /** 把已校验的读块序列接到 HTTP Response 流上，并负责完成/取消/错误通知与句柄释放。 */
  private createDownloadStream(
    download: DownloadState,
    filename: string,
    size: number | null,
    chunks: AsyncGenerator<Uint8Array, void, void>,
    cleanup: { close: () => Promise<void> },
  ): ReadableStream<Uint8Array> {
    let closed = false;
    let finished = false;
    let emitted = 0;
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await cleanup.close();
    };
    const notifyCancelled = (): void => {
      if (finished) return;
      finished = true;
      this.sendJSON({ type: 'sftp_download_cancelled', requestId: download.requestId });
    };
    download.onCancel = () => {
      notifyCancelled();
      void close();
      try { controllerRef?.error(new Error('Download cancelled')); } catch { /* stream is already closed */ }
    };
    return new ReadableStream<Uint8Array>({
      start: (controller) => { controllerRef = controller; },
      pull: async (controller) => {
        controllerRef = controller;
        if (download.cancelled || finished) {
          try { controller.error(new Error('Download cancelled')); } catch { /* ignore */ }
          return;
        }
        try {
          const { value, done } = await chunks.next();
          if (finished) return;
          if (done) {
            if (size !== null && emitted !== size) throw new Error('File changed or was truncated while reading');
            finished = true;
            await close();
            this.sendJSON({ type: 'sftp_download_done', requestId: download.requestId, filename, size: emitted });
            controller.close();
            return;
          }
          emitted += value.length;
          if (size === null && emitted > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 64 MiB download limit');
          this.sendJSON(size === null
            ? { type: 'sftp_download_progress', requestId: download.requestId, loaded: emitted }
            : { type: 'sftp_download_progress', requestId: download.requestId, loaded: emitted, total: size });
          controller.enqueue(value);
        } catch (error) {
          if (finished) return;
          finished = true;
          await close();
          if (download.cancelled) {
            this.sendJSON({ type: 'sftp_download_cancelled', requestId: download.requestId });
          } else {
            this.reportError('download', error, download.requestId);
          }
          try { controller.error(error instanceof Error ? error : new Error(String(error))); } catch { /* ignore */ }
        }
      },
      cancel: async () => {
        download.cancelled = true;
        notifyCancelled();
        await close();
      },
    });
  }

  cancelDownload(requestId: string): void {
    const download = this.activeDownload;
    if (!download || download.requestId !== requestId || download.cancelled) return;
    download.cancelled = true;
    download.onCancel?.();
  }

  private async scanFolderZip(
    path: string,
    assertActive: () => void,
  ): Promise<{ rootName: string; directories: string[]; files: FolderZipFile[] }> {
    const target = path.replace(/\/+$/, '') || '/';
    const segments = target.split('/').filter(Boolean);
    if (segments.some((segment) => segment === '.' || segment === '..')) throw new Error('Invalid remote folder path');
    const rootName = segments[segments.length - 1];
    if (!rootName || rootName.includes('\\') || /[\x00-\x1f/]/.test(rootName)) throw new Error('The folder name is invalid.');
    const rootAttrs = await this.client.lstat(target);
    assertActive();
    if (getSFTPFileKind(rootAttrs) !== 'directory') throw new Error('Remote folder download requires a directory');
    const encoder = new TextEncoder();
    const directories: string[] = [];
    const files: FolderZipFile[] = [];
    let entryCount = 0;
    let totalSize = 0;
    const walk = async (directoryPath: string, relative: string, depth: number): Promise<void> => {
      assertActive();
      const handle = await this.client.openDir(directoryPath);
      try {
        for (;;) {
          const batch = await this.client.readDir(handle);
          assertActive();
          if (batch === null || batch.length === 0) break;
          for (const entry of batch) {
            if (entry.filename === '.' || entry.filename === '..') continue;
            const nameBytes = encoder.encode(entry.filename).length;
            if (nameBytes < 1 || nameBytes > MAX_FILENAME_BYTES || entry.filename.includes('\0')
              || entry.filename.includes('/') || entry.filename.includes('\\')) {
              throw new Error('The remote directory contains an invalid filename; it cannot be downloaded as a ZIP.');
            }
            if (++entryCount > MAX_RMTREE_ENTRIES) {
              throw new Error('The remote folder contains more than 10000 entries; refusing to build the ZIP.');
            }
            const childRelative = relative ? `${relative}/${entry.filename}` : entry.filename;
            const childPath = directoryPath.endsWith('/') ? `${directoryPath}${entry.filename}` : `${directoryPath}/${entry.filename}`;
            this.validatePath(childPath);
            const kind = getSFTPFileKind(entry.attrs);
            if (kind === 'directory') {
              const childDepth = depth + 1;
              if (childDepth > MAX_RMTREE_DEPTH) {
                throw new Error('The remote folder tree is deeper than 64 levels and cannot be downloaded as a ZIP.');
              }
              directories.push(childRelative);
              await walk(childPath, childRelative, childDepth);
            } else if (kind === 'file') {
              const size = this.safeSize(entry.attrs);
              if (size === null) throw new Error('The remote file size is invalid; it cannot be downloaded as a ZIP.');
              if (size > MAX_DOWNLOAD_SIZE) {
                throw new Error('The folder contains a file larger than 64 MiB; it cannot be downloaded as a ZIP.');
              }
              totalSize += size;
              if (totalSize > MAX_DOWNLOAD_SIZE) {
                throw new Error('The folder exceeds the 64 MiB download limit and cannot be downloaded as a ZIP.');
              }
              files.push({
                relative: childRelative,
                remotePath: childPath,
                size,
                mtime: typeof entry.attrs.mtime === 'number' ? entry.attrs.mtime : null,
              });
            }
          }
        }
      } finally {
        await this.client.closeHandle(handle).catch(() => undefined);
      }
    };
    await walk(target, '', 0);
    directories.sort((left, right) => {
      const leftDepth = left.split('/').length;
      const rightDepth = right.split('/').length;
      return leftDepth - rightDepth || (left < right ? -1 : left > right ? 1 : 0);
    });
    files.sort((left, right) => (left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0));
    return { rootName, directories, files };
  }

  private async *readRemoteFile(
    path: string,
    size: number,
    assertActive: () => void,
  ): AsyncGenerator<Uint8Array, void, void> {
    this.validatePath(path);
    const handle = await this.client.openFile(path, SFTP_OPEN_FLAGS.READ);
    try {
      assertActive();
      yield* this.readFileChunks(handle, 0, size, assertActive);
    } finally {
      await this.client.closeHandle(handle).catch(() => undefined);
    }
  }

  /**
   * 按顺序产出文件块；已知大小时预读固定窗口，短读时退回顺序读取，
   * 既隐藏逐块 RTT，又不会跳过数据。未知大小时保持原有顺序语义。
   */
  private async *readFileChunks(
    handle: Uint8Array,
    startOffset: number,
    size: number | null,
    assertActive: () => void,
  ): AsyncGenerator<Uint8Array, void, void> {
    let offset = startOffset;
    if (size === null) {
      for (;;) {
        assertActive();
        const chunk = await this.client.readFile(handle, offset, TRANSFER_CHUNK_SIZE);
        assertActive();
        if (chunk === null || chunk.length === 0) return;
        yield chunk;
        offset += chunk.length;
      }
    }
    type ReadResult = { offset: number; requested: number; chunk: Uint8Array | null; error?: Error };
    const startRead = (readOffset: number): Promise<ReadResult> => {
      const requested = Math.min(TRANSFER_CHUNK_SIZE, size - readOffset);
      return this.client.readFile(handle, readOffset, requested).then(
        (chunk) => ({ offset: readOffset, requested, chunk }),
        (error: unknown) => ({
          offset: readOffset,
          requested,
          chunk: null,
          error: error instanceof Error ? error : new Error(String(error)),
        }),
      );
    };
    let nextOffset = startOffset;
    const window: Array<Promise<ReadResult>> = [];
    const fill = (): void => {
      while (window.length < DOWNLOAD_WINDOW_CHUNKS && nextOffset < size) {
        const readOffset = nextOffset;
        nextOffset += Math.min(TRANSFER_CHUNK_SIZE, size - readOffset);
        window.push(startRead(readOffset));
      }
    };
    fill();
    let sequential = false;
    for (;;) {
      assertActive();
      if (!sequential && window.length > 0) {
        const result = await window.shift()!;
        assertActive();
        if (result.error) throw result.error;
        const chunk = result.chunk;
        if (chunk === null || chunk.length === 0) return;
        if (offset !== result.offset) throw new Error('SFTP read offset mismatch');
        yield chunk;
        offset += chunk.length;
        if (chunk.length < result.requested) {
          // 短读说明服务器或文件边界与预取偏移不一致：丢弃在途预读，改为顺序续读。
          sequential = true;
          window.length = 0;
          continue;
        }
        fill();
        if (window.length === 0 && offset >= size) return;
        continue;
      }
      if (offset >= size) return;
      const requested = Math.min(TRANSFER_CHUNK_SIZE, size - offset);
      const chunk = await this.client.readFile(handle, offset, requested);
      assertActive();
      if (chunk === null || chunk.length === 0) return;
      yield chunk;
      offset += chunk.length;
    }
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
      for await (const chunk of this.readFileChunks(handle, 0, size, () => this.assertDownloadActive(download))) {
        this.assertDownloadActive(download);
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
      const requestedPermissions = resumeOptions.permissions;
      if (requestedPermissions !== undefined && (!Number.isSafeInteger(requestedPermissions) || requestedPermissions < 0 || requestedPermissions > 0o777)) {
        throw new Error('Invalid upload permissions');
      }
      const resume = resumeOptions.resume === true;
      let permissions: number | undefined;
      if (overwrite) {
        permissions = await this.destinationPermissionsForUpload(path, expectedMtime, uploadId, resume);
        // 目标没有权限信息（如被替换成无权限字段的文件）时退回到源文件的普通权限位。
        if (permissions === undefined) permissions = requestedPermissions;
      } else {
        try {
          await this.assertDestinationAbsent(path);
        } catch (error) {
          if (resume && uploadId !== undefined) {
            await this.client.removeFile(this.uploadPath(path, uploadId)).catch(() => undefined);
          }
          throw error;
        }
        permissions = requestedPermissions;
      }
      // 所有上传先写隐藏临时文件，完成时再原子落位：覆盖写用 posix-rename，
      // 非覆盖写用 SFTP v3 RENAME（目标已存在时失败），中断后可凭同一临时文件续传。
      const uploadPath = this.uploadPath(path, uploadId);
      const existing = resume ? await this.existingUploadOffset(uploadPath, size) : null;
      // 覆盖写沿用原文件权限位；新文件按来源普通权限位创建（由服务端 umask 约束）。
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
        acked: offset,
        ackChain: Promise.resolve(),
        cancelled: false,
        failed: null,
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
    if (upload.cancelled || upload.failed) return;
    if (data.length === 0 || data.length > TRANSFER_CHUNK_SIZE || upload.received + data.length > upload.size) {
      const requestId = upload.requestId;
      const error = new Error('Invalid upload chunk');
      upload.failed = error;
      await this.abortUpload(upload, true);
      this.reportError('upload', error, requestId);
      return;
    }
    const offset = upload.received;
    const loaded = offset + data.length;
    // 先分配偏移并立即发出 SFTP WRITE，让多个块共享同一 RTT；
    // 进度确认仍沿 ackChain 严格按块顺序发送，兼容 CLI / 浏览器的逐块 ACK 协议。
    upload.received = loaded;
    let write: Promise<true | Error>;
    try {
      write = this.client.writeFile(upload.handle, offset, data).then(
        () => true,
        (error: unknown) => error instanceof Error ? error : new Error(String(error)),
      );
    } catch (error) {
      write = Promise.resolve(error instanceof Error ? error : new Error(String(error)));
    }
    const step = upload.ackChain.then(async () => {
      if (upload.cancelled || upload.failed || this.upload !== upload) return;
      const outcome = await write;
      if (outcome !== true) {
        if (upload.cancelled || upload.failed || this.upload !== upload) return;
        upload.failed = outcome;
        await this.abortUpload(upload, true);
        this.reportError('upload', outcome, upload.requestId);
        return;
      }
      if (upload.cancelled || upload.failed || this.upload !== upload) return;
      upload.acked = loaded;
      this.sendJSON({ type: 'sftp_upload_progress', requestId: upload.requestId, loaded, total: upload.size });
    });
    upload.ackChain = step.catch(() => undefined);
    await step;
  }

  async finishUpload(requestId: string): Promise<void> {
    const upload = this.upload;
    try {
      if (!upload || upload.requestId !== requestId) throw new Error('No matching upload is in progress');
      await upload.ackChain;
      if (upload.failed) throw upload.failed;
      if (upload.cancelled) throw new Error('Upload was cancelled');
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
      if (upload && this.upload === upload) await this.abortUpload(upload, true);
      this.reportError('upload', error, requestId);
    }
  }

  async cancelUpload(requestId: string): Promise<void> {
    const upload = this.upload;
    if (!upload || upload.requestId !== requestId) return;
    upload.cancelled = true;
    await this.abortUpload(upload, true);
    this.sendJSON({ type: 'sftp_upload_cancelled', requestId });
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
    if (this.upload) this.upload.cancelled = true;
    this.upload = null;
    this.activeDownload = null;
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
   * 覆盖写前用 lstat 读取目标类型与权限位；带 expectedMtime 时同时做并发冲突校验，
   * 不一致直接抛 SFTPConflictError（只在控制消息里回报，不创建任何文件）。
   * 拒绝覆盖符号链接、目录和特殊文件，避免静默替换目标类型或跟随链接写到别处。
   */
  private async destinationPermissions(path: string, expectedMtime?: number | null): Promise<number | undefined> {
    const checkMtime = expectedMtime !== undefined && expectedMtime !== null;
    let attrs: SFTPAttrs;
    try {
      attrs = await this.client.lstat(path);
    } catch (error) {
      if (!checkMtime) return undefined;
      if (error instanceof SFTPStatusError && error.code === SFTP_STATUS.NO_SUCH_FILE) {
        throw new SFTPConflictError('The remote file was removed since it was opened');
      }
      throw error;
    }
    const kind = getSFTPFileKind(attrs);
    if (kind !== 'file' && kind !== 'unknown') {
      throw new Error(kind === 'symlink'
        ? 'Refusing to overwrite a remote symbolic link destination'
        : 'Remote upload destination is not a regular file');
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
