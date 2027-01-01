import {
  type SSHConnectionConfig,
  type SSHByteStream,
  type SSHSessionHooks,
} from '../types';
import {
  SSHAuthDefectError,
  SSHClient,
  SSHKeyExchangeError,
  type SSHHostKeyNotice,
} from '../ssh/client';
import {
  parseKeyboardInteractiveResponse,
  type KeyboardInteractiveChallenge,
} from '../ssh/auth-password';
import { SSHChannel } from '../ssh/channel';
import { SftpController } from './sftp-controller';
import type { DownloadStreamResult } from './sftp-download';
import type { FolderExportOptions, FolderExportStream } from './sftp-download-read';
import { ProcessController } from './process-controller';
import { base64Bytes } from '../ssh/utils';
import { SystemProbeController } from './system-probe-controller';
import { TerminalInputQueue } from './input-queue';
import { ForwardChannel, type ForwardChannelOptions } from '../forwarding/channel';
import { ForwardBridge } from './forward-bridge';
import { SSH_OPEN_UNKNOWN_CHANNEL_TYPE } from '../types';
import { ChannelMessageDispatcher, type PendingChannelRequest, type SessionPhase } from './channel-dispatch';
import { DEFAULT_EXEC_OUTPUT_BYTES, DEFAULT_EXEC_STDIN_BYTES, formatExecByteLimit } from '../exec-limits';
import { logObservabilityEvent } from '../observability/log';
import { classifySshError, sshFailureStage, type ErrorClassification } from '../observability/classify';
import { connectionStageForError, connectionStageForEvent } from '../shared/connection-diagnostics';
import { SessionRecorder, type RecordingContext } from '../accounts/recording';
import type { HostCertificateObservation } from '../ssh/host-certificate';
import type { SftpAuditSink } from './sftp-types';
import {
  ConnectionTimingTracker, connectionTimingLogFields, type ConnectionTimings,
} from '../shared/connection-timing';

const LOCAL_WINDOW_THRESHOLD = 512 * 1024;
const AUTH_PROMPT_TIMEOUT_MS = 5 * 60_000;
// Workers Free 的 DO duration 按活跃会话全时长计费；交互终端无输入且无输出 30 分钟后自动断开，
// 避免浏览器标签页长期挂着耗尽 13,000 GB-s/天配额。心跳 ping 不算活动。
const INTERACTIVE_IDLE_TIMEOUT_MS = 30 * 60_000;

export class SSHSession {
  private readonly encoder = new TextEncoder();
  private readonly shellChannel = new SSHChannel();
  private readonly channels = new Map<number, SSHChannel>([[0, this.shellChannel]]);
  private readonly forwards = new Map<number, ForwardChannel>();
  private readonly config: SSHConnectionConfig;
  private readonly hostIdInput: string;
  readonly recorder?: SessionRecorder;
  private readonly waitUntil?: (promise: Promise<unknown>) => void;
  private readonly onHostCertificate?: (observation: HostCertificateObservation) => void | Promise<void>;
  private readonly startedAt = Date.now();
  private readonly timings: ConnectionTimingTracker;
  private readonly sessionStartedAt: number;
  private kexRecorded = false;
  private authRecorded = false;
  private channelRecorded = false;
  private authStartedAt: number | undefined;
  private authCompletedAt: number | undefined;
  private failureClassification: ErrorClassification | undefined;
  private readonly ws: WebSocket | null;
  private readonly socket: SSHByteStream;
  private readonly hooks?: SSHSessionHooks;
  private readonly client: SSHClient;
  private readonly sftp: SftpController;
  private readonly process: ProcessController;
  readonly ready: Promise<void>;
  private settleReady?: () => void;
  private rejectReady?: (error: Error) => void;
  private readySettled = false;
  private state: SessionPhase = 'pending';
  private pendingAuthPrompt: {
    id: string;
    promptCount: number;
    timeout: ReturnType<typeof setTimeout>;
    resolve: (responses: string[] | null) => void;
  } | null = null;
  private nextAuthPromptId = 0;
  private pendingAgentSign: {
    id: string;
    timeout: ReturnType<typeof setTimeout>;
    resolve: (signature: string) => void;
    reject: (error: Error) => void;
  } | null = null;
  private nextAgentSignId = 0;
  private pendingChannelRequests: PendingChannelRequest[] = [];
  private nextChannelID = 1;
  private readonly systemProbe: SystemProbeController;
  private readonly inputFlow: TerminalInputQueue;
  private readonly forwardBridge: ForwardBridge;
  private readonly channelDispatcher: ChannelMessageDispatcher;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private keepalivePending = 0;
  private shellTimer: ReturnType<typeof setTimeout> | null = null;
  private lifetimeTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastActivityAt = Date.now();
  /** 仅用于测试调整空闲阈值；生产为 30 分钟。 */
  interactiveIdleTimeoutMs = INTERACTIVE_IDLE_TIMEOUT_MS;
  private execExitCode: number | null = null;
  private execSignal: string | null = null;
  private execOutputBytes = 0;
  private execOutputAcknowledged = 0;
  private pendingHostConfirmation: { fingerprint: string; resolve: (accepted: boolean) => void } | null = null;

