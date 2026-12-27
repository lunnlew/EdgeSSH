import { SSH_MSG_CHANNEL_SUCCESS } from '../types';
import { SSHChannel, type ChannelDataChunk } from '../ssh/channel';
import { SFTPHandler } from './sftp-handler';
import type { DownloadStreamResult } from './sftp-download';
import type { SftpServerMessage } from '../shared/protocol';

interface PendingChannelOpen {
  readonly channelID: number;
  readonly channel: SSHChannel;
  timeout: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
}

const MAX_QUEUED_SFTP_UPLOAD = 1024 * 1024;
// 只读 SFTP 请求（目录列表、下载、文本读取）可并发；写入/变更仍走串行链。
const MAX_CONCURRENT_SFTP_READS = 8;
const CHANNEL_OPEN_TIMEOUT_MS = 15_000;

export interface SftpControllerHost {
  isClosed(): boolean;
  isReady(): boolean;
  allocateChannelID(): number;
  registerChannel(channelID: number, channel: SSHChannel): void;
  unregisterChannel(channelID: number): void;
  sendEncrypted(payload: Uint8Array): Promise<void>;
  sendChannelData(channel: SSHChannel, chunk: ChannelDataChunk): Promise<void>;
  closeAuxiliaryChannel(channel: SSHChannel): Promise<void>;
}

/**
 * Owns the attached SFTP WebSocket, MIME/control validation, request scheduling and
 * the SFTP SSH channel lifecycle. SSH transport details stay behind SftpControllerHost.
 */
export class SftpController {
  private readonly host: SftpControllerHost;
  private attachUrlValue = '';
  private webSocket: WebSocket | null = null;
  private channel: SSHChannel | null = null;
  handler: SFTPHandler | null = null;
  private taskChain: Promise<void> = Promise.resolve();
  private concurrentReads = 0;
  private readWaiters: Array<() => void> = [];
  private queuedUploadBytes = 0;
  private pendingOpen: PendingChannelOpen | null = null;

  constructor(host: SftpControllerHost) {
    this.host = host;
  }

  get attachUrl(): string {
    return this.attachUrlValue;
  }

  setAttachUrl(url: string): void {
    if (!/^\/api\/sftp\?/.test(url)) throw new Error('Invalid SFTP attach URL');
    this.attachUrlValue = url;
  }

  attachWebSocket(ws: WebSocket): void {
    if (this.host.isClosed() || this.webSocket) {
      try { ws.close(1008, 'SFTP connection is unavailable'); } catch { /* already closed */ }
      return;
    }
    this.webSocket = ws;
  }

  detachWebSocket(ws: WebSocket): void {
    if (this.webSocket !== ws) return;
    this.webSocket = null;
    void this.closeChannel();
  }

  async handleClientMessage(message: string | ArrayBuffer): Promise<void> {
    if (this.host.isClosed() || !this.webSocket) return;
    if (message instanceof ArrayBuffer) {
      if (message.byteLength === 0 || message.byteLength > 64 * 1024) {
        this.sendError('upload', 'Invalid upload chunk');
        return;
      }
      if (this.queuedUploadBytes + message.byteLength > MAX_QUEUED_SFTP_UPLOAD) {
        this.sendError('upload', 'Upload queue limit exceeded');
        return;
      }
      const chunk = new Uint8Array(message);
      this.queuedUploadBytes += chunk.byteLength;
      // 上传块不再串行排队：SFTPHandler 立即发出 WRITE 并自行按块顺序确认，
      // 这样窗口内的多块写入才能真正共享同一网络 RTT。
      void (async () => {
        try {
          if (!this.handler) throw new Error('SFTP is not initialized');
          await this.handler.uploadChunk(chunk);
        } finally {
          this.queuedUploadBytes = Math.max(0, this.queuedUploadBytes - chunk.byteLength);
        }
      })().catch((error) => {
        this.sendError('upload', error instanceof Error ? error.message : String(error));
      });
      return;
    }
    if (message.length > 16 * 1024) {
      this.sendError('protocol', 'SFTP control message is too large');
      return;
    }
    let value: Record<string, unknown>;
    try {
      const parsed = JSON.parse(message) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      value = parsed as Record<string, unknown>;
    } catch {
      this.sendError('protocol', 'Invalid SFTP control message');
      return;
    }
    if (value.type === 'ping') { this.sendJson({ type: 'pong' }); return; }
    if (value.type === 'sftp_download_cancel') {
      try {
        const requestId = this.requestId(value.requestId);
        if (!this.handler) throw new Error('SFTP is not initialized');
        this.handler.cancelDownload(requestId);
      } catch (error) {
        this.sendError('download', error instanceof Error ? error.message : String(error));
      }
      return;
    }
    const operation = typeof value.type === 'string' ? value.type.replace(/^sftp_/, '') : 'protocol';
    const requestId = this.requestId(value.requestId, false);
    if (operation === 'list' || operation === 'download' || operation === 'read_text') {
      // 只读请求直接调度，避免目录树预取 / 面板加载与传输互相阻塞；
      // 数量由有界并发槽控制，错误仍在会话内转换为 sftp_error。
      this.runConcurrentTask(operation, requestId, () => this.handleControl(value));
      return;
    }
    await this.queueTask(operation, requestId, () => this.handleControl(value));
  }

