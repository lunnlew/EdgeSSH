import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, toDosDateTime, zipArchiveChunks, zipArchiveSize, type ZipStreamEntry } from '../src/backend/zip-stream.ts';

function concatParts(parts: Uint8Array[]): Buffer {
  return Buffer.concat(parts.map((part) => Buffer.from(part)));
}

async function collect(entries: ZipStreamEntry[], options?: Parameters<typeof zipArchiveChunks>[1]): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const chunk of zipArchiveChunks(entries, options)) parts.push(chunk);
  return concatParts(parts);
}

function parseZip(buf: Buffer) {
  const endOffset = buf.length - 22;
  assert.equal(buf.readUInt32LE(endOffset), 0x06054b50);
  const count = buf.readUInt16LE(endOffset + 8);
  const centralOffset = buf.readUInt32LE(endOffset + 16);
  const centralSize = buf.readUInt32LE(endOffset + 12);
  assert.equal(buf.readUInt16LE(endOffset + 10), count);
  assert.equal(buf.readUInt16LE(endOffset + 20), 0);
  const entries: Array<{
    name: string; flags: number; method: number; crc: number; size: number;
    external: number; localOffset: number; data: Buffer;
  }> = [];
  let offset = centralOffset;
  for (let index = 0; index < count; index++) {
    assert.equal(buf.readUInt32LE(offset), 0x02014b50);
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const crc = buf.readUInt32LE(offset + 16);
    const compressed = buf.readUInt32LE(offset + 20);
    const size = buf.readUInt32LE(offset + 24);
    const nameLength = buf.readUInt16LE(offset + 28);
    const external = buf.readUInt32LE(offset + 38);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    assert.equal(compressed, size);
    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50);
    const localFlags = buf.readUInt16LE(localOffset + 6);
    const localMethod = buf.readUInt16LE(localOffset + 8);
    assert.equal(localFlags, flags);
    assert.equal(localMethod, method);
    const localNameLength = buf.readUInt16LE(localOffset + 26);
    const localExtraLength = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = buf.subarray(dataStart, dataStart + size);
    if ((flags & 0x0008) !== 0) {
      assert.equal(buf.readUInt32LE(localOffset + 14), 0);
      assert.equal(buf.readUInt32LE(localOffset + 18), 0);
      assert.equal(buf.readUInt32LE(localOffset + 22), 0);
      const descriptor = dataStart + size;
      assert.equal(buf.readUInt32LE(descriptor), 0x08074b50);
      assert.equal(buf.readUInt32LE(descriptor + 4), crc);
      assert.equal(buf.readUInt32LE(descriptor + 8), size);
      assert.equal(buf.readUInt32LE(descriptor + 12), size);
    }
    entries.push({ name, flags, method, crc, size, external, localOffset, data: Buffer.from(data) });
    offset += 46 + nameLength;
  }
  assert.equal(offset - centralOffset, centralSize);
  return { entries };
}

test('crc32 matches standard vector and DOS timestamps clamp to valid range', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(crc32(new TextEncoder().encode('hello')), 0x3610a686);
  const first = crc32(new TextEncoder().encode('hello'));
  assert.equal(first, 0x3610a686);
  assert.equal(crc32(new TextEncoder().encode('hello'), first), crc32(new TextEncoder().encode('hellohello')));
  const timestamp = toDosDateTime(new Date(2024, 0, 2, 3, 4, 6));
  assert.equal(timestamp.date, ((2024 - 1980) << 9) | (1 << 5) | 2);
  assert.equal(timestamp.time, (3 << 11) | (4 << 5) | (6 >> 1));
  const clamped = toDosDateTime(new Date(1970, 0, 1));
  assert.equal(clamped.date, (1 << 5) | 1);
  const defaulted = toDosDateTime(null);
  assert.equal(defaulted.date, (1 << 5) | 1);
});

