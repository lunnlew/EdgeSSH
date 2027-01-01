import { SSHChannel } from '../ssh/channel';
import type { ProcessLogEndReason, ProcessLogErrorCode, ProcessServerMessage } from '../shared/protocol';
import {
  MAX_LOG_DURATION_MS,
  MAX_LOG_STDERR_BYTES,
  MAX_LOG_STREAMS,
  ProcessLogChunker,
  ProcessLogsError,
  buildProcessLogsCommand,
  logErrorMessage,
  mapLogErrorCode,
  validateProcessLogsRequest,
  validateRequestId,
  type ValidatedProcessLogsRequest,
} from './process-logs-command';

interface PendingLogChannel {
  readonly channelID: number;
  readonly channel: SSHChannel;
  readonly request: ValidatedProcessLogsRequest;
  readonly source: 'journal' | 'file';
  readonly target: string;
  readonly command: string;
  readonly chunker: ProcessLogChunker;
  readonly stderrDecoder: TextDecoder;
  timeout: ReturnType<typeof setTimeout> | null;
  durationTimer: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
  stopped: boolean;
  openConfirmed: boolean;
  finalized: boolean;
  stderr: string;
  stderrBytes: number;
}

const LOG_CHANNEL_OPEN_TIMEOUT_MS = 15_000;

export interface ProcessLogsHost {
  isReady(): boolean;
  isMonitorAttached(): boolean;
  allocateChannelID(): number;
  registerChannel(channelID: number, channel: SSHChannel): void;
  unregisterChannel(channelID: number): void;
  sendEncrypted(payload: Uint8Array): Promise<void>;
  closeAuxiliaryChannel(channel: SSHChannel): Promise<void>;
  send(value: ProcessServerMessage): void;
  /** 写 process.logs 审计（仅主机/pid/来源摘要，不包含日志内容）；失败不影响日志流。 */
  auditProcessLogs?(info: { pid: number; source: 'journal' | 'file'; target: string }): void;
  now?(): number;
}

/**
 * 进程日志跟随控制器：每个请求使用独立 exec 通道运行受限的 journalctl/tail 命令，
 * 流式输出经 WebSocket 分块推送；支持停止、断开清理、超时/总字节/速率上限与受控错误映射。
 */
export class ProcessLogsController {
  private readonly host: ProcessLogsHost;
  private readonly maxDurationMs: number;
  private readonly sessions = new Map<string, PendingLogChannel>();
  private readonly byChannelID = new Map<number, PendingLogChannel>();

  constructor(host: ProcessLogsHost, options: { maxDurationMs?: number } = {}) {
    this.host = host;
    this.maxDurationMs = options.maxDurationMs ?? MAX_LOG_DURATION_MS;
  }

  /** 处理客户端 process_logs 请求；校验失败时直接回送受控错误，不抛出到监控通道。 */
  async open(value: Record<string, unknown>): Promise<void> {
    let request: ValidatedProcessLogsRequest;
    try {
      request = validateProcessLogsRequest(value);
    } catch (error) {
      if (error instanceof ProcessLogsError) {
        this.host.send({
          type: 'process_logs_error',
          requestId: error.requestId ?? '',
          code: error.code,
          message: error.message,
        });
        return;
      }
      throw error;
    }
    if (!this.host.isMonitorAttached()) throw new Error('Process-monitor WebSocket is not attached');
    if (!this.host.isReady()) throw new Error('SSH connection is not ready');
    if (this.sessions.has(request.requestId)) {
      this.sendError(request.requestId, 'invalid_request', 'A log request with this requestId is already active');
      return;
    }
    if (this.sessions.size >= MAX_LOG_STREAMS) {
      this.sendError(request.requestId, 'limit', `At most ${MAX_LOG_STREAMS} concurrent log streams are allowed`);
      return;
    }
    const built = buildProcessLogsCommand(request);
    const channelID = this.host.allocateChannelID();
    const channel = new SSHChannel();
    const session: PendingLogChannel = {
      channelID,
      channel,
      request,
      source: built.source,
      target: built.target,
      command: built.command,
      chunker: new ProcessLogChunker({ ...(this.host.now ? { now: this.host.now } : {}) }),
      stderrDecoder: new TextDecoder('utf-8', { fatal: false }),
      timeout: null,
      durationTimer: null,
      cancelled: false,
      stopped: false,
      openConfirmed: false,
      finalized: false,
      stderr: '',
      stderrBytes: 0,
    };
    this.host.registerChannel(channelID, channel);
    this.sessions.set(request.requestId, session);
    this.byChannelID.set(channelID, session);
    try {
      await this.host.sendEncrypted(channel.buildOpenSession(channelID));
      session.timeout = setTimeout(() => this.expireOpen(session), LOG_CHANNEL_OPEN_TIMEOUT_MS);
    } catch (error) {
      this.release(session);
      throw error;
    }
  }

