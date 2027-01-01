import { connect } from 'cloudflare:sockets';
import {
  MAX_JUMP_HOPS,
  type Env,
  type JumpConnectionConfig,
  type SSHByteStream,
  type SSHConnectionConfig,
  type SSHSessionHooks,
} from '../types';
import { assertPublicTarget, isInternalTarget, isMeshAddress, toSocketHostname } from './security';
import { SSHSession } from './session';
import type { AuxiliaryAttachRegistry } from './attach-registry';
import type { MainAttachment } from './attachment-routes';
import { SSHAuthDefectError } from '../ssh/client';
import type { JumpPromptController } from './jump-prompts';
import { readKeychainKey } from '../accounts/keychain';
import { APIError } from '../accounts/http';
import { recordingEnabled, type RecordingContext } from '../accounts/recording';
import type { ForwardChannel } from '../forwarding/channel';
import { connectionStageForEvent } from '../shared/connection-diagnostics';
import { logObservabilityEvent } from '../observability/log';
import { recordHostCertificateObservation } from '../accounts/host-certificates';
import type { HostCertificateObservation } from '../ssh/host-certificate';
import { ConnectionTimingTracker } from '../shared/connection-timing';
import { recordAudit, requestAuditSource } from '../accounts/audit';
import type { SftpAuditEvent, SftpAuditSink } from './sftp-types';

export interface PendingConnection {
  cancelled: boolean;
  socket?: Socket;
  /** 双栈竞速期间所有在途尝试的 socket（取消/失败时一并关闭）。 */
  activeSockets?: Set<Socket>;
  closedSockets: WeakSet<Socket>;
  /** 取消时唤醒正在等待的建连竞速（由 openVerifiedAddress 注册）。 */
  onCancel?: () => void;
  /** 连接阶段计时：DNS/TCP 由流水线累加，KEX/认证/通道由各跳 SSHSession 累加。 */
  timings?: ConnectionTimingTracker;
}

export interface ConnectionPipelineHost {
  env: Env;
  state: DurableObjectState;
  sessions: Map<WebSocket, SSHSession>;
  jumpSessions: Map<WebSocket, SSHSession[]>;
  jumpPrompts: JumpPromptController;
  pendingConnections: Map<WebSocket, PendingConnection>;
  sftpAttachments: AuxiliaryAttachRegistry;
  processAttachments: AuxiliaryAttachRegistry;
}

/** 把跳板机的 direct-tcpip 通道包装成目标 SSH 的双向字节流。 */
class ChannelByteStream implements SSHByteStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  private readonly forward: ForwardChannel;

  constructor(forward: ForwardChannel) {
    this.forward = forward;
    this.readable = forward.readable;
    this.writable = new WritableStream<Uint8Array>({
      write: async (chunk) => forward.write(chunk),
    });
  }

  close(): void {
    void this.forward.close().catch(() => undefined);
  }
}

export function closePendingSocket(pending: PendingConnection, socket?: Socket): void {
  const targets = new Set<Socket>();
  if (socket) targets.add(socket);
  else {
    if (pending.socket) targets.add(pending.socket);
    for (const active of pending.activeSockets ?? []) targets.add(active);
  }
  for (const target of targets) {
    if (pending.closedSockets.has(target)) continue;
    pending.closedSockets.add(target);
    if (pending.socket === target) pending.socket = undefined;
    pending.activeSockets?.delete(target);
    try { void target.close().catch(() => undefined); } catch { /* already closed */ }
  }
  if (!socket && pending.cancelled && pending.onCancel) {
    const onCancel = pending.onCancel;
    pending.onCancel = undefined;
    onCancel();
  }
}

/**
 * SSH 连接建立流水线：凭据解析、跳板机校验与串接、SSRF 校验后的 TCP 连接及聚焦目标会话注册。
 * 所有异步步骤之间通过 `assertActive` 确认连接尝试未被取消或替换。
 */
export class ConnectionPipeline {
  private readonly host: ConnectionPipelineHost;

  constructor(host: ConnectionPipelineHost) {
    this.host = host;
  }

