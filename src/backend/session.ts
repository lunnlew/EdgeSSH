import {
  SSH_MSG_CHANNEL_CLOSE,
  SSH_MSG_CHANNEL_REQUEST,
  SSH_MSG_CHANNEL_DATA,
  SSH_MSG_CHANNEL_EOF,
  SSH_MSG_CHANNEL_EXTENDED_DATA,
  SSH_MSG_CHANNEL_FAILURE,
  SSH_MSG_CHANNEL_OPEN_CONFIRMATION,
  SSH_MSG_CHANNEL_OPEN_FAILURE,
  SSH_MSG_CHANNEL_SUCCESS,
  SSH_MSG_CHANNEL_WINDOW_ADJUST,
  SSH_MSG_GLOBAL_REQUEST,
  SSH_MSG_REQUEST_FAILURE,
  type SSHConnectionConfig,
  type SSHByteStream,
  type SSHSessionHooks,
} from '../types';
import {
  SSHAuthDefectError,
  SSHClient,
  SSHKeyExchangeError,
  type SSHClientPhase,
  type SSHHostKeyNotice,
} from '../ssh/client';
import {
  parseKeyboardInteractiveResponse,
  type KeyboardInteractiveChallenge,
} from '../ssh/auth-password';
import { SSHChannel, type ChannelDataChunk } from '../ssh/channel';
import { SftpController } from './sftp-controller';
import { ProcessController } from './process-controller';
import { base64Bytes, readSSHString, readUint32 } from '../ssh/utils';
import { parseSystemProbe, SYSTEM_PROBE_COMMAND } from './system-info';
import { ForwardChannel, type ForwardChannelOptions } from '../forwarding/channel';
import type { ProcessServerMessage } from '../shared/protocol';

export { SSHAuthDefectError, SSHKeyExchangeError } from '../ssh/client';

type Phase = 'version' | 'kex' | 'host-confirm' | 'auth' | 'pty' | 'shell' | 'ready' | 'closed';
interface PendingSystemProbeChannel {
  readonly channelID: number;
  readonly channel: SSHChannel;
  timeout: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
  decoder: TextDecoder;
  output: string;
  outputBytes: number;
  reported: boolean;
}
const LOCAL_WINDOW_THRESHOLD = 512 * 1024;
const MAX_QUEUED_INPUT = 1024 * 1024;
const MAX_EXEC_STDIN_BYTES = 16 * 1024 * 1024;
const SYSTEM_PROBE_TIMEOUT_MS = 10_000;
const SYSTEM_PROBE_MAX_BUFFER_BYTES = 16 * 1024;
const AUTH_PROMPT_TIMEOUT_MS = 5 * 60_000;
const KEEPALIVE_NAME = new TextEncoder().encode('keepalive@openssh.com');
// Workers Free 的 DO duration 按活跃会话全时长计费；交互终端无输入且无输出 30 分钟后自动断开，
// 避免浏览器标签页长期挂着耗尽 13,000 GB-s/天配额。心跳 ping 不算活动。
const INTERACTIVE_IDLE_TIMEOUT_MS = 30 * 60_000;

export class SSHSession {
  private readonly encoder = new TextEncoder();
  private readonly shellChannel = new SSHChannel();
  private readonly channels = new Map<number, SSHChannel>([[0, this.shellChannel]]);
  private readonly forwards = new Map<number, ForwardChannel>();
  private readonly config: SSHConnectionConfig;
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
  private workspacePhase: Exclude<Phase, 'version' | 'kex' | 'host-confirm' | 'auth'> | null = null;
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
  private pendingChannelRequest: 'pty' | 'shell' | 'exec' | null = null;
  private nextChannelID = 1;
  private systemProbe: PendingSystemProbeChannel | null = null;
  private inputQueue: Uint8Array[] = [];
  private queueHeadOffset = 0;
  private queuedBytes = 0;
  private flushingInput = false;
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
  private execInputBytes = 0;
  private execInputFlushedBytes = 0;
  private execInputEofRequested = false;
  private execInputEofSent = false;
  private readTask: Promise<void> | null = null;
  private pendingHostConfirmation: { fingerprint: string; resolve: (accepted: boolean) => void } | null = null;

