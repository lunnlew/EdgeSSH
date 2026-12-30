import { SSH_MSG_CHANNEL_DATA } from '../types.ts';
import {
  DEFAULT_MAX_PACKET_SIZE,
  DEFAULT_WINDOW_SIZE,
  buildChannelOpenConfirmationPayload,
  buildClosePayload,
  buildDirectTCPIPPayload,
  buildEofPayload,
  buildEnvRequestPayload,
  buildExecRequestPayload,
  buildPtyRequestPayload,
  buildRequestFailurePayload,
  buildSessionOpenPayload,
  buildShellRequestPayload,
  buildSubsystemRequestPayload,
  buildWindowAdjustPayload,
  buildWindowChangePayload,
  parseForwardedTCPIPOpenPayload,
  type ForwardedTCPIPOpenInfo,
} from './channel-wire.ts';
import { readUint32, writeUint32 } from './utils.ts';

const UINT32_MAX = 0xffffffff;

export interface ChannelDataChunk {
  source: Uint8Array;
  sourceOffset: number;
  bytesConsumed: number;
  payloadLength: number;
}

export class SSHChannel {
  private localChannelID: number = 0;
  private remoteChannelID: number = 0;
  private localWindowSize: number = DEFAULT_WINDOW_SIZE;
  private remoteWindowSize: number = 0;
  private remoteMaxPacketSize: number = DEFAULT_MAX_PACKET_SIZE;
  private consumedSinceWindowAdjust: number = 0;
  private eofReceived: boolean = false;
  private eofSent: boolean = false;
  private closeSent: boolean = false;
  private closeReceived: boolean = false;
  private openConfirmed: boolean = false;

  isClosed(): boolean {
    return this.closeSent && this.closeReceived;
  }

  getLocalChannelID(): number {
    return this.localChannelID;
  }

  getRemoteChannelID(): number {
    if (!this.openConfirmed) throw new Error('Channel is not open');
    return this.remoteChannelID;
  }

  isOpen(): boolean {
    return this.openConfirmed && !this.closeReceived;
  }

  hasSentClose(): boolean {
    return this.closeSent;
  }

  hasSentEof(): boolean {
    return this.eofSent;
  }

  buildOpenSession(channelID: number = 0): Uint8Array {
    this.localChannelID = channelID;
    return buildSessionOpenPayload(this.localChannelID);
  }

  buildOpenDirectTCPIP(channelID: number, host: string, port: number): Uint8Array {
    this.localChannelID = channelID;
    return buildDirectTCPIPPayload(channelID, host, port);
  }

  /**
   * 反向转发：直接采纳 SSH 服务器主动打开的 forwarded-tcpip 通道（本端不发送 OPEN 请求）。
   * localChannelID 是本端分配的接收通道号；返回报文中的连接/发起方信息供事件使用。
   */
  acceptRemoteOpen(payload: Uint8Array, localChannelID: number): ForwardedTCPIPOpenInfo {
    if (!Number.isInteger(localChannelID) || localChannelID < 1 || localChannelID > 0x7fffffff) {
      throw new Error('Invalid local channel id for remote open');
    }
    if (this.openConfirmed || this.localChannelID !== 0) throw new Error('Duplicate channel open');
    const info = parseForwardedTCPIPOpenPayload(payload);
    this.localChannelID = localChannelID;
    this.remoteChannelID = info.senderChannelID;
    this.remoteWindowSize = info.initialWindow;
    this.remoteMaxPacketSize = info.maxPacketSize;
    this.openConfirmed = true;
    return info;
  }

  /** 反向转发：确认服务端打开的通道（recipient = 服务端发送通道号，sender = 本端通道号）。 */
  buildOpenConfirmation(): Uint8Array {
    if (!this.openConfirmed) throw new Error('Channel is not open');
    return buildChannelOpenConfirmationPayload(this.remoteChannelID, this.localChannelID, DEFAULT_WINDOW_SIZE, DEFAULT_MAX_PACKET_SIZE);
  }

