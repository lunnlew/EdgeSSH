import {
  SSH_MSG_CHANNEL_OPEN,
  SSH_MSG_CHANNEL_OPEN_CONFIRMATION,
  SSH_MSG_CHANNEL_OPEN_FAILURE,
  SSH_MSG_CHANNEL_WINDOW_ADJUST,
  SSH_MSG_CHANNEL_REQUEST,
  SSH_MSG_CHANNEL_EOF,
  SSH_MSG_CHANNEL_CLOSE,
  SSH_MSG_CHANNEL_FAILURE,
  SSH_MSG_GLOBAL_REQUEST,
} from '../types.ts';
import { encodeString, readUint32, writeUint32 } from './utils.ts';
import { isValidExecEnvName, MAX_EXEC_COMMAND_BYTES, MAX_EXEC_ENV_VALUE_BYTES } from '../exec-limits.ts';

const SESSION_FIELD = encodeString('session');
const PTY_REQ_FIELD = encodeString('pty-req');
const SHELL_FIELD = encodeString('shell');
const EXEC_FIELD = encodeString('exec');
const ENV_FIELD = encodeString('env');
const SUBSYSTEM_FIELD = encodeString('subsystem');
const TEXT_ENCODER = new TextEncoder();
const WINDOW_CHANGE_FIELD = encodeString('window-change');
const EMPTY_TERMINAL_MODES_FIELD = encodeString(new Uint8Array([0]));
const TCPIP_FORWARD_FIELD = encodeString('tcpip-forward');
const CANCEL_TCPIP_FORWARD_FIELD = encodeString('cancel-tcpip-forward');
const FORWARDED_TCPIP_FIELD = encodeString('forwarded-tcpip');
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
export const DEFAULT_WINDOW_SIZE = 2 * 1024 * 1024;
export const DEFAULT_MAX_PACKET_SIZE = 32 * 1024;

const ADDRESS_FIELD_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,255}$/;

function writeBytes(target: Uint8Array, offset: number, source: Uint8Array): number {
  target.set(source, offset);
  return offset + source.length;
}

export function buildSessionOpenPayload(channelID: number): Uint8Array {
  const payload = new Uint8Array(1 + SESSION_FIELD.length + 12);
  let offset = 0;
  payload[offset++] = SSH_MSG_CHANNEL_OPEN;
  offset = writeBytes(payload, offset, SESSION_FIELD);
  writeUint32(payload, offset, channelID);
  offset += 4;
  writeUint32(payload, offset, DEFAULT_WINDOW_SIZE);
  offset += 4;
  writeUint32(payload, offset, DEFAULT_MAX_PACKET_SIZE);
  return payload;
}

export function buildDirectTCPIPPayload(channelID: number, host: string, port: number): Uint8Array {
  const fields = [encodeString('direct-tcpip'), encodeString(host), encodeString('127.0.0.1')];
  const payload = new Uint8Array(1 + fields[0].length + 12 + fields[1].length + 4 + fields[2].length + 4);
  payload[0] = SSH_MSG_CHANNEL_OPEN;
  let offset = writeBytes(payload, 1, fields[0]);
  for (const value of [channelID, DEFAULT_WINDOW_SIZE, DEFAULT_MAX_PACKET_SIZE]) {
    writeUint32(payload, offset, value); offset += 4;
  }
  offset = writeBytes(payload, offset, fields[1]);
  writeUint32(payload, offset, port); offset += 4;
  offset = writeBytes(payload, offset, fields[2]);
  writeUint32(payload, offset, 0);
  return payload;
}

