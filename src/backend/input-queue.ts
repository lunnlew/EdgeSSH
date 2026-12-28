import type { ChannelDataChunk, SSHChannel } from '../ssh/channel';
import { formatExecByteLimit } from '../exec-limits';

const MAX_QUEUED_INPUT = 1024 * 1024;

export interface TerminalInputHost {
  isReady(): boolean;
  isExecStdin(): boolean;
  execStdinLimitBytes(): number;
  shellChannel(): SSHChannel;
  sendChannelData(channel: SSHChannel, chunk: ChannelDataChunk): Promise<void>;
  sendEncrypted(payload: Uint8Array): Promise<void>;
  reportExecInputFlushed(bytes: number): void;
}

/** 终端/exec 输入的内存队列、背压、限流与 exec EOF 投递。 */
export class TerminalInputQueue {
  private queue: Uint8Array[] = [];
  private headOffset = 0;
  private queuedBytes = 0;
  private flushing = false;
  private execInputFlushedBytes = 0;
  private execInputEofRequested = false;
  private execInputEofSent = false;
  execInputBytes = 0;

  constructor(private readonly host: TerminalInputHost) {}

  acceptExecBinary(data: Uint8Array): void {
    if (this.execInputEofRequested || this.execInputEofSent) throw new Error('Exec input is already closed');
    if (data.byteLength > 64 * 1024) throw new Error('Binary exec input exceeds 64 KiB');
    const limit = this.host.execStdinLimitBytes();
    if (this.execInputBytes + data.byteLength > limit) {
      throw new Error(`Exec input limit exceeded (${formatExecByteLimit(limit)})`);
    }
    this.execInputBytes += data.byteLength;
    this.queueInput(data);
  }

  acceptTerminalBinary(data: Uint8Array): void {
    if (data.byteLength > 64 * 1024) throw new Error('Binary terminal input exceeds 64 KiB');
    this.queueInput(data);
  }

  queueInput(data: Uint8Array): void {
    if (data.length === 0) return;
    if (!this.host.isReady()) throw new Error('Terminal is not ready');
    if (this.queuedBytes + data.length > MAX_QUEUED_INPUT) throw new Error('Terminal input queue limit exceeded');
    this.queue.push(data);
    this.queuedBytes += data.length;
    void this.flush();
  }

  requestExecEof(): void {
    if (this.execInputEofRequested || this.execInputEofSent) throw new Error('Exec EOF was already sent');
    this.execInputEofRequested = true;
    void this.flush();
  }

  reset(): void {
    this.queue = [];
    this.queuedBytes = 0;
    this.execInputBytes = 0;
    this.execInputFlushedBytes = 0;
    this.execInputEofRequested = false;
    this.execInputEofSent = false;
  }

  async flush(): Promise<void> {
    if (this.flushing || !this.host.isReady()) return;
    this.flushing = true;
    try {
      while (this.queue.length > 0 && this.host.isReady()) {
        const first = this.queue[0];
        const channel = this.host.shellChannel();
        const chunk = channel.takeChannelDataChunk(first, this.headOffset);
        if (!chunk) break;
        await this.host.sendChannelData(channel, chunk);
        this.headOffset += chunk.bytesConsumed;
        this.queuedBytes -= chunk.bytesConsumed;
        if (this.host.isExecStdin()) {
          this.execInputFlushedBytes += chunk.bytesConsumed;
          this.host.reportExecInputFlushed(this.execInputFlushedBytes);
        }
        if (this.headOffset === first.length) {
          this.queue.shift();
          this.headOffset = 0;
        }
      }
    } finally {
      this.flushing = false;
    }
    if (!this.host.isExecStdin() || !this.execInputEofRequested || this.execInputEofSent
      || !this.host.isReady() || this.queue.length > 0) return;
    this.execInputEofSent = true;
    await this.host.sendEncrypted(this.host.shellChannel().buildEof());
  }
}
