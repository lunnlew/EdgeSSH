import type { ChannelDataChunk, SSHChannel } from '../ssh/channel';
import type { SftpServerMessage } from '../shared/protocol';

export type SendChannelData = (channel: SSHChannel, chunk: ChannelDataChunk) => Promise<void>;
export type SendJSON = (message: SftpServerMessage) => void;
export type SendBinary = (data: Uint8Array) => void;

export interface DownloadState {
  requestId: string;
  cancelled: boolean;
  timedOut?: boolean;
  onCancel?: () => void;
}

/** 敏感 SFTP 操作审计事件：只含动作、目标类型与截断后的受控目标标识（主机/路径/uid/gid）。 */
export interface SftpAuditEvent {
  action: 'sftp.chown' | 'sftp.extract';
  targetType: 'sftp';
  targetId: string;
}
export type SftpAuditSink = (event: SftpAuditEvent) => void;

/** 拼接审计目标标识并截断到审计表 128 字符上限；控制字符替换为空格。 */
export function sftpAuditTargetId(hostId: string | undefined, fields: readonly (string | number)[]): string {
  const raw = [hostId && hostId.length > 0 ? hostId : '-', ...fields].join('|');
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 128);
}
