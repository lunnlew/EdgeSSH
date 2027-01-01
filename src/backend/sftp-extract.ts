import {
  SFTP_OPEN_FLAGS, SFTP_STATUS, SFTPStatusError, getSFTPFileKind, type SFTPAttrs, type SFTPClient,
} from '../ssh/sftp';
import { SftpOperationError } from './sftp-errors';
import { assertNoSymlinkAncestors } from './sftp-directory-ops';
import { applyRemoteMtime, isValidRemoteMtime } from './sftp-mtime';
import { MAX_ZIP_EXTRACT_ARCHIVE_SIZE, MAX_ZIP_EXTRACT_ENTRIES, TRANSFER_CHUNK_SIZE } from './sftp-limits';
import {
  readZipDirectory, readZipEntryChunks, readZipLocalHeader, type ZipByteSource, type ZipExtractEntry,
} from './zip-extract';
import { crc32 } from './zip-stream';
import { sftpAuditTargetId, type SftpAuditSink, type SendJSON } from './sftp-types';

export interface SftpExtractHost {
  client(): SFTPClient;
  assertReady(): void;
  validatePath(path: string): void;
  reportError(operation: string, error: unknown, requestId?: string): void;
  sendJSON: SendJSON;
  audit?: SftpAuditSink;
  hostId?: () => string | undefined;
}

function extractConflict(message: string): SftpOperationError {
  return new SftpOperationError('extract_conflict', message);
}

function extractCorrupt(message: string): SftpOperationError {
  return new SftpOperationError('extract_corrupt', message);
}

