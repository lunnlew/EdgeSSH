import { SftpOperationError } from './sftp-errors';
import {
  MAX_ZIP_ENTRY_NAME_BYTES, MAX_ZIP_EXTRACT_CENTRAL_BYTES, MAX_ZIP_EXTRACT_DEPTH,
  MAX_ZIP_EXTRACT_ENTRIES, MAX_ZIP_EXTRACT_ENTRY_SIZE, MAX_ZIP_EXTRACT_RATIO,
  MAX_ZIP_EXTRACT_TOTAL_SIZE,
} from './sftp-limits';

/** ZIP 解压器只支持 SFTP v3 场景下最小可用的存储（0）与 raw deflate（8）条目。 */
export const ZIP_METHOD_STORE = 0;
export const ZIP_METHOD_DEFLATE = 8;

export interface ZipExtractEntry {
  /** 规范化后的相对路径（目录不含结尾 `/`）。 */
  name: string;
  directory: boolean;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
  /** DOS 时间（无时区，按 UTC 解释）转换后的 Unix 秒；无效时为 null。 */
  mtime: number | null;
}

export interface ZipByteSource {
  size: number;
  /** 从绝对偏移读最多 length 字节；返回的字节数可少于请求（调用方循环补齐）。 */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface ZipExtractLimits {
  maxEntries: number;
  maxTotalBytes: number;
  maxEntryBytes: number;
  maxRatio: number;
  maxDepth: number;
}

export const DEFAULT_ZIP_EXTRACT_LIMITS: ZipExtractLimits = {
  maxEntries: MAX_ZIP_EXTRACT_ENTRIES,
  maxTotalBytes: MAX_ZIP_EXTRACT_TOTAL_SIZE,
  maxEntryBytes: MAX_ZIP_EXTRACT_ENTRY_SIZE,
  maxRatio: MAX_ZIP_EXTRACT_RATIO,
  maxDepth: MAX_ZIP_EXTRACT_DEPTH,
};

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function corrupt(message: string): SftpOperationError {
  return new SftpOperationError('extract_corrupt', message);
}

function limit(message: string): SftpOperationError {
  return new SftpOperationError('extract_limit', message);
}

function unsupported(message: string): SftpOperationError {
  return new SftpOperationError('extract_unsupported', message);
}

/** DOS 日期/时间转 Unix 秒（按 UTC 解释；无效日期返回 null）。 */
export function dosDateTimeToUnix(date: number, time: number): number | null {
  const day = date & 0x1f;
  const month = (date >> 5) & 0x0f;
  const year = ((date >> 9) & 0x7f) + 1980;
  const seconds = (time & 0x1f) * 2;
  const minutes = (time >> 5) & 0x3f;
  const hours = (time >> 11) & 0x1f;
  if (year < 1980 || month < 1 || month > 12 || day < 1 || day > 31 || hours > 23 || minutes > 59 || seconds > 59) {
    return null;
  }
  const millis = Date.UTC(year, month - 1, day, hours, minutes, seconds);
  if (!Number.isFinite(millis)) return null;
  // 校验月份溢出（如 2 月 30 日被 Date 自动进位）。
  const parsed = new Date(millis);
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) return null;
  return Math.floor(millis / 1000);
}

