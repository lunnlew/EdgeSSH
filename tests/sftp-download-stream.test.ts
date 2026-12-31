import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const result = await build({
  stdin: {
    contents: "export * from './src/backend/sftp-handler.ts'; export { SFTPStatusError } from './src/ssh/sftp.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SFTPHandler, SFTPStatusError } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

type Attrs = { size: number; mtime: number; permissions: number };
type DirEntry = { filename: string; attrs: Attrs };

class FakeClient {
  readonly files = new Map<string, Buffer>();
  readonly dirs = new Map<string, DirEntry[]>();
  readonly attrs = new Map<string, Attrs>();
  readonly opened: string[] = [];
  readonly closed: number[] = [];
  readonly dirClosed: number[] = [];
  maxData = Infinity;
  errorAtOffset = -1;

  async stat(path: string): Promise<Attrs> {
    const attrs = this.attrs.get(path);
    if (!attrs) throw new SFTPStatusError(2, 2, 'No such file');
    return attrs;
  }

  async lstat(path: string): Promise<Attrs> {
    return this.stat(path);
  }

  async openFile(path: string): Promise<Uint8Array> {
    if (!this.files.has(path)) throw new SFTPStatusError(2, 2, 'No such file');
    this.opened.push(path);
    return new TextEncoder().encode(path);
  }

  async readFile(handle: Uint8Array, offset: number, length: number): Promise<Uint8Array | null> {
    const path = new TextDecoder().decode(handle);
    if (this.errorAtOffset >= 0 && offset >= this.errorAtOffset) throw new Error('SFTP read failed');
    const content = this.files.get(path)!;
    if (offset >= content.length) return null;
    const available = Math.max(1, Math.min(this.maxData, content.length - offset));
    return content.subarray(offset, offset + Math.min(length, available)).slice();
  }

  async openDir(path: string): Promise<Uint8Array> {
    if (!this.dirs.has(path)) throw new SFTPStatusError(2, 2, 'No such file');
    return new TextEncoder().encode(`dir:${path}`);
  }

  async readDir(handle: Uint8Array): Promise<DirEntry[] | null> {
    const path = new TextDecoder().decode(handle).slice(4);
    const entries = this.dirs.get(path);
    if (!entries) return null;
    this.dirs.delete(path);
    return entries;
  }

  async closeHandle(handle: Uint8Array): Promise<void> {
    const text = new TextDecoder().decode(handle);
    if (text.startsWith('dir:')) this.dirClosed.push(1);
    else this.closed.push(1);
  }

  dispose() { /* no-op */ }
}

function addFile(client: FakeClient, path: string, content: string | Buffer, mtime = 1_790_100_000) {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
  client.files.set(path, data);
  client.attrs.set(path, { size: data.length, mtime, permissions: 0o100644 });
}

function addDir(client: FakeClient, path: string, children: DirEntry[] = [], mtime = 1_790_100_000) {
  client.dirs.set(path, children);
  client.attrs.set(path, { size: 0, mtime, permissions: 0o040755 });
}

function setup() {
  const client = new FakeClient();
  const messages: Array<Record<string, any>> = [];
  const binary: Uint8Array[] = [];
  const handler = new SFTPHandler(
    {} as any,
    async () => { /* channel data unused */ },
    (message: Record<string, any>) => messages.push(message),
    (data: Uint8Array) => binary.push(data),
  );
  (handler as any).client = client;
  (handler as any).ready = true;
  return { client, messages, binary, handler };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

function parseCentralNames(buf: Buffer): string[] {
  const end = buf.length - 22;
  assert.equal(buf.readUInt32LE(end), 0x06054b50);
  const count = buf.readUInt16LE(end + 8);
  let offset = buf.readUInt32LE(end + 16);
  const names: string[] = [];
  for (let index = 0; index < count; index++) {
    assert.equal(buf.readUInt32LE(offset), 0x02014b50);
    const nameLength = buf.readUInt16LE(offset + 28);
    names.push(buf.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'));
    offset += 46 + nameLength;
  }
  return names;
}

test('openDownloadStream 以 HTTP 流输出单文件并同步进度事件', async () => {
  const { client, messages, binary, handler } = setup();
  const content = Buffer.from('hello files\n'.repeat(20000));
  addFile(client, '/root/app.log', content, 1_790_100_000);
  const download = await handler.openDownloadStream('req-file', '/root/app.log');
  assert.equal(download.filename, 'app.log');
  assert.equal(download.size, content.length);
  assert.equal(download.mtime, 1_790_100_000);
  assert.equal(messages[0].type, 'sftp_download_start');
  assert.equal(messages[0].filename, 'app.log');
  assert.equal(messages[0].offset, 0);
  assert.equal(messages[0].size, content.length);

  const data = await readAll(download.stream);
  assert.deepEqual(data, content);
  assert.equal(binary.length, 0);
  const progress = messages.filter((message) => message.type === 'sftp_download_progress');
  assert.ok(progress.length >= 2);
  assert.ok(progress.every((message) => message.total === content.length));
  assert.equal(progress.at(-1)!.loaded, content.length);
  assert.equal(messages.at(-1)!.type, 'sftp_download_done');
  assert.equal(messages.at(-1)!.filename, 'app.log');
  assert.equal(messages.at(-1)!.size, content.length);
  assert.equal(client.closed.length, 1);
  assert.equal((handler as any).downloads.current, null);
});

test('openDownloadStream 拒绝超限文件与目录并发送 sftp_error', async () => {
  const { client, messages, handler } = setup();
  const limit = 2 * 1024 * 1024 * 1024;
  client.attrs.set('/root/huge.bin', { size: limit + 1, mtime: 1, permissions: 0o100644 });
  await assert.rejects(handler.openDownloadStream('req-big', '/root/huge.bin'), /2 GiB/);
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.equal(messages.at(-1)!.operation, 'download');
  assert.equal((handler as any).downloads.current, null);

  addDir(client, '/root/dir');
  await assert.rejects(handler.openDownloadStream('req-dir', '/root/dir'), /not a regular file/);
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.equal((handler as any).downloads.current, null);
});

test('单文件下载允许 2 GiB 边界并按偏移续传，超过边界在打开前拒绝', async () => {
  const { client, messages, handler } = setup();
  const limit = 2 * 1024 * 1024 * 1024;
  client.files.set('/root/limit.bin', Buffer.alloc(0));
  client.attrs.set('/root/limit.bin', { size: limit, mtime: 1_790_100_000, permissions: 0o100644 });
  const stream = await handler.openDownloadStream('req-limit', '/root/limit.bin');
  assert.equal(stream.size, limit);
  assert.equal(messages[0].type, 'sftp_download_start');
  assert.equal(messages[0].size, limit);
  handler.cancelDownload('req-limit');
  await assert.rejects(readAll(stream.stream));
  assert.equal((handler as any).downloads.current, null);

  const openedBefore = client.opened.length;
  await handler.download('req-offset', '/root/limit.bin', limit, limit, 1_790_100_000);
  const start = messages.find((message) => message.type === 'sftp_download_start' && message.requestId === 'req-offset');
  assert.equal(start.offset, limit);
  assert.equal(start.size, limit);
  assert.equal(messages.at(-1)!.type, 'sftp_download_done');
  assert.equal(messages.at(-1)!.size, limit);

  client.attrs.set('/root/over.bin', { size: limit + 1, mtime: 1, permissions: 0o100644 });
  await handler.download('req-over', '/root/over.bin', 0);
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.match(messages.at(-1)!.message, /2 GiB/);
  assert.equal(client.opened.length, openedBefore + 1);
});

test('openDownloadStream 超时后释放句柄、回报错误并清理并发占用', async () => {
  const { client, messages, handler } = setup();
  addFile(client, '/root/slow.bin', 'slow');
  (handler as any).downloads.maxDurationMs = 25;
  client.readFile = () => new Promise<Uint8Array | null>(() => {});
  const download = await handler.openDownloadStream('req-timeout', '/root/slow.bin');
  await assert.rejects(readAll(download.stream), /maximum duration/);
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.equal(messages.at(-1)!.requestId, 'req-timeout');
  assert.equal(messages.at(-1)!.operation, 'download');
  assert.match(messages.at(-1)!.message, /maximum duration/);
  assert.equal((handler as any).downloads.current, null);
  assert.equal(client.closed.length, 1);
});

test('openDownloadStream 取消后释放句柄并通知取消', async () => {
  const { client, messages, handler } = setup();
  addFile(client, '/root/a.txt', 'abcdef');
  const download = await handler.openDownloadStream('req-cancel', '/root/a.txt');
  handler.cancelDownload('req-cancel');
  await assert.rejects(readAll(download.stream));
  assert.equal(client.closed.length, 1);
  assert.equal((handler as any).downloads.current, null);
  assert.equal(messages.at(-1)!.type, 'sftp_download_cancelled');
  assert.equal(messages.at(-1)!.requestId, 'req-cancel');
});

test('openDownloadStream 读取失败时向流与 WebSocket 报告错误', async () => {
  const { client, messages, handler } = setup();
  addFile(client, '/root/a.txt', 'a'.repeat(200_000));
  client.maxData = 32 * 1024;
  client.errorAtOffset = 64 * 1024;
  const download = await handler.openDownloadStream('req-fail', '/root/a.txt');
  await assert.rejects(readAll(download.stream), /SFTP read failed/);
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.equal(messages.at(-1)!.operation, 'download');
  assert.equal(client.closed.length, 1);
  assert.equal((handler as any).downloads.current, null);
});

test('openFolderDownloadStream 在服务端递归打包流式 ZIP 并跳过符号链接', async () => {
  const { client, messages, binary, handler } = setup();
  addFile(client, '/root/dir/b.txt', 'bbb', 1_790_100_000);
  addFile(client, '/root/dir/sub/a.bin', Buffer.from([0, 1, 2, 3]), 1_790_100_000);
  addDir(client, '/root/dir/sub', [
    { filename: '.', attrs: { size: 0, mtime: 1, permissions: 0o040755 } },
    { filename: '..', attrs: { size: 0, mtime: 1, permissions: 0o040755 } },
    { filename: 'a.bin', attrs: client.attrs.get('/root/dir/sub/a.bin')! },
    { filename: 'link', attrs: { size: 3, mtime: 1, permissions: 0o120777 } },
  ]);
  addDir(client, '/root/dir/empty', []);
  addDir(client, '/root/dir', [
    { filename: 'sub', attrs: client.attrs.get('/root/dir/sub')! },
    { filename: 'b.txt', attrs: client.attrs.get('/root/dir/b.txt')! },
    { filename: 'empty', attrs: client.attrs.get('/root/dir/empty')! },
    { filename: 'link', attrs: { size: 3, mtime: 1, permissions: 0o120777 } },
  ]);

  const download = await handler.openFolderDownloadStream('req-folder', '/root/dir/');
  assert.equal(download.filename, 'dir.zip');
  assert.equal(download.size, messages[0].size);
  assert.equal(messages[0].type, 'sftp_download_start');
  assert.equal(messages[0].filename, 'dir.zip');
  const data = await readAll(download.stream);
  assert.equal(data.length, download.size);
  assert.deepEqual(parseCentralNames(data), [
    'dir/', 'dir/empty/', 'dir/sub/', 'dir/b.txt', 'dir/sub/a.bin',
  ]);
  assert.ok(data.includes(Buffer.from('bbb')));
  assert.ok(data.includes(Buffer.from([0, 1, 2, 3])));
  assert.equal(binary.length, 0);
  assert.equal(client.closed.length, 2);
  assert.equal(client.dirClosed.length, 3);
  const progress = messages.filter((message) => message.type === 'sftp_download_progress');
  assert.equal(progress.at(-1)!.loaded, download.size);
  assert.equal(progress.at(-1)!.total, download.size);
  assert.equal(messages.at(-1)!.type, 'sftp_download_done');
  assert.equal(messages.at(-1)!.size, download.size);
  assert.equal((handler as any).downloads.current, null);
});

test('openFolderDownloadStream 拒绝非目录、符号链接根和超限目录', async () => {
  const { client, messages, handler } = setup();
  addFile(client, '/root/a.txt', 'a');
  await assert.rejects(handler.openFolderDownloadStream('req-f1', '/root/a.txt'), /requires a directory/);
  assert.equal(messages.at(-1)!.type, 'sftp_error');

  client.attrs.set('/root/link', { size: 0, mtime: 1, permissions: 0o120777 });
  await assert.rejects(handler.openFolderDownloadStream('req-f2', '/root/link'), /requires a directory/);

  addFile(client, '/root/big/big.bin', Buffer.alloc(64 * 1024 * 1024 + 1));
  addDir(client, '/root/big', [
    { filename: 'big.bin', attrs: client.attrs.get('/root/big/big.bin')! },
  ]);
  await assert.rejects(handler.openFolderDownloadStream('req-f3', '/root/big'), /larger than 64 MiB/);
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.equal((handler as any).downloads.current, null);
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 按 ZIP 规范解析并校验 store 模式归档：局部头、数据描述符、CRC32、中央目录与 EOCD。 */
function readZip(buf: Buffer) {
  const eocd = buf.length - 22;
  assert.equal(buf.readUInt32LE(eocd), 0x06054b50);
  const count = buf.readUInt16LE(eocd + 8);
  assert.equal(buf.readUInt16LE(eocd + 10), count);
  const centralSize = buf.readUInt32LE(eocd + 12);
  const centralOffset = buf.readUInt32LE(eocd + 16);
  assert.equal(centralOffset + centralSize, eocd);
  const entries = new Map<string, { content: Buffer; directory: boolean; flags: number }>();
  let offset = centralOffset;
  for (let index = 0; index < count; index++) {
    assert.equal(buf.readUInt32LE(offset), 0x02014b50);
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const crc = buf.readUInt32LE(offset + 16);
    const compressed = buf.readUInt32LE(offset + 20);
    const size = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    assert.equal(method, 0);
    assert.equal(compressed, size);
    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50);
    const localFlags = buf.readUInt16LE(localOffset + 6);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    assert.equal(buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString('utf8'), name);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const directory = name.endsWith('/');
    let content = Buffer.alloc(0);
    if (directory) {
      assert.equal(size, 0);
      assert.equal(crc, 0);
      assert.equal(flags & 0x0800, 0x0800);
    } else {
      assert.equal(localFlags & 0x08, 0x08);
      assert.equal(flags & 0x0808, 0x0808);
      content = buf.subarray(dataStart, dataStart + size);
      assert.equal(content.length, size);
      assert.equal(crc32(content), crc);
      assert.equal(buf.readUInt32LE(dataStart + size), 0x08074b50);
      assert.equal(buf.readUInt32LE(dataStart + size + 4), crc);
      assert.equal(buf.readUInt32LE(dataStart + size + 8), size);
      assert.equal(buf.readUInt32LE(dataStart + size + 12), size);
    }
    entries.set(name, { content, directory, flags });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(offset, centralOffset + centralSize);
  return entries;
}

test('openFolderExport 流式生成可解压的 store 模式 ZIP 并回报进度', async () => {
  const { client, messages, binary, handler } = setup();
  addFile(client, '/root/dir/b.txt', 'bbb', 1_790_100_000);
  addFile(client, '/root/dir/sub/a.bin', Buffer.from([0, 1, 2, 3]), 1_790_100_000);
  addFile(client, '/root/dir/中文.txt', Buffer.from('你好', 'utf8'), 1_790_100_000);
  addDir(client, '/root/dir/sub', [
    { filename: '.', attrs: { size: 0, mtime: 1, permissions: 0o040755 } },
    { filename: '..', attrs: { size: 0, mtime: 1, permissions: 0o040755 } },
    { filename: 'a.bin', attrs: client.attrs.get('/root/dir/sub/a.bin')! },
    { filename: 'link', attrs: { size: 3, mtime: 1, permissions: 0o120777 } },
  ]);
  addDir(client, '/root/dir/empty', []);
  addDir(client, '/root/dir', [
    { filename: 'sub', attrs: client.attrs.get('/root/dir/sub')! },
    { filename: 'b.txt', attrs: client.attrs.get('/root/dir/b.txt')! },
    { filename: 'empty', attrs: client.attrs.get('/root/dir/empty')! },
    { filename: '中文.txt', attrs: client.attrs.get('/root/dir/中文.txt')! },
    { filename: 'link', attrs: { size: 3, mtime: 1, permissions: 0o120777 } },
  ]);

  const progress: Array<{ bytes: number; files: number }> = [];
  const stream = await handler.openFolderExport('/root/dir/', {
    maxBytes: 1024 * 1024,
    maxFiles: 100,
    onProgress: (bytes, files) => progress.push({ bytes, files }),
  });
  assert.equal(stream.filename, 'dir.zip');
  assert.equal(stream.rootName, 'dir');
  assert.equal(stream.fileCount, 3);
  assert.equal(stream.totalBytes, 3 + 4 + 6);
  const data = await (async () => {
    const parts: Uint8Array[] = [];
    for await (const chunk of stream.chunks) parts.push(chunk);
    return Buffer.concat(parts.map((chunk) => Buffer.from(chunk)));
  })();
  assert.equal(data.length, stream.size);
  const entries = readZip(data);
  assert.deepEqual([...entries.keys()], [
    'dir/', 'dir/empty/', 'dir/sub/', 'dir/b.txt', 'dir/sub/a.bin', 'dir/中文.txt',
  ]);
  assert.equal(entries.get('dir/')!.directory, true);
  assert.equal(entries.get('dir/empty/')!.directory, true);
  assert.equal(entries.get('dir/sub/')!.directory, true);
  assert.equal(entries.get('dir/b.txt')!.content.toString('utf8'), 'bbb');
  assert.deepEqual([...entries.get('dir/sub/a.bin')!.content], [0, 1, 2, 3]);
  assert.equal(entries.get('dir/中文.txt')!.content.toString('utf8'), '你好');
  assert.equal(entries.get('dir/中文.txt')!.flags & 0x0800, 0x0800);
  assert.equal(messages.length, 0);
  assert.equal(binary.length, 0);
  assert.equal(client.closed.length, 3);
  assert.equal(client.dirClosed.length, 3);
  assert.ok(progress.length > 0);
  assert.equal(progress.at(-1)!.bytes, stream.size);
  assert.equal(progress.at(-1)!.files, 3);
});

test('openFolderExport 支持超过 64 MiB 的目录流式导出且总长度精确', async () => {
  const { client, handler } = setup();
  const size = 64 * 1024 * 1024 + 123;
  addFile(client, '/root/big/huge.bin', Buffer.alloc(0));
  client.attrs.set('/root/big/huge.bin', { size, mtime: 1_790_100_000, permissions: 0o100644 });
  client.readFile = async (handle: Uint8Array, offset: number, length: number) => {
    const path = new TextDecoder().decode(handle);
    if (path !== '/root/big/huge.bin') return null;
    if (offset >= size) return null;
    const remaining = Math.min(length, size - offset);
    const chunk = new Uint8Array(remaining);
    chunk.fill(0x5a, 0, Math.min(remaining, 4));
    return chunk;
  };
  addDir(client, '/root/big', [
    { filename: 'huge.bin', attrs: client.attrs.get('/root/big/huge.bin')! },
  ]);
  const progress: number[] = [];
  const stream = await handler.openFolderExport('/root/big', {
    maxBytes: 128 * 1024 * 1024,
    maxFiles: 10,
    onProgress: (bytes) => progress.push(bytes),
  });
  assert.equal(stream.rootName, 'big');
  assert.equal(stream.fileCount, 1);
  assert.equal(stream.totalBytes, size);
  assert.ok(stream.size > 64 * 1024 * 1024);
  let total = 0;
  let chunks = 0;
  let tail = Buffer.alloc(0);
  for await (const chunk of stream.chunks) {
    total += chunk.length;
    chunks++;
    tail = Buffer.concat([tail, Buffer.from(chunk)]);
    if (tail.length > 256) tail = tail.subarray(tail.length - 256);
  }
  assert.equal(total, stream.size);
  assert.ok(chunks > 1000);
  assert.equal(progress.at(-1), stream.size);
  assert.equal(tail.readUInt32LE(tail.length - 22), 0x06054b50);
  assert.ok(tail.includes(Buffer.from('big/huge.bin')));
});

test('openFolderExport 按任务上限拒绝超限目录、非目录与取消信号', async () => {
  const { client, handler } = setup();
  addFile(client, '/root/dir/a.bin', Buffer.alloc(2048, 1));
  addFile(client, '/root/dir/b.bin', Buffer.alloc(2048, 2));
  addDir(client, '/root/dir/deep', []);
  const seedDirs = () => {
    addDir(client, '/root/dir/deep', []);
    addDir(client, '/root/dir', [
      { filename: 'a.bin', attrs: client.attrs.get('/root/dir/a.bin')! },
      { filename: 'b.bin', attrs: client.attrs.get('/root/dir/b.bin')! },
      { filename: 'deep', attrs: client.attrs.get('/root/dir/deep')! },
    ]);
  };
  seedDirs();
  addFile(client, '/root/single.txt', 'x');

  await assert.rejects(
    handler.openFolderExport('/root/dir', { maxBytes: 1024, maxFiles: 10 }),
    /larger than 1 KiB; it cannot be exported as a ZIP/,
  );
  seedDirs();
  await assert.rejects(
    handler.openFolderExport('/root/dir', { maxBytes: 3072, maxFiles: 10 }),
    /exceeds the 3 KiB export limit/,
  );
  seedDirs();
  await assert.rejects(
    handler.openFolderExport('/root/dir', { maxBytes: 1024 * 1024, maxFiles: 2 }),
    /more than 2 entries/,
  );
  seedDirs();
  await assert.rejects(
    handler.openFolderExport('/root/dir', { maxBytes: 1024 * 1024, maxFiles: 10, maxDepth: 0 }),
    /deeper than 0 levels/,
  );
  await assert.rejects(
    handler.openFolderExport('/root/single.txt', { maxBytes: 1024 * 1024, maxFiles: 10 }),
    /requires a directory/,
  );

  seedDirs();
  let active = true;
  const stream = await handler.openFolderExport('/root/dir', {
    maxBytes: 1024 * 1024,
    maxFiles: 10,
    assertActive: () => { if (!active) throw new Error('export cancelled'); },
  });
  await stream.chunks.next();
  active = false;
  await assert.rejects(async () => {
    for await (const _chunk of stream.chunks) { /* drain */ }
  }, /export cancelled/);

  (handler as any).ready = false;
  await assert.rejects(handler.openFolderExport('/root/dir', { maxBytes: 1024, maxFiles: 10 }));
});

test('openFolderDownloadStream 取消后停止遍历并通知取消', async () => {
  const { client, messages, handler } = setup();
  addFile(client, '/root/dir/a.txt', 'aaaa');
  addFile(client, '/root/dir/b.txt', 'bbbb');
  addDir(client, '/root/dir', [
    { filename: 'a.txt', attrs: client.attrs.get('/root/dir/a.txt')! },
    { filename: 'b.txt', attrs: client.attrs.get('/root/dir/b.txt')! },
  ]);
  const download = await handler.openFolderDownloadStream('req-fc', '/root/dir');
  handler.cancelDownload('req-fc');
  await assert.rejects(readAll(download.stream));
  assert.equal(messages.at(-1)!.type, 'sftp_download_cancelled');
  assert.equal(messages.at(-1)!.requestId, 'req-fc');
  assert.equal(client.closed.length, 0);
  assert.equal((handler as any).downloads.current, null);
});
