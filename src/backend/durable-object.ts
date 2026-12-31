import { parseConnectMessage, type Env } from '../types';
import { SSHSession } from './session';
import { ATTACH_TOKEN_PATTERN, AuxiliaryAttachRegistry } from './attach-registry';
import {
  attachProcesses, attachSFTP, downloadSFTP, isProcessWebSocket, isSFTPWebSocket, isValidAttachUrl,
  type Attachment, type MainAttachment,
} from './attachment-routes';
import { SSHAuthDefectError } from '../ssh/client';
import { SSHAuth } from '../ssh/auth';
import { JumpPromptController } from './jump-prompts';
import { ConnectionPipeline, closePendingSocket, type PendingConnection } from './connection-pipeline';
import { driveExec, driveSftp, VirtualWebSocket, type SftpOperation } from './mcp-driver';
import { runBatchExec, validateBatchExecRequest, type BatchRunner } from './batch-exec';
import { HeadlessBatchRunner } from './headless-exec';
import { runFolderExportTask } from './folder-export-runner';
import { folderExportLimits, FOLDER_EXPORT_ID_PATTERN } from '../exports/folder-export';
import { ForwardingState } from '../forwarding/state';
import { FORWARD_RETENTION_MS, previewError } from '../forwarding/security';
import { logObservabilityEvent } from '../observability/log';
import { classifySshError, classifyWebSocketClose } from '../observability/classify';
import { ConnectionTimingTracker, connectionTimingLogFields } from '../shared/connection-timing';
import { isSessionJti } from '../accounts/sessions';
import { isCliTokenId } from '../accounts/cli-tokens';
import { connectionStageForError } from '../shared/connection-diagnostics';
import {
  SESSION_REVOKED_CLOSE_CODE, SESSION_REVOKE_CHECK_INTERVAL_MS, cliTokenRevokedInStore,
  logRevocationCheckFailure, sessionRevokedInStore, workspaceAuthRevisionRevokedInStore,
} from './session-revocation';
import {
  assertSessionAuthorized,
  type SessionMode, type SessionTargetBinding,
} from './session-target';
import {
  SESSION_TICKET_TTL_MS, verifySessionTicket, type VerifiedSessionTicket,
} from './session-ticket-signing';
import {
  isServerResolvedConnectFrame, parseServerConnectMessage, resolveStoredHostConnection,
} from './server-connect';

interface TicketAuthorization {
  accountId: string;
  allowedMode?: SessionMode;
  binding?: SessionTargetBinding;
  hostId?: string;
  jti?: string;
  cliTokenId?: string;
  serverResolved?: boolean;
  authRevision?: number;
}
type SessionBinding = 'browser_session' | 'cli_token';
/** 已消费票据的 tid 标记：tid -> 票据过期时间（毫秒），由 alarm 清理。 */
const USED_TICKETS_KEY = 'session-ticket-used';
/** 任一格式错误/无效票据都会一次性烧掉该 DO 的票据槽位（与旧存储票据被消费语义一致）。 */
const TICKET_BURNED_KEY = 'session-ticket-burned';
const IDLE_CLEANUP_DELAY_MS = 7 * 86400_000;
interface RetainedForwarding { expiresAt: number; timeout: ReturnType<typeof setTimeout> }