/** 校验并规范化 ZIP 条目名：拒绝绝对路径、`..`、反斜杠、控制字符与超深路径。 */
export function validateZipEntryName(raw: string, maxDepth = MAX_ZIP_EXTRACT_DEPTH): { name: string; directory: boolean } {
  if (typeof raw !== 'string' || raw.length === 0) throw corrupt('ZIP archive contains an empty entry name');
  if (raw.includes('\0') || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new SftpOperationError('extract_path_traversal', 'ZIP entry name contains control characters');
  }
  if (raw.includes('\\')) {
    throw new SftpOperationError('extract_path_traversal', 'ZIP entry name contains a backslash');
  }
  if (raw.startsWith('/')) {
    throw new SftpOperationError('extract_path_traversal', 'ZIP entry uses an absolute path');
  }
  if (/^[A-Za-z]:/.test(raw)) {
    throw new SftpOperationError('extract_path_traversal', 'ZIP entry uses a drive-qualified path');
  }
  const directory = raw.endsWith('/');
  const stripped = directory ? raw.slice(0, -1) : raw;
  if (stripped.length === 0) throw corrupt('ZIP archive contains an empty entry name');
  if (new TextEncoder().encode(stripped).length > MAX_ZIP_ENTRY_NAME_BYTES) {
    throw new SftpOperationError('extract_path_traversal', 'ZIP entry name is too long');
  }
  const segments = stripped.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new SftpOperationError('extract_path_traversal', 'ZIP entry path escapes the extraction directory');
    }
  }
  if (segments.length > maxDepth) throw limit(`ZIP entry path is deeper than ${maxDepth} levels`);
  return { name: stripped, directory };
}

async function readExact(source: ZipByteSource, offset: number, length: number): Promise<Uint8Array> {
  const result = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const chunk = await source.read(offset + filled, length - filled);
    if (!chunk || chunk.length === 0) throw corrupt('The remote ZIP file is truncated');
    const take = Math.min(chunk.length, length - filled);
    result.set(chunk.subarray(0, take), filled);
    filled += take;
  }
  return result;
}

function findEndOfCentralDirectory(tail: Uint8Array): number {
  if (tail.length < 22) return -1;
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  for (let index = tail.length - 22; index >= 0; index--) {
    if (view.getUint32(index, true) !== 0x06054b50) continue;
    const commentLength = view.getUint16(index + 20, true);
    if (index + 22 + commentLength === tail.length) return index;
  }
  return -1;
}

/**
 * 读取并解析 ZIP 中央目录（只读取目录区，不加载文件正文）。
 * 拒绝多卷、ZIP64、加密条目、不支持的压缩方式、符号链接条目、重名条目与越界名称；
 * 条目数/单条目/总量/压缩比全部按上限校验。
 */
