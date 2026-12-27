/**
 * 流式 ZIP（store，不压缩）生成器：服务端按块输出目录下载内容，不在内存中保留文件正文。
 * 文件条目使用数据描述符（bit 3），中央目录在流结束时写出。
 */

const encoder = new TextEncoder();

let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    crcTable[index] = value >>> 0;
  }
  return crcTable;
}

export function crc32(data: Uint8Array, seed = 0): number {
  const table = getCrcTable();
  let crc = (seed ^ 0xffffffff) >>> 0;
  for (const byte of data) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function toDosDateTime(value: number | Date | null | undefined): { time: number; date: number } {
  let date: Date;
  if (value instanceof Date) date = value;
  else if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    date = new Date(value < 10_000_000_000 ? value * 1000 : value);
  } else {
    date = new Date(1980, 0, 1, 0, 0, 0);
  }
  if (Number.isNaN(date.getTime())) date = new Date(1980, 0, 1, 0, 0, 0);
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = date.getSeconds();
  return {
    date: ((year - 1980) << 9) | (month << 5) | day,
    time: (hours << 11) | (minutes << 5) | (seconds >> 1),
  };
}

function validateEntryName(name: string): string {
  if (typeof name !== 'string' || name.length === 0 || name.includes('\0') || name.startsWith('/') || name.includes('\\')) {
    throw new Error('Invalid ZIP entry name');
  }
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name;
  if (trimmed.length === 0) throw new Error('Invalid ZIP entry name');
  for (const segment of trimmed.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') throw new Error('Invalid ZIP entry name');
  }
  return name;
}

export interface ZipStreamEntry {
  name: string;
  mtime?: number | Date | null;
  directory?: boolean;
  /** 文件字节数；目录必须为 0。 */
  size: number;
  /** 文件内容分块；调用方保证总字节数与 size 完全一致。 */
  open?: () => AsyncIterable<Uint8Array>;
}

interface PreparedEntry {
  name: Uint8Array;
  mtime: number | Date | null | undefined;
  directory: boolean;
  size: number;
  open?: () => AsyncIterable<Uint8Array>;
  flags: number;
  externalAttributes: number;
}

interface CentralRecord {
  name: Uint8Array;
  flags: number;
  crc: number;
  size: number;
  time: number;
  date: number;
  offset: number;
  externalAttributes: number;
}

function prepareEntries(entries: readonly ZipStreamEntry[]): PreparedEntry[] {
  if (entries.length > 0xffff) throw new Error('ZIP contains too many entries');
  return entries.map((entry) => {
    const directory = entry.directory === true;
    const name = validateEntryName(directory && !entry.name.endsWith('/') ? `${entry.name}/` : entry.name);
    if (!directory && entry.name.endsWith('/')) throw new Error('Invalid ZIP entry name');
    if (!directory && typeof entry.open !== 'function') throw new Error('ZIP file entry requires a content reader');
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 0xffffffff) throw new Error('ZIP entry exceeds 4 GiB');
    if (directory && entry.size !== 0) throw new Error('ZIP directory entry must be empty');
    const nameBytes = encoder.encode(name);
    if (nameBytes.length > 0xffff) throw new Error('Invalid ZIP entry name');
    return {
      name: nameBytes,
      mtime: entry.mtime,
      directory,
      size: entry.size,
      open: entry.open,
      flags: directory ? 0x0800 : 0x0808,
      externalAttributes: directory
        ? (((((0o040755 << 16) >>> 0) | 0x10) >>> 0))
        : ((((0o100644 << 16) >>> 0))),
    };
  });
}

/** 与 zipArchiveChunks 输出字节数严格一致；供 HTTP Content-Length 与进度使用。 */
export function zipArchiveSize(entries: readonly ZipStreamEntry[]): number {
  const prepared = prepareEntries(entries);
  let size = 22;
  for (const entry of prepared) {
    size += 30 + entry.name.length + 46 + entry.name.length;
    if (!entry.directory) size += entry.size + 16;
    if (size > 0xffffffff) throw new Error('ZIP archive exceeds 4 GiB');
  }
  return size;
}

