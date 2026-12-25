import {
  SSH_MSG_CHANNEL_CLOSE,
  SSH_MSG_CHANNEL_OPEN,
  SSH_MSG_CHANNEL_REQUEST,
  SSH_MSG_CHANNEL_DATA,
  SSH_MSG_CHANNEL_EOF,
  SSH_MSG_CHANNEL_EXTENDED_DATA,
  SSH_MSG_CHANNEL_FAILURE,
  SSH_MSG_CHANNEL_OPEN_CONFIRMATION,
  SSH_MSG_CHANNEL_OPEN_FAILURE,
  SSH_MSG_CHANNEL_SUCCESS,
  SSH_MSG_CHANNEL_WINDOW_ADJUST,
  SSH_MSG_DEBUG,
  SSH_MSG_DISCONNECT,
  SSH_MSG_EXT_INFO,
  SSH_MSG_GLOBAL_REQUEST,
  SSH_MSG_IGNORE,
  SSH_MSG_KEXINIT,
  SSH_MSG_KEX_ECDH_REPLY,
  SSH_MSG_NEWKEYS,
  SSH_MSG_REQUEST_FAILURE,
  SSH_MSG_REQUEST_SUCCESS,
  SSH_MSG_SERVICE_ACCEPT,
  SSH_MSG_SERVICE_REQUEST,
  SSH_MSG_UNIMPLEMENTED,
  SSH_MSG_USERAUTH_FAILURE,
  SSH_MSG_USERAUTH_INFO_REQUEST,
  SSH_MSG_USERAUTH_SUCCESS,
  isValidTunnelHost,
  type SSHConnectionConfig,
  type SSHByteStream,
  type SSHSessionHooks,
  type SSHPacket,
  type SessionKeys,
} from '../types';
import { isSSH2Identification, SSHTransport } from '../ssh/transport';
import { SSHPacketBuilder, SSHPacketParser, nextSequenceNumber } from '../ssh/packet';
import { KEXInitBuilder, filterExtInfo, isStrictKexServerMarker, negotiate, parseKEXInit, parseServerSigAlgs } from '../ssh/kex';
import {
  KEX_ALGORITHM_ECDH_NISTP256,
  KEX_ALGORITHM_MLKEM768X25519_SHA256,
  getCipherSpec,
  getMacSpec,
  isCurve25519KEXAlgorithm,
} from '../ssh/algorithms';
import { ECDHKeyExchange } from '../ssh/kex-ecdh';
import { Curve25519KeyExchange, type Curve25519KeyPair } from '../ssh/kex-curve25519';
import { MlKem768X25519KeyExchange, type MlKem768X25519KeyPair } from '../ssh/kex-mlkem768x25519';
import { KeyDerivation } from '../ssh/keys';
import { SSHAESCTRCipher, SSHAESGCMCipher, SSHHMAC } from '../ssh/crypto';
import { SSHAuth } from '../ssh/auth';
import {
  MAX_KEYBOARD_INTERACTIVE_RESPONSE_LENGTH,
  MAX_KEYBOARD_INTERACTIVE_TOTAL_RESPONSE_LENGTH,
  parseKeyboardInteractiveResponse,
  type KeyboardInteractiveChallenge,
} from '../ssh/auth-password';
import { SSHChannel, type ChannelDataChunk } from '../ssh/channel';
import { SFTPHandler } from './sftp-handler';
import { classifyHostKey } from '../ssh/host-key';
import { COMPOSITE_HOST_KEY, verifyCompositeHostSignature } from '../ssh/host-key-composite';
import {
  hostCertificateSignatureAlgorithm,
  isHostCertificateAlgorithmCompatible,
  isHostCertificateKeyType,
  parseHostCaKey,
  parseSSHHostCertificateBlob,
  verifyHostCertificate,
  type HostCaKey,
} from '../ssh/host-certificate';
import { concat, encodeString, encodeUint32, readUint32, toBufferSource } from '../ssh/utils';
import { ProcessSnapshotSampler } from './process-snapshot-sampler';
import { PROCESS_MONITOR_COMMAND, PROCESS_SNAPSHOT_MARKER } from './process-monitor-command';
import { retainTrailingMarkerPrefix } from './process-framing';
import { parseSystemProbe, SYSTEM_PROBE_COMMAND } from './system-info';
import { ForwardChannel, type ForwardChannelOptions } from '../forwarding/channel';

type Cipher = SSHAESGCMCipher | SSHAESCTRCipher;

// 凭据或主机信任已被拒绝时，重复连接不能解决问题，还可能触发远端账户锁定。
export class SSHAuthDefectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SSHAuthDefectError';
  }
}

export class SSHKeyExchangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SSHKeyExchangeError';
  }
}

type Phase = 'version' | 'kex' | 'host-confirm' | 'auth' | 'pty' | 'shell' | 'ready' | 'closed';
interface PendingSFTPChannelOpen {
  readonly channelID: number;
  readonly channel: SSHChannel;
  timeout: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
}
interface PendingProcessChannelOpen {
  readonly channelID: number;
  readonly channel: SSHChannel;
  timeout: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
}
interface PendingProcessKillChannel {
  readonly channelID: number;
  readonly channel: SSHChannel;
  readonly requestId: string;
  readonly pid: number;
  timeout: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
  openConfirmed: boolean;
  stdoutDecoder: TextDecoder;
  stderrDecoder: TextDecoder;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  finalized: boolean;
}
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
const MAX_VERSION_BYTES = 8192;
const MAX_QUEUED_INPUT = 1024 * 1024;
const MAX_QUEUED_SFTP_UPLOAD = 1024 * 1024;
const MAX_DEFERRED_OUTBOUND_BYTES = 8 * 1024 * 1024;
const SFTP_CHANNEL_OPEN_TIMEOUT_MS = 15_000;
const PROCESS_CHANNEL_OPEN_TIMEOUT_MS = 15_000;
const PROCESS_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const PROCESS_KILL_CHANNEL_OPEN_TIMEOUT_MS = 15_000;
// Bound the per-kill stdout/stderr payload returned to the browser. `kill` usually produces no
// output on success, but a hostile or buggy server could dump arbitrary data through the exec
// channel; cap the bytes we keep per stream so one bad request cannot exhaust worker memory.
const PROCESS_KILL_MAX_BUFFER_BYTES = 4 * 1024;
const SYSTEM_PROBE_TIMEOUT_MS = 10_000;
const SYSTEM_PROBE_MAX_BUFFER_BYTES = 16 * 1024;
const AUTH_PROMPT_TIMEOUT_MS = 5 * 60_000;
const MAX_KEYBOARD_INTERACTIVE_ROUNDS = 16;
const KEEPALIVE_NAME = new TextEncoder().encode('keepalive@openssh.com');
// Workers Free 的 DO duration 按活跃会话全时长计费；交互终端无输入且无输出 30 分钟后自动断开，
// 避免浏览器标签页长期挂着耗尽 13,000 GB-s/天配额。心跳 ping 不算活动。
const INTERACTIVE_IDLE_TIMEOUT_MS = 30 * 60_000;
const TUNNEL_WINDOW = 1024 * 1024;
const TUNNEL_MAX_DATA = 32 * 1024;
const TUNNEL_MAX_FRAME = 4 + TUNNEL_MAX_DATA;
const TUNNEL_MAX_QUEUED = TUNNEL_WINDOW + 2 * TUNNEL_MAX_DATA;
const TUNNEL_MAX_CHANNELS = 24;
const REVERSE_CHANNEL_WINDOW = 256 * 1024;
const REVERSE_GLOBAL_TIMEOUT_MS = 15_000;
const REVERSE_READY_TIMEOUT_MS = 15_000;
const SSH_OPEN_ADMINISTRATIVELY_PROHIBITED = 1;
const SSH_OPEN_CONNECT_FAILED = 2;
const SSH_OPEN_UNKNOWN_CHANNEL_TYPE = 3;
const SSH_OPEN_RESOURCE_SHORTAGE = 4;

interface PendingGlobalRequest {
  kind: 'keepalive' | 'tcpip-forward';
  resolve?: (payload: Uint8Array) => void;
  reject?: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  settled: boolean;
}

interface ReverseForwardState {
  readonly id: number;
  readonly bindHost: string;
  readonly requestedPort: number;
  boundPort: number | null;
}

interface ReverseChannelState {
  readonly id: number;
  readonly forwardId: number;
  readonly channel: SSHChannel;
  readonly originHost: string;
  readonly originPort: number;
  ready: boolean;
  credit: number;
  wake?: () => void;
  writeChain: Promise<void>;
  writeQueuedBytes: number;
  writeWake?: () => void;
  closed: boolean;
  remoteEof: boolean;
  eofSent: boolean;
  remoteClosed: boolean;
  clientEof: boolean;
  pumping: boolean;
  queue: Uint8Array[];
  queueOffset: number;
  queuedBytes: number;
  readyTimer: ReturnType<typeof setTimeout> | null;
}

interface TunnelChannelState {
  readonly id: number;
  forward: ForwardChannel | null;
  cancelled: boolean;
  closed: boolean;
  credit: number;
  wake?: () => void;
  writeChain: Promise<void>;
  queuedBytes: number;
  localEof: boolean;
  remoteEof: boolean;
}