  handleOpenConfirmation(payload: Uint8Array): void {
    if (payload.length !== 17) throw new Error('Malformed channel open confirmation');
    if (readUint32(payload, 1) !== this.localChannelID) throw new Error('Channel confirmation has an unexpected recipient');
    if (this.openConfirmed) throw new Error('Duplicate channel open confirmation');
    let offset = 1;
    offset += 4;
    this.remoteChannelID = readUint32(payload, offset);
    offset += 4;
    this.remoteWindowSize = readUint32(payload, offset);
    offset += 4;
    const serverMaxPacket = readUint32(payload, offset);
    if (serverMaxPacket === 0) throw new Error('Channel maximum packet size must be positive');
    this.remoteMaxPacketSize = serverMaxPacket;
    this.openConfirmed = true;
  }

  handleOpenFailure(payload: Uint8Array): void {
    if (payload.length < 17 || readUint32(payload, 1) !== this.localChannelID) {
      throw new Error('Malformed channel open failure');
    }
    let offset = 9;
    for (let index = 0; index < 2; index++) {
      if (offset + 4 > payload.length) throw new Error('Malformed channel open failure');
      const length = readUint32(payload, offset);
      offset += 4;
      if (length > payload.length - offset) throw new Error('Malformed channel open failure');
      offset += length;
    }
    if (offset !== payload.length) throw new Error('Malformed channel open failure');
  }

  buildPTYRequest(cols: number, rows: number, terminal = 'xterm-256color'): Uint8Array {
    return buildPtyRequestPayload(this.remoteChannelID, cols, rows, terminal);
  }

  buildShellRequest(): Uint8Array {
    return buildShellRequestPayload(this.remoteChannelID);
  }

  buildExecRequest(command: string): Uint8Array {
    return buildExecRequestPayload(this.getRemoteChannelID(), command);
  }

  buildEnvRequest(name: string, value: string): Uint8Array {
    return buildEnvRequestPayload(this.getRemoteChannelID(), name, value);
  }

  buildSubsystemRequest(subsystem: string): Uint8Array {
    return buildSubsystemRequestPayload(this.getRemoteChannelID(), subsystem);
  }

  buildClose(): Uint8Array {
    if (this.closeSent) throw new Error('Channel close was already sent');
    this.closeSent = true;
    return buildClosePayload(this.remoteChannelID);
  }

  buildEof(): Uint8Array {
    if (this.eofSent) throw new Error('Channel EOF was already sent');
    this.eofSent = true;
    return buildEofPayload(this.remoteChannelID);
  }

  takeChannelDataChunk(data: Uint8Array, offset: number = 0): ChannelDataChunk | null {
    const bytesAvailable = data.length - offset;
    if (bytesAvailable <= 0) {
      return null;
    }

    const bytesToSend = Math.min(bytesAvailable, this.remoteMaxPacketSize, this.remoteWindowSize);
    if (bytesToSend <= 0) {
      return null;
    }

    this.remoteWindowSize -= bytesToSend;
    return {
      source: data,
      sourceOffset: offset,
      bytesConsumed: bytesToSend,
      payloadLength: 9 + bytesToSend,
    };
  }

  writeChannelDataPayload(
    target: Uint8Array,
    offset: number,
    source: Uint8Array,
    sourceOffset: number,
    sourceLength: number
  ): void {
    target[offset] = SSH_MSG_CHANNEL_DATA;
    writeUint32(target, offset + 1, this.remoteChannelID);
    writeUint32(target, offset + 5, sourceLength);
    target.set(source.subarray(sourceOffset, sourceOffset + sourceLength), offset + 9);
  }

  handleWindowAdjust(payload: Uint8Array): number {
    if (payload.length !== 9) throw new Error('Malformed channel window adjustment');
    const recipientChannelID = readUint32(payload, 1);
    if (recipientChannelID !== this.localChannelID) {
      throw new Error('Channel window adjustment has an unexpected recipient');
    }

    const bytesToAdd = readUint32(payload, 5);
    if (bytesToAdd === 0 || bytesToAdd > UINT32_MAX - this.remoteWindowSize) {
      throw new Error('Invalid channel window adjustment');
    }
    this.remoteWindowSize += bytesToAdd;
    return bytesToAdd;
  }

