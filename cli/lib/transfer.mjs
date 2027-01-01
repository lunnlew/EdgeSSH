import { chmod, link, lstat, open, rename, rm, stat, utimes } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { cliError } from './errors.mjs';

/**
 * CLI 单文件下载/上传与断线续传会话。
 * 下载使用 WebSocket 分块协议并校验 size/mtime，上传按服务端确认偏移续传。
 */
export const MAX_TRANSFER_FILE_SIZE = 2 * 1024 * 1024 * 1024;
const DOWNLOAD_LIMIT = MAX_TRANSFER_FILE_SIZE;
const UPLOAD_LIMIT = MAX_TRANSFER_FILE_SIZE;
const TRANSFER_CHUNK_SIZE = 64 * 1024;
const DEFAULT_TRANSFER_RETRIES = 3;
const MAX_TRANSFER_RETRIES = 10;
const TRANSFER_RETRY_DELAYS = [500, 1000, 2000, 4000];
function isRetryableTransferError(error) {
  return Boolean(error) && error.retryable === true;
}

function waitForRetry(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason || new Error('Interrupted'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal.reason || new Error('Interrupted'));
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function closeTransferHandle(handle) {
  if (!handle) return;
  try {
    if (typeof handle.close === 'function') handle.close();
    else if (typeof handle.channel?.close === 'function') handle.channel.close();
  } catch { /* best-effort cleanup */ }
}

/**
 * 一条可恢复的单文件 SFTP 传输会话。
 * 只有传输/连接类错误才重试，重试前关闭旧通道并由 openChannel 重新建连。
 * 服务端明确拒绝（权限、冲突、大小超限）不重试。
 */
export class TransferSession {
  constructor(openChannel, options = {}) {
    this.openChannel = openChannel;
    this.options = options;
    this.retries = Number.isInteger(options.retries) && options.retries >= 0
      ? Math.min(options.retries, MAX_TRANSFER_RETRIES)
      : DEFAULT_TRANSFER_RETRIES;
    this.handle = null;
  }

  close() {
    closeTransferHandle(this.handle);
    this.handle = null;
  }

  async channel(attempt = 0) {
    if (!this.handle) this.handle = await this.openChannel(attempt);
    return this.handle.channel ?? this.handle;
  }

  async run(attemptTransfer, onRetry = this.options.onRetry) {
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        return await attemptTransfer(await this.channel(attempt), attempt);
      } catch (error) {
        lastError = error;
        this.close();
        if (!isRetryableTransferError(error) || attempt >= this.retries) throw error;
        onRetry?.(attempt + 1, this.retries, error);
        const delay = TRANSFER_RETRY_DELAYS[Math.min(attempt, TRANSFER_RETRY_DELAYS.length - 1)];
        await waitForRetry(delay, this.options.signal);
      }
    }
    throw lastError;
  }
}

async function downloadOverChannel(channel, file, remote, state) {
  channel.send({
    type: 'sftp_download', requestId: 'cli', path: remote, offset: state.loaded,
    ...(state.expected === undefined ? {} : { expectedSize: state.expected }),
    ...(state.mtime === undefined ? {} : { expectedMtime: state.mtime }),
  });
  const result = await channel.until('sftp_download_done', async message => {
    if (message.type === 'sftp_download_start') {
      if (Number.isSafeInteger(message.size)) {
        if (message.size > DOWNLOAD_LIMIT) throw new Error('File exceeds 2 GiB');
        if (state.expected !== undefined && state.expected !== message.size) throw new Error('Remote file size changed during download');
        state.expected = message.size;
      }
      if (Number.isSafeInteger(message.mtime)) {
        if (state.mtime !== undefined && state.mtime !== message.mtime) throw new Error('Remote file changed during download');
        state.mtime = message.mtime;
      }
      if (message.permissions !== undefined) {
        if (!Number.isSafeInteger(message.permissions) || message.permissions < 0 || message.permissions > 0o777) {
          throw new Error('Invalid remote file permissions');
        }
        if (state.permissions !== undefined && state.permissions !== message.permissions) {
          throw new Error('Remote file permissions changed during download');
        }
        state.permissions = message.permissions;
      }
      if (state.expected !== undefined && state.loaded > state.expected) throw new Error('Download resume offset exceeds file size');
      return;
    }
    if (!Buffer.isBuffer(message)) return;
    if (state.loaded + message.length > DOWNLOAD_LIMIT) throw new Error('File exceeds 2 GiB');
    let offset = 0;
    while (offset < message.length) {
      const written = await file.write(message, offset, message.length - offset, state.loaded + offset);
      if (!written.bytesWritten) throw new Error('Unable to write download');
      offset += written.bytesWritten;
    }
    state.loaded += message.length;
  });
  if (typeof result.size !== 'number') throw new Error('Incomplete download');
  if (result.size > DOWNLOAD_LIMIT) throw new Error('File exceeds 2 GiB');
  if (state.loaded !== result.size || state.expected !== undefined && state.loaded !== state.expected) throw new Error('Incomplete download');
  return { size: state.loaded };
}

