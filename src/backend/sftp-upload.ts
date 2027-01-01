import { SFTP_OPEN_FLAGS, type SFTPAttrs, type SFTPClient } from '../ssh/sftp';
import {
  assertDestinationAbsent, destinationPermissions, destinationPermissionsForUpload,
  existingUploadOffset, uploadPath,
} from './sftp-upload-destination';
import { MAX_UPLOAD_SIZE, TRANSFER_CHUNK_SIZE, UPLOAD_ID_PATTERN, UPLOAD_WINDOW_CHUNKS } from './sftp-limits';
import { applyRemoteMtime, isValidRemoteMtime } from './sftp-mtime';
import type { SendJSON } from './sftp-types';

export interface UploadState {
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
  /** 源文件 mtime（Unix 秒）；落位后尽力保留，不参与冲突校验。 */
  sourceMtime?: number;
}

export interface UploadResumeOptions {
  uploadId?: string;
  resume?: boolean;
  /** Source file's ordinary permission bits (0..0o777), used only for new destinations. */
  permissions?: number;
}

export interface SftpUploadHost {
  client(): SFTPClient;
  assertReady(): void;
  validatePath(path: string): void;
  safeSize(attrs: SFTPAttrs): number | null;
  reportError(operation: string, error: unknown, requestId?: string): void;
  sendJSON: SendJSON;
}

/** SFTP 上传状态机：临时文件、权限/冲突校验、并发写入窗口与原子落位。 */
export class SftpUploadManager {
  private active: UploadState | null = null;

  constructor(private readonly host: SftpUploadHost) {}

  get current(): UploadState | null {
    return this.active;
  }