test('zipArchiveChunks streams UTF-8 store entries with data descriptors, central directory and size preview', async () => {
  const mtime = new Date(2024, 5, 7, 8, 9, 10);
  const hello = new TextEncoder().encode('hello');
  const chinese = new TextEncoder().encode('你好');
  const entries: ZipStreamEntry[] = [
    { name: 'folder/', directory: true, size: 0, mtime },
    {
      name: 'folder/a.txt', size: hello.length, mtime,
      open: async function* () { yield hello.subarray(0, 2); yield new Uint8Array(0); yield hello.subarray(2); },
    },
    { name: 'folder/sub/中文.txt', size: chinese.length, mtime, open: async function* () { yield chinese; } },
  ];
  const progress: number[] = [];
  const buf = await collect(entries, { onProgress: (written) => progress.push(written) });
  assert.equal(buf.length, zipArchiveSize(entries));
  assert.equal(progress.at(-1), buf.length);
  assert.ok(progress.every((value, index) => index === 0 || value > progress[index - 1]));

  const { entries: parsed } = parseZip(buf);
  assert.deepEqual(parsed.map((entry) => entry.name), ['folder/', 'folder/a.txt', 'folder/sub/中文.txt']);
  assert.ok(parsed.every((entry) => entry.method === 0 && (entry.flags & 0x0800) !== 0));
  assert.equal(parsed[0].flags, 0x0800);
  assert.equal(parsed[0].size, 0);
  assert.equal(parsed[0].data.length, 0);
  assert.equal(parsed[1].flags, 0x0808);
  assert.deepEqual(parsed[1].data, Buffer.from('hello'));
  assert.equal(parsed[1].crc, crc32(hello));
  assert.deepEqual(parsed[2].data, Buffer.from('你好'));
  assert.equal(parsed[2].crc, crc32(chinese));

  assert.equal(parsed[0].external & 0x10, 0x10);
  assert.equal(parsed[0].external >>> 16, 0o040755);
  assert.equal(parsed[1].external >>> 16, 0o100644);
  const centralOffsets = parsed.map((entry) => entry.localOffset);
  assert.deepEqual(centralOffsets, [...centralOffsets].sort((left, right) => left - right));
  assert.ok(centralOffsets[0] === 0);
});

test('zipArchiveChunks normalizes directory names and validates entries', async () => {
  const { entries } = parseZip(await collect([{ name: 'folder', directory: true, size: 0 }]));
  assert.equal(entries[0].name, 'folder/');

  const invalid: Array<Partial<ZipStreamEntry>> = [
    { name: '../evil.txt', size: 1, open: async function* () { yield new Uint8Array(1); } },
    { name: '/abs/file.txt', size: 1, open: async function* () { yield new Uint8Array(1); } },
    { name: 'folder/a\\b.txt', size: 1, open: async function* () { yield new Uint8Array(1); } },
    { name: 'folder/..', size: 1, open: async function* () { yield new Uint8Array(1); } },
    { name: 'folder/dir/', size: 1, open: async function* () { yield new Uint8Array(1); } },
    { name: 'folder/./', directory: true, size: 0 },
    { name: 'folder/file', size: 1 },
    { name: 'folder/dir', directory: true, size: 1 },
  ];
  for (const entry of invalid) {
    await assert.rejects(collect([entry as ZipStreamEntry]), /Invalid ZIP entry name|requires a content reader|must be empty/);
  }
});

test('zipArchiveChunks detects truncated, oversized and cancelled streams', async () => {
  await assert.rejects(
    collect([{ name: 'a.txt', size: 3, open: async function* () { yield new Uint8Array([1, 2]); } }]),
    /did not match declared size/,
  );
  await assert.rejects(
    collect([{ name: 'a.txt', size: 2, open: async function* () { yield new Uint8Array([1, 2, 3]); } }]),
    /more data than declared/,
  );
  let checks = 0;
  await assert.rejects(
    collect([{ name: 'a.txt', size: 1, open: async function* () { yield new Uint8Array([1]); } }], {
      assertActive: () => { if (++checks > 1) throw new Error('Download cancelled'); },
    }),
    /Download cancelled/,
  );
});
