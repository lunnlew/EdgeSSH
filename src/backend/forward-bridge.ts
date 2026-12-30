import { ForwardChannel, type ForwardChannelOptions } from '../forwarding/channel.ts';
import type { ChannelDataChunk, SSHChannel } from '../ssh/channel.ts';
import {
  buildCancelTCPIPForwardRequestPayload,
  buildChannelOpenFailurePayload,
  buildTCPIPForwardRequestPayload,
  parseChannelOpenHeader,
  parseForwardedTCPIPOpenPayload,
} from '../ssh/channel-wire.ts';
import {
  SSH_OPEN_ADMINISTRATIVELY_PROHIBITED,
  SSH_OPEN_RESOURCE_SHORTAGE,
  SSH_OPEN_UNKNOWN_CHANNEL_TYPE,
} from '../types.ts';
import { logObservabilityEvent } from '../observability/log.ts';
import { classifyForwardError } from '../observability/classify.ts';

export const FORWARD_BRIDGE_MAX_CHANNELS = 24;
export const FORWARD_BRIDGE_WINDOW_BYTES = 256 * 1024;
/**
 * 反向转发通道号从高段分配：CLI 本地转发（forward_open）只用 1..REVERSE_FORWARD_ID_BASE-1，
 * 服务器打开的 forwarded-tcpip 通道复用 >= REVERSE_FORWARD_ID_BASE 的 id，两侧互不冲突。
 */
export const REVERSE_FORWARD_ID_BASE = 0x40000000;
export const REVERSE_FORWARD_MAX_BINDINGS = 64;
const MAX_DATA_CHUNK = 64 * 1024;
const MAX_CHANNEL_ID = 0x7fffffff;
const FORWARD_HOST_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,255}$/;
const REMOTE_BIND_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0', '*']);

interface BridgeHost {
  isReady(): boolean;
  openForward(port: number, host: string, options?: ForwardChannelOptions): Promise<ForwardChannel>;
  canSend(): boolean;
  /** 可观测性日志用的主机标识；输出前会做不可逆哈希。 */
  hostId?: () => string | undefined;
  sendJson(value: unknown): void;
  sendBinary(frame: Uint8Array): void;
  /** 反向转发：发送原始加密 SSH 报文（OPEN_CONFIRMATION / GLOBAL_REQUEST 等）。 */
  sendEncrypted(payload: Uint8Array): Promise<void>;
  sendChannelData(channel: SSHChannel, chunk: ChannelDataChunk): Promise<void>;
  /** 发送完整 want-reply 全局请求报文（tcpip-forward / cancel-tcpip-forward）。 */
  sendGlobalRequest(payload: Uint8Array): Promise<{ success: boolean; payload: Uint8Array }>;
  /** 反向通道需注册到会话的转发表，data/eof/close 才能路由到 ForwardChannel。 */
  registerForward(id: number, channel: ForwardChannel): void;
  unregisterForward(id: number): void;
}

interface BridgeChannel {
  id: number;
  state: 'opening' | 'open' | 'closed';
  forward?: ForwardChannel;
  sent: number;
  acked: number;
  receiveCredit: number;
  writeChain: Promise<void>;
  localEof: boolean;
  wake?: () => void;
  pump?: Promise<void>;
}

interface RemoteBinding {
  id: number;
  bindHost: string;
  bindPort: number;
  host: string;
  port: number;
}

function isChannelId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_CHANNEL_ID;
}

function isForwardHost(host: unknown): host is string {
  return typeof host === 'string' && FORWARD_HOST_PATTERN.test(host);
}

function isForwardPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** 反向转发的本机目标只允许回环与内网地址，避免隧道被用于访问任意外网。 */
export function isLoopbackOrIntranetHost(host: string): boolean {
  const normalized = host.toLowerCase();
  if (normalized === 'localhost' || normalized === '::1') return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  if (ipv4) {
    const [first, second] = [Number(ipv4[1]), Number(ipv4[2])];
    if ([first, second, Number(ipv4[3]), Number(ipv4[4])].some((value) => value > 255)) return false;
    if (first === 127) return true;
    if (first === 10) return true;
    if (first === 192 && second === 168) return true;
    if (first === 172 && second >= 16 && second <= 31) return true;
    return false;
  }
  return /^f[cd][0-9a-f]{2}:/.test(normalized);
}

function isRemoteBindHost(host: unknown): host is string {
  return typeof host === 'string' && REMOTE_BIND_HOSTS.has(host);
}

function readChannelId(frame: Uint8Array): number {
  return ((frame[0] << 24) | (frame[1] << 16) | (frame[2] << 8) | frame[3]) >>> 0;
}

