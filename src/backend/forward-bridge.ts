import type { ForwardChannel, ForwardChannelOptions } from '../forwarding/channel.ts';
import { logObservabilityEvent } from '../observability/log.ts';
import { classifyForwardError } from '../observability/classify.ts';

export const FORWARD_BRIDGE_MAX_CHANNELS = 24;
export const FORWARD_BRIDGE_WINDOW_BYTES = 256 * 1024;
const MAX_DATA_CHUNK = 64 * 1024;
const MAX_CHANNEL_ID = 0x7fffffff;
const FORWARD_HOST_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,255}$/;

interface BridgeHost {
  isReady(): boolean;
  openForward(port: number, host: string, options?: ForwardChannelOptions): Promise<ForwardChannel>;
  canSend(): boolean;
  /** 可观测性日志用的主机标识；输出前会做不可逆哈希。 */
  hostId?: () => string | undefined;
  sendJson(value: unknown): void;
  sendBinary(frame: Uint8Array): void;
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

function isChannelId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_CHANNEL_ID;
}

function isForwardHost(host: unknown): host is string {
  return typeof host === 'string' && FORWARD_HOST_PATTERN.test(host);
}

function isForwardPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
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
 * 把 CLI 本地 TCP/SOCKS 连接多路复用到一条 forward 模式 SSH 会话的 direct-tcpip 通道。
 * 每个方向最多保留 256 KiB 未确认数据，通道数上限 24，不落盘、不写审计、不创建后台任务。
 */
export class ForwardBridge {
  private readonly channels = new Map<number, BridgeChannel>();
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
    this.channels.clear();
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
      default:
        return false;
    }
  }

  async handleBinary(message: Uint8Array): Promise<void> {
    if (message.length < 4) throw new Error('Invalid forwarding data frame');
    const id = readChannelId(message);
    const payload = message.subarray(4);
    const channel = this.channels.get(id);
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
    if (this.channels.size >= FORWARD_BRIDGE_MAX_CHANNELS) {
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
    const channel = this.channels.get(id);
    if (!channel) return;
    channel.state = 'closed';
    this.channels.delete(id);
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
    const channel = this.channels.get(id);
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
    const channel = this.channels.get(id);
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
    const wake = channel.wake;
    channel.wake = undefined;
    wake?.();
    const forward = channel.forward;
    channel.forward = undefined;
    if (forward) void forward.close().catch(() => undefined);
    if (this.host.canSend()) this.host.sendJson({ type: 'forward_error', id: channel.id, message: errorText(error) });
  }
}
