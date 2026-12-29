import { WebSocketReconnectManager, type ReconnectLogEntry } from './ws-reconnect.ts';
import { createSshReconnectFactory } from './session-connection.ts';
import type { ReconnectParams } from './session-types';

export const SERVER_CLOSE_AUTH_DEFECT = 4001;
/** 服务端吊销会话后的主动关闭码；前端不再重连，提示用户重新登录。 */
export const SERVER_CLOSE_SESSION_REVOKED = 4401;

export interface SessionReconnectHost {
  issueTicket(signal: AbortSignal, hostId?: string): Promise<{ ticket: string; sessionId: string }>;
  setCurrentSessionId(sessionId: string): void;
  nextGeneration(): number;
  prepareSocket(ws: WebSocket, params: ReconnectParams): void;
  onOpen(ws: WebSocket, params: ReconnectParams, generation: number): void;
  handleSocketData(data: string | ArrayBuffer | Blob, ws: WebSocket, generation: number): Promise<void>;
  onSocketError(ws: WebSocket): void;
  onAuthDefect(): void;
  onReconnectGiveUp(): void;
  onReconnectAttempt(attempt: number | undefined, maxAttempts: number | undefined): void;
  onReconnectSuccess(): void;
}

/** SSH 主 WebSocket 的自动重连生命周期：参数保存、重连工厂与日志事件分发。 */
export class SessionReconnectController {
  private readonly host: SessionReconnectHost;
  private manager: WebSocketReconnectManager | null = null;
  private params: ReconnectParams | null = null;

  constructor(host: SessionReconnectHost) {
    this.host = host;
  }

  /** 首次连接建立后保存重连参数并接管 WebSocket 的意外断开。 */
  start(params: ReconnectParams, socket: WebSocket): void {
    this.params = params;
    this.manager?.reset();
    this.manager = new WebSocketReconnectManager({
      id: 'SSH',
      onConnect: this.createFactory(),
      onLog: (entry) => this.handleLog(entry),
      nonRetryableCloseCodes: [SERVER_CLOSE_AUTH_DEFECT, SERVER_CLOSE_SESSION_REVOKED],
      // WebSocket 打开后还要完成 SSH 握手；服务端返回可重试的 connection_failed 时不能重置计数。
      confirmOnOpen: false,
    });
    this.manager.attach(socket);
  }

  isActive(): boolean {
    return this.manager !== null;
  }

  markConnected(): void {
    this.manager?.markConnected();
  }

  reset(): void {
    this.manager?.reset();
    this.manager = null;
    this.params = null;
  }

  private createFactory(): () => Promise<WebSocket> {
    return createSshReconnectFactory({
      params: () => this.params,
      issueTicket: (signal, hostId) => this.host.issueTicket(signal, hostId),
      setCurrentSessionId: (sessionId) => this.host.setCurrentSessionId(sessionId),
      nextGeneration: () => this.host.nextGeneration(),
      prepareSocket: (ws, params) => this.host.prepareSocket(ws, params),
      onOpen: (ws, params, generation) => this.host.onOpen(ws, params, generation),
      handleSocketData: (data, ws, generation) => this.host.handleSocketData(data, ws, generation),
      onSocketError: (ws) => this.host.onSocketError(ws),
    });
  }

  private handleLog(entry: ReconnectLogEntry): void {
    if (entry.event === 'disconnect' && entry.code === SERVER_CLOSE_AUTH_DEFECT) {
      // 控制帧丢失时以关闭码兜底；统一覆盖首次连接和重连工厂创建的 socket。
      this.reset();
      this.host.onAuthDefect();
    } else if (entry.event === 'disconnect' && entry.code === SERVER_CLOSE_SESSION_REVOKED) {
      // 会话已被吊销：不重连，交由 session.ts 的 close 处理器提示用户重新登录。
      this.reset();
    } else if (entry.event === 'give_up') {
      this.host.onReconnectGiveUp();
    } else if (entry.event === 'reconnect_attempt') {
      this.host.onReconnectAttempt(entry.attempt, entry.maxAttempts);
    } else if (entry.event === 'reconnect_success') {
      this.host.onReconnectSuccess();
    }
  }
}