export function buildPtyRequestPayload(remoteChannelID: number, cols: number, rows: number, terminal: string): Uint8Array {
  const terminalField = encodeString(terminal);
  const payload = new Uint8Array(
    1 + 4 + PTY_REQ_FIELD.length + 1 + terminalField.length + 16 + EMPTY_TERMINAL_MODES_FIELD.length
  );
  let offset = 0;
  payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
  writeUint32(payload, offset, remoteChannelID);
  offset += 4;
  offset = writeBytes(payload, offset, PTY_REQ_FIELD);
  payload[offset++] = 0x01;
  offset = writeBytes(payload, offset, terminalField);
  writeUint32(payload, offset, cols);
  offset += 4;
  writeUint32(payload, offset, rows);
  offset += 4;
  writeUint32(payload, offset, 0);
  offset += 4;
  writeUint32(payload, offset, 0);
  offset += 4;
  writeBytes(payload, offset, EMPTY_TERMINAL_MODES_FIELD);
  return payload;
}

export function buildShellRequestPayload(remoteChannelID: number): Uint8Array {
  const payload = new Uint8Array(1 + 4 + SHELL_FIELD.length + 1);
  let offset = 0;
  payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
  writeUint32(payload, offset, remoteChannelID);
  offset += 4;
  offset = writeBytes(payload, offset, SHELL_FIELD);
  payload[offset] = 0x01;
  return payload;
}

export function buildExecRequestPayload(remoteChannelID: number, command: string): Uint8Array {
  const commandBytes = TEXT_ENCODER.encode(command);
  if (commandBytes.length === 0 || commandBytes.length > MAX_EXEC_COMMAND_BYTES || command.includes('\0')) {
    throw new Error('Invalid SSH exec command');
  }
  const commandField = encodeString(commandBytes);
  const payload = new Uint8Array(1 + 4 + EXEC_FIELD.length + 1 + commandField.length);
  let offset = 0;
  payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
  writeUint32(payload, offset, remoteChannelID);
  offset += 4;
  offset = writeBytes(payload, offset, EXEC_FIELD);
  payload[offset++] = 0x01;
  writeBytes(payload, offset, commandField);
  return payload;
}

export function buildEnvRequestPayload(remoteChannelID: number, name: string, value: string): Uint8Array {
  if (!isValidExecEnvName(name)) throw new Error('Invalid SSH environment variable name');
  const valueBytes = TEXT_ENCODER.encode(value);
  if (value.includes('\0') || valueBytes.length > MAX_EXEC_ENV_VALUE_BYTES) {
    throw new Error('Invalid SSH environment variable value');
  }
  const nameField = encodeString(TEXT_ENCODER.encode(name));
  const valueField = encodeString(valueBytes);
  const payload = new Uint8Array(1 + 4 + ENV_FIELD.length + 1 + nameField.length + valueField.length);
  let offset = 0;
  payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
  writeUint32(payload, offset, remoteChannelID);
  offset += 4;
  offset = writeBytes(payload, offset, ENV_FIELD);
  payload[offset++] = 0x00;
  offset = writeBytes(payload, offset, nameField);
  writeBytes(payload, offset, valueField);
  return payload;
}

export function buildSubsystemRequestPayload(remoteChannelID: number, subsystem: string): Uint8Array {
  if (!/^[A-Za-z0-9@._+-]{1,64}$/.test(subsystem)) throw new Error('Invalid SSH subsystem name');
  const subsystemField = encodeString(subsystem);
  const payload = new Uint8Array(1 + 4 + SUBSYSTEM_FIELD.length + 1 + subsystemField.length);
  let offset = 0;
  payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
  writeUint32(payload, offset, remoteChannelID);
  offset += 4;
  offset = writeBytes(payload, offset, SUBSYSTEM_FIELD);
  payload[offset++] = 0x01;
  writeBytes(payload, offset, subsystemField);
  return payload;
}

export function buildClosePayload(remoteChannelID: number): Uint8Array {
  const payload = new Uint8Array(5);
  payload[0] = SSH_MSG_CHANNEL_CLOSE;
  writeUint32(payload, 1, remoteChannelID);
  return payload;
}

export function buildEofPayload(remoteChannelID: number): Uint8Array {
  const payload = new Uint8Array(5);
  payload[0] = SSH_MSG_CHANNEL_EOF;
  writeUint32(payload, 1, remoteChannelID);
  return payload;
}

