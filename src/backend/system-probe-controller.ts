import { SSH_MSG_CHANNEL_FAILURE } from '../types';
import type { HostSystemInfo } from '../shared/host-contracts';
import { SSHChannel } from '../ssh/channel';
import { parseSystemProbe, SYSTEM_PROBE_COMMAND } from './system-info';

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

const SYSTEM_PROBE_TIMEOUT_MS = 10_000;
const SYSTEM_PROBE_MAX_BUFFER_BYTES = 16 * 1024;

export interface SystemProbeHost {
  isReady(): boolean;
  allocateChannelID(): number;
  registerChannel(channelID: number, channel: SSHChannel): void;
  unregisterChannel(channelID: number): void;
  sendEncrypted(payload: Uint8Array): Promise<void>;
  closeAuxiliaryChannel(channel: SSHChannel): Promise<void>;
  sendSystemInfo(system: HostSystemInfo): void;
}

/** 在主会话就绪后打开辅助通道执行系统探测并限长缓冲输出。 */
export class SystemProbeController {
  private probe: PendingSystemProbeChannel | null = null;

  constructor(private readonly host: SystemProbeHost) {}

  get current(): PendingSystemProbeChannel | null {
    return this.probe;
  }

  matches(channel: SSHChannel): boolean {
    return this.probe?.channel === channel;
  }

  async open(): Promise<void> {
    if (!this.host.isReady() || this.probe) return;
    const channelID = this.host.allocateChannelID();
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
    this.host.registerChannel(channelID, channel);
    this.probe = probe;
    try {
      await this.host.sendEncrypted(channel.buildOpenSession(channelID));
      if (this.probe === probe) {
        probe.timeout = setTimeout(() => this.expire(probe), SYSTEM_PROBE_TIMEOUT_MS);
      }
    } catch (error) {
      this.cleanup(probe);
      throw error;
    }
  }

  appendOutput(output: Uint8Array): void {
    const probe = this.probe;
    if (!probe) return;
    if (probe.cancelled || probe.reported) return;
    if (probe.outputBytes + output.length > SYSTEM_PROBE_MAX_BUFFER_BYTES) {
      probe.cancelled = true;
      void this.host.closeAuxiliaryChannel(probe.channel);
      return;
    }
    probe.outputBytes += output.length;
    probe.output += probe.decoder.decode(output, { stream: true });
  }

  async handleOpenConfirmation(channel: SSHChannel): Promise<boolean> {
    const probe = this.probe;
    if (!probe || probe.channel !== channel) return false;
    if (probe.timeout) { clearTimeout(probe.timeout); probe.timeout = null; }
    if (probe.cancelled) {
      await this.host.closeAuxiliaryChannel(channel);
    } else {
      try {
        await this.host.sendEncrypted(channel.buildExecRequest(SYSTEM_PROBE_COMMAND));
        probe.timeout = setTimeout(() => this.expire(probe), SYSTEM_PROBE_TIMEOUT_MS);
      } catch {
        probe.cancelled = true;
        await this.host.closeAuxiliaryChannel(channel);
      }
    }
    return true;
  }

  handleOpenFailure(channel: SSHChannel): boolean {
    const probe = this.probe;
    if (!probe || probe.channel !== channel) return false;
    this.cleanup(probe);
    return true;
  }

  async handleRequestResult(channel: SSHChannel, type: number): Promise<boolean> {
    const probe = this.probe;
    if (!probe || probe.channel !== channel) return false;
    if (type === SSH_MSG_CHANNEL_FAILURE) {
      probe.cancelled = true;
      await this.host.closeAuxiliaryChannel(channel);
    }
    return true;
  }

  handleData(channel: SSHChannel, output: Uint8Array): boolean {
    if (!this.matches(channel)) return false;
    this.appendOutput(output);
    return true;
  }

  async handleEof(channel: SSHChannel): Promise<boolean> {
    const probe = this.probe;
    if (!probe || probe.channel !== channel) return false;
    this.report(probe);
    await this.host.closeAuxiliaryChannel(channel);
    return true;
  }

  handleClose(channel: SSHChannel): boolean {
    const probe = this.probe;
    if (!probe || probe.channel !== channel) return false;
    this.report(probe);
    this.cleanup(probe);
    return true;
  }

  dispose(): void {
    if (this.probe) this.cleanup(this.probe);
  }

  private report(probe: PendingSystemProbeChannel): void {
    if (probe.cancelled || probe.reported) return;
    probe.reported = true;
    if (probe.timeout) { clearTimeout(probe.timeout); probe.timeout = null; }
    probe.output += probe.decoder.decode();
    const system = parseSystemProbe(probe.output);
    if (system) this.host.sendSystemInfo(system);
  }

  private expire(probe: PendingSystemProbeChannel): void {
    if (this.probe !== probe) return;
    probe.timeout = null;
    probe.cancelled = true;
    if (probe.channel.isOpen()) {
      void this.host.closeAuxiliaryChannel(probe.channel);
    } else {
      // 保留 channels 中的协议对象以接住迟到的 open 回复，但立即释放探测缓冲与状态。
      this.probe = null;
    }
  }

  private cleanup(probe: PendingSystemProbeChannel): void {
    if (probe.timeout) clearTimeout(probe.timeout);
    probe.timeout = null;
    this.host.unregisterChannel(probe.channelID);
    if (this.probe === probe) this.probe = null;
  }
}