/** 校验解压目标目录：必须是绝对路径、不含 `.`/`..`/控制字符。 */
export function normalizeExtractTargetDir(targetDir: string): string {
  if (typeof targetDir !== 'string' || !targetDir.startsWith('/') || /[\u0000-\u001f\u007f]/.test(targetDir)) {
    throw new SftpOperationError('extract_invalid_path', 'Invalid extraction target directory');
  }
  const segments = targetDir.split('/').filter((segment) => segment !== '');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new SftpOperationError('extract_invalid_path', 'Invalid extraction target directory');
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

function defaultTargetDirFor(path: string): string {
  const normalized = path.replace(/\/+$/, '');
  const index = normalized.lastIndexOf('/');
  return index <= 0 ? '/' : normalized.slice(0, index);
}

function joinRemotePath(directory: string, relative: string): string {
  return directory === '/' ? `/${relative}` : `${directory}/${relative}`;
}

/**
 * 远端 ZIP 解压：流式读取压缩包并按条目写入目标目录。
 * 支持 store 与 deflate；每个文件先写入目标目录内的隐藏临时文件，校验 CRC 后原子落位，
 * 失败时删除本次已创建的文件与目录；不覆盖已存在的远端条目。
 */
export class SftpExtractOperations {
  constructor(private readonly host: SftpExtractHost) {}

  async extract(requestId: string, path: string, targetDirInput?: string): Promise<void> {
    const client = this.host.client();
    const createdFiles: string[] = [];
    const createdDirs = new Set<string>();
    const directoryMtimes: Array<{ path: string; mtime: number }> = [];
    let archiveHandle: Uint8Array | null = null;
    let currentHandle: Uint8Array | null = null;
    let currentTemp: string | null = null;
    let processed = 0;
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      const targetDir = normalizeExtractTargetDir(targetDirInput ?? defaultTargetDirFor(path));
      this.host.validatePath(targetDir);
      const sourceAttrs = await client.lstat(path);
      if (getSFTPFileKind(sourceAttrs) !== 'file') {
        throw new SftpOperationError('extract_invalid_source', 'Remote extraction source must be a regular file');
      }
      const size = typeof sourceAttrs.size === 'number' ? sourceAttrs.size : null;
      if (size === null || !Number.isSafeInteger(size) || size < 0) {
        throw new SftpOperationError('extract_invalid_source', 'The remote ZIP file size is invalid');
      }
      if (size > MAX_ZIP_EXTRACT_ARCHIVE_SIZE) {
        throw new SftpOperationError('extract_limit', 'The remote ZIP file exceeds the 64 MiB extraction limit');
      }
      archiveHandle = await client.openFile(path, SFTP_OPEN_FLAGS.READ);
      const archiveHandleRef = archiveHandle;
      const source: ZipByteSource = {
        size,
        read: async (offset, length) => {
          const maximum = Math.min(length, TRANSFER_CHUNK_SIZE);
          const chunk = await client.readFile(archiveHandleRef, offset, maximum);
          if (chunk === null) return new Uint8Array(0);
          return chunk;
        },
      };
      const entries = await readZipDirectory(source);
      if (entries.length > MAX_ZIP_EXTRACT_ENTRIES) {
        throw new SftpOperationError('extract_limit', `ZIP archive contains more than ${MAX_ZIP_EXTRACT_ENTRIES} entries`);
      }
      const files = entries.filter((entry) => !entry.directory);
      const totalBytes = files.reduce((sum, entry) => sum + entry.size, 0);
      const total = entries.length;
      let processedBytes = 0;
      const emitProgress = (): void => {
        this.host.sendJSON({
          type: 'sftp_extract_progress', requestId, processed, total, bytes: processedBytes, totalBytes,
        });
      };
      emitProgress();

      await this.ensureDirectory(targetDir, createdDirs);
      // 预检全部目标：已存在任何同名文件/目录或符号链接都在写入前拒绝，避免半解压。
      for (const entry of entries) {
        const destination = joinRemotePath(targetDir, entry.name);
        this.host.validatePath(destination);
        await this.assertParentsAreDirectories(destination);
        const existing = await this.lstatOptional(destination);
        if (existing !== null) {
          const kind = getSFTPFileKind(existing);
          if (entry.directory && kind === 'directory') continue;
          throw extractConflict(`Remote path already exists: ${entry.name}`);
        }
      }

      for (const entry of entries) {
        if (entry.directory) {
          const destination = joinRemotePath(targetDir, entry.name);
          await this.ensureDirectory(destination, createdDirs);
          if (isValidRemoteMtime(entry.mtime)) directoryMtimes.push({ path: destination, mtime: entry.mtime });
          processed++;
          emitProgress();
          continue;
        }
        const destination = joinRemotePath(targetDir, entry.name);
        const parent = destination.slice(0, destination.lastIndexOf('/')) || '/';
        await this.ensureDirectory(parent, createdDirs);
        const temporary = this.temporaryPath(parent);
        currentTemp = temporary;
        currentHandle = await client.openFile(
          temporary,
          SFTP_OPEN_FLAGS.WRITE | SFTP_OPEN_FLAGS.CREATE | SFTP_OPEN_FLAGS.TRUNCATE | SFTP_OPEN_FLAGS.EXCLUSIVE,
          { permissions: 0o644 },
        );
        const handle = currentHandle;
        const written = await this.writeEntry(source, entry, handle);
        await client.closeHandle(handle);
        currentHandle = null;
        await client.rename(temporary, destination);
        currentTemp = null;
        createdFiles.push(destination);
        await applyRemoteMtime(client, destination, entry.mtime);
        processed++;
        processedBytes += written;
        emitProgress();
      }

      // 目录 mtime 在文件写入完成后由深到浅设置（尽力而为）。
      const orderedDirs = [...directoryMtimes].sort((left, right) => right.path.length - left.path.length);
      for (const directory of orderedDirs) await applyRemoteMtime(client, directory.path, directory.mtime);

      this.host.sendJSON({
        type: 'sftp_extract_result', requestId, path, targetDir,
        entries: entries.length, bytes: processedBytes, success: true,
      });
      this.host.audit?.({
        action: 'sftp.extract',
        targetType: 'sftp',
        targetId: sftpAuditTargetId(this.host.hostId?.(), [`n=${entries.length}`, `p=${path}`, `->${targetDir}`]),
      });
    } catch (error) {
      if (currentHandle) await client.closeHandle(currentHandle).catch(() => undefined);
      currentHandle = null;
      if (currentTemp) await client.removeFile(currentTemp).catch(() => undefined);
      currentTemp = null;
      await this.cleanup(createdFiles, createdDirs);
      this.host.reportError('extract', error, requestId);
    } finally {
      if (archiveHandle) await client.closeHandle(archiveHandle).catch(() => undefined);
    }
  }

  private async writeEntry(source: ZipByteSource, entry: ZipExtractEntry, handle: Uint8Array): Promise<number> {
    const client = this.host.client();
    const dataOffset = await readZipLocalHeader(source, entry);
    let written = 0;
    let crc = 0;
    for await (const chunk of readZipEntryChunks(source, dataOffset, entry.compressedSize, entry.method)) {
      if (written + chunk.length > entry.size) {
        throw extractCorrupt(`ZIP entry contains more data than declared: ${entry.name}`);
      }
      await client.writeFile(handle, written, chunk);
      crc = crc32(chunk, crc);
      written += chunk.length;
    }
    if (written !== entry.size) throw extractCorrupt(`ZIP entry size mismatch: ${entry.name}`);
    if (crc !== entry.crc) throw extractCorrupt(`ZIP entry CRC mismatch: ${entry.name}`);
    return written;
  }

  /** 逐级确认目录：已存在必须为真实目录（拒绝符号链接祖先），缺失时创建并记录以便失败清理。 */
  private async ensureDirectory(directory: string, createdDirs: Set<string>): Promise<void> {
    const normalized = normalizeExtractTargetDir(directory);
    if (normalized === '/') return;
    const client = this.host.client();
    let current = '';
    for (const segment of normalized.split('/').filter((item) => item !== '')) {
      current = `${current}/${segment}`;
      this.host.validatePath(current);
      const existing = await this.lstatOptional(current);
      if (existing !== null) {
        if (getSFTPFileKind(existing) !== 'directory') {
          throw extractConflict(`Remote path is not a directory: ${current}`);
        }
        continue;
      }
      try {
        await client.mkdir(current, { permissions: 0o755 });
        createdDirs.add(current);
      } catch (error) {
        if (error instanceof SFTPStatusError) {
          const raced = await this.lstatOptional(current);
          if (raced !== null && getSFTPFileKind(raced) === 'directory') continue;
        }
        throw error;
      }
    }
  }

  /** 拒绝经由符号链接父目录写入。 */
  private async assertParentsAreDirectories(destination: string): Promise<void> {
    await assertNoSymlinkAncestors(this.host.client(), destination);
    const parent = destination.slice(0, destination.lastIndexOf('/')) || '/';
    if (parent === '/') return;
    const existing = await this.lstatOptional(parent);
    if (existing === null) return;
    if (getSFTPFileKind(existing) !== 'directory') {
      throw extractConflict(`Remote path is not a directory: ${parent}`);
    }
  }

  private async lstatOptional(path: string): Promise<SFTPAttrs | null> {
    try {
      return await this.host.client().lstat(path);
    } catch (error) {
      if (error instanceof SFTPStatusError && error.code === SFTP_STATUS.NO_SUCH_FILE) return null;
      throw error;
    }
  }

  private temporaryPath(parent: string): string {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const temporary = parent === '/' ? `/.cf-webssh-extract-${suffix}` : `${parent}/.cf-webssh-extract-${suffix}`;
    this.host.validatePath(temporary);
    return temporary;
  }

  private async cleanup(createdFiles: readonly string[], createdDirs: ReadonlySet<string>): Promise<void> {
    const client = this.host.client();
    for (const file of [...createdFiles].reverse()) {
      await client.removeFile(file).catch(() => undefined);
    }
    const directories = [...createdDirs].sort((left, right) => right.length - left.length);
    for (const directory of directories) {
      await client.rmdir(directory).catch(() => undefined);
    }
  }
}