  async stop(value: Record<string, unknown>): Promise<void> {
    const requestId = validateRequestId(value.requestId);
    const session = this.sessions.get(requestId);
    if (!session) return;
    session.stopped = true;
    this.finish(session, { reason: 'stopped' });
  }

  /** 监控 WebSocket 断开：终止所有远端日志命令并清理定时器。 */
  onMonitorDetach(): void {
    for (const session of [...this.sessions.values()]) {
      session.cancelled = true;
      this.clearTimers(session);
      if (session.openConfirmed && session.channel.isOpen() && !session.channel.hasSentClose()) {
        void this.host.closeAuxiliaryChannel(session.channel);
      }
      if (!session.finalized) {
        session.finalized = true;
      }
      // 未确认的通道保留追踪，等待 CHANNEL_OPEN_CONFIRMATION/FAILURE 后再关闭清理，
      // 避免服务器回包时出现 unknown recipient。
    }
  }

  async handleOpenConfirmation(channel: SSHChannel, channelID: number): Promise<boolean> {
    const session = this.byChannelID.get(channelID);
    if (!session || session.channel !== channel) return false;
    session.openConfirmed = true;
    if (session.timeout) { clearTimeout(session.timeout); session.timeout = null; }
    if (session.cancelled || session.stopped || !this.host.isMonitorAttached()) {
      if (!session.finalized) session.finalized = true;
      await this.host.closeAuxiliaryChannel(channel);
      return true;
    }
    try {
      await this.host.sendEncrypted(channel.buildExecRequest(session.command));
    } catch (error) {
      this.finish(session, { error: 'internal', message: error instanceof Error ? error.message : String(error) });
      await this.host.closeAuxiliaryChannel(channel);
      return true;
    }
    this.host.auditProcessLogs?.({
      pid: session.request.pid,
      source: session.source,
      target: session.target,
    });
    this.host.send({
      type: 'process_logs_start',
      requestId: session.request.requestId,
      pid: session.request.pid,
      source: session.source,
      target: session.target,
      follow: session.request.follow,
    });
    session.durationTimer = setTimeout(() => {
      this.finish(session, { reason: 'limit' });
    }, this.maxDurationMs);
    return true;
  }

  handleOpenFailure(channel: SSHChannel, channelID: number): boolean {
    const session = this.byChannelID.get(channelID);
    if (!session || session.channel !== channel) return false;
    this.finish(session, { error: 'internal', message: 'SSH server rejected the log channel' });
    this.release(session);
    return true;
  }

  handleRequestResult(channel: SSHChannel, success: boolean): boolean {
    const session = this.findByChannel(channel);
    if (!session) return false;
    if (!success) {
      this.finish(session, { error: 'internal', message: 'SSH server rejected the log command' });
      if (session.channel.isOpen()) void this.host.closeAuxiliaryChannel(session.channel);
    }
    return true;
  }

  handleData(channel: SSHChannel, output: Uint8Array): boolean {
    const session = this.findByChannel(channel);
    if (!session) return false;
    if (session.finalized || session.stopped) return true;
    const result = session.chunker.feed(output);
    this.sendChunks(session, result.chunks);
    if (result.exceeded) this.finish(session, { reason: 'limit' });
    return true;
  }