export class SSHSessionDO implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private readonly sessions = new Map<WebSocket, SSHSession>();
  private readonly jumpSessions = new Map<WebSocket, SSHSession[]>();
  private readonly jumpPrompts = new JumpPromptController();
  private readonly forwarding = new ForwardingState();
  private readonly pendingConnections = new Map<WebSocket, PendingConnection>();
  private readonly deadlines = new Map<WebSocket, ReturnType<typeof setTimeout>>();
  private readonly sftpAttachments = new AuxiliaryAttachRegistry((session, ws) => session.detachSFTPWebSocket(ws));
  private readonly processAttachments = new AuxiliaryAttachRegistry((session, ws) => session.detachProcessWebSocket(ws));
  private readonly retainedForwarding = new Map<WebSocket, RetainedForwarding>();
  private readonly connectionPipeline: ConnectionPipeline;
  /** 测试可注入批量执行替身；生产使用无头 SSH 执行器。 */
  private readonly batchRunner?: BatchRunner;
  /** 本 DO 绑定的浏览器会话 jti（可空：CLI 令牌 / 旧 Cookie / Access 模式）。 */
  private sessionJti: string | null = null;
  /** 本 DO 绑定的 CLI 令牌行 id（只含标识，不含明文令牌或摘要；可空：浏览器 / 旧 Cookie / Access）。 */
  private sessionCliTokenId: string | null = null;
  /** 签发票据时的 workspace authRevision（全量退出后新连接立即被拒）。 */
  private sessionAuthRevision: number | null = null;

  constructor(state: DurableObjectState, env: Env, options?: { batchRunner?: BatchRunner }) {
    this.state = state;
    this.env = env;
    this.batchRunner = options?.batchRunner;
    this.connectionPipeline = new ConnectionPipeline({
      env,
      state,
      sessions: this.sessions,
      jumpSessions: this.jumpSessions,
      jumpPrompts: this.jumpPrompts,
      pendingConnections: this.pendingConnections,
      sftpAttachments: this.sftpAttachments,
      processAttachments: this.processAttachments,
    });
    for (const ws of state.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as Attachment | null;
      let closeCode = 1008;
      if (attachment?.role === 'sftp' || attachment?.role === 'process') {
        closeCode = 1012;
        try { ws.close(1012, 'Worker session restarted; reconnect required'); } catch { /* already closed */ }
      } else if (attachment?.phase === 'connected') {
        closeCode = 1012;
        try { ws.close(1012, 'Worker session restarted; reconnect required'); } catch { /* already closed */ }
      } else {
        try { ws.close(1008, 'Session state expired'); } catch { /* already closed */ }
      }
      logObservabilityEvent({
        event: 'ws.closed',
        level: 'info',
        stage: 'do_restart',
        closeCode,
        closeReason: closeCode === 1012 ? 'service_restart' : 'state_expired',
        role: attachment?.role ?? 'main',
      });
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // 此入口只由独立预览 Worker 的 DO binding 调用，不暴露在主站 HTTP 路由中。
    if (url.pathname === '/preview-launch' || url.pathname === '/preview-http') return this.forwarding.preview(request);
    const accountId = request.headers.get('x-account-id');
    if (!accountId) return Response.json({ error: 'Authentication required' }, { status: 401 });
    // 已认证的密钥库 API 通过 binding 调用，不创建 SSH 会话或写入存储。
    if (url.pathname === '/keychain-key-info' && request.method === 'POST') {
      const { privateKey, passphrase, certificate } = await request.json<{ privateKey: string; passphrase: string; certificate?: string }>();
      try {
        return Response.json(await SSHAuth.publicKeyInfo(privateKey, passphrase, certificate));
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : 'Invalid private key' }, { status: 400 });
      }
    }
    // 批量多主机 exec：Worker 规划后在单个 DO 内并发执行，不落盘、不创建 WebSocket。
    if (url.pathname === '/batch-exec') {
      if (request.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405 });
      const storage = this.state.storage as Partial<DurableObjectStorage> | undefined;
      const stored = storage && typeof storage.get === 'function' ? await storage.get('account-id') : undefined;
      if (stored !== undefined && stored !== accountId) {
        return Response.json({ error: 'Session owner mismatch' }, { status: 403 });
      }
      let parsed;
      try {
        parsed = validateBatchExecRequest(await request.json());
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : 'Invalid batch request' }, { status: 400 });
      }
      const runner = this.batchRunner ?? new HeadlessBatchRunner(this.connectionPipeline, accountId);
      const response = await runBatchExec(parsed, runner);
      return Response.json(response, { headers: { 'Cache-Control': 'no-store' } });
    }
    // Remote MCP 一次性执行入口：Worker 已校验 CLI 令牌与主机范围并在服务端组装连接配置，
    // 这里复用现有 ConnectionPipeline/SSHSession/SFTP 控制器，用虚拟 WebSocket 收集结果。
    if (url.pathname === '/mcp-exec' || url.pathname === '/mcp-sftp') {
      return await this.handleMcpSession(request, url.pathname === '/mcp-exec' ? 'exec' : 'sftp');
    }
    // 大目录后台导出（B2）：Worker 已创建 D1 任务并完成鉴权/配额校验，
    // 这里在 waitUntil 中无头建立 SFTP、流式打包 ZIP 到 BACKUPS R2 并回写任务状态。
    if (url.pathname === '/folder-export') {
      return await this.handleFolderExport(request);
    }
    // S17：旧 Worker→DO `/ticket` 签票入口已移除；票据在 Worker 本地签名、DO 本地验签。
    if (url.pathname === '/ticket') return Response.json({ error: 'Not found' }, { status: 404 });
    // 主通道和辅助通道均绑定签发票据的账户，持有别人的 URL 也不能附着会话。
    // 无状态票据（S17）首次 /connect 时对象尚未写入 account-id，允许在验签通过后绑定。
    const storedAccount = await this.state.storage.get('account-id');
    if (storedAccount !== accountId && !(url.pathname === '/connect' && storedAccount === undefined)) {
      return Response.json({ error: 'Session owner mismatch' }, { status: 403 });
    }
    if (url.pathname === '/forward-http') return this.forwarding.trusted(request);
    if (url.pathname === '/forward') {
      if (request.method === 'GET') {
        return Response.json(this.forwarding.status(this.forwardingRetentionDeadline()), {
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      if (request.method === 'DELETE') {
        this.stopForwarding();
        return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (request.method !== 'POST') return previewError('Method not allowed', 405);
      const session = [...this.sessions.values()].find((item) => item.isForwardReady());
      if (!session) return previewError('请先建立端口转发 SSH 连接。', 409);
      const { port, mode } = await request.json<{ port: number; mode: 'trusted' | 'isolated' }>();
      const origin = request.headers.get('x-preview-origin');
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !origin
        || (mode !== 'trusted' && mode !== 'isolated')) return previewError('Invalid forwarding configuration', 400);
      try {
        return await this.forwarding.create(session, port, origin, this.state.id.toString(), mode,
          this.forwardingRetentionDeadline(session));
      }
      catch { return previewError('远端端口不可达或 SSH 服务未允许 TCP 转发。', 502); }
    }
    if (url.pathname === '/sftp') {
      const revoked = await this.checkSessionRevokedForRequest();
      if (revoked) return Response.json({ error: '登录会话已被吊销，请重新登录。' }, { status: 401 });
      return attachSFTP(request, this.sftpAttachments, this.state);
    }
    if (url.pathname === '/sftp-download') {
      const revoked = await this.checkSessionRevokedForRequest();
      if (revoked) return Response.json({ error: '登录会话已被吊销，请重新登录。' }, { status: 401 });
      return downloadSFTP(request, this.sftpAttachments);
    }
    if (url.pathname === '/processes') {
      const revoked = await this.checkSessionRevokedForRequest();
      if (revoked) return Response.json({ error: '登录会话已被吊销，请重新登录。' }, { status: 401 });
      return attachProcesses(request, this.processAttachments, this.state);
    }
    if (url.pathname !== '/connect') return Response.json({ error: 'Not found' }, { status: 404 });
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return Response.json({ error: 'WebSocket upgrade required' }, { status: 426 });
    const sftpAttachToken = request.headers.get('x-sftp-attach-token');
    const sftpAttachUrl = request.headers.get('x-sftp-attach-url');
    const processAttachToken = request.headers.get('x-process-attach-token');
    const processAttachUrl = request.headers.get('x-process-attach-url');
    if (!sftpAttachToken || !ATTACH_TOKEN_PATTERN.test(sftpAttachToken)
      || !sftpAttachUrl || !isValidAttachUrl(sftpAttachUrl, sftpAttachToken, '/api/sftp', this.state.id.toString())
      || !processAttachToken || !ATTACH_TOKEN_PATTERN.test(processAttachToken)
      || !processAttachUrl || !isValidAttachUrl(processAttachUrl, processAttachToken, '/api/processes', this.state.id.toString())) {
      return Response.json({ error: 'Invalid attachment authorization' }, { status: 400 });
    }
    const ticket = request.headers.get('x-session-ticket');
    const ip = request.headers.get('x-client-ip') ?? 'unknown';
    const authorization = ticket ? await this.consumeTicket(ticket, ip, accountId) : null;
    if (!authorization) {
      return Response.json({ error: 'Invalid session ticket' }, { status: 401 });
    }
    // 记录本 DO 绑定的浏览器会话 jti / CLI 令牌 id / authRevision，供连接建立校验与后续定时吊销检查使用。
    if (authorization.jti) this.sessionJti = authorization.jti;
    if (authorization.cliTokenId) this.sessionCliTokenId = authorization.cliTokenId;
    if (authorization.authRevision !== undefined) this.sessionAuthRevision = authorization.authRevision;
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server);
    server.serializeAttachment({
      role: 'main', phase: 'waiting',
      ...(authorization.allowedMode ? { allowedMode: authorization.allowedMode } : {}),
      ...(authorization.binding ? { binding: authorization.binding } : {}),
      ...(authorization.hostId ? { hostId: authorization.hostId } : {}),
      ...(authorization.jti ? { jti: authorization.jti } : {}),
      ...(authorization.cliTokenId ? { cliTokenId: authorization.cliTokenId } : {}),
      ...(authorization.serverResolved ? { serverResolved: true } : {}),
      ...(authorization.authRevision !== undefined ? { authRevision: authorization.authRevision } : {}),
    } satisfies MainAttachment);
    this.sftpAttachments.registerToken(sftpAttachToken, sftpAttachUrl, server);
    this.processAttachments.registerToken(processAttachToken, processAttachUrl, server);
    const deadline = setTimeout(() => this.reject(server, 'Connect message timeout'), 10_000);
    this.deadlines.set(server, deadline);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const startedAt = Date.now();
    const messageStartedAt = performance.now();
    let connectHostId: string | undefined;
    let connectConfig: ReturnType<typeof parseConnectMessage> | undefined;
    let connectionTimings: ConnectionTimingTracker | undefined;
    const processSession = this.processAttachments.sessionFor(ws);
    if (processSession || isProcessWebSocket(ws, this.processAttachments)) {
      try {
        if (!processSession || ws.readyState !== WebSocket.OPEN) {
          this.processAttachments.cleanupWebSocket(ws);
          if (ws.readyState === WebSocket.OPEN) ws.close(1008, 'Process monitor is unavailable');
          return;
        }
        await processSession.handleProcessClientMessage(message);
      } catch (error) {
        try { ws.send(JSON.stringify({ type: 'process_error', message: error instanceof Error ? error.message : String(error) })); } catch { /* already closed */ }
      }
      return;
    }
    const sftpSession = this.sftpAttachments.sessionFor(ws);
    if (sftpSession || isSFTPWebSocket(ws, this.sftpAttachments)) {
      try {
        if (!sftpSession || ws.readyState !== WebSocket.OPEN) {
          this.sftpAttachments.cleanupWebSocket(ws);
          if (ws.readyState === WebSocket.OPEN) ws.close(1008, 'SFTP session is unavailable');
          return;
        }
        await sftpSession.handleSFTPClientMessage(message);
      } catch {
        this.sftpAttachments.cleanupWebSocket(ws);
        try { ws.close(1011, 'SFTP request failed'); } catch { /* already closed */ }
      }
      return;
    }
    try {
      if (ws.readyState !== WebSocket.OPEN) {
        this.cleanup(ws);
        return;
      }
      const session = this.sessions.get(ws);
      if (session) {
        await session.handleClientMessage(message);
        return;
      }
      if (this.jumpPrompts.handleMessage(ws, message)) return;
      if (this.pendingConnections.has(ws)) {
        // 只有重复的 connect 才算冲突。终端尺寸变化这类控制消息在 SSH 会话建立之前到达
        // 属于正常的时序竞争（例如进入终端触发的 ResizeObserver），忽略即可；按错误处理
        // 会把正在握手的连接一起掐断。
        if (!this.isConnectFrame(message)) return;
        throw new Error('An SSH connection is already being initialized');
      }
      if (typeof message !== 'string' || message.length > 160 * 1024) throw new Error('The first WebSocket message must be a connect JSON object');
      let decoded: unknown;
      try { decoded = JSON.parse(message); } catch { throw new Error('Invalid connect JSON'); }
      const attachment = ws.deserializeAttachment() as MainAttachment | null;
      let serverRequest: ReturnType<typeof parseServerConnectMessage> | undefined;
      let config: ReturnType<typeof parseConnectMessage> | undefined;
      if (isServerResolvedConnectFrame(decoded)) {
        // 轻量报文只允许在 /api/connect 签发的票据上使用（该入口已完成 step-up、审计与主机范围校验）。
        if (!attachment || attachment.role !== 'main' || attachment.phase !== 'waiting'
          || attachment.serverResolved !== true || !attachment.hostId) {
          throw new Error('Server-resolved connection is not authorized for this session');
        }
        serverRequest = parseServerConnectMessage(decoded);
        if (serverRequest.hostId !== undefined && serverRequest.hostId !== attachment.hostId.toLowerCase()) {
          throw new Error('The connection host does not match the session ticket');
        }
        connectHostId = attachment.hostId;
      } else {
        config = parseConnectMessage(decoded);
        connectConfig = config;
        connectHostId = attachment?.role === 'main' ? attachment.hostId : undefined;
        if (attachment?.role === 'main' && attachment.phase === 'waiting') {
          assertSessionAuthorized(config, attachment.allowedMode, attachment.binding);
        }
      }
      // 绑定会话凭据标识（首次连接由 /connect 设置；重连与直连消息路径也在此确认）。
      const boundJti = attachment?.role === 'main' && isSessionJti(attachment.jti) ? attachment.jti : null;
      const boundCliTokenId = attachment?.role === 'main' && isCliTokenId(attachment.cliTokenId)
        ? attachment.cliTokenId.toLowerCase() : null;
      const boundAuthRevision = attachment?.role === 'main' && typeof attachment.authRevision === 'number'
        && Number.isInteger(attachment.authRevision) && attachment.authRevision >= 0 ? attachment.authRevision : null;
      if (boundJti) this.sessionJti = boundJti;
      if (boundCliTokenId) this.sessionCliTokenId = boundCliTokenId;
      if (boundAuthRevision !== null) this.sessionAuthRevision = boundAuthRevision;
      // 连接建立时重新校验绑定凭据是否仍有效（对撤销后新签发的票据直接拒绝）。
      if (boundJti || boundCliTokenId) {
        const operation = boundCliTokenId ? 'cli_token' : undefined;
        let invalid: SessionBinding | null = null;
        try {
          invalid = await this.invalidSessionBinding();
        } catch (error) {
          // D1 故障时保守选择 fail-closed：拒绝建立新连接，避免向已吊销会话继续暴露凭据。
          logRevocationCheckFailure(error, operation);
          this.reject(ws, '会话状态校验失败，请重新连接。', true);
          return;
        }
        if (invalid) {
          logObservabilityEvent({
            event: 'session.revoked_connection_rejected',
            level: 'info',
            stage: 'session_revocation',
            role: 'main',
            ...(invalid === 'cli_token' ? { operation: 'cli_token' } : {}),
          });
          this.reject(ws, invalid === 'cli_token'
            ? 'CLI 令牌已失效或已撤销，请重新运行 edgessh login。'
            : '登录会话已被吊销，请重新登录。', false);
          return;
        }
      } else if (boundAuthRevision !== null) {
        // 旧版无 jti Cookie / Access 票据：Worker 跳过完整认证后仍比对 workspace authRevision。
        const accountId = await this.state.storage.get<string>('account-id');
        if (typeof accountId === 'string') {
          let revoked = false;
          try {
            revoked = await workspaceAuthRevisionRevokedInStore(this.env, accountId, boundAuthRevision);
          } catch (error) {
            logRevocationCheckFailure(error);
            this.reject(ws, '会话状态校验失败，请重新连接。', true);
            return;
          }
          if (revoked) {
            logObservabilityEvent({
              event: 'session.revoked_connection_rejected',
              level: 'info',
              stage: 'session_revocation',
              role: 'main',
            });
            this.reject(ws, '登录会话已被吊销，请重新登录。', false);
            return;
          }
        }
      }
      connectionTimings = new ConnectionTimingTracker(messageStartedAt);
      const pending: PendingConnection = { cancelled: false, closedSockets: new WeakSet(), timings: connectionTimings };
      this.pendingConnections.set(ws, pending);
      ws.serializeAttachment({
        role: 'main', phase: 'connecting',
        ...(boundJti ? { jti: boundJti } : {}),
        ...(boundCliTokenId ? { cliTokenId: boundCliTokenId } : {}),
        ...(boundAuthRevision !== null ? { authRevision: boundAuthRevision } : {}),
      } satisfies MainAttachment);
      this.clearDeadline(ws);
      if (serverRequest) {
        const accountId = await this.state.storage.get<string>('account-id');
        if (typeof accountId !== 'string' || !accountId) throw new Error('Session account is unavailable');
        config = await resolveStoredHostConnection(this.env, accountId, attachment!.hostId!, serverRequest);
        connectConfig = config;
        assertSessionAuthorized(config, attachment!.allowedMode, attachment!.binding);
      }
      await this.connectionPipeline.establish(ws, config!, pending, connectHostId);
      // 会话建立成功：若绑定会话凭据，安排定时吊销检查。
      await this.scheduleRevokeCheck();
    } catch (error) {
      const session = this.sessions.get(ws);
      const failure = classifySshError(error, undefined);
      const cancelled = failure.errorKind === 'cancelled';
      const hostId = connectHostId ?? session?.observabilityHostId;
      logObservabilityEvent({
        event: cancelled ? 'ssh.connection_cancelled' : 'ssh.connection_failed',
        level: cancelled ? 'info' : 'error',
        stage: session ? 'session_message' : 'connection_setup',
        errorKind: failure.errorKind,
        errorCode: failure.errorCode,
        retryable: failure.retryable,
        ...(hostId ? { hostId } : {}),
        ...(connectConfig ? { mode: connectConfig.mode ?? 'connect', authMethod: connectConfig.authMethod } : {}),
        durationMs: Date.now() - startedAt,
        ...(connectionTimings ? connectionTimingLogFields(connectionTimings.snapshot()) : {}),
      });
      const stage = connectionStageForError(failure.errorKind, undefined, undefined, error instanceof Error ? error.message : String(error));
      this.reject(ws, error instanceof Error ? error.message : String(error), !(error instanceof SSHAuthDefectError), {
        stage, errorKind: failure.errorKind, errorCode: failure.errorCode,
      });
    }
  }

  async webSocketClose(ws: WebSocket, code?: number): Promise<void> {
    const role = isProcessWebSocket(ws, this.processAttachments)
      ? 'process'
      : isSFTPWebSocket(ws, this.sftpAttachments) ? 'sftp' : 'main';
    if (role === 'process') this.processAttachments.cleanupWebSocket(ws);
    else if (role === 'sftp') this.sftpAttachments.cleanupWebSocket(ws);
    else this.cleanup(ws);
    // 会话关闭后：若不再有活跃连接，切换回闲置清理；否则继续吊销检查。
    await this.scheduleRevokeCheck();
    logObservabilityEvent({
      event: 'ws.closed',
      level: 'info',
      stage: 'websocket',
      role,
      ...(typeof code === 'number' ? { closeCode: code } : {}),
      closeReason: classifyWebSocketClose(code),
    });
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const role = isProcessWebSocket(ws, this.processAttachments)
      ? 'process'
      : isSFTPWebSocket(ws, this.sftpAttachments) ? 'sftp' : 'main';
    if (role === 'process') this.processAttachments.cleanupWebSocket(ws);
    else if (role === 'sftp') this.sftpAttachments.cleanupWebSocket(ws);
    else this.cleanup(ws);
    await this.scheduleRevokeCheck();
    logObservabilityEvent({
      event: 'ws.transport_error',
      level: 'warn',
      stage: 'websocket',
      role,
      errorKind: 'network',
      errorCode: 'ws_transport_error',
      retryable: true,
    });
  }

  async alarm(): Promise<void> {
    const kind = await this.state.storage.get<string>('alarm-kind');
    await this.pruneUsedTicketMarkers();
    if (kind === 'revoke-check') {
      // 有活跃连接时定期检查会话凭据是否已失效；无活跃连接时切换到空闲清理，避免空转。
      if (this.hasSessionBinding() && this.hasActiveConnections()) {
        const operation = this.sessionCliTokenId ? 'cli_token' : undefined;
        let invalid: SessionBinding | null = null;
        try {
          invalid = await this.invalidSessionBinding();
        } catch (error) {
          // D1 故障时保守选择 fail-closed：立即断开连接，避免向已吊销会话继续暴露凭据。
          logRevocationCheckFailure(error, operation);
          this.revokeActiveConnections();
          return;
        }
        if (invalid) {
          logObservabilityEvent({
            event: 'session.revoked_connection_closed',
            level: 'info',
            stage: 'session_revocation',
            role: 'main',
            ...(invalid === 'cli_token' ? { operation: 'cli_token' } : {}),
          });
          this.revokeActiveConnections();
          return;
        }
        // 仍有效：继续以固定间隔检查（有界延迟，不做每消息查询）。
        await this.state.storage.setAlarm(Date.now() + SESSION_REVOKE_CHECK_INTERVAL_MS);
        return;
      }
      await this.state.storage.put('alarm-kind', 'idle-cleanup');
      await this.state.storage.setAlarm(Date.now() + IDLE_CLEANUP_DELAY_MS);
      return;
    }
    // ticket-expiry 与 idle-cleanup：删除票据使用标记与授权元数据，对象进入空闲状态。
    await this.state.storage.delete(USED_TICKETS_KEY);
    await this.state.storage.delete(TICKET_BURNED_KEY);
    await this.state.storage.delete('account-id');
    await this.state.storage.delete('alarm-kind');
  }

  /** 清理过期的 tid 已用标记，防止已用票据记录随时间无界增长。 */
  private async pruneUsedTicketMarkers(now = Date.now()): Promise<void> {
    const storage = this.state.storage as Partial<DurableObjectStorage> | undefined;
    if (!storage || typeof storage.get !== 'function' || typeof storage.put !== 'function'
      || typeof storage.delete !== 'function') return;
    const used = await storage.get(USED_TICKETS_KEY);
    if (!used || typeof used !== 'object' || Array.isArray(used)) return;
    const kept: Record<string, number> = {};
    let changed = false;
    for (const [tid, expiresAt] of Object.entries(used as Record<string, unknown>)) {
      if (typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > now) kept[tid] = expiresAt;
      else changed = true;
    }
    if (!changed) return;
    if (Object.keys(kept).length === 0) await storage.delete(USED_TICKETS_KEY);
    else await storage.put(USED_TICKETS_KEY, kept);
  }

  /** 吊销后主动关闭全部相关 WebSocket 并终止上游 SSH 会话/通道，调用现有 cleanup。 */
  private revokeActiveConnections(): void {
    const mainSockets = [...this.sessions.keys()];
    // 覆盖连接中尚未进入 sessions 的 WebSocket（pendingConnections）。
    for (const ws of this.pendingConnections.keys()) {
      if (!mainSockets.includes(ws)) mainSockets.push(ws);
    }
    for (const ws of mainSockets) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(SESSION_REVOKED_CLOSE_CODE, 'session_revoked');
        }
      } catch { /* already closed */ }
      // 吊销属于强制终止，不应保留转发通道；force=true 直接走完整清理。
      this.cleanup(ws, true);
    }
    // 吊销后不再检查；切换到闲置清理，待对象自然回收。
    this.sessionJti = null;
    this.sessionCliTokenId = null;
    this.sessionAuthRevision = null;
    void this.state.storage.put('alarm-kind', 'idle-cleanup').then(() =>
      this.state.storage.setAlarm(Date.now() + IDLE_CLEANUP_DELAY_MS)).catch(() => undefined);
  }

  /** 是否存在活跃会话（主会话、跳板机或连接中），用于决定是否继续吊销检查。 */
  private hasActiveConnections(): boolean {
    return this.sessions.size > 0 || this.pendingConnections.size > 0 || this.jumpSessions.size > 0;
  }

  /** 本 DO 是否绑定了需要做有效性/吊销检查的会话凭据（浏览器 jti 或 CLI 令牌 id）。 */
  private hasSessionBinding(): boolean {
    return this.sessionJti !== null || this.sessionCliTokenId !== null;
  }

  /**
   * 检查本 DO 绑定的会话凭据是否已失效：浏览器会话 jti 已吊销，或 CLI 令牌已撤销/过期/
   * authRevision 变更。无绑定时返回 null。D1 不可用时抛错，由调用方按 fail-closed 处理。
   */
  private async invalidSessionBinding(): Promise<SessionBinding | null> {
    const accountId = await this.state.storage.get<string>('account-id');
    if (typeof accountId !== 'string') return null;
    if (this.sessionJti
      && await sessionRevokedInStore(
        this.env, this.sessionJti, accountId, Math.floor(Date.now() / 1000),
        this.sessionAuthRevision ?? undefined,
      )) {
      return 'browser_session';
    }
    if (this.sessionCliTokenId
      && await cliTokenRevokedInStore(this.env, this.sessionCliTokenId, accountId, Date.now())) {
      return 'cli_token';
    }
    return null;
  }

  /**
   * 辅助通道（SFTP/进程/下载）附着与请求入口的凭据检查：本 DO 绑定 jti 或 CLI 令牌 id 时点查 D1。
   * D1 故障时 fail-closed（返回已吊销），避免向已吊销会话继续暴露凭据。
   */
  private async checkSessionRevokedForRequest(): Promise<boolean> {
    if (!this.hasSessionBinding() || !this.hasActiveConnections()) return false;
    try {
      return await this.invalidSessionBinding() !== null;
    } catch (error) {
      logRevocationCheckFailure(error, this.sessionCliTokenId ? 'cli_token' : undefined);
      return true;
    }
  }

  /**
   * 按当前活动状态安排下一次 alarm：有会话凭据绑定的活跃连接时做吊销检查，
   * 否则回到闲置清理。调用点包括连接建立后、WebSocket 关闭后与首次票据消费。
   */
  private async scheduleRevokeCheck(): Promise<void> {
    // 测试中的轻量 DO 替身可能未实现完整 storage；无 storage 时跳过调度，不阻塞会话。
    const storage = this.state.storage as Partial<DurableObjectStorage> | undefined;
    if (!storage || typeof storage.put !== 'function' || typeof storage.setAlarm !== 'function') return;
    if (this.hasSessionBinding() && this.hasActiveConnections()) {
      await this.state.storage.put('alarm-kind', 'revoke-check');
      await this.state.storage.setAlarm(Date.now() + SESSION_REVOKE_CHECK_INTERVAL_MS);
    } else {
      await this.state.storage.put('alarm-kind', 'idle-cleanup');
      await this.state.storage.setAlarm(Date.now() + IDLE_CLEANUP_DELAY_MS);
    }
  }

  /**
   * 判断报文是否为连接请求，用于在握手未完成时区分「重复 connect」与「提前到达的控制消息」。
   * 无法解析的一律按非连接报文处理，交由调用方忽略。
   */
  private isConnectFrame(message: unknown): boolean {
    if (typeof message !== 'string' || message.length > 160 * 1024) return false;
    try {
      return (JSON.parse(message) as { type?: unknown } | null)?.type === 'connect';
    } catch {
      return false;
    }
  }

  /**
   * Remote MCP 的一次性 SSH 会话：不创建外部 WebSocket，复用现有连接流水线与会话状态机，
   * 执行单个 exec 或 SFTP 操作后立即清理（与 CLI 单次调用模型一致）。
   */
  private async handleMcpSession(request: Request, mode: 'exec' | 'sftp'): Promise<Response> {
    if (request.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405 });
    const accountId = request.headers.get('x-account-id');
    if (!accountId) return Response.json({ error: 'Authentication required' }, { status: 401 });
    const storedAccount = await this.state.storage.get<string>('account-id');
    if (storedAccount !== undefined && storedAccount !== accountId) {
      return Response.json({ error: 'Session owner mismatch' }, { status: 403 });
    }
    let body: Record<string, unknown>;
    try {
      const parsed = await request.json<unknown>();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid body');
      body = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    let config;
    try {
      config = parseConnectMessage(body.config);
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : 'Invalid connection configuration' }, { status: 400 });
    }
    if (config.mode !== mode) return Response.json({ error: 'Connection mode mismatch' }, { status: 400 });
    let operation: SftpOperation | undefined;
    if (mode === 'sftp') {
      const raw = body.operation;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return Response.json({ error: 'Invalid SFTP operation' }, { status: 400 });
      }
      const record = raw as Record<string, unknown>;
      const type = record.type;
      const path = record.path;
      if ((type !== 'ls' && type !== 'read' && type !== 'get' && type !== 'put')
        || typeof path !== 'string' || path.length === 0 || path.length > 4096 || path.includes('\0')) {
        return Response.json({ error: 'Invalid SFTP operation' }, { status: 400 });
      }
      if (type === 'put') {
        if (typeof record.contentBase64 !== 'string' || typeof record.overwrite !== 'boolean') {
          return Response.json({ error: 'Invalid SFTP operation' }, { status: 400 });
        }
        operation = { type, path, contentBase64: record.contentBase64, overwrite: record.overwrite };
      } else {
        operation = { type, path };
      }
    }
    const stdin = typeof body.stdin === 'string' ? body.stdin : undefined;
    if (storedAccount === undefined) await this.state.storage.put('account-id', accountId);
    const ws = new VirtualWebSocket();
    const socket = ws as unknown as WebSocket;
    const pending: PendingConnection = { cancelled: false, closedSockets: new WeakSet() };
    this.pendingConnections.set(socket, pending);
    const hostId = request.headers.get('x-host-id') ?? undefined;
    try {
      await this.connectionPipeline.establish(socket, config, pending, hostId);
      const session = this.sessions.get(socket);
      if (!session) throw new Error('SSH session was not established');
      if (mode === 'exec') {
        const result = await driveExec(ws, session, {
          timeoutMs: config.timeoutMs ?? 60_000,
          ...(stdin !== undefined ? { stdin } : {}),
        });
        return Response.json(result);
      }
      const result = await driveSftp(ws, session, operation!, { timeoutMs: config.timeoutMs ?? 600_000 });
      return Response.json(result);
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : 'SSH session failed' }, { status: 502 });
    } finally {
      this.cleanup(socket, true);
      if (storedAccount === undefined) {
        try { await this.state.storage.delete('account-id'); } catch { /* 闲置对象稍后回收 */ }
      }
    }
  }

  /**
   * 大目录后台导出任务：校验任务归属与 pending 状态后，把实际打包放到 state.waitUntil 中执行，
   * 立即返回 202，避免 Worker 请求长时间挂起；进度与终态由执行器写回 D1。
   */
  private async handleFolderExport(request: Request): Promise<Response> {
    if (request.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405 });
    const accountId = request.headers.get('x-account-id');
    if (!accountId) return Response.json({ error: 'Authentication required' }, { status: 401 });
    const storedAccount = await this.state.storage.get<string>('account-id');
    if (storedAccount !== undefined && storedAccount !== accountId) {
      return Response.json({ error: 'Session owner mismatch' }, { status: 403 });
    }
    let body: Record<string, unknown>;
    try {
      const parsed = await request.json<unknown>();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid body');
      body = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const taskId = typeof body.taskId === 'string' ? body.taskId : '';
    if (!FOLDER_EXPORT_ID_PATTERN.test(taskId)) {
      return Response.json({ error: 'Invalid export task' }, { status: 400 });
    }
    let config;
    try {
      config = parseConnectMessage(body.config);
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : 'Invalid connection configuration' }, { status: 400 });
    }
    if (config.mode !== 'sftp') return Response.json({ error: 'Connection mode mismatch' }, { status: 400 });
    const row = await this.env.DB.prepare(
      `SELECT id, account_id, host_id, path, object_key, status, max_bytes, max_files
       FROM folder_exports WHERE id = ? AND account_id = ?`,
    ).bind(taskId, accountId).first<{
      id: string; account_id: string; host_id: string; path: string; object_key: string; status: string;
      max_bytes: number; max_files: number;
    }>();
    if (!row) return Response.json({ error: 'Export task not found' }, { status: 404 });
    if (row.status !== 'pending') return Response.json({ error: 'Export task is not pending' }, { status: 409 });
    if (storedAccount === undefined) await this.state.storage.put('account-id', accountId);
    const retentionMs = folderExportLimits(this.env).retentionHours * 60 * 60 * 1000;
    const task = {
      id: row.id,
      accountId,
      hostId: row.host_id,
      path: row.path,
      objectKey: row.object_key,
      maxBytes: Number(row.max_bytes),
      maxFiles: Number(row.max_files),
      retentionMs,
    };
    const taskPromise = runFolderExportTask(this.env, this.connectionPipeline, config, task)
      .catch(() => undefined)
      .finally(async () => {
        if (storedAccount === undefined) {
          try { await this.state.storage.delete('account-id'); } catch { /* 闲置对象稍后回收 */ }
        }
      });
    const state = this.state as DurableObjectState & { waitUntil?: (promise: Promise<unknown>) => void };
    if (typeof state.waitUntil === 'function') {
      state.waitUntil(taskPromise);
      return Response.json({ accepted: true }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
    }
    await taskPromise;
    return Response.json({ accepted: true }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  }

  /**
   * 本地验签并一次性消费无状态签名票据（S17）：
   *  - 验签/过期/用途域/DO 会话 id/IP 绑定/声明校验全部在 DO 本地完成，不回调 Worker；
   *  - 首次成功消费把 tid 记录到 DO storage（带票据过期时间），重复使用同一票据一律拒绝；
   *  - 任一格式错误/无效票据同样烧掉该 DO 的票据槽位（与旧存储票据一次性语义一致），
   *    槽位与已用标记由现有 alarm（ticket-expiry / idle-cleanup / revoke-check）清理。
   */
  private async consumeTicket(ticket: string, ip: string, accountId: string): Promise<TicketAuthorization | null> {
    const now = Date.now();
    const stateId = (this.state as Partial<DurableObjectState>).id;
    const expectedSessionId = stateId && typeof stateId.toString === 'function' ? stateId.toString() : undefined;
    let verified: VerifiedSessionTicket | null = null;
    try {
      verified = await verifySessionTicket(this.env, ticket, {
        ...(expectedSessionId !== undefined ? { sessionId: expectedSessionId } : {}),
        clientIp: ip,
        now,
      });
    } catch {
      verified = null;
    }
    if (!verified || verified.accountId !== accountId) {
      await this.burnTicketSlot(now);
      return null;
    }
    const consumed = verified;
    return this.state.storage.transaction(async (tx) => {
      const storedAccount = await tx.get<string>('account-id');
      if (storedAccount !== undefined && storedAccount !== accountId) return null;
      if (await tx.get<boolean>(TICKET_BURNED_KEY)) return null;
      const usedValue = await tx.get<Record<string, number>>(USED_TICKETS_KEY);
      const used: Record<string, number> = usedValue && typeof usedValue === 'object' && !Array.isArray(usedValue)
        ? { ...usedValue } : {};
      if (Object.prototype.hasOwnProperty.call(used, consumed.ticketId)) return null;
      for (const [tid, expiresAt] of Object.entries(used)) {
        if (typeof expiresAt !== 'number' || expiresAt <= now) delete used[tid];
      }
      used[consumed.ticketId] = consumed.expiresAt;
      await tx.put(USED_TICKETS_KEY, used);
      if (storedAccount === undefined) await tx.put('account-id', accountId);
      // 有会话凭据绑定（浏览器 jti 或 CLI 令牌）时由 revoke-check 定时检查，否则仍用闲置清理。
      if (consumed.jti || consumed.cliTokenId) {
        await tx.put('alarm-kind', 'revoke-check');
        await tx.setAlarm(now + SESSION_REVOKE_CHECK_INTERVAL_MS);
      } else {
        await tx.put('alarm-kind', 'idle-cleanup');
        await tx.setAlarm(now + IDLE_CLEANUP_DELAY_MS);
      }
      return {
        accountId,
        ...(consumed.mode ? { allowedMode: consumed.mode } : {}),
        ...(consumed.binding ? { binding: consumed.binding } : {}),
        ...(consumed.hostId ? { hostId: consumed.hostId } : {}),
        ...(consumed.jti ? { jti: consumed.jti } : {}),
        ...(consumed.cliTokenId ? { cliTokenId: consumed.cliTokenId } : {}),
        ...(consumed.serverResolved ? { serverResolved: true } : {}),
        ...(consumed.authRevision !== undefined ? { authRevision: consumed.authRevision } : {}),
      } satisfies TicketAuthorization;
    });
  }

  /** 格式错误/无效票据同样一次性拒绝：烧掉该 DO 的票据槽位并安排到期清理。 */
  private async burnTicketSlot(now: number): Promise<void> {
    const storage = this.state.storage as Partial<DurableObjectStorage> | undefined;
    if (!storage || typeof storage.transaction !== 'function') return;
    try {
      await storage.transaction(async (tx) => {
        if (await tx.get<boolean>(TICKET_BURNED_KEY)) return;
        const used = await tx.get<Record<string, number>>(USED_TICKETS_KEY);
        if (used && typeof used === 'object' && !Array.isArray(used) && Object.keys(used).length > 0) return;
        await tx.put(TICKET_BURNED_KEY, true);
        await tx.put('alarm-kind', 'ticket-expiry');
        await tx.setAlarm(now + SESSION_TICKET_TTL_MS);
      });
    } catch {
      // 存储故障时仍返回 401 拒绝该次连接。
    }
  }

  private reject(
    ws: WebSocket, message: string, retryable = true,
    extras?: { stage?: string; errorKind?: string; errorCode?: string },
  ): void {
    try {
      ws.send(JSON.stringify({
        type: 'error', event: 'connection_failed', message, ...(retryable ? {} : { retryable: false }),
        ...(extras?.stage ? { stage: extras.stage } : {}),
        ...(extras?.errorKind ? { errorKind: extras.errorKind } : {}),
        ...(extras?.errorCode ? { errorCode: extras.errorCode } : {}),
      }));
    } catch { /* already closed */ }
    this.cleanup(ws);
    try { ws.close(retryable ? 1011 : 4001, 'SSH connection failed'); } catch { /* already closed */ }
  }

  private clearDeadline(ws: WebSocket): void {
    const deadline = this.deadlines.get(ws);
    if (deadline) clearTimeout(deadline);
    this.deadlines.delete(ws);
  }

  private cleanup(ws: WebSocket, force = false): void {
    const session = this.sessions.get(ws);
    if (!force && session && this.forwarding.owns(session)) {
      if (!this.retainedForwarding.has(ws)) {
        // 管理页断开不等于用户停止；短暂保留底层 SSH，允许刷新或切页后回来主动关闭。
        const expiresAt = Date.now() + FORWARD_RETENTION_MS;
        const timeout = setTimeout(() => this.cleanup(ws, true), FORWARD_RETENTION_MS);
        this.retainedForwarding.set(ws, { expiresAt, timeout });
      }
      return;
    }
    const retained = this.retainedForwarding.get(ws);
    if (retained) clearTimeout(retained.timeout);
    this.retainedForwarding.delete(ws);
    if (!session || this.forwarding.currentSession() === session) this.forwarding.clear();
    this.clearDeadline(ws);
    for (const sftpWebSocket of this.sftpAttachments.cleanupMain(ws)) {
      try { sftpWebSocket.close(1000, 'SSH session closed'); } catch { /* already closed */ }
    }
    for (const processWebSocket of this.processAttachments.cleanupMain(ws)) {
      try { processWebSocket.close(1000, 'SSH session closed'); } catch { /* already closed */ }
    }
    const pending = this.pendingConnections.get(ws);
    if (pending) {
      pending.cancelled = true;
      closePendingSocket(pending);
      this.pendingConnections.delete(ws);
    }
    this.jumpPrompts.cleanup(ws);
    // 先关闭内层会话（经 direct-tcpip 发 CHANNEL_CLOSE），再关闭跳板机连接。
    this.sessions.get(ws)?.close(true);
    this.sessions.delete(ws);
    const jumpSessions = this.jumpSessions.get(ws);
    if (jumpSessions) {
      for (let index = jumpSessions.length - 1; index >= 0; index--) jumpSessions[index].close(true);
      this.jumpSessions.delete(ws);
    }
  }

  private forwardingRetentionDeadline(session = this.forwarding.currentSession()): number | undefined {
    if (!session) return undefined;
    for (const [ws, retained] of this.retainedForwarding) {
      if (this.sessions.get(ws) === session) return retained.expiresAt;
    }
    return undefined;
  }

  private stopForwarding(): void {
    const session = this.forwarding.currentSession();
    this.forwarding.stop();
    if (!session) return;
    logObservabilityEvent({
      event: 'forward.stopped',
      level: 'info',
      stage: 'forward',
      mode: 'forward',
      hostId: session.observabilityHostId,
    });
    for (const [ws, current] of this.sessions) {
      if (current === session) this.cleanup(ws, true);
    }
  }
}