  async startUpload(
    requestId: string,
    path: string,
    size: number,
    overwrite: boolean,
    expectedMtime?: number | null,
    resumeOptions: UploadResumeOptions = {},
    sourceMtime?: number,
  ): Promise<void> {
    const client = this.host.client();
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      if (this.active) throw new Error('Another upload is already in progress');
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_UPLOAD_SIZE) throw new Error('Invalid upload size or file exceeds the 2 GiB upload limit');
      if (sourceMtime !== undefined && !isValidRemoteMtime(sourceMtime)) throw new Error('Invalid source modification time');
      const uploadId = resumeOptions.uploadId;
      if (uploadId !== undefined && !UPLOAD_ID_PATTERN.test(uploadId)) throw new Error('Invalid upload identifier');
      const requestedPermissions = resumeOptions.permissions;
      if (requestedPermissions !== undefined && (!Number.isSafeInteger(requestedPermissions) || requestedPermissions < 0 || requestedPermissions > 0o777)) {
        throw new Error('Invalid upload permissions');
      }
      const resume = resumeOptions.resume === true;
      let permissions: number | undefined;
      if (overwrite) {
        permissions = await destinationPermissionsForUpload(this.host, path, expectedMtime, uploadId, resume);
        // 目标没有权限信息（如被替换成无权限字段的文件）时退回到源文件的普通权限位。
        if (permissions === undefined) permissions = requestedPermissions;
      } else {
        try {
          await assertDestinationAbsent(this.host, path);
        } catch (error) {
          if (resume && uploadId !== undefined) {
            await client.removeFile(uploadPath(this.host, path, uploadId)).catch(() => undefined);
          }
          throw error;
        }
        permissions = requestedPermissions;
      }
      // 所有上传先写隐藏临时文件，完成时再原子落位：覆盖写用 posix-rename，
      // 非覆盖写用 SFTP v3 RENAME（目标已存在时失败），中断后可凭同一临时文件续传。
      const partialPath = uploadPath(this.host, path, uploadId);
      const existing = resume ? await existingUploadOffset(this.host, partialPath, size) : null;
      // 覆盖写沿用原文件权限位；新文件按来源普通权限位创建（由服务端 umask 约束）。
      // 续传则只以 WRITE 打开已确认大小一致的远端半文件，不重新截断。
      const handle = existing === null
        ? await client.openFile(
          partialPath,
          SFTP_OPEN_FLAGS.WRITE | SFTP_OPEN_FLAGS.CREATE | SFTP_OPEN_FLAGS.TRUNCATE | SFTP_OPEN_FLAGS.EXCLUSIVE,
          permissions === undefined ? undefined : { permissions },
        )
        : await client.openFile(partialPath, SFTP_OPEN_FLAGS.WRITE);
      const offset = existing ?? 0;
      this.active = {
        requestId,
        destinationPath: path,
        uploadPath: partialPath,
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
        ...(sourceMtime === undefined ? {} : { sourceMtime }),
      };
      this.host.sendJSON({
        type: 'sftp_upload_ready', requestId, path, size, offset,
        maxInFlightChunks: UPLOAD_WINDOW_CHUNKS,
      });
    } catch (error) {
      this.host.reportError('upload', error, requestId);
    }
  }

  async uploadChunk(data: Uint8Array): Promise<void> {
    const upload = this.active;
    if (!upload) throw new Error('No upload is in progress');
    if (upload.cancelled || upload.failed) return;
    if (data.length === 0 || data.length > TRANSFER_CHUNK_SIZE || upload.received + data.length > upload.size) {
      const requestId = upload.requestId;
      const error = new Error('Invalid upload chunk');
      upload.failed = error;
      await this.abortUpload(upload, true);
      this.host.reportError('upload', error, requestId);
      return;
    }
    const client = this.host.client();
    const offset = upload.received;
    const loaded = offset + data.length;
    // 先分配偏移并立即发出 SFTP WRITE，让多个块共享同一 RTT；
    // 进度确认仍沿 ackChain 严格按块顺序发送，兼容 CLI / 浏览器的逐块 ACK 协议。
    upload.received = loaded;
    let write: Promise<true | Error>;
    try {
      write = client.writeFile(upload.handle, offset, data).then(
        () => true,
        (error: unknown) => error instanceof Error ? error : new Error(String(error)),
      );
    } catch (error) {
      write = Promise.resolve(error instanceof Error ? error : new Error(String(error)));
    }
    const step = upload.ackChain.then(async () => {
      if (upload.cancelled || upload.failed || this.active !== upload) return;
      const outcome = await write;
      if (outcome !== true) {
        if (upload.cancelled || upload.failed || this.active !== upload) return;
        upload.failed = outcome;
        await this.abortUpload(upload, true);
        this.host.reportError('upload', outcome, upload.requestId);
        return;
      }
      if (upload.cancelled || upload.failed || this.active !== upload) return;
      upload.acked = loaded;
      this.host.sendJSON({ type: 'sftp_upload_progress', requestId: upload.requestId, loaded, total: upload.size });
    });
    upload.ackChain = step.catch(() => undefined);
    await step;
  }

  async finishUpload(requestId: string): Promise<void> {
    const client = this.host.client();
    const upload = this.active;
    try {
      if (!upload || upload.requestId !== requestId) throw new Error('No matching upload is in progress');
      await upload.ackChain;
      if (upload.failed) throw upload.failed;
      if (upload.cancelled) throw new Error('Upload was cancelled');
      if (upload.received !== upload.size) throw new Error('Upload ended before the declared size was received');
      await client.closeHandle(upload.handle);
      upload.handleClosed = true;
      if (upload.overwrite) {
        if (upload.expectedMtime !== undefined && upload.expectedMtime !== null) {
          await destinationPermissions(this.host, upload.destinationPath, upload.expectedMtime);
        }
        await client.rename(upload.uploadPath, upload.destinationPath, true);
      } else {
        // 先确认目标不存在；SFTP v3 RENAME 在合规服务器上也会拒绝覆盖。
        await assertDestinationAbsent(this.host, upload.destinationPath);
        await client.rename(upload.uploadPath, upload.destinationPath);
      }
      // 覆盖写先校验目标 mtime（冲突检测）；落位后按源文件时间尽力保留远端 mtime（失败不阻断上传）。
      if (upload.sourceMtime !== undefined) {
        await applyRemoteMtime(client, upload.destinationPath, upload.sourceMtime);
      }
      this.active = null;
      let mtime: number | undefined;
      try {
        const attrs: SFTPAttrs = upload.expectedMtime === undefined && upload.sourceMtime === undefined
          ? { flags: 0 } : await client.stat(upload.destinationPath);
        if (typeof attrs.mtime === 'number') mtime = attrs.mtime;
      } catch { /* An unknown version pauses editor autosave until the user confirms. */ }
      this.host.sendJSON({
        type: 'sftp_upload_complete', requestId, path: upload.destinationPath, size: upload.received,
        ...(mtime === undefined ? {} : { mtime }),
      });
    } catch (error) {
      if (upload && this.active === upload) await this.abortUpload(upload, true);
      this.host.reportError('upload', error, requestId);
    }
  }

  async cancelUpload(requestId: string): Promise<void> {
    const upload = this.active;
    if (!upload || upload.requestId !== requestId) return;
    upload.cancelled = true;
    await this.abortUpload(upload, true);
    this.host.sendJSON({ type: 'sftp_upload_cancelled', requestId });
  }

  /** 连接断开时保留远端半文件与临时文件，供重连后按偏移续传；显式取消/错误才清理。 */
  dispose(): void {
    if (this.active) this.active.cancelled = true;
    this.active = null;
  }

  private async abortUpload(upload: UploadState, removePartial: boolean): Promise<void> {
    const client = this.host.client();
    if (this.active === upload) this.active = null;
    if (!upload.handleClosed) {
      await client.closeHandle(upload.handle).catch(() => undefined);
      upload.handleClosed = true;
    }
    if (removePartial) await client.removeFile(upload.uploadPath).catch(() => undefined);
  }
}