  handleExtendedData(channel: SSHChannel, output: Uint8Array): boolean {
    const session = this.findByChannel(channel);
    if (!session) return false;
    if (session.finalized) return true;
    const remaining = MAX_LOG_STDERR_BYTES - session.stderrBytes;
    if (remaining <= 0) return true;
    const input = output.length > remaining ? output.subarray(0, remaining) : output;
    const text = session.stderrDecoder.decode(input, { stream: true });
    session.stderr += text;
    session.stderrBytes += input.length;
    return true;
  }

  handleEof(channel: SSHChannel): boolean {
    const session = this.findByChannel(channel);
    if (!session) return false;
    this.finish(session, { reason: session.stopped ? 'stopped' : session.request.follow ? 'closed' : 'complete' });
    return true;
  }

  handleClose(channel: SSHChannel, channelID: number): boolean {
    const session = this.byChannelID.get(channelID);
    if (!session || session.channel !== channel) return false;
    if (!session.finalized) {
      const stderr = session.stderr + session.stderrDecoder.decode();
      if (stderr.trim()) {
        const code = mapLogErrorCode(stderr);
        if (code !== 'internal' || session.chunker.bytes === 0) {
          this.finish(session, { error: code });
        } else {
          this.finish(session, { reason: session.request.follow ? 'closed' : 'complete' });
        }
      } else {
        this.finish(session, { reason: session.stopped ? 'stopped' : session.request.follow ? 'closed' : 'complete' });
      }
    }
    this.release(session);
    return true;
  }

  shutdown(): void {
    for (const session of this.sessions.values()) this.clearTimers(session);
    this.sessions.clear();
    this.byChannelID.clear();
  }

  private findByChannel(channel: SSHChannel): PendingLogChannel | undefined {
    const session = this.byChannelID.get(channel.getLocalChannelID());
    return session && session.channel === channel ? session : undefined;
  }

  private sendChunks(session: PendingLogChannel, chunks: readonly { data: string; truncated?: boolean }[]): void {
    for (const chunk of chunks) {
      this.host.send({
        type: 'process_logs_chunk',
        requestId: session.request.requestId,
        data: chunk.data,
        ...(chunk.truncated ? { truncated: true } : {}),
      });
    }
  }

  private sendError(requestId: string, code: ProcessLogErrorCode, message: string): void {
    this.host.send({ type: 'process_logs_error', requestId, code, message });
  }

  private finish(
    session: PendingLogChannel,
    outcome: { reason?: ProcessLogEndReason; error?: ProcessLogErrorCode; message?: string },
  ): void {
    if (session.finalized) return;
    session.finalized = true;
    this.clearTimers(session);
    const flushed = session.chunker.flush();
    this.sendChunks(session, flushed.chunks);
    if (outcome.error) {
      this.sendError(
        session.request.requestId,
        outcome.error,
        outcome.message ?? logErrorMessage(outcome.error),
      );
    } else {
      this.host.send({
        type: 'process_logs_end',
        requestId: session.request.requestId,
        reason: outcome.reason ?? 'complete',
      });
    }
    if (session.channel.isOpen() && !session.channel.hasSentClose()) {
      void this.host.closeAuxiliaryChannel(session.channel);
    }
  }

  private expireOpen(session: PendingLogChannel): void {
    session.timeout = null;
    if (session.finalized) return;
    session.cancelled = true;
    this.finish(session, { error: 'timeout' });
  }

  private clearTimers(session: PendingLogChannel): void {
    if (session.timeout) { clearTimeout(session.timeout); session.timeout = null; }
    if (session.durationTimer) { clearTimeout(session.durationTimer); session.durationTimer = null; }
  }

  private release(session: PendingLogChannel): void {
    this.clearTimers(session);
    if (this.sessions.get(session.request.requestId) === session) {
      this.sessions.delete(session.request.requestId);
    }
    if (this.byChannelID.get(session.channelID) === session) {
      this.byChannelID.delete(session.channelID);
    }
    this.host.unregisterChannel(session.channelID);
  }
}
