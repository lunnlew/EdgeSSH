import type { ProcessClientMessage } from '../../../../src/shared/protocol';
import { bilingual } from '../../shared/i18n.ts';

// Auto-reconnect for the process monitor after an unexpected drop.
const RECONNECT_MAX_ATTEMPTS = 3;
const RECONNECT_DELAYS: readonly number[] = [1000, 2000, 4000];

export interface ProcessConnectionHost {
  onOpen(): void;
  onMessage(serialized: string): void;
  onError(): void;
  onGiveUp(): void;
  onReconnectNotice?(): void;
  setStatus(zh: string, en: string): void;
}

/** 进程监控 WebSocket：URL 校验、意外断开后的指数退避重连与控制帧发送。 */
export class ProcessConnection {
  private readonly host: ProcessConnectionHost;
  private socket: WebSocket | null = null;
  private generation = 0;
  // Whether the process monitor should stay connected for the current SSH session. Set false
  // when the user tears the session down (reset) so an unexpected drop is not mistaken for one.
  private wantConnection = false;
  private url: string | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempts = 0;

  constructor(host: ProcessConnectionHost) {
    this.host = host;
  }

  attach(url: string): void {
    this.wantConnection = true;
    this.url = url;
    this.reconnectAttempts = 0;
    this.resetSocket();
    const target = new URL(url, window.location.href);
    if (target.origin !== window.location.origin || target.pathname !== '/api/processes') {
      throw new Error('Process WebSocket must use the current origin');
    }
    target.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const generation = ++this.generation;
    const socket = new WebSocket(target);
    this.socket = socket;
    this.host.setStatus(bilingual('正在启动进程监控…', "Starting process monitor…"), 'Starting process monitor…');
    socket.addEventListener('open', () => {
      if (!this.isCurrent(socket, generation)) return;
      if (this.reconnectAttempts > 0) {
        console.log(
          `[WS-Reconnect] ${new Date().toISOString()} | Process | reconnect_success | attempt=${this.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS}`,
        );
      }
      this.reconnectAttempts = 0;
      this.host.onOpen();
    });
    socket.addEventListener('message', (event) => {
      if (!this.isCurrent(socket, generation) || typeof event.data !== 'string') return;
      this.host.onMessage(event.data);
    });
    socket.addEventListener('error', () => {
      if (!this.isCurrent(socket, generation)) return;
      this.host.onError();
    });
    socket.addEventListener('close', (event) => {
      if (!this.isCurrent(socket, generation)) return;
      console.log(
        `[WS-Reconnect] ${new Date().toISOString()} | Process | disconnect | code=${event.code} | reason="${event.reason}"`,
      );
      this.socket = null;
      if (event.code !== 1000 && event.code !== 1005) {
        // Unexpected drop. Auto-reconnect unless the user intentionally tore the session down.
        if (this.wantConnection) {
          this.scheduleReconnect();
        } else {
          this.host.onGiveUp();
        }
      }
    });
  }

  reset(): void {
    this.wantConnection = false;
    this.clearReconnectTimer();
    this.resetSocket();
  }

  isOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  send(message: ProcessClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private resetSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.generation++;
    if (!socket) return;
    const stop: ProcessClientMessage = { type: 'process_stop' };
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(stop));
    if (socket.readyState < WebSocket.CLOSING) socket.close(1000, 'Process monitor reset');
  }

  private scheduleReconnect(): void {
    if (!this.wantConnection || !this.url || this.reconnectTimer !== null) return;
    this.reconnectAttempts++;
    if (this.reconnectAttempts > RECONNECT_MAX_ATTEMPTS) {
      console.log(
        `[WS-Reconnect] ${new Date().toISOString()} | Process | give_up | attempt=${this.reconnectAttempts - 1}/${RECONNECT_MAX_ATTEMPTS}`,
      );
      this.reconnectAttempts = 0;
      this.host.onGiveUp();
      return;
    }
    const delayIndex = this.reconnectAttempts - 1;
    const delay = delayIndex < RECONNECT_DELAYS.length
      ? RECONNECT_DELAYS[delayIndex]
      : RECONNECT_DELAYS[RECONNECT_DELAYS.length - 1];
    console.log(
      `[WS-Reconnect] ${new Date().toISOString()} | Process | reconnect_attempt | attempt=${this.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS}`,
    );
    if (this.reconnectAttempts === 1) this.host.onReconnectNotice?.();
    this.host.setStatus(bilingual('进程监控连接已断开，正在重连…', "Process monitor disconnected; reconnecting…"), 'Process monitor disconnected; reconnecting…');
    const attempts = this.reconnectAttempts;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.wantConnection || !this.url) return;
      try {
        this.attach(this.url);
      } catch {
        console.log(
          `[WS-Reconnect] ${new Date().toISOString()} | Process | reconnect_failed | attempt=${attempts}/${RECONNECT_MAX_ATTEMPTS}`,
        );
        // attach() zeroed the counter; restore so the retry chain continues
        // where it left off instead of restarting from attempt 1.
        if (this.wantConnection) {
          this.reconnectAttempts = attempts;
        }
        this.scheduleReconnect();
        return;
      }
      // Successful attach() zeros reconnectAttempts; restore so the open
      // handler can log reconnect_success and the back-off chain continues
      // if close fires before open confirms.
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

  private isCurrent(socket: WebSocket, generation: number): boolean {
    return this.socket === socket && this.generation === generation;
  }
}
