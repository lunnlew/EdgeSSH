import type { SftpClientMessage } from '../../../../src/shared/protocol';

export type FileConnectionData = string | ArrayBuffer | ArrayBufferView | Blob;

export interface FileConnectionDeps {
  /** 连接状态准备重置：清理请求、控制器状态并回到断开视图。 */
  onResetControllers: (preserveEditor: boolean, preserveTransfer: boolean) => void;
  onOpen: () => void;
  onConnecting: () => void;
  onMessage: (data: FileConnectionData, generation: number) => Promise<void>;
  onMessageError: (error: unknown) => void;
  onSocketError: () => void;
  onInvalidAddress: () => void;
  onSocketClosed: (event: CloseEvent, keepTransfers: boolean, willReconnect: boolean) => void;
  isTransferActive: () => boolean;
  onReconnectScheduled: (resuming: boolean) => void;
  onReconnectGiveUp: () => void;
}

// Auto-reconnect for the file manager after an unexpected drop.
// 多留一次重试窗口，避免主 SSH 重连较慢时文件通道先放弃、丢失可续传状态。
const RECONNECT_MAX_ATTEMPTS = 4;
const RECONNECT_DELAYS: readonly number[] = [1000, 2000, 4000, 6000];

/** SFTP WebSocket 通道、请求代际与断线自动重连。 */
export class FileConnectionController {
  private readonly deps: FileConnectionDeps;
  private socket: WebSocket | null = null;
  private currentGeneration = 0;
  private messageQueue: Promise<void> = Promise.resolve();
  /** Auto-reconnect state: true while the SSH session is alive and we want a file channel. */
  private wantConnection = false;
  /** Last attach URL, saved for reconnection. */
  private url: string | null = null;
  /** Pending reconnect timer id, null when idle. */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Current reconnect attempt count (0 = no attempt). */
  private reconnectAttempts = 0;

  constructor(deps: FileConnectionDeps) {
    this.deps = deps;
  }

  get generation(): number {
    return this.currentGeneration;
  }

  attach(url: string): void {
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    this.currentGeneration++;
    const previous = this.socket;
    this.socket = null;
    this.releaseSocket(previous);
    this.wantConnection = false;
    // 自动重连沿用同一个页面状态：编辑器草稿与正在进行的传输不能因为一次断线就丢掉。
    this.deps.onResetControllers(true, true);
    this.wantConnection = true;
    this.url = url;
    let target: URL;
    try {
      target = new URL(url, window.location.href);
      if (target.protocol === 'http:') target.protocol = 'ws:';
      if (target.protocol === 'https:') target.protocol = 'wss:';
      const expectedProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      if (target.host !== window.location.host || target.protocol !== expectedProtocol || target.username || target.password) {
        throw new Error('SFTP WebSocket must use the current origin');
      }
      target.hash = '';
    } catch (error) {
      this.deps.onInvalidAddress();
      throw error;
    }

    const generation = this.currentGeneration;
    const socket = new WebSocket(target);
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    this.deps.onConnecting();
    socket.addEventListener('open', () => {
      if (!this.isCurrent(socket, generation)) return;
      if (this.reconnectAttempts > 0) {
        console.log(
          `[WS-Reconnect] ${new Date().toISOString()} | SFTP | reconnect_success | attempt=${this.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS}`,
        );
      }
      this.reconnectAttempts = 0;
      this.deps.onOpen();
    });
    socket.addEventListener('message', (event: MessageEvent<FileConnectionData>) => {
      this.messageQueue = this.messageQueue
        .then(() => this.deps.onMessage(event.data, generation))
        .catch((error: unknown) => this.deps.onMessageError(error));
    });
    socket.addEventListener('error', () => {
      if (this.isCurrent(socket, generation)) this.deps.onSocketError();
    });
    socket.addEventListener('close', (event: CloseEvent) => {
      if (!this.isCurrent(socket, generation)) return;
      console.log(
        `[WS-Reconnect] ${new Date().toISOString()} | SFTP | disconnect | code=${event.code} | reason="${event.reason}"`,
      );
      const hadTransfer = this.deps.isTransferActive();
      // 主 SSH 重连后服务端会关闭旧 SFTP 通道（1000）并下发新的 sftp_attach；
      // 只有确实可能恢复会话时才保留传输状态，等待 sftp_ready 后续传。
      const keepTransfers = this.wantConnection && hadTransfer && event.code !== 1005;
      const willReconnect = event.code !== 1000 && event.code !== 1005 && this.wantConnection;
      this.socket = null;
      this.deps.onSocketClosed(event, keepTransfers, willReconnect);
      if (willReconnect) this.scheduleReconnect();
    });
  }

