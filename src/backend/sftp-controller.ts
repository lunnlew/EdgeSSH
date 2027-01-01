import { SSH_MSG_CHANNEL_SUCCESS } from '../types';
import { SSHChannel, type ChannelDataChunk } from '../ssh/channel';
import { SFTPHandler } from './sftp-handler';
import type { DownloadStreamResult } from './sftp-download';
import type { FolderExportOptions, FolderExportStream } from './sftp-download-read';
import type { SftpServerMessage } from '../shared/protocol';
import {
  parseChownRequest, parseDownloadRequest, parseExtractRequest, parsePermissionMode, parseSearchRequest,
  parseSftpPath, parseSftpRequestId, parseSymlinkRequest, parseUploadStart,
} from './sftp-control-parser';
import { SftpTaskScheduler } from './sftp-task-scheduler';
import { RawSftpBridge } from './sftp-raw-bridge';
import { readSSHString, readUint32 } from '../ssh/utils';
import { logObservabilityEvent, OBSERVABILITY_SAMPLE_EVERY } from '../observability/log';
import { classifySftpMessage, normalizeSftpOperation } from '../observability/classify';
import type { SftpAuditEvent } from './sftp-types';

interface PendingChannelOpen {
  readonly channelID: number;
  readonly channel: SSHChannel;
  timeout: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
}