function writeChannelId(frame: Uint8Array, id: number): void {
  frame[0] = (id >>> 24) & 0xff;
  frame[1] = (id >>> 16) & 0xff;
  frame[2] = (id >>> 8) & 0xff;
  frame[3] = id & 0xff;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 512) || 'Forwarding channel failed';
}

/**
 * 把 CLI 本地 TCP/SOCKS 连接多路复用到一条 forward 模式 SSH 会话的 direct-tcpip 通道，
 * 并承接反向转发（-R）：tcpip-forward 绑定远端监听端口，forwarded-tcpip 连入经桥回 CLI 本机目标。
 * 每个方向最多保留 256 KiB 未确认数据，通道数上限 24，不落盘、不写审计、不创建后台任务。
 */
export class ForwardBridge {
  private readonly channels = new Map<number, BridgeChannel>();
  private readonly reverseChannels = new Map<number, BridgeChannel>();
  private readonly bindings = new Map<number, RemoteBinding>();
  private nextReverseChannelId = REVERSE_FORWARD_ID_BASE;
  private readonly host: BridgeHost;
  private disposed = false;

  constructor(host: BridgeHost) {
    this.host = host;
  }

  dispose(): void {
    this.disposed = true;
    for (const channel of this.channels.values()) {
      channel.state = 'closed';
      const wake = channel.wake;
      channel.wake = undefined;
      wake?.();
    }
    for (const channel of this.reverseChannels.values()) {
      channel.state = 'closed';
      const wake = channel.wake;
      channel.wake = undefined;
      wake?.();
    }
    this.channels.clear();
    this.reverseChannels.clear();
    this.bindings.clear();
  }

  async handleMessage(value: Record<string, unknown>): Promise<boolean> {
    switch (value.type) {
      case 'forward_open':
        await this.open(value);
        return true;
      case 'forward_close':
        await this.closeChannel(value);
        return true;
      case 'forward_eof':
        await this.endChannel(value);
        return true;
      case 'forward_ack':
        this.acknowledge(value);
        return true;
      case 'remote_forward_bind':
        await this.bindRemote(value);
        return true;
      case 'remote_forward_unbind':
        await this.unbindRemote(value);
        return true;
      default:
        return false;
    }
  }

  async handleBinary(message: Uint8Array): Promise<void> {
    if (message.length < 4) throw new Error('Invalid forwarding data frame');
    const id = readChannelId(message);
    const payload = message.subarray(4);
    const channel = this.findChannel(id);
    if (!channel || channel.state !== 'open' || !channel.forward || payload.length === 0) return;
    if (payload.length > MAX_DATA_CHUNK) throw new Error('Forwarding data chunk exceeds 64 KiB');
    if (payload.length > channel.receiveCredit) {
      this.fail(channel, new Error('Forwarding data exceeds the receive window'));
      return;
    }
    channel.receiveCredit -= payload.length;
    const data = payload.slice();
    channel.writeChain = channel.writeChain.then(async () => {
      if (channel.state !== 'open' || !channel.forward) return;
      try {
        await channel.forward.write(data);
        if (channel.state !== 'open') return;
        channel.receiveCredit += data.length;
        if (this.host.canSend()) this.host.sendJson({ type: 'forward_credit', id, bytes: data.length });
      } catch (error) {
        this.fail(channel, error);
      }
    });
    await channel.writeChain;
  }