  constructor(
    ws: WebSocket | null, socket: SSHByteStream, config: SSHConnectionConfig, hooks?: SSHSessionHooks,
    options?: {
      hostId?: string;
      recording?: RecordingContext;
      waitUntil?: (promise: Promise<unknown>) => void;
      onHostCertificate?: (observation: HostCertificateObservation) => void | Promise<void>;
      /** 敏感 SFTP 操作审计回调（由 Durable Object 注入环境与账号）。 */
      audit?: SftpAuditSink;
      /** 连接阶段计时跟踪器；未传入时仅为本会话创建本地计时。 */
      timings?: ConnectionTimingTracker;
      /** 进程日志跟随审计钩子（仅摘要，不含日志内容）。 */
      auditProcessLogs?: (info: { pid: number; source: 'journal' | 'file'; target: string }) => void;
    },
  ) {
    this.ws = ws;
    this.socket = socket;
    this.config = config;
    this.hostIdInput = options?.hostId ?? config.host;
    this.hooks = hooks;
    this.waitUntil = options?.waitUntil;
    this.onHostCertificate = options?.onHostCertificate;
    this.timings = options?.timings ?? new ConnectionTimingTracker();
    this.sessionStartedAt = performance.now();
    this.recorder = config.record && options?.recording ? new SessionRecorder(options.recording) : undefined;
    this.ready = new Promise<void>((resolve, reject) => {
      this.settleReady = resolve;
      this.rejectReady = reject;
    });
    void this.ready.catch(() => undefined);
    this.sftp = new SftpController({
      isClosed: () => this.state === 'closed',
      isReady: () => this.state === 'ready',
      allocateChannelID: () => this.nextChannelID++,
      registerChannel: (id, channel) => { this.channels.set(id, channel); },
      unregisterChannel: (id) => { this.channels.delete(id); },
      sendEncrypted: (payload) => this.client.sendEncrypted(payload),
      sendChannelData: (channel, chunk) => this.client.sendChannelData(channel, chunk),
      closeAuxiliaryChannel: (channel) => this.client.closeAuxiliaryChannel(channel),
      hostId: () => this.hostIdInput,
      ...(options?.audit ? { audit: options.audit } : {}),
    });
    this.process = new ProcessController({
      isClosed: () => this.state === 'closed',
      isReady: () => this.state === 'ready',
      allocateChannelID: () => this.nextChannelID++,
      registerChannel: (id, channel) => { this.channels.set(id, channel); },
      unregisterChannel: (id) => { this.channels.delete(id); },
      sendEncrypted: (payload) => this.client.sendEncrypted(payload),
      closeAuxiliaryChannel: (channel) => this.client.closeAuxiliaryChannel(channel),
      ...(options?.auditProcessLogs ? { auditProcessLogs: options.auditProcessLogs } : {}),
    });
    this.client = new SSHClient(socket, config, {
      status: (event, message) => this.status(event, message),
      notifyHostKey: (notice) => this.notifyHostKey(notice),
      confirmHostKey: (fingerprint, keyType, expectedFingerprint, publicKey) => this.confirmHostKey(fingerprint, keyType, expectedFingerprint, publicKey),
      promptKeyboardInteractive: (challenge) => this.promptKeyboardInteractive(challenge),
      requestAgentSignature: (algorithm, dataToSign) => this.requestAgentSignature(algorithm, dataToSign),
      authenticated: () => this.handleAuthenticated(),
      channelMessage: (type, payload) => this.handleChannel(type, payload),
      keepaliveReply: () => { this.keepalivePending = 0; },
      observeHostCertificate: (observation) => this.handleHostCertificate(observation),
      remoteClosed: (event, message) => {
        this.status(event, message);
        this.close(true, 1000, 'remote_closed');
      },
    });
    this.systemProbe = new SystemProbeController({
      isReady: () => this.state === 'ready',
      allocateChannelID: () => this.nextChannelID++,
      registerChannel: (id, channel) => { this.channels.set(id, channel); },
      unregisterChannel: (id) => { this.channels.delete(id); },
      sendEncrypted: (payload) => this.client.sendEncrypted(payload),
      closeAuxiliaryChannel: (channel) => this.client.closeAuxiliaryChannel(channel),
      sendSystemInfo: (system) => this.sendJson({ type: 'system_info', system }),
    });
    this.inputFlow = new TerminalInputQueue({
      isReady: () => this.state === 'ready',
      isExecStdin: () => this.config.mode === 'exec' && Boolean(this.config.stdin),
      execStdinLimitBytes: () => this.config.maxStdinBytes ?? DEFAULT_EXEC_STDIN_BYTES,
      shellChannel: () => this.shellChannel,
      sendChannelData: (channel, chunk) => this.client.sendChannelData(channel, chunk),
      sendEncrypted: (payload) => this.client.sendEncrypted(payload),
      reportExecInputFlushed: (bytes) => this.sendJson({ type: 'exec_input_ack', bytes }),
    });
    this.forwardBridge = new ForwardBridge({
      isReady: () => this.state === 'ready' && this.config.mode === 'forward',
      openForward: (port, host, options) => this.openForward(port, host, options),
      canSend: () => this.ws?.readyState === WebSocket.OPEN,
      hostId: () => this.hostIdInput,
      sendJson: (value) => this.sendJson(value),
      sendBinary: (frame) => {
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(frame as Uint8Array<ArrayBuffer>);
      },
      sendEncrypted: (payload) => this.client.sendEncrypted(payload),
      sendChannelData: (channel, chunk) => this.client.sendChannelData(channel, chunk),
      sendGlobalRequest: (payload) => this.client.sendGlobalRequest(payload),
      registerForward: (id, channel) => { this.forwards.set(id, channel); },
      unregisterForward: (id) => { this.forwards.delete(id); },
    });
    this.channelDispatcher = new ChannelMessageDispatcher({
      forwards: this.forwards,
      channels: this.channels,
      shellChannel: this.shellChannel,
      config: this.config,
      client: this.client,
      systemProbe: this.systemProbe,
      process: this.process,
      sftp: this.sftp,
      inputFlow: this.inputFlow,
      state: () => this.state,
      setState: (state) => { this.state = state; },
      queuePendingChannelRequests: (requests) => { this.pendingChannelRequests = [...requests]; },
      takePendingChannelRequest: () => this.pendingChannelRequests.shift() ?? null,
      armShellTimer: () => { this.shellTimer = setTimeout(() => this.markReady(), 3000); },
      markReady: () => this.markReady(),
      markExecReady: () => this.markExecReady(),
      sendExecOutput: (output, stderr) => this.sendExecOutput(output, stderr),
      sendRaw: (output) => this.sendRaw(output),
      sendJson: (value) => this.sendJson(value),
      status: (event, message) => this.status(event, message),
      close: () => this.close(true),
      execExitCode: () => this.execExitCode,
      execSignal: () => this.execSignal,
      setExecExitCode: (exitCode) => { this.execExitCode = exitCode; },
      setExecSignal: (signal) => { this.execSignal = signal; },
      execResult: () => this.hooks?.execResult?.({ exitCode: this.execExitCode, signal: this.execSignal }),
      autoAckExecOutput: () => this.hooks?.autoAckExecOutput === true,
      adjustLocalWindow: (channel) => this.adjustLocalWindow(channel),
      handleServerChannelOpen: (payload) => this.handleServerChannelOpen(payload),
    });
  }