function localHeader(entry: PreparedEntry, time: number, date: number): Uint8Array {
  const header = new Uint8Array(30 + entry.name.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, entry.flags, true);
  view.setUint16(8, 0, true);
  view.setUint16(10, time, true);
  view.setUint16(12, date, true);
  // 文件条目使用数据描述符，局部头中的 CRC 与大小留空；目录条目大小恒为 0。
  view.setUint32(14, 0, true);
  view.setUint32(18, 0, true);
  view.setUint32(22, 0, true);
  view.setUint16(26, entry.name.length, true);
  view.setUint16(28, 0, true);
  header.set(entry.name, 30);
  return header;
}

function centralHeader(record: CentralRecord): Uint8Array {
  const header = new Uint8Array(46 + record.name.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, (3 << 8) | 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, record.flags, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, record.time, true);
  view.setUint16(14, record.date, true);
  view.setUint32(16, record.crc, true);
  view.setUint32(20, record.size, true);
  view.setUint32(24, record.size, true);
  view.setUint16(28, record.name.length, true);
  view.setUint16(30, 0, true);
  view.setUint16(32, 0, true);
  view.setUint16(34, 0, true);
  view.setUint16(36, 0, true);
  view.setUint32(38, record.externalAttributes, true);
  view.setUint32(42, record.offset, true);
  header.set(record.name, 46);
  return header;
}

export interface ZipStreamOptions {
  onProgress?: (written: number) => void;
  assertActive?: () => void;
}

/** 顺序输出 ZIP 字节流；每产出一段就触发一次进度，便于调用方直接写入 HTTP 响应。 */
export async function* zipArchiveChunks(
  entries: readonly ZipStreamEntry[],
  options: ZipStreamOptions = {},
): AsyncGenerator<Uint8Array, void, void> {
  const prepared = prepareEntries(entries);
  const records: CentralRecord[] = [];
  let offset = 0;
  const push = (chunk: Uint8Array): Uint8Array => {
    offset += chunk.length;
    if (offset > 0xffffffff) throw new Error('ZIP archive exceeds 4 GiB');
    options.onProgress?.(offset);
    return chunk;
  };
  for (const entry of prepared) {
    options.assertActive?.();
    const { time, date } = toDosDateTime(entry.mtime);
    const localOffset = offset;
    yield push(localHeader(entry, time, date));
    if (entry.directory) {
      records.push({
        name: entry.name, flags: entry.flags, crc: 0, size: 0, time, date,
        offset: localOffset, externalAttributes: entry.externalAttributes,
      });
      continue;
    }
    let crc = 0;
    let size = 0;
    for await (const chunk of entry.open!()) {
      options.assertActive?.();
      if (chunk.length === 0) continue;
      size += chunk.length;
      if (size > entry.size) throw new Error('ZIP entry contains more data than declared');
      crc = crc32(chunk, crc);
      yield push(chunk);
    }
    if (size !== entry.size) throw new Error('ZIP entry size did not match declared size');
    const descriptor = new Uint8Array(16);
    const view = new DataView(descriptor.buffer);
    view.setUint32(0, 0x08074b50, true);
    view.setUint32(4, crc, true);
    view.setUint32(8, size, true);
    view.setUint32(12, size, true);
    yield push(descriptor);
    records.push({
      name: entry.name, flags: entry.flags, crc, size, time, date,
      offset: localOffset, externalAttributes: entry.externalAttributes,
    });
  }
  const centralStart = offset;
  for (const record of records) {
    options.assertActive?.();
    yield push(centralHeader(record));
  }
  const centralSize = offset - centralStart;
  const end = new Uint8Array(22);
  const view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, records.length, true);
  view.setUint16(10, records.length, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralStart, true);
  view.setUint16(20, 0, true);
  yield push(end);
}
