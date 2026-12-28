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