  /** 转发 KEX 观测到的主机证书摘要；任何失败只吞掉，不得影响连接或会话。 */
  private handleHostCertificate(observation: HostCertificateObservation): void {
    if (!this.onHostCertificate) return;
    try {
      const result = this.onHostCertificate(observation);
      if (result && typeof result.then === 'function') void result.catch(() => undefined);
    } catch {
      // 观测失败不影响 SSH 会话。
    }
  }

  private logContext(): { hostId: string; mode: string; authMethod: string; role: string } {
    return {
      hostId: this.hostIdInput,
      mode: this.config.mode ?? 'connect',
      authMethod: this.config.authMethod,
      role: this.hooks?.label ?? 'target',
    };
  }

  private recordKexComplete(now = performance.now()): void {
    if (this.kexRecorded) return;
    this.kexRecorded = true;
    this.timings.add('kex', now - this.sessionStartedAt);
    this.authStartedAt = now;
  }

  private recordAuthComplete(now = performance.now()): void {
    if (this.authRecorded) return;
    this.recordKexComplete(now);
    this.authRecorded = true;
    this.authCompletedAt = now;
    this.timings.add('auth', now - (this.authStartedAt ?? now));
  }

  private recordChannelReady(now = performance.now()): void {
    if (this.channelRecorded) return;
    this.channelRecorded = true;
    this.recordAuthComplete(now);
    this.timings.add('channel', now - (this.authCompletedAt ?? now));
  }

  private connectionTimings(): ConnectionTimings {
    return this.timings.snapshot();
  }

