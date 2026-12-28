import {
  SSH_MSG_CHANNEL_OPEN,
  SSH_MSG_CHANNEL_WINDOW_ADJUST,
  SSH_MSG_CHANNEL_REQUEST,
  SSH_MSG_CHANNEL_EOF,
  SSH_MSG_CHANNEL_CLOSE,
  SSH_MSG_CHANNEL_FAILURE,
} from '../types.ts';
import { encodeString, writeUint32 } from './utils.ts';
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
export const DEFAULT_WINDOW_SIZE = 2 * 1024 * 1024;
export const DEFAULT_MAX_PACKET_SIZE = 32 * 1024;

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