  constructor(ws: WebSocket | null, socket: SSHByteStream, config: SSHConnectionConfig, hooks?: SSHSessionHooks) {
    this.ws = ws;
    this.socket = socket;
    this.config = config;
    this.hooks = hooks;
    this.ready = new Promise<void>((resolve, reject) => {
      this.settleReady = resolve;
      this.rejectReady = reject;
    });
    void this.ready.catch(() => undefined);
    this.sftp = new SftpController({
      isClosed: () => this.phase === 'closed',
      isReady: () => this.phase === 'ready',
      allocateChannelID: () => this.nextChannelID++,
      registerChannel: (id, channel) => { this.channels.set(id, channel); },
      unregisterChannel: (id) => { this.channels.delete(id); },
      sendEncrypted: (payload) => this.sendEncrypted(payload),
      sendChannelData: (channel, chunk) => this.sendChannelData(channel, chunk),
      closeAuxiliaryChannel: (channel) => this.sendAuxiliaryChannelClose(channel),
    });
    this.process = new ProcessController({
      isClosed: () => this.phase === 'closed',
      isReady: () => this.phase === 'ready',
      allocateChannelID: () => this.nextChannelID++,
      registerChannel: (id, channel) => { this.channels.set(id, channel); },
      unregisterChannel: (id) => { this.channels.delete(id); },
      sendEncrypted: (payload) => this.sendEncrypted(payload),
      closeAuxiliaryChannel: (channel) => this.sendAuxiliaryChannelClose(channel),
      sendJson: (value) => this.sendProcessJson(value),
    });
    this.client = new SSHClient(socket, config, {
      status: (event, message) => this.status(event, message),
      notifyHostKey: (notice) => this.notifyHostKey(notice),
      confirmHostKey: (fingerprint, keyType, expectedFingerprint) => this.confirmHostKey(fingerprint, keyType, expectedFingerprint),
      promptKeyboardInteractive: (challenge) => this.promptKeyboardInteractive(challenge),
      requestAgentSignature: (algorithm, dataToSign) => this.requestAgentSignature(algorithm, dataToSign),
      authenticated: () => this.handleAuthenticated(),
      channelMessage: (type, payload) => this.handleChannel(type, payload),
      keepaliveReply: () => { this.keepalivePending = 0; },
      remoteClosed: (event, message) => {
        this.status(event, message);
        this.close(true);
      },
    });
  }

  get phase(): Phase {
    if (this.workspacePhase !== null) return this.workspacePhase;
    return this.client.phase === 'authenticated' ? 'auth' : this.client.phase;
  }

  /** 本地工作台阶段优先于传输阶段；供测试与连接状态检查统一读取。 */
  set phase(value: Phase) {
    if (value === 'pty' || value === 'shell' || value === 'ready' || value === 'closed') {
      this.workspacePhase = value;
      return;
    }
    this.workspacePhase = null;
    this.client.phase = value as SSHClientPhase;
  }

  private markTransportReady(): void {
    if (this.readySettled) return;
    this.readySettled = true;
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
    this.readTask = this.readLoop();
  }

  isForwardReady(): boolean { return this.config.mode === 'forward' && this.phase === 'ready'; }

  async openForward(port: number, host = '127.0.0.1', options?: ForwardChannelOptions): Promise<ForwardChannel> {
    if (!this.isForwardReady()) throw new Error('Forwarding SSH connection is not ready');
    if (this.forwards.size >= 24) throw new Error('Too many forwarding requests');
    const id = this.nextChannelID++;
    const forward = new ForwardChannel({
      send: (payload) => this.sendEncrypted(payload),
      data: (channel, chunk) => this.sendChannelData(channel, chunk),
      remove: () => { this.forwards.delete(id); },
    }, options);
    this.forwards.set(id, forward);
    try {
      // 常规端口转发只开放所选主机的回环服务；跳板机模式由 DO 校验后传入私网目标。
      await this.sendEncrypted(forward.channel.buildOpenDirectTCPIP(id, host, port));
      await forward.opened;
      return forward;
    } catch (error) {
      forward.abort(new Error('Unable to open forwarding channel'));
      throw error;
    }
  }

