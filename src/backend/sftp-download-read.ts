import { SFTP_OPEN_FLAGS, getSFTPFileKind, type SFTPAttrs, type SFTPClient } from '../ssh/sftp';
import { DOWNLOAD_TIMEOUT_MESSAGE } from './sftp-errors';
import { DOWNLOAD_WINDOW_CHUNKS, MAX_DOWNLOAD_SIZE, MAX_FILENAME_BYTES, MAX_FOLDER_DOWNLOAD_SIZE, MAX_RMTREE_DEPTH, MAX_RMTREE_ENTRIES, TRANSFER_CHUNK_SIZE } from './sftp-limits';
import type { DownloadState, SendJSON } from './sftp-types';

export interface FolderZipFile {
  relative: string;
  remotePath: string;
  size: number;
  mtime: number | null;
}

export interface FolderZipScan {
  rootName: string;
  directories: string[];
  files: FolderZipFile[];
}

/** 目录扫描上限；缺省沿用同步目录下载的 64 MiB / 10000 项 / 64 层限制。 */
export interface FolderZipScanLimits {
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxEntries?: number;
  maxDepth?: number;
}

/** 后台目录导出的扫描/打包参数；上限由 Worker 任务配置下发，不再受同步 64 MiB 限制。 */
export interface FolderExportOptions {
  maxBytes: number;
  maxFiles: number;
  maxDepth?: number;
  assertActive?: () => void;
  /** 已写入 ZIP 字节数（含头/中央目录）与已完成文件数；用于任务进度落库。 */
  onProgress?: (writtenBytes: number, filesDone: number) => void;
}

export interface FolderExportStream {
  filename: string;
  rootName: string;
  /** 与 zipArchiveChunks 输出严格一致的 ZIP 总字节数。 */
  size: number;
  fileCount: number;
  totalBytes: number;
  chunks: AsyncGenerator<Uint8Array, void, void>;
}

function formatLimitBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024 && bytes % (1024 * 1024 * 1024) === 0) return `${bytes / (1024 * 1024 * 1024)} GiB`;
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`;
  return `${bytes} bytes`;
}

/** 异步后台导出可覆盖扫描上限（如 1 GiB 单包上限）；同步路径不传 limits 时行为与文案保持原样。 */
export async function scanFolderZip(
  client: SFTPClient,
  path: string,
  validatePath: (path: string) => void,
  safeSize: (attrs: SFTPAttrs) => number | null,
  assertActive: () => void,
  limits: FolderZipScanLimits = {},
): Promise<FolderZipScan> {
  const maxFileBytes = limits.maxFileBytes ?? MAX_FOLDER_DOWNLOAD_SIZE;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_FOLDER_DOWNLOAD_SIZE;
  const maxEntries = limits.maxEntries ?? MAX_RMTREE_ENTRIES;
  const maxDepth = limits.maxDepth ?? MAX_RMTREE_DEPTH;
  const target = path.replace(/\/+$/, '') || '/';
  const segments = target.split('/').filter(Boolean);
  if (segments.some((segment) => segment === '.' || segment === '..')) throw new Error('Invalid remote folder path');
  const rootName = segments[segments.length - 1];
  if (!rootName || rootName.includes('\\') || /[\x00-\x1f/]/.test(rootName)) throw new Error('The folder name is invalid.');
  const rootAttrs = await client.lstat(target);
  assertActive();
  if (getSFTPFileKind(rootAttrs) !== 'directory') throw new Error('Remote folder download requires a directory');
  const encoder = new TextEncoder();
  const directories: string[] = [];
  const files: FolderZipFile[] = [];
  let entryCount = 0;
  let totalSize = 0;
  const walk = async (directoryPath: string, relative: string, depth: number): Promise<void> => {
    assertActive();
    const handle = await client.openDir(directoryPath);
    try {
      for (;;) {
        const batch = await client.readDir(handle);
        assertActive();
        if (batch === null || batch.length === 0) break;
        for (const entry of batch) {
          if (entry.filename === '.' || entry.filename === '..') continue;
          const nameBytes = encoder.encode(entry.filename).length;
          if (nameBytes < 1 || nameBytes > MAX_FILENAME_BYTES || entry.filename.includes('\0')
            || entry.filename.includes('/') || entry.filename.includes('\\')) {
            throw new Error('The remote directory contains an invalid filename; it cannot be downloaded as a ZIP.');
          }
          if (++entryCount > maxEntries) {
            throw new Error(maxEntries === MAX_RMTREE_ENTRIES
              ? 'The remote folder contains more than 10000 entries; refusing to build the ZIP.'
              : `The remote folder contains more than ${maxEntries} entries; refusing to build the ZIP.`);
          }
          const childRelative = relative ? `${relative}/${entry.filename}` : entry.filename;
          const childPath = directoryPath.endsWith('/') ? `${directoryPath}${entry.filename}` : `${directoryPath}/${entry.filename}`;
          validatePath(childPath);
          const kind = getSFTPFileKind(entry.attrs);
          if (kind === 'directory') {
            const childDepth = depth + 1;
            if (childDepth > maxDepth) {
              throw new Error(maxDepth === MAX_RMTREE_DEPTH
                ? 'The remote folder tree is deeper than 64 levels and cannot be downloaded as a ZIP.'
                : `The remote folder tree is deeper than ${maxDepth} levels and cannot be downloaded as a ZIP.`);
            }
            directories.push(childRelative);
            await walk(childPath, childRelative, childDepth);
          } else if (kind === 'file') {
            const size = safeSize(entry.attrs);
            if (size === null) throw new Error('The remote file size is invalid; it cannot be downloaded as a ZIP.');
            if (size > maxFileBytes) {
              throw new Error(maxFileBytes === MAX_FOLDER_DOWNLOAD_SIZE
                ? 'The folder contains a file larger than 64 MiB; it cannot be downloaded as a ZIP.'
                : `The folder contains a file larger than ${formatLimitBytes(maxFileBytes)}; it cannot be exported as a ZIP.`);
            }
            totalSize += size;
            if (totalSize > maxTotalBytes) {
              throw new Error(maxTotalBytes === MAX_FOLDER_DOWNLOAD_SIZE
                ? 'The folder exceeds the 64 MiB download limit and cannot be downloaded as a ZIP.'
                : `The folder exceeds the ${formatLimitBytes(maxTotalBytes)} export limit and cannot be exported as a ZIP.`);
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
      await client.closeHandle(handle).catch(() => undefined);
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

export async function* readRemoteFile(
  client: SFTPClient,
  path: string,
  size: number,
  validatePath: (path: string) => void,
  assertActive: () => void,
): AsyncGenerator<Uint8Array, void, void> {
  validatePath(path);
  const handle = await client.openFile(path, SFTP_OPEN_FLAGS.READ);
  try {
    assertActive();
    yield* readFileChunks(client, handle, 0, size, assertActive);
  } finally {
    await client.closeHandle(handle).catch(() => undefined);
  }
}

/**
 * 按顺序产出文件块；已知大小时预读固定窗口，短读时退回顺序读取，
 * 既隐藏逐块 RTT，又不会跳过数据。未知大小时保持原有顺序语义。
 */
export async function* readFileChunks(
  client: SFTPClient,
  handle: Uint8Array,
  startOffset: number,
  size: number | null,
  assertActive: () => void,
): AsyncGenerator<Uint8Array, void, void> {
  let offset = startOffset;
  if (size === null) {
    for (;;) {
      assertActive();
      const chunk = await client.readFile(handle, offset, TRANSFER_CHUNK_SIZE);
      assertActive();
      if (chunk === null || chunk.length === 0) return;
      yield chunk;
      offset += chunk.length;
    }
  }
  type ReadResult = { offset: number; requested: number; chunk: Uint8Array | null; error?: Error };
  const startRead = (readOffset: number): Promise<ReadResult> => {
    const requested = Math.min(TRANSFER_CHUNK_SIZE, size - readOffset);
    return client.readFile(handle, readOffset, requested).then(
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
    const chunk = await client.readFile(handle, offset, requested);
    assertActive();
    if (chunk === null || chunk.length === 0) return;
    yield chunk;
    offset += chunk.length;
  }
}

export interface DownloadStreamOptions {
  download: DownloadState;
  filename: string;
  size: number | null;
  chunks: AsyncGenerator<Uint8Array, void, void>;
  cleanup: { close: () => Promise<void> };
  sendJSON: SendJSON;
  reportError: (operation: string, error: unknown, requestId?: string) => void;
  /** 续传起始偏移：进度与完成事件按绝对字节位置上报，完成校验与总量对齐。 */
  offset?: number;
}

/** 把已校验的读块序列接到 HTTP Response 流上，并负责完成/取消/错误通知与句柄释放。 */
export function createDownloadStream(options: DownloadStreamOptions): ReadableStream<Uint8Array> {
  const { download, filename, size, chunks, cleanup, sendJSON, reportError } = options;
  const baseOffset = options.offset ?? 0;
  let closed = false;
  let finished = false;
  let emitted = 0;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await cleanup.close();
  };
  const cancellationError = (): Error => new Error(download.timedOut ? DOWNLOAD_TIMEOUT_MESSAGE : 'Download cancelled');
  const notifyCancelled = (): void => {
    if (finished) return;
    finished = true;
    sendJSON({ type: 'sftp_download_cancelled', requestId: download.requestId });
  };
  download.onCancel = () => {
    if (finished) return;
    finished = true;
    const error = cancellationError();
    if (download.timedOut) reportError('download', error, download.requestId);
    else sendJSON({ type: 'sftp_download_cancelled', requestId: download.requestId });
    void close();
    try { controllerRef?.error(error); } catch { /* stream is already closed */ }
  };
  return new ReadableStream<Uint8Array>({
    start: (controller) => { controllerRef = controller; },
    pull: async (controller) => {
      controllerRef = controller;
      if (finished) return;
      if (download.cancelled) {
        const error = cancellationError();
        finished = true;
        if (download.timedOut) reportError('download', error, download.requestId);
        else sendJSON({ type: 'sftp_download_cancelled', requestId: download.requestId });
        try { controller.error(error); } catch { /* ignore */ }
        return;
      }
      try {
        const { value, done } = await chunks.next();
        if (finished) return;
        if (done) {
          if (size !== null && baseOffset + emitted !== size) throw new Error('File changed or was truncated while reading');
          finished = true;
          await close();
          sendJSON({ type: 'sftp_download_done', requestId: download.requestId, filename, size: baseOffset + emitted });
          controller.close();
          return;
        }
        emitted += value.length;
        if (size === null && baseOffset + emitted > MAX_DOWNLOAD_SIZE) throw new Error('File exceeds the 2 GiB download limit');
        sendJSON(size === null
          ? { type: 'sftp_download_progress', requestId: download.requestId, loaded: baseOffset + emitted }
          : { type: 'sftp_download_progress', requestId: download.requestId, loaded: baseOffset + emitted, total: size });
        controller.enqueue(value);
      } catch (error) {
        if (finished) return;
        finished = true;
        await close();
        if (download.timedOut) {
          reportError('download', new Error(DOWNLOAD_TIMEOUT_MESSAGE), download.requestId);
        } else if (download.cancelled) {
          sendJSON({ type: 'sftp_download_cancelled', requestId: download.requestId });
        } else {
          reportError('download', error, download.requestId);
        }
        const failure = download.timedOut ? new Error(DOWNLOAD_TIMEOUT_MESSAGE) : error;
        try { controller.error(failure instanceof Error ? failure : new Error(String(failure))); } catch { /* ignore */ }
      }
    },
    cancel: async () => {
      download.cancelled = true;
      notifyCancelled();
      await close();
    },
  });
}