  /** SSH 服务器为反向转发打开的 forwarded-tcpip 通道：匹配绑定、确认打开并通知 CLI 桥回本机目标。 */
  async handleForwardedOpen(payload: Uint8Array): Promise<void> {
    const open = parseForwardedTCPIPOpenPayload(payload);
    const binding = this.findBinding(open.connectedPort);
    if (!binding) {
      await this.rejectServerOpen(open.senderChannelID, SSH_OPEN_ADMINISTRATIVELY_PROHIBITED, 'No remote forwarding listener matches this port');
      return;
    }
    if (this.disposed || !this.host.isReady()) {
      await this.rejectServerOpen(open.senderChannelID, SSH_OPEN_RESOURCE_SHORTAGE, 'Forwarding SSH connection is not ready');
      return;
    }
    if (this.activeChannels() >= FORWARD_BRIDGE_MAX_CHANNELS) {
      this.logFailure(`Too many forwarding channels (max ${FORWARD_BRIDGE_MAX_CHANNELS})`);
      await this.rejectServerOpen(open.senderChannelID, SSH_OPEN_RESOURCE_SHORTAGE, 'Too many forwarding channels');
      return;
    }
    const id = this.allocateReverseChannelId();
    const channel: BridgeChannel = {
      id, state: 'open', sent: 0, acked: 0,
      receiveCredit: FORWARD_BRIDGE_WINDOW_BYTES, writeChain: Promise.resolve(), localEof: false,
    };
    const forward = new ForwardChannel({
      send: (outbound) => this.host.sendEncrypted(outbound),
      data: (sshChannel, chunk) => this.host.sendChannelData(sshChannel, chunk),
      remove: () => {
        this.reverseChannels.delete(id);
        this.host.unregisterForward(id);
      },
    }, {
      remoteOpen: { payload, localChannelID: id },
      idleTimeoutMs: 0,
      onRemoteEof: () => this.remoteEof(channel),
      onRemoteClose: () => this.remoteClose(channel),
    });
    channel.forward = forward;
    this.reverseChannels.set(id, channel);
    this.host.registerForward(id, forward);
    await this.host.sendEncrypted(forward.channel.buildOpenConfirmation());
    if (!this.host.canSend()) {
      this.fail(channel, new Error('WebSocket is closed'));
      return;
    }
    this.host.sendJson({
      type: 'remote_forward_open',
      id,
      host: binding.host,
      port: binding.port,
      bindHost: binding.bindHost,
      bindPort: binding.bindPort,
      originatorHost: open.originatorAddress,
      originatorPort: open.originatorPort,
      creditBytes: FORWARD_BRIDGE_WINDOW_BYTES,
    });
    channel.pump = this.pump(channel);
  }

  /** 非 forward 模式或未就绪时对服务器打开的通道做通用拒绝。 */
  async rejectServerOpen(senderChannelID: number, reasonCode: number, description: string): Promise<void> {
    try {
      await this.host.sendEncrypted(buildChannelOpenFailurePayload(senderChannelID, reasonCode, description));
    } catch { /* The SSH session may already be closing. */ }
  }

  /** 供会话校验服务器通道打开类型（未启用反向转发的会话必须拒绝）。 */
  parseServerChannelOpen(payload: Uint8Array): { name: string; senderChannelID: number } {
    return parseChannelOpenHeader(payload);
  }

  private async bindRemote(value: Record<string, unknown>): Promise<void> {
    const id = value.id;
    if (!isChannelId(id)) throw new Error('Invalid remote forwarding bind id');
    const bindPort = value.bindPort;
    if (typeof bindPort !== 'number' || !Number.isInteger(bindPort) || bindPort < 0 || bindPort > 65535) {
      throw new Error('Invalid remote forwarding bind port');
    }
    const bindHost = value.bindHost === undefined ? '127.0.0.1' : value.bindHost;
    if (!isRemoteBindHost(bindHost)) throw new Error('Invalid remote forwarding bind address');
    const host = value.host;
    const port = value.port;
    if (!isForwardHost(host) || !isForwardPort(port) || !isLoopbackOrIntranetHost(host)) {
      throw new Error('Invalid remote forwarding target');
    }
    const sendBindError = (message: string) => {
      this.logFailure(message);
      if (this.host.canSend()) this.host.sendJson({ type: 'remote_forward_bind_error', id, message });
    };
    if (this.disposed || !this.host.isReady()) {
      sendBindError('Forwarding SSH connection is not ready');
      return;
    }
    if (this.bindings.has(id)) {
      sendBindError('Remote forwarding bind id is already active');
      return;
    }
    if (bindPort !== 0 && [...this.bindings.values()].some((binding) => binding.bindPort === bindPort)) {
      sendBindError('Remote forwarding port is already bound');
      return;
    }
    if (this.bindings.size >= REVERSE_FORWARD_MAX_BINDINGS) {
      sendBindError(`Too many remote forwarding listeners (max ${REVERSE_FORWARD_MAX_BINDINGS})`);
      return;
    }
    const reply = await this.host.sendGlobalRequest(buildTCPIPForwardRequestPayload(bindHost, bindPort));
    let boundPort = bindPort;
    if (reply.success && bindPort === 0) {
      if (reply.payload.length !== 5) {
        sendBindError('The SSH server returned an invalid dynamic bind port');
        return;
      }
      boundPort = ((reply.payload[1] << 24) | (reply.payload[2] << 16) | (reply.payload[3] << 8) | reply.payload[4]) >>> 0;
      if (boundPort < 1 || boundPort > 65535) {
        sendBindError('The SSH server returned an invalid dynamic bind port');
        return;
      }
    }
    if (!reply.success) {
      sendBindError('The SSH server rejected the remote forwarding request (AllowTcpForwarding/GatewayPorts/PermitListen)');
      return;
    }
    this.bindings.set(id, { id, bindHost, bindPort: boundPort, host, port });
    if (this.host.canSend()) {
      this.host.sendJson({ type: 'remote_forward_bind_ok', id, bindHost, bindPort: boundPort, host, port });
    }
  }