  async handleClientMessage(message: string | ArrayBuffer): Promise<void> {
    if (this.phase === 'closed') return;
    if (message instanceof ArrayBuffer) {
      if (this.config.mode === 'exec' && this.config.stdin) {
        if (this.phase !== 'ready') throw new Error('Exec session is not ready');
        if (this.execInputEofRequested || this.execInputEofSent) throw new Error('Exec input is already closed');
        if (message.byteLength > 64 * 1024) throw new Error('Binary exec input exceeds 64 KiB');
        if (this.execInputBytes + message.byteLength > MAX_EXEC_STDIN_BYTES) throw new Error('Exec input exceeds 16 MiB');
        this.execInputBytes += message.byteLength;
        this.queueInput(new Uint8Array(message));
        return;
      }
      if (this.config.mode) throw new Error('Terminal input is disabled for this session');
      if (message.byteLength > 64 * 1024) throw new Error('Binary terminal input exceeds 64 KiB');
      this.queueInput(new Uint8Array(message));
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
      if (this.phase !== 'ready') throw new Error('Exec session is not ready');
      if (this.execInputEofRequested || this.execInputEofSent) throw new Error('Exec EOF was already sent');
      this.execInputEofRequested = true;
      void this.flushInput();
      return;
    }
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
      this.queueInput(this.encoder.encode(value.data));
      return;
    }
    throw new Error('Unsupported WebSocket message');
  }

  close(normal = false, failureCode = 1011): void {
    if (this.phase === 'closed') return;
    this.phase = 'closed';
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
    this.inputQueue = [];
    this.queuedBytes = 0;
    this.execInputBytes = 0;
    this.execInputFlushedBytes = 0;
    this.execInputEofRequested = false;
    this.execInputEofSent = false;
    this.sftp.shutdown(normal);
    this.process.shutdown(normal);
    if (this.systemProbe?.timeout) clearTimeout(this.systemProbe.timeout);
    this.systemProbe = null;
    this.channels.clear();
    this.pendingHostConfirmation?.resolve(false);
    this.pendingHostConfirmation = null;
    this.settleAuthPrompt(null);
    this.config.password = undefined;
    this.config.privateKey = undefined;
    this.config.certificate = undefined;
    try { this.socket.close(); } catch { /* already closed */ }
    try { this.ws?.close(normal ? 1000 : failureCode, normal ? 'Session closed' : 'SSH session failed'); } catch { /* already closed */ }
  }

  private async readLoop(): Promise<void> {
    const reader = this.socket.readable.getReader();
    try {
      while (this.phase !== 'closed') {
        const { value, done } = await reader.read();
        if (done) {
          this.status('remote_closed', 'The SSH server closed the connection');
          this.close(true);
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

  private async confirmHostKey(fingerprint: string, keyType: string, expectedFingerprint?: string): Promise<boolean> {
    this.status('host_key_confirmation', 'Confirm this host key before credentials are sent');
    if (this.hooks?.confirmHostKey) {
      return await this.hooks.confirmHostKey(fingerprint, keyType, expectedFingerprint);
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
      this.sendJson({ type: 'host_key', fingerprint, keyType, trusted: false, expectedFingerprint });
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
    if (payload.length < 5) throw new Error('Malformed SSH channel message');
    const channelID = readUint32(payload, 1);
    const forward = this.forwards.get(channelID);
    if (forward) { await forward.handle(type, payload); return; }
    const channel = this.channels.get(channelID);
    if (!channel) throw new Error('SSH channel message has an unknown recipient');
    const isShell = channel === this.shellChannel;
    if (type === SSH_MSG_CHANNEL_OPEN_CONFIRMATION) {
      channel.handleOpenConfirmation(payload);
      if (isShell) {
        if (this.phase !== 'pty') throw new Error('Unexpected shell channel open confirmation');
        if (this.config.mode === 'exec') {
          this.pendingChannelRequest = 'exec';
          await this.sendEncrypted(channel.buildExecRequest(this.config.command!));
        } else {
          this.pendingChannelRequest = 'pty';
          await this.sendEncrypted(channel.buildPTYRequest(this.config.cols, this.config.rows, this.config.term));
        }
      } else if (channel === this.systemProbe?.channel) {
        const probe = this.systemProbe;
        if (probe.timeout) { clearTimeout(probe.timeout); probe.timeout = null; }
        if (probe.cancelled) {
          await this.sendAuxiliaryChannelClose(channel);
        } else {
          try {
            await this.sendEncrypted(channel.buildExecRequest(SYSTEM_PROBE_COMMAND));
            probe.timeout = setTimeout(() => this.expireSystemProbe(probe), SYSTEM_PROBE_TIMEOUT_MS);
          } catch {
            probe.cancelled = true;
            await this.sendAuxiliaryChannelClose(channel);
          }
        }
      } else if (await this.process.handleOpenConfirmation(channel, channelID)) {
        // handled by process controller (kill channel or top monitor)
      } else if (await this.sftp.handleOpenConfirmation(channel)) {
        // handled by SFTP controller
      } else {
        // An attachment WebSocket may close while its channel is opening.
        this.sftp.clearPending(channel);
        this.process.clearPending(channel);
        await this.sendAuxiliaryChannelClose(channel);
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_OPEN_FAILURE) {
      channel.handleOpenFailure(payload);
      this.channels.delete(channelID);
      if (isShell) throw new Error('SSH server rejected the session channel');
      if (this.sftp.handleOpenFailure(channel)) {
        // handled by SFTP controller
      } else if (this.process.handleOpenFailure(channel, channelID)) {
        // handled by process controller (monitor channel or kill channel)
      } else if (channel === this.systemProbe?.channel) {
        this.cleanupSystemProbe(this.systemProbe);
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_SUCCESS || type === SSH_MSG_CHANNEL_FAILURE) {
      channel.handleRequestResult(payload);
      if (isShell) {
        const pending = this.pendingChannelRequest;
        if (!pending || (pending === 'exec' ? this.phase !== 'pty' : pending !== this.phase)) throw new Error('Unexpected SSH channel request result');
        this.pendingChannelRequest = null;
        if (type === SSH_MSG_CHANNEL_FAILURE) throw new Error(`SSH server rejected the ${pending === 'pty' ? 'PTY' : pending} request`);
        if (pending === 'exec') {
          this.phase = 'ready';
          this.sendJson({ type: 'ready' });
          // Commands without stdin receive EOF immediately, like ssh -n.
          if (!this.config.stdin) await this.sendEncrypted(channel.buildEof());
        } else if (pending === 'pty') {
          this.phase = 'shell';
          this.pendingChannelRequest = 'shell';
          await this.sendEncrypted(channel.buildShellRequest());
          this.shellTimer = setTimeout(() => this.markReady(), 3000);
        } else this.markReady();
      } else if (channel === this.systemProbe?.channel) {
        if (type === SSH_MSG_CHANNEL_FAILURE) {
          this.systemProbe.cancelled = true;
          await this.sendAuxiliaryChannelClose(channel);
        }
      } else if (this.sftp.handleRequestResult(channel, type)) {
        // handled by SFTP controller
      } else if (this.process.handleRequestResult(channel, type)) {
        // handled by process controller
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_DATA) {
      const output = channel.handleChannelData(payload);
      if (isShell) {
        if (this.phase === 'shell') this.markReady();
        if (this.config.mode === 'exec') this.sendExecOutput(output, false);
        else this.sendRaw(output);
      } else if (channel === this.systemProbe?.channel) {
        this.appendSystemProbeOutput(this.systemProbe, output);
      } else if (await this.sftp.handleData(channel, output)) {
        // handled by SFTP controller
      } else if (this.process.handleData(channel, channelID, output)) {
        // handled by process controller
      }
      await this.adjustLocalWindow(channel);
      return;
    }
    if (type === SSH_MSG_CHANNEL_EXTENDED_DATA) {
      const output = channel.handleExtendedData(payload);
      if (isShell) {
        if (this.phase === 'shell') this.markReady();
        if (this.config.mode === 'exec') this.sendExecOutput(output, true);
        else this.sendRaw(output);
      } else if (channel === this.systemProbe?.channel) {
        // 探测命令的 stderr 只代表该功能不可用，不应影响已经建立的终端会话。
      } else if (this.sftp.handleExtendedData(channel, output)) {
        // handled by SFTP controller
      } else if (this.process.handleExtendedData(channel, channelID, output)) {
        // handled by process controller
      }
      await this.adjustLocalWindow(channel);
      return;
    }
    if (type === SSH_MSG_CHANNEL_REQUEST && isShell && this.config.mode === 'exec') {
      const request = readSSHString(payload, 5);
      const offset = request.next;
      if (offset >= payload.length || payload[offset] > 1) throw new Error('Malformed channel request');
      if (request.value === 'exit-status') {
        if (payload.length !== offset + 5) throw new Error('Malformed exit status');
        this.execExitCode = readUint32(payload, offset + 1);
      } else if (request.value === 'exit-signal') {
        this.execSignal = readSSHString(payload, offset + 1).value;
      }
      if (payload[offset]) {
        const reply = new Uint8Array(5);
        reply[0] = SSH_MSG_CHANNEL_FAILURE;
        new DataView(reply.buffer).setUint32(1, channel.getRemoteChannelID());
        await this.sendEncrypted(reply);
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_WINDOW_ADJUST) {
      channel.handleWindowAdjust(payload);
      if (isShell) void this.flushInput();
      else if (this.sftp.handleWindowAdjust(channel)) { /* handled */ }
      return;
    }
    if (type === SSH_MSG_CHANNEL_EOF) {
      channel.handleEof(payload);
      if (isShell) this.status('remote_eof', 'SSH server finished sending output');
      else if (channel === this.systemProbe?.channel) {
        this.reportSystemProbe(this.systemProbe);
        await this.sendAuxiliaryChannelClose(channel);
      }
      else if (this.sftp.handleEof(channel)) { /* handled */ }
      else if (this.process.handleEof(channel)) { /* handled */ }
      return;
    }
    if (type === SSH_MSG_CHANNEL_CLOSE) {
      channel.handleClose(payload);
      if (!channel.hasSentClose()) await this.sendEncrypted(channel.buildClose());
      if (isShell) {
        if (this.config.mode === 'exec') this.sendJson({ type: 'exec_result', exitCode: this.execExitCode, signal: this.execSignal });
        this.status('session_ended', 'SSH session ended');
        this.close(true);
      } else {
        this.channels.delete(channelID);
        if (channel === this.systemProbe?.channel) {
          this.reportSystemProbe(this.systemProbe);
          this.cleanupSystemProbe(this.systemProbe);
        } else if (this.sftp.handleClose(channel)) {
          // handled by SFTP controller
        } else if (this.process.handleClose(channel, channelID)) {
          // handled by process controller
        }
      }
      return;
    }
  }

  private sendExecOutput(output: Uint8Array, stderr: boolean): void {
    this.execOutputBytes += output.length;
    if (this.execOutputBytes > 16 * 1024 * 1024) throw new Error('Exec output exceeds 16 MiB');
    // Base64 preserves arbitrary bytes and keeps stdout/stderr separate.
    this.sendJson({ type: 'exec_output', stream: stderr ? 'stderr' : 'stdout', data: base64Bytes(output) });
  }

  private markReady(): void {
    if (this.phase === 'ready' || this.phase === 'closed') return;
    if (this.shellTimer) clearTimeout(this.shellTimer);
    this.shellTimer = null;
    this.pendingChannelRequest = null;
    this.phase = 'ready';
    this.markTransportReady();
    this.sendJson({
      type: 'ready',
      negotiated: this.client.negotiated(),
    });
    this.status('shell_ready', 'Shell is ready');
    this.touchActivity();
    if (this.sftp.attachUrl) this.sendJson({ type: 'sftp_attach', url: this.sftp.attachUrl });
    if (this.process.attachUrl) this.sendJson({ type: 'process_attach', url: this.process.attachUrl });
    void this.openSystemProbeChannel().catch(() => undefined);
    void this.flushInput();
  }

  private async openSystemProbeChannel(): Promise<void> {
    if (this.phase !== 'ready' || this.systemProbe) return;
    const channelID = this.nextChannelID++;
    const channel = new SSHChannel();
    const probe: PendingSystemProbeChannel = {
      channelID,
      channel,
      timeout: null,
      cancelled: false,
      decoder: new TextDecoder(),
      output: '',
      outputBytes: 0,
      reported: false,
    };
    this.channels.set(channelID, channel);
    this.systemProbe = probe;
    try {
      await this.sendEncrypted(channel.buildOpenSession(channelID));
      if (this.systemProbe === probe) {
        probe.timeout = setTimeout(() => this.expireSystemProbe(probe), SYSTEM_PROBE_TIMEOUT_MS);
      }
    } catch (error) {
      this.cleanupSystemProbe(probe);
      throw error;
    }
  }

  private appendSystemProbeOutput(probe: PendingSystemProbeChannel, output: Uint8Array): void {
    if (probe.cancelled || probe.reported) return;
    if (probe.outputBytes + output.length > SYSTEM_PROBE_MAX_BUFFER_BYTES) {
      probe.cancelled = true;
      void this.sendAuxiliaryChannelClose(probe.channel);
      return;
    }
    probe.outputBytes += output.length;
    probe.output += probe.decoder.decode(output, { stream: true });
  }

  private reportSystemProbe(probe: PendingSystemProbeChannel): void {
    if (probe.cancelled || probe.reported) return;
    probe.reported = true;
    if (probe.timeout) { clearTimeout(probe.timeout); probe.timeout = null; }
    probe.output += probe.decoder.decode();
    const system = parseSystemProbe(probe.output);
    if (system) this.sendJson({ type: 'system_info', system });
  }

  private expireSystemProbe(probe: PendingSystemProbeChannel): void {
    if (this.systemProbe !== probe) return;
    probe.timeout = null;
    probe.cancelled = true;
    if (probe.channel.isOpen()) {
      void this.sendAuxiliaryChannelClose(probe.channel);
    } else {
      // 保留 channels 中的协议对象以接住迟到的 open 回复，但立即释放探测缓冲与状态。
      this.systemProbe = null;
    }
  }

  private cleanupSystemProbe(probe: PendingSystemProbeChannel): void {
    if (probe.timeout) clearTimeout(probe.timeout);
    probe.timeout = null;
    this.channels.delete(probe.channelID);
    if (this.systemProbe === probe) this.systemProbe = null;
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

  private sendProcessJson(value: ProcessServerMessage): void {
    this.process.send(value);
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

  private async sendAuxiliaryChannelClose(channel: SSHChannel): Promise<void> {
    if (!channel.isOpen() || channel.hasSentClose()) return;
    try {
      await this.sendEncrypted(channel.buildEof());
      await this.sendEncrypted(channel.buildClose());
    } catch { /* The SSH session may already be closing. */ }
  }

  private queueInput(data: Uint8Array): void {
    if (data.length === 0) return;
    if (this.phase !== 'ready') throw new Error('Terminal is not ready');
    if (this.queuedBytes + data.length > MAX_QUEUED_INPUT) throw new Error('Terminal input queue limit exceeded');
    this.inputQueue.push(data);
    this.queuedBytes += data.length;
    void this.flushInput();
  }

  private async flushInput(): Promise<void> {
    if (this.flushingInput || this.phase !== 'ready') return;
    this.flushingInput = true;
    try {
      while (this.inputQueue.length > 0 && this.phase === 'ready') {
        const first = this.inputQueue[0];
        const chunk = this.shellChannel.takeChannelDataChunk(first, this.queueHeadOffset);
        if (!chunk) break;
        await this.sendChannelData(this.shellChannel, chunk);
        this.queueHeadOffset += chunk.bytesConsumed;
        this.queuedBytes -= chunk.bytesConsumed;
        if (this.config.mode === 'exec' && this.config.stdin) {
          this.execInputFlushedBytes += chunk.bytesConsumed;
          this.sendJson({ type: 'exec_input_ack', bytes: this.execInputFlushedBytes });
        }
        if (this.queueHeadOffset === first.length) {
          this.inputQueue.shift();
          this.queueHeadOffset = 0;
        }
      }
    } finally {
      this.flushingInput = false;
    }
    if (this.config.mode !== 'exec' || !this.config.stdin || !this.execInputEofRequested
      || this.execInputEofSent || this.phase !== 'ready' || this.inputQueue.length > 0) return;
    this.execInputEofSent = true;
    await this.sendEncrypted(this.shellChannel.buildEof());
  }

  private async resize(cols: unknown, rows: unknown): Promise<void> {
    if (typeof cols !== 'number' || typeof rows !== 'number' || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 10 || cols > 1000 || rows < 5 || rows > 1000) throw new Error('Invalid terminal size');
    if (this.phase === 'ready') await this.sendEncrypted(this.shellChannel.buildWindowChange(cols, rows));
  }

  private async adjustLocalWindow(channel: SSHChannel): Promise<void> {
    const amount = channel.takeLocalWindowAdjustment(LOCAL_WINDOW_THRESHOLD);
    if (amount !== null) await this.sendEncrypted(channel.buildWindowAdjust(amount));
  }

  private startKeepalive(): void {
    this.keepaliveTimer = setInterval(() => {
      if (this.phase === 'closed') return;
      if (this.keepalivePending >= 3) {
        this.fail(new Error('SSH keepalive timed out'), 'keepalive_timeout');
        return;
      }
      this.keepalivePending++;
      const payload = new Uint8Array(1 + 4 + KEEPALIVE_NAME.length + 1);
      payload[0] = SSH_MSG_GLOBAL_REQUEST;
      new DataView(payload.buffer).setUint32(1, KEEPALIVE_NAME.length, false);
      payload.set(KEEPALIVE_NAME, 5);
      payload[payload.length - 1] = 1;
      void this.sendEncrypted(payload).catch((error) => this.fail(error, 'keepalive_failed'));
    }, 25_000);
  }

  private async sendEncrypted(payload: Uint8Array): Promise<void> {
    await this.client.sendEncrypted(payload);
  }

  private async sendChannelData(channel: SSHChannel, chunk: ChannelDataChunk): Promise<void> {
    await this.client.sendChannelData(channel, chunk);
  }

  private notifyHostKey(notice: SSHHostKeyNotice): void {
    this.sendJson({ type: 'host_key', ...notice });
  }

  private async handleAuthenticated(): Promise<void> {
    if (this.config.mode === 'forward' || this.config.mode === 'sftp') {
      this.phase = 'ready';
      this.markTransportReady();
      this.startKeepalive();
      this.sendJson({ type: 'ready' });
      if (this.config.mode === 'sftp' && this.sftp.attachUrl) this.sendJson({ type: 'sftp_attach', url: this.sftp.attachUrl });
      return;
    }
    this.status('auth_success', 'SSH authentication succeeded; opening terminal');
    this.phase = 'pty';
    this.startKeepalive();
    await this.sendEncrypted(this.shellChannel.buildOpenSession(0));
  }

  private status(event: string, message: string): void {
    if (this.hooks?.status) this.hooks.status(event, message);
    else this.sendJson({ type: 'status', event, message });
  }
  private sendRaw(output: Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(output);
      this.touchActivity();
    }
  }
  private get tracksInteractiveIdle(): boolean {
    // 仅浏览器交互终端计入空闲；exec/SFTP/监控以及无 WebSocket 的跳板机会话不受影响。
    return Boolean(this.ws) && !this.config.mode;
  }
  private touchActivity(): void {
    if (!this.tracksInteractiveIdle || this.phase === 'closed') return;
    this.lastActivityAt = Date.now();
    this.armIdleTimer();
  }
  private armIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!this.tracksInteractiveIdle || this.phase !== 'ready') return;
    const remaining = this.interactiveIdleTimeoutMs - (Date.now() - this.lastActivityAt);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.phase !== 'ready' || !this.tracksInteractiveIdle) return;
      if (Date.now() - this.lastActivityAt < this.interactiveIdleTimeoutMs) return this.armIdleTimer();
      this.status('idle_timeout', `SSH session closed after ${Math.round(this.interactiveIdleTimeoutMs / 60_000)} minutes of inactivity`);
      this.close(true);
    }, Math.max(1, remaining));
  }
  private sendJson(value: unknown): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const label = this.hooks?.label;
    this.ws.send(JSON.stringify(label && value && typeof value === 'object' && !Array.isArray(value)
      ? { ...value, hop: label } : value));
  }
  private fail(error: unknown, event: string): void {
    if (this.phase === 'closed') return;
    const failure = error instanceof Error ? error : new Error(String(error));
    const message = failure.message;
    // 握手由 readLoop 异步推进，必须在这里分类，start() 的调用方无法捕获这些失败。
    const retryable = !(failure instanceof SSHAuthDefectError || failure instanceof SSHKeyExchangeError);
    this.sendJson({ type: 'error', event, message, ...(retryable ? {} : { retryable: false }) });
    // 跳板机会话由调用方 await ready；必须先以原始错误拒绝，否则只能看到通用关闭消息。
    this.failReady(failure);
    this.close(false, retryable ? 1011 : 4001);
  }
}
