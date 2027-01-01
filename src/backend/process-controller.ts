import {
  SSH_MSG_CHANNEL_FAILURE,
  SSH_MSG_CHANNEL_SUCCESS,
} from '../types';
import { SSHChannel } from '../ssh/channel';
import { ProcessSnapshotSampler } from './process-snapshot-sampler';
import { PROCESS_MONITOR_COMMAND, PROCESS_SNAPSHOT_MARKER } from './process-monitor-command';
import { retainTrailingMarkerPrefix } from './process-framing';
import type { ProcessServerMessage } from '../shared/protocol';
import { ProcessKillController } from './process-kill';
import { ProcessLogsController } from './process-logs';

interface PendingChannelOpen {
  readonly channelID: number;
  readonly channel: SSHChannel;
  timeout: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
}
const CHANNEL_OPEN_TIMEOUT_MS = 15_000;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
export interface ProcessControllerHost {
  isClosed(): boolean;
  isReady(): boolean;
  allocateChannelID(): number;
  registerChannel(channelID: number, channel: SSHChannel): void;
  unregisterChannel(channelID: number): void;
  sendEncrypted(payload: Uint8Array): Promise<void>;
  closeAuxiliaryChannel(channel: SSHChannel): Promise<void>;
  auditProcessLogs?(info: { pid: number; source: 'journal' | 'file'; target: string }): void;
}

/**
 * Owns the process-monitor WebSocket, top snapshot framing/CPU sampling, and the
 * per-kill exec channels. All SSH channel lifecycle details are delegated by host.
 */
export class ProcessController {
  private readonly host: ProcessControllerHost;
  private attachUrlValue = '';
  webSocket: WebSocket | null = null;
  private channel: SSHChannel | null = null;
  private buffer = '';
  private readonly sampler = new ProcessSnapshotSampler();
  private decoder = new TextDecoder();
  private pendingOpen: PendingChannelOpen | null = null;
  private readonly kills: ProcessKillController;
  private readonly logs: ProcessLogsController;

  constructor(host: ProcessControllerHost) {
    this.host = host;
    this.kills = new ProcessKillController({
      isReady: () => host.isReady(),
      isMonitorAttached: () => this.webSocket !== null,
      allocateChannelID: () => host.allocateChannelID(),
      registerChannel: (channelID, channel) => host.registerChannel(channelID, channel),
      unregisterChannel: (channelID) => host.unregisterChannel(channelID),
      sendEncrypted: (payload) => host.sendEncrypted(payload),
      closeAuxiliaryChannel: (channel) => host.closeAuxiliaryChannel(channel),
      send: (value) => this.send(value),
    });
    this.logs = new ProcessLogsController({
      isReady: () => host.isReady(),
      isMonitorAttached: () => this.webSocket !== null,
      allocateChannelID: () => host.allocateChannelID(),
      registerChannel: (channelID, channel) => host.registerChannel(channelID, channel),
      unregisterChannel: (channelID) => host.unregisterChannel(channelID),
      sendEncrypted: (payload) => host.sendEncrypted(payload),
      closeAuxiliaryChannel: (channel) => host.closeAuxiliaryChannel(channel),
      send: (value) => this.send(value),
      ...(host.auditProcessLogs ? { auditProcessLogs: host.auditProcessLogs } : {}),
    });
  }

  get attachUrl(): string {
    return this.attachUrlValue;
  }

  setAttachUrl(url: string): void {
    if (!/^\/api\/processes\?/.test(url)) throw new Error('Invalid process attach URL');
    this.attachUrlValue = url;
  }

  attachWebSocket(ws: WebSocket): void {
    if (this.host.isClosed() || this.webSocket) {
      try { ws.close(1008, 'Process monitor is unavailable'); } catch { /* already closed */ }
      return;
    }
    this.webSocket = ws;
  }

  detachWebSocket(ws: WebSocket): void {
    if (this.webSocket !== ws) return;
    this.webSocket = null;
    void this.closeChannel();
    // Outstanding kill/log requests cannot deliver their result back without the monitor socket;
    // close them so the server releases the SSH channels.
    this.kills.onMonitorDetach();
    this.logs.onMonitorDetach();
  }

