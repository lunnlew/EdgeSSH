import {
  SSH_MSG_CHANNEL_CLOSE,
  SSH_MSG_CHANNEL_REQUEST,
  SSH_MSG_CHANNEL_DATA,
  SSH_MSG_CHANNEL_EOF,
  SSH_MSG_CHANNEL_EXTENDED_DATA,
  SSH_MSG_CHANNEL_FAILURE,
  SSH_MSG_CHANNEL_OPEN,
  SSH_MSG_CHANNEL_OPEN_CONFIRMATION,
  SSH_MSG_CHANNEL_OPEN_FAILURE,
  SSH_MSG_CHANNEL_SUCCESS,
  SSH_MSG_CHANNEL_WINDOW_ADJUST,
  type SSHConnectionConfig,
} from '../types';
import type { SSHChannel } from '../ssh/channel';
import type { ForwardChannel } from '../forwarding/channel';
import type { SystemProbeController } from './system-probe-controller';
import type { ProcessController } from './process-controller';
import type { SftpController } from './sftp-controller';
import type { TerminalInputQueue } from './input-queue';
import { readSSHString, readUint32 } from '../ssh/utils';

export type SessionPhase = 'pending' | 'pty' | 'shell' | 'ready' | 'closed';
export type PendingChannelRequest = 'pty' | 'shell' | 'exec';

export interface ChannelDispatchHost {
  forwards: Map<number, ForwardChannel>;
  channels: Map<number, SSHChannel>;
  shellChannel: SSHChannel;
  config: SSHConnectionConfig;
  client: {
    sendEncrypted(payload: Uint8Array): Promise<void>;
    closeAuxiliaryChannel(channel: SSHChannel): Promise<void>;
  };
  systemProbe: SystemProbeController;
  process: ProcessController;
  sftp: SftpController;
  inputFlow: TerminalInputQueue;
  state(): SessionPhase;
  setState(state: SessionPhase): void;
  /** 当前在途的 want-reply 通道请求队列；PTY 与 shell 流水线发送时同时有两个。 */
  queuePendingChannelRequests(requests: readonly PendingChannelRequest[]): void;
  takePendingChannelRequest(): PendingChannelRequest | null;
  armShellTimer(): void;
  markReady(): void;
  markExecReady(): void;
  sendExecOutput(output: Uint8Array, stderr: boolean): void;
  sendRaw(output: Uint8Array): void;
  sendJson(value: unknown): void;
  status(event: string, message: string): void;
  close(): void;
  execExitCode(): number | null;
  execSignal(): string | null;
  setExecExitCode(exitCode: number | null): void;
  setExecSignal(signal: string | null): void;
  execResult(): void;
  autoAckExecOutput(): boolean;
  adjustLocalWindow(channel: SSHChannel): Promise<void>;
  /** SSH 服务器主动打开的通道（反向转发 forwarded-tcpip）；未支持时由会话拒绝。 */
  handleServerChannelOpen(payload: Uint8Array): Promise<void>;
}

/** 将已认证阶段的 SSH 通道消息分派给 shell/exec、转发、系统探测、进程与 SFTP 控制器。 */
export class ChannelMessageDispatcher {
  private readonly host: ChannelDispatchHost;

  constructor(host: ChannelDispatchHost) {
    this.host = host;
  }

