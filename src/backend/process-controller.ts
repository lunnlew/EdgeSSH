import {
  SSH_MSG_CHANNEL_FAILURE,
  SSH_MSG_CHANNEL_SUCCESS,
} from '../types';
import { SSHChannel } from '../ssh/channel';
import { ProcessSnapshotSampler } from './process-snapshot-sampler';
import { PROCESS_MONITOR_COMMAND, PROCESS_SNAPSHOT_MARKER } from './process-monitor-command';
import { retainTrailingMarkerPrefix } from './process-framing';
import type { ProcessServerMessage } from '../shared/protocol';

interface PendingChannelOpen {
  readonly channelID: number;
  readonly channel: SSHChannel;
  timeout: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
}
interface PendingKillChannel {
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

const CHANNEL_OPEN_TIMEOUT_MS = 15_000;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const KILL_CHANNEL_OPEN_TIMEOUT_MS = 15_000;
// Bound the per-kill stdout/stderr payload returned to the browser. `kill` usually produces no
// output on success, but a hostile or buggy server could dump arbitrary data through the exec
// channel; cap the bytes we keep per stream so one bad request cannot exhaust worker memory.
const KILL_MAX_BUFFER_BYTES = 4 * 1024;

export interface ProcessControllerHost {
  isClosed(): boolean;
  isReady(): boolean;
  allocateChannelID(): number;
  registerChannel(channelID: number, channel: SSHChannel): void;
  unregisterChannel(channelID: number): void;
  sendEncrypted(payload: Uint8Array): Promise<void>;
  closeAuxiliaryChannel(channel: SSHChannel): Promise<void>;
  sendJson(value: ProcessServerMessage): void;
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
  // Concurrent `kill -TERM <pid>` requests, keyed by local channel ID. Each request gets its
  // own exec channel so the top-monitor channel stays undisturbed.
  private readonly pendingKillChannels = new Map<number, PendingKillChannel>();

  constructor(host: ProcessControllerHost) {
    this.host = host;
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
    // Outstanding kill requests cannot deliver their result back without the monitor socket;
    // close them so the server releases the SSH channels.
    for (const kill of [...this.pendingKillChannels.values()]) {
      kill.cancelled = true;
      if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
      if (kill.openConfirmed) {
        if (kill.channel.isOpen() && !kill.channel.hasSentClose()) void this.host.closeAuxiliaryChannel(kill.channel);
        this.finalizeKill(kill, 'Process monitor disconnected');
      }
      // For channels still opening (openConfirmed=false), do NOT delete the entries
      // from pendingKillChannels / channels here. The SSH server may still send
      // CHANNEL_OPEN_CONFIRMATION; removing the channel now would cause
      // handleChannel() to throw "unknown recipient" on that reply and break the
      // SSH session. The CHANNEL_OPEN_CONFIRMATION handler already checks
      // kill.cancelled and will close the channel, after which CHANNEL_CLOSE drives
      // finalize (which releases the maps safely). If the server replies with
      // CHANNEL_OPEN_FAILURE instead, that handler finalizes directly. Either way
      // the entries are cleaned up without racing the server.
    }
  }

  async handleClientMessage(message: string | ArrayBuffer): Promise<void> {
    if (this.host.isClosed() || !this.webSocket) return;
    if (message instanceof ArrayBuffer || message.length > 4096) throw new Error('Invalid process-monitor message');
    let decoded: unknown;
    try { decoded = JSON.parse(message); } catch { throw new Error('Invalid process-monitor JSON'); }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('Invalid process-monitor message');
    const value = decoded as Record<string, unknown>;
    if (value.type === 'ping') { this.host.sendJson({ type: 'pong' }); return; }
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
      await this.openKillChannel(pid, requestId);
      return;
    }
    throw new Error('Unsupported process-monitor message');
  }