  async handleClientMessage(message: string | ArrayBuffer): Promise<void> {
    if (this.host.isClosed() || !this.webSocket) return;
    if (message instanceof ArrayBuffer || message.length > 4096) throw new Error('Invalid process-monitor message');
    let decoded: unknown;
    try { decoded = JSON.parse(message); } catch { throw new Error('Invalid process-monitor JSON'); }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('Invalid process-monitor message');
    const value = decoded as Record<string, unknown>;
    if (value.type === 'ping') { this.send({ type: 'pong' }); return; }
    if (value.type === 'process_start') { await this.openChannel(); return; }
    if (value.type === 'process_stop') { await this.closeChannel(); return; }
    if (value.type === 'process_kill') {
      const pid = value.pid;
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) {
        throw new Error('Invalid process-kill request: PID out of range');
      }
      const requestId = value.requestId;
      if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 64) {
        throw new Error('Invalid process-kill request: requestId is missing or too long');
      }
      await this.kills.open(pid, requestId);
      return;
    }
    if (value.type === 'process_logs') { await this.logs.open(value); return; }
    if (value.type === 'process_logs_stop') { await this.logs.stop(value); return; }
    throw new Error('Unsupported process-monitor message');
  }

  async openChannel(): Promise<void> {
    if (!this.webSocket) throw new Error('Process-monitor WebSocket is not attached');
    if (!this.host.isReady()) throw new Error('SSH connection is not ready');
    if (this.pendingOpen?.cancelled) throw new Error('The previous process channel is still closing');
    if (this.channel) {
      this.send({ type: 'process_ready' });
      return;
    }
    const channelID = this.host.allocateChannelID();
    const channel = new SSHChannel();
    const pending: PendingChannelOpen = { channelID, channel, timeout: null, cancelled: false };
    this.host.registerChannel(channelID, channel);
    this.channel = channel;
    this.buffer = '';
    this.decoder = new TextDecoder();
    this.sampler.reset();
    this.pendingOpen = pending;
    try {
      await this.host.sendEncrypted(channel.buildOpenSession(channelID));
      if (this.pendingOpen === pending) {
        pending.timeout = setTimeout(() => this.expirePendingOpen(pending), CHANNEL_OPEN_TIMEOUT_MS);
      }
    } catch (error) {
      this.clearPendingOpen(channel);
      this.host.unregisterChannel(channelID);
      this.channel = null;
      throw error;
    }
  }

  async closeChannel(): Promise<void> {
    const channel = this.channel;
    const pending = this.pendingOpen;
    if (pending?.channel === channel) pending.cancelled = true;
    this.channel = null;
    this.buffer = '';
    this.sampler.reset();
    if (!channel?.isOpen()) return;
    await this.host.closeAuxiliaryChannel(channel);
  }

  consumeOutput(data: Uint8Array): void {
    this.buffer += this.decoder.decode(data, { stream: true });
    if (this.buffer.length > MAX_BUFFER_BYTES) {
      const marker = this.buffer.lastIndexOf(PROCESS_SNAPSHOT_MARKER);
      this.buffer = marker >= 0
        ? this.buffer.slice(marker)
        : retainTrailingMarkerPrefix(this.buffer, PROCESS_SNAPSHOT_MARKER);
      this.sendError('Process snapshot exceeded the buffer limit');
      return;
    }
    while (true) {
      const first = this.buffer.indexOf(PROCESS_SNAPSHOT_MARKER);
      if (first < 0) {
        this.buffer = retainTrailingMarkerPrefix(this.buffer, PROCESS_SNAPSHOT_MARKER);
        return;
      }
      if (first > 0) this.buffer = this.buffer.slice(first);
      const next = this.buffer.indexOf(PROCESS_SNAPSHOT_MARKER, PROCESS_SNAPSHOT_MARKER.length);
      if (next < 0) return;
      this.emitSnapshot(this.buffer.slice(PROCESS_SNAPSHOT_MARKER.length, next));
      this.buffer = this.buffer.slice(next);
    }
  }

  flushBuffer(): void {
    this.buffer += this.decoder.decode();
    const marker = this.buffer.lastIndexOf(PROCESS_SNAPSHOT_MARKER);
    if (marker >= 0) this.emitSnapshot(this.buffer.slice(marker + PROCESS_SNAPSHOT_MARKER.length));
    this.buffer = '';
    this.decoder = new TextDecoder();
  }

  emitSnapshot(raw: string): void {
    const snapshot = this.sampler.parse(raw);
    if (snapshot) this.send({ type: 'process_snapshot', ...snapshot });
  }

  private expirePendingOpen(expected: PendingChannelOpen): void {
    if (this.pendingOpen !== expected) return;
    this.pendingOpen = null;
    expected.timeout = null;
    expected.cancelled = true;
    if (this.channel === expected.channel) this.channel = null;
    this.sendError('Timed out opening the process-monitor channel');
    if (expected.channel.isOpen()) void this.host.closeAuxiliaryChannel(expected.channel);
    try { this.webSocket?.close(1011, 'Process channel setup timed out'); } catch { /* already closed */ }
  }

  clearPending(channel?: SSHChannel): void {
    this.clearPendingOpen(channel);
  }

  private clearPendingOpen(channel?: SSHChannel): void {
    const pending = this.pendingOpen;
    if (!pending || (channel && pending.channel !== channel)) return;
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.timeout = null;
    this.pendingOpen = null;
  }

  /** Writes one JSON control message to the attached monitor WebSocket. */
  send(value: ProcessServerMessage): void {
    if (this.webSocket?.readyState === WebSocket.OPEN) this.webSocket.send(JSON.stringify(value));
  }

  sendError(message: string): void {
    this.send({ type: 'process_error', message });
  }

  // --- SSH channel events routed by SSHSession ---

  async handleOpenConfirmation(channel: SSHChannel, channelID: number): Promise<boolean> {
    if (await this.kills.handleOpenConfirmation(channel, channelID)) return true;
    if (await this.logs.handleOpenConfirmation(channel, channelID)) return true;
    if (channel === this.channel && this.webSocket && !this.pendingOpen?.cancelled) {
      try {
        await this.host.sendEncrypted(channel.buildExecRequest(PROCESS_MONITOR_COMMAND));
      } catch (error) {
        this.clearPendingOpen(channel);
        this.channel = null;
        await this.host.closeAuxiliaryChannel(channel);
        throw error;
      }
      return true;
    }
    return false;
  }

  handleOpenFailure(channel: SSHChannel, channelID: number): boolean {
    this.clearPendingOpen(channel);
    if (channel === this.channel) {
      this.channel = null;
      this.sendError('SSH server rejected the process-monitor channel');
      return true;
    }
    if (this.logs.handleOpenFailure(channel, channelID)) return true;
    return this.kills.handleOpenFailure(channelID);
  }

  handleRequestResult(channel: SSHChannel, type: number): boolean {
    if (channel !== this.channel) {
      return this.logs.handleRequestResult(channel, type === SSH_MSG_CHANNEL_SUCCESS);
    }
    this.clearPendingOpen(channel);
    if (type === SSH_MSG_CHANNEL_FAILURE) {
      this.channel = null;
      this.sendError('SSH server rejected the top command');
      void this.host.closeAuxiliaryChannel(channel);
    } else if (type === SSH_MSG_CHANNEL_SUCCESS) {
      this.send({ type: 'process_ready' });
    }
    return true;
  }

  handleData(channel: SSHChannel, channelID: number, output: Uint8Array): boolean {
    if (channel === this.channel) {
      this.consumeOutput(output);
      return true;
    }
    if (this.logs.handleData(channel, output)) return true;
    return this.kills.handleData(channelID, output);
  }

  handleExtendedData(channel: SSHChannel, channelID: number, output: Uint8Array): boolean {
    if (channel === this.channel) {
      const message = new TextDecoder().decode(output).trim();
      if (message) this.sendError(message.slice(0, 512));
      return true;
    }
    if (this.logs.handleExtendedData(channel, output)) return true;
    return this.kills.handleExtendedData(channelID, output);
  }

  handleEof(channel: SSHChannel): boolean {
    if (this.logs.handleEof(channel)) return true;
    if (channel !== this.channel) return false;
    this.flushBuffer();
    return true;
  }

  handleClose(channel: SSHChannel, channelID: number): boolean {
    if (channel === this.channel) {
      this.clearPendingOpen(channel);
      this.flushBuffer();
      this.channel = null;
      this.sendError('The process monitor stopped');
      return true;
    }
    if (this.logs.handleClose(channel, channelID)) return true;
    return this.kills.handleClose(channelID);
  }

  /** Session shutdown: release monitors, timers and kill-channel tracking. */
  shutdown(normal: boolean): void {
    this.clearPendingOpen();
    this.channel = null;
    this.buffer = '';
    this.sampler.reset();
    this.kills.shutdown();
    this.logs.shutdown();
    try { this.webSocket?.close(normal ? 1000 : 1011, normal ? 'SSH session closed' : 'SSH session failed'); } catch { /* already closed */ }
    this.webSocket = null;
  }
}