  private async unbindRemote(value: Record<string, unknown>): Promise<void> {
    const id = value.id;
    if (!isChannelId(id)) throw new Error('Invalid remote forwarding bind id');
    const binding = this.bindings.get(id);
    if (!binding) return;
    const reply = await this.host.sendGlobalRequest(
      buildCancelTCPIPForwardRequestPayload(binding.bindHost, binding.bindPort),
    );
    if (!reply.success) {
      this.logFailure('The SSH server rejected the remote forwarding cancel request');
      if (this.host.canSend()) this.host.sendJson({ type: 'remote_forward_unbind_error', id, message: 'The SSH server rejected the remote forwarding cancel request' });
      return;
    }
    this.bindings.delete(id);
    if (this.host.canSend()) this.host.sendJson({ type: 'remote_forward_unbind_ok', id });
  }

  private findBinding(connectedPort: number): RemoteBinding | undefined {
    for (const binding of this.bindings.values()) {
      if (binding.bindPort === connectedPort) return binding;
    }
    return undefined;
  }

  private allocateReverseChannelId(): number {
    for (let attempt = 0; attempt <= MAX_CHANNEL_ID - REVERSE_FORWARD_ID_BASE; attempt++) {
      const id = this.nextReverseChannelId;
      this.nextReverseChannelId = this.nextReverseChannelId >= MAX_CHANNEL_ID ? REVERSE_FORWARD_ID_BASE : this.nextReverseChannelId + 1;
      if (!this.reverseChannels.has(id)) return id;
    }
    throw new Error('No free reverse forwarding channel id');
  }

  private activeChannels(): number {
    return this.channels.size + this.reverseChannels.size;
  }

  private findChannel(id: number): BridgeChannel | undefined {
    return this.channels.get(id) ?? this.reverseChannels.get(id);
  }

  private async open(value: Record<string, unknown>): Promise<void> {
    const id = value.id;
    if (!isChannelId(id)) throw new Error('Invalid forwarding channel id');
    const host = value.host;
    const port = value.port;
    if (!isForwardHost(host) || !isForwardPort(port)) throw new Error('Invalid forwarding target');
    const sendError = (message: string) => {
      this.logFailure(message);
      if (this.host.canSend()) this.host.sendJson({ type: 'forward_open_error', id, message });
    };
    if (this.disposed || !this.host.isReady()) {
      sendError('Forwarding SSH connection is not ready');
      return;
    }
    if (this.channels.has(id)) {
      sendError('Forwarding channel id is already active');
      return;
    }
    if (this.activeChannels() >= FORWARD_BRIDGE_MAX_CHANNELS) {
      sendError(`Too many forwarding channels (max ${FORWARD_BRIDGE_MAX_CHANNELS})`);
      return;
    }
    const channel: BridgeChannel = {
      id, state: 'opening', sent: 0, acked: 0,
      receiveCredit: FORWARD_BRIDGE_WINDOW_BYTES, writeChain: Promise.resolve(), localEof: false,
    };
    this.channels.set(id, channel);
    try {
      const forward = await this.host.openForward(port, host, {
        openTimeoutMs: 15_000,
        idleTimeoutMs: 0,
        onRemoteEof: () => this.remoteEof(channel),
        onRemoteClose: () => this.remoteClose(channel),
      });
      if (channel.state === 'closed' || this.disposed) {
        void forward.close().catch(() => undefined);
        return;
      }
      channel.forward = forward;
      channel.state = 'open';
      if (!this.host.canSend()) {
        this.fail(channel, new Error('WebSocket is closed'));
        return;
      }
      this.host.sendJson({ type: 'forward_open_ok', id, creditBytes: FORWARD_BRIDGE_WINDOW_BYTES });
      channel.pump = this.pump(channel);
    } catch (error) {
      if (channel.state === 'closed') return;
      channel.state = 'closed';
      this.channels.delete(id);
      sendError(errorText(error));
    }
  }

