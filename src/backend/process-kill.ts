import { SSHChannel } from '../ssh/channel';
import type { ProcessServerMessage } from '../shared/protocol';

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

const KILL_CHANNEL_OPEN_TIMEOUT_MS = 15_000;
// Bound the per-kill stdout/stderr payload returned to the browser. `kill` usually produces no
// output on success, but a hostile or buggy server could dump arbitrary data through the exec
// channel; cap the bytes we keep per stream so one bad request cannot exhaust worker memory.
const KILL_MAX_BUFFER_BYTES = 4 * 1024;

export interface ProcessKillHost {
  isReady(): boolean;
  isMonitorAttached(): boolean;
  allocateChannelID(): number;
  registerChannel(channelID: number, channel: SSHChannel): void;
  unregisterChannel(channelID: number): void;
  sendEncrypted(payload: Uint8Array): Promise<void>;
  closeAuxiliaryChannel(channel: SSHChannel): Promise<void>;
  send(value: ProcessServerMessage): void;
}

/**
 * 每个 kill 请求使用独立 exec 通道，避免干扰 top 监控通道。
 * 负责打开超时、stderr/stdout 限长缓冲、结果聚合与通道关闭清理。
 */
export class ProcessKillController {
  private readonly host: ProcessKillHost;
  // Concurrent `kill -TERM <pid>` requests, keyed by local channel ID.
  private readonly pendingKillChannels = new Map<number, PendingKillChannel>();

  constructor(host: ProcessKillHost) {
    this.host = host;
  }

  async open(pid: number, requestId: string): Promise<void> {
    if (!this.host.isMonitorAttached()) throw new Error('Process-monitor WebSocket is not attached');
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

  /** 监控 WebSocket 断开后关闭已确认的 kill 通道；未确认的等待服务端回包再清理。 */
  onMonitorDetach(): void {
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

  async handleOpenConfirmation(channel: SSHChannel, channelID: number): Promise<boolean> {
    const kill = this.pendingKillChannels.get(channelID);
    if (!kill) return false;
    kill.openConfirmed = true;
    if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
    if (kill.cancelled || !this.host.isMonitorAttached()) {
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

  handleOpenFailure(channelID: number): boolean {
    const kill = this.pendingKillChannels.get(channelID);
    if (!kill) return false;
    this.finalizeKill(kill, 'SSH server rejected the kill channel');
    return true;
  }

  handleData(channelID: number, output: Uint8Array): boolean {
    const kill = this.pendingKillChannels.get(channelID);
    if (!kill) return false;
    this.appendKillOutput(kill, output, false);
    return true;
  }

  handleExtendedData(channelID: number, output: Uint8Array): boolean {
    const kill = this.pendingKillChannels.get(channelID);
    if (!kill) return false;
    this.appendKillOutput(kill, output, true);
    return true;
  }

  handleClose(channelID: number): boolean {
    const kill = this.pendingKillChannels.get(channelID);
    if (!kill) return false;
    this.finalizeKill(kill);
    return true;
  }

  shutdown(): void {
    for (const kill of this.pendingKillChannels.values()) {
      if (kill.timeout) clearTimeout(kill.timeout);
    }
    this.pendingKillChannels.clear();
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
    this.host.send({
      type: 'process_kill_result',
      pid: kill.pid,
      requestId: kill.requestId,
      ok,
      exitStatus,
      stdout,
      stderr,
    });
  }

  private clearPendingKill(channel: SSHChannel): void {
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
    this.host.send({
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
}
