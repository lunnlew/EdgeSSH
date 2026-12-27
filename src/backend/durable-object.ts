import { connect } from 'cloudflare:sockets';
import { MAX_JUMP_HOPS, parseConnectMessage, type Env, type JumpConnectionConfig, type SSHByteStream, type SSHConnectionConfig, type SSHSessionHooks } from '../types';
import { assertPublicTarget, isInternalTarget, isMeshAddress, toSocketHostname } from './security';
import { createTicket, verifyTicket } from './security';
import { SSHSession } from './session';
import { DOWNLOAD_REQUEST_ID_PATTERN, downloadContentDisposition } from './download-response';
import { SSHAuthDefectError } from '../ssh/client';
import { SSHAuth } from '../ssh/auth';
import { parseKeyboardInteractiveResponse, type KeyboardInteractiveChallenge } from '../ssh/auth-password';
import { readKeychainKey } from '../accounts/keychain';
import { APIError } from '../accounts/http';
import { ForwardingState } from '../forwarding/state';
import { ForwardChannel } from '../forwarding/channel';
import { FORWARD_RETENTION_MS, previewError } from '../forwarding/security';

interface MainAttachment { role: 'main'; phase: 'waiting' | 'connecting' | 'connected' }
interface SFTPAttachment { role: 'sftp'; phase: 'connected' }
interface ProcessAttachment { role: 'process'; phase: 'connected' }
type Attachment = MainAttachment | SFTPAttachment | ProcessAttachment;
interface StoredTicket { secret: number[]; expiresAt: number; ip: string }
interface PendingConnection {
  cancelled: boolean;
  socket?: Socket;
  closedSockets: WeakSet<Socket>;
}
interface AttachToken {
  mainWebSocket: WebSocket;
  attachUrl: string;
  session?: SSHSession;
}
const TICKET_STORAGE_KEY = 'session-ticket';
const ATTACH_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
interface RetainedForwarding { expiresAt: number; timeout: ReturnType<typeof setTimeout> }
interface PendingJumpHostKey {
  fingerprint: string;
  timeout: ReturnType<typeof setTimeout>;
  resolve: (accepted: boolean) => void;
}
interface PendingJumpAuthPrompt {
  id: string;
  promptCount: number;
  timeout: ReturnType<typeof setTimeout>;
  resolve: (responses: string[] | null) => void;
}
const AUTH_PROMPT_TIMEOUT_MS = 5 * 60_000;

/** 把跳板机的 direct-tcpip 通道包装成目标 SSH 的双向字节流。 */
class ChannelByteStream implements SSHByteStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;

  constructor(private readonly forward: ForwardChannel) {
    this.readable = forward.readable;
    this.writable = new WritableStream<Uint8Array>({
      write: async (chunk) => forward.write(chunk),
    });
  }

  close(): void {
    void this.forward.close().catch(() => undefined);
  }
}

