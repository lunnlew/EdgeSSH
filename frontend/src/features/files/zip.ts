/**
 * Minimal ZIP (store, no compression) writer for browser directory downloads.
 * Uses UTF-8 names and supports deterministic CRC-32/mtime for reproducible tests.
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

export interface ZipTimestamp {
  time: number;
  date: number;
}

export function toDosDateTime(value: number | Date | null | undefined): ZipTimestamp {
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

interface ZipRecord {
  name: Uint8Array;
  crc: number;
  size: number;
  time: number;
  date: number;
  offset: number;
  externalAttributes: number;
}

export class ZipWriter {
  private readonly parts: Array<Uint8Array<ArrayBuffer>> = [];
  private readonly records: ZipRecord[] = [];
  private offset = 0;
  private finished = false;

  addDirectory(name: string, mtime?: number | Date | null): void {
    const normalized = validateEntryName(name.endsWith('/') ? name : `${name}/`);
    this.addEntry(normalized, new Uint8Array(0), mtime, true);
  }

  addFile(name: string, data: Uint8Array, mtime?: number | Date | null): void {
    if (name.endsWith('/')) throw new Error('Invalid ZIP entry name');
    const bytes = data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? data as Uint8Array<ArrayBuffer>
      : new Uint8Array(data);
    this.addEntry(validateEntryName(name), bytes, mtime, false);
  }

  finishParts(): Array<Uint8Array<ArrayBuffer>> {
    if (!this.finished) {
      this.finished = true;
      if (this.records.length > 0xffff) throw new Error('ZIP contains too many entries');
      const centralStart = this.offset;
      let centralSize = 0;
      for (const record of this.records) {
        const central = new Uint8Array(46 + record.name.length);
        const view = new DataView(central.buffer);
        view.setUint32(0, 0x02014b50, true);
        view.setUint16(4, (3 << 8) | 20, true);
        view.setUint16(6, 20, true);
        view.setUint16(8, 0x0800, true);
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
        central.set(record.name, 46);
        this.parts.push(central);
        centralSize += central.length;
        this.offset += central.length;
      }
      const end = new Uint8Array(22);
      const view = new DataView(end.buffer);
      view.setUint32(0, 0x06054b50, true);
      view.setUint16(4, 0, true);
      view.setUint16(6, 0, true);
      view.setUint16(8, this.records.length, true);
      view.setUint16(10, this.records.length, true);
      view.setUint32(12, centralSize, true);
      view.setUint32(16, centralStart, true);
      view.setUint16(20, 0, true);
      this.parts.push(end);
      this.offset += end.length;
    }
    return [...this.parts];
  }

  private addEntry(name: string, data: Uint8Array<ArrayBuffer>, mtime: number | Date | null | undefined, directory: boolean): void {
    if (this.finished) throw new Error('ZIP writer is already finished');
    if (data.length > 0xffffffff || this.offset > 0xffffffff) throw new Error('ZIP entry exceeds 4 GiB');
    const nameBytes = encoder.encode(name);
    const crc = directory ? 0 : crc32(data);
    const { time, date } = toDosDateTime(mtime);
    const local = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true);
    view.setUint16(8, 0, true);
    view.setUint16(10, time, true);
    view.setUint16(12, date, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, data.length, true);
    view.setUint32(22, data.length, true);
    view.setUint16(26, nameBytes.length, true);
    view.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    const externalAttributes = directory
      ? (((((0o040755 << 16) >>> 0) | 0x10) >>> 0))
      : ((((0o100644 << 16) >>> 0)));
    this.records.push({ name: nameBytes, crc, size: data.length, time, date, offset: this.offset, externalAttributes });
    this.parts.push(local);
    if (!directory && data.length > 0) this.parts.push(data);
    this.offset += local.length + (directory ? 0 : data.length);
  }
}
