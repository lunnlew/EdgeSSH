import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';

const bundle = await esbuild({
  stdin: {
    contents: [
      "export { SFTPHandler } from './src/backend/sftp-handler.ts';",
      "export { readZipDirectory, readZipEntryChunks, readZipLocalHeader, dosDateTimeToUnix, validateZipEntryName, DEFAULT_ZIP_EXTRACT_LIMITS } from './src/backend/zip-extract.ts';",
      "export { zipArchiveChunks, crc32 } from './src/backend/zip-stream.ts';",
      "export { SFTPStatusError } from './src/ssh/sftp.ts';",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  SFTPHandler, readZipDirectory, readZipEntryChunks, readZipLocalHeader, dosDateTimeToUnix,
  validateZipEntryName, DEFAULT_ZIP_EXTRACT_LIMITS, zipArchiveChunks, crc32, SFTPStatusError,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const encoder = new TextEncoder();

function concat(parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new CompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  void writer.write(data).then(() => writer.close());
  const reader = stream.readable.getReader();
  const parts: Uint8Array[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) parts.push(value);
  }
  return concat(parts);
}

interface ZipSpecEntry {
  name: string;
  data?: Uint8Array;
  directory?: boolean;
  method?: number;
  externalMode?: number;
  flags?: number;
  crcOverride?: number;
  sizeOverride?: number;
  compressedSizeOverride?: number;
  localName?: string;
  extraZip64?: boolean;
  dosDate?: number;
  dosTime?: number;
}

interface ZipBuildOptions {
  eocdDisk?: number;
  eocdCentralDisk?: number;
  eocdEntriesOnDisk?: number;
  eocdEntries?: number;
  eocdCentralSize?: number;
  eocdCentralOffset?: number;
  corruptCentralSignature?: boolean;
  corruptLocalSignature?: boolean;
}

async function buildZip(entries: ZipSpecEntry[], options: ZipBuildOptions = {}): Promise<Uint8Array> {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data ?? new Uint8Array(0);
    const directory = entry.directory ?? entry.name.endsWith('/');
    const method = entry.method ?? 0;
    const compressed = method === 8 ? await deflateRaw(data) : data;
    const crc = entry.crcOverride ?? (directory ? 0 : crc32(data));
    const size = entry.sizeOverride ?? (directory ? 0 : data.length);
    const compressedSize = entry.compressedSizeOverride !== undefined && entry.compressedSizeOverride >= 0
      ? entry.compressedSizeOverride : compressed.length;
    const flags = entry.flags ?? 0x0800;
    const dosDate = entry.dosDate ?? (((2024 - 1980) << 9) | (1 << 5) | 2);
    const dosTime = entry.dosTime ?? ((3 << 11) | (4 << 5) | 3);
    const localNameBytes = encoder.encode(entry.localName ?? entry.name);
    const local = new Uint8Array(30 + localNameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, options.corruptLocalSignature ? 0x04034b51 : 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compressedSize, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, localNameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(localNameBytes, 30);
    const localOffset = offset;
    localParts.push(local, compressed);
    offset += local.length + compressed.length;

    const extra = entry.extraZip64 ? new Uint8Array([0x01, 0x00, 0x00, 0x00]) : new Uint8Array(0);
    const central = new Uint8Array(46 + nameBytes.length + extra.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, options.corruptCentralSignature ? 0x02014b51 : 0x02014b50, true);
    cv.setUint16(4, (3 << 8) | 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressedSize, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, extra.length, true);
    cv.setUint16(32, 0, true);
    cv.setUint32(38, ((entry.externalMode ?? (directory || entry.name.endsWith('/') ? 0o040755 : 0o100644)) << 16) >>> 0, true);
    cv.setUint32(42, localOffset, true);
    central.set(nameBytes, 46);
    central.set(extra, 46 + nameBytes.length);
    centralParts.push(central);
  }
  const centralOffset = offset;
  const central = concat(centralParts);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, options.eocdDisk ?? 0, true);
  ev.setUint16(6, options.eocdCentralDisk ?? 0, true);
  ev.setUint16(8, options.eocdEntriesOnDisk ?? entries.length, true);
  ev.setUint16(10, options.eocdEntries ?? entries.length, true);
  ev.setUint32(12, options.eocdCentralSize ?? central.length, true);
  ev.setUint32(16, options.eocdCentralOffset ?? centralOffset, true);
  ev.setUint16(20, 0, true);
  return concat([...localParts, central, end]);
}

function source(bytes: Uint8Array) {
  return {
    size: bytes.length,
    read: async (offset: number, length: number) => bytes.subarray(offset, offset + length).slice(),
  };
}

async function collectChunks(chunks: AsyncGenerator<Uint8Array, void, void>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) parts.push(chunk);
  return concat(parts);
}

test('zip directory parser reads store archives with data descriptors and deflate archives', async () => {
  const hello = encoder.encode('hello');
  const chinese = encoder.encode('你好');
  const mtime = new Date(2024, 5, 7, 8, 9, 10);
  const generated: Uint8Array[] = [];
  for await (const chunk of zipArchiveChunks([
    { name: 'folder/', directory: true, size: 0, mtime },
    { name: 'folder/a.txt', size: hello.length, mtime, open: async function* () { yield hello; } },
    { name: 'folder/sub/中文.txt', size: chinese.length, mtime, open: async function* () { yield chinese.subarray(0, 2); yield chinese.subarray(2); } },
  ])) generated.push(chunk);
  const storeZip = concat(generated);
  const storeSource = source(storeZip);
  const storeEntries = await readZipDirectory(storeSource);
  assert.deepEqual(storeEntries.map((entry: any) => [entry.name, entry.directory, entry.method, entry.size]), [
    ['folder', true, 0, 0],
    ['folder/a.txt', false, 0, 5],
    ['folder/sub/中文.txt', false, 0, 6],
  ]);
  assert.ok(storeEntries.every((entry: any) => typeof entry.mtime === 'number' && entry.mtime > 0));
  for (const entry of storeEntries.filter((item: any) => !item.directory)) {
    const dataOffset = await readZipLocalHeader(storeSource, entry);
    const data = await collectChunks(readZipEntryChunks(storeSource, dataOffset, entry.compressedSize, entry.method));
    assert.equal(data.length, entry.size);
    assert.equal(crc32(data), entry.crc);
  }
  const firstFile = storeEntries[1];
  const firstOffset = await readZipLocalHeader(storeSource, firstFile);
  assert.deepEqual(await collectChunks(readZipEntryChunks(storeSource, firstOffset, firstFile.compressedSize, firstFile.method)), hello);

  const deflated = encoder.encode('deflate me '.repeat(200));
  const deflateZip = await buildZip([{ name: 'nested/deep/deflated.txt', data: deflated, method: 8 }]);
  const deflateSource = source(deflateZip);
  const deflateEntries = await readZipDirectory(deflateSource);
  assert.equal(deflateEntries.length, 1);
  assert.equal(deflateEntries[0].method, 8);
  assert.equal(deflateEntries[0].size, deflated.length);
  assert.ok(deflateEntries[0].compressedSize < deflated.length);
  const dataOffset = await readZipLocalHeader(deflateSource, deflateEntries[0]);
  assert.deepEqual(await collectChunks(readZipEntryChunks(deflateSource, dataOffset, deflateEntries[0].compressedSize, 8)), deflated);
});

test('zip directory parser rejects path traversal and symlink entries', async () => {
  for (const name of ['../evil.txt', '/abs/file.txt', 'a/../b.txt', 'a\\b.txt', 'a//b.txt', 'a/./b.txt', 'C:/evil.txt', 'bad\u0000name']) {
    const zip = await buildZip([{ name, data: encoder.encode('x') }]);
    await assert.rejects(readZipDirectory(source(zip)), (error: any) => error.errorCode === 'extract_path_traversal', name);
  }
  const symlinkZip = await buildZip([{ name: 'link', data: encoder.encode('target'), externalMode: 0o120777 }]);
  await assert.rejects(readZipDirectory(source(symlinkZip)), (error: any) => error.errorCode === 'extract_symlink');
});

test('zip directory parser enforces entry, size, total, depth and compression-ratio limits', async () => {
  const twoFiles = await buildZip([
    { name: 'a.txt', data: encoder.encode('abc') },
    { name: 'b.txt', data: encoder.encode('def') },
  ]);
  await assert.rejects(
    readZipDirectory(source(twoFiles), { ...DEFAULT_ZIP_EXTRACT_LIMITS, maxEntries: 1 }),
    (error: any) => error.errorCode === 'extract_limit' && /more than 1 entries/.test(error.message),
  );
  await assert.rejects(
    readZipDirectory(source(twoFiles), { ...DEFAULT_ZIP_EXTRACT_LIMITS, maxEntryBytes: 2 }),
    (error: any) => error.errorCode === 'extract_limit',
  );
  await assert.rejects(
    readZipDirectory(source(twoFiles), { ...DEFAULT_ZIP_EXTRACT_LIMITS, maxTotalBytes: 5 }),
    (error: any) => error.errorCode === 'extract_limit',
  );
  const deepZip = await buildZip([{ name: 'a/b/c/d.txt', data: encoder.encode('x') }]);
  await assert.rejects(
    readZipDirectory(source(deepZip), { ...DEFAULT_ZIP_EXTRACT_LIMITS, maxDepth: 3 }),
    (error: any) => error.errorCode === 'extract_limit' && /deeper than 3/.test(error.message),
  );
  const bombZip = await buildZip([{ name: 'zeros.bin', data: new Uint8Array(4096), method: 8 }]);
  await assert.rejects(
    readZipDirectory(source(bombZip), { ...DEFAULT_ZIP_EXTRACT_LIMITS, maxRatio: 2 }),
    (error: any) => error.errorCode === 'extract_limit' && /compression ratio/.test(error.message),
  );
  assert.throws(() => validateZipEntryName('a/b', 1), (error: any) => error.errorCode === 'extract_limit');
  assert.throws(() => validateZipEntryName(''), (error: any) => error.errorCode === 'extract_corrupt');
  assert.deepEqual(validateZipEntryName('a/'), { name: 'a', directory: true });
  assert.throws(() => validateZipEntryName('/'), (error: any) => error.errorCode === 'extract_path_traversal');
});

test('zip directory parser rejects malformed, truncated, encrypted, ZIP64, duplicate and unsupported archives', async () => {
  await assert.rejects(readZipDirectory(source(new Uint8Array(10))), (error: any) => error.errorCode === 'extract_corrupt');
  const valid = await buildZip([{ name: 'a.txt', data: encoder.encode('abc') }]);
  await assert.rejects(readZipDirectory(source(valid.subarray(0, valid.length - 5))), (error: any) => error.errorCode === 'extract_corrupt');
  await assert.rejects(readZipDirectory(source(new Uint8Array(30))), (error: any) => error.errorCode === 'extract_corrupt');

  const cases: Array<[ZipBuildOptions | ZipSpecEntry[], string]> = [
    [{ eocdDisk: 1 }, 'extract_unsupported'],
    [{ eocdEntriesOnDisk: 2 }, 'extract_unsupported'],
    [{ eocdEntries: 0xffff }, 'extract_unsupported'],
    [{ eocdCentralSize: 0xffffffff }, 'extract_unsupported'],
    [{ eocdCentralOffset: 0xffffffff }, 'extract_unsupported'],
    [{ eocdCentralOffset: 9999 }, 'extract_corrupt'],
    [{ corruptCentralSignature: true }, 'extract_corrupt'],
    [{ eocdCentralSize: 3 * 1024 * 1024 }, 'extract_limit'],
    [[{ name: 'enc.txt', data: encoder.encode('x'), flags: 1 }], 'extract_unsupported'],
    [[{ name: 'bz.txt', data: encoder.encode('x'), method: 12 }], 'extract_unsupported'],
    [[{ name: 'z64.txt', data: encoder.encode('x'), extraZip64: true }], 'extract_unsupported'],
    [[{ name: 'dup.txt', data: encoder.encode('a') }, { name: 'dup.txt', data: encoder.encode('b') }], 'extract_conflict'],
    [[{ name: 'dir/', directory: true, sizeOverride: 1 }], 'extract_corrupt'],
  ];
  for (const [spec, code] of cases) {
    const zip = Array.isArray(spec) ? await buildZip(spec) : await buildZip([{ name: 'a.txt', data: encoder.encode('abc') }], spec);
    await assert.rejects(readZipDirectory(source(zip)), (error: any) => error.errorCode === code, `${code} ${JSON.stringify(spec)}`);
  }

  const emptyZip = await buildZip([]);
  assert.deepEqual(await readZipDirectory(source(emptyZip)), []);

  const localMismatch = await buildZip([{ name: 'a.txt', localName: 'b.txt', data: encoder.encode('x') }]);
  const localEntries = await readZipDirectory(source(localMismatch));
  await assert.rejects(readZipLocalHeader(source(localMismatch), localEntries[0]), (error: any) => error.errorCode === 'extract_corrupt');
});

test('DOS timestamps convert to Unix seconds in UTC and reject invalid dates', () => {
  const date = ((2024 - 1980) << 9) | (1 << 5) | 2;
  const time = (3 << 11) | (4 << 5) | 3;
  assert.equal(dosDateTimeToUnix(date, time), Date.UTC(2024, 0, 2, 3, 4, 6) / 1000);
  assert.equal(dosDateTimeToUnix(0, 0), null);
});

class MemFs {
  readonly entries = new Map<string, { kind: 'file' | 'dir' | 'symlink'; data: Uint8Array; permissions: number; mtime?: number }>();
  readonly setstatCalls: Array<{ path: string; attrs: Record<string, unknown> }> = [];
  readonly mkdirs: string[] = [];
  readonly removed: string[] = [];
  readonly rmdirs: string[] = [];
  readonly renames: string[] = [];
  readonly opened: Array<{ path: string; flags: number }> = [];
  failSetstat = false;
  readonly openHandles = new Set<Record<string, unknown>>();

  constructor() {
    this.entries.set('/', { kind: 'dir', data: new Uint8Array(0), permissions: 0o040755 });
    this.entries.set('/root', { kind: 'dir', data: new Uint8Array(0), permissions: 0o040755 });
  }

  private key(path: string): string {
    const trimmed = path.replace(/\/+$/, '');
    return trimmed === '' ? '/' : trimmed;
  }

  addFile(path: string, data: Uint8Array, permissions = 0o100644): void {
    this.entries.set(this.key(path), { kind: 'file', data, permissions });
  }

  addDir(path: string, permissions = 0o040755): void {
    this.entries.set(this.key(path), { kind: 'dir', data: new Uint8Array(0), permissions });
  }

  private attrs(entry: { kind: string; data: Uint8Array; permissions: number; mtime?: number }) {
    return {
      flags: 0xf,
      permissions: entry.permissions,
      size: entry.kind === 'file' ? entry.data.length : 0,
      ...(entry.mtime === undefined ? {} : { mtime: entry.mtime }),
    };
  }

  async lstat(path: string) {
    const entry = this.entries.get(this.key(path));
    if (!entry) throw new SFTPStatusError(2, 1, 'No such file', '');
    return this.attrs(entry);
  }

  async stat(path: string) {
    return this.lstat(path);
  }

  async openFile(path: string, flags: number) {
    const key = this.key(path);
    this.opened.push({ path: key, flags });
    if ((flags & 1) !== 0) {
      const entry = this.entries.get(key);
      if (!entry) throw new SFTPStatusError(2, 1, 'No such file', '');
      const handle: Record<string, unknown> = { mode: 'r', key, data: entry.data };
      this.openHandles.add(handle);
      return handle as any;
    }
    if ((flags & 0x20) !== 0 && this.entries.has(key)) throw new SFTPStatusError(4, 2, 'File exists', '');
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { kind: 'file', data: new Uint8Array(0), permissions: 0o100644 };
      this.entries.set(key, entry);
    } else if (entry.kind !== 'file') {
      throw new SFTPStatusError(4, 2, 'Not a file', '');
    }
    const handle: Record<string, unknown> = { mode: 'w', key, data: entry.data };
    this.openHandles.add(handle);
    return handle as any;
  }

  async writeFile(handle: Record<string, any>, offset: number, chunk: Uint8Array) {
    const end = offset + chunk.length;
    const next = new Uint8Array(Math.max(handle.data.length, end));
    next.set(handle.data);
    next.set(chunk, offset);
    handle.data = next;
    const entry = this.entries.get(handle.key);
    if (entry) entry.data = next;
  }

  async readFile(handle: Record<string, any>, offset: number, length: number) {
    if (handle.mode !== 'r') throw new Error('read on write handle');
    if (offset >= handle.data.length) return null;
    return handle.data.subarray(offset, Math.min(handle.data.length, offset + length)).slice();
  }

  async closeHandle(handle: Record<string, unknown>) {
    this.openHandles.delete(handle);
  }

  async rename(from: string, to: string) {
    const sourceKey = this.key(from);
    const targetKey = this.key(to);
    const entry = this.entries.get(sourceKey);
    if (!entry) throw new SFTPStatusError(2, 3, 'No such file', '');
    if (this.entries.has(targetKey)) throw new SFTPStatusError(4, 3, 'File exists', '');
    this.entries.delete(sourceKey);
    this.entries.set(targetKey, entry);
    this.renames.push(targetKey);
  }

  async mkdir(path: string) {
    const key = this.key(path);
    if (this.entries.has(key)) throw new SFTPStatusError(4, 4, 'File exists', '');
    this.entries.set(key, { kind: 'dir', data: new Uint8Array(0), permissions: 0o040755 });
    this.mkdirs.push(key);
  }

  async rmdir(path: string) {
    const key = this.key(path);
    if (!this.entries.has(key)) throw new SFTPStatusError(2, 5, 'No such file', '');
    this.entries.delete(key);
    this.rmdirs.push(key);
  }

  async removeFile(path: string) {
    const key = this.key(path);
    if (!this.entries.has(key)) throw new SFTPStatusError(2, 6, 'No such file', '');
    this.entries.delete(key);
    this.removed.push(key);
  }

  async setstat(path: string, attrs: Record<string, unknown>) {
    if (this.failSetstat) throw new Error('Permission denied');
    this.setstatCalls.push({ path: this.key(path), attrs });
    const entry = this.entries.get(this.key(path));
    if (entry && typeof attrs.mtime === 'number') entry.mtime = attrs.mtime;
  }

  dispose() { /* no-op */ }
}