export async function readZipDirectory(
  source: ZipByteSource,
  limits: ZipExtractLimits = DEFAULT_ZIP_EXTRACT_LIMITS,
): Promise<ZipExtractEntry[]> {
  if (!Number.isSafeInteger(source.size) || source.size < 22) {
    throw corrupt('The remote ZIP file is empty or truncated');
  }
  const tailLength = Math.min(source.size, 22 + 0xffff);
  const tail = await readExact(source, source.size - tailLength, tailLength);
  const eocdIndex = findEndOfCentralDirectory(tail);
  if (eocdIndex < 0) throw corrupt('The remote ZIP file is corrupted (missing end of central directory)');
  const view = new DataView(tail.buffer, tail.byteOffset + eocdIndex, 22);
  const diskNumber = view.getUint16(4, true);
  const centralDisk = view.getUint16(6, true);
  const entriesOnDisk = view.getUint16(8, true);
  const entriesTotal = view.getUint16(10, true);
  const centralSize = view.getUint32(12, true);
  const centralOffset = view.getUint32(16, true);
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entriesTotal) {
    throw unsupported('Multi-disk ZIP archives are not supported');
  }
  if (entriesTotal === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw unsupported('ZIP64 archives are not supported');
  }
  if (entriesTotal > limits.maxEntries) {
    throw limit(`ZIP archive contains more than ${limits.maxEntries} entries`);
  }
  if (centralSize > MAX_ZIP_EXTRACT_CENTRAL_BYTES) {
    throw limit('ZIP central directory exceeds the maximum supported size');
  }
  if (centralOffset + centralSize > source.size) throw corrupt('ZIP central directory is out of bounds');
  if (entriesTotal === 0 && centralSize === 0) return [];

  const central = await readExact(source, centralOffset, centralSize);
  const centralView = new DataView(central.buffer, central.byteOffset, central.byteLength);
  const entries: ZipExtractEntry[] = [];
  const names = new Set<string>();
  let cursor = 0;
  let totalBytes = 0;
  let totalCompressed = 0;
  for (let index = 0; index < entriesTotal; index++) {
    if (cursor + 46 > central.length) throw corrupt('ZIP central directory entry is truncated');
    if (centralView.getUint32(cursor, true) !== 0x02014b50) throw corrupt('Invalid ZIP central directory entry signature');
    const flags = centralView.getUint16(cursor + 8, true);
    const method = centralView.getUint16(cursor + 10, true);
    const dosTime = centralView.getUint16(cursor + 12, true);
    const dosDate = centralView.getUint16(cursor + 14, true);
    const crc = centralView.getUint32(cursor + 16, true);
    const compressedSize = centralView.getUint32(cursor + 20, true);
    const size = centralView.getUint32(cursor + 24, true);
    const nameLength = centralView.getUint16(cursor + 28, true);
    const extraLength = centralView.getUint16(cursor + 30, true);
    const commentLength = centralView.getUint16(cursor + 32, true);
    const externalAttributes = centralView.getUint32(cursor + 38, true);
    const localHeaderOffset = centralView.getUint32(cursor + 42, true);
    const end = cursor + 46 + nameLength + extraLength + commentLength;
    if (end > central.length) throw corrupt('ZIP central directory entry is truncated');
    if (compressedSize === 0xffffffff || size === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw unsupported('ZIP64 entries are not supported');
    }
    let entryName: string;
    try {
      entryName = utf8Decoder.decode(central.subarray(cursor + 46, cursor + 46 + nameLength));
    } catch {
      throw corrupt('ZIP entry name is not valid UTF-8');
    }
    const extraStart = cursor + 46 + nameLength;
    const extraEnd = extraStart + extraLength;
    if (extraLength > 0 && hasZip64ExtraField(central, extraStart, extraEnd)) {
      throw unsupported('ZIP64 entries are not supported');
    }
    cursor = end;
    if ((flags & 0x0001) !== 0) throw unsupported(`Encrypted ZIP entry is not supported: ${entryName}`);
    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw unsupported(`Unsupported ZIP compression method ${method}`);
    }
    const unixMode = (externalAttributes >>> 16) & 0xffff;
    const fileType = unixMode & 0o170000;
    if (fileType === 0o120000) {
      throw new SftpOperationError('extract_symlink', `Refusing to extract symbolic link entry: ${entryName}`);
    }
    const validated = validateZipEntryName(entryName, limits.maxDepth);
    const directory = validated.directory || fileType === 0o040000;
    if (names.has(validated.name)) {
      throw new SftpOperationError('extract_conflict', `ZIP archive contains duplicate entry: ${validated.name}`);
    }
    names.add(validated.name);
    if (directory) {
      if (size !== 0 || compressedSize !== 0) throw corrupt('ZIP directory entry contains file data');
    } else {
      if (size > limits.maxEntryBytes) {
        throw limit(`ZIP entry exceeds the ${limits.maxEntryBytes} byte extraction limit`);
      }
      if (totalBytes + size > limits.maxTotalBytes) {
        throw limit(`ZIP archive exceeds the ${limits.maxTotalBytes} byte total extraction limit`);
      }
      if (size > 0 && (compressedSize === 0 || size > compressedSize * limits.maxRatio)) {
        throw limit(`ZIP entry exceeds the maximum compression ratio of ${limits.maxRatio}:1`);
      }
      totalBytes += size;
      totalCompressed += compressedSize;
    }
    entries.push({
      name: validated.name,
      directory,
      method,
      flags,
      crc,
      compressedSize,
      size,
      localHeaderOffset,
      mtime: dosDateTimeToUnix(dosDate, dosTime),
    });
  }
  if (cursor !== central.length) throw corrupt('ZIP central directory has trailing bytes');
  if (totalBytes > 0 && (totalCompressed === 0 || totalBytes > totalCompressed * limits.maxRatio)) {
    throw limit(`ZIP archive exceeds the maximum compression ratio of ${limits.maxRatio}:1`);
  }
  return entries;
}