export function buildRequestFailurePayload(remoteChannelID: number): Uint8Array {
  const payload = new Uint8Array(5);
  payload[0] = SSH_MSG_CHANNEL_FAILURE;
  writeUint32(payload, 1, remoteChannelID);
  return payload;
}

export function buildWindowChangePayload(remoteChannelID: number, cols: number, rows: number): Uint8Array {
  const payload = new Uint8Array(1 + 4 + WINDOW_CHANGE_FIELD.length + 1 + 16);
  let offset = 0;
  payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
  writeUint32(payload, offset, remoteChannelID);
  offset += 4;
  offset = writeBytes(payload, offset, WINDOW_CHANGE_FIELD);
  payload[offset++] = 0x00;
  writeUint32(payload, offset, cols);
  offset += 4;
  writeUint32(payload, offset, rows);
  offset += 4;
  writeUint32(payload, offset, 0);
  offset += 4;
  writeUint32(payload, offset, 0);
  return payload;
}

export function buildWindowAdjustPayload(remoteChannelID: number, bytesToAdd: number): Uint8Array {
  const payload = new Uint8Array(9);
  payload[0] = SSH_MSG_CHANNEL_WINDOW_ADJUST;
  writeUint32(payload, 1, remoteChannelID);
  writeUint32(payload, 5, bytesToAdd);
  return payload;
}

/** RFC 4254 section 7.1：请求 SSH 服务器监听 bindAddress:port（总是 want-reply）。 */
export function buildTCPIPForwardRequestPayload(bindAddress: string, port: number): Uint8Array {
  if (!ADDRESS_FIELD_PATTERN.test(bindAddress)) throw new Error('Invalid SSH forwarding bind address');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid SSH forwarding bind port');
  const addressField = encodeString(bindAddress);
  const payload = new Uint8Array(1 + TCPIP_FORWARD_FIELD.length + 1 + addressField.length + 4);
  let offset = 0;
  payload[offset++] = SSH_MSG_GLOBAL_REQUEST;
  payload.set(TCPIP_FORWARD_FIELD, offset);
  offset += TCPIP_FORWARD_FIELD.length;
  payload[offset++] = 1;
  payload.set(addressField, offset);
  offset += addressField.length;
  writeUint32(payload, offset, port);
  return payload;
}

/** RFC 4254 section 7.1：取消此前 tcpip-forward 绑定的监听端口（总是 want-reply）。 */
export function buildCancelTCPIPForwardRequestPayload(bindAddress: string, port: number): Uint8Array {
  if (!ADDRESS_FIELD_PATTERN.test(bindAddress)) throw new Error('Invalid SSH forwarding bind address');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SSH forwarding bind port');
  const addressField = encodeString(bindAddress);
  const payload = new Uint8Array(1 + CANCEL_TCPIP_FORWARD_FIELD.length + 1 + addressField.length + 4);
  let offset = 0;
  payload[offset++] = SSH_MSG_GLOBAL_REQUEST;
  payload.set(CANCEL_TCPIP_FORWARD_FIELD, offset);
  offset += CANCEL_TCPIP_FORWARD_FIELD.length;
  payload[offset++] = 1;
  payload.set(addressField, offset);
  offset += addressField.length;
  writeUint32(payload, offset, port);
  return payload;
}

/** 解析 RFC 4254 通用 OPEN 报文头部（通道类型名 + 服务端发送通道号）。 */
export function parseChannelOpenHeader(payload: Uint8Array): { name: string; senderChannelID: number } {
  if (payload.length < 9) throw new Error('Malformed channel open message');
  if (payload[0] !== SSH_MSG_CHANNEL_OPEN) throw new Error('Unexpected channel open message type');
  const name = readChannelOpenTextField(payload, 1).value;
  const senderChannelID = readUint32(payload, 5 + name.length);
  if (senderChannelID < 1 || senderChannelID > 0x7fffffff) throw new Error('Invalid channel sender id');
  return { name, senderChannelID };
}