function setup(fs: MemFs) {
  const messages: Array<Record<string, any>> = [];
  const audits: Array<Record<string, any>> = [];
  const handler = new SFTPHandler(
    {} as any,
    async () => {},
    (message: Record<string, any>) => messages.push(message),
    () => {},
    { audit: (event: Record<string, any>) => audits.push(event), hostId: () => 'host-9' },
  );
  (handler as any).client = fs;
  (handler as any).ready = true;
  return { fs, messages, audits, handler };
}

const DATED = { dosDate: ((2024 - 1980) << 9) | (1 << 5) | 2, dosTime: (3 << 11) | (4 << 5) | 3 };
const DATED_UNIX = Date.UTC(2024, 0, 2, 3, 4, 6) / 1000;

test('extract streams store/deflate entries, creates nested and empty folders, preserves mtime and audits', async () => {
  const hello = encoder.encode('hello world');
  const deflated = encoder.encode('compressible '.repeat(200));
  const zip = await buildZip([
    { name: 'empty/', directory: true, ...DATED },
    { name: 'dir/', directory: true, ...DATED },
    { name: 'dir/sub/', directory: true, ...DATED },
    { name: 'dir/sub/hello.txt', data: hello, ...DATED },
    { name: 'data.bin', data: deflated, method: 8, ...DATED },
  ]);
  const fs = new MemFs();
  fs.addFile('/root/archive.zip', zip);
  const { messages, audits, handler } = setup(fs);
  await handler.extract('e1', '/root/archive.zip', '/root/out');

  assert.equal(fs.entries.get('/root/out')?.kind, 'dir');
  assert.equal(fs.entries.get('/root/out/empty')?.kind, 'dir');
  assert.deepEqual(fs.entries.get('/root/out/dir/sub/hello.txt')?.data, hello);
  assert.deepEqual(fs.entries.get('/root/out/data.bin')?.data, deflated);
  assert.equal(fs.entries.get('/root/out/dir/sub/hello.txt')?.mtime, DATED_UNIX);
  assert.equal(fs.entries.get('/root/out/data.bin')?.mtime, DATED_UNIX);
  assert.equal(fs.entries.get('/root/out/dir/sub')?.mtime, DATED_UNIX);
  assert.ok([...fs.entries.keys()].every((path) => !path.includes('.cf-webssh-extract-')));
  assert.equal(fs.openHandles.size, 0);
  for (const path of ['/root/out/dir/sub/hello.txt', '/root/out/data.bin']) {
    assert.ok(fs.setstatCalls.some((call) => call.path === path && call.attrs.mtime === DATED_UNIX));
  }

  const progress = messages.filter((message) => message.type === 'sftp_extract_progress');
  assert.ok(progress.length >= 2);
  assert.equal(progress.at(-1)!.processed, 5);
  assert.equal(progress.at(-1)!.total, 5);
  assert.deepEqual(messages.at(-1), {
    type: 'sftp_extract_result', requestId: 'e1', path: '/root/archive.zip', targetDir: '/root/out',
    entries: 5, bytes: hello.length + deflated.length, success: true,
  });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, 'sftp.extract');
  assert.equal(audits[0].targetType, 'sftp');
  assert.equal(audits[0].targetId, 'host-9|n=5|p=/root/archive.zip|->/root/out');
  assert.equal(messages.some((message) => message.type === 'sftp_error'), false);
});