  private markTransportReady(): void {
    if (this.readySettled) return;
    this.readySettled = true;
    const now = performance.now();
    this.recordChannelReady(now);
    const negotiated = this.client.negotiated();
    const timings = this.connectionTimings();
    logObservabilityEvent({
      event: 'ssh.connection_ready',
      level: 'info',
      stage: 'ready',
      phase: 'authenticated',
      ...this.logContext(),
      durationMs: Date.now() - this.startedAt,
      ...connectionTimingLogFields(timings),
      ...(negotiated.kex ? { kex: negotiated.kex } : {}),
      ...(negotiated.hostKeyAlgorithm ? { hostKeyAlgorithm: negotiated.hostKeyAlgorithm } : {}),
      cipherC2S: negotiated.cipherC2S,
      cipherS2C: negotiated.cipherS2C,
      macC2S: negotiated.macC2S,
      macS2C: negotiated.macS2C,
    });
    this.settleReady?.();
  }

  private failReady(error: Error): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.rejectReady?.(error);
  }

  async start(): Promise<void> {
    if (this.config.timeoutMs) this.lifetimeTimer = setTimeout(() => this.fail(new Error('CLI session timed out'), 'session_timeout'), this.config.timeoutMs);
    this.status('version_exchange', 'Exchanging SSH protocol versions');
    await this.client.sendVersion();
    void this.readLoop();
  }

  isForwardReady(): boolean { return this.config.mode === 'forward' && this.state === 'ready'; }

  /** 仅供可观测性日志使用的主机标识（输出前会哈希）。 */
  get observabilityHostId(): string { return this.hostIdInput; }

  async openForward(port: number, host = '127.0.0.1', options?: ForwardChannelOptions): Promise<ForwardChannel> {
    if (!this.isForwardReady()) throw new Error('Forwarding SSH connection is not ready');
    if (this.forwards.size >= 24) throw new Error('Too many forwarding requests');
    const id = this.nextChannelID++;
    const forward = new ForwardChannel({
      send: (payload) => this.client.sendEncrypted(payload),
      data: (channel, chunk) => this.client.sendChannelData(channel, chunk),
      remove: () => { this.forwards.delete(id); },
    }, options);
    this.forwards.set(id, forward);
    try {
      // 常规端口转发只开放所选主机的回环服务；跳板机模式由 DO 校验后传入私网目标。
      await this.client.sendEncrypted(forward.channel.buildOpenDirectTCPIP(id, host, port));
      await forward.opened;
      return forward;
    } catch (error) {
      forward.abort(new Error('Unable to open forwarding channel'));
      throw error;
    }
  }

  async handleClientMessage(message: string | ArrayBuffer): Promise<void> {
    if (this.state === 'closed') return;
    if (message instanceof ArrayBuffer) {
      if (this.config.mode === 'exec' && this.config.stdin) {
        if (this.state !== 'ready') throw new Error('Exec session is not ready');
        this.inputFlow.acceptExecBinary(new Uint8Array(message));
        return;
      }
      if (this.config.mode === 'forward') {
        await this.forwardBridge.handleBinary(new Uint8Array(message));
        return;
      }
      if (this.config.mode) throw new Error('Terminal input is disabled for this session');
      this.inputFlow.acceptTerminalBinary(new Uint8Array(message));
      return;
    }

    let frame: unknown;
    try { frame = JSON.parse(message); } catch { throw new Error('Invalid WebSocket control JSON'); }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Invalid WebSocket control message');
    const value = frame as Record<string, unknown>;
    if (value.type === 'auth_response') {
      const pending = this.pendingAuthPrompt;
      if (!pending) throw new Error('Unexpected SSH authentication response');
      const responses = parseKeyboardInteractiveResponse(value, pending.id, pending.promptCount);
      this.settleAuthPrompt(responses);
      return;
    }
    if (value.type === 'host_key_decision') {
      const pending = this.pendingHostConfirmation;
      if (!pending || typeof value.accept !== 'boolean' || value.fingerprint !== pending.fingerprint) throw new Error('Invalid host key decision');
      this.pendingHostConfirmation = null;
      pending.resolve(value.accept);
      return;
    }
    if (value.type === 'agent_sign_response') {
      const pending = this.pendingAgentSign;
      if (!pending || value.id !== pending.id) throw new Error('Invalid SSH agent signature response');
      this.pendingAgentSign = null;
      clearTimeout(pending.timeout);
      if (value.error !== undefined) {
        pending.reject(new SSHAuthDefectError(typeof value.error === 'string' && value.error ? value.error.slice(0, 512) : 'SSH agent signing failed'));
        return;
      }
      if (typeof value.signature !== 'string' || value.signature.length === 0 || value.signature.length > 44 * 1024
        || value.signature.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.signature)) {
        pending.reject(new SSHAuthDefectError('Invalid SSH agent signature'));
        return;
      }
      let decodedLength = 0;
      try { decodedLength = atob(value.signature).length; } catch { decodedLength = 0; }
      if (decodedLength < 10 || decodedLength > 32 * 1024) {
        pending.reject(new SSHAuthDefectError('Invalid SSH agent signature'));
        return;
      }
      pending.resolve(value.signature);
      return;
    }
    if (value.type === 'ping') {
      this.sendJson({ type: 'pong' });
      return;
    }
    if (value.type === 'exec_eof') {
      if (this.config.mode !== 'exec' || !this.config.stdin) throw new Error('Exec stdin is disabled for this session');
      if (this.state !== 'ready') throw new Error('Exec session is not ready');
      this.inputFlow.requestExecEof();
      return;
    }
    if (value.type === 'exec_output_ack') {
      if (this.config.mode !== 'exec') throw new Error('Exec output acknowledgement is only valid for exec sessions');
      if (this.state !== 'ready') throw new Error('Exec session is not ready');
      const bytes = value.bytes;
      if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < this.execOutputAcknowledged || bytes > this.execOutputBytes) {
        throw new Error('Invalid exec output acknowledgement');
      }
      const delta = bytes - this.execOutputAcknowledged;
      if (delta === 0) return;
      const amount = this.shellChannel.takeAcknowledgedWindowAdjustment(delta);
      this.execOutputAcknowledged = bytes;
      await this.client.sendEncrypted(this.shellChannel.buildWindowAdjust(amount));
      return;
    }
    if (this.config.mode === 'forward' && await this.forwardBridge.handleMessage(value)) return;
    if (this.config.mode) throw new Error('Terminal input is disabled for this session');
    const resize = value.type === 'resize'
      ? [value.cols, value.rows]
      : Array.isArray(value.resize) ? value.resize : null;
    if (resize) {
      this.touchActivity();
      await this.resize(resize[0], resize[1]);
      return;
    }
    if (value.type === 'input' || (value.type === undefined && typeof value.data === 'string')) {
      if (typeof value.data !== 'string' || value.data.length > 256 * 1024) throw new Error('Invalid terminal input');
      this.touchActivity();
      this.inputFlow.queueInput(this.encoder.encode(value.data));
      return;
    }
    throw new Error('Unsupported WebSocket message');
  }

  close(normal = false, failureCode = 1011, reason?: string): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    // 录制收尾（刷新剩余分片 + 写入元数据）可能涉及加密/R2/D1 异步操作；关闭路径不阻塞断开，
    // 在 DO 中通过 waitUntil 保证请求结束后仍完成落盘。
    if (this.recorder) {
      const finalize = this.recorder.finalize().catch(() => undefined);
      if (this.waitUntil) this.waitUntil(finalize);
      else void finalize;
    }
    const closeReason = reason ?? this.failureClassification?.errorCode ?? (normal ? 'session_closed' : 'connection_failed');
    logObservabilityEvent({
      event: 'ssh.session_closed',
      level: normal && !this.failureClassification ? 'info' : 'error',
      stage: 'closed',
      phase: 'closed',
      closeReason,
      closeCode: normal ? 1000 : failureCode,
      ...(this.failureClassification ? {
        errorKind: this.failureClassification.errorKind,
        errorCode: this.failureClassification.errorCode,
        retryable: this.failureClassification.retryable,
      } : {}),
      ...this.logContext(),
      durationMs: Date.now() - this.startedAt,
    });
    this.client.close();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.failReady(new Error('SSH session closed'));
    if (this.pendingAgentSign) {
      clearTimeout(this.pendingAgentSign.timeout);
      const pending = this.pendingAgentSign;
      this.pendingAgentSign = null;
      pending.reject(new SSHAuthDefectError('SSH session closed'));
    }
    for (const forward of this.forwards.values()) forward.abort(new Error('SSH session closed'));
    this.forwards.clear();
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (this.shellTimer) clearTimeout(this.shellTimer);
    if (this.lifetimeTimer) clearTimeout(this.lifetimeTimer);
    this.lifetimeTimer = null;
    this.keepaliveTimer = null;
    this.shellTimer = null;
    this.pendingChannelRequests = [];
    this.inputFlow.reset();
    this.forwardBridge.dispose();
    this.sftp.shutdown(normal);
    this.process.shutdown(normal);
    this.systemProbe.dispose();
    this.channels.clear();
    this.pendingHostConfirmation?.resolve(false);
    this.pendingHostConfirmation = null;
    this.settleAuthPrompt(null);
    this.config.password = undefined;
    this.config.privateKey = undefined;
    this.config.certificate = undefined;
    this.config.env = undefined;
    try { this.socket.close(); } catch { /* already closed */ }
    try { this.ws?.close(normal ? 1000 : failureCode, normal ? 'Session closed' : 'SSH session failed'); } catch { /* already closed */ }
    try { this.hooks?.onClose?.({ normal, ...(reason ? { reason } : {}) }); } catch { /* hook must not break cleanup */ }
  }

  private async readLoop(): Promise<void> {
    const reader = this.socket.readable.getReader();
    try {
      while (this.state !== 'closed') {
        const { value, done } = await reader.read();
        if (done) {
          this.status('remote_closed', 'The SSH server closed the connection');
          this.close(true, 1000, 'remote_closed');
          return;
        }
        if (value.length > 0) await this.client.consume(value);
      }
    } catch (error) {
      this.fail(error, 'read_error');
    } finally {
      try { reader.releaseLock(); } catch { /* ignored */ }
    }
  }

  private async confirmHostKey(fingerprint: string, keyType: string, expectedFingerprint?: string, publicKey?: string): Promise<boolean> {
    this.status('host_key_confirmation', 'Confirm this host key before credentials are sent');
    if (this.hooks?.confirmHostKey) {
      return await this.hooks.confirmHostKey(fingerprint, keyType, expectedFingerprint, publicKey);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (accepted: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (this.pendingHostConfirmation?.fingerprint === fingerprint) this.pendingHostConfirmation = null;
        resolve(accepted);
      };
      const timeout = setTimeout(() => finish(false), 30_000);
      this.pendingHostConfirmation = { fingerprint, resolve: finish };
      // Register the decision handler before notifying the browser.
      this.sendJson({ type: 'host_key', fingerprint, keyType, trusted: false, expectedFingerprint, ...(publicKey ? { publicKey } : {}) });
    });
  }

  private async requestAgentSignature(algorithm: string, dataToSign: Uint8Array): Promise<string> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new SSHAuthDefectError('SSH agent authentication requires the CLI connection');
    }
    if (this.pendingAgentSign) throw new Error('Duplicate SSH agent signature request');
    const id = String(++this.nextAgentSignId);
    this.status('auth_agent', 'Requesting SSH agent signature');
    return await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.pendingAgentSign?.id !== id) return;
        this.pendingAgentSign = null;
        reject(new SSHAuthDefectError('SSH agent signature request timed out'));
      }, 60_000);
      this.pendingAgentSign = { id, timeout, resolve, reject };
      const encodedData = base64Bytes(dataToSign);
      this.sendJson({
        type: 'agent_sign', id, algorithm, key: this.config.agentPublicKey,
        data: `${encodedData}${'='.repeat((4 - (encodedData.length % 4)) % 4)}`,
      });
    });
  }

  private async promptKeyboardInteractive(challenge: KeyboardInteractiveChallenge): Promise<string[] | null> {
    if (this.hooks?.promptKeyboardInteractive) return await this.hooks.promptKeyboardInteractive(challenge);
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || (this.config.mode && this.config.mode !== 'forward')) {
      throw new SSHAuthDefectError('Interactive SSH keyboard-interactive authentication requires the interactive terminal');
    }
    if (this.pendingAuthPrompt) throw new Error('Duplicate SSH keyboard-interactive challenge');
    const id = String(++this.nextAuthPromptId);
    this.status('auth_interactive', 'Waiting for SSH keyboard-interactive authentication input');
    return await new Promise<string[] | null>((resolve) => {
      const timeout = setTimeout(() => {
        if (this.pendingAuthPrompt?.id === id) this.settleAuthPrompt(null);
      }, AUTH_PROMPT_TIMEOUT_MS);
      this.pendingAuthPrompt = { id, promptCount: challenge.prompts.length, timeout, resolve };
      try {
        this.ws!.send(JSON.stringify({
          type: 'auth_prompt',
          id,
          name: challenge.name,
          instruction: challenge.instruction,
          prompts: challenge.prompts.map((prompt) => ({ text: prompt.text, echo: prompt.echo })),
        }));
      } catch {
        this.settleAuthPrompt(null);
      }
    });
  }

  private settleAuthPrompt(responses: string[] | null): void {
    const pending = this.pendingAuthPrompt;
    if (!pending) return;
    this.pendingAuthPrompt = null;
    clearTimeout(pending.timeout);
    pending.resolve(responses);
  }

  private async handleChannel(type: number, payload: Uint8Array): Promise<void> {
    await this.channelDispatcher.handle(type, payload);
  }

  /**
   * SSH 服务器主动打开的通道。仅 forward 模式且已就绪时交给 ForwardBridge 处理
   * forwarded-tcpip（反向转发连入）；其余会话一律按未知通道类型拒绝，报文格式错误则与
   * 其他通道消息一致地使会话失败。
   */
  private async handleServerChannelOpen(payload: Uint8Array): Promise<void> {
    if (this.config.mode === 'forward' && this.state === 'ready') {
      await this.forwardBridge.handleForwardedOpen(payload);
      return;
    }
    const { name, senderChannelID } = this.forwardBridge.parseServerChannelOpen(payload);
    await this.forwardBridge.rejectServerOpen(senderChannelID, SSH_OPEN_UNKNOWN_CHANNEL_TYPE, `SSH channel type "${name}" is not supported by this session`);
  }

  private sendExecOutput(output: Uint8Array, stderr: boolean): void {
    const limit = this.config.maxOutputBytes ?? DEFAULT_EXEC_OUTPUT_BYTES;
    if (this.execOutputBytes + output.length > limit) {
      if (this.hooks?.execOutput) {
        // 无头批量执行：截断到上限并通知调用方，不因超限中断整条命令。
        const remaining = Math.max(0, limit - this.execOutputBytes);
        const slice = remaining > 0 ? output.subarray(0, remaining) : null;
        this.execOutputBytes = limit;
        if (slice && slice.length > 0) this.hooks.execOutput(slice, stderr);
        this.hooks.execOutputOverflow?.();
        return;
      }
      throw new Error(`Exec output limit exceeded (${formatExecByteLimit(limit)})`);
    }
    this.execOutputBytes += output.length;
    if (output.length === 0) return;
    this.recorder?.record(stderr ? 'stderr' : 'stdout', output);
    if (this.hooks?.execOutput) {
      this.hooks.execOutput(output, stderr);
      return;
    }
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    // 首字节区分 stdout(1)/stderr(2)，后续为原始载荷，避免 base64 的 CPU 与内存开销。
    const frame = new Uint8Array(output.length + 1);
    frame[0] = stderr ? 2 : 1;
    frame.set(output, 1);
    // 新建的 Uint8Array 由独立 ArrayBuffer 支撑，Workers WebSocket.send 无需额外复制。
    this.ws.send(frame as Uint8Array<ArrayBuffer>);
  }

  private markExecReady(): void {
    if (this.state === 'closed') return;
    this.markTransportReady();
    this.hooks?.execReady?.();
    this.sendJson({ type: 'ready', timings: this.connectionTimings() });
  }

  private markReady(): void {
    if (this.state === 'ready' || this.state === 'closed') return;
    if (this.shellTimer) clearTimeout(this.shellTimer);
    this.shellTimer = null;
    // 若已因首包数据或 shell 计时器进入 ready，保留在途 shell 回复以便后续静默消费。
    this.state = 'ready';
    this.markTransportReady();
    this.sendJson({
      type: 'ready',
      negotiated: this.client.negotiated(),
      timings: this.connectionTimings(),
    });
    this.status('shell_ready', 'Shell is ready');
    this.touchActivity();
    if (this.sftp.attachUrl) this.sendJson({ type: 'sftp_attach', url: this.sftp.attachUrl });
    if (this.process.attachUrl) this.sendJson({ type: 'process_attach', url: this.process.attachUrl });
    void this.systemProbe.open().catch(() => undefined);
    void this.inputFlow.flush();
  }

  setSFTPAttachUrl(url: string): void {
    this.sftp.setAttachUrl(url);
  }

  setProcessAttachUrl(url: string): void {
    this.process.setAttachUrl(url);
  }

  attachProcessWebSocket(ws: WebSocket): void {
    this.process.attachWebSocket(ws);
  }

  detachProcessWebSocket(ws: WebSocket): void {
    this.process.detachWebSocket(ws);
  }

  async handleProcessClientMessage(message: string | ArrayBuffer): Promise<void> {
    await this.process.handleClientMessage(message);
  }

  attachSFTPWebSocket(ws: WebSocket): void {
    this.sftp.attachWebSocket(ws);
  }

  detachSFTPWebSocket(ws: WebSocket): void {
    this.sftp.detachWebSocket(ws);
  }

  async handleSFTPClientMessage(message: string | ArrayBuffer): Promise<void> {
    await this.sftp.handleClientMessage(message);
  }

  openDownloadStream(
    requestId: string,
    kind: 'file' | 'folder',
    path: string,
    startOffset = 0,
    expectedSize?: number | null,
    expectedMtime?: number | null,
  ): Promise<DownloadStreamResult> {
    return this.sftp.openDownloadStream(requestId, kind, path, startOffset, expectedSize, expectedMtime);
  }

  /** 后台大目录导出：使用已初始化的 SFTP 通道扫描目录并产出 ZIP 数据流。 */
  openFolderExport(path: string, options: FolderExportOptions): Promise<FolderExportStream> {
    return this.sftp.openFolderExport(path, options);
  }

  private async resize(cols: unknown, rows: unknown): Promise<void> {
    if (typeof cols !== 'number' || typeof rows !== 'number' || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 10 || cols > 1000 || rows < 5 || rows > 1000) throw new Error('Invalid terminal size');
    if (this.state === 'ready') await this.client.sendEncrypted(this.shellChannel.buildWindowChange(cols, rows));
  }

  private async adjustLocalWindow(channel: SSHChannel): Promise<void> {
    const amount = channel.takeLocalWindowAdjustment(LOCAL_WINDOW_THRESHOLD);
    if (amount !== null) await this.client.sendEncrypted(channel.buildWindowAdjust(amount));
  }

  private startKeepalive(): void {
    this.keepaliveTimer = setInterval(() => {
      if (this.state === 'closed') return;
      if (this.keepalivePending >= 3) {
        this.fail(new Error('SSH keepalive timed out'), 'keepalive_timeout');
        return;
      }
      this.keepalivePending++;
      void this.client.sendKeepalive().catch((error) => this.fail(error, 'keepalive_failed'));
    }, 25_000);
  }

  private notifyHostKey(notice: SSHHostKeyNotice): void {
    this.sendJson({ type: 'host_key', ...notice });
  }

  private async handleAuthenticated(): Promise<void> {
    const now = performance.now();
    this.recordKexComplete(now);
    this.recordAuthComplete(now);
    if (this.config.mode === 'forward' || this.config.mode === 'sftp') {
      this.state = 'ready';
      this.markTransportReady();
      this.startKeepalive();
      this.sendJson({ type: 'ready', timings: this.connectionTimings() });
      if (this.config.mode === 'sftp' && this.sftp.attachUrl) this.sendJson({ type: 'sftp_attach', url: this.sftp.attachUrl });
      return;
    }
    this.status('auth_success', 'SSH authentication succeeded; opening terminal');
    this.state = 'pty';
    this.startKeepalive();
    await this.client.sendEncrypted(this.shellChannel.buildOpenSession(0));
  }

  private status(event: string, message: string): void {
    if (event === 'authenticating') this.recordKexComplete();
    if (this.hooks?.status) this.hooks.status(event, message);
    else {
      const stage = connectionStageForEvent(event);
      this.sendJson({ type: 'status', event, message, ...(stage ? { stage } : {}) });
    }
  }
  private sendRaw(output: Uint8Array): void {
    if (output.length > 0) this.recorder?.record('terminal', output);
    if (this.ws?.readyState === WebSocket.OPEN) {
      // 解密后的载荷视图基于独立 ArrayBuffer，Workers WebSocket.send 会直接发送该视图，无需整包复制。
      this.ws.send(output as Uint8Array<ArrayBuffer>);
      this.touchActivity();
    }
  }
  private get tracksInteractiveIdle(): boolean {
    // 仅浏览器交互终端计入空闲；exec/SFTP/监控以及无 WebSocket 的跳板机会话不受影响。
    return Boolean(this.ws) && !this.config.mode;
  }
  private touchActivity(): void {
    if (!this.tracksInteractiveIdle || this.state === 'closed') return;
    this.lastActivityAt = Date.now();
    this.armIdleTimer();
  }
  private armIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!this.tracksInteractiveIdle || this.state !== 'ready') return;
    const remaining = this.interactiveIdleTimeoutMs - (Date.now() - this.lastActivityAt);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.state !== 'ready' || !this.tracksInteractiveIdle) return;
      if (Date.now() - this.lastActivityAt < this.interactiveIdleTimeoutMs) return this.armIdleTimer();
      this.status('idle_timeout', `SSH session closed after ${Math.round(this.interactiveIdleTimeoutMs / 60_000)} minutes of inactivity`);
      this.close(true, 1000, 'idle_timeout');
    }, Math.max(1, remaining));
  }
  private sendJson(value: unknown): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const label = this.hooks?.label;
    this.ws.send(JSON.stringify(label && value && typeof value === 'object' && !Array.isArray(value)
      ? { ...value, hop: label } : value));
  }
  private fail(error: unknown, event: string): void {
    if (this.state === 'closed') return;
    const failure = error instanceof Error ? error : new Error(String(error));
    const message = failure.message;
    // 握手由 readLoop 异步推进，必须在这里分类，start() 的调用方无法捕获这些失败。
    const retryable = !(failure instanceof SSHAuthDefectError || failure instanceof SSHKeyExchangeError);
    const classification = classifySshError(failure, this.client.phase, event);
    this.failureClassification = classification;
    logObservabilityEvent({
      event: 'ssh.connection_failed',
      level: 'error',
      stage: sshFailureStage(this.client.phase, event),
      phase: this.client.phase,
      ...this.logContext(),
      errorKind: classification.errorKind,
      errorCode: classification.errorCode,
      retryable: classification.retryable,
      closeCode: retryable ? 1011 : 4001,
      durationMs: Date.now() - this.startedAt,
      ...connectionTimingLogFields(this.connectionTimings()),
    });
    const stage = connectionStageForError(classification.errorKind, this.client.phase, event, message);
    this.sendJson({
      type: 'error', event, message, stage, errorKind: classification.errorKind, errorCode: classification.errorCode,
      ...(retryable ? {} : { retryable: false }),
    });
    // 跳板机会话由调用方 await ready；必须先以原始错误拒绝，否则只能看到通用关闭消息。
    this.failReady(failure);
    this.close(false, retryable ? 1011 : 4001, classification.errorCode);
  }
}