  handleChannelData(payload: Uint8Array): Uint8Array {
    if (payload.length < 9) throw new Error('Malformed channel data');
    let offset = 1;
    const recipientChannelID = readUint32(payload, offset);
    if (recipientChannelID !== this.localChannelID) throw new Error('Channel data has an unexpected recipient');
    offset += 4;
    const dataLen = readUint32(payload, offset);
    offset += 4;
    if (dataLen !== payload.length - offset) throw new Error('Malformed channel data');
    this.consumeLocalWindow(dataLen);
    return payload.subarray(offset, offset + dataLen);
  }

  handleExtendedData(payload: Uint8Array): Uint8Array {
    if (payload.length < 13) throw new Error('Malformed extended channel data');
    if (readUint32(payload, 1) !== this.localChannelID) throw new Error('Extended channel data has an unexpected recipient');
    const dataLen = readUint32(payload, 9);
    if (dataLen !== payload.length - 13) throw new Error('Malformed extended channel data');
    this.consumeLocalWindow(dataLen);
    return payload.subarray(13);
  }

  handleRequestResult(payload: Uint8Array): void {
    this.validateRecipientOnlyMessage(payload, 'channel request result');
  }

  buildRequestFailure(): Uint8Array {
    return buildRequestFailurePayload(this.remoteChannelID);
  }

  handleEof(payload: Uint8Array): void {
    this.validateRecipientOnlyMessage(payload, 'channel EOF');
    if (this.eofReceived) throw new Error('Duplicate channel EOF');
    this.eofReceived = true;
  }

  handleClose(payload: Uint8Array): void {
    this.validateRecipientOnlyMessage(payload, 'channel close');
    if (this.closeReceived) throw new Error('Duplicate channel close');
    this.closeReceived = true;
  }

  buildWindowChange(cols: number, rows: number): Uint8Array {
    return buildWindowChangePayload(this.remoteChannelID, cols, rows);
  }

  buildWindowAdjust(bytesToAdd: number): Uint8Array {
    return buildWindowAdjustPayload(this.remoteChannelID, bytesToAdd);
  }

  takeLocalWindowAdjustment(threshold: number): number | null {
    if (!Number.isInteger(threshold) || threshold < 1) throw new Error('Invalid local channel window threshold');
    if (this.consumedSinceWindowAdjust < threshold) {
      return null;
    }
    const amount = this.consumedSinceWindowAdjust;
    this.consumedSinceWindowAdjust = 0;
    this.localWindowSize += amount;
    return amount;
  }

  takeAcknowledgedWindowAdjustment(bytes: number): number {
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > this.consumedSinceWindowAdjust) {
      throw new Error('Invalid channel window acknowledgement');
    }
    this.consumedSinceWindowAdjust -= bytes;
    this.localWindowSize += bytes;
    return bytes;
  }

  private consumeLocalWindow(bytes: number): void {
    // CHANNEL_EOF ends the sender's ordinary data stream. Some servers still
    // send request metadata before CLOSE, but additional channel data is invalid.
    if (this.eofReceived || this.closeReceived) throw new Error('Channel data received after EOF or close');
    if (bytes > DEFAULT_MAX_PACKET_SIZE) throw new Error('Channel data exceeds the advertised maximum packet size');
    if (bytes > this.localWindowSize) throw new Error('Channel data exceeds the local receive window');
    this.localWindowSize -= bytes;
    this.consumedSinceWindowAdjust += bytes;
  }

  private validateRecipientOnlyMessage(payload: Uint8Array, label: string): void {
    if (payload.length !== 5) throw new Error(`Malformed ${label}`);
    if (readUint32(payload, 1) !== this.localChannelID) throw new Error(`${label} has an unexpected recipient`);
  }
}