export interface ForwardedTCPIPOpenInfo {
  senderChannelID: number;
  initialWindow: number;
  maxPacketSize: number;
  connectedAddress: string;
  connectedPort: number;
  originatorAddress: string;
  originatorPort: number;
}

/** 解析 SSH 服务器为反向转发打开的 forwarded-tcpip 通道（RFC 4254 section 7.2）。 */
export function parseForwardedTCPIPOpenPayload(payload: Uint8Array): ForwardedTCPIPOpenInfo {
  const header = parseChannelOpenHeader(payload);
  if (header.name !== 'forwarded-tcpip') throw new Error('Unsupported SSH channel open type');
  let offset = 5 + header.name.length;
  offset += 4;
  const initialWindow = readUint32(payload, offset);
  offset += 4;
  const maxPacketSize = readUint32(payload, offset);
  offset += 4;
  if (initialWindow === 0) throw new Error('Channel initial window size must be positive');
  if (maxPacketSize === 0) throw new Error('Channel maximum packet size must be positive');
  const connected = readChannelOpenTextField(payload, offset);
  offset = connected.next;
  const connectedPort = readUint32(payload, offset);
  offset += 4;
  const originator = readChannelOpenTextField(payload, offset);
  offset = originator.next;
  const originatorPort = readUint32(payload, offset);
  offset += 4;
  if (offset !== payload.length) throw new Error('Malformed forwarded-tcpip channel open');
  if (connectedPort < 1 || connectedPort > 65535) throw new Error('Invalid forwarded-tcpip connected port');
  if (originatorPort > 65535) throw new Error('Invalid forwarded-tcpip originator port');
  return {
    senderChannelID: header.senderChannelID,
    initialWindow,
    maxPacketSize,
    connectedAddress: connected.value,
    connectedPort,
    originatorAddress: originator.value,
    originatorPort,
  };
}

function readChannelOpenTextField(payload: Uint8Array, offset: number): { value: string; next: number } {
  if (offset + 4 > payload.length) throw new Error('Malformed channel open message');
  const length = readUint32(payload, offset);
  if (length > payload.length - offset - 4) throw new Error('Malformed channel open message');
  let value: string;
  try { value = UTF8_DECODER.decode(payload.subarray(offset + 4, offset + 4 + length)); }
  catch { throw new Error('Malformed channel open text field'); }
  if (!ADDRESS_FIELD_PATTERN.test(value)) throw new Error('Invalid channel open text field');
  return { value, next: offset + 4 + length };
}

/** 通道打开确认：recipient 是服务端发送通道号，sender 是本端新分配的通道号。 */
export function buildChannelOpenConfirmationPayload(
  recipientChannelID: number,
  senderChannelID: number,
  initialWindowSize: number,
  maxPacketSize: number,
): Uint8Array {
  const payload = new Uint8Array(17);
  payload[0] = SSH_MSG_CHANNEL_OPEN_CONFIRMATION;
  writeUint32(payload, 1, recipientChannelID);
  writeUint32(payload, 5, senderChannelID);
  writeUint32(payload, 9, initialWindowSize);
  writeUint32(payload, 13, maxPacketSize);
  return payload;
}

/** 通道打开失败回复（RFC 4254 section 7.1 reason codes）。 */
export function buildChannelOpenFailurePayload(recipientChannelID: number, reasonCode: number, description: string): Uint8Array {
  if (!Number.isInteger(reasonCode) || reasonCode < 1 || reasonCode > 4) throw new Error('Invalid channel open failure reason');
  const descriptionField = encodeString(description);
  const languageField = encodeString('');
  const payload = new Uint8Array(1 + 4 + 4 + descriptionField.length + languageField.length);
  payload[0] = SSH_MSG_CHANNEL_OPEN_FAILURE;
  writeUint32(payload, 1, recipientChannelID);
  writeUint32(payload, 5, reasonCode);
  payload.set(descriptionField, 9);
  payload.set(languageField, 9 + descriptionField.length);
  return payload;
}