  reset(): void {
    this.wantConnection = false;
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    this.currentGeneration++;
    const previous = this.socket;
    this.socket = null;
    this.releaseSocket(previous);
    this.deps.onResetControllers(false, false);
  }

  send(message: SftpClientMessage): void {
    if (this.isSocketOpen()) this.socket!.send(JSON.stringify(message));
  }

  sendBinary(data: ArrayBuffer | ArrayBufferView | Blob): void {
    this.socket!.send(data);
  }

  close(code: number, reason: string): void {
    this.socket?.close(code, reason);
  }

  isSocketOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  /** 由 SFTP 附着地址派生同源下载接口，浏览器直接流式保存响应。 */
  nativeDownloadUrl(kind: 'file' | 'folder', path: string, requestId: string): string | null {
    if (!this.url) return null;
    let target: URL;
    try {
      target = new URL(this.url, window.location.href);
    } catch {
      return null;
    }
    target.protocol = target.protocol === 'wss:' ? 'https:' : target.protocol === 'ws:' ? 'http:' : target.protocol;
    target.pathname = '/api/sftp-download';
    target.hash = '';
    for (const key of ['kind', 'path', 'requestId']) target.searchParams.delete(key);
    target.searchParams.set('kind', kind);
    target.searchParams.set('path', path);
    target.searchParams.set('requestId', requestId);
    return target.href;
  }

  private isCurrent(socket: WebSocket, generation: number): boolean {
    return this.socket === socket && this.currentGeneration === generation;
  }

  private releaseSocket(socket: WebSocket | null): void {
    if (!socket) return;
    if (socket.readyState === WebSocket.OPEN) {
      const close: SftpClientMessage = { type: 'sftp_close' };
      try { socket.send(JSON.stringify(close)); } catch { /* Socket is already unusable. */ }
    }
    if (socket.readyState < WebSocket.CLOSING) socket.close(1000, 'SFTP client reset');
  }

  private scheduleReconnect(): void {
    if (!this.wantConnection || !this.url || this.reconnectTimer !== null) return;
    this.reconnectAttempts++;
    if (this.reconnectAttempts > RECONNECT_MAX_ATTEMPTS) {
      console.log(
        `[WS-Reconnect] ${new Date().toISOString()} | SFTP | give_up | attempt=${this.reconnectAttempts - 1}/${RECONNECT_MAX_ATTEMPTS}`,
      );
      this.reconnectAttempts = 0;
      this.deps.onReconnectGiveUp();
      return;
    }
    const delayIndex = this.reconnectAttempts - 1;
    const delay = delayIndex < RECONNECT_DELAYS.length
      ? RECONNECT_DELAYS[delayIndex]
      : RECONNECT_DELAYS[RECONNECT_DELAYS.length - 1];
    console.log(
      `[WS-Reconnect] ${new Date().toISOString()} | SFTP | reconnect_attempt | attempt=${this.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS}`,
    );
    const resuming = this.deps.isTransferActive();
    this.deps.onReconnectScheduled(resuming);
    const attempts = this.reconnectAttempts;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.wantConnection || !this.url) return;
      try {
        this.attach(this.url);
      } catch {
        console.log(
          `[WS-Reconnect] ${new Date().toISOString()} | SFTP | reconnect_failed | attempt=${attempts}/${RECONNECT_MAX_ATTEMPTS}`,
        );
        // attach() reset the counter; restore so the next close handler's
        // scheduleReconnect() continues accumulating.
        if (this.wantConnection) {
          this.reconnectAttempts = attempts;
        }
        this.scheduleReconnect();
        return;
      }
      // Successful attach(). The open handler will log reconnect_success
      // once the WebSocket actually connects; for now restore the counter
      // so that if a close fires before open confirms, back-off continues.
      if (this.wantConnection) {
        this.reconnectAttempts = attempts;
      }
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