  async handle(type: number, payload: Uint8Array): Promise<void> {
    if (payload.length < 5) throw new Error('Malformed SSH channel message');
    const channelID = readUint32(payload, 1);
    if (type === SSH_MSG_CHANNEL_OPEN) {
      // 服务器主动打开的通道不属于任何已注册的本地通道号，先于 recipient 查找分派。
      await this.host.handleServerChannelOpen(payload);
      return;
    }
    const forward = this.host.forwards.get(channelID);
    if (forward) { await forward.handle(type, payload); return; }
    const channel = this.host.channels.get(channelID);
    if (!channel) throw new Error('SSH channel message has an unknown recipient');
    const isShell = channel === this.host.shellChannel;
    const isExecShell = isShell && this.host.config.mode === 'exec';
    if (type === SSH_MSG_CHANNEL_OPEN_CONFIRMATION) {
      channel.handleOpenConfirmation(payload);
      if (isShell) {
        if (this.host.state() !== 'pty') throw new Error('Unexpected shell channel open confirmation');
        if (isExecShell) {
          for (const [name, value] of Object.entries(this.host.config.env ?? {})) {
            await this.host.client.sendEncrypted(channel.buildEnvRequest(name, value));
          }
          // env 请求 want-reply=false，不等待回复，直接与 exec 请求同一批发出。
          this.host.queuePendingChannelRequests(['exec']);
          await this.host.client.sendEncrypted(channel.buildExecRequest(this.host.config.command!));
        } else {
          // 终端通道：PTY 与 shell 请求流水线发送，同一批发出后在途消费各自的回复。
          // 两者都保留 want-reply，以便检测并上报 PTY/shell 被拒。
          this.host.queuePendingChannelRequests(['pty', 'shell']);
          await this.host.client.sendEncrypted(channel.buildPTYRequest(this.host.config.cols, this.host.config.rows, this.host.config.term));
          await this.host.client.sendEncrypted(channel.buildShellRequest());
        }
      } else if (await this.host.systemProbe.handleOpenConfirmation(channel)) {
        // handled by system probe controller
      } else if (await this.host.process.handleOpenConfirmation(channel, channelID)) {
        // handled by process controller (kill channel or top monitor)
      } else if (await this.host.sftp.handleOpenConfirmation(channel)) {
        // handled by SFTP controller
      } else {
        // An attachment WebSocket may close while its channel is opening.
        this.host.sftp.clearPending(channel);
        this.host.process.clearPending(channel);
        await this.host.client.closeAuxiliaryChannel(channel);
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_OPEN_FAILURE) {
      channel.handleOpenFailure(payload);
      this.host.channels.delete(channelID);
      if (isShell) throw new Error('SSH server rejected the session channel');
      if (this.host.sftp.handleOpenFailure(channel)) {
        // handled by SFTP controller
      } else if (this.host.process.handleOpenFailure(channel, channelID)) {
        // handled by process controller (monitor channel or kill channel)
      } else if (this.host.systemProbe.handleOpenFailure(channel)) {
        // handled by system probe controller
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_SUCCESS || type === SSH_MSG_CHANNEL_FAILURE) {
      channel.handleRequestResult(payload);
      if (isShell) {
        const pending = this.host.takePendingChannelRequest();
        if (!pending) throw new Error('Unexpected SSH channel request result');
        const state = this.host.state();
        if (pending === 'exec') {
          if (state !== 'pty') throw new Error('Unexpected SSH channel request result');
          if (type === SSH_MSG_CHANNEL_FAILURE) throw new Error('SSH server rejected the exec request');
          this.host.setState('ready');
          this.host.markExecReady();
          // Commands without stdin receive EOF immediately, like ssh -n.
          if (!this.host.config.stdin) await this.host.client.sendEncrypted(channel.buildEof());
        } else if (pending === 'pty') {
          if (state !== 'pty') throw new Error('Unexpected SSH channel request result');
          if (type === SSH_MSG_CHANNEL_FAILURE) throw new Error('SSH server rejected the PTY request');
          // shell 请求已在 PTY 请求之后流水线发出，无需再次发送；现在等待它的回复或首包数据。
          this.host.setState('shell');
          this.host.armShellTimer();
        } else {
          // shell 回复可能晚于首包数据（数据已触发 markReady）或 shell 计时器。
          if (state !== 'shell' && state !== 'ready') throw new Error('Unexpected SSH channel request result');
          if (type === SSH_MSG_CHANNEL_FAILURE) throw new Error('SSH server rejected the shell request');
          if (state === 'shell') this.host.markReady();
        }
      } else if (await this.host.systemProbe.handleRequestResult(channel, type)) {
        // handled by system probe controller
      } else if (this.host.sftp.handleRequestResult(channel, type)) {
        // handled by SFTP controller
      } else if (this.host.process.handleRequestResult(channel, type)) {
        // handled by process controller
      }
      return;
    }
    if (type === SSH_MSG_CHANNEL_DATA) {
      const output = channel.handleChannelData(payload);
      const rawSftp = this.host.sftp.matchesRawChannel(channel);
      if (isShell) {
        if (this.host.state() === 'shell') this.host.markReady();
        if (isExecShell) this.host.sendExecOutput(output, false);
        else this.host.sendRaw(output);
      } else if (this.host.systemProbe.handleData(channel, output)) {
        // handled by system probe controller
      } else if (await this.host.sftp.handleData(channel, output)) {
        // handled by SFTP controller
      } else if (this.host.process.handleData(channel, channelID, output)) {
        // handled by process controller
      }
      // exec 与 raw SFTP 输出由客户端确认后再补充 SSH 本地窗口，避免 WebSocket/下游阻塞时无界缓存。
      // 无头 exec 没有客户端确认，按窗口阈值自动补充。
      if (isExecShell) {
        if (this.host.autoAckExecOutput()) await this.host.adjustLocalWindow(channel);
      } else if (!rawSftp) await this.host.adjustLocalWindow(channel);
      return;
    }
    if (type === SSH_MSG_CHANNEL_EXTENDED_DATA) {
      const output = channel.handleExtendedData(payload);
      const rawSftp = this.host.sftp.matchesRawChannel(channel);
      if (isShell) {
        if (this.host.state() === 'shell') this.host.markReady();
        if (isExecShell) this.host.sendExecOutput(output, true);
        else this.host.sendRaw(output);
      } else if (this.host.systemProbe.matches(channel)) {
        // 探测命令的 stderr 只代表该功能不可用，不应影响已经建立的终端会话。
      } else if (this.host.sftp.handleExtendedData(channel, output)) {
        // handled by SFTP controller
      } else if (this.host.process.handleExtendedData(channel, channelID, output)) {
        // handled by process controller
      }
      if (isExecShell) {
        if (this.host.autoAckExecOutput()) await this.host.adjustLocalWindow(channel);
      } else if (!rawSftp) await this.host.adjustLocalWindow(channel);
      return;
    }
    if (type === SSH_MSG_CHANNEL_REQUEST && isExecShell) {
      const request = readSSHString(payload, 5);
      const offset = request.next;
      if (offset >= payload.length || payload[offset] > 1) throw new Error('Malformed channel request');
      if (request.value === 'exit-status') {
        if (payload.length !== offset + 5) throw new Error('Malformed exit status');
        this.host.setExecExitCode(readUint32(payload, offset + 1));
      } else if (request.value === 'exit-signal') {
        this.host.setExecSignal(readSSHString(payload, offset + 1).value);
      }
      if (payload[offset]) await this.host.client.sendEncrypted(channel.buildRequestFailure());
      return;
    }
    if (type === SSH_MSG_CHANNEL_REQUEST && !isShell && await this.host.sftp.handleRequest(channel, payload)) return;
    if (type === SSH_MSG_CHANNEL_WINDOW_ADJUST) {
      channel.handleWindowAdjust(payload);
      if (isShell) void this.host.inputFlow.flush();
      else if (this.host.sftp.handleWindowAdjust(channel)) { /* handled */ }
      return;
    }
    if (type === SSH_MSG_CHANNEL_EOF) {
      channel.handleEof(payload);
      if (isShell) this.host.status('remote_eof', 'SSH server finished sending output');
      else if (await this.host.systemProbe.handleEof(channel)) { /* handled */ }
      else if (this.host.sftp.handleEof(channel)) { /* handled */ }
      else if (this.host.process.handleEof(channel)) { /* handled */ }
      return;
    }
    if (type === SSH_MSG_CHANNEL_CLOSE) {
      channel.handleClose(payload);
      if (!channel.hasSentClose()) await this.host.client.sendEncrypted(channel.buildClose());
      if (isShell) {
        if (this.host.config.mode === 'exec') {
          this.host.execResult();
          this.host.sendJson({ type: 'exec_result', exitCode: this.host.execExitCode(), signal: this.host.execSignal() });
        }
        this.host.status('session_ended', 'SSH session ended');
        this.host.close();
      } else {
        this.host.channels.delete(channelID);
        if (this.host.systemProbe.handleClose(channel)) {
          // handled by system probe controller
        } else if (this.host.sftp.handleClose(channel)) {
          // handled by SFTP controller
        } else if (this.host.process.handleClose(channel, channelID)) {
          // handled by process controller
        }
      }
      return;
    }
  }
}