  private async closeChannel(value: Record<string, unknown>): Promise<void> {
    const id = value.id;
    if (!isChannelId(id)) throw new Error('Invalid forwarding channel id');
    const channel = this.findChannel(id);
    if (!channel) return;
    channel.state = 'closed';
    this.channels.delete(id);
    this.reverseChannels.delete(id);
    const wake = channel.wake;
    channel.wake = undefined;
    wake?.();
    const forward = channel.forward;
    channel.forward = undefined;
    if (forward) void forward.close().catch(() => undefined);
    await channel.writeChain;
  }

  private async endChannel(value: Record<string, unknown>): Promise<void> {
    const id = value.id;
    if (!isChannelId(id)) throw new Error('Invalid forwarding channel id');
    const channel = this.findChannel(id);
    if (!channel || channel.state !== 'open' || !channel.forward || channel.localEof) return;
    channel.localEof = true;
    channel.writeChain = channel.writeChain.then(async () => {
      if (channel.state !== 'open' || !channel.forward) return;
      try { await channel.forward.end(); }
      catch (error) { this.fail(channel, error); }
    });
    await channel.writeChain;
  }

  private acknowledge(value: Record<string, unknown>): void {
    const id = value.id;
    if (!isChannelId(id)) throw new Error('Invalid forwarding channel id');
    const channel = this.findChannel(id);
    if (!channel || channel.state !== 'open') return;
    const bytes = value.bytes;
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < channel.acked || bytes > channel.sent) {
      this.fail(channel, new Error('Invalid forwarding acknowledgement'));
      return;
    }
    channel.acked = bytes;
    const wake = channel.wake;
    channel.wake = undefined;
    wake?.();
  }

  private async pump(channel: BridgeChannel): Promise<void> {
    const forward = channel.forward!;
    const reader = forward.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || channel.state !== 'open') break;
        let offset = 0;
        while (offset < value.length && channel.state === 'open') {
          const outstanding = channel.sent - channel.acked;
          if (outstanding >= FORWARD_BRIDGE_WINDOW_BYTES) {
            await this.waitForAck(channel);
            continue;
          }
          const length = Math.min(MAX_DATA_CHUNK, value.length - offset, FORWARD_BRIDGE_WINDOW_BYTES - outstanding);
          if (length <= 0) continue;
          if (!this.host.canSend()) {
            this.fail(channel, new Error('WebSocket is closed'));
            return;
          }
          const frame = new Uint8Array(4 + length);
          writeChannelId(frame, channel.id);
          frame.set(value.subarray(offset, offset + length), 4);
          this.host.sendBinary(frame);
          channel.sent += length;
          offset += length;
        }
        if (channel.state !== 'open') break;
      }
    } catch (error) {
      if (channel.state !== 'closed') this.fail(channel, error);
    } finally {
      try { reader.releaseLock(); } catch { /* already released */ }
    }
  }

  private waitForAck(channel: BridgeChannel): Promise<void> {
    if (channel.state !== 'open' || channel.sent - channel.acked < FORWARD_BRIDGE_WINDOW_BYTES) return Promise.resolve();
    return new Promise((resolve) => {
      channel.wake = () => { channel.wake = undefined; resolve(); };
    });
  }

  private remoteEof(channel: BridgeChannel): void {
    if (channel.state !== 'open' || !this.host.canSend()) return;
    this.host.sendJson({ type: 'forward_eof', id: channel.id });
  }

  private remoteClose(channel: BridgeChannel): void {
    if (channel.state === 'closed') return;
    channel.state = 'closed';
    this.channels.delete(channel.id);
    this.reverseChannels.delete(channel.id);
    channel.forward = undefined;
    const wake = channel.wake;
    channel.wake = undefined;
    wake?.();
    if (this.host.canSend()) this.host.sendJson({ type: 'forward_close', id: channel.id });
  }

  private logFailure(error: unknown): void {
    const classification = classifyForwardError(error);
    const hostId = this.host.hostId?.();
    logObservabilityEvent({
      event: 'forward.channel_failed',
      level: 'error',
      stage: 'forward',
      errorKind: classification.errorKind,
      errorCode: classification.errorCode,
      retryable: classification.retryable,
      mode: 'forward',
      ...(hostId ? { hostId } : {}),
    });
  }

  private fail(channel: BridgeChannel, error: unknown): void {
    if (channel.state === 'closed') return;
    this.logFailure(error);
    channel.state = 'closed';
    this.channels.delete(channel.id);
    this.reverseChannels.delete(channel.id);
    const wake = channel.wake;
    channel.wake = undefined;
    wake?.();
    const forward = channel.forward;
    channel.forward = undefined;
    if (forward) void forward.close().catch(() => undefined);
    if (this.host.canSend()) this.host.sendJson({ type: 'forward_error', id: channel.id, message: errorText(error) });
  }
}
