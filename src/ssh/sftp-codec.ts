import {
  SFTP_ATTR_FLAGS,
  type SFTPAttrs,
  type SFTPAttrsInput,
  type SFTPExtendedAttribute,
  type SFTPSize,
  type SFTPUint64Input,
} from './sftp-types.ts';

export const UINT32_MAX = 0xffffffff;
const UINT64_MAX = (1n << 64n) - 1n;
const KNOWN_ATTR_FLAGS = (
  SFTP_ATTR_FLAGS.SIZE |
  SFTP_ATTR_FLAGS.UID_GID |
  SFTP_ATTR_FLAGS.PERMISSIONS |
  SFTP_ATTR_FLAGS.ACCESS_MODIFY_TIME |
  SFTP_ATTR_FLAGS.EXTENDED
) >>> 0;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export class SFTPProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SFTPProtocolError';
  }
}

export class SFTPStatusError extends Error {
  readonly code: number;
  readonly requestId: number;
  readonly description: string;
  readonly language: string;

  constructor(code: number, requestId: number, description: string, language: string) {
    super(`SFTP request ${requestId} failed with status ${code}${description ? `: ${description}` : ''}`);
    this.name = 'SFTPStatusError';
    this.code = code;
    this.requestId = requestId;
    this.description = description;
    this.language = language;
  }
}

export class SFTPTimeoutError extends Error {
  readonly requestId: number;

  constructor(requestId: number) {
    super(`SFTP request ${requestId} timed out`);
    this.name = 'SFTPTimeoutError';
    this.requestId = requestId;
  }
}

export class Reader {
  private offset = 0;
  private readonly data: Uint8Array;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  get remaining(): number {
    return this.data.length - this.offset;
  }

  readByte(label: string): number {
    this.require(1, label);
    return this.data[this.offset++];
  }

  readUint32(label: string): number {
    this.require(4, label);
    const value = new DataView(this.data.buffer, this.data.byteOffset + this.offset, 4).getUint32(0, false);
    this.offset += 4;
    return value;
  }

  readUint64(label: string): bigint {
    const high = this.readUint32(label);
    const low = this.readUint32(label);
    return (BigInt(high) << 32n) | BigInt(low);
  }

  readBytes(length: number, label: string): Uint8Array {
    this.require(length, label);
    const value = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  readStringBytes(label: string): Uint8Array {
    return this.readBytes(this.readUint32(`${label} length`), label);
  }

  readText(label: string): string {
    const bytes = this.readStringBytes(label);
    try {
      return decoder.decode(bytes);
    } catch {
      throw new SFTPProtocolError(`Malformed SFTP ${label}: invalid UTF-8`);
    }
  }

  assertEnd(label = 'packet'): void {
    if (this.remaining !== 0) {
      throw new SFTPProtocolError(`Malformed SFTP ${label}: ${this.remaining} trailing byte(s)`);
    }
  }

  private require(length: number, label: string): void {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.remaining) {
      throw new SFTPProtocolError(`Malformed SFTP packet: truncated or invalid ${label}`);
    }
  }
}

export function uint32(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
    throw new RangeError(`${label} must be an unsigned 32-bit integer`);
  }
  return value;
}