  private async openKillChannel(pid: number, requestId: string): Promise<void> {
    if (!this.webSocket) throw new Error('Process-monitor WebSocket is not attached');
    if (!this.host.isReady()) throw new Error('SSH connection is not ready');
    const channelID = this.host.allocateChannelID();
    const channel = new SSHChannel();
    const pending: PendingKillChannel = {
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
    this.host.registerChannel(channelID, channel);
    this.pendingKillChannels.set(channelID, pending);
    try {
      await this.host.sendEncrypted(channel.buildOpenSession(channelID));
      pending.timeout = setTimeout(() => this.expirePendingKill(pending), KILL_CHANNEL_OPEN_TIMEOUT_MS);
    } catch (error) {
      this.clearPendingKill(channel);
      this.host.unregisterChannel(channelID);
      this.pendingKillChannels.delete(channelID);
      throw error;
    }
  }

  async openChannel(): Promise<void> {
    if (!this.webSocket) throw new Error('Process-monitor WebSocket is not attached');
    if (!this.host.isReady()) throw new Error('SSH connection is not ready');
    if (this.pendingOpen?.cancelled) throw new Error('The previous process channel is still closing');
    if (this.channel) {
      this.host.sendJson({ type: 'process_ready' });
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
    if (snapshot) this.host.sendJson({ type: 'process_snapshot', ...snapshot });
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

  private appendKillOutput(kill: PendingKillChannel, output: Uint8Array, isStderr: boolean): void {
    if (kill.finalized) return;
    const maxRemaining = KILL_MAX_BUFFER_BYTES - (isStderr ? kill.stderrBytes : kill.stdoutBytes);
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

  private finalizeKill(kill: PendingKillChannel, errorMessage?: string): void {
    if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
    const firstFinalize = !kill.finalized;
    kill.finalized = true;
    // Always release channel tracking, even on repeat calls. This lets paths that
    // mark `finalized` manually (e.g. expirePendingKill) defer the actual
    // cleanup to the eventual CHANNEL_OPEN_CONFIRMATION → CHANNEL_CLOSE → finalize
    // cycle without leaking the entries.
    this.pendingKillChannels.delete(kill.channelID);
    this.host.unregisterChannel(kill.channelID);
    if (!firstFinalize) return;
    // First-time finalization: flush any buffered decoder tail and deliver the
    // result to the process monitor. Repeat calls are no-ops for the result but
    // still release the channel tracking above.
    const stdoutTail = kill.stdoutDecoder.decode();
    if (stdoutTail) {
      const remaining = KILL_MAX_BUFFER_BYTES - kill.stdoutBytes;
      if (remaining > 0) {
        const slice = stdoutTail.length > remaining ? stdoutTail.slice(0, remaining) : stdoutTail;
        kill.stdout += slice;
        kill.stdoutBytes += slice.length;
      }
    }
    const stderrTail = kill.stderrDecoder.decode();
    if (stderrTail) {
      const remaining = KILL_MAX_BUFFER_BYTES - kill.stderrBytes;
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
    this.host.sendJson({
      type: 'process_kill_result',
      pid: kill.pid,
      requestId: kill.requestId,
      ok,
      exitStatus,
      stdout,
      stderr,
    });
  }

  private clearPendingKill(channel?: SSHChannel): void {
    if (!channel) return;
    const kill = this.pendingKillChannels.get(channel.getLocalChannelID());
    if (!kill || kill.channel !== channel) return;
    if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
    kill.cancelled = true;
  }

  private expirePendingKill(expected: PendingKillChannel): void {
    const current = this.pendingKillChannels.get(expected.channelID);
    if (current !== expected) return;
    expected.timeout = null;
    expected.cancelled = true;
    // Do NOT call finalizeKill() here: finalize would delete the channel
    // from channels, and if the SSH server then sends CHANNEL_OPEN_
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
    this.host.sendJson({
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
    // do NOT delete from channels here — keeping the SSH channel registered
    // means a late CHANNEL_OPEN_CONFIRMATION still resolves in handleChannel()
    // (channel found in channels) and falls through to the generic close
    // branch instead of throwing "unknown recipient". The resulting
    // CHANNEL_CLOSE handler then finds no pending kill and quietly skips
    // finalize, so there is no double result-send.
    this.pendingKillChannels.delete(expected.channelID);
    if (expected.channel.isOpen()) void this.host.closeAuxiliaryChannel(expected.channel);
  }

  /** Low-level writer; SSHSession exposes a replaceable sendProcessJson facade for tests. */
  send(value: ProcessServerMessage): void {
    if (this.webSocket?.readyState === WebSocket.OPEN) this.webSocket.send(JSON.stringify(value));
  }

  sendError(message: string): void {
    this.host.sendJson({ type: 'process_error', message });
  }

  // --- SSH channel events routed by SSHSession ---

  async handleOpenConfirmation(channel: SSHChannel, channelID: number): Promise<boolean> {
    const kill = this.pendingKillChannels.get(channelID);
    if (kill) {
      kill.openConfirmed = true;
      if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
      if (kill.cancelled || this.webSocket === null) {
        await this.host.closeAuxiliaryChannel(channel);
      } else {
        try {
          // The PID is a validated safe integer (1..2^31-1); interpolation is safe because
          // its decimal representation cannot contain shell metacharacters.
          await this.host.sendEncrypted(channel.buildExecRequest(`kill -TERM ${kill.pid}`));
        } catch (error) {
          this.finalizeKill(kill, error instanceof Error ? error.message : String(error));
          await this.host.closeAuxiliaryChannel(channel);
        }
      }
      return true;
    }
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
    const kill = this.pendingKillChannels.get(channelID);
    if (kill) {
      this.finalizeKill(kill, 'SSH server rejected the kill channel');
      return true;
    }
    return false;
  }

  handleRequestResult(channel: SSHChannel, type: number): boolean {
    if (channel !== this.channel) return false;
    this.clearPendingOpen(channel);
    if (type === SSH_MSG_CHANNEL_FAILURE) {
      this.channel = null;
      this.sendError('SSH server rejected the top command');
      void this.host.closeAuxiliaryChannel(channel);
    } else if (type === SSH_MSG_CHANNEL_SUCCESS) {
      this.host.sendJson({ type: 'process_ready' });
    }
    return true;
  }

  handleData(channel: SSHChannel, channelID: number, output: Uint8Array): boolean {
    if (channel === this.channel) {
      this.consumeOutput(output);
      return true;
    }
    const kill = this.pendingKillChannels.get(channelID);
    if (kill) {
      this.appendKillOutput(kill, output, false);
      return true;
    }
    return false;
  }

  handleExtendedData(channel: SSHChannel, channelID: number, output: Uint8Array): boolean {
    if (channel === this.channel) {
      const message = new TextDecoder().decode(output).trim();
      if (message) this.sendError(message.slice(0, 512));
      return true;
    }
    const kill = this.pendingKillChannels.get(channelID);
    if (kill) {
      this.appendKillOutput(kill, output, true);
      return true;
    }
    return false;
  }

  handleEof(channel: SSHChannel): boolean {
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
    const kill = this.pendingKillChannels.get(channelID);
    if (kill) {
      this.finalizeKill(kill);
      return true;
    }
    return false;
  }

  /** Session shutdown: release monitors, timers and kill-channel tracking. */
  shutdown(normal: boolean): void {
    this.clearPendingOpen();
    this.channel = null;
    this.buffer = '';
    this.sampler.reset();
    for (const kill of this.pendingKillChannels.values()) {
      if (kill.timeout) clearTimeout(kill.timeout);
    }
    this.pendingKillChannels.clear();
    try { this.webSocket?.close(normal ? 1000 : 1011, normal ? 'SSH session closed' : 'SSH session failed'); } catch { /* already closed */ }
    this.webSocket = null;
  }
}
