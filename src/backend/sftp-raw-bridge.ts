import type { ChannelDataChunk, SSHChannel } from '../ssh/channel';

export const RAW_SFTP_WINDOW_BYTES = 256 * 1024;
export const RAW_SFTP_MAX_CHUNK = 64 * 1024;

export interface RawSftpHost {
  sendJson(value: unknown): void;
  sendBinary(data: Uint8Array): void;
  sendChannelData(channel: SSHChannel, chunk: ChannelDataChunk): Promise<void>;
  sendEncrypted(payload: Uint8Array): Promise<void>;
  fail(error: Error): void;
}

/** 在单个 SFTP subsystem 通道上透传原始协议字节，并将 WebSocket/SSH 两侧都约束在固定窗口内。 */
export class RawSftpBridge {
  private readonly channel: SSHChannel;
  private readonly host: RawSftpHost;
  private ready = false;
  private closed = false;
  private inputEof = false;
  private inputCredit = RAW_SFTP_WINDOW_BYTES;
  private outputSent = 0;
  private outputAcked = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private wakeWriter: (() => void) | undefined;
  private exitCode: number | null = null;
  private exitSignal: string | null = null;
  private eofNotified = false;
  private closeNotified = false;

  constructor(channel: SSHChannel, host: RawSftpHost) {
    this.channel = channel;
    this.host = host;
  }

  markReady(): void {
    if (this.closed) return;
    this.ready = true;
    this.host.sendJson({ type: 'sftp_raw_ready', creditBytes: RAW_SFTP_WINDOW_BYTES });
  }

  handleData(data: Uint8Array): void {
    if (this.closed || !this.ready) return;
    this.outputSent += data.length;
    try { this.host.sendBinary(data); }
    catch (error) { this.fail(error); }
  }

  handleExtendedData(data: Uint8Array): void {
    if (this.closed) return;
    this.outputSent += data.length;
    let binary = '';
    for (const byte of data) binary += String.fromCharCode(byte);
    this.host.sendJson({ type: 'sftp_raw_stderr', data: btoa(binary), bytes: data.length });
  }

  handleWindowAdjust(): void {
    const wake = this.wakeWriter;
    this.wakeWriter = undefined;
    wake?.();
  }

  handleInput(message: ArrayBuffer): void {
    if (this.closed) return;
    const data = new Uint8Array(message);
    if (!this.ready) { this.fail(new Error('SFTP is not ready')); return; }
    if (data.length < 1 || data.length > RAW_SFTP_MAX_CHUNK) { this.fail(new Error('Invalid SFTP input chunk')); return; }
    if (data.length > this.inputCredit) { this.fail(new Error('SFTP input exceeds the receive window')); return; }
    this.inputCredit -= data.length;
    const copy = data.slice();
    this.writeChain = this.writeChain.then(async () => {
      if (this.closed) return;
      try {
        await this.write(copy);
        if (this.closed) return;
        this.inputCredit += copy.length;
        this.host.sendJson({ type: 'sftp_raw_credit', bytes: copy.length });
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  endInput(): void {
    if (this.closed || this.inputEof) return;
    this.inputEof = true;
    this.writeChain = this.writeChain.then(async () => {
      if (this.closed || !this.channel.isOpen() || this.channel.hasSentEof()) return;
      try { await this.host.sendEncrypted(this.channel.buildEof()); }
      catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  acknowledge(value: Record<string, unknown>): void {
    if (this.closed) return;
    const bytes = value.bytes;
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < this.outputAcked || bytes > this.outputSent) {
      this.fail(new Error('Invalid SFTP output acknowledgement'));
      return;
    }
    const delta = bytes - this.outputAcked;
    this.outputAcked = bytes;
    if (delta === 0) return;
    try {
      const amount = this.channel.takeAcknowledgedWindowAdjustment(delta);
      void this.host.sendEncrypted(this.channel.buildWindowAdjust(amount))
        .catch((error) => this.fail(error instanceof Error ? error : new Error(String(error))));
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  setExitStatus(exitCode: number | null, signal: string | null): void {
    if (exitCode !== null) this.exitCode = exitCode;
    if (signal !== null) this.exitSignal = signal;
  }

  notifyEof(): void {
    if (this.eofNotified) return;
    this.eofNotified = true;
    this.host.sendJson({ type: 'sftp_raw_eof' });
  }

  notifyClose(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.host.sendJson({
      type: 'sftp_raw_close',
      exitCode: this.exitCode ?? 0,
      ...(this.exitSignal ? { signal: this.exitSignal } : {}),
    });
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    const wake = this.wakeWriter;
    this.wakeWriter = undefined;
    wake?.();
  }

  private async write(data: Uint8Array): Promise<void> {
    let offset = 0;
    while (offset < data.length) {
      if (this.closed || !this.channel.isOpen()) throw new Error('SFTP channel closed');
      const chunk = this.channel.takeChannelDataChunk(data, offset);
      if (!chunk) {
        await new Promise<void>((resolve) => { this.wakeWriter = resolve; });
        continue;
      }
      await this.host.sendChannelData(this.channel, chunk);
      offset += chunk.bytesConsumed;
    }
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    const wake = this.wakeWriter;
    this.wakeWriter = undefined;
    wake?.();
    this.host.fail(error instanceof Error ? error : new Error(String(error)));
  }
}