export function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label} must be a positive integer`);
  return value;
}

function toUint64(value: SFTPUint64Input, label: string): bigint {
  let result: bigint;
  if (typeof value === 'bigint') {
    result = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError(`${label} number must be a safe integer`);
    result = BigInt(value);
  } else {
    if (!/^[0-9]+$/.test(value)) throw new RangeError(`${label} must be an unsigned decimal integer`);
    result = BigInt(value);
  }
  if (result < 0n || result > UINT64_MAX) throw new RangeError(`${label} must fit in an unsigned 64-bit integer`);
  return result;
}

function displayUint64(value: bigint): SFTPSize {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString(10);
}

export function encodeUint32(value: number, label: string): Uint8Array {
  const result = new Uint8Array(4);
  new DataView(result.buffer).setUint32(0, uint32(value, label), false);
  return result;
}

export function encodeUint64(value: SFTPUint64Input, label: string): Uint8Array {
  const integer = toUint64(value, label);
  const result = new Uint8Array(8);
  const view = new DataView(result.buffer);
  view.setUint32(0, Number(integer >> 32n), false);
  view.setUint32(4, Number(integer & 0xffffffffn), false);
  return result;
}

export function encodeString(value: string | Uint8Array, label: string): Uint8Array {
  const bytes = typeof value === 'string' ? encoder.encode(value) : value;
  if (bytes.length > UINT32_MAX) throw new RangeError(`${label} is too long`);
  const result = new Uint8Array(4 + bytes.length);
  new DataView(result.buffer).setUint32(0, bytes.length, false);
  result.set(bytes, 4);
  return result;
}

export function join(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) {
    length += part.length;
    if (!Number.isSafeInteger(length)) throw new RangeError('SFTP packet is too large');
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

export function encodeAttrs(attrs: SFTPAttrsInput | undefined, maxExtended: number): Uint8Array {
  if (!attrs) return encodeUint32(0, 'attribute flags');
  let flags = 0;
  const values: Uint8Array[] = [];

  if (attrs.size !== undefined) {
    flags |= SFTP_ATTR_FLAGS.SIZE;
    values.push(encodeUint64(attrs.size, 'file size'));
  }
  if ((attrs.uid === undefined) !== (attrs.gid === undefined)) {
    throw new TypeError('SFTP attributes must provide uid and gid together');
  }
  if (attrs.uid !== undefined && attrs.gid !== undefined) {
    flags |= SFTP_ATTR_FLAGS.UID_GID;
    values.push(encodeUint32(attrs.uid, 'uid'), encodeUint32(attrs.gid, 'gid'));
  }
  if (attrs.permissions !== undefined) {
    flags |= SFTP_ATTR_FLAGS.PERMISSIONS;
    values.push(encodeUint32(attrs.permissions, 'permissions'));
  }
  if ((attrs.atime === undefined) !== (attrs.mtime === undefined)) {
    throw new TypeError('SFTP attributes must provide atime and mtime together');
  }
  if (attrs.atime !== undefined && attrs.mtime !== undefined) {
    flags |= SFTP_ATTR_FLAGS.ACCESS_MODIFY_TIME;
    values.push(encodeUint32(attrs.atime, 'access time'), encodeUint32(attrs.mtime, 'modification time'));
  }
  if (attrs.extended !== undefined) {
    if (attrs.extended.length > maxExtended) throw new RangeError('Too many SFTP extended attributes');
    flags = (flags | SFTP_ATTR_FLAGS.EXTENDED) >>> 0;
    values.push(encodeUint32(attrs.extended.length, 'extended attribute count'));
    for (const extension of attrs.extended) {
      values.push(encodeString(extension.type, 'extended attribute type'));
      values.push(encodeString(extension.data, 'extended attribute data'));
    }
  }
  return join([encodeUint32(flags >>> 0, 'attribute flags'), ...values]);
}

export function parseAttrs(reader: Reader, maxExtended: number): SFTPAttrs {
  const flags = reader.readUint32('attribute flags');
  if ((flags & ~KNOWN_ATTR_FLAGS) !== 0) {
    throw new SFTPProtocolError(`Malformed SFTP attributes: unsupported flags 0x${flags.toString(16)}`);
  }

  let size: SFTPSize | undefined;
  let uid: number | undefined;
  let gid: number | undefined;
  let permissions: number | undefined;
  let atime: number | undefined;
  let mtime: number | undefined;
  let extended: SFTPExtendedAttribute[] | undefined;

  if (flags & SFTP_ATTR_FLAGS.SIZE) size = displayUint64(reader.readUint64('file size'));
  if (flags & SFTP_ATTR_FLAGS.UID_GID) {
    uid = reader.readUint32('uid');
    gid = reader.readUint32('gid');
  }
  if (flags & SFTP_ATTR_FLAGS.PERMISSIONS) permissions = reader.readUint32('permissions');
  if (flags & SFTP_ATTR_FLAGS.ACCESS_MODIFY_TIME) {
    atime = reader.readUint32('access time');
    mtime = reader.readUint32('modification time');
  }
  if (flags & SFTP_ATTR_FLAGS.EXTENDED) {
    const count = reader.readUint32('extended attribute count');
    if (count > maxExtended || count > Math.floor(reader.remaining / 8)) {
      throw new SFTPProtocolError('Malformed SFTP attributes: invalid extended attribute count');
    }
    extended = [];
    for (let index = 0; index < count; index++) {
      extended.push({
        type: reader.readText('extended attribute type'),
        data: reader.readStringBytes('extended attribute data').slice(),
      });
    }
  }
  return { flags, size, uid, gid, permissions, atime, mtime, extended };
}

export function parseStatus(reader: Reader): { code: number; description: string; language: string } {
  const code = reader.readUint32('status code');
  const description = reader.readText('status description');
  const language = reader.readText('status language');
  reader.assertEnd('STATUS packet');
  return { code, description, language };
}