export class SSHSession {
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private readonly transport = new SSHTransport();
  private readonly parser = new SSHPacketParser();
  private readonly shellChannel = new SSHChannel();
  private readonly channels = new Map<number, SSHChannel>([[0, this.shellChannel]]);
  private readonly forwards = new Map<number, ForwardChannel>();
  private readonly tunnelChannels = new Map<number, TunnelChannelState>();
  private readonly reverseForwards = new Map<number, ReverseForwardState>();
  private readonly reverseChannels = new Map<number, ReverseChannelState>();
  private reverseChannelNextId = 0x80000000;
  private readonly pendingGlobalRequests: PendingGlobalRequest[] = [];
  private readonly config: SSHConnectionConfig;
  private readonly ws: WebSocket | null;
  private readonly socket: SSHByteStream;
  private readonly hooks?: SSHSessionHooks;
  readonly ready: Promise<void>;
  private settleReady?: () => void;
  private rejectReady?: (error: Error) => void;
  private readySettled = false;
  private phase: Phase = 'version';
  private versionBuffer = new Uint8Array();
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private sendSequence = 0;
  private sendChain: Promise<void> = Promise.resolve();
  private localKex: Uint8Array | null = null;
  private remoteKex: Uint8Array | null = null;
  private kexName: string | null = null;
  private hostKeyAlgorithm: string | null = null;
  private ecdhPair: CryptoKeyPair | null = null;
  private curvePair: Curve25519KeyPair | null = null;
  private hybridPair: MlKem768X25519KeyPair | null = null;
  private clientPublic: Uint8Array | null = null;
  private sessionId: Uint8Array | null = null;
  private keys: SessionKeys | null = null;
  private cipherC2S = 'aes128-gcm@openssh.com';
  private cipherS2C = 'aes128-gcm@openssh.com';
  private macC2S = 'none';
  private macS2C = 'none';
  // Algorithms framing the currently active cipher objects. During a rekey the
  // negotiated values above may already describe the next keys while packets
  // must still be framed with the old transport until NEWKEYS is sent/received.
  private cipherC2SActive = this.cipherC2S;
  private cipherS2CActive = this.cipherS2C;
  private macC2SActive = this.macC2S;
  private macS2CActive = this.macS2C;
  private encryptor: Cipher | null = null;
  private decryptor: Cipher | null = null;
  private signer: SSHHMAC | null = null;
  private verifier: SSHHMAC | null = null;
  private serverSigAlgs: string[] = [];
  private authRequestSent = false;
  private passwordAuthMethod: 'password' | 'keyboard-interactive' = 'password';
  private keyboardInteractiveRounds = 0;
  private keyboardInteractivePasswordSent = false;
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
  private sftpChannel: SSHChannel | null = null;
  private sftpHandler: SFTPHandler | null = null;
  private sftpWebSocket: WebSocket | null = null;
  private sftpAttachUrl = '';
  private sftpTaskChain: Promise<void> = Promise.resolve();
  private sftpQueuedUploadBytes = 0;
  private pendingSFTPChannelOpen: PendingSFTPChannelOpen | null = null;
  private processChannel: SSHChannel | null = null;
  private processWebSocket: WebSocket | null = null;
  private processAttachUrl = '';
  private processBuffer = '';
  private readonly processSnapshotSampler = new ProcessSnapshotSampler();
  private processDecoder = new TextDecoder();
  private pendingProcessChannelOpen: PendingProcessChannelOpen | null = null;
  // Concurrent `kill -TERM <pid>` requests, keyed by local channel ID. Each request gets its
  // own exec channel so the top-monitor channel stays undisturbed.
  private readonly pendingProcessKillChannels = new Map<number, PendingProcessKillChannel>();
  private systemProbe: PendingSystemProbeChannel | null = null;
  private ignoreNextKexPacket = false;
  private strictKex = false;
  private initialKexComplete = false;
  private firstReceivedPacketType: number | null = null;
  private receivedPacketCount = 0;
  private rekeying = false;
  private kexReplyReceived = false;
  private newKeysReceived = false;
  private deferOutbound = false;
  private deferredOutbound: Uint8Array[] = [];
  private deferredOutboundBytes = 0;
  private verifiedHostKeyFingerprint: string | null = null;
  private hostCaKey: HostCaKey | null = null;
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
    await this.write(this.transport.getLocalIdentification());
    this.readTask = this.readLoop();
  }

  isForwardReady(): boolean {
    return (this.config.mode === 'forward' || this.config.mode === 'tunnel') && this.phase === 'ready';
  }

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

  private isClosedPhase(): boolean {
    return this.phase === 'closed';
  }

  private validTunnelId(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 0xffffffff;
  }

  private async handleTunnelControl(value: Record<string, unknown>): Promise<void> {
    if (this.phase !== 'ready') throw new Error('SSH connection is not ready');
    if (value.type === 'tcp_open') {
      if (!this.validTunnelId(value.id)) {
        this.sendJson({ type: 'tcp_error', message: 'Invalid tunnel channel identifier' });
        return;
      }
      const id = value.id;
      if (this.tunnelChannels.size >= TUNNEL_MAX_CHANNELS || this.tunnelChannels.has(id)) {
        this.sendJson({ type: 'tcp_error', id, message: 'Too many tunnel channels or duplicate identifier' });
        return;
      }
      if (!isValidTunnelHost(value.host) || typeof value.port !== 'number'
        || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
        this.sendJson({ type: 'tcp_error', id, message: 'Invalid tunnel target' });
        return;
      }
      const host = value.host;
      const port = value.port;
      const state: TunnelChannelState = {
        id, forward: null, cancelled: false, closed: false, credit: TUNNEL_WINDOW,
        writeChain: Promise.resolve(), queuedBytes: 0, localEof: false, remoteEof: false,
      };
      this.tunnelChannels.set(id, state);
      try {
        const forward = await this.openForward(port, host, { openTimeoutMs: 15_000, idleTimeoutMs: 0 });
        if (state.cancelled || state.closed || this.isClosedPhase() || this.ws?.readyState !== WebSocket.OPEN) {
          state.closed = true;
          if (this.tunnelChannels.get(id) === state) this.tunnelChannels.delete(id);
          void forward.close().catch(() => undefined);
          return;
        }
        state.forward = forward;
        this.sendJson({ type: 'tcp_opened', id });
        void this.pumpTunnelChannel(state);
      } catch (error) {
        if (this.tunnelChannels.get(id) === state) this.tunnelChannels.delete(id);
        state.closed = true;
        if (!state.cancelled) {
          this.sendJson({ type: 'tcp_error', id, message: error instanceof Error ? error.message : 'Unable to open tunnel' });
        }
      }
      return;
    }
    if (value.type === 'tcp_reverse_open') {
      if (!this.validTunnelId(value.id)) {
        this.sendJson({ type: 'tcp_reverse_error', message: 'Invalid remote forwarding identifier' });
        return;
      }
      const id = value.id;
      if (!isValidTunnelHost(value.host) || typeof value.port !== 'number'
        || !Number.isInteger(value.port) || value.port < 0 || value.port > 65535) {
        this.sendJson({ type: 'tcp_reverse_error', id, message: 'Invalid remote forwarding target' });
        return;
      }
      if (this.reverseForwards.has(id)) {
        this.sendJson({ type: 'tcp_reverse_error', id, message: 'Duplicate remote forwarding identifier' });
        return;
      }
      if (this.reverseForwards.size >= TUNNEL_MAX_CHANNELS) {
        this.sendJson({ type: 'tcp_reverse_error', id, message: 'Too many remote forwarding ports' });
        return;
      }
      const bindHost = value.host;
      const requestedPort = value.port;
      if (requestedPort !== 0 && [...this.reverseForwards.values()].some((entry) => entry.requestedPort === requestedPort
        || entry.boundPort === requestedPort)) {
        this.sendJson({ type: 'tcp_reverse_error', id, message: 'Duplicate remote forwarding port' });
        return;
      }
      const state: ReverseForwardState = { id, bindHost, requestedPort, boundPort: null };
      this.reverseForwards.set(id, state);
      try {
        const boundPort = await this.requestTcpForward(bindHost, requestedPort);
        if (this.isClosedPhase() || this.ws?.readyState !== WebSocket.OPEN) {
          this.reverseForwards.delete(id);
          return;
        }
        if ([...this.reverseForwards.values()].some((entry) => entry !== state && entry.boundPort === boundPort)) {
          this.reverseForwards.delete(id);
          throw new Error('SSH server assigned a duplicate forwarded port');
        }
        state.boundPort = boundPort;
        this.sendJson({ type: 'tcp_reverse_opened', id, port: boundPort, host: bindHost });
      } catch (error) {
        this.reverseForwards.delete(id);
        if (!this.isClosedPhase()) {
          this.sendJson({ type: 'tcp_reverse_error', id, message: error instanceof Error ? error.message : 'Unable to bind remote port' });
        }
      }
      return;
    }
    if (value.type === 'tcp_reverse_ready') {
      if (!this.validTunnelId(value.id)) return;
      const state = this.reverseChannels.get(value.id);
      if (!state || state.closed || state.ready) return;
      state.ready = true;
      if (state.readyTimer) clearTimeout(state.readyTimer);
      state.readyTimer = null;
      void this.pumpReverseOutput(state);
      return;
    }
    if (value.type === 'tcp_close') {
      if (!this.validTunnelId(value.id)) return;
      const reverse = this.reverseChannels.get(value.id);
      if (reverse) { await this.closeReverseFromClient(reverse); return; }
      const state = this.tunnelChannels.get(value.id);
      if (!state) return;
      state.cancelled = true;
      this.finishTunnelChannel(state, false);
      return;
    }
    if (value.type === 'tcp_eof') {
      if (!this.validTunnelId(value.id)) return;
      const reverse = this.reverseChannels.get(value.id);
      if (reverse) {
        if (reverse.closed || reverse.clientEof) return;
        reverse.clientEof = true;
        if (reverse.channel.isOpen()) {
          try { await this.sendEncrypted(reverse.channel.buildEof()); } catch { /* channel may be closing */ }
        }
        return;
      }
      const state = this.tunnelChannels.get(value.id);
      if (!state || !state.forward || state.localEof || state.closed) return;
      state.localEof = true;
      try {
        await state.forward.endWrite();
      } catch {
        this.finishTunnelChannel(state, true);
        return;
      }
      if (state.remoteEof) this.finishTunnelChannel(state, true);
      return;
    }
    if (value.type === 'tcp_ack') {
      if (!this.validTunnelId(value.id)) return;
      const bytes = value.bytes;
      if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > TUNNEL_WINDOW) return;
      const reverse = this.reverseChannels.get(value.id);
      if (reverse && !reverse.closed) {
        reverse.credit = Math.min(TUNNEL_WINDOW, reverse.credit + bytes);
        const wake = reverse.wake;
        reverse.wake = undefined;
        wake?.();
        return;
      }
      const state = this.tunnelChannels.get(value.id);
      if (!state || state.closed) return;
      state.credit = Math.min(TUNNEL_WINDOW, state.credit + bytes);
      const wake = state.wake;
      state.wake = undefined;
      wake?.();
      return;
    }
    throw new Error('Unsupported tunnel control message');
  }

  private async handleTunnelBinary(message: ArrayBuffer): Promise<void> {
    if (message.byteLength < 5 || message.byteLength > TUNNEL_MAX_FRAME) {
      throw new Error('Invalid tunnel data frame');
    }
    const id = new DataView(message).getUint32(0, false);
    const reverse = this.reverseChannels.get(id);
    if (reverse) {
      await this.handleReverseBinary(reverse, message);
      return;
    }
    const state = this.tunnelChannels.get(id);
    if (!state || state.closed || !state.forward) return;
    const length = message.byteLength - 4;
    if (state.queuedBytes + length > TUNNEL_MAX_QUEUED) {
      this.sendJson({ type: 'tcp_error', id, message: 'Tunnel write queue limit exceeded' });
      this.finishTunnelChannel(state, false);
      return;
    }
    const data = new Uint8Array(message, 4, length).slice();
    const forward = state.forward;
    state.queuedBytes += length;
    const task = state.writeChain.then(async () => {
      if (state.closed) return;
      try {
        await forward.write(data);
      } finally {
        state.queuedBytes = Math.max(0, state.queuedBytes - length);
      }
      if (!state.closed) this.sendJson({ type: 'tcp_ack', id, bytes: length });
    }).catch((error: unknown) => {
      if (!state.closed) {
        this.sendJson({ type: 'tcp_error', id, message: error instanceof Error ? error.message : 'Tunnel write failed' });
        this.finishTunnelChannel(state, false);
      }
    });
    state.writeChain = task;
    await task;
  }

  private waitForTunnelCredit(state: { closed: boolean; wake?: () => void }): Promise<void> {
    if (state.closed) return Promise.resolve();
    return new Promise((resolve) => { state.wake = resolve; });
  }

  private sendTunnelFrame(state: { id: number; closed: boolean }, data: Uint8Array, offset: number, length: number): boolean {
    if (state.closed || this.ws?.readyState !== WebSocket.OPEN) return false;
    const frame = new Uint8Array(4 + length);
    new DataView(frame.buffer).setUint32(0, state.id, false);
    frame.set(data.subarray(offset, offset + length), 4);
    try {
      this.ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  private async pumpTunnelChannel(state: TunnelChannelState): Promise<void> {
    const forward = state.forward;
    if (!forward) return;
    const reader = forward.readable.getReader();
    try {
      for (;;) {
        if (state.closed) return;
        if (state.credit <= 0) {
          await this.waitForTunnelCredit(state);
          continue;
        }
        const { value, done } = await reader.read();
        if (state.closed) return;
        if (done) {
          state.remoteEof = true;
          if (state.localEof) this.finishTunnelChannel(state, true);
          else this.sendJson({ type: 'tcp_eof', id: state.id });
          return;
        }
        if (!value || value.length === 0) continue;
        for (let offset = 0; offset < value.length;) {
          const length = Math.min(TUNNEL_MAX_DATA, value.length - offset);
          while (!state.closed && state.credit < length) await this.waitForTunnelCredit(state);
          if (state.closed) return;
          if (!this.sendTunnelFrame(state, value, offset, length)) {
            this.finishTunnelChannel(state, false);
            return;
          }
          state.credit -= length;
          offset += length;
        }
      }
    } catch (error) {
      if (!state.closed) {
        this.sendJson({ type: 'tcp_error', id: state.id, message: error instanceof Error ? error.message : 'Tunnel closed' });
        this.finishTunnelChannel(state, false);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* channel already closed */ }
    }
  }

  private finishTunnelChannel(state: TunnelChannelState, notifyClosed: boolean): void {
    if (state.closed) return;
    state.closed = true;
    const wake = state.wake;
    state.wake = undefined;
    wake?.();
    if (this.tunnelChannels.get(state.id) === state) this.tunnelChannels.delete(state.id);
    void state.forward?.close().catch(() => undefined);
    if (notifyClosed) this.sendJson({ type: 'tcp_closed', id: state.id });
  }

  private async requestGlobal(payload: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
    if (!this.encryptor || this.phase !== 'ready') throw new Error('SSH connection is not ready');
    return new Promise((resolve, reject) => {
      const entry: PendingGlobalRequest = {
        kind: 'tcpip-forward', settled: false,
        resolve: (value) => resolve(value),
        reject: (error) => reject(error),
      };
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        reject(new Error('SSH server did not answer the remote forwarding request'));
      }, timeoutMs);
      this.pendingGlobalRequests.push(entry);
      void this.sendEncrypted(payload).catch((error: unknown) => {
        if (entry.settled) return;
        entry.settled = true;
        if (entry.timer) clearTimeout(entry.timer);
        const index = this.pendingGlobalRequests.indexOf(entry);
        if (index >= 0) this.pendingGlobalRequests.splice(index, 1);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  private async requestTcpForward(bindHost: string, port: number): Promise<number> {
    const payload = concat(
      new Uint8Array([SSH_MSG_GLOBAL_REQUEST]),
      encodeString('tcpip-forward'),
      new Uint8Array([1]),
      encodeString(bindHost),
      encodeUint32(port),
    );
    const response = await this.requestGlobal(payload, REVERSE_GLOBAL_TIMEOUT_MS);
    let boundPort = port;
    if (response.length === 5) boundPort = readUint32(response, 1);
    else if (response.length !== 1) throw new Error('Malformed tcpip-forward response');
    if (!Number.isInteger(boundPort) || boundPort < 1 || boundPort > 65535) {
      throw new Error('SSH server returned an invalid forwarded port');
    }
    return boundPort;
  }

  private allocateReverseChannelId(): number | null {
    for (let tries = 0; tries < 65536; tries++) {
      const id = this.reverseChannelNextId;
      this.reverseChannelNextId = id >= 0xffffffff ? 0x80000000 : id + 1;
      if (!this.channels.has(id) && !this.tunnelChannels.has(id) && !this.reverseChannels.has(id)
        && !this.reverseForwards.has(id)) return id;
    }
    return null;
  }

  private async rejectIncomingChannel(senderChannel: number, reason: number, description: string): Promise<void> {
    try {
      await this.sendEncrypted(SSHChannel.buildOpenFailure(senderChannel, reason, description));
    } catch { /* SSH session may already be closing */ }
  }

  private async handleChannelOpen(payload: Uint8Array): Promise<void> {
    if (payload.length < 5) throw new Error('Malformed SSH channel open');
    const typeField = this.readString(payload, 1);
    let offset = typeField.next;
    if (offset + 12 > payload.length) throw new Error('Malformed SSH channel open');
    const senderChannel = readUint32(payload, offset); offset += 4;
    const initialWindow = readUint32(payload, offset); offset += 4;
    const maxPacket = readUint32(payload, offset); offset += 4;
    if (maxPacket === 0) throw new Error('Malformed SSH channel open: zero maximum packet size');
    if (typeField.value !== 'forwarded-tcpip') {
      await this.rejectIncomingChannel(senderChannel, SSH_OPEN_UNKNOWN_CHANNEL_TYPE, 'Unsupported channel type');
      return;
    }
    if (this.config.mode !== 'tunnel') {
      await this.rejectIncomingChannel(senderChannel, SSH_OPEN_ADMINISTRATIVELY_PROHIBITED, 'Remote forwarding is disabled');
      return;
    }
    const connectedField = this.readString(payload, offset); offset = connectedField.next;
    if (offset + 4 > payload.length) throw new Error('Malformed forwarded-tcpip channel open');
    const connectedPort = readUint32(payload, offset); offset += 4;
    const originField = this.readString(payload, offset); offset = originField.next;
    if (offset + 4 !== payload.length) throw new Error('Malformed forwarded-tcpip channel open');
    const originPort = readUint32(payload, offset);
    if (connectedPort < 1 || connectedPort > 65535 || originPort > 65535) {
      throw new Error('Malformed forwarded-tcpip channel open');
    }
    const forward = [...this.reverseForwards.values()].find((entry) => entry.boundPort === connectedPort);
    if (!forward) {
      await this.rejectIncomingChannel(senderChannel, SSH_OPEN_CONNECT_FAILED, 'Remote forwarding is not registered');
      return;
    }
    if (this.reverseChannels.size >= TUNNEL_MAX_CHANNELS) {
      await this.rejectIncomingChannel(senderChannel, SSH_OPEN_RESOURCE_SHORTAGE, 'Too many remote forwarding channels');
      return;
    }
    const id = this.allocateReverseChannelId();
    if (id === null) {
      await this.rejectIncomingChannel(senderChannel, SSH_OPEN_RESOURCE_SHORTAGE, 'No remote forwarding channel identifiers available');
      return;
    }
    const channel = new SSHChannel();
    channel.acceptIncoming(id, senderChannel, initialWindow, maxPacket, REVERSE_CHANNEL_WINDOW);
    this.channels.set(id, channel);
    const state: ReverseChannelState = {
      id, forwardId: forward.id, channel,
      originHost: originField.value.slice(0, 255), originPort,
      ready: false, credit: TUNNEL_WINDOW, writeChain: Promise.resolve(), writeQueuedBytes: 0,
      closed: false, remoteEof: false, eofSent: false, remoteClosed: false, clientEof: false,
      pumping: false, queue: [], queueOffset: 0, queuedBytes: 0, readyTimer: null,
    };
    state.readyTimer = setTimeout(() => {
      if (!state.ready && !state.closed && this.reverseChannels.get(id) === state) {
        this.sendJson({ type: 'tcp_error', id, message: 'Remote forwarding setup timed out' });
        void this.closeReverseChannelState(state, false);
      }
    }, REVERSE_READY_TIMEOUT_MS);
    this.reverseChannels.set(id, state);
    try {
      await this.sendEncrypted(channel.buildOpenConfirmation());
      this.sendJson({
        type: 'tcp_reverse_connection', id, reverseId: forward.id,
        originHost: state.originHost, originPort,
      });
    } catch (error) {
      this.dropReverseChannel(state, true);
      throw error;
    }
  }

  private dropReverseChannel(state: ReverseChannelState, deleteChannel: boolean): void {
    state.closed = true;
    if (state.readyTimer) clearTimeout(state.readyTimer);
    state.readyTimer = null;
    if (this.reverseChannels.get(state.id) === state) this.reverseChannels.delete(state.id);
    const wake = state.wake;
    state.wake = undefined;
    wake?.();
    const writeWake = state.writeWake;
    state.writeWake = undefined;
    writeWake?.();
    state.queue.length = 0;
    state.queueOffset = 0;
    state.queuedBytes = 0;
    if (deleteChannel) this.channels.delete(state.id);
  }

  private async closeReverseChannelState(state: ReverseChannelState, sendEof: boolean): Promise<void> {
    if (state.closed) return;
    this.dropReverseChannel(state, false);
    const channel = state.channel;
    if (!channel.isOpen() || channel.hasSentClose()) return;
    try {
      if (sendEof && !state.clientEof) {
        state.clientEof = true;
        await this.sendEncrypted(channel.buildEof());
      }
    } catch { /* channel may already be closing */ }
    try { await this.sendEncrypted(channel.buildClose()); } catch { /* channel may already be closing */ }
  }

  private async closeReverseFromClient(state: ReverseChannelState): Promise<void> {
    if (state.closed) return;
    state.closed = true;
    if (state.readyTimer) clearTimeout(state.readyTimer);
    state.readyTimer = null;
    const wake = state.wake;
    state.wake = undefined;
    wake?.();
    const writeWake = state.writeWake;
    state.writeWake = undefined;
    writeWake?.();
    state.queue.length = 0;
    state.queueOffset = 0;
    state.queuedBytes = 0;
    const channel = state.channel;
    if (!channel.isOpen() || channel.hasSentClose()) {
      if (state.remoteClosed) this.dropReverseChannel(state, false);
      return;
    }
    try {
      if (!state.clientEof) {
        state.clientEof = true;
        await this.sendEncrypted(channel.buildEof());
      }
    } catch { /* channel may already be closing */ }
    try { await this.sendEncrypted(channel.buildClose()); } catch { /* channel may already be closing */ }
    if (state.remoteClosed) this.dropReverseChannel(state, false);
  }

  private queueReverseOutput(state: ReverseChannelState, output: Uint8Array): void {
    if (state.closed || output.length === 0) return;
    if (state.queuedBytes + output.length > REVERSE_CHANNEL_WINDOW + TUNNEL_MAX_DATA) {
      this.sendJson({ type: 'tcp_error', id: state.id, message: 'Remote forwarding receive queue limit exceeded' });
      void this.closeReverseChannelState(state, true);
      return;
    }
    state.queue.push(output.slice());
    state.queuedBytes += output.length;
    if (state.ready) void this.pumpReverseOutput(state);
  }

  private async pumpReverseOutput(state: ReverseChannelState): Promise<void> {
    if (state.pumping || state.closed || !state.ready) return;
    state.pumping = true;
    try {
      while (!state.closed && state.queue.length > 0) {
        if (state.credit <= 0) {
          await this.waitForTunnelCredit(state);
          continue;
        }
        const chunk = state.queue[0];
        const remaining = chunk.length - state.queueOffset;
        const length = Math.min(TUNNEL_MAX_DATA, remaining, state.credit);
        if (length <= 0) {
          await this.waitForTunnelCredit(state);
          continue;
        }
        if (!this.sendTunnelFrame(state, chunk, state.queueOffset, length)) {
          this.sendJson({ type: 'tcp_error', id: state.id, message: 'Tunnel is unavailable' });
          await this.closeReverseChannelState(state, true);
          return;
        }
        state.credit -= length;
        state.queueOffset += length;
        state.queuedBytes = Math.max(0, state.queuedBytes - length);
        if (state.queueOffset === chunk.length) {
          state.queue.shift();
          state.queueOffset = 0;
        }
      }
      if (state.closed) return;
      if (state.queue.length === 0) {
        const amount = state.channel.takeLocalWindowAdjustment(1);
        if (amount !== null && state.channel.isOpen() && !state.channel.hasSentClose()) {
          try {
            await this.sendEncrypted(state.channel.buildWindowAdjust(amount));
          } catch {
            await this.closeReverseChannelState(state, false);
            return;
          }
        }
        if (state.remoteEof && !state.eofSent) {
          state.eofSent = true;
          this.sendJson({ type: 'tcp_eof', id: state.id });
        }
        if (state.remoteClosed) {
          this.sendJson({ type: 'tcp_closed', id: state.id });
          this.dropReverseChannel(state, false);
        }
      }
    } catch (error) {
      if (!state.closed) {
        this.sendJson({ type: 'tcp_error', id: state.id, message: error instanceof Error ? error.message : 'Remote forwarding channel failed' });
        await this.closeReverseChannelState(state, false);
      }
    } finally {
      state.pumping = false;
    }
  }

  private waitForReverseWriteWindow(state: ReverseChannelState): Promise<void> {
    if (state.closed) return Promise.resolve();
    return new Promise((resolve) => { state.writeWake = resolve; });
  }

  private async handleReverseBinary(state: ReverseChannelState, message: ArrayBuffer): Promise<void> {
    if (state.closed || !state.ready) return;
    const length = message.byteLength - 4;
    if (length <= 0) return;
    if (state.writeQueuedBytes + length > TUNNEL_MAX_QUEUED) {
      this.sendJson({ type: 'tcp_error', id: state.id, message: 'Remote forwarding write queue limit exceeded' });
      await this.closeReverseChannelState(state, true);
      return;
    }
    const data = new Uint8Array(message, 4, length).slice();
    state.writeQueuedBytes += length;
    const task = state.writeChain.then(async () => {
      try {
        if (state.closed) return;
        let offset = 0;
        while (offset < data.length && !state.closed) {
          const chunk = state.channel.takeChannelDataChunk(data, offset);
          if (!chunk) {
            await this.waitForReverseWriteWindow(state);
            continue;
          }
          await this.sendChannelData(state.channel, chunk);
          offset += chunk.bytesConsumed;
        }
        if (!state.closed) this.sendJson({ type: 'tcp_ack', id: state.id, bytes: length });
      } finally {
        state.writeQueuedBytes = Math.max(0, state.writeQueuedBytes - length);
      }
    }).catch(async (error: unknown) => {
      if (!state.closed) {
        this.sendJson({ type: 'tcp_error', id: state.id, message: error instanceof Error ? error.message : 'Remote forwarding write failed' });
        await this.closeReverseChannelState(state, true);
      }
    });
    state.writeChain = task;
    await task;
  }

  private async handleReverseChannelMessage(type: number, payload: Uint8Array, state: ReverseChannelState): Promise<void> {
    if (state.closed) {
      if (type === SSH_MSG_CHANNEL_CLOSE) {
        state.channel.handleClose(payload);
        if (!state.channel.hasSentClose()) await this.sendEncrypted(state.channel.buildClose());
        this.channels.delete(state.id);
        this.dropReverseChannel(state, false);
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_DATA) {
      const output = state.channel.handleChannelData(payload);
      this.queueReverseOutput(state, output);
      return;
    }
    if (type === SSH_MSG_CHANNEL_EXTENDED_DATA) {
      this.sendJson({ type: 'tcp_error', id: state.id, message: 'Unexpected extended data on a remote forwarding channel' });
      await this.closeReverseChannelState(state, true);
      return;
    }
    if (type === SSH_MSG_CHANNEL_WINDOW_ADJUST) {
      state.channel.handleWindowAdjust(payload);
      const wake = state.writeWake;
      state.writeWake = undefined;
      wake?.();
      return;
    }
    if (type === SSH_MSG_CHANNEL_EOF) {
      state.channel.handleEof(payload);
      state.remoteEof = true;
      if (state.ready) void this.pumpReverseOutput(state);
      return;
    }
    if (type === SSH_MSG_CHANNEL_CLOSE) {
      state.channel.handleClose(payload);
      if (!state.channel.hasSentClose()) await this.sendEncrypted(state.channel.buildClose());
      this.channels.delete(state.id);
      state.remoteClosed = true;
      if (!state.ready) {
        this.sendJson({ type: 'tcp_closed', id: state.id });
        this.dropReverseChannel(state, false);
        return;
      }
      void this.pumpReverseOutput(state);
      return;
    }
  }

  async handleClientMessage(message: string | ArrayBuffer): Promise<void> {
    if (this.phase === 'closed') return;
    if (message instanceof ArrayBuffer) {
      if (this.config.mode === 'tunnel') { await this.handleTunnelBinary(message); return; }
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
    if (this.config.mode === 'tunnel') {
      await this.handleTunnelControl(value);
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
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.failReady(new Error('SSH session closed'));
    this.clearEphemeralKeys();
    if (this.pendingAgentSign) {
      clearTimeout(this.pendingAgentSign.timeout);
      const pending = this.pendingAgentSign;
      this.pendingAgentSign = null;
      pending.reject(new SSHAuthDefectError('SSH session closed'));
    }
    this.deferredOutbound = [];
    this.deferredOutboundBytes = 0;
    this.deferOutbound = false;
    this.rekeying = false;
    this.kexReplyReceived = false;
    this.newKeysReceived = false;
    this.strictKex = false;
    this.initialKexComplete = false;
    this.verifiedHostKeyFingerprint = null;
    this.ignoreNextKexPacket = false;
    for (const state of this.tunnelChannels.values()) {
      state.closed = true;
      state.wake?.();
      state.wake = undefined;
    }
    this.tunnelChannels.clear();
    for (const state of this.reverseChannels.values()) {
      state.closed = true;
      if (state.readyTimer) clearTimeout(state.readyTimer);
      state.readyTimer = null;
      const wake = state.wake;
      state.wake = undefined;
      wake?.();
      const writeWake = state.writeWake;
      state.writeWake = undefined;
      writeWake?.();
    }
    this.reverseChannels.clear();
    this.reverseForwards.clear();
    for (const request of this.pendingGlobalRequests) {
      if (request.timer) clearTimeout(request.timer);
      if (request.kind === 'tcpip-forward' && !request.settled) {
        request.settled = true;
        request.reject?.(new Error('SSH session closed'));
      }
    }
    this.pendingGlobalRequests.length = 0;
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
    this.sftpHandler?.dispose();
    this.sftpHandler = null;
    this.sftpChannel = null;
    this.clearPendingSFTPChannelOpen();
    this.clearPendingProcessChannelOpen();
    this.processChannel = null;
    this.processBuffer = '';
    this.processSnapshotSampler.reset();
    for (const kill of this.pendingProcessKillChannels.values()) {
      if (kill.timeout) clearTimeout(kill.timeout);
    }
    this.pendingProcessKillChannels.clear();
    if (this.systemProbe?.timeout) clearTimeout(this.systemProbe.timeout);
    this.systemProbe = null;
    this.channels.clear();
    try { this.sftpWebSocket?.close(normal ? 1000 : 1011, normal ? 'SSH session closed' : 'SSH session failed'); } catch { /* already closed */ }
    this.sftpWebSocket = null;
    try { this.processWebSocket?.close(normal ? 1000 : 1011, normal ? 'SSH session closed' : 'SSH session failed'); } catch { /* already closed */ }
    this.processWebSocket = null;
    this.pendingHostConfirmation?.resolve(false);
    this.pendingHostConfirmation = null;
    this.settleAuthPrompt(null);
    this.config.password = undefined;
    this.config.privateKey = undefined;
    this.config.certificate = undefined;
    try { this.writer?.releaseLock(); } catch { /* already released */ }
    this.writer = null;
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
        if (value.length > 0) await this.consume(value);
      }
    } catch (error) {
      this.fail(error, 'read_error');
    } finally {
      try { reader.releaseLock(); } catch { /* ignored */ }
    }
  }

  private async consume(data: Uint8Array): Promise<void> {
    if (this.phase === 'version') {
      const merged = new Uint8Array(this.versionBuffer.length + data.length);
      merged.set(this.versionBuffer);
      merged.set(data, this.versionBuffer.length);
      if (merged.length > MAX_VERSION_BYTES) throw new Error('SSH identification banner is too large');
      this.versionBuffer = merged;
      let start = 0;
      while (true) {
        const newline = this.versionBuffer.indexOf(0x0a, start);
        if (newline < 0) return;
        const bytes = this.versionBuffer.subarray(start, newline + 1);
        start = newline + 1;
        const line = this.decoder.decode(bytes).replace(/\r?\n$/, '');
        if (!line.startsWith('SSH-')) continue;
        if (!isSSH2Identification(line)) throw new Error('The server does not support SSH 2.0');
        this.transport.setRemoteVersion(line);
        const remaining = this.versionBuffer.subarray(start);
        this.versionBuffer = new Uint8Array();
        this.phase = 'kex';
        this.status('version_ready', 'Version exchange complete; negotiating keys');
        await this.startKex();
        if (remaining.length > 0) {
          this.parser.feed(remaining);
          await this.processPackets();
        }
        return;
      }
    }
    this.parser.feed(data);
    await this.processPackets();
  }

  private async startKex(): Promise<void> {
    this.localKex = KEXInitBuilder.build(undefined, undefined, Boolean(this.config.hostCaKey));
    await this.sendPlain(this.localKex);
  }

  private async processPackets(): Promise<void> {
    while (this.phase !== 'closed') {
      // NEWKEYS may enable inbound encryption while this same TCP chunk still
      // contains encrypted packets, so recompute framing on every iteration.
      const spec = this.decryptor ? getCipherSpec(this.cipherS2CActive) : null;
      const mac = this.decryptor ? getMacSpec(this.macS2CActive) : null;
      const packet = await this.parser.nextPacket(
        spec?.blockSize ?? 8,
        this.decryptor ? (data, sequence, aad, commit) => this.decryptor!.decrypt(data, sequence, aad, commit) : (data) => data,
        spec?.aead ? 'gcm' : mac?.etm ? 'etm' : 'standard',
        mac?.length ?? 0,
        this.verifier ? (data, mac, sequence) => this.verifier!.verify(data, sequence, mac) : undefined,
      );
      if (!packet) return;
      await this.handlePacket(packet);
    }
  }

  private async handlePacket(packet: SSHPacket): Promise<void> {
    const type = packet.payload[0];
    if (this.firstReceivedPacketType === null) this.firstReceivedPacketType = type;
    this.receivedPacketCount++;
    if (this.strictKex && !this.initialKexComplete) {
      if (this.receivedPacketCount > 0xffffffff) {
        throw new SSHKeyExchangeError('Strict KEX violation: SSH sequence number wrapped during initial key exchange');
      }
      if (!this.isAllowedStrictInitialKexMessage(type)) {
        throw new SSHKeyExchangeError(`Strict KEX violation: unexpected SSH message ${type} during initial key exchange`);
      }
    }
    if (type === SSH_MSG_DISCONNECT) {
      this.validateDisconnect(packet.payload);
      this.status('remote_closed', 'The SSH server closed the connection');
      this.close(true);
      return;
    }
    if (type === SSH_MSG_IGNORE) {
      const data = this.readBytes(packet.payload, 1);
      if (data.next !== packet.payload.length) throw new Error('Malformed SSH ignore message');
      return;
    }
    if (type === SSH_MSG_DEBUG) {
      this.validateDebug(packet.payload);
      return;
    }
    if (type === SSH_MSG_UNIMPLEMENTED) {
      if (packet.payload.length !== 5) throw new Error('Malformed SSH unimplemented message');
      return;
    }
    if (type === SSH_MSG_GLOBAL_REQUEST) {
      await this.handleGlobalRequest(packet.payload);
      return;
    }
    if (type === SSH_MSG_REQUEST_SUCCESS || type === SSH_MSG_REQUEST_FAILURE) {
      this.keepalivePending = 0;
      const pending = this.pendingGlobalRequests.shift();
      if (!pending) return;
      if (pending.kind === 'keepalive') {
        this.keepalivePending = Math.max(0, this.keepalivePending - 1);
        return;
      }
      if (pending.timer) clearTimeout(pending.timer);
      pending.timer = undefined;
      if (pending.settled) return;
      pending.settled = true;
      if (type === SSH_MSG_REQUEST_SUCCESS) pending.resolve?.(packet.payload);
      else pending.reject?.(new Error('SSH server rejected remote port forwarding'));
      return;
    }
    if (type === SSH_MSG_KEXINIT) {
      if (this.phase === 'kex' || this.phase === 'host-confirm') {
        await this.handleKex(type, packet.payload);
      } else if (this.rekeying) {
        throw new SSHKeyExchangeError('Duplicate SSH KEXINIT during key re-exchange');
      } else {
        await this.beginRekey(type, packet.payload);
      }
      return;
    }
    if (this.rekeying) {
      if (type === SSH_MSG_KEX_ECDH_REPLY || type === SSH_MSG_NEWKEYS || (type >= 30 && type <= 49)) {
        await this.handleKex(type, packet.payload);
        return;
      }
      // RFC 4253 section 7.1 forbids non-KEX messages after sending KEXINIT
      // until NEWKEYS. Generic transport messages were handled above.
      throw new Error(`Unexpected SSH message ${type} during key re-exchange`);
    }
    if (this.phase === 'kex' || this.phase === 'host-confirm') await this.handleKex(type, packet.payload);
    else if (this.phase === 'auth') await this.handleAuth(type, packet.payload);
    else if (this.phase === 'pty' || this.phase === 'shell' || this.phase === 'ready') await this.handleChannel(type, packet.payload);
  }

  private isAllowedStrictInitialKexMessage(type: number): boolean {
    if (type === SSH_MSG_KEXINIT || type === SSH_MSG_KEX_ECDH_REPLY
      || type === SSH_MSG_NEWKEYS || type === SSH_MSG_DISCONNECT) return true;
    // A wrong first_kex_packet_follows guess is discarded once; it may use any
    // KEX method message number (30-49).
    return this.ignoreNextKexPacket && type >= 30 && type <= 49;
  }

  private async beginRekey(type: number, payload: Uint8Array): Promise<void> {
    if (!this.sessionId || !this.encryptor) {
      throw new Error('Received SSH KEXINIT before the initial key exchange completed');
    }
    this.rekeying = true;
    this.deferOutbound = true;
    this.remoteKex = null;
    this.localKex = null;
    this.kexName = null;
    this.hostKeyAlgorithm = null;
    this.kexReplyReceived = false;
    this.newKeysReceived = false;
    this.ignoreNextKexPacket = false;
    this.clearEphemeralKeys();
    this.status('rekey_started', 'SSH key re-exchange started');
    this.localKex = KEXInitBuilder.build(undefined, undefined, Boolean(this.config.hostCaKey));
    await this.sendKexControlPacket(this.localKex);
    await this.handleKex(type, payload);
  }

  private async handleKex(type: number, payload: Uint8Array): Promise<void> {
    if (this.ignoreNextKexPacket) {
      this.ignoreNextKexPacket = false;
      return;
    }
    if (type === SSH_MSG_KEXINIT) {
      if (this.remoteKex) throw new SSHKeyExchangeError('Duplicate SSH KEXINIT');
      if (!this.localKex) throw new Error('Missing local SSH KEXINIT');
      this.remoteKex = payload;
      const client = parseKEXInit(this.localKex);
      const server = parseKEXInit(payload);
      if (!this.initialKexComplete && !this.rekeying && server.kexAlgorithms.some(isStrictKexServerMarker)) {
        if (this.firstReceivedPacketType !== SSH_MSG_KEXINIT) {
          throw new SSHKeyExchangeError('Strict KEX violation: server KEXINIT was not the first packet received');
        }
        this.strictKex = true;
      }
      this.kexName = negotiate(filterExtInfo(client.kexAlgorithms), filterExtInfo(server.kexAlgorithms), 'key exchange algorithm');
      this.hostKeyAlgorithm = negotiate(client.hostKeyAlgorithms, server.hostKeyAlgorithms, 'host key algorithm');
      this.ignoreNextKexPacket = server.firstKexPacketFollows
        && (filterExtInfo(server.kexAlgorithms)[0] !== this.kexName || server.hostKeyAlgorithms[0] !== this.hostKeyAlgorithm);
      this.cipherC2S = negotiate(client.encryptionC2S, server.encryptionC2S, 'client cipher');
      this.cipherS2C = negotiate(client.encryptionS2C, server.encryptionS2C, 'server cipher');
      // OpenSSH AEAD ciphers authenticate packets internally, independently per direction.
      this.macC2S = getCipherSpec(this.cipherC2S).aead
        ? 'none' : negotiate(client.macC2S, server.macC2S, 'client MAC');
      this.macS2C = getCipherSpec(this.cipherS2C).aead
        ? 'none' : negotiate(client.macS2C, server.macS2C, 'server MAC');
      if (negotiate(client.compressionC2S, server.compressionC2S, 'client compression') !== 'none'
        || negotiate(client.compressionS2C, server.compressionS2C, 'server compression') !== 'none') {
        throw new Error('SSH compression is not supported');
      }
      if (!this.rekeying) {
        // Initial exchange has no active cipher yet; activate immediately.
        this.cipherC2SActive = this.cipherC2S;
        this.cipherS2CActive = this.cipherS2C;
        this.macC2SActive = this.macC2S;
        this.macS2CActive = this.macS2C;
        this.status('kex_negotiated', this.kexName);
      }
    }
    if (type === SSH_MSG_KEXINIT || type === SSH_MSG_KEX_ECDH_REPLY) {
      if (type === SSH_MSG_KEX_ECDH_REPLY && this.kexReplyReceived) {
        throw new SSHKeyExchangeError('Duplicate SSH key exchange reply');
      }
      try {
        if (type === SSH_MSG_KEXINIT) await this.sendEcdhInit();
        else await this.handleEcdhReply(payload);
      } catch (error) {
        if (this.kexName === KEX_ALGORITHM_MLKEM768X25519_SHA256) {
          // RFC 4253 / RFC 10042: SSH_DISCONNECT_KEY_EXCHANGE_FAILED (3).
          const disconnect = concat(new Uint8Array([SSH_MSG_DISCONNECT]), encodeUint32(3),
            encodeString('SSH key exchange failed'), encodeString(''));
          try {
            await this.sendKexControlPacket(disconnect);
          } catch { /* The transport may already be closed. */ }
          // A failed negotiated hybrid exchange is terminal; never reconnect
          // repeatedly or silently renegotiate a weaker algorithm.
          if (!(error instanceof SSHAuthDefectError)) {
            throw new SSHKeyExchangeError(error instanceof Error ? error.message : 'SSH key exchange failed');
          }
        }
        throw error;
      } finally {
        if (type === SSH_MSG_KEX_ECDH_REPLY) this.clearEphemeralKeys();
      }
      if (type === SSH_MSG_KEX_ECDH_REPLY) this.kexReplyReceived = true;
      return;
    }
    if (type === SSH_MSG_NEWKEYS) {
      if (!this.kexReplyReceived || this.newKeysReceived || !this.keys || !this.encryptor) {
        throw new Error('Received NEWKEYS before completing key exchange');
      }
      this.newKeysReceived = true;
      this.cipherS2CActive = this.cipherS2C;
      this.macS2CActive = this.macS2C;
      // The server's new keys apply only to subsequent inbound packets.
      await this.enableInboundEncryption();
      if (this.strictKex) this.parser.resetSequence();
      if (this.rekeying) {
        this.rekeying = false;
        this.kexReplyReceived = false;
        this.newKeysReceived = false;
        this.clearEphemeralKeys();
        this.status('rekey_complete', 'SSH key re-exchange complete');
        await this.flushDeferredOutbound();
        return;
      }
      this.initialKexComplete = true;
      this.kexReplyReceived = false;
      this.newKeysReceived = false;
      this.phase = 'auth';
      this.status('authenticating', 'Encrypted transport established; authenticating');
      await this.sendEncrypted(new Uint8Array([SSH_MSG_SERVICE_REQUEST, ...encodeString('ssh-userauth')]));
      return;
    }
    if (this.rekeying) throw new SSHKeyExchangeError(`Unexpected SSH key exchange message ${type}`);
  }

  private async sendEcdhInit(): Promise<void> {
    if (this.kexName === KEX_ALGORITHM_MLKEM768X25519_SHA256) {
      this.hybridPair = await MlKem768X25519KeyExchange.generateKeyPair();
      this.clientPublic = this.hybridPair.publicKey;
      await this.sendKexControlPacket(MlKem768X25519KeyExchange.buildInit(this.clientPublic));
      return;
    }
    if (this.kexName && isCurve25519KEXAlgorithm(this.kexName)) {
      this.curvePair = await Curve25519KeyExchange.generateKeyPair();
      this.clientPublic = await Curve25519KeyExchange.exportRawPublicKey(this.curvePair);
      await this.sendKexControlPacket(Curve25519KeyExchange.buildInit(this.clientPublic));
      return;
    }
    if (this.kexName === KEX_ALGORITHM_ECDH_NISTP256) {
      this.ecdhPair = await ECDHKeyExchange.generateKeyPair();
      this.clientPublic = await ECDHKeyExchange.exportRawPublicKey(this.ecdhPair);
      await this.sendKexControlPacket(ECDHKeyExchange.buildInit(this.clientPublic));
      return;
    }
    throw new Error(`Unsupported key exchange algorithm: ${this.kexName ?? 'none'}`);
  }

  private async handleEcdhReply(payload: Uint8Array): Promise<void> {
    if (!this.kexName || !this.clientPublic || !this.localKex || !this.remoteKex) throw new Error('Unexpected key exchange reply');
    const { hostKey, serverRawPublicKey, signature } = this.kexName === KEX_ALGORITHM_MLKEM768X25519_SHA256
      ? MlKem768X25519KeyExchange.parseReply(payload)
      : ECDHKeyExchange.parseReply(payload);
    let sharedSecret: Uint8Array;
    let hash: Uint8Array;
    if (this.kexName === KEX_ALGORITHM_MLKEM768X25519_SHA256) {
      const pair = this.hybridPair;
      this.hybridPair = null;
      if (!pair) throw new Error('Missing hybrid key exchange key');
      sharedSecret = await MlKem768X25519KeyExchange.computeSharedSecret(pair, serverRawPublicKey);
      // Same SHA-256 transcript as X25519, but with the hybrid SSH string K.
      hash = await Curve25519KeyExchange.computeExchangeHash(this.transport.getLocalVersion(), this.transport.getRemoteVersion(), this.localKex, this.remoteKex, hostKey, this.clientPublic, serverRawPublicKey, sharedSecret);
    } else if (isCurve25519KEXAlgorithm(this.kexName)) {
      if (!this.curvePair) throw new Error('Missing Curve25519 key');
      sharedSecret = await Curve25519KeyExchange.computeSharedSecret(this.curvePair.privateKey, serverRawPublicKey);
      hash = await Curve25519KeyExchange.computeExchangeHash(this.transport.getLocalVersion(), this.transport.getRemoteVersion(), this.localKex, this.remoteKex, hostKey, this.clientPublic, serverRawPublicKey, sharedSecret);
    } else {
      if (!this.ecdhPair) throw new Error('Missing ECDH key');
      sharedSecret = await ECDHKeyExchange.computeSharedSecret(this.ecdhPair.privateKey, serverRawPublicKey);
      hash = await ECDHKeyExchange.computeExchangeHash(this.transport.getLocalVersion(), this.transport.getRemoteVersion(), this.localKex, this.remoteKex, hostKey, this.clientPublic, serverRawPublicKey, sharedSecret);
    }
    const keyTypeLength = readUint32(hostKey, 0);
    if (keyTypeLength > 128 || keyTypeLength + 4 > hostKey.length) throw new Error('Malformed SSH host key');
    const keyType = this.decoder.decode(hostKey.subarray(4, 4 + keyTypeLength));
    const isCertificate = isHostCertificateKeyType(keyType);
    let signedKey = hostKey;
    let verifiedByCertificate = false;
    let expectedSignatureAlgorithm = this.hostKeyAlgorithm;
    if (isCertificate) {
      if (!this.hostKeyAlgorithm || !isHostCertificateAlgorithmCompatible(this.hostKeyAlgorithm, keyType)) {
        throw new Error(`Server used ${keyType}, but negotiated ${this.hostKeyAlgorithm ?? 'no host key algorithm'}`);
      }
      if (!this.config.hostCaKey) throw new SSHAuthDefectError('Server presented a host certificate but no host CA key is configured');
      try {
        this.hostCaKey ??= parseHostCaKey(this.config.hostCaKey);
        const certificate = parseSSHHostCertificateBlob(hostKey);
        await verifyHostCertificate({ certificate, caKey: this.hostCaKey, hostname: this.config.host });
        signedKey = certificate.publicKeyBlob;
      } catch (error) {
        throw new SSHAuthDefectError(error instanceof Error ? error.message : String(error));
      }
      expectedSignatureAlgorithm = hostCertificateSignatureAlgorithm(this.hostKeyAlgorithm);
      if (!expectedSignatureAlgorithm) throw new Error(`Unsupported host certificate algorithm: ${this.hostKeyAlgorithm}`);
      verifiedByCertificate = true;
    } else if (!this.isHostKeyAlgorithmCompatible(this.hostKeyAlgorithm, keyType)) {
      throw new Error(`Server used ${keyType}, but negotiated ${this.hostKeyAlgorithm ?? 'no host key algorithm'}`);
    }
    const fingerprint = `SHA256:${this.base64(new Uint8Array(await crypto.subtle.digest('SHA-256', toBufferSource(signedKey))))}`;
    if (!await this.verifyHostSignature(signedKey, signature, hash, expectedSignatureAlgorithm)) throw new SSHAuthDefectError('SSH host key signature verification failed');
    if (this.rekeying) {
      if (this.verifiedHostKeyFingerprint !== fingerprint) {
        throw new SSHKeyExchangeError('Server host key changed during SSH key re-exchange');
      }
    } else if (verifiedByCertificate) {
      const trust = classifyHostKey(this.config.expectedFingerprint, fingerprint);
      if (trust === 'trusted' || trust === 'first-seen') {
        this.sendJson({ type: 'host_key', fingerprint, keyType, trusted: true, verifiedBy: 'certificate' });
      } else if (!await this.confirmHostKey(fingerprint, keyType, this.config.expectedFingerprint)) {
        throw new SSHAuthDefectError('Host key was not accepted');
      }
      this.status('host_key_verified', `Host certificate verified (${keyType})`);
      this.verifiedHostKeyFingerprint = fingerprint;
    } else {
      const trust = classifyHostKey(this.config.expectedFingerprint, fingerprint);
      if (trust === 'trusted') {
        this.sendJson({ type: 'host_key', fingerprint, keyType, trusted: true });
      } else if (!await this.confirmHostKey(fingerprint, keyType, trust === 'changed' ? this.config.expectedFingerprint : undefined)) {
        throw new SSHAuthDefectError('Host key was not accepted');
      }
      this.status('host_key_verified', `Host key verified (${keyType})`);
      this.verifiedHostKeyFingerprint = fingerprint;
    }

    this.sessionId ??= hash;
    const c2s = getCipherSpec(this.cipherC2S);
    const s2c = getCipherSpec(this.cipherS2C);
    this.keys = await KeyDerivation.deriveKeys(
      sharedSecret,
      hash,
      this.sessionId,
      c2s.ivLength,
      s2c.ivLength,
      getMacSpec(this.macC2S).keyLength,
      getMacSpec(this.macS2C).keyLength,
      c2s.keyLength,
      s2c.keyLength,
    );
    // Each direction switches independently at its NEWKEYS boundary. Sending
    // ours now also works with servers that wait before sending their NEWKEYS.
    await this.sendKexControlPacket(new Uint8Array([SSH_MSG_NEWKEYS]));
    this.cipherC2SActive = this.cipherC2S;
    this.macC2SActive = this.macC2S;
    await this.enableOutboundEncryption();
  }

  private clearEphemeralKeys(): void {
    this.hybridPair = null;
    this.curvePair = null;
    this.ecdhPair = null;
    this.clientPublic = null;
  }

  private async confirmHostKey(fingerprint: string, keyType: string, expectedFingerprint?: string): Promise<boolean> {
    this.phase = 'host-confirm';
    this.status('host_key_confirmation', 'Confirm this host key before credentials are sent');
    if (this.hooks?.confirmHostKey) {
      const accepted = await this.hooks.confirmHostKey(fingerprint, keyType, expectedFingerprint);
      if (accepted && (this.phase as Phase) !== 'closed') this.phase = 'kex';
      return accepted;
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (accepted: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (this.pendingHostConfirmation?.fingerprint === fingerprint) this.pendingHostConfirmation = null;
        if (accepted && (this.phase as Phase) !== 'closed') this.phase = 'kex';
        resolve(accepted);
      };
      const timeout = setTimeout(() => finish(false), 30_000);
      this.pendingHostConfirmation = { fingerprint, resolve: finish };
      // Register the decision handler before notifying the browser.
      this.sendJson({ type: 'host_key', fingerprint, keyType, trusted: false, expectedFingerprint });
    });
  }

  private async verifyHostSignature(hostKey: Uint8Array, signature: Uint8Array, hash: Uint8Array, expectedAlgorithm: string | null): Promise<boolean> {
    let offset = 0;
    const keyType = this.readString(hostKey, offset); offset = keyType.next;
    let sigOffset = 0;
    const signatureType = this.readString(signature, sigOffset); sigOffset = signatureType.next;
    const signatureField = this.readBytes(signature, sigOffset);
    if (signatureField.next !== signature.length) throw new Error('Malformed SSH host signature');
    const rawSignature = signatureField.value;
    if (keyType.value === COMPOSITE_HOST_KEY) {
      if (expectedAlgorithm !== COMPOSITE_HOST_KEY || signatureType.value !== COMPOSITE_HOST_KEY) {
        throw new Error('Composite host key or signature does not match the negotiated algorithm');
      }
      return verifyCompositeHostSignature(hostKey, offset, rawSignature, hash);
    }
    if (keyType.value === 'ssh-ed25519') {
      if (expectedAlgorithm !== 'ssh-ed25519' || signatureType.value !== 'ssh-ed25519') throw new Error('Ed25519 host key or signature does not match the negotiated algorithm');
      const keyField = this.readBytes(hostKey, offset);
      if (keyField.next !== hostKey.length || keyField.value.length !== 32 || rawSignature.length !== 64) throw new Error('Malformed Ed25519 host key or signature');
      const rawKey = keyField.value;
      const key = await crypto.subtle.importKey('raw', toBufferSource(rawKey), { name: 'Ed25519' }, false, ['verify']);
      return crypto.subtle.verify('Ed25519', key, toBufferSource(rawSignature), toBufferSource(hash));
    }
    if (keyType.value.startsWith('ecdsa-sha2-nistp')) {
      if (expectedAlgorithm !== keyType.value || signatureType.value !== keyType.value) throw new Error('ECDSA host key or signature does not match the negotiated algorithm');
      const curveName = this.readString(hostKey, offset); offset = curveName.next;
      const keyField = this.readBytes(hostKey, offset);
      if (keyField.next !== hostKey.length) throw new Error('Malformed ECDSA host key');
      const rawKey = keyField.value;
      const curve = keyType.value.endsWith('256') ? 'P-256' : keyType.value.endsWith('384') ? 'P-384' : 'P-521';
      if (curveName.value !== keyType.value.replace('ecdsa-sha2-', '')) throw new Error('ECDSA curve name does not match the host key type');
      const digest = curve === 'P-256' ? 'SHA-256' : curve === 'P-384' ? 'SHA-384' : 'SHA-512';
      const coordinateBytes = curve === 'P-256' ? 32 : curve === 'P-384' ? 48 : 66;
      const key = await crypto.subtle.importKey('raw', toBufferSource(rawKey), { name: 'ECDSA', namedCurve: curve }, false, ['verify']);
      return crypto.subtle.verify({ name: 'ECDSA', hash: digest }, key, toBufferSource(this.sshEcdsaToRaw(rawSignature, coordinateBytes)), toBufferSource(hash));
    }
    if (keyType.value === 'ssh-rsa') {
      if (signatureType.value !== 'rsa-sha2-256' && signatureType.value !== 'rsa-sha2-512') throw new Error(`Unsupported RSA host signature type: ${signatureType.value}`);
      if (signatureType.value !== expectedAlgorithm) throw new Error(`RSA signature ${signatureType.value} does not match negotiated ${expectedAlgorithm}`);
      const exponent = this.readBytes(hostKey, offset); offset = exponent.next;
      const modulusField = this.readBytes(hostKey, offset);
      if (modulusField.next !== hostKey.length || exponent.value.length === 0 || modulusField.value.length === 0) throw new Error('Malformed RSA host key');
      const modulus = modulusField.value;
      const digest = signatureType.value === 'rsa-sha2-512' ? 'SHA-512' : 'SHA-256';
      const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', e: this.base64UrlUnsigned(exponent.value), n: this.base64UrlUnsigned(modulus), ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: digest }, false, ['verify']);
      return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, toBufferSource(rawSignature), toBufferSource(hash));
    }
    throw new Error(`Unsupported host key type: ${keyType.value}`);
  }

  private async enableOutboundEncryption(): Promise<void> {
    if (!this.keys) throw new Error('Session keys are not available');
    const c2s = getCipherSpec(this.cipherC2SActive);
    this.encryptor = c2s.mode === 'gcm'
      ? new SSHAESGCMCipher(this.keys.encKeyClientToServer.subarray(0, c2s.keyLength), this.keys.ivClientToServer)
      : new SSHAESCTRCipher(this.keys.encKeyClientToServer.subarray(0, c2s.keyLength), this.keys.ivClientToServer);
    await this.encryptor.init();
    if (!c2s.aead) { this.signer = new SSHHMAC(this.macC2SActive, this.keys.integrityKeyC2S); await this.signer.init(); }
  }

  private async enableInboundEncryption(): Promise<void> {
    if (!this.keys) throw new Error('Session keys are not available');
    const s2c = getCipherSpec(this.cipherS2CActive);
    this.decryptor = s2c.mode === 'gcm'
      ? new SSHAESGCMCipher(this.keys.encKeyServerToClient.subarray(0, s2c.keyLength), this.keys.ivServerToClient)
      : new SSHAESCTRCipher(this.keys.encKeyServerToClient.subarray(0, s2c.keyLength), this.keys.ivServerToClient);
    await this.decryptor.init();
    if (!s2c.aead) { this.verifier = new SSHHMAC(this.macS2CActive, this.keys.integrityKeyS2C); await this.verifier.init(); }
  }

  private async handleAuth(type: number, payload: Uint8Array): Promise<void> {
    if (type === SSH_MSG_EXT_INFO) {
      if (this.authRequestSent) throw new Error('Unexpected SSH extension information after authentication started');
      this.serverSigAlgs = parseServerSigAlgs(payload);
      return;
    }
    if (type === SSH_MSG_SERVICE_ACCEPT) {
      const service = this.readString(payload, 1);
      if (service.next !== payload.length || service.value !== 'ssh-userauth') throw new Error('Invalid SSH user authentication service acceptance');
      if (this.authRequestSent) throw new Error('Duplicate SSH user authentication service acceptance');
      const request = this.config.authMethod === 'publickey'
        ? await SSHAuth.buildPublicKeyAuthRequest(this.config.username, this.config.privateKey!, this.sessionId!, this.serverSigAlgs, this.config.keyPassphrase, this.config.certificate)
        : this.config.authMethod === 'agent'
          ? await SSHAuth.buildAgentPublicKeyAuthRequest(
            this.config.username, this.config.agentPublicKey!, this.sessionId!, this.serverSigAlgs,
            (algorithm, dataToSign) => this.requestAgentSignature(algorithm, dataToSign),
          )
          : SSHAuth.buildPasswordAuthRequest(this.config.username, this.config.password!);
      if (this.phase === 'closed') return;
      this.authRequestSent = true;
      // 私钥与口令一经使用即从内存清除，避免后续交互期间泄漏。
      if (this.config.authMethod === 'publickey') { this.config.privateKey = undefined; this.config.keyPassphrase = undefined; this.config.certificate = undefined; }
      else if (this.config.authMethod === 'agent') { this.config.agentPublicKey = undefined; }
      await this.sendEncrypted(request);
      return;
    }
    if (type === SSH_MSG_USERAUTH_INFO_REQUEST) {
      if (this.passwordAuthMethod !== 'keyboard-interactive' || !this.authRequestSent) {
        throw new Error('Unexpected SSH keyboard-interactive challenge');
      }
      this.keyboardInteractiveRounds++;
      if (this.keyboardInteractiveRounds > MAX_KEYBOARD_INTERACTIVE_ROUNDS) {
        throw new SSHAuthDefectError('Too many SSH keyboard-interactive challenge rounds');
      }
      const challenge = SSHAuth.parseKeyboardInteractiveChallenge(payload);
      let responses: string[];
      if (challenge.prompts.length === 0) {
        responses = [];
      } else if (!this.keyboardInteractivePasswordSent
        && this.config.password !== undefined
        && SSHAuth.isSupportedPasswordPrompt(challenge, { username: this.config.username, host: this.config.host })) {
        responses = [this.config.password];
        this.keyboardInteractivePasswordSent = true;
        this.config.password = undefined;
      } else {
        // 首次交互提示出现后，不再自动复用已保存口令，全部改为用户输入。
        this.keyboardInteractivePasswordSent = true;
        this.config.password = undefined;
        const answers = await this.promptKeyboardInteractive(challenge);
        if (this.phase === 'closed') return;
        if (answers === null) throw new SSHAuthDefectError('SSH keyboard-interactive authentication was cancelled or timed out');
        responses = this.validateKeyboardInteractiveAnswers(answers, challenge.prompts.length);
      }
      await this.sendEncrypted(SSHAuth.buildKeyboardInteractiveResponse(responses));
      return;
    }
    if (type === SSH_MSG_USERAUTH_SUCCESS) {
      if (payload.length !== 1) throw new Error('Malformed SSH authentication success');
      if (!this.authRequestSent) throw new Error('SSH authentication completed before credentials were sent');
      this.config.password = undefined;
      this.config.privateKey = undefined;
      this.config.certificate = undefined;
      this.config.agentPublicKey = undefined;
      if (this.config.mode === 'forward' || this.config.mode === 'tunnel' || this.config.mode === 'sftp') {
        this.phase = 'ready';
        this.markTransportReady();
        this.startKeepalive();
        this.sendJson({ type: 'ready' });
        if (this.config.mode === 'sftp' && this.sftpAttachUrl) this.sendJson({ type: 'sftp_attach', url: this.sftpAttachUrl });
        return;
      }
      this.status('auth_success', 'SSH authentication succeeded; opening terminal');
      this.phase = 'pty';
      this.startKeepalive();
      await this.sendEncrypted(this.shellChannel.buildOpenSession(0));
      return;
    }
    if (type === SSH_MSG_USERAUTH_FAILURE) {
      if (!this.authRequestSent) throw new Error('SSH authentication failed before credentials were sent');
      const { methods, partialSuccess } = this.validateAuthFailure(payload);
      this.config.agentPublicKey = undefined;
      if (partialSuccess) {
        if (methods.includes('keyboard-interactive')) {
          if (this.keyboardInteractiveRounds >= MAX_KEYBOARD_INTERACTIVE_ROUNDS) {
            throw new SSHAuthDefectError('Too many SSH keyboard-interactive authentication rounds');
          }
          this.keyboardInteractiveRounds++;
          this.passwordAuthMethod = 'keyboard-interactive';
          // 已通过前一因素的凭据不再保留或自动复用，后续提示必须由用户输入。
          this.config.password = undefined;
          this.keyboardInteractivePasswordSent = true;
          await this.sendEncrypted(SSHAuth.buildKeyboardInteractiveAuthRequest(this.config.username));
          return;
        }
        this.config.password = undefined;
        throw new SSHAuthDefectError('SSH authentication requires an unsupported additional factor');
      }
      if (this.config.authMethod === 'password'
        && this.passwordAuthMethod === 'password'
        && this.config.password !== undefined
        && methods.includes('keyboard-interactive')) {
        this.passwordAuthMethod = 'keyboard-interactive';
        await this.sendEncrypted(SSHAuth.buildKeyboardInteractiveAuthRequest(this.config.username));
        return;
      }
      this.config.password = undefined;
      throw new SSHAuthDefectError('SSH authentication failed');
    }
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
      const encodedData = this.base64(dataToSign);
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

  private validateKeyboardInteractiveAnswers(value: unknown, promptCount: number): string[] {
    if (!Array.isArray(value) || value.length !== promptCount) throw new Error('Invalid SSH keyboard-interactive responses');
    let total = 0;
    const answers: string[] = [];
    for (const answer of value) {
      if (typeof answer !== 'string' || answer.length > MAX_KEYBOARD_INTERACTIVE_RESPONSE_LENGTH) {
        throw new Error('Invalid SSH keyboard-interactive responses');
      }
      total += answer.length;
      if (total > MAX_KEYBOARD_INTERACTIVE_TOTAL_RESPONSE_LENGTH) throw new Error('Invalid SSH keyboard-interactive responses');
      answers.push(answer);
    }
    return answers;
  }

  private async handleChannel(type: number, payload: Uint8Array): Promise<void> {
    if (type === SSH_MSG_CHANNEL_OPEN) {
      await this.handleChannelOpen(payload);
      return;
    }
    if (payload.length < 5) throw new Error('Malformed SSH channel message');
    const channelID = readUint32(payload, 1);
    const reverse = this.reverseChannels.get(channelID);
    if (reverse) {
      await this.handleReverseChannelMessage(type, payload, reverse);
      return;
    }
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
      } else if (this.pendingProcessKillChannels.has(channelID)) {
        const kill = this.pendingProcessKillChannels.get(channelID)!;
        kill.openConfirmed = true;
        if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
        if (kill.cancelled || this.processWebSocket === null) {
          await this.sendAuxiliaryChannelClose(channel);
        } else {
          try {
            // The PID is a validated safe integer (1..2^31-1); interpolation is safe because
            // its decimal representation cannot contain shell metacharacters.
            await this.sendEncrypted(channel.buildExecRequest(`kill -TERM ${kill.pid}`));
          } catch (error) {
            this.finalizeProcessKill(kill, error instanceof Error ? error.message : String(error));
            await this.sendAuxiliaryChannelClose(channel);
          }
        }
      } else if (channel === this.sftpChannel && this.sftpHandler && !this.pendingSFTPChannelOpen?.cancelled) {
        try {
          await this.sendEncrypted(channel.buildSubsystemRequest('sftp'));
        } catch (error) {
          this.clearPendingSFTPChannelOpen(channel);
          this.sftpHandler.dispose();
          this.sftpHandler = null;
          this.sftpChannel = null;
          await this.sendSFTPChannelClose(channel);
          throw error;
        }
      } else if (channel === this.processChannel && this.processWebSocket && !this.pendingProcessChannelOpen?.cancelled) {
        try {
          await this.sendEncrypted(channel.buildExecRequest(PROCESS_MONITOR_COMMAND));
        } catch (error) {
          this.clearPendingProcessChannelOpen(channel);
          this.processChannel = null;
          await this.sendAuxiliaryChannelClose(channel);
          throw error;
        }
      } else {
        // An attachment WebSocket may close while its channel is opening.
        this.clearPendingSFTPChannelOpen(channel);
        this.clearPendingProcessChannelOpen(channel);
        await this.sendAuxiliaryChannelClose(channel);
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_OPEN_FAILURE) {
      channel.handleOpenFailure(payload);
      this.clearPendingSFTPChannelOpen(channel);
      this.clearPendingProcessChannelOpen(channel);
      this.channels.delete(channelID);
      if (isShell) throw new Error('SSH server rejected the session channel');
      if (channel === this.sftpChannel) {
        this.sftpHandler?.dispose();
        this.sftpHandler = null;
        this.sftpChannel = null;
        this.sendSFTPError('init', 'SSH server rejected the SFTP channel');
      } else if (channel === this.processChannel) {
        this.processChannel = null;
        this.sendProcessError('SSH server rejected the process-monitor channel');
      } else if (channel === this.systemProbe?.channel) {
        this.cleanupSystemProbe(this.systemProbe);
      } else {
        const kill = this.pendingProcessKillChannels.get(channelID);
        if (kill) this.finalizeProcessKill(kill, 'SSH server rejected the kill channel');
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_SUCCESS || type === SSH_MSG_CHANNEL_FAILURE) {
      channel.handleRequestResult(payload);
      this.clearPendingSFTPChannelOpen(channel);
      if (isShell) {
        const pending = this.pendingChannelRequest;
        if (!pending || (pending === 'exec' ? this.phase !== 'pty' : pending !== this.phase)) throw new Error('Unexpected SSH channel request result');
        this.pendingChannelRequest = null;
        if (type === SSH_MSG_CHANNEL_FAILURE) throw new Error(`SSH server rejected the ${pending === 'pty' ? 'PTY' : pending} request`);
        if (pending === 'exec') {
          this.phase = 'ready';
          this.sendJson({ type: 'ready' });
          // Noninteractive commands receive EOF immediately, like ssh -n.
          await this.sendEncrypted(channel.buildEof());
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
      } else if (channel === this.sftpChannel && type === SSH_MSG_CHANNEL_SUCCESS) {
        const handler = this.sftpHandler;
        if (handler) {
          void handler.initialize().then((ready) => {
            if (!ready && this.sftpHandler === handler) void this.closeSFTPChannel();
          });
        }
      } else if (channel === this.sftpChannel) {
        this.sftpHandler?.dispose();
        this.sftpHandler = null;
        this.sftpChannel = null;
        this.sendSFTPError('init', 'SSH server rejected the SFTP subsystem');
        await this.sendSFTPChannelClose(channel);
      } else if (channel === this.processChannel) {
        this.clearPendingProcessChannelOpen(channel);
        if (type === SSH_MSG_CHANNEL_FAILURE) {
          this.processChannel = null;
          this.sendProcessError('SSH server rejected the top command');
          await this.sendAuxiliaryChannelClose(channel);
        } else {
          this.sendProcessJson({ type: 'process_ready' });
        }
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
      } else if (channel === this.sftpChannel && this.sftpHandler) {
        try {
          this.sftpHandler.feed(output);
        } catch (error) {
          this.sendSFTPError('protocol', error instanceof Error ? error.message : String(error));
          await this.closeSFTPChannel();
        }
      } else if (channel === this.processChannel) {
        this.consumeProcessOutput(output);
      } else if (this.pendingProcessKillChannels.has(channelID)) {
        this.appendKillOutput(this.pendingProcessKillChannels.get(channelID)!, output, false);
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
      } else if (channel === this.sftpChannel) {
        this.sendSFTPError('protocol', new TextDecoder().decode(output) || 'SFTP channel reported an error');
      } else if (channel === this.processChannel) {
        const message = new TextDecoder().decode(output).trim();
        if (message) this.sendProcessError(message.slice(0, 512));
      } else if (this.pendingProcessKillChannels.has(channelID)) {
        this.appendKillOutput(this.pendingProcessKillChannels.get(channelID)!, output, true);
      }
      await this.adjustLocalWindow(channel);
      return;
    }
    if (type === SSH_MSG_CHANNEL_REQUEST && isShell && this.config.mode === 'exec') {
      const request = this.readString(payload, 5);
      const offset = request.next;
      if (offset >= payload.length || payload[offset] > 1) throw new Error('Malformed channel request');
      if (request.value === 'exit-status') {
        if (payload.length !== offset + 5) throw new Error('Malformed exit status');
        this.execExitCode = readUint32(payload, offset + 1);
      } else if (request.value === 'exit-signal') {
        this.execSignal = this.readString(payload, offset + 1).value;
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
      else if (channel === this.sftpChannel) this.sftpHandler?.onWindowAdjust();
      return;
    }
    if (type === SSH_MSG_CHANNEL_EOF) {
      channel.handleEof(payload);
      if (isShell) this.status('remote_eof', 'SSH server finished sending output');
      else if (channel === this.systemProbe?.channel) {
        this.reportSystemProbe(this.systemProbe);
        await this.sendAuxiliaryChannelClose(channel);
      }
      else if (channel === this.sftpChannel) this.sftpHandler?.onClosed();
      else if (channel === this.processChannel) this.flushProcessBuffer();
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
        this.clearPendingSFTPChannelOpen(channel);
        this.channels.delete(channelID);
        if (channel === this.systemProbe?.channel) {
          this.reportSystemProbe(this.systemProbe);
          this.cleanupSystemProbe(this.systemProbe);
        } else if (channel === this.sftpChannel) {
          this.sftpHandler?.onClosed();
          this.sftpHandler = null;
          this.sftpChannel = null;
        } else if (channel === this.processChannel) {
          this.clearPendingProcessChannelOpen(channel);
          this.flushProcessBuffer();
          this.processChannel = null;
          this.sendProcessError('The process monitor stopped');
        } else {
          const kill = this.pendingProcessKillChannels.get(channelID);
          if (kill) this.finalizeProcessKill(kill);
        }
      }
      return;
    }
  }

  private sendExecOutput(output: Uint8Array, stderr: boolean): void {
    this.execOutputBytes += output.length;
    if (this.execOutputBytes > 16 * 1024 * 1024) throw new Error('Exec output exceeds 16 MiB');
    // Base64 preserves arbitrary bytes and keeps stdout/stderr separate.
    this.sendJson({ type: 'exec_output', stream: stderr ? 'stderr' : 'stdout', data: this.base64(output) });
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
      negotiated: { kex: this.kexName, cipherC2S: this.cipherC2S, cipherS2C: this.cipherS2C, macC2S: this.macC2S, macS2C: this.macS2C },
    });
    this.status('shell_ready', 'Shell is ready');
    this.touchActivity();
    if (this.sftpAttachUrl) this.sendJson({ type: 'sftp_attach', url: this.sftpAttachUrl });
    if (this.processAttachUrl) this.sendJson({ type: 'process_attach', url: this.processAttachUrl });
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
    if (!/^\/api\/sftp\?/.test(url)) throw new Error('Invalid SFTP attach URL');
    this.sftpAttachUrl = url;
  }

  setProcessAttachUrl(url: string): void {
    if (!/^\/api\/processes\?/.test(url)) throw new Error('Invalid process attach URL');
    this.processAttachUrl = url;
  }

  attachProcessWebSocket(ws: WebSocket): void {
    if (this.phase === 'closed' || this.processWebSocket) {
      try { ws.close(1008, 'Process monitor is unavailable'); } catch { /* already closed */ }
      return;
    }
    this.processWebSocket = ws;
  }

  detachProcessWebSocket(ws: WebSocket): void {
    if (this.processWebSocket !== ws) return;
    this.processWebSocket = null;
    void this.closeProcessChannel();
    // Outstanding kill requests cannot deliver their result back without the monitor socket;
    // close them so the server releases the SSH channels.
    for (const kill of [...this.pendingProcessKillChannels.values()]) {
      kill.cancelled = true;
      if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
      if (kill.openConfirmed) {
        if (kill.channel.isOpen() && !kill.channel.hasSentClose()) void this.sendAuxiliaryChannelClose(kill.channel);
        this.finalizeProcessKill(kill, 'Process monitor disconnected');
      }
      // For channels still opening (openConfirmed=false), do NOT delete the entries
      // from pendingProcessKillChannels / this.channels here. The SSH server may
      // still send CHANNEL_OPEN_CONFIRMATION; removing the channel now would cause
      // handleChannel() to throw "unknown recipient" on that reply and break the
      // SSH session. The CHANNEL_OPEN_CONFIRMATION handler already checks
      // kill.cancelled and will close the channel, after which CHANNEL_CLOSE drives
      // finalize (which releases the maps safely). If the server replies with
      // CHANNEL_OPEN_FAILURE instead, that handler finalizes directly. Either way
      // the entries are cleaned up without racing the server.
    }
  }

  async handleProcessClientMessage(message: string | ArrayBuffer): Promise<void> {
    if (this.phase === 'closed' || !this.processWebSocket) return;
    if (message instanceof ArrayBuffer || message.length > 4096) throw new Error('Invalid process-monitor message');
    let decoded: unknown;
    try { decoded = JSON.parse(message); } catch { throw new Error('Invalid process-monitor JSON'); }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('Invalid process-monitor message');
    const value = decoded as Record<string, unknown>;
    if (value.type === 'ping') { this.sendProcessJson({ type: 'pong' }); return; }
    if (value.type === 'process_start') { await this.openProcessChannel(); return; }
    if (value.type === 'process_stop') { await this.closeProcessChannel(); return; }
    if (value.type === 'process_kill') {
      const pid = value.pid;
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) {
        throw new Error('Invalid process-kill request: PID out of range');
      }
      const requestId = value.requestId;
      if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 64) {
        throw new Error('Invalid process-kill request: requestId is missing or too long');
      }
      await this.openProcessKillChannel(pid, requestId);
      return;
    }
    throw new Error('Unsupported process-monitor message');
  }

  private async openProcessKillChannel(pid: number, requestId: string): Promise<void> {
    if (!this.processWebSocket) throw new Error('Process-monitor WebSocket is not attached');
    if (this.phase !== 'ready') throw new Error('SSH connection is not ready');
    const channelID = this.nextChannelID++;
    const channel = new SSHChannel();
    const pending: PendingProcessKillChannel = {
      channelID,
      channel,
      requestId,
      pid,
      timeout: null,
      cancelled: false,
      openConfirmed: false,
      stdoutDecoder: new TextDecoder(),
      stderrDecoder: new TextDecoder(),
      stdout: '',
      stderr: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      finalized: false,
    };
    this.channels.set(channelID, channel);
    this.pendingProcessKillChannels.set(channelID, pending);
    try {
      await this.sendEncrypted(channel.buildOpenSession(channelID));
      pending.timeout = setTimeout(() => this.expirePendingProcessKill(pending), PROCESS_KILL_CHANNEL_OPEN_TIMEOUT_MS);
    } catch (error) {
      this.clearPendingProcessKill(channel);
      this.channels.delete(channelID);
      this.pendingProcessKillChannels.delete(channelID);
      throw error;
    }
  }

  private async openProcessChannel(): Promise<void> {
    if (!this.processWebSocket) throw new Error('Process-monitor WebSocket is not attached');
    if (this.phase !== 'ready') throw new Error('SSH connection is not ready');
    if (this.pendingProcessChannelOpen?.cancelled) throw new Error('The previous process channel is still closing');
    if (this.processChannel) {
      this.sendProcessJson({ type: 'process_ready' });
      return;
    }
    const channelID = this.nextChannelID++;
    const channel = new SSHChannel();
    const pending: PendingProcessChannelOpen = { channelID, channel, timeout: null, cancelled: false };
    this.channels.set(channelID, channel);
    this.processChannel = channel;
    this.processBuffer = '';
    this.processDecoder = new TextDecoder();
    this.processSnapshotSampler.reset();
    this.pendingProcessChannelOpen = pending;
    try {
      await this.sendEncrypted(channel.buildOpenSession(channelID));
      if (this.pendingProcessChannelOpen === pending) {
        pending.timeout = setTimeout(() => this.expirePendingProcessChannelOpen(pending), PROCESS_CHANNEL_OPEN_TIMEOUT_MS);
      }
    } catch (error) {
      this.clearPendingProcessChannelOpen(channel);
      this.channels.delete(channelID);
      this.processChannel = null;
      throw error;
    }
  }

  private async closeProcessChannel(): Promise<void> {
    const channel = this.processChannel;
    const pending = this.pendingProcessChannelOpen;
    if (pending?.channel === channel) pending.cancelled = true;
    this.processChannel = null;
    this.processBuffer = '';
    this.processSnapshotSampler.reset();
    if (!channel?.isOpen()) return;
    await this.sendAuxiliaryChannelClose(channel);
  }

  private consumeProcessOutput(data: Uint8Array): void {
    this.processBuffer += this.processDecoder.decode(data, { stream: true });
    if (this.processBuffer.length > PROCESS_MAX_BUFFER_BYTES) {
      const marker = this.processBuffer.lastIndexOf(PROCESS_SNAPSHOT_MARKER);
      this.processBuffer = marker >= 0
        ? this.processBuffer.slice(marker)
        : retainTrailingMarkerPrefix(this.processBuffer, PROCESS_SNAPSHOT_MARKER);
      this.sendProcessError('Process snapshot exceeded the buffer limit');
      return;
    }
    while (true) {
      const first = this.processBuffer.indexOf(PROCESS_SNAPSHOT_MARKER);
      if (first < 0) {
        this.processBuffer = retainTrailingMarkerPrefix(this.processBuffer, PROCESS_SNAPSHOT_MARKER);
        return;
      }
      if (first > 0) this.processBuffer = this.processBuffer.slice(first);
      const next = this.processBuffer.indexOf(PROCESS_SNAPSHOT_MARKER, PROCESS_SNAPSHOT_MARKER.length);
      if (next < 0) return;
      this.emitProcessSnapshot(this.processBuffer.slice(PROCESS_SNAPSHOT_MARKER.length, next));
      this.processBuffer = this.processBuffer.slice(next);
    }
  }

  private flushProcessBuffer(): void {
    this.processBuffer += this.processDecoder.decode();
    const marker = this.processBuffer.lastIndexOf(PROCESS_SNAPSHOT_MARKER);
    if (marker >= 0) this.emitProcessSnapshot(this.processBuffer.slice(marker + PROCESS_SNAPSHOT_MARKER.length));
    this.processBuffer = '';
    this.processDecoder = new TextDecoder();
  }

  private emitProcessSnapshot(raw: string): void {
    const snapshot = this.processSnapshotSampler.parse(raw);
    if (snapshot) this.sendProcessJson({ type: 'process_snapshot', ...snapshot });
  }

  private expirePendingProcessChannelOpen(expected: PendingProcessChannelOpen): void {
    if (this.pendingProcessChannelOpen !== expected) return;
    this.pendingProcessChannelOpen = null;
    expected.timeout = null;
    expected.cancelled = true;
    if (this.processChannel === expected.channel) this.processChannel = null;
    this.sendProcessError('Timed out opening the process-monitor channel');
    if (expected.channel.isOpen()) void this.sendAuxiliaryChannelClose(expected.channel);
    try { this.processWebSocket?.close(1011, 'Process channel setup timed out'); } catch { /* already closed */ }
  }

  private clearPendingProcessChannelOpen(channel?: SSHChannel): void {
    const pending = this.pendingProcessChannelOpen;
    if (!pending || (channel && pending.channel !== channel)) return;
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.timeout = null;
    this.pendingProcessChannelOpen = null;
  }

  private appendKillOutput(kill: PendingProcessKillChannel, output: Uint8Array, isStderr: boolean): void {
    if (kill.finalized) return;
    const maxRemaining = PROCESS_KILL_MAX_BUFFER_BYTES - (isStderr ? kill.stderrBytes : kill.stdoutBytes);
    if (maxRemaining <= 0) return;
    // Limit input before decoding to prevent large transient string allocations
    // from oversized SSH DATA / EXTENDED_DATA frames.
    const input = output.length > maxRemaining ? output.subarray(0, maxRemaining) : output;
    const text = (isStderr ? kill.stderrDecoder : kill.stdoutDecoder).decode(input, { stream: true });
    if (!text) return;
    if (isStderr) {
      kill.stderr += text;
      kill.stderrBytes += input.length;
    } else {
      kill.stdout += text;
      kill.stdoutBytes += input.length;
    }
  }

  private finalizeProcessKill(kill: PendingProcessKillChannel, errorMessage?: string): void {
    if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
    const firstFinalize = !kill.finalized;
    kill.finalized = true;
    // Always release channel tracking, even on repeat calls. This lets paths that
    // mark `finalized` manually (e.g. expirePendingProcessKill) defer the actual
    // cleanup to the eventual CHANNEL_OPEN_CONFIRMATION → CHANNEL_CLOSE → finalize
    // cycle without leaking the entries.
    this.pendingProcessKillChannels.delete(kill.channelID);
    this.channels.delete(kill.channelID);
    if (!firstFinalize) return;
    // First-time finalization: flush any buffered decoder tail and deliver the
    // result to the process monitor. Repeat calls are no-ops for the result but
    // still release the channel tracking above.
    const stdoutTail = kill.stdoutDecoder.decode();
    if (stdoutTail) {
      const remaining = PROCESS_KILL_MAX_BUFFER_BYTES - kill.stdoutBytes;
      if (remaining > 0) {
        const slice = stdoutTail.length > remaining ? stdoutTail.slice(0, remaining) : stdoutTail;
        kill.stdout += slice;
        kill.stdoutBytes += slice.length;
      }
    }
    const stderrTail = kill.stderrDecoder.decode();
    if (stderrTail) {
      const remaining = PROCESS_KILL_MAX_BUFFER_BYTES - kill.stderrBytes;
      if (remaining > 0) {
        const slice = stderrTail.length > remaining ? stderrTail.slice(0, remaining) : stderrTail;
        kill.stderr += slice;
        kill.stderrBytes += slice.length;
      }
    }
    const stdout = kill.stdout;
    const stderr = errorMessage ?? kill.stderr;
    const ok = errorMessage === undefined && stderr.trim() === '';
    // The SSH RFC exposes the exit code via a server-sent channel request before close; this
    // session does not currently decode that request, so we cannot report the real status here.
    // Surface "null" so the client knows we fell back to the stderr heuristic.
    const exitStatus: number | null = null;
    this.sendProcessJson({
      type: 'process_kill_result',
      pid: kill.pid,
      requestId: kill.requestId,
      ok,
      exitStatus,
      stdout,
      stderr,
    });
  }

  private clearPendingProcessKill(channel?: SSHChannel): void {
    if (!channel) return;
    const kill = this.pendingProcessKillChannels.get(channel.getLocalChannelID());
    if (!kill || kill.channel !== channel) return;
    if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
    kill.cancelled = true;
  }

  private expirePendingProcessKill(expected: PendingProcessKillChannel): void {
    const current = this.pendingProcessKillChannels.get(expected.channelID);
    if (current !== expected) return;
    expected.timeout = null;
    expected.cancelled = true;
    // Do NOT call finalizeProcessKill() here: finalize would delete the channel
    // from this.channels, and if the SSH server then sends CHANNEL_OPEN_
    // CONFIRMATION, handleChannel() would throw "unknown recipient" and break
    // the session. Instead, deliver the timeout result directly (guarded by
    // `finalized`) and leave the channel tracking in place. The CHANNEL_OPEN_
    // CONFIRMATION handler will see kill.cancelled and close the channel; the
    // resulting CHANNEL_CLOSE triggers finalize, which (with the updated
    // cleanup-on-repeat behavior) releases the maps safely. CHANNEL_OPEN_FAILURE
    // finalizes directly and cleans up the same way. This preserves the
    // immediate "timed out" feedback for the client while fixing the race.
    if (expected.finalized) return;
    expected.finalized = true;
    this.sendProcessJson({
      type: 'process_kill_result',
      pid: expected.pid,
      requestId: expected.requestId,
      ok: false,
      exitStatus: null,
      stdout: '',
      stderr: 'Timed out opening the kill channel',
    });
    // Release the pending kill entry (with its decoders + stdout/stderr buffers)
    // so repeated timeouts cannot accumulate in worker memory. We deliberately
    // do NOT delete from this.channels here — keeping the SSH channel registered
    // means a late CHANNEL_OPEN_CONFIRMATION still resolves in handleChannel()
    // (channel found in this.channels) and falls through to the generic close
    // branch instead of throwing "unknown recipient". The resulting
    // CHANNEL_CLOSE handler then finds no pending kill and quietly skips
    // finalize, so there is no double result-send.
    this.pendingProcessKillChannels.delete(expected.channelID);
    if (expected.channel.isOpen()) void this.sendAuxiliaryChannelClose(expected.channel);
  }

  private sendProcessJson(value: unknown): void {
    if (this.processWebSocket?.readyState === WebSocket.OPEN) this.processWebSocket.send(JSON.stringify(value));
  }

  private sendProcessError(message: string): void {
    this.sendProcessJson({ type: 'process_error', message });
  }

  attachSFTPWebSocket(ws: WebSocket): void {
    if (this.phase === 'closed' || this.sftpWebSocket) {
      try { ws.close(1008, 'SFTP connection is unavailable'); } catch { /* already closed */ }
      return;
    }
    this.sftpWebSocket = ws;
  }

  detachSFTPWebSocket(ws: WebSocket): void {
    if (this.sftpWebSocket !== ws) return;
    this.sftpWebSocket = null;
    void this.closeSFTPChannel();
  }

  async handleSFTPClientMessage(message: string | ArrayBuffer): Promise<void> {
    if (this.phase === 'closed' || !this.sftpWebSocket) return;
    if (message instanceof ArrayBuffer) {
      if (message.byteLength === 0 || message.byteLength > 64 * 1024) {
        this.sendSFTPError('upload', 'Invalid upload chunk');
        return;
      }
      if (this.sftpQueuedUploadBytes + message.byteLength > MAX_QUEUED_SFTP_UPLOAD) {
        this.sendSFTPError('upload', 'Upload queue limit exceeded');
        return;
      }
      const chunk = new Uint8Array(message);
      this.sftpQueuedUploadBytes += chunk.byteLength;
      await this.queueSFTPTask('upload', undefined, async () => {
        try {
          if (!this.sftpHandler) throw new Error('SFTP is not initialized');
          await this.sftpHandler.uploadChunk(chunk);
        } finally {
          this.sftpQueuedUploadBytes = Math.max(0, this.sftpQueuedUploadBytes - chunk.byteLength);
        }
      });
      return;
    }
    if (message.length > 16 * 1024) {
      this.sendSFTPError('protocol', 'SFTP control message is too large');
      return;
    }
    let value: Record<string, unknown>;
    try {
      const parsed = JSON.parse(message) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      value = parsed as Record<string, unknown>;
    } catch {
      this.sendSFTPError('protocol', 'Invalid SFTP control message');
      return;
    }
    if (value.type === 'ping') { this.sendSFTPJson({ type: 'pong' }); return; }
    if (value.type === 'sftp_download_cancel') {
      try {
        const requestId = this.requestId(value.requestId);
        if (!this.sftpHandler) throw new Error('SFTP is not initialized');
        this.sftpHandler.cancelDownload(requestId);
      } catch (error) {
        this.sendSFTPError('download', error instanceof Error ? error.message : String(error));
      }
      return;
    }
    const operation = typeof value.type === 'string' ? value.type.replace(/^sftp_/, '') : 'protocol';
    await this.queueSFTPTask(operation, this.requestId(value.requestId, false), () => this.handleSFTPControl(value));
  }

  private async handleSFTPControl(value: Record<string, unknown>): Promise<void> {
    const type = typeof value.type === 'string' ? value.type : '';
    if (type === 'sftp_close') { await this.closeSFTPChannel(); return; }
    if (this.phase !== 'ready') throw new Error('SSH connection is not ready');
    if (type === 'sftp_init') {
      await this.openSFTPChannel();
      return;
    }
    if (!this.sftpHandler) throw new Error('SFTP is not initialized');
    const requestId = this.requestId(value.requestId);
    if (type === 'sftp_list') return this.sftpHandler.list(requestId, this.path(value.path));
    if (type === 'sftp_read_text') return this.sftpHandler.readText(requestId, this.path(value.path));
    if (type === 'sftp_download') {
      const offset = value.offset === undefined ? 0 : value.offset;
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid download offset');
      const expectedSize = this.optionalNonNegativeInteger(value.expectedSize, 'download size');
      const expectedMtime = this.optionalNonNegativeInteger(value.expectedMtime, 'download modification time');
      return this.sftpHandler.download(requestId, this.path(value.path), offset, expectedSize, expectedMtime);
    }
    if (type === 'sftp_upload_start') {
      if (typeof value.size !== 'number') throw new Error('Invalid upload size');
      if (typeof value.overwrite !== 'boolean') throw new Error('Invalid upload overwrite option');
      const expectedMtime = value.expectedMtime;
      if (expectedMtime !== undefined && expectedMtime !== null
        && (typeof expectedMtime !== 'number' || !Number.isSafeInteger(expectedMtime) || expectedMtime < 0)) {
        throw new Error('Invalid expected modification time');
      }
      if (value.resume !== undefined && typeof value.resume !== 'boolean') throw new Error('Invalid upload resume option');
      if (value.uploadId !== undefined && (typeof value.uploadId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(value.uploadId))) {
        throw new Error('Invalid upload identifier');
      }
      return this.sftpHandler.startUpload(requestId, this.path(value.path), value.size, value.overwrite, expectedMtime, {
        uploadId: value.uploadId as string | undefined,
        resume: value.resume === true,
      });
    }
    if (type === 'sftp_upload_end') return this.sftpHandler.finishUpload(requestId);
    if (type === 'sftp_upload_cancel') return this.sftpHandler.cancelUpload(requestId);
    if (type === 'sftp_delete') return this.sftpHandler.remove(requestId, this.path(value.path), false);
    if (type === 'sftp_rmdir') return this.sftpHandler.remove(requestId, this.path(value.path), true);
    if (type === 'sftp_rmtree') return this.sftpHandler.rmtree(requestId, this.path(value.path));
    if (type === 'sftp_mkdir') return this.sftpHandler.mkdir(requestId, this.path(value.path));
    if (type === 'sftp_mkdirp') return this.sftpHandler.mkdirp(requestId, this.path(value.path));
    if (type === 'sftp_rename') return this.sftpHandler.rename(requestId, this.path(value.oldPath), this.path(value.newPath));
    if (type === 'sftp_stat') {
      if (value.followSymlink !== undefined && typeof value.followSymlink !== 'boolean') throw new Error('Invalid stat follow option');
      return this.sftpHandler.stat(requestId, this.path(value.path), value.followSymlink === true);
    }
    if (type === 'sftp_chmod') {
      if (typeof value.mode !== 'number') throw new Error('Invalid permission mode');
      if (value.recursive !== undefined && typeof value.recursive !== 'boolean') throw new Error('Invalid recursive option');
      return this.sftpHandler.chmod(requestId, this.path(value.path), value.mode, value.recursive === true);
    }
    if (type === 'sftp_chown') {
      const uid = this.optionalUnsigned32(value.uid, 'uid');
      const gid = this.optionalUnsigned32(value.gid, 'gid');
      if (value.recursive !== undefined && typeof value.recursive !== 'boolean') throw new Error('Invalid recursive option');
      return this.sftpHandler.chown(requestId, this.path(value.path), uid, gid, value.recursive === true);
    }
    if (type === 'sftp_readlink') return this.sftpHandler.readlink(requestId, this.path(value.path));
    if (type === 'sftp_settime') {
      const atime = value.atime;
      const mtime = value.mtime;
      if (typeof atime !== 'number' || typeof mtime !== 'number') throw new Error('Invalid file time');
      return this.sftpHandler.settime(requestId, this.path(value.path), atime, mtime);
    }
    if (type === 'sftp_symlink') {
      if (typeof value.target !== 'string') throw new Error('Invalid symlink target');
      return this.sftpHandler.symlink(requestId, value.target, this.path(value.path));
    }
    if (type === 'sftp_statvfs') return this.sftpHandler.statvfs(requestId, this.path(value.path));
    throw new Error('Unsupported SFTP control message');
  }

  private async openSFTPChannel(): Promise<void> {
    if (!this.sftpWebSocket) throw new Error('SFTP WebSocket is not attached');
    if (this.pendingSFTPChannelOpen?.cancelled) throw new Error('The previous SFTP channel is still closing');
    if (this.sftpHandler) {
      if (this.sftpHandler.isReady()) this.sftpHandler.announceReady();
      else this.sendSFTPError('init', 'SFTP initialization is already in progress');
      return;
    }
    const channelID = this.nextChannelID++;
    const channel = new SSHChannel();
    this.channels.set(channelID, channel);
    this.sftpChannel = channel;
    this.sftpHandler = new SFTPHandler(
      channel,
      (target, chunk) => this.sendChannelData(target, chunk),
      (message) => this.sendSFTPJson(message),
      (data) => this.sendSFTPBinary(data),
      { serverVersion: this.transport.getRemoteVersion() },
    );
    const pending: PendingSFTPChannelOpen = {
      channelID,
      channel,
      cancelled: false,
      timeout: null,
    };
    this.pendingSFTPChannelOpen = pending;
    try {
      await this.sendEncrypted(channel.buildOpenSession(channelID));
      if (this.pendingSFTPChannelOpen === pending) {
        pending.timeout = setTimeout(() => this.expirePendingSFTPChannelOpen(pending), SFTP_CHANNEL_OPEN_TIMEOUT_MS);
      }
    } catch (error) {
      this.clearPendingSFTPChannelOpen(channel);
      this.channels.delete(channelID);
      this.sftpHandler.dispose();
      this.sftpHandler = null;
      this.sftpChannel = null;
      throw error;
    }
  }

  private async closeSFTPChannel(): Promise<void> {
    const handler = this.sftpHandler;
    if (!handler) return;
    const channel = this.sftpChannel;
    const pending = this.pendingSFTPChannelOpen;
    if (pending?.channel === channel) pending.cancelled = true;
    this.sftpHandler = null;
    this.sftpChannel = null;
    handler.dispose();
    if (!channel) return;
    if (!channel.isOpen()) return;
    await this.sendSFTPChannelClose(channel);
  }

  private async queueSFTPTask(operation: string, requestId: string | undefined, task: () => Promise<void>): Promise<void> {
    const run = this.sftpTaskChain.then(task);
    const handled = run.catch((error) => {
      this.sendSFTPError(operation, error instanceof Error ? error.message : String(error), requestId);
    });
    this.sftpTaskChain = handled;
    await handled;
  }

  private expirePendingSFTPChannelOpen(expected: PendingSFTPChannelOpen): void {
    if (this.pendingSFTPChannelOpen !== expected) return;
    this.pendingSFTPChannelOpen = null;
    expected.timeout = null;
    expected.cancelled = true;
    if (this.sftpChannel === expected.channel) {
      this.sftpHandler?.dispose();
      this.sftpHandler = null;
      this.sftpChannel = null;
    }
    this.sendSFTPError('init', 'Timed out opening the SFTP channel');
    if (expected.channel.isOpen()) void this.sendSFTPChannelClose(expected.channel);
    try { this.sftpWebSocket?.close(1011, 'SFTP channel setup timed out'); } catch { /* already closed */ }
  }

  private async sendSFTPChannelClose(channel: SSHChannel): Promise<void> {
    await this.sendAuxiliaryChannelClose(channel);
  }

  private async sendAuxiliaryChannelClose(channel: SSHChannel): Promise<void> {
    if (!channel.isOpen() || channel.hasSentClose()) return;
    try {
      await this.sendEncrypted(channel.buildEof());
      await this.sendEncrypted(channel.buildClose());
    } catch { /* The SSH session may already be closing. */ }
  }

  private clearPendingSFTPChannelOpen(channel?: SSHChannel): void {
    const pending = this.pendingSFTPChannelOpen;
    if (!pending || (channel && pending.channel !== channel)) return;
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.timeout = null;
    this.pendingSFTPChannelOpen = null;
  }

  private requestId(value: unknown): string;
  private requestId(value: unknown, required: true): string;
  private requestId(value: unknown, required: false): string | undefined;
  private requestId(value: unknown, required = true): string | undefined {
    if (typeof value === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(value)) return value;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
    if (!required) return undefined;
    throw new Error('Invalid SFTP request identifier');
  }

  private path(value: unknown): string {
    if (typeof value !== 'string') throw new Error('Invalid remote path');
    return value;
  }

  private optionalNonNegativeInteger(value: unknown, label: string): number | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}`);
    return value;
  }

  private optionalUnsigned32(value: unknown, label: string): number | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new Error(`Invalid ${label}`);
    }
    return value;
  }

  private sendSFTPJson(value: unknown): void {
    if (this.sftpWebSocket?.readyState === WebSocket.OPEN) this.sftpWebSocket.send(JSON.stringify(value));
  }

  private sendSFTPBinary(data: Uint8Array): void {
    if (this.sftpWebSocket?.readyState === WebSocket.OPEN) this.sftpWebSocket.send(data);
  }

  private sendSFTPError(operation: string, message: string, requestId?: string): void {
    this.sendSFTPJson({ type: 'sftp_error', operation, message, requestId });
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
        if (!chunk) return;
        await this.sendChannelData(this.shellChannel, chunk);
        this.queueHeadOffset += chunk.bytesConsumed;
        this.queuedBytes -= chunk.bytesConsumed;
        if (this.queueHeadOffset === first.length) {
          this.inputQueue.shift();
          this.queueHeadOffset = 0;
        }
      }
    } finally {
      this.flushingInput = false;
    }
  }

  private async resize(cols: unknown, rows: unknown): Promise<void> {
    if (typeof cols !== 'number' || typeof rows !== 'number' || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 10 || cols > 1000 || rows < 5 || rows > 1000) throw new Error('Invalid terminal size');
    if (this.phase === 'ready') await this.sendEncrypted(this.shellChannel.buildWindowChange(cols, rows));
  }

  private async adjustLocalWindow(channel: SSHChannel): Promise<void> {
    const amount = channel.takeLocalWindowAdjustment(LOCAL_WINDOW_THRESHOLD);
    if (amount !== null) await this.sendEncrypted(channel.buildWindowAdjust(amount));
  }

  private async handleGlobalRequest(payload: Uint8Array): Promise<void> {
    if (payload.length < 6) throw new Error('Malformed global request');
    const nameLength = readUint32(payload, 1);
    if (5 + nameLength >= payload.length) throw new Error('Malformed global request');
    try { new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(5, 5 + nameLength)); }
    catch { throw new Error('Malformed global request name'); }
    if (payload[5 + nameLength] > 1) throw new Error('Malformed global request reply flag');
    const wantsReply = payload[5 + nameLength] === 1;
    if (wantsReply && this.encryptor) await this.sendEncrypted(new Uint8Array([SSH_MSG_REQUEST_FAILURE]));
  }

  private startKeepalive(): void {
    this.keepaliveTimer = setInterval(() => {
      if (this.phase === 'closed') return;
      if (this.keepalivePending >= 3) {
        this.fail(new Error('SSH keepalive timed out'), 'keepalive_timeout');
        return;
      }
      this.keepalivePending++;
      this.pendingGlobalRequests.push({ kind: 'keepalive', settled: false });
      const payload = new Uint8Array(1 + 4 + KEEPALIVE_NAME.length + 1);
      payload[0] = SSH_MSG_GLOBAL_REQUEST;
      new DataView(payload.buffer).setUint32(1, KEEPALIVE_NAME.length, false);
      payload.set(KEEPALIVE_NAME, 5);
      payload[payload.length - 1] = 1;
      void this.sendEncrypted(payload).catch((error) => this.fail(error, 'keepalive_failed'));
    }, 25_000);
  }

  private async sendPlain(payload: Uint8Array): Promise<void> {
    await this.serialSend(async () => {
      const packet = await SSHPacketBuilder.build(payload, 8, null, this.sendSequence);
      this.sendSequence = nextSequenceNumber(this.sendSequence);
      if (this.strictKex && payload[0] === SSH_MSG_NEWKEYS) this.sendSequence = 0;
      await this.write(packet);
    });
  }

  private outboundPacketMode(): 'gcm' | 'etm' | 'standard' {
    if (getCipherSpec(this.cipherC2SActive).aead) return 'gcm';
    return getMacSpec(this.macC2SActive).etm ? 'etm' : 'standard';
  }

  private async sendEncrypted(payload: Uint8Array): Promise<void> {
    if (this.deferOutbound) {
      if (!this.encryptor) throw new Error('SSH encryption is not initialized');
      this.enqueueDeferredOutbound(payload.slice());
      return;
    }
    await this.serialSend(() => this.sendEncryptedRaw(payload));
  }

  private async sendKexControlPacket(payload: Uint8Array): Promise<void> {
    if (!this.encryptor) {
      await this.sendPlain(payload);
      return;
    }
    await this.serialSend(() => this.sendEncryptedRaw(payload));
  }

  private async sendEncryptedRaw(payload: Uint8Array): Promise<void> {
    if (!this.encryptor) throw new Error('SSH encryption is not initialized');
    const spec = getCipherSpec(this.cipherC2SActive);
    const packet = await SSHPacketBuilder.build(payload, spec.blockSize, (data, sequence, aad) => this.encryptor!.encrypt(data, sequence, aad), this.sendSequence,
      this.outboundPacketMode(),
      this.signer ? (data, sequence) => this.signer!.sign(data, sequence) : undefined);
    this.sendSequence = nextSequenceNumber(this.sendSequence);
    if (this.strictKex && payload[0] === SSH_MSG_NEWKEYS) this.sendSequence = 0;
    await this.write(packet);
  }

  private enqueueDeferredOutbound(payload: Uint8Array): void {
    if (this.deferredOutboundBytes + payload.length > MAX_DEFERRED_OUTBOUND_BYTES) {
      this.fail(new Error('SSH deferred output limit exceeded during key re-exchange'), 'rekey_output_limit');
      return;
    }
    this.deferredOutbound.push(payload);
    this.deferredOutboundBytes += payload.length;
  }

  private async flushDeferredOutbound(): Promise<void> {
    await this.serialSend(async () => {
      while (this.deferredOutbound.length > 0) {
        const payload = this.deferredOutbound.shift()!;
        this.deferredOutboundBytes -= payload.length;
        await this.sendEncryptedRaw(payload);
      }
      this.deferOutbound = false;
    });
  }

  private async sendChannelData(channel: SSHChannel, chunk: ChannelDataChunk): Promise<void> {
    if (this.deferOutbound) {
      if (!this.encryptor) throw new Error('SSH encryption is not initialized');
      const payload = new Uint8Array(chunk.payloadLength);
      channel.writeChannelDataPayload(payload, 0, chunk.source, chunk.sourceOffset, chunk.bytesConsumed);
      this.enqueueDeferredOutbound(payload);
      return;
    }
    await this.serialSend(async () => {
      if (!this.encryptor) throw new Error('SSH encryption is not initialized');
      const spec = getCipherSpec(this.cipherC2SActive);
      const packet = await SSHPacketBuilder.buildWithPayloadWriter(chunk.payloadLength, (target, offset) => channel.writeChannelDataPayload(target, offset, chunk.source, chunk.sourceOffset, chunk.bytesConsumed), spec.blockSize, (data, sequence, aad) => this.encryptor!.encrypt(data, sequence, aad), this.sendSequence,
        this.outboundPacketMode(),
        this.signer ? (data, sequence) => this.signer!.sign(data, sequence) : undefined);
      this.sendSequence = nextSequenceNumber(this.sendSequence);
      await this.write(packet);
    });
  }

  private async serialSend(operation: () => Promise<void>): Promise<void> {
    const next = this.sendChain.then(operation);
    this.sendChain = next.catch(() => undefined);
    await next;
  }

  private async write(data: Uint8Array): Promise<void> {
    const writer = this.writer ?? this.socket.writable.getWriter();
    this.writer = writer;
    await writer.write(data);
  }

  private readBytes(bytes: Uint8Array, offset: number): { value: Uint8Array; next: number } {
    if (offset + 4 > bytes.length) throw new Error('Malformed SSH key data');
    const length = readUint32(bytes, offset);
    if (length > bytes.length - offset - 4) throw new Error('Malformed SSH key data');
    return { value: bytes.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
  }

  private readString(bytes: Uint8Array, offset: number): { value: string; next: number } {
    const field = this.readBytes(bytes, offset);
    try {
      return { value: new TextDecoder('utf-8', { fatal: true }).decode(field.value), next: field.next };
    } catch {
      throw new Error('Malformed SSH text field');
    }
  }

  private sshEcdsaToRaw(signature: Uint8Array, coordinateBytes: number): Uint8Array {
    const rField = this.readBytes(signature, 0);
    const sField = this.readBytes(signature, rField.next);
    if (sField.next !== signature.length) throw new Error('Malformed ECDSA signature trailing data');
    const trim = (value: Uint8Array): Uint8Array => {
      if (value.length === 0 || (value[0] & 0x80) !== 0) throw new Error('ECDSA signature integers must be positive');
      if (value.length > 1 && value[0] === 0 && (value[1] & 0x80) === 0) throw new Error('ECDSA signature integer is not minimally encoded');
      const normalized = value.length > 1 && value[0] === 0 ? value.subarray(1) : value;
      if (normalized.every((byte) => byte === 0)) throw new Error('ECDSA signature integers must be non-zero');
      return normalized;
    };
    const r = trim(rField.value); const s = trim(sField.value);
    if (r.length > coordinateBytes || s.length > coordinateBytes) throw new Error('Invalid ECDSA signature');
    const result = new Uint8Array(coordinateBytes * 2);
    result.set(r, coordinateBytes - r.length);
    result.set(s, coordinateBytes * 2 - s.length);
    return result;
  }

  private base64(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/=+$/, '');
  }

  private base64UrlUnsigned(bytes: Uint8Array): string {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start++;
    return this.base64(bytes.subarray(start)).replace(/\+/g, '-').replace(/\//g, '_');
  }

  private validateDisconnect(payload: Uint8Array): void {
    if (payload.length < 13) throw new Error('Malformed SSH disconnect message');
    let offset = 5;
    offset = this.readBytes(payload, offset).next;
    offset = this.readBytes(payload, offset).next;
    if (offset !== payload.length) throw new Error('Malformed SSH disconnect message');
  }

  private validateDebug(payload: Uint8Array): void {
    if (payload.length < 10 || payload[1] > 1) throw new Error('Malformed SSH debug message');
    let offset = 2;
    offset = this.readBytes(payload, offset).next;
    offset = this.readBytes(payload, offset).next;
    if (offset !== payload.length) throw new Error('Malformed SSH debug message');
  }

  private validateAuthFailure(payload: Uint8Array): { methods: string[]; partialSuccess: boolean } {
    if (payload.length < 6) throw new Error('Malformed SSH authentication failure');
    const methodsLength = readUint32(payload, 1);
    if (methodsLength > payload.length - 6 || methodsLength + 6 !== payload.length) {
      throw new Error('Malformed SSH authentication failure');
    }
    const partialSuccess = payload[payload.length - 1];
    if (partialSuccess > 1) throw new Error('Malformed SSH authentication partial-success flag');
    let methods: string;
    try { methods = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(5, 5 + methodsLength)); }
    catch { throw new Error('Malformed SSH authentication methods'); }
    if (methods && methods.split(',').some((method) => method.length === 0 || !/^[A-Za-z0-9@._+-]+$/.test(method))) {
      throw new Error('Malformed SSH authentication methods');
    }
    return { methods: methods ? methods.split(',') : [], partialSuccess: partialSuccess === 1 };
  }

  private isHostKeyAlgorithmCompatible(negotiated: string | null, keyType: string): boolean {
    if (!negotiated) return false;
    if (isHostCertificateAlgorithmCompatible(negotiated, keyType)) return true;
    if (negotiated === keyType) return true;
    return keyType === 'ssh-rsa' && (negotiated === 'rsa-sha2-256' || negotiated === 'rsa-sha2-512');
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