export async function inspectLocalPath(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function assertLocalDownloadDestination(local, force) {
  const existing = await inspectLocalPath(local);
  if (!existing) return;
  if (!force) throw new Error('Local destination already exists; use --force to overwrite');
  if (existing.isDirectory()) throw new Error('Local destination is a directory; get only writes a single file');
  if (!existing.isFile() && !existing.isSymbolicLink()) {
    throw new Error('Local destination is not a regular file; get only writes a single file');
  }
}

/**
 * 落位前设置本地权限：覆盖已有普通文件时保留其权限（含特殊位）；
 * 新文件（或 force 替换符号链接）使用远端普通权限位按本机 umask 裁剪；
 * 旧服务端未返回权限时沿用临时文件的 0600 私密默认。
 * preserveMtime 为 true 且远端返回有效 mtime 时尽力把落位后的本地文件时间设为源 mtime；
 * 本地文件系统不支持或权限受限时静默忽略，不影响传输成功。
 */
async function finalizeLocalDownload(temporary, local, force, state, preserveMtime = true) {
  const existing = await inspectLocalPath(local);
  let mode;
  if (existing) {
    if (!force) throw new Error('Local destination already exists; use --force to overwrite');
    if (existing.isDirectory()) throw new Error('Local destination is a directory; get only writes a single file');
    if (existing.isFile()) mode = existing.mode & 0o7777;
    else if (!existing.isSymbolicLink()) {
      throw new Error('Local destination is not a regular file; get only writes a single file');
    }
  }
  if (mode === undefined && state.permissions !== undefined) {
    const umask = typeof process.umask === 'function' ? process.umask() : 0;
    mode = state.permissions & ~umask & 0o777;
  }
  if (mode !== undefined) {
    try {
      await chmod(temporary, mode);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Unable to apply local file permissions: ${message}`);
    }
  }
  if (force) await rename(temporary, local);
  else {
    try {
      await link(temporary, local);
    } catch (error) {
      if (error?.code === 'EEXIST') throw new Error('Local destination already exists; use --force to overwrite');
      throw error;
    }
    await rm(temporary);
  }
  if (preserveMtime && Number.isSafeInteger(state.mtime) && state.mtime >= 0 && state.mtime <= 0xffffffff) {
    try {
      const timestamp = new Date(state.mtime * 1000);
      await utimes(local, timestamp, timestamp);
    } catch { /* 尽力而为：远端 mtime 保留失败不阻断下载 */ }
  }
}

export async function download(channel, remote, local, force, preserveMtime = true) {
  await assertLocalDownloadDestination(local, force);
  const temporary = `${local}.${randomUUID()}.part`;
  let file;
  try {
    // Keep the destination intact until the entire transfer succeeds.
    file = await open(temporary, 'wx', 0o600);
    const state = { loaded: 0, expected: undefined, mtime: undefined, permissions: undefined };
    const { size } = await downloadOverChannel(channel, file, remote, state);
    await file.close(); file = null;
    await finalizeLocalDownload(temporary, local, force, state, preserveMtime);
    return { path: local, size };
  } finally { await file?.close(); await rm(temporary, { force: true }); }
}

/**
 * 流式下载到本地文件（用于文件夹导出 ZIP 等 HTTP 附件）：
 * 使用 .part 临时文件 + 原子落位，失败/中断时清理临时文件且不破坏已有目标；
 * 目标已存在时必须 --force，覆盖时保留原文件权限位。
 */
export async function saveStreamToFile(chunks, local, force, options = {}) {
  await assertLocalDownloadDestination(local, force);
  const temporary = `${local}.${randomUUID()}.part`;
  let file;
  try {
    file = await open(temporary, 'wx', 0o600);
    let size = 0;
    for await (const raw of chunks) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (!chunk.length) continue;
      let offset = 0;
      while (offset < chunk.length) {
        const written = await file.write(chunk, offset, chunk.length - offset, size + offset);
        if (!written.bytesWritten) throw new Error('Unable to write download');
        offset += written.bytesWritten;
      }
      size += chunk.length;
    }
    await file.close();
    file = null;
    const expected = Number.isSafeInteger(options.expectedLength) && options.expectedLength >= 0
      ? options.expectedLength : undefined;
    if (expected !== undefined && size !== expected) {
      throw cliError('remote', `Incomplete download: received ${size} of ${expected} bytes`);
    }
    await finalizeLocalDownload(temporary, local, force, {}, false);
    return { path: local, size };
  } finally {
    await file?.close();
    await rm(temporary, { force: true });
  }
}

/** 把流式下载内容写到 stdout（'-' 目标），遵循背压并报告下游提前关闭。 */
export async function writeStreamToStdout(chunks, io = {}) {
  const sink = createStdoutSink(io.stdout ?? process.stdout);
  let size = 0;
  try {
    for await (const raw of chunks) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (!chunk.length) continue;
      await sink.write(chunk, 0, chunk.length);
      size += chunk.length;
    }
    return { path: '-', size };
  } finally {
    sink.close();
  }
}

export async function downloadFileWithSession(session, remote, local, force, onRetry, preserveMtime = true) {
  await assertLocalDownloadDestination(local, force);
  const temporary = `${local}.${randomUUID()}.part`;
  let file;
  const state = { loaded: 0, expected: undefined, mtime: undefined, permissions: undefined };
  try {
    // Keep the destination intact until the entire transfer succeeds.
    file = await open(temporary, 'wx', 0o600);
    const { size } = await session.run(channel => downloadOverChannel(channel, file, remote, state), onRetry);
    await file.close(); file = null;
    await finalizeLocalDownload(temporary, local, force, state, preserveMtime);
    return { size };
  } finally { await file?.close(); await rm(temporary, { force: true }); }
}

export async function downloadResumable(openChannel, remote, local, force, options = {}) {
  const session = new TransferSession(openChannel, options);
  try {
    const { size } = await downloadFileWithSession(
      session, remote, local, force, options.onRetry, options.preserveMtime !== false,
    );
    return { path: local, size };
  } finally { session.close(); }
}

function stdoutWriteError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`Unable to write download to stdout: ${message}`);
}

function createStdoutSink(stream) {
  let failure = null;
  const onError = error => { failure ||= error; };
  stream.on('error', onError);
  return {
    async write(buffer, offset, length) {
      if (failure) throw stdoutWriteError(failure);
      const chunk = buffer.subarray(offset, offset + length);
      try {
        await new Promise((resolve, reject) => {
          let settled = false;
          const finish = error => {
            if (settled) return;
            settled = true;
            cleanup();
            if (error) reject(error); else resolve();
          };
          const onStreamError = error => finish(error);
          const onClose = () => finish(new Error('stdout closed before download completed'));
          const cleanup = () => {
            stream.off('error', onStreamError);
            stream.off('close', onClose);
          };
          stream.once('error', onStreamError);
          stream.once('close', onClose);
          try { stream.write(chunk, finish); } catch (error) { finish(error); }
        });
      } catch (error) {
        throw stdoutWriteError(error);
      }
      if (failure) throw stdoutWriteError(failure);
      return { bytesWritten: length };
    },
    close() { stream.off('error', onError); },
  };
}

export async function downloadToStdoutResumable(openChannel, remote, options = {}, io = {}) {
  const sink = createStdoutSink(io.stdout ?? process.stdout);
  const session = new TransferSession(openChannel, options);
  const state = { loaded: 0, expected: undefined, mtime: undefined, permissions: undefined };
  try {
    const { size } = await session.run(channel => downloadOverChannel(channel, sink, remote, state), options.onRetry);
    return { path: '-', size };
  } finally {
    session.close();
    sink.close();
  }
}

async function uploadOverChannel(channel, file, localSize, remote, force, uploadId, resume, permissions, sourceMtime) {
  channel.send({
    type: 'sftp_upload_start', requestId: 'cli', path: remote, size: localSize, overwrite: force,
    uploadId, ...(resume ? { resume: true } : {}),
    ...(permissions === undefined ? {} : { permissions }),
    ...(sourceMtime === undefined ? {} : { sourceMtime }),
  });
  const ready = await channel.until('sftp_upload_ready');
  const offset = Number.isSafeInteger(ready.offset) && ready.offset >= 0 ? ready.offset : 0;
  if (offset > localSize) throw new Error('Remote partial file is larger than the local file');
  // 旧服务端仍逐块发送；新服务端协商 8 块窗口，内存不随文件大小增长。
  const window = ready.maxInFlightChunks === 8 ? 8 : 1;
  const pending = [];
  let sent = offset, acknowledged = offset;
  while (acknowledged < localSize) {
    while (sent < localSize && pending.length < window) {
      const length = Math.min(TRANSFER_CHUNK_SIZE, localSize - sent);
      // ws.send 可能尚未写完，不能复用并改写上一块的缓冲区。
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await file.read(buffer, 0, length, sent);
      if (bytesRead !== length) throw new Error('Local file changed during upload');
      sent += bytesRead;
      pending.push(sent);
      channel.send(buffer.subarray(0, bytesRead));
    }
    const progress = await channel.until('sftp_upload_progress');
    if (progress.loaded !== pending.shift()) throw new Error('Upload acknowledgement mismatch');
    acknowledged = progress.loaded;
  }
  channel.send({ type: 'sftp_upload_end', requestId: 'cli' });
  return await channel.until('sftp_upload_complete');
}

async function assertLocalUploadFile(localPath) {
  const info = await stat(localPath);
  if (info.isDirectory()) throw new Error('Local path is a directory; only single-file upload is supported');
  if (!info.isFile()) throw new Error('Local path is not a regular file; only single-file upload is supported');
}

function sourcePermissions(stats) {
  return Number.isSafeInteger(stats.mode) ? stats.mode & 0o777 : undefined;
}

/** 源文件 mtime（Unix 秒）；默认保留，--no-preserve-mtime 或越界时省略。 */
function sourceMtime(stats, preserveMtime) {
  if (!preserveMtime) return undefined;
  if (stats.mtimeMs === undefined || !Number.isFinite(stats.mtimeMs)) return undefined;
  const seconds = Math.floor(stats.mtimeMs / 1000);
  return Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 0xffffffff ? seconds : undefined;
}

export async function upload(channel, local, remote, force, preserveMtime = true) {
  await assertLocalUploadFile(local);
  const file = await open(local, 'r');
  try {
    const stats = await file.stat();
    const { size } = stats;
    if (!Number.isSafeInteger(size) || size > UPLOAD_LIMIT) throw new Error('File exceeds 2 GiB');
    return await uploadOverChannel(
      channel, file, size, remote, force, randomUUID().replaceAll('-', ''), false,
      sourcePermissions(stats), sourceMtime(stats, preserveMtime),
    );
  } finally { await file.close(); }
}

export async function uploadFileWithSession(session, localPath, remotePath, force, onRetry, preserveMtime = true) {
  const file = await open(localPath, 'r');
  try {
    const stats = await file.stat();
    const size = stats.size;
    if (!Number.isSafeInteger(size) || size > UPLOAD_LIMIT) throw new Error('File exceeds 2 GiB');
    const uploadId = randomUUID().replaceAll('-', '');
    const permissions = sourcePermissions(stats);
    const mtime = sourceMtime(stats, preserveMtime);
    return await session.run(
      (channel, attempt) => uploadOverChannel(channel, file, size, remotePath, force, uploadId, attempt > 0, permissions, mtime),
      onRetry,
    );
  } finally { await file.close(); }
}

export async function uploadResumable(openChannel, local, remote, force, options = {}) {
  await assertLocalUploadFile(local);
  const session = new TransferSession(openChannel, options);
  try {
    return await uploadFileWithSession(session, local, remote, force, options.onRetry, options.preserveMtime !== false);
  } finally { session.close(); }
}