  /** 浏览器原生下载：直接向 Durable Object 的 HTTP 处理器返回字节流。 */
  async openDownloadStream(requestId: string, kind: 'file' | 'folder', path: string): Promise<DownloadStreamResult> {
    const handler = this.handler;
    if (!handler || !handler.isReady()) {
      const message = 'SFTP is not ready';
      this.sendError('download', message, requestId);
      throw new Error(message);
    }
    return kind === 'folder'
      ? handler.openFolderDownloadStream(requestId, path)
      : handler.openDownloadStream(requestId, path);
  }

  async handleControl(value: Record<string, unknown>): Promise<void> {
    const type = typeof value.type === 'string' ? value.type : '';
    if (type === 'sftp_close') { await this.closeChannel(); return; }
    if (!this.host.isReady()) throw new Error('SSH connection is not ready');
    if (type === 'sftp_init') {
      await this.openChannel();
      return;
    }
    if (!this.handler) throw new Error('SFTP is not initialized');
    const requestId = this.requestId(value.requestId);
    if (type === 'sftp_list') return this.handler.list(requestId, this.path(value.path));
    if (type === 'sftp_read_text') return this.handler.readText(requestId, this.path(value.path));
    if (type === 'sftp_download') {
      const offset = value.offset === undefined ? 0 : value.offset;
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid download offset');
      const expectedSize = this.optionalNonNegativeInteger(value.expectedSize, 'download size');
      const expectedMtime = this.optionalNonNegativeInteger(value.expectedMtime, 'download modification time');
      return this.handler.download(requestId, this.path(value.path), offset, expectedSize, expectedMtime);
    }
    if (type === 'sftp_upload_start') {
      if (typeof value.size !== 'number') throw new Error('Invalid upload size');
      if (typeof value.overwrite !== 'boolean') throw new Error('Invalid upload overwrite option');
      const expectedMtime = value.expectedMtime;
      if (expectedMtime !== undefined && expectedMtime !== null
        && (typeof expectedMtime !== 'number' || !Number.isSafeInteger(expectedMtime) || expectedMtime < 0)) {
        throw new Error('Invalid expected modification time');
      }
      if (value.resume !== undefined && typeof value.resume !== 'boolean') throw new Error('Invalid upload resume option');
      if (value.uploadId !== undefined && (typeof value.uploadId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(value.uploadId))) {
        throw new Error('Invalid upload identifier');
      }
      const uploadPermissions = value.permissions;
      if (uploadPermissions !== undefined
        && (typeof uploadPermissions !== 'number' || !Number.isSafeInteger(uploadPermissions) || uploadPermissions < 0 || uploadPermissions > 0o777)) {
        throw new Error('Invalid upload permissions');
      }
      return this.handler.startUpload(requestId, this.path(value.path), value.size, value.overwrite, expectedMtime, {
        uploadId: value.uploadId as string | undefined,
        resume: value.resume === true,
        permissions: uploadPermissions as number | undefined,
      });
    }
    if (type === 'sftp_upload_end') return this.handler.finishUpload(requestId);
    if (type === 'sftp_upload_cancel') return this.handler.cancelUpload(requestId);
    if (type === 'sftp_delete') return this.handler.remove(requestId, this.path(value.path), false);
    if (type === 'sftp_rmdir') return this.handler.remove(requestId, this.path(value.path), true);
    if (type === 'sftp_rmtree') return this.handler.rmtree(requestId, this.path(value.path));
    if (type === 'sftp_mkdir') return this.handler.mkdir(requestId, this.path(value.path));
    if (type === 'sftp_mkdirp') return this.handler.mkdirp(requestId, this.path(value.path));
    if (type === 'sftp_rename') return this.handler.rename(requestId, this.path(value.oldPath), this.path(value.newPath));
    if (type === 'sftp_chmod') {
      if (typeof value.mode !== 'number') throw new Error('Invalid permission mode');
      return this.handler.chmod(requestId, this.path(value.path), value.mode);
    }
    throw new Error('Unsupported SFTP control message');
  }

