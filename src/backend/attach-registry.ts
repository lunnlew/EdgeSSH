import type { SSHSession } from './session';

export const ATTACH_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface AttachToken {
  mainWebSocket: WebSocket;
  attachUrl: string;
  session?: SSHSession;
}

/** 管理辅助通道（SFTP / 进程监控）的附着令牌、主从 WebSocket 与会话映射。 */
export class AuxiliaryAttachRegistry {
  private readonly attachTokens = new Map<string, AttachToken>();
  private readonly tokenByMainWebSocket = new Map<WebSocket, string>();
  private readonly sessions = new Map<WebSocket, SSHSession>();
  private readonly owners = new Map<WebSocket, WebSocket>();
  private readonly webSocketsByMain = new Map<WebSocket, Set<WebSocket>>();

  constructor(private readonly detach: (session: SSHSession, ws: WebSocket) => void) {}

  registerToken(token: string, attachUrl: string, mainWebSocket: WebSocket): void {
    // 附着令牌与主 SSH 会话同生命周期，主会话清理时删除；
    // 这样短暂断线后文件管理器/进程监控仍可用同一令牌重新附着。
    const attach: AttachToken = { mainWebSocket, attachUrl };
    this.attachTokens.set(token, attach);
    this.tokenByMainWebSocket.set(mainWebSocket, token);
  }

  bindSession(mainWebSocket: WebSocket, session: SSHSession): string | undefined {
    const token = this.tokenByMainWebSocket.get(mainWebSocket);
    const attach = token ? this.attachTokens.get(token) : undefined;
    if (!attach) return undefined;
    attach.session = session;
    return attach.attachUrl;
  }

  getValid(token: string): AttachToken | undefined {
    const attach = this.attachTokens.get(token);
    if (!attach || attach.mainWebSocket.readyState !== WebSocket.OPEN) {
      if (attach) this.deleteToken(token, attach);
      return undefined;
    }
    return attach;
  }

  deleteToken(token: string, expected?: AttachToken): void {
    const attach = this.attachTokens.get(token);
    if (!attach || (expected && attach !== expected)) return;
    this.attachTokens.delete(token);
    if (this.tokenByMainWebSocket.get(attach.mainWebSocket) === token) {
      this.tokenByMainWebSocket.delete(attach.mainWebSocket);
    }
  }

  attachWebSocket(ws: WebSocket, session: SSHSession, mainWebSocket: WebSocket): void {
    this.sessions.set(ws, session);
    this.owners.set(ws, mainWebSocket);
    const sockets = this.webSocketsByMain.get(mainWebSocket) ?? new Set<WebSocket>();
    sockets.add(ws);
    this.webSocketsByMain.set(mainWebSocket, sockets);
  }

  sessionFor(ws: WebSocket): SSHSession | undefined {
    return this.sessions.get(ws);
  }

  hasSession(ws: WebSocket): boolean {
    return this.sessions.has(ws);
  }

  cleanupWebSocket(ws: WebSocket): void {
    const session = this.sessions.get(ws);
    if (!session) return;
    this.sessions.delete(ws);
    try { this.detach(session, ws); } catch { /* session is already closed */ }
    const mainWebSocket = this.owners.get(ws);
    this.owners.delete(ws);
    if (!mainWebSocket) return;
    const sockets = this.webSocketsByMain.get(mainWebSocket);
    sockets?.delete(ws);
    if (sockets?.size === 0) this.webSocketsByMain.delete(mainWebSocket);
  }

  /** 主会话清理：撤销令牌并分离该主会话的全部辅助 WebSocket，返回待关闭列表。 */
  cleanupMain(mainWebSocket: WebSocket): WebSocket[] {
    const token = this.tokenByMainWebSocket.get(mainWebSocket);
    if (token) this.deleteToken(token);
    const sockets = this.webSocketsByMain.get(mainWebSocket);
    if (!sockets) return [];
    const attached = [...sockets];
    for (const socket of attached) this.cleanupWebSocket(socket);
    this.webSocketsByMain.delete(mainWebSocket);
    return attached;
  }
}