export class SSHSessionDO implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private readonly sessions = new Map<WebSocket, SSHSession>();
  private readonly jumpSessions = new Map<WebSocket, SSHSession[]>();
  private readonly pendingJumpHostKeys = new Map<WebSocket, PendingJumpHostKey>();
  private readonly pendingJumpAuthPrompts = new Map<WebSocket, PendingJumpAuthPrompt>();
  private nextJumpAuthPromptId = 0;
  private readonly forwarding = new ForwardingState();
  private readonly pendingConnections = new Map<WebSocket, PendingConnection>();
  private readonly deadlines = new Map<WebSocket, ReturnType<typeof setTimeout>>();
  private readonly sftpAttachTokens = new Map<string, AttachToken>();
  private readonly sftpTokenByMainWebSocket = new Map<WebSocket, string>();
  private readonly sftpSessions = new Map<WebSocket, SSHSession>();
  private readonly sftpOwners = new Map<WebSocket, WebSocket>();
  private readonly sftpWebSocketsByMain = new Map<WebSocket, Set<WebSocket>>();
  private readonly processAttachTokens = new Map<string, AttachToken>();
  private readonly processTokenByMainWebSocket = new Map<WebSocket, string>();
  private readonly processSessions = new Map<WebSocket, SSHSession>();
  private readonly processOwners = new Map<WebSocket, WebSocket>();
  private readonly processWebSocketsByMain = new Map<WebSocket, Set<WebSocket>>();
  private readonly retainedForwarding = new Map<WebSocket, RetainedForwarding>();

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    for (const ws of state.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as Attachment | null;
      if (attachment?.role === 'sftp' || attachment?.role === 'process') {
        try { ws.close(1012, 'Worker session restarted; reconnect required'); } catch { /* already closed */ }
      } else if (attachment?.phase === 'connected') {
        try { ws.close(1012, 'Worker session restarted; reconnect required'); } catch { /* already closed */ }
      } else {
        try { ws.close(1008, 'Session state expired'); } catch { /* already closed */ }
      }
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
    if (url.pathname === '/ticket' && request.method === 'POST') {
      const ip = request.headers.get('x-client-ip') ?? 'unknown';
      if (!/^[0-9a-f:.]{2,64}$|^local$|^unknown$/i.test(ip)) return Response.json({ error: 'Invalid client address' }, { status: 400 });
      const secret = crypto.getRandomValues(new Uint8Array(32));
      const created = await createTicket(secret, ip);
      const stored = await this.state.storage.transaction(async (tx) => {
        if (await tx.get(TICKET_STORAGE_KEY)) return false;
        await tx.put(TICKET_STORAGE_KEY, { secret: Array.from(secret), expiresAt: created.expiresAt, ip } satisfies StoredTicket);
        await tx.put('account-id', accountId);
        await tx.setAlarm(created.expiresAt);
        return true;
      });
      secret.fill(0);
      return stored ? Response.json(created) : Response.json({ error: 'Ticket already created' }, { status: 409 });
    }
    // 主通道和辅助通道均绑定签发票据的账户，持有别人的 URL 也不能附着会话。
    if (await this.state.storage.get('account-id') !== accountId) {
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
    if (url.pathname === '/sftp') return this.attachSFTP(request);
    if (url.pathname === '/sftp-download') return this.downloadSFTP(request);
    if (url.pathname === '/processes') return this.attachProcesses(request);
    if (url.pathname !== '/connect') return Response.json({ error: 'Not found' }, { status: 404 });
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return Response.json({ error: 'WebSocket upgrade required' }, { status: 426 });
    const sftpAttachToken = request.headers.get('x-sftp-attach-token');
    const sftpAttachUrl = request.headers.get('x-sftp-attach-url');
    const processAttachToken = request.headers.get('x-process-attach-token');
    const processAttachUrl = request.headers.get('x-process-attach-url');
    if (!sftpAttachToken || !ATTACH_TOKEN_PATTERN.test(sftpAttachToken)
      || !sftpAttachUrl || !this.isValidAttachUrl(sftpAttachUrl, sftpAttachToken, '/api/sftp')
      || !processAttachToken || !ATTACH_TOKEN_PATTERN.test(processAttachToken)
      || !processAttachUrl || !this.isValidAttachUrl(processAttachUrl, processAttachToken, '/api/processes')) {
      return Response.json({ error: 'Invalid attachment authorization' }, { status: 400 });
    }
    const ticket = request.headers.get('x-session-ticket');
    const ip = request.headers.get('x-client-ip') ?? 'unknown';
    if (!ticket || !await this.consumeTicket(ticket, ip)) {
      return Response.json({ error: 'Invalid session ticket' }, { status: 401 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ role: 'main', phase: 'waiting' } satisfies MainAttachment);
    this.registerSFTPAttachToken(sftpAttachToken, sftpAttachUrl, server);
    this.registerProcessAttachToken(processAttachToken, processAttachUrl, server);
    const deadline = setTimeout(() => this.reject(server, 'Connect message timeout'), 10_000);
    this.deadlines.set(server, deadline);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const processSession = this.processSessions.get(ws);
    if (processSession || this.isProcessWebSocket(ws)) {
      try {
        if (!processSession || ws.readyState !== WebSocket.OPEN) {
          this.cleanupProcessWebSocket(ws);
          if (ws.readyState === WebSocket.OPEN) ws.close(1008, 'Process monitor is unavailable');
          return;
        }
        await processSession.handleProcessClientMessage(message);
      } catch (error) {
        try { ws.send(JSON.stringify({ type: 'process_error', message: error instanceof Error ? error.message : String(error) })); } catch { /* already closed */ }
      }
      return;
    }
    const sftpSession = this.sftpSessions.get(ws);
    if (sftpSession || this.isSFTPWebSocket(ws)) {
      try {
        if (!sftpSession || ws.readyState !== WebSocket.OPEN) {
          this.cleanupSFTPWebSocket(ws);
          if (ws.readyState === WebSocket.OPEN) ws.close(1008, 'SFTP session is unavailable');
          return;
        }
        await sftpSession.handleSFTPClientMessage(message);
      } catch {
        this.cleanupSFTPWebSocket(ws);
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
      const jumpPrompt = this.pendingJumpAuthPrompts.get(ws);
      if (jumpPrompt) {
        if (typeof message !== 'string' || message.length > 160 * 1024) throw new Error('Invalid SSH authentication response');
        let answer: unknown;
        try { answer = JSON.parse(message); } catch { throw new Error('Invalid SSH authentication response'); }
        if (answer && typeof answer === 'object' && (answer as { type?: unknown }).type === 'ping') {
          try { ws.send(JSON.stringify({ type: 'pong' })); } catch { /* already closed */ }
          return;
        }
        const responses = parseKeyboardInteractiveResponse(answer, jumpPrompt.id, jumpPrompt.promptCount);
        this.pendingJumpAuthPrompts.delete(ws);
        clearTimeout(jumpPrompt.timeout);
        jumpPrompt.resolve(responses);
        return;
      }
      const jumpKey = this.pendingJumpHostKeys.get(ws);
      if (jumpKey) {
        if (typeof message !== 'string' || message.length > 4096) throw new Error('Invalid host key decision');
        let decision: unknown;
        try { decision = JSON.parse(message); } catch { throw new Error('Invalid host key decision'); }
        const value = decision as { type?: unknown; accept?: unknown; fingerprint?: unknown } | null;
        if (!value || value.type !== 'host_key_decision' || typeof value.accept !== 'boolean'
          || value.fingerprint !== jumpKey.fingerprint) throw new Error('Invalid host key decision');
        this.pendingJumpHostKeys.delete(ws);
        clearTimeout(jumpKey.timeout);
        jumpKey.resolve(value.accept);
        return;
      }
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
      const config = parseConnectMessage(decoded);
      const pending: PendingConnection = { cancelled: false, closedSockets: new WeakSet() };
      this.pendingConnections.set(ws, pending);
      ws.serializeAttachment({ role: 'main', phase: 'connecting' } satisfies MainAttachment);
      this.clearDeadline(ws);
      if (config.port === 25) throw new Error('Cloudflare Workers cannot connect to outbound TCP port 25');
      const jumpChain = this.jumpChain(config.jump);
      if (jumpChain.length > MAX_JUMP_HOPS) throw new Error(`Too many jump hosts (max ${MAX_JUMP_HOPS})`);
      const keychainTargets = [config, ...jumpChain];
      if (keychainTargets.some((target) => target.keychainId)) {
        const accountId = await this.state.storage.get<string>('account-id');
        // 使用票据绑定的工作区取密钥，浏览器只发送引用，不能指定其他账户。
        // 各跳凭据独立读取，并行执行以缩短首包延迟。
        await Promise.all(keychainTargets
          .filter((target) => target.keychainId)
          .map((target) => this.resolveKeychain(target, accountId!)));
        this.assertConnectionActive(ws, pending);
      }
      const jump = jumpChain[0];
      if (jump) {
        if (!isInternalTarget(config.host)) throw new Error('Jump host requires a private internal target');
        if (config.port === 25) throw new Error('Cloudflare Workers cannot connect to outbound TCP port 25');
        for (let index = 0; index < jumpChain.length; index++) {
          const hop = jumpChain[index];
          if (hop.port === 25) throw new Error('Cloudflare Workers cannot connect to outbound TCP port 25');
          if (index === 0) {
            if (isInternalTarget(hop.host) || isMeshAddress(hop.host)) throw new Error('The first jump host must be a public address');
          } else if (!isInternalTarget(hop.host) || isMeshAddress(hop.host)) {
            throw new Error('Nested jump hosts must be private internal targets');
          }
        }
      }
      const viaMesh = Boolean(this.env.MESH) && isMeshAddress(config.host);
      const [targetAddresses, jumpAddresses] = await Promise.all([
        viaMesh ? Promise.resolve([config.host]) : jump ? Promise.resolve([] as string[]) : assertPublicTarget(config.host),
        jump ? assertPublicTarget(jump.host) : Promise.resolve([] as string[]),
      ]);
      this.assertConnectionActive(ws, pending);
      this.sendStatus(ws, 'tcp_connecting', jump
        ? `Connecting to jump${jumpChain.length > 1 ? ` 1/${jumpChain.length}` : ''} ${toSocketHostname(jump.host)}:${jump.port} → ${config.host}:${config.port}`
        : `Connecting to ${toSocketHostname(config.host)}:${config.port}`);

      // Connect to the exact address that passed SSRF validation. Keeping the
      // original hostname only for host-key pinning prevents DNS rebinding.
      let socket: SSHByteStream;
      if (jump) {
        const jumpSocket = await this.openVerifiedAddress(jumpAddresses, jump.port, pending);
        this.assertConnectionActive(ws, pending, jumpSocket);
        const jumpSessions: SSHSession[] = [];
        let stream: SSHByteStream = jumpSocket;
        for (let index = 0; index < jumpChain.length; index++) {
          const hop = jumpChain[index];
          const hopIndex = index + 1;
          const jumpConfig: SSHConnectionConfig = {
            type: 'connect', host: hop.host, port: hop.port,
            username: hop.username, authMethod: hop.authMethod,
            ...(hop.password !== undefined ? { password: hop.password } : {}),
            ...(hop.privateKey !== undefined ? { privateKey: hop.privateKey } : {}),
            ...(hop.certificate !== undefined ? { certificate: hop.certificate } : {}),
            ...(hop.keyPassphrase !== undefined ? { keyPassphrase: hop.keyPassphrase } : {}),
            expectedFingerprint: hop.expectedFingerprint,
            ...(hop.hostCaKey !== undefined ? { hostCaKey: hop.hostCaKey } : {}),
            cols: 120, rows: 40, term: 'xterm-256color', mode: 'forward',
          };
          const jumpHooks: SSHSessionHooks = {
            label: 'jump',
            hopIndex,
            status: (event, message) => this.sendStatus(ws, event, message, 'jump', hopIndex),
            confirmHostKey: (fingerprint, keyType, expectedFingerprint) =>
              this.confirmJumpHostKey(ws, fingerprint, keyType, expectedFingerprint, hopIndex),
            promptKeyboardInteractive: (challenge) => this.promptJumpKeyboardInteractive(ws, challenge, hopIndex),
          };
          const jumpSession = new SSHSession(null, stream, jumpConfig, jumpHooks);
          jumpSessions.push(jumpSession);
          this.jumpSessions.set(ws, jumpSessions);
          await jumpSession.start();
          await jumpSession.ready;
          this.assertConnectionActive(ws, pending, jumpSocket);
          const next = jumpChain[index + 1] ?? config;
          const forward = await jumpSession.openForward(next.port, next.host, { openTimeoutMs: 15_000, idleTimeoutMs: 0 });
          this.assertConnectionActive(ws, pending, jumpSocket);
          this.sendStatus(ws, 'forward_opened',
            jumpChain.length > 1
              ? `Jump ${hopIndex}/${jumpChain.length} tunnel opened to ${next.host}:${next.port}`
              : `Jump tunnel opened to ${next.host}:${next.port}`,
            'jump', hopIndex);
          stream = new ChannelByteStream(forward);
        }
        pending.socket = undefined;
        socket = stream;
      } else {
        socket = await this.openVerifiedAddress(targetAddresses, config.port, pending, viaMesh);
        this.assertConnectionActive(ws, pending, socket as Socket);
      }
      const { jump: _jump, ...targetConfig } = config;
      const ssh = new SSHSession(ws, socket, targetConfig, jump ? { label: 'target' } : undefined);
      const token = this.sftpTokenByMainWebSocket.get(ws);
      const sftpAttach = token ? this.sftpAttachTokens.get(token) : undefined;
      if (sftpAttach) {
        sftpAttach.session = ssh;
        ssh.setSFTPAttachUrl(sftpAttach.attachUrl);
      }
      const processToken = this.processTokenByMainWebSocket.get(ws);
      const processAttach = processToken ? this.processAttachTokens.get(processToken) : undefined;
      if (processAttach) {
        processAttach.session = ssh;
        ssh.setProcessAttachUrl(processAttach.attachUrl);
      }
      this.sessions.set(ws, ssh);
      this.pendingConnections.delete(ws);
      pending.socket = undefined;
      ws.serializeAttachment({ role: 'main', phase: 'connected' } satisfies MainAttachment);
      await ssh.start();
    } catch (error) {
      this.reject(ws, error instanceof Error ? error.message : String(error), !(error instanceof SSHAuthDefectError));
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    if (this.isProcessWebSocket(ws)) this.cleanupProcessWebSocket(ws);
    else if (this.isSFTPWebSocket(ws)) this.cleanupSFTPWebSocket(ws);
    else this.cleanup(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    if (this.isProcessWebSocket(ws)) this.cleanupProcessWebSocket(ws);
    else if (this.isSFTPWebSocket(ws)) this.cleanupSFTPWebSocket(ws);
    else this.cleanup(ws);
  }

  async alarm(): Promise<void> {
    await this.state.storage.delete(TICKET_STORAGE_KEY);
    await this.state.storage.delete('account-id');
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

  private async resolveKeychain(
    config: { keychainId?: string; privateKey?: string; certificate?: string; keyPassphrase?: string },
    accountId: string,
  ): Promise<void> {
    if (!config.keychainId) return;
    try {
      const entry = await readKeychainKey(this.env, accountId, config.keychainId);
      config.privateKey = entry.privateKey;
      // 密钥链里存的口令与证书作为缺省值，连接消息里显式带的值优先。
      if (!config.keyPassphrase && entry.passphrase) config.keyPassphrase = entry.passphrase;
      if (!config.certificate && entry.certificate) config.certificate = entry.certificate;
    } catch (error) {
      if (error instanceof APIError && error.status === 404) throw new SSHAuthDefectError('密钥不存在，请重新选择密钥链。');
      throw new Error('密钥链读取失败，请稍后重试。');
    }
  }

  private jumpChain(jump?: JumpConnectionConfig): JumpConnectionConfig[] {
    const chain: JumpConnectionConfig[] = [];
    for (let hop = jump; hop; hop = hop.jump) chain.push(hop);
    return chain;
  }

  private sendStatus(ws: WebSocket, event: string, message: string, hop?: 'jump' | 'target', hopIndex?: number): void {
    try { ws.send(JSON.stringify({ type: 'status', event, message, ...(hop ? { hop } : {}), ...(hopIndex ? { hopIndex } : {}) })); } catch { /* already closed */ }
  }

  private confirmJumpHostKey(
    ws: WebSocket,
    fingerprint: string,
    keyType: string,
    expectedFingerprint?: string,
    hopIndex = 1,
  ): Promise<boolean> {
    if (this.pendingJumpHostKeys.has(ws)) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const finish = (accepted: boolean): void => {
        const current = this.pendingJumpHostKeys.get(ws);
        if (current?.fingerprint === fingerprint) {
          clearTimeout(current.timeout);
          this.pendingJumpHostKeys.delete(ws);
        }
        resolve(accepted);
      };
      const timeout = setTimeout(() => finish(false), 30_000);
      this.pendingJumpHostKeys.set(ws, { fingerprint, timeout, resolve: finish });
      try {
        ws.send(JSON.stringify({ type: 'host_key', fingerprint, keyType, trusted: false, expectedFingerprint, hop: 'jump', hopIndex }));
      } catch {
        finish(false);
      }
    });
  }

  private promptJumpKeyboardInteractive(
    ws: WebSocket,
    challenge: KeyboardInteractiveChallenge,
    hopIndex = 1,
  ): Promise<string[] | null> {
    if (this.pendingJumpAuthPrompts.has(ws)) return Promise.resolve(null);
    return new Promise<string[] | null>((resolve) => {
      const id = `jump-${++this.nextJumpAuthPromptId}`;
      const finish = (responses: string[] | null): void => {
        const current = this.pendingJumpAuthPrompts.get(ws);
        if (current?.id === id) {
          clearTimeout(current.timeout);
          this.pendingJumpAuthPrompts.delete(ws);
        }
        resolve(responses);
      };
      const timeout = setTimeout(() => finish(null), AUTH_PROMPT_TIMEOUT_MS);
      this.pendingJumpAuthPrompts.set(ws, { id, promptCount: challenge.prompts.length, timeout, resolve: finish });
      try {
        ws.send(JSON.stringify({
          type: 'auth_prompt',
          id,
          name: challenge.name,
          instruction: challenge.instruction,
          prompts: challenge.prompts.map((prompt) => ({ text: prompt.text, echo: prompt.echo })),
          hop: 'jump',
          hopIndex,
        }));
      } catch {
        finish(null);
      }
    });
  }

  private connectTimeout(): number {
    const configured = Number(this.env.CONNECT_TIMEOUT_MS ?? 10_000);
    return Number.isFinite(configured) ? Math.min(30_000, Math.max(2_000, Math.floor(configured))) : 10_000;
  }

  private async consumeTicket(ticket: string, ip: string): Promise<boolean> {
    return this.state.storage.transaction(async (tx) => {
      const stored = await tx.get<StoredTicket>(TICKET_STORAGE_KEY);
      if (!stored) return false;
      // A presented ticket is one-shot even when malformed, which closes the
      // replay race without retaining authorization material after an attempt.
      await tx.delete(TICKET_STORAGE_KEY);
      await tx.deleteAlarm();
      // 清理最终闲置对象的授权元数据；活跃连接不依赖此定时器继续传输。
      await tx.setAlarm(Date.now() + 7 * 86400_000);
      // 不校验 stored.ip !== ip：反代/CDN（如腾讯云 EdgeOne）多节点回源会让
      // CF-Connecting-IP 在签发与使用两次请求间不一致，导致 ticket 误判失效
      // （概率性 "WebSocket 传输错误"）。详见 verifyTicket 注释。stored.ip 保留用于审计。
      if (stored.expiresAt < Date.now() || stored.secret.length !== 32) return false;
      const secret = new Uint8Array(stored.secret);
      try {
        return await verifyTicket(secret, ticket, ip);
      } finally {
        secret.fill(0);
      }
    });
  }

  /** 浏览器原生下载：校验附着令牌与账号后，把 SFTP 读取流直接作为 HTTP 响应返回。 */
  private async downloadSFTP(request: Request): Promise<Response> {
    if (request.method !== 'GET') return Response.json({ error: 'Method not allowed' }, { status: 405 });
    const token = request.headers.get('x-sftp-attach-token');
    if (!token || !ATTACH_TOKEN_PATTERN.test(token)) {
      return Response.json({ error: 'Invalid SFTP attachment token' }, { status: 401 });
    }
    const attach = this.sftpAttachTokens.get(token);
    if (!attach || attach.mainWebSocket.readyState !== WebSocket.OPEN) {
      if (attach) this.deleteSFTPAttachToken(token, attach);
      return Response.json({ error: 'Invalid SFTP attachment token' }, { status: 401 });
    }
    if (!attach.session) return Response.json({ error: 'SSH session is still initializing' }, { status: 409 });
    const url = new URL(request.url);
    const path = url.searchParams.get('path') ?? '';
    const requestId = url.searchParams.get('requestId') ?? '';
    const kind = url.searchParams.get('kind');
    if (!path || !DOWNLOAD_REQUEST_ID_PATTERN.test(requestId) || (kind !== 'file' && kind !== 'folder')) {
      return Response.json({ error: 'Invalid download request' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    }
    try {
      const download = await attach.session.openDownloadStream(requestId, kind, path);
      const headers = new Headers({
        'Content-Type': kind === 'folder' ? 'application/zip' : 'application/octet-stream',
        'Content-Disposition': downloadContentDisposition(download.filename),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (download.size !== null) headers.set('Content-Length', String(download.size));
      return new Response(download.stream, { status: 200, headers });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : 'Download failed' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      );
    }
  }

  private attachSFTP(request: Request): Response {
    if (request.method !== 'GET') return Response.json({ error: 'Method not allowed' }, { status: 405 });
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'WebSocket upgrade required' }, { status: 426 });
    }
    const token = request.headers.get('x-sftp-attach-token');
    if (!token || !ATTACH_TOKEN_PATTERN.test(token)) {
      return Response.json({ error: 'Invalid SFTP attachment token' }, { status: 401 });
    }
    const attach = this.sftpAttachTokens.get(token);
    if (!attach || attach.mainWebSocket.readyState !== WebSocket.OPEN) {
      if (attach) this.deleteSFTPAttachToken(token, attach);
      return Response.json({ error: 'Invalid SFTP attachment token' }, { status: 401 });
    }
    if (!attach.session) return Response.json({ error: 'SSH session is still initializing' }, { status: 409 });

    // Keep the token valid after attach so the client can auto-reconnect
    // the file manager after a transient connection drop (e.g. code 1006).
    // It is deleted in cleanup() when the main SSH session closes.
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ role: 'sftp', phase: 'connected' } satisfies SFTPAttachment);
    this.sftpSessions.set(server, attach.session);
    this.sftpOwners.set(server, attach.mainWebSocket);
    const sockets = this.sftpWebSocketsByMain.get(attach.mainWebSocket) ?? new Set<WebSocket>();
    sockets.add(server);
    this.sftpWebSocketsByMain.set(attach.mainWebSocket, sockets);
    try {
      attach.session.attachSFTPWebSocket(server);
    } catch (error) {
      this.cleanupSFTPWebSocket(server);
      try { server.close(1011, 'Unable to attach SFTP channel'); } catch { /* already closed */ }
      console.error('Unable to attach SFTP WebSocket', error instanceof Error ? error.message : String(error));
      return Response.json({ error: 'Unable to attach SFTP channel' }, { status: 500 });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  private attachProcesses(request: Request): Response {
    if (request.method !== 'GET') return Response.json({ error: 'Method not allowed' }, { status: 405 });
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'WebSocket upgrade required' }, { status: 426 });
    }
    const token = request.headers.get('x-process-attach-token');
    if (!token || !ATTACH_TOKEN_PATTERN.test(token)) {
      return Response.json({ error: 'Invalid process attachment token' }, { status: 401 });
    }
    const attach = this.processAttachTokens.get(token);
    if (!attach || attach.mainWebSocket.readyState !== WebSocket.OPEN) {
      if (attach) this.deleteProcessAttachToken(token, attach);
      return Response.json({ error: 'Invalid process attachment token' }, { status: 401 });
    }
    if (!attach.session) return Response.json({ error: 'SSH session is still initializing' }, { status: 409 });
    // Keep the token valid after attach so the client can auto-reconnect the process monitor.
    // It is deleted in cleanup() when the main SSH session closes.
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ role: 'process', phase: 'connected' } satisfies ProcessAttachment);
    this.processSessions.set(server, attach.session);
    this.processOwners.set(server, attach.mainWebSocket);
    const sockets = this.processWebSocketsByMain.get(attach.mainWebSocket) ?? new Set<WebSocket>();
    sockets.add(server);
    this.processWebSocketsByMain.set(attach.mainWebSocket, sockets);
    attach.session.attachProcessWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  private registerSFTPAttachToken(token: string, attachUrl: string, mainWebSocket: WebSocket): void {
    // The SFTP token intentionally lives for the lifetime of the main SSH
    // session (it is removed in cleanup() when that session closes). This
    // lets the client re-attach the file manager after a transient drop
    // (e.g. WebSocket code 1006) instead of being locked out by a one-time
    // token. The SSH session setup still gates attach on attach.session
    // being ready.
    const attach: AttachToken = {
      mainWebSocket,
      attachUrl,
    };
    this.sftpAttachTokens.set(token, attach);
    this.sftpTokenByMainWebSocket.set(mainWebSocket, token);
  }

  private registerProcessAttachToken(token: string, attachUrl: string, mainWebSocket: WebSocket): void {
    // The process-monitor token intentionally lives for the lifetime of the main SSH
    // session (it is removed in cleanup() when that session closes). This lets the client
    // re-attach the process monitor after a transient drop instead of being locked out by a
    // one-time token. The SSH session setup still gates attach on attach.session being ready.
    const attach: AttachToken = {
      mainWebSocket,
      attachUrl,
    };
    this.processAttachTokens.set(token, attach);
    this.processTokenByMainWebSocket.set(mainWebSocket, token);
  }

  private deleteProcessAttachToken(token: string, expected?: AttachToken): void {
    const attach = this.processAttachTokens.get(token);
    if (!attach || (expected && attach !== expected)) return;
    this.processAttachTokens.delete(token);
    if (this.processTokenByMainWebSocket.get(attach.mainWebSocket) === token) {
      this.processTokenByMainWebSocket.delete(attach.mainWebSocket);
    }
  }

  private deleteSFTPAttachToken(token: string, expected?: AttachToken): void {
    const attach = this.sftpAttachTokens.get(token);
    if (!attach || (expected && attach !== expected)) return;
    this.sftpAttachTokens.delete(token);
    if (this.sftpTokenByMainWebSocket.get(attach.mainWebSocket) === token) {
      this.sftpTokenByMainWebSocket.delete(attach.mainWebSocket);
    }
  }

  private isValidAttachUrl(value: string, token: string, pathname: '/api/sftp' | '/api/processes'): boolean {
    if (value.length > 2048) return false;
    try {
      const url = new URL(value, 'https://session.invalid');
      return value.startsWith(`${pathname}?`)
        && url.origin === 'https://session.invalid'
        && url.pathname === pathname
        && !url.hash
        && url.searchParams.get('token') === token
        && url.searchParams.get('session') === this.state.id.toString();
    } catch {
      return false;
    }
  }

  private async openVerifiedAddress(addresses: string[], port: number, pending: PendingConnection, viaMesh = false): Promise<Socket> {
    let lastError: unknown = new Error('No verified target address is available');
    for (const address of addresses) {
      if (pending.cancelled) throw new Error('SSH connection attempt was cancelled');
      if (viaMesh) {
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        try {
          const socket = await Promise.race([
            this.env.MESH!.connect(`${address}:${port}`),
            new Promise<never>((_, reject) => { timeoutId = setTimeout(() => reject(new Error('TCP connection timed out')), this.connectTimeout()); }),
          ]);
          pending.socket = socket;
          if (pending.cancelled) throw new Error('SSH connection attempt was cancelled');
          return socket;
        } catch (error) {
          lastError = error;
          this.closePendingSocket(pending);
          if (pending.cancelled) throw error;
        } finally {
          if (timeoutId) clearTimeout(timeoutId);
        }
        continue;
      }
      const socket = connect({ hostname: toSocketHostname(address), port }, { secureTransport: 'off', allowHalfOpen: false });
      pending.socket = socket;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          socket.opened,
          new Promise<never>((_, reject) => { timeoutId = setTimeout(() => reject(new Error('TCP connection timed out')), this.connectTimeout()); }),
        ]);
        if (pending.cancelled) throw new Error('SSH connection attempt was cancelled');
        return socket;
      } catch (error) {
        lastError = error;
        this.closePendingSocket(pending, socket);
        if (pending.cancelled) throw error;
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    }
    throw lastError;
  }

  private reject(ws: WebSocket, message: string, retryable = true): void {
    try { ws.send(JSON.stringify({ type: 'error', event: 'connection_failed', message, ...(retryable ? {} : { retryable: false }) })); } catch { /* already closed */ }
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
    const token = this.sftpTokenByMainWebSocket.get(ws);
    if (token) this.deleteSFTPAttachToken(token);
    const processToken = this.processTokenByMainWebSocket.get(ws);
    if (processToken) this.deleteProcessAttachToken(processToken);
    const sftpWebSockets = this.sftpWebSocketsByMain.get(ws);
    if (sftpWebSockets) {
      for (const sftpWebSocket of [...sftpWebSockets]) {
        this.cleanupSFTPWebSocket(sftpWebSocket);
        try { sftpWebSocket.close(1000, 'SSH session closed'); } catch { /* already closed */ }
      }
      this.sftpWebSocketsByMain.delete(ws);
    }
    const processWebSockets = this.processWebSocketsByMain.get(ws);
    if (processWebSockets) {
      for (const processWebSocket of [...processWebSockets]) {
        this.cleanupProcessWebSocket(processWebSocket);
        try { processWebSocket.close(1000, 'SSH session closed'); } catch { /* already closed */ }
      }
      this.processWebSocketsByMain.delete(ws);
    }
    const pending = this.pendingConnections.get(ws);
    if (pending) {
      pending.cancelled = true;
      this.closePendingSocket(pending);
      this.pendingConnections.delete(ws);
    }
    const pendingJumpKey = this.pendingJumpHostKeys.get(ws);
    if (pendingJumpKey) {
      clearTimeout(pendingJumpKey.timeout);
      this.pendingJumpHostKeys.delete(ws);
      pendingJumpKey.resolve(false);
    }
    const pendingJumpAuth = this.pendingJumpAuthPrompts.get(ws);
    if (pendingJumpAuth) {
      clearTimeout(pendingJumpAuth.timeout);
      this.pendingJumpAuthPrompts.delete(ws);
      pendingJumpAuth.resolve(null);
    }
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
    for (const [ws, current] of this.sessions) {
      if (current === session) this.cleanup(ws, true);
    }
  }

  private cleanupSFTPWebSocket(ws: WebSocket): void {
    const session = this.sftpSessions.get(ws);
    if (!session) return;
    this.sftpSessions.delete(ws);
    try { session.detachSFTPWebSocket(ws); } catch { /* session is already closed */ }
    const mainWebSocket = this.sftpOwners.get(ws);
    this.sftpOwners.delete(ws);
    if (!mainWebSocket) return;
    const sockets = this.sftpWebSocketsByMain.get(mainWebSocket);
    sockets?.delete(ws);
    if (sockets?.size === 0) this.sftpWebSocketsByMain.delete(mainWebSocket);
  }

  private isSFTPWebSocket(ws: WebSocket): boolean {
    if (this.sftpSessions.has(ws)) return true;
    const attachment = ws.deserializeAttachment() as Attachment | null;
    return attachment?.role === 'sftp';
  }

  private cleanupProcessWebSocket(ws: WebSocket): void {
    const session = this.processSessions.get(ws);
    if (!session) return;
    this.processSessions.delete(ws);
    try { session.detachProcessWebSocket(ws); } catch { /* session is already closed */ }
    const mainWebSocket = this.processOwners.get(ws);
    this.processOwners.delete(ws);
    if (!mainWebSocket) return;
    const sockets = this.processWebSocketsByMain.get(mainWebSocket);
    sockets?.delete(ws);
    if (sockets?.size === 0) this.processWebSocketsByMain.delete(mainWebSocket);
  }

  private isProcessWebSocket(ws: WebSocket): boolean {
    if (this.processSessions.has(ws)) return true;
    const attachment = ws.deserializeAttachment() as Attachment | null;
    return attachment?.role === 'process';
  }

  private assertConnectionActive(ws: WebSocket, pending: PendingConnection, socket?: Socket): void {
    if (!pending.cancelled && this.pendingConnections.get(ws) === pending && ws.readyState === WebSocket.OPEN) return;
    if (socket) this.closePendingSocket(pending, socket);
    throw new Error('SSH connection attempt was cancelled');
  }

  private closePendingSocket(pending: PendingConnection, socket = pending.socket): void {
    if (!socket || pending.closedSockets.has(socket)) return;
    pending.closedSockets.add(socket);
    if (pending.socket === socket) pending.socket = undefined;
    try { void socket.close().catch(() => undefined); } catch { /* already closed */ }
  }
}