  private async openChannel(): Promise<void> {
    if (!this.webSocket) throw new Error('SFTP WebSocket is not attached');
    if (this.pendingOpen?.cancelled) throw new Error('The previous SFTP channel is still closing');
    if (this.handler) {
      if (this.handler.isReady()) this.handler.announceReady();
      else this.sendError('init', 'SFTP initialization is already in progress');
      return;
    }
    const channelID = this.host.allocateChannelID();
    const channel = new SSHChannel();
    this.host.registerChannel(channelID, channel);
    this.channel = channel;
    this.handler = new SFTPHandler(
      channel,
      (target, chunk) => this.host.sendChannelData(target, chunk),
      (message) => this.sendJson(message),
      (data) => this.sendBinary(data),
    );
    const pending: PendingChannelOpen = {
      channelID,
      channel,
      cancelled: false,
      timeout: null,
    };
    this.pendingOpen = pending;
    try {
      await this.host.sendEncrypted(channel.buildOpenSession(channelID));
      if (this.pendingOpen === pending) {
        pending.timeout = setTimeout(() => this.expirePendingOpen(pending), CHANNEL_OPEN_TIMEOUT_MS);
      }
    } catch (error) {
      this.clearPendingOpen(channel);
      this.host.unregisterChannel(channelID);
      this.handler.dispose();
      this.handler = null;
      this.channel = null;
      throw error;
    }
  }

  async closeChannel(): Promise<void> {
    const handler = this.handler;
    if (!handler) return;
    const channel = this.channel;
    const pending = this.pendingOpen;
    if (pending?.channel === channel) pending.cancelled = true;
    this.handler = null;
    this.channel = null;
    handler.dispose();
    if (!channel) return;
    if (!channel.isOpen()) return;
    await this.sendChannelClose(channel);
  }

  private async queueTask(operation: string, requestId: string | undefined, task: () => Promise<void>): Promise<void> {
    const run = this.taskChain.then(task);
    const handled = run.catch((error) => {
      this.sendError(operation, error instanceof Error ? error.message : String(error), requestId);
    });
    this.taskChain = handled;
    await handled;
  }

  private runConcurrentTask(operation: string, requestId: string | undefined, task: () => Promise<void>): void {
    void (async () => {
      await new Promise<void>((resolve) => {
        if (this.concurrentReads < MAX_CONCURRENT_SFTP_READS) {
          this.concurrentReads++;
          resolve();
        } else {
          this.readWaiters.push(resolve);
        }
      });
      try {
        await task();
      } catch (error) {
        this.sendError(operation, error instanceof Error ? error.message : String(error), requestId);
      } finally {
        const next = this.readWaiters.shift();
        if (next) next();
        else this.concurrentReads = Math.max(0, this.concurrentReads - 1);
      }
    })();
  }

  private expirePendingOpen(expected: PendingChannelOpen): void {
    if (this.pendingOpen !== expected) return;
    this.pendingOpen = null;
    expected.timeout = null;
    expected.cancelled = true;
    if (this.channel === expected.channel) {
      this.handler?.dispose();
      this.handler = null;
      this.channel = null;
    }
    this.sendError('init', 'Timed out opening the SFTP channel');
    if (expected.channel.isOpen()) void this.sendChannelClose(expected.channel);
    try { this.webSocket?.close(1011, 'SFTP channel setup timed out'); } catch { /* already closed */ }
  }

  private async sendChannelClose(channel: SSHChannel): Promise<void> {
    await this.host.closeAuxiliaryChannel(channel);
  }

  clearPending(channel?: SSHChannel): void {
    this.clearPendingOpen(channel);
  }