  async establish(ws: WebSocket, config: SSHConnectionConfig, pending: PendingConnection, hostId?: string): Promise<void> {
    const host = this.host;
    if (config.port === 25) throw new Error('Cloudflare Workers cannot connect to outbound TCP port 25');
    const jumpChain = this.jumpChain(config.jump);
    if (jumpChain.length > MAX_JUMP_HOPS) throw new Error(`Too many jump hosts (max ${MAX_JUMP_HOPS})`);
    const keychainTargets = [config, ...jumpChain];
    if (keychainTargets.some((target) => target.keychainId)) {
      const accountId = await host.state.storage.get<string>('account-id');
      // 使用票据绑定的工作区取密钥，浏览器只发送引用，不能指定其他账户。
      // 各跳凭据独立读取，并行执行以缩短首包延迟。
      await Promise.all(keychainTargets
        .filter((target) => target.keychainId)
        .map((target) => this.resolveKeychain(target, accountId!)));
      this.assertActive(ws, pending);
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
    const viaMesh = Boolean(host.env.MESH) && isMeshAddress(config.host);
    const dnsStartedAt = performance.now();
    const [targetAddresses, jumpAddresses] = await Promise.all([
      viaMesh ? Promise.resolve([config.host]) : jump ? Promise.resolve([] as string[]) : assertPublicTarget(config.host),
      jump ? assertPublicTarget(jump.host) : Promise.resolve([] as string[]),
    ]);
    pending.timings?.add('dns', performance.now() - dnsStartedAt);
    this.assertActive(ws, pending);
    this.sendStatus(ws, 'tcp_connecting', jump
      ? `Connecting to jump${jumpChain.length > 1 ? ` 1/${jumpChain.length}` : ''} ${toSocketHostname(jump.host)}:${jump.port} → ${config.host}:${config.port}`
      : `Connecting to ${toSocketHostname(config.host)}:${config.port}`);

    // Connect to the exact address that passed SSRF validation. Keeping the
    // original hostname only for host-key pinning prevents DNS rebinding.
    let socket: SSHByteStream;
    if (jump) {
      const jumpSocket = await this.openVerifiedAddress(jumpAddresses, jump.port, pending);
      this.assertActive(ws, pending, jumpSocket);
      this.sendStatus(ws, 'tcp_connected', `Jump TCP connected to ${toSocketHostname(jump.host)}:${jump.port}`, 'jump', 1);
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
            host.jumpPrompts.confirmHostKey(ws, fingerprint, keyType, expectedFingerprint, hopIndex),
          promptKeyboardInteractive: (challenge) => host.jumpPrompts.promptKeyboardInteractive(ws, challenge, hopIndex),
        };
        const jumpSession = new SSHSession(null, stream, jumpConfig, jumpHooks, {
          ...(pending.timings ? { timings: pending.timings } : {}),
        });
        jumpSessions.push(jumpSession);
        host.jumpSessions.set(ws, jumpSessions);
        await jumpSession.start();
        await jumpSession.ready;
        this.assertActive(ws, pending, jumpSocket);
        const next = jumpChain[index + 1] ?? config;
        const tunnelStartedAt = performance.now();
        const forward = await jumpSession.openForward(next.port, next.host, { openTimeoutMs: 15_000, idleTimeoutMs: 0 });
        pending.timings?.add('tcp', performance.now() - tunnelStartedAt);
        this.assertActive(ws, pending, jumpSocket);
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
      this.assertActive(ws, pending, socket as Socket);
      this.sendStatus(ws, 'tcp_connected', `TCP connected to ${toSocketHostname(config.host)}:${config.port}`);
    }
    const { jump: _jump, ...targetConfig } = config;
    let recording: RecordingContext | undefined;
    if (config.record && recordingEnabled(host.env)) {
      const accountId = await host.state.storage.get<string>('account-id');
      if (accountId) {
        recording = {
          env: host.env,
          accountId,
          ...(hostId ? { hostId } : {}),
          sessionId: host.state.id?.toString(),
          mode: config.mode === 'exec' ? 'exec' : 'terminal',
        };
      }
    }
    const waitUntil = (host.state as { waitUntil?: (promise: Promise<unknown>) => void }).waitUntil
      ? (promise: Promise<unknown>) => (host.state as { waitUntil: (promise: Promise<unknown>) => void }).waitUntil(promise)
      : undefined;
    const certificateAccountId = hostId ? await this.storedAccountId(host) : undefined;
    const onHostCertificate = this.hostCertificateObserver(host, certificateAccountId, hostId);
    const previousAttachment = ws.deserializeAttachment() as MainAttachment | null;
    const auditAccountId = certificateAccountId ?? await this.storedAccountId(host);
    const sftpAudit = this.sftpAuditSink(host, auditAccountId, previousAttachment);
    const auditSource = previousAttachment?.role === 'main' && previousAttachment.cliTokenId
      ? 'cli'
      : (host.env.AUTH_PROVIDER === 'github' || host.env.AUTH_PROVIDER === 'oidc') ? 'web' : 'access';
    const auditProcessLogs = auditAccountId
      ? (info: { pid: number; source: 'journal' | 'file'; target: string }) => {
        const summary = `host:${hostId ?? '-'};pid:${info.pid};${info.target}`.slice(0, 128);
        const task = recordAudit(host.env, auditAccountId, 'process.logs', 'process_logs', summary, auditSource)
          .then(() => undefined)
          .catch(() => undefined);
        const state = host.state as { waitUntil?: (promise: Promise<unknown>) => void } | undefined;
        if (state && typeof state.waitUntil === 'function') state.waitUntil(task);
      }
      : undefined;
    const ssh = new SSHSession(ws, socket, targetConfig, jump ? { label: 'target' } : undefined, {
      ...(hostId ? { hostId } : {}),
      ...(recording ? { recording } : {}),
      ...(waitUntil ? { waitUntil } : {}),
      ...(onHostCertificate ? { onHostCertificate } : {}),
      ...(sftpAudit ? { audit: sftpAudit } : {}),
      ...(pending.timings ? { timings: pending.timings } : {}),
      ...(auditProcessLogs ? { auditProcessLogs } : {}),
    });
    const sftpAttachUrl = host.sftpAttachments.bindSession(ws, ssh);
    if (sftpAttachUrl) ssh.setSFTPAttachUrl(sftpAttachUrl);
    const processAttachUrl = host.processAttachments.bindSession(ws, ssh);
    if (processAttachUrl) ssh.setProcessAttachUrl(processAttachUrl);
    host.sessions.set(ws, ssh);
    host.pendingConnections.delete(ws);
    pending.socket = undefined;
    ws.serializeAttachment({
      role: 'main', phase: 'connected',
      ...(previousAttachment?.role === 'main' && previousAttachment.jti ? { jti: previousAttachment.jti } : {}),
      ...(previousAttachment?.role === 'main' && previousAttachment.cliTokenId
        ? { cliTokenId: previousAttachment.cliTokenId } : {}),
    } satisfies MainAttachment);
    await ssh.start();
  }