function hasZip64ExtraField(buffer: Uint8Array, start: number, end: number): boolean {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let cursor = start;
  while (cursor + 4 <= end) {
    const type = view.getUint16(cursor, true);
    const size = view.getUint16(cursor + 2, true);
    if (type === 0x0001) return true;
    cursor += 4 + size;
  }
  return false;
}

/** 读取并校验条目局部头，返回压缩数据起始偏移。 */
export async function readZipLocalHeader(
  source: ZipByteSource,
  entry: ZipExtractEntry,
): Promise<number> {
  if (entry.localHeaderOffset + 30 > source.size) throw corrupt('ZIP local header is out of bounds');
  const header = await readExact(source, entry.localHeaderOffset, 30);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (view.getUint32(0, true) !== 0x04034b50) throw corrupt('Invalid ZIP local header signature');
  const flags = view.getUint16(6, true);
  const method = view.getUint16(8, true);
  if ((flags & 0x0001) !== 0) throw unsupported('Encrypted ZIP entries are not supported');
  if (method !== entry.method) throw corrupt('ZIP local header compression method mismatch');
  const nameLength = view.getUint16(26, true);
  const extraLength = view.getUint16(28, true);
  const dataOffset = entry.localHeaderOffset + 30 + nameLength + extraLength;
  if (entry.localHeaderOffset + 30 + nameLength > source.size) throw corrupt('ZIP local header is truncated');
  const nameBytes = await readExact(source, entry.localHeaderOffset + 30, nameLength);
  let localName: string;
  try {
    localName = utf8Decoder.decode(nameBytes);
  } catch {
    throw corrupt('ZIP entry name is not valid UTF-8');
  }
  const localValidated = validateZipEntryName(localName);
  if (localValidated.name !== entry.name) throw corrupt('ZIP local header name does not match the central directory');
  if (dataOffset + entry.compressedSize > source.size) throw corrupt('ZIP entry data is out of bounds');
  return dataOffset;
}

/** 以固定块读取 ZIP 条目压缩数据；store 直接返回原始块，deflate 流式解压。 */
export async function* readZipEntryChunks(
  source: ZipByteSource,
  dataOffset: number,
  compressedSize: number,
  method: number,
  chunkSize = 64 * 1024,
): AsyncGenerator<Uint8Array, void, void> {
  const readCompressed = async function* (): AsyncGenerator<Uint8Array, void, void> {
    let offset = 0;
    while (offset < compressedSize) {
      const length = Math.min(chunkSize, compressedSize - offset);
      const chunk = await readExact(source, dataOffset + offset, length);
      offset += chunk.length;
      yield chunk;
    }
  };
  if (method === ZIP_METHOD_STORE) {
    yield* readCompressed();
    return;
  }
  if (method !== ZIP_METHOD_DEFLATE) throw unsupported(`Unsupported ZIP compression method ${method}`);
  const decompressor = new DecompressionStream('deflate-raw');
  const writer = decompressor.writable.getWriter();
  const reader = decompressor.readable.getReader();
  const pump = (async () => {
    try {
      for await (const chunk of readCompressed()) await writer.write(chunk as Uint8Array<ArrayBuffer>);
      await writer.close();
    } catch (error) {
      try { await writer.abort(error); } catch { /* already aborted */ }
      throw error;
    }
  })();
  // 避免未处理的 promise rejection 在消费循环抛出前触发。
  pump.catch(() => undefined);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.length > 0) yield value;
    }
    await pump;
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
    await pump.catch(() => undefined);
  }
}