  private clearPendingOpen(channel?: SSHChannel): void {
    const pending = this.pendingOpen;
    if (!pending || (channel && pending.channel !== channel)) return;
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.timeout = null;
    this.pendingOpen = null;
  }

  private requestId(value: unknown): string;
  private requestId(value: unknown, required: true): string;
  private requestId(value: unknown, required: false): string | undefined;
  private requestId(value: unknown, required = true): string | undefined {
    if (typeof value === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(value)) return value;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
    if (!required) return undefined;
    throw new Error('Invalid SFTP request identifier');
  }

  private path(value: unknown): string {
    if (typeof value !== 'string') throw new Error('Invalid remote path');
    return value;
  }

  private optionalNonNegativeInteger(value: unknown, label: string): number | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}`);
    return value;
  }

  private sendJson(value: SftpServerMessage): void {
    if (this.webSocket?.readyState === WebSocket.OPEN) this.webSocket.send(JSON.stringify(value));
  }

  private sendBinary(data: Uint8Array): void {
    if (this.webSocket?.readyState === WebSocket.OPEN) this.webSocket.send(data.slice());
  }

  sendError(operation: string, message: string, requestId?: string): void {
    this.sendJson({ type: 'sftp_error', operation, message, requestId });
  }

  // --- SSH channel events routed by SSHSession ---

  get sftpChannel(): SSHChannel | null {
    return this.channel;
  }

  async handleOpenConfirmation(channel: SSHChannel): Promise<boolean> {
    if (channel !== this.channel || !this.handler || this.pendingOpen?.cancelled) return false;
    try {
      await this.host.sendEncrypted(channel.buildSubsystemRequest('sftp'));
    } catch (error) {
      this.clearPendingOpen(channel);
      this.handler.dispose();
      this.handler = null;
      this.channel = null;
      await this.sendChannelClose(channel);
      throw error;
    }
    return true;
  }

  handleOpenFailure(channel: SSHChannel): boolean {
    this.clearPendingOpen(channel);
    if (channel !== this.channel) return false;
    this.handler?.dispose();
    this.handler = null;
    this.channel = null;
    this.sendError('init', 'SSH server rejected the SFTP channel');
    return true;
  }

  handleRequestResult(channel: SSHChannel, type: number): boolean {
    this.clearPendingOpen(channel);
    if (channel !== this.channel) return false;
    if (type === SSH_MSG_CHANNEL_SUCCESS) {
      const handler = this.handler;
      if (handler) {
        void handler.initialize().then((ready) => {
          if (!ready && this.handler === handler) void this.closeChannel();
        });
      }
    } else {
      this.handler?.dispose();
      this.handler = null;
      this.channel = null;
      this.sendError('init', 'SSH server rejected the SFTP subsystem');
      void this.sendChannelClose(channel);
    }
    return true;
  }

  async handleData(channel: SSHChannel, output: Uint8Array): Promise<boolean> {
    if (channel !== this.channel) return false;
    if (!this.handler) return true;
    try {
      this.handler.feed(output);
    } catch (error) {
      this.sendError('protocol', error instanceof Error ? error.message : String(error));
      await this.closeChannel();
    }
    return true;
  }

  handleExtendedData(channel: SSHChannel, output: Uint8Array): boolean {
    if (channel !== this.channel) return false;
    this.sendError('protocol', new TextDecoder().decode(output) || 'SFTP channel reported an error');
    return true;
  }

  handleWindowAdjust(channel: SSHChannel): boolean {
    if (channel !== this.channel) return false;
    this.handler?.onWindowAdjust();
    return true;
  }

  handleEof(channel: SSHChannel): boolean {
    if (channel !== this.channel) return false;
    this.handler?.onClosed();
    return true;
  }

  handleClose(channel: SSHChannel): boolean {
    this.clearPendingOpen(channel);
    if (channel !== this.channel) return false;
    this.handler?.onClosed();
    this.handler = null;
    this.channel = null;
    return true;
  }

  /** Session shutdown: release SFTP resources without awaiting remote replies. */
  shutdown(normal: boolean): void {
    this.handler?.dispose();
    this.handler = null;
    this.channel = null;
    this.clearPendingOpen();
    try { this.webSocket?.close(normal ? 1000 : 1011, normal ? 'SSH session closed' : 'SSH session failed'); } catch { /* already closed */ }
    this.webSocket = null;
  }
}