  /**
   * 无头连接（批量 exec / runbook）：复用凭据解析、跳板机串接、SSRF 校验与 exec 通道，
   * 不注册 WebSocket/附件；返回已开始握手的 SSHSession（调用方 await session.ready）。
   */
  async establishHeadless(
    config: SSHConnectionConfig,
    accountId: string,
    hooks: SSHSessionHooks,
    options: { hostId?: string; signal?: AbortSignal } = {},
  ): Promise<SSHSession> {
    const host = this.host;
    const timingTracker = new ConnectionTimingTracker();
    const pending: PendingConnection = { cancelled: false, closedSockets: new WeakSet(), timings: timingTracker };
    const abort = (): void => {
      pending.cancelled = true;
      closePendingSocket(pending);
    };
    if (options.signal?.aborted) throw new Error('SSH connection attempt was cancelled');
    options.signal?.addEventListener('abort', abort, { once: true });
    const jumpSessions: SSHSession[] = [];
    const closeJumps = (): void => {
      for (let index = jumpSessions.length - 1; index >= 0; index--) {
        try { jumpSessions[index].close(true); } catch { /* already closed */ }
      }
      jumpSessions.length = 0;
    };
    try {
      if (config.port === 25) throw new Error('Cloudflare Workers cannot connect to outbound TCP port 25');
      const jumpChain = this.jumpChain(config.jump);
      if (jumpChain.length > MAX_JUMP_HOPS) throw new Error(`Too many jump hosts (max ${MAX_JUMP_HOPS})`);
      const keychainTargets = [config, ...jumpChain];
      if (keychainTargets.some((target) => target.keychainId)) {
        await Promise.all(keychainTargets
          .filter((target) => target.keychainId)
          .map((target) => this.resolveKeychain(target, accountId)));
        if (pending.cancelled) throw new Error('SSH connection attempt was cancelled');
      }
      const jump = jumpChain[0];
      if (jump) {
        if (!isInternalTarget(config.host)) throw new Error('Jump host requires a private internal target');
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
      const viaMesh = Boolean(host.env.MESH) && isMeshAddress(config.host);
      const dnsStartedAt = performance.now();
      const [targetAddresses, jumpAddresses] = await Promise.all([
        viaMesh ? Promise.resolve([config.host]) : jump ? Promise.resolve([] as string[]) : assertPublicTarget(config.host),
        jump ? assertPublicTarget(jump.host) : Promise.resolve([] as string[]),
      ]);
      timingTracker.add('dns', performance.now() - dnsStartedAt);
      if (pending.cancelled) throw new Error('SSH connection attempt was cancelled');
      let socket: SSHByteStream;
      if (jump) {
        const jumpSocket = await this.openVerifiedAddress(jumpAddresses, jump.port, pending);
        if (pending.cancelled) throw new Error('SSH connection attempt was cancelled');
        let stream: SSHByteStream = jumpSocket;
        for (let index = 0; index < jumpChain.length; index++) {
          const hop = jumpChain[index];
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
            hopIndex: index + 1,
            confirmHostKey: async () => false,
            promptKeyboardInteractive: async () => null,
          };
          const jumpSession = new SSHSession(null, stream, jumpConfig, jumpHooks, { timings: timingTracker });
          jumpSessions.push(jumpSession);
          await jumpSession.start();
          await jumpSession.ready;
          if (pending.cancelled) throw new Error('SSH connection attempt was cancelled');
          const next = jumpChain[index + 1] ?? config;
          const tunnelStartedAt = performance.now();
          const forward = await jumpSession.openForward(next.port, next.host, { openTimeoutMs: 15_000, idleTimeoutMs: 0 });
          timingTracker.add('tcp', performance.now() - tunnelStartedAt);
          if (pending.cancelled) throw new Error('SSH connection attempt was cancelled');
          stream = new ChannelByteStream(forward);
        }
        pending.socket = undefined;
        socket = stream;
      } else {
        socket = await this.openVerifiedAddress(targetAddresses, config.port, pending, viaMesh);
        if (pending.cancelled) throw new Error('SSH connection attempt was cancelled');
      }
      const { jump: _jump, ...targetConfig } = config;
      const targetHooks: SSHSessionHooks = {
        ...hooks,
        confirmHostKey: hooks.confirmHostKey ?? (async () => false),
        promptKeyboardInteractive: hooks.promptKeyboardInteractive ?? (async () => null),
        onClose: (info) => {
          closeJumps();
          hooks.onClose?.(info);
        },
      };
      const onHostCertificate = this.hostCertificateObserver(host, accountId, options.hostId);
      const ssh = new SSHSession(null, socket, targetConfig, targetHooks, {
        ...(options.hostId ? { hostId: options.hostId } : {}),
        ...(onHostCertificate ? { onHostCertificate } : {}),
        timings: timingTracker,
      });
      pending.socket = undefined;
      try {
        await ssh.start();
      } catch (error) {
        ssh.close(false);
        throw error;
      }
      return ssh;
    } catch (error) {
      closeJumps();
      if (pending.socket) closePendingSocket(pending);
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', abort);
    }
  }