test('extract defaults target directory to the archive folder and accepts existing archive directories', async () => {
  const data = encoder.encode('x');
  const zip = await buildZip([
    { name: 'existing/', directory: true },
    { name: 'existing/a.txt', data },
  ]);
  const fs = new MemFs();
  fs.addFile('/root/pack.zip', zip);
  fs.addDir('/root/existing');
  const { messages, handler } = setup(fs);
  await handler.extract('e2', '/root/pack.zip');
  assert.deepEqual(fs.entries.get('/root/existing/a.txt')?.data, data);
  assert.equal(messages.at(-1)!.type, 'sftp_extract_result');
  assert.equal(messages.at(-1)!.targetDir, '/root');

  // 空 ZIP 也能成功返回 0 条目。
  const emptyZip = await buildZip([]);
  fs.addFile('/root/empty.zip', emptyZip);
  await handler.extract('e3', '/root/empty.zip', '/root/out-empty');
  assert.equal(messages.at(-1)!.entries, 0);
  assert.equal(messages.at(-1)!.bytes, 0);
});

test('extract rejects conflicts before writing and cleans up partial output on failure', async () => {
  const zip = await buildZip([
    { name: 'hello.txt', data: encoder.encode('new') },
    { name: 'other.txt', data: encoder.encode('other') },
  ]);
  const fs = new MemFs();
  fs.addFile('/root/archive.zip', zip);
  fs.addDir('/root/out');
  fs.addFile('/root/out/hello.txt', encoder.encode('existing'));
  const { messages, audits, handler } = setup(fs);
  await handler.extract('conflict', '/root/archive.zip', '/root/out');
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.equal(messages.at(-1)!.errorCode, 'extract_conflict');
  assert.equal(fs.entries.has('/root/out/other.txt'), false);
  assert.equal(fs.entries.get('/root/out/hello.txt')?.data?.length, 8);
  assert.equal(audits.length, 0);

  // 第二个文件 CRC 校验失败：清理已落位的第一个文件和新建目录/临时文件。
  const badZip = await buildZip([
    { name: 'dir/good.txt', data: encoder.encode('good') },
    { name: 'dir/sub/bad.txt', data: encoder.encode('bad'), crcOverride: 0xdeadbeef },
  ]);
  const fs2 = new MemFs();
  fs2.addFile('/root/bad.zip', badZip);
  const second = setup(fs2);
  await second.handler.extract('crc', '/root/bad.zip', '/root/newdir');
  assert.equal(second.messages.at(-1)!.type, 'sftp_error');
  assert.equal(second.messages.at(-1)!.errorCode, 'extract_corrupt');
  assert.match(second.messages.at(-1)!.message, /CRC mismatch/);
  assert.equal(fs2.entries.has('/root/newdir'), false);
  assert.ok([...fs2.entries.keys()].every((path) => !path.includes('.cf-webssh-extract-')));
  assert.equal(fs2.openHandles.size, 0);
  assert.equal(second.audits.length, 0);

  // 局部头签名损坏同样清理并失败。
  const corruptZip = await buildZip([{ name: 'a.txt', data: encoder.encode('a') }], { corruptLocalSignature: true });
  const fs3 = new MemFs();
  fs3.addFile('/root/corrupt.zip', corruptZip);
  const third = setup(fs3);
  await third.handler.extract('local', '/root/corrupt.zip', '/root/out3');
  assert.equal(third.messages.at(-1)!.errorCode, 'extract_corrupt');
  assert.equal(fs3.entries.has('/root/out3'), false);
});