const MAX_QUEUED_SFTP_UPLOAD = 1024 * 1024;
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
  /** 可观测性日志用的主机标识；输出前会做不可逆哈希。 */
  hostId?: () => string | undefined;
  /** 敏感 SFTP 操作（chown/extract）的审计写入回调，由会话层提供。 */
  audit?: (event: SftpAuditEvent) => void;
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
  private raw: RawSftpBridge | null = null;
  private readonly tasks: SftpTaskScheduler;
  private queuedUploadBytes = 0;
  private pendingOpen: PendingChannelOpen | null = null;

  constructor(host: SftpControllerHost) {
    this.host = host;
    this.tasks = new SftpTaskScheduler({
      sendError: (operation, message, requestId) => this.sendError(operation, message, requestId),
    });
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
      if (this.raw) { this.raw.handleInput(message); return; }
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
    if (value.type === 'sftp_raw_init') {
      await this.tasks.queue('raw_init', undefined, async () => {
        if (!this.host.isReady()) throw new Error('SSH connection is not ready');
        await this.openChannel(true);
      });
      return;
    }
    if (value.type === 'sftp_raw_output_ack' || value.type === 'sftp_raw_eof' || value.type === 'sftp_raw_close') {
      try {
        if (value.type === 'sftp_raw_close') await this.closeChannel();
        else if (!this.raw) throw new Error('SFTP raw session is not active');
        else if (value.type === 'sftp_raw_output_ack') this.raw.acknowledge(value);
        else this.raw.endInput();
      } catch (error) {
        this.handleRawFailure(error);
      }
      return;
    }
    if (value.type === 'sftp_download_cancel') {
      try {
        const requestId = parseSftpRequestId(value.requestId);
        if (!this.handler) throw new Error('SFTP is not initialized');
        this.handler.cancelDownload(requestId);
      } catch (error) {
        this.sendError('download', error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (value.type === 'sftp_search_cancel') {
      try {
        const requestId = parseSftpRequestId(value.requestId);
        this.handler?.cancelSearch(requestId);
      } catch (error) {
        this.sendError('search_cancel', error instanceof Error ? error.message : String(error));
      }
      return;
    }
    const operation = typeof value.type === 'string' ? value.type.replace(/^sftp_/, '') : 'protocol';
    const requestId = parseSftpRequestId(value.requestId, false);
    if (operation === 'list' || operation === 'download' || operation === 'read_text'
      || operation === 'search' || operation === 'readlink') {
      // 只读请求直接调度，避免目录树预取 / 面板加载与传输互相阻塞；
      // 数量由有界并发槽控制，错误仍在会话内转换为 sftp_error。
      this.tasks.concurrent(operation, requestId, () => this.runControl(operation, value));
      return;
    }
    await this.tasks.queue(operation, requestId, () => this.runControl(operation, value));
  }

  private async runControl(operation: string, value: Record<string, unknown>): Promise<void> {
    const startedAt = Date.now();
    await this.handleControl(value);
    const hostId = this.host.hostId?.();
    logObservabilityEvent({
      event: 'sftp.operation_completed',
      level: 'info',
      stage: 'sftp',
      operation: normalizeSftpOperation(operation),
      mode: 'sftp',
      ...(hostId ? { hostId } : {}),
      durationMs: Date.now() - startedAt,
    }, {
      sampleEvery: OBSERVABILITY_SAMPLE_EVERY.sftpSuccess,
      sampleKey: `sftp.operation_completed:${normalizeSftpOperation(operation)}`,
    });
  }

  /** 浏览器原生下载：直接向 Durable Object 的 HTTP 处理器返回字节流。 */
  async openDownloadStream(
    requestId: string,
    kind: 'file' | 'folder',
    path: string,
    startOffset = 0,
    expectedSize?: number | null,
    expectedMtime?: number | null,
  ): Promise<DownloadStreamResult> {
    const handler = this.handler;
    if (!handler || !handler.isReady()) {
      const message = 'SFTP is not ready';
      this.sendError('download', message, requestId);
      throw new Error(message);
    }
    return kind === 'folder'
      ? handler.openFolderDownloadStream(requestId, path)
      : handler.openDownloadStream(requestId, path, startOffset, expectedSize, expectedMtime);
  }

  /** 无头后台目录导出：直接使用已初始化的 SFTP handler 扫描并流式生成 ZIP。 */
  async openFolderExport(path: string, options: FolderExportOptions): Promise<FolderExportStream> {
    const handler = this.handler;
    if (!handler || !handler.isReady()) throw new Error('SFTP is not ready');
    return handler.openFolderExport(path, options);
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
    const requestId = parseSftpRequestId(value.requestId);
    if (type === 'sftp_list') return this.handler.list(requestId, parseSftpPath(value.path));
    if (type === 'sftp_search') {
      const search = parseSearchRequest(value);
      return this.handler.search(requestId, search.path, search.query);
    }
    if (type === 'sftp_readlink') return this.handler.readlink(requestId, parseSftpPath(value.path));
    if (type === 'sftp_read_text') return this.handler.readText(requestId, parseSftpPath(value.path));
    if (type === 'sftp_download') {
      const { offset, expectedSize, expectedMtime } = parseDownloadRequest(value);
      return this.handler.download(requestId, parseSftpPath(value.path), offset, expectedSize, expectedMtime);
    }
    if (type === 'sftp_upload_start') {
      const upload = parseUploadStart(value);
      return this.handler.startUpload(
        requestId, parseSftpPath(value.path), upload.size, upload.overwrite, upload.expectedMtime,
        upload.options, upload.sourceMtime,
      );
    }
    if (type === 'sftp_upload_end') return this.handler.finishUpload(requestId);
    if (type === 'sftp_upload_cancel') return this.handler.cancelUpload(requestId);
    if (type === 'sftp_delete') return this.handler.remove(requestId, parseSftpPath(value.path), false);
    if (type === 'sftp_rmdir') return this.handler.remove(requestId, parseSftpPath(value.path), true);
    if (type === 'sftp_rmtree') return this.handler.rmtree(requestId, parseSftpPath(value.path));
    if (type === 'sftp_mkdir') return this.handler.mkdir(requestId, parseSftpPath(value.path));
    if (type === 'sftp_mkdirp') return this.handler.mkdirp(requestId, parseSftpPath(value.path));
    if (type === 'sftp_rename') return this.handler.rename(requestId, parseSftpPath(value.oldPath), parseSftpPath(value.newPath));
    if (type === 'sftp_chmod') {
      return this.handler.chmod(requestId, parseSftpPath(value.path), parsePermissionMode(value.mode));
    }
    if (type === 'sftp_chown') {
      const chown = parseChownRequest(value);
      return this.handler.chown(requestId, parseSftpPath(value.path), chown.uid, chown.gid);
    }
    if (type === 'sftp_extract') {
      const extract = parseExtractRequest(value);
      return this.handler.extract(requestId, extract.path, extract.targetDir);
    }
    if (type === 'sftp_symlink') {
      const symlink = parseSymlinkRequest(value);
      return this.handler.symlink(requestId, symlink.linkPath, symlink.target);
    }
    throw new Error('Unsupported SFTP control message');
  }

  private async openChannel(rawMode = false): Promise<void> {
    if (!this.webSocket) throw new Error('SFTP WebSocket is not attached');
    if (this.pendingOpen?.cancelled) throw new Error('The previous SFTP channel is still closing');
    if (this.handler || this.raw) {
      if (rawMode) throw new Error('SFTP is already initialized');
      if (this.handler?.isReady()) this.handler.announceReady();
      else this.sendError('init', 'SFTP initialization is already in progress');
      return;
    }
    const channelID = this.host.allocateChannelID();
    const channel = new SSHChannel();
    this.host.registerChannel(channelID, channel);
    this.channel = channel;
    if (rawMode) {
      this.raw = new RawSftpBridge(channel, {
        sendJson: (message) => this.sendJson(message as SftpServerMessage),
        sendBinary: (data) => this.sendBinary(data),
        sendChannelData: (target, chunk) => this.host.sendChannelData(target, chunk),
        sendEncrypted: (payload) => this.host.sendEncrypted(payload),
        fail: (error) => this.handleRawFailure(error),
      });
    } else {
      this.handler = new SFTPHandler(
        channel,
        (target, chunk) => this.host.sendChannelData(target, chunk),
        (message) => this.sendJson(message),
        (data) => this.sendBinary(data),
        {
          ...(this.host.audit ? { audit: this.host.audit } : {}),
          ...(this.host.hostId ? { hostId: this.host.hostId } : {}),
        },
      );
    }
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
      this.handler?.dispose();
      this.raw?.dispose();
      this.handler = null;
      this.raw = null;
      this.channel = null;
      throw error;
    }
  }

  async closeChannel(notifyRaw = false): Promise<void> {
    const handler = this.handler;
    const raw = this.raw;
    if (!handler && !raw) return;
    const channel = this.channel;
    const pending = this.pendingOpen;
    if (pending?.channel === channel) pending.cancelled = true;
    if (channel) this.clearPendingOpen(channel);
    this.handler = null;
    this.raw = null;
    this.channel = null;
    handler?.dispose();
    if (raw && notifyRaw) raw.notifyClose();
    raw?.dispose();
    if (!channel) return;
    if (!channel.isOpen()) return;
    await this.sendChannelClose(channel);
  }

  private expirePendingOpen(expected: PendingChannelOpen): void {
    if (this.pendingOpen !== expected) return;
    this.pendingOpen = null;
    expected.timeout = null;
    expected.cancelled = true;
    if (this.channel === expected.channel) {
      this.handler?.dispose();
      this.raw?.dispose();
      this.handler = null;
      this.raw = null;
      this.channel = null;
    }
    this.sendError('init', 'Timed out opening the SFTP channel');
    if (expected.channel.isOpen()) void this.sendChannelClose(expected.channel);
    try { this.webSocket?.close(1011, 'SFTP channel setup timed out'); } catch { /* already closed */ }
  }

  private handleRawFailure(error: unknown): void {
    if (this.host.isClosed()) return;
    this.sendError('raw', error instanceof Error ? error.message : String(error));
    void this.closeChannel();
  }

  matchesRawChannel(channel: SSHChannel): boolean {
    return this.raw !== null && channel === this.channel;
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

  private sendJson(value: SftpServerMessage): void {
    if (this.webSocket?.readyState === WebSocket.OPEN) this.webSocket.send(JSON.stringify(value));
  }

  private sendBinary(data: Uint8Array): void {
    if (this.webSocket?.readyState === WebSocket.OPEN) this.webSocket.send(data.slice());
  }

  sendError(operation: string, message: string, requestId?: string): void {
    const normalizedOperation = normalizeSftpOperation(operation);
    const classification = classifySftpMessage(message);
    const hostId = this.host.hostId?.();
    logObservabilityEvent({
      event: 'sftp.operation_failed',
      level: classification.errorKind === 'protocol' || classification.errorKind === 'limit' ? 'warn' : 'error',
      stage: 'sftp',
      operation: normalizedOperation,
      errorKind: classification.errorKind,
      errorCode: classification.errorCode,
      retryable: classification.retryable,
      mode: 'sftp',
      ...(hostId ? { hostId } : {}),
    });
    this.sendJson({ type: 'sftp_error', operation, message, requestId });
  }

  // --- SSH channel events routed by SSHSession ---

  get sftpChannel(): SSHChannel | null {
    return this.channel;
  }

  async handleOpenConfirmation(channel: SSHChannel): Promise<boolean> {
    if (channel !== this.channel || (!this.handler && !this.raw) || this.pendingOpen?.cancelled) return false;
    try {
      await this.host.sendEncrypted(channel.buildSubsystemRequest('sftp'));
    } catch (error) {
      this.clearPendingOpen(channel);
      this.handler?.dispose();
      this.raw?.dispose();
      this.handler = null;
      this.raw = null;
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
    this.raw?.dispose();
    this.handler = null;
    this.raw = null;
    this.channel = null;
    this.sendError('init', 'SSH server rejected the SFTP channel');
    return true;
  }

  handleRequestResult(channel: SSHChannel, type: number): boolean {
    this.clearPendingOpen(channel);
    if (channel !== this.channel) return false;
    if (this.raw) {
      if (type === SSH_MSG_CHANNEL_SUCCESS) this.raw.markReady();
      else {
        this.raw.dispose();
        this.raw = null;
        this.channel = null;
        this.sendError('init', 'SSH server rejected the SFTP subsystem');
        void this.sendChannelClose(channel);
      }
      return true;
    }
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
    if (this.raw) { this.raw.handleData(output); return true; }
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
    if (this.raw) { this.raw.handleExtendedData(output); return true; }
    this.sendError('protocol', new TextDecoder().decode(output) || 'SFTP channel reported an error');
    return true;
  }

  handleWindowAdjust(channel: SSHChannel): boolean {
    if (channel !== this.channel) return false;
    if (this.raw) this.raw.handleWindowAdjust();
    else this.handler?.onWindowAdjust();
    return true;
  }

  handleEof(channel: SSHChannel): boolean {
    if (channel !== this.channel) return false;
    if (this.raw) {
      this.raw.notifyEof();
      this.raw.endInput();
      return true;
    }
    this.handler?.onClosed();
    return true;
  }

  handleClose(channel: SSHChannel): boolean {
    this.clearPendingOpen(channel);
    if (channel !== this.channel) return false;
    if (this.raw) {
      const raw = this.raw;
      this.raw = null;
      this.channel = null;
      raw.notifyEof();
      raw.notifyClose();
      raw.dispose();
      return true;
    }
    this.handler?.onClosed();
    this.handler = null;
    this.channel = null;
    return true;
  }

  async handleRequest(channel: SSHChannel, payload: Uint8Array): Promise<boolean> {
    if (channel !== this.channel || !this.raw) return false;
    const request = readSSHString(payload, 5);
    const offset = request.next;
    if (offset >= payload.length || payload[offset] > 1) throw new Error('Malformed channel request');
    if (request.value === 'exit-status') {
      if (payload.length !== offset + 5) throw new Error('Malformed exit status');
      this.raw.setExitStatus(readUint32(payload, offset + 1), null);
    } else if (request.value === 'exit-signal') {
      this.raw.setExitStatus(null, readSSHString(payload, offset + 1).value);
    }
    if (payload[offset] === 1) await this.host.sendEncrypted(channel.buildRequestFailure());
    return true;
  }

  /** Session shutdown: release SFTP resources without awaiting remote replies. */
  shutdown(normal: boolean): void {
    this.handler?.dispose();
    this.raw?.dispose();
    this.handler = null;
    this.raw = null;
    this.channel = null;
    this.clearPendingOpen();
    try { this.webSocket?.close(normal ? 1000 : 1011, normal ? 'SSH session closed' : 'SSH session failed'); } catch { /* already closed */ }
    this.webSocket = null;
  }
}