  /**
   * 敏感 SFTP 操作审计：配合 waitUntil 保证响应结束后仍完成写入；
   * 缺少账号或 D1 绑定时静默跳过，写入失败不影响主操作（recordAudit 自身只记受控日志）。
   */
  private sftpAuditSink(
    host: ConnectionPipelineHost,
    accountId: string | undefined,
    attachment: MainAttachment | null,
  ): SftpAuditSink | undefined {
    if (!accountId || !host.env?.DB) return undefined;
    const source = requestAuditSource(
      host.env,
      attachment?.role === 'main' && attachment.cliTokenId ? {} : null,
    );
    const state = host.state as { waitUntil?: (promise: Promise<unknown>) => void } | undefined;
    return (event: SftpAuditEvent) => {
      const task = recordAudit(host.env, accountId, event.action, event.targetType, event.targetId, source)
        .catch(() => undefined);
      if (state && typeof state.waitUntil === 'function') state.waitUntil(task);
      else void task;
    };
  }

  private async storedAccountId(host: ConnectionPipelineHost): Promise<string | undefined> {
    try {
      const storage = host.state?.storage as { get?: (key: string) => Promise<unknown> } | undefined;
      if (!storage || typeof storage.get !== 'function') return undefined;
      const value = await storage.get('account-id');
      return typeof value === 'string' && value ? value : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 构造主机证书观测落库回调：尽力而为 + waitUntil 保活，任何读取/写入失败只记录
   * 不含主机的结构化日志，绝不影响连接建立。缺少账号/主机标识时不采集。
   */
  private hostCertificateObserver(
    host: ConnectionPipelineHost, accountId: string | undefined, hostId: string | undefined,
  ): ((observation: HostCertificateObservation) => Promise<void>) | undefined {
    if (!accountId || !hostId || !host.env?.DB) return undefined;
    return (observation) => {
      const task = recordHostCertificateObservation(host.env, accountId, hostId, observation)
        .then(() => undefined)
        .catch(() => {
          logObservabilityEvent({
            event: 'host_certificate.observe_failed',
            level: 'warn',
            stage: 'host_certificate',
            errorKind: 'storage',
            errorCode: 'write_failed',
            retryable: true,
            hostId,
          });
        });
      const state = host.state as { waitUntil?: (promise: Promise<unknown>) => void } | undefined;
      if (state && typeof state.waitUntil === 'function') state.waitUntil(task);
      return task;
    };
  }

  private jumpChain(jump?: JumpConnectionConfig): JumpConnectionConfig[] {
    const chain: JumpConnectionConfig[] = [];
    for (let hop = jump; hop; hop = hop.jump) chain.push(hop);
    return chain;
  }

  private async resolveKeychain(
    config: { keychainId?: string; privateKey?: string; certificate?: string; keyPassphrase?: string },
    accountId: string,
  ): Promise<void> {
    if (!config.keychainId) return;
    try {
      const entry = await readKeychainKey(this.host.env, accountId, config.keychainId);
      config.privateKey = entry.privateKey;
      // 密钥链里存的口令与证书作为缺省值，连接消息里显式带的值优先。
      if (!config.keyPassphrase && entry.passphrase) config.keyPassphrase = entry.passphrase;
      if (!config.certificate && entry.certificate) config.certificate = entry.certificate;
    } catch (error) {
      if (error instanceof APIError && error.status === 404) throw new SSHAuthDefectError('密钥不存在，请重新选择密钥链。');
      throw new Error('密钥链读取失败，请稍后重试。');
    }
  }

  private sendStatus(ws: WebSocket, event: string, message: string, hop?: 'jump' | 'target', hopIndex?: number): void {
    const stage = connectionStageForEvent(event);
    try {
      ws.send(JSON.stringify({
        type: 'status', event, message, ...(stage ? { stage } : {}),
        ...(hop ? { hop } : {}), ...(hopIndex ? { hopIndex } : {}),
      }));
    } catch { /* already closed */ }
  }

  private connectTimeout(): number {
    const configured = Number(this.host.env.CONNECT_TIMEOUT_MS ?? 10_000);
    return Number.isFinite(configured) ? Math.min(30_000, Math.max(2_000, Math.floor(configured))) : 10_000;
  }

  /** Happy Eyeballs 错峰延迟：首地址未连通时启动下一地址前的等待时间。 */
  private connectStagger(): number {
    const configured = Number(this.host.env.CONNECT_STAGGER_MS ?? 250);
    return Number.isFinite(configured) ? Math.min(2_000, Math.max(0, Math.floor(configured))) : 250;
  }

  private async openVerifiedAddress(addresses: string[], port: number, pending: PendingConnection, viaMesh = false): Promise<Socket> {
    const startedAt = performance.now();
    try {
      return await this.openVerifiedAddressImpl(addresses, port, pending, viaMesh);
    } finally {
      pending.timings?.add('tcp', performance.now() - startedAt);
    }
  }

  private async openVerifiedAddressImpl(addresses: string[], port: number, pending: PendingConnection, viaMesh: boolean): Promise<Socket> {
    if (addresses.length === 0) throw new Error('No verified target address is available');
    if (pending.cancelled) throw new Error('SSH connection attempt was cancelled');
    const timeoutMs = this.connectTimeout();
    const staggerMs = this.connectStagger();
    const activeSockets = pending.activeSockets ?? (pending.activeSockets = new Set<Socket>());
    return await new Promise<Socket>((resolve, reject) => {
      interface Attempt { abandoned: boolean; socket?: Socket }
      let settled = false;
      let nextIndex = 0;
      let inFlight = 0;
      let lastError: unknown = new Error('No verified target address is available');
      let staggerTimer: ReturnType<typeof setTimeout> | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const previousOnCancel = pending.onCancel;
      const attempts: Attempt[] = [];

      const finish = (outcome: { socket: Socket } | { error: unknown }): void => {
        if (settled) return;
        settled = true;
        if (staggerTimer) { clearTimeout(staggerTimer); staggerTimer = undefined; }
        if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = undefined; }
        pending.onCancel = previousOnCancel;
        for (const attempt of attempts) attempt.abandoned = true;
        if ('socket' in outcome) {
          for (const socket of [...activeSockets]) {
            if (socket !== outcome.socket) closePendingSocket(pending, socket);
          }
          activeSockets.delete(outcome.socket);
          pending.socket = outcome.socket;
          resolve(outcome.socket);
          return;
        }
        for (const socket of [...activeSockets]) closePendingSocket(pending, socket);
        activeSockets.clear();
        for (const attempt of attempts) if (attempt.socket) closePendingSocket(pending, attempt.socket);
        if (pending.socket) closePendingSocket(pending);
        reject(outcome.error);
      };

      const finishCancelled = (): void => finish({ error: new Error('SSH connection attempt was cancelled') });

      const scheduleNext = (delay: number): void => {
        if (settled || staggerTimer || nextIndex >= addresses.length) return;
        staggerTimer = setTimeout(() => {
          staggerTimer = undefined;
          if (settled) return;
          if (pending.cancelled) { finishCancelled(); return; }
          launch();
          scheduleNext(staggerMs);
        }, delay);
      };

      const runAttempt = async (attempt: Attempt, address: string): Promise<void> => {
        try {
          if (attempt.abandoned || settled) return;
          let socket: Socket;
          if (viaMesh) {
            socket = await this.host.env.MESH!.connect(`${address}:${port}`);
            if (attempt.abandoned || settled) { closePendingSocket(pending, socket); return; }
          } else {
            socket = connect({ hostname: toSocketHostname(address), port }, { secureTransport: 'off', allowHalfOpen: false });
          }
          attempt.socket = socket;
          activeSockets.add(socket);
          if (!viaMesh) await socket.opened;
          if (pending.cancelled) {
            closePendingSocket(pending, socket);
            finishCancelled();
            return;
          }
          if (attempt.abandoned || settled) {
            closePendingSocket(pending, socket);
            return;
          }
          finish({ socket });
        } catch (error) {
          if (attempt.socket) closePendingSocket(pending, attempt.socket);
          if (attempt.abandoned || settled) return;
          if (pending.cancelled) { finishCancelled(); return; }
          lastError = error;
          inFlight -= 1;
          if (inFlight > 0) return;
          if (nextIndex < addresses.length) {
            if (staggerTimer) { clearTimeout(staggerTimer); staggerTimer = undefined; }
            launch();
            scheduleNext(staggerMs);
            return;
          }
          finish({ error: lastError });
        }
      };

      const launch = (): void => {
        if (settled || nextIndex >= addresses.length) return;
        if (pending.cancelled) { finishCancelled(); return; }
        const address = addresses[nextIndex++];
        const attempt: Attempt = { abandoned: false };
        attempts.push(attempt);
        inFlight += 1;
        void runAttempt(attempt, address);
      };

      pending.onCancel = finishCancelled;
      deadlineTimer = setTimeout(() => {
        finish({ error: new Error('TCP connection timed out') });
      }, timeoutMs);
      launch();
      scheduleNext(staggerMs);
    });
  }

  private assertActive(ws: WebSocket, pending: PendingConnection, socket?: Socket): void {
    if (!pending.cancelled && this.host.pendingConnections.get(ws) === pending && ws.readyState === WebSocket.OPEN) return;
    if (socket) closePendingSocket(pending, socket);
    throw new Error('SSH connection attempt was cancelled');
  }
}
