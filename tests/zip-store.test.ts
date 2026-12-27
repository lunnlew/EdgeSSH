import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, toDosDateTime, ZipWriter } from '../frontend/src/features/files/zip.ts';

function concatParts(parts: Uint8Array[]): Buffer {
  return Buffer.concat(parts.map((part) => Buffer.from(part)));
}

function parseLocalEntries(buf: Buffer) {
  const entries: Array<{ name: string; data: Buffer; flags: number; method: number; crc: number; offset: number }> = [];
  let offset = 0;
  while (offset + 4 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const flags = buf.readUInt16LE(offset + 6);
    const method = buf.readUInt16LE(offset + 8);
    const time = buf.readUInt16LE(offset + 10);
    const date = buf.readUInt16LE(offset + 12);
    const crc = buf.readUInt32LE(offset + 14);
    const compressed = buf.readUInt32LE(offset + 18);
    const uncompressed = buf.readUInt32LE(offset + 22);
    const nameLength = buf.readUInt16LE(offset + 26);
    const extraLength = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const dataStart = offset + 30 + nameLength + extraLength;
    const data = buf.subarray(dataStart, dataStart + compressed);
    entries.push({ name, data, flags, method, crc, offset });
    assert.equal(compressed, uncompressed);
    assert.ok(time >= 0 && date >= 0);
    offset = dataStart + compressed;
  }
  return { entries, centralOffset: offset };
}

test('crc32 matches standard vector and DOS timestamps clamp to valid range', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(crc32(new TextEncoder().encode('hello')), 0x3610a686);
  const timestamp = toDosDateTime(new Date(2024, 0, 2, 3, 4, 6));
  assert.equal(timestamp.date, ((2024 - 1980) << 9) | (1 << 5) | 2);
  assert.equal(timestamp.time, (3 << 11) | (4 << 5) | (6 >> 1));
  const clamped = toDosDateTime(new Date(1970, 0, 1));
  assert.equal(clamped.date, (1 << 5) | 1);
  const defaulted = toDosDateTime(null);
  assert.equal(defaulted.date, (1 << 5) | 1);
});

test('ZipWriter writes UTF-8 store entries, directories, central directory and end record', () => {
  const writer = new ZipWriter();
  const mtime = new Date(2024, 5, 7, 8, 9, 10);
  writer.addDirectory('folder/', mtime);
  writer.addFile('folder/a.txt', new TextEncoder().encode('hello'), mtime);
  writer.addFile('folder/sub/中文.txt', new TextEncoder().encode('你好'), mtime);
  const parts = writer.finishParts();
  const buf = concatParts(parts);
  const { entries, centralOffset } = parseLocalEntries(buf);
  assert.deepEqual(entries.map((entry) => entry.name), ['folder/', 'folder/a.txt', 'folder/sub/中文.txt']);
  assert.ok(entries.every((entry) => entry.flags === 0x0800 && entry.method === 0));
  assert.deepEqual(entries[1].data, Buffer.from('hello'));
  assert.equal(entries[1].crc, crc32(new TextEncoder().encode('hello')));
  assert.deepEqual(entries[2].data, Buffer.from('你好'));
  assert.equal(entries[0].data.length, 0);

  // Central directory records point at the local headers.
  let offset = centralOffset;
  const centralRecords: Array<{ name: string; localOffset: number; external: number }> = [];
  while (buf.readUInt32LE(offset) === 0x02014b50) {
    const external = buf.readUInt32LE(offset + 38);
    const localOffset = buf.readUInt32LE(offset + 42);
    const nameLength = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    centralRecords.push({ name, localOffset, external });
    offset += 46 + nameLength;
  }
  assert.equal(centralRecords.length, 3);
  assert.deepEqual(centralRecords.map((record) => record.localOffset), entries.map((entry) => entry.offset));
  assert.equal(centralRecords[0].external & 0x10, 0x10);
  assert.equal(centralRecords[0].external >>> 16, 0o040755);
  assert.equal(centralRecords[1].external >>> 16, 0o100644);

  const end = buf.subarray(offset);
  assert.equal(end.length, 22);
  assert.equal(end.readUInt32LE(0), 0x06054b50);
  assert.equal(end.readUInt16LE(8), 3);
  assert.equal(end.readUInt16LE(10), 3);
  assert.equal(end.readUInt32LE(12), offset - centralOffset);
  assert.equal(end.readUInt32LE(16), centralOffset);
  assert.equal(buf.length, offset + 22);
});

test('ZipWriter rejects path traversal and invalid names', () => {
  const writer = new ZipWriter();
  assert.throws(() => writer.addFile('../evil.txt', new Uint8Array([1])), /Invalid ZIP entry name/);
  assert.throws(() => writer.addFile('/abs/file.txt', new Uint8Array([1])), /Invalid ZIP entry name/);
  assert.throws(() => writer.addFile('folder/a\\b.txt', new Uint8Array([1])), /Invalid ZIP entry name/);
  assert.throws(() => writer.addFile('folder/..', new Uint8Array([1])), /Invalid ZIP entry name/);
  assert.throws(() => writer.addFile('folder/dir/', new Uint8Array([1])), /Invalid ZIP entry name/);
  assert.throws(() => writer.addDirectory('folder/./'), /Invalid ZIP entry name/);
  writer.addDirectory('folder');
  const buf = concatParts(writer.finishParts());
  assert.equal(buf.subarray(30, 37).toString('utf8'), 'folder/');
  assert.throws(() => writer.addFile('folder/late.txt', new Uint8Array([2])), /already finished/);
});