test('extract keeps success when mtime SETSTAT fails and rejects unsafe paths, symlink ancestors and invalid sources', async () => {
  const zip = await buildZip([{ name: 'a.txt', data: encoder.encode('a'), ...DATED }]);
  const fs = new MemFs();
  fs.addFile('/root/archive.zip', zip);
  fs.failSetstat = true;
  const { messages, handler } = setup(fs);
  await handler.extract('mtime', '/root/archive.zip', '/root/out');
  assert.equal(messages.at(-1)!.type, 'sftp_extract_result');
  assert.equal(messages.some((message) => message.type === 'sftp_error'), false);

  const fs2 = new MemFs();
  fs2.addFile('/root/archive.zip', zip);
  const second = setup(fs2);
  for (const target of ['relative/out', '/root/../escape', '/root/\u0001bad']) {
    await second.handler.extract('bad-target', '/root/archive.zip', target);
    assert.equal(second.messages.at(-1)!.errorCode, 'extract_invalid_path');
  }
  // 源不是普通文件。
  fs2.addDir('/root/folder');
  await second.handler.extract('dir-source', '/root/folder', '/root/out');
  assert.equal(second.messages.at(-1)!.errorCode, 'extract_invalid_source');
  // 源文件超过 64 MiB 上限。
  fs2.entries.set('/root/huge.zip', { kind: 'file', data: new Uint8Array(0), permissions: 0o100644 });
  const originalLstat = fs2.lstat.bind(fs2);
  fs2.lstat = async (path: string) => path === '/root/huge.zip'
    ? { flags: 4, permissions: 0o100644, size: 65 * 1024 * 1024 }
    : originalLstat(path);
  await second.handler.extract('huge', '/root/huge.zip', '/root/out');
  assert.equal(second.messages.at(-1)!.errorCode, 'extract_limit');
  // 目标目录本身是符号链接：拒绝穿过。
  fs2.addDir('/root/linkdir');
  fs2.entries.set('/root/linkdir', { kind: 'symlink', data: new Uint8Array(0), permissions: 0o120777 });
  await second.handler.extract('symlink-target', '/root/archive.zip', '/root/linkdir');
  assert.equal(second.messages.at(-1)!.errorCode, 'extract_conflict');
  assert.equal(fs2.mkdirs.some((path) => path.includes('escape')), false);
});
