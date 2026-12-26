import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// 与 Worker 构建一样解析扩展名省略的导入，在内存中测试真实 SFTPHandler。
const result = await build({
  stdin: {
    contents: "export * from './src/backend/sftp-handler.ts'; export { SFTPStatusError, SFTP_OPEN_FLAGS } from './src/ssh/sftp.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SFTPHandler, SFTPStatusError, SFTP_OPEN_FLAGS } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

const UPLOAD_ID = '0123456789abcdef0123456789abcdef';

class FakeClient {
  destination = { size: 5, mtime: 2000, permissions: 0o100640 };
  destinationError: Error | null = null;
  newDestinationExists = false;
  partials = new Map<string, { size: number; mtime?: number; permissions?: number } | Error>();
  content: Uint8Array = new TextEncoder().encode('0123456789');
  attrs: { size?: number | string; mtime?: number; permissions?: number } = { size: 10, mtime: 1234, permissions: 0o100644 };
  readonly opened: Array<{ path: string; flags: number; attrs?: { permissions?: number } }> = [];
  readonly writes: Array<{ offset: number; length: number }> = [];
  readonly renames: Array<[string, string]> = [];
  readonly removed: string[] = [];
  readonly closed: number[] = [];

  async stat(path: string) {
    if (path === '/root/app.ts' || path === '/root/app.sh') {
      if (this.destinationError) throw this.destinationError;
      return this.destination;
    }
    if (path === '/root/new.txt') {
      if (this.newDestinationExists) return this.attrs;
      throw new SFTPStatusError(2, 2, 'No such file');
    }
    return this.attrs;
  }

  async lstat(path: string) {
    if (path === '/root/app.ts' || path === '/root/app.sh') {
      if (this.destinationError) throw this.destinationError;
      return this.destination;
    }
    if (path === '/root/new.txt' && this.newDestinationExists) return this.attrs;
    const partial = this.partials.get(path);
    if (partial instanceof Error) throw partial;
    if (partial) return partial;
    throw new SFTPStatusError(2, 1, 'No such file');
  }

  async openFile(path: string, flags: number, attrs?: { permissions?: number }) {
    this.opened.push({ path, flags, attrs });
    return new Uint8Array([1, 2, 3]);
  }

  async readFile(_handle: Uint8Array, offset: number, length: number) {
    const slice = this.content.subarray(offset, offset + length);
    return slice.length === 0 ? null : slice.slice();
  }

  async writeFile(_handle: Uint8Array, offset: number, data: Uint8Array) {
    this.writes.push({ offset, length: data.length });
  }

  async closeHandle() { this.closed.push(1); }

  async removeFile(path: string) {
    this.removed.push(path);
  }

  async rename(from: string, to: string) {
    this.renames.push([from, to]);
  }

  dispose() { /* no-op */ }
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

const temporary = (path: string) => {
  const index = path.lastIndexOf('/');
  return `${index >= 0 ? path.slice(0, index + 1) : ''}.cf-webssh-upload-${UPLOAD_ID}`;
};

test('覆盖上传续传复用指定临时半文件并从服务端偏移继续', async () => {
  const { client, messages, handler } = setup();
  const uploadPath = temporary('/root/app.ts');
  client.partials.set(uploadPath, { size: 3, permissions: 0o100644 });
  await handler.startUpload('u1', '/root/app.ts', 5, true, 2000, { uploadId: UPLOAD_ID, resume: true });
  assert.equal(messages[0].type, 'sftp_upload_ready');
  assert.equal(messages[0].offset, 3);
  assert.equal(messages[0].maxInFlightChunks, 8);
  assert.equal(client.opened.length, 1);
  assert.equal(client.opened[0].path, uploadPath);
  assert.equal(client.opened[0].flags, SFTP_OPEN_FLAGS.WRITE);
  await handler.uploadChunk(new TextEncoder().encode('45'));
  assert.deepEqual(client.writes, [{ offset: 3, length: 2 }]);
  assert.equal(messages.at(-1)!.loaded, 5);
  await handler.finishUpload('u1');
  assert.deepEqual(client.renames, [[uploadPath, '/root/app.ts']]);
  assert.equal(messages.at(-1)!.type, 'sftp_upload_complete');
  assert.equal(messages.at(-1)!.size, 5);
});

test('继续覆盖上传但半文件不存在时从零开始创建', async () => {
  const { client, messages, handler } = setup();
  await handler.startUpload('u2', '/root/app.ts', 5, true, 2000, { uploadId: UPLOAD_ID, resume: true });
  assert.equal(messages[0].type, 'sftp_upload_ready');
  assert.equal(messages[0].offset, 0);
  assert.equal(client.opened[0].path, temporary('/root/app.ts'));
  assert.equal(
    client.opened[0].flags,
    SFTP_OPEN_FLAGS.WRITE | SFTP_OPEN_FLAGS.CREATE | SFTP_OPEN_FLAGS.TRUNCATE | SFTP_OPEN_FLAGS.EXCLUSIVE,
  );
});

test('续传时目标版本冲突会清理旧的临时半文件且不打开写入', async () => {
  const { client, messages, handler } = setup();
  client.destination = { size: 5, mtime: 3000, permissions: 0o100640 };
  const uploadPath = temporary('/root/app.ts');
  client.partials.set(uploadPath, { size: 3, permissions: 0o100644 });
  await handler.startUpload('u3', '/root/app.ts', 5, true, 2000, { uploadId: UPLOAD_ID, resume: true });
  assert.equal(messages[0].type, 'sftp_error');
  assert.equal(messages[0].conflict, true);
  assert.equal(client.opened.length, 0);
  assert.deepEqual(client.removed, [uploadPath]);
  assert.equal(client.writes.length, 0);
});

test('续传拒绝符号链接或大于声明大小的远端半文件', async () => {
  for (const attrs of [{ size: 3, permissions: 0o120777 }, { size: 6, permissions: 0o100644 }]) {
    const { client, messages, handler } = setup();
    client.partials.set(temporary('/root/app.ts'), attrs);
    await handler.startUpload('u4', '/root/app.ts', 5, true, 2000, { uploadId: UPLOAD_ID, resume: true });
    assert.equal(messages[0].type, 'sftp_error');
    assert.equal(client.opened.length, 0);
    assert.match(messages[0].message, /not a regular file|does not match/);
  }
});

test('非覆盖上传续传只写已存在的普通半文件，完成时不覆盖方式落位', async () => {
  const { client, messages, handler } = setup();
  const uploadPath = temporary('/root/new.txt');
  client.partials.set(uploadPath, { size: 3, permissions: 0o100644 });
  await handler.startUpload('u5', '/root/new.txt', 5, false, undefined, { uploadId: UPLOAD_ID, resume: true });
  assert.equal(messages[0].type, 'sftp_upload_ready');
  assert.equal(messages[0].offset, 3);
  assert.equal(client.opened[0].path, uploadPath);
  assert.equal(client.opened[0].flags, SFTP_OPEN_FLAGS.WRITE);
  await handler.uploadChunk(new TextEncoder().encode('45'));
  await handler.finishUpload('u5');
  assert.deepEqual(client.writes, [{ offset: 3, length: 2 }]);
  assert.deepEqual(client.renames, [[uploadPath, '/root/new.txt']]);
  assert.equal(messages.at(-1)!.type, 'sftp_upload_complete');
  assert.equal(messages.at(-1)!.size, 5);
});

test('非覆盖上传续传但目标半文件不存在时重新独占创建', async () => {
  const { client, messages, handler } = setup();
  await handler.startUpload('u6', '/root/new.txt', 5, false, undefined, { uploadId: UPLOAD_ID, resume: true });
  assert.equal(messages[0].type, 'sftp_upload_ready');
  assert.equal(messages[0].offset, 0);
  assert.equal(client.opened[0].path, temporary('/root/new.txt'));
  assert.equal(
    client.opened[0].flags,
    SFTP_OPEN_FLAGS.WRITE | SFTP_OPEN_FLAGS.CREATE | SFTP_OPEN_FLAGS.TRUNCATE | SFTP_OPEN_FLAGS.EXCLUSIVE,
  );
});

test('非覆盖上传目标已存在时在开始和落位前都拒绝，并清理续传半文件', async () => {
  {
    const { client, messages, handler } = setup();
    client.newDestinationExists = true;
    await handler.startUpload('u8', '/root/new.txt', 5, false, undefined, { uploadId: UPLOAD_ID, resume: false });
    assert.equal(messages[0].type, 'sftp_error');
    assert.equal(messages[0].conflict, true);
    assert.equal(client.opened.length, 0);
    assert.equal(client.removed.length, 0);
  }
  {
    const { client, messages, handler } = setup();
    client.newDestinationExists = true;
    const uploadPath = temporary('/root/new.txt');
    client.partials.set(uploadPath, { size: 3, permissions: 0o100644 });
    await handler.startUpload('u9', '/root/new.txt', 5, false, undefined, { uploadId: UPLOAD_ID, resume: true });
    assert.equal(messages[0].type, 'sftp_error');
    assert.equal(messages[0].conflict, true);
    assert.equal(client.opened.length, 0);
    assert.deepEqual(client.removed, [uploadPath]);
  }
});

test('SFTP 通道断开时 dispose 保留远端半文件供后续续传', async () => {
  const { client, messages, handler } = setup();
  await handler.startUpload('u7', '/root/app.ts', 5, true, 2000, { uploadId: UPLOAD_ID, resume: true });
  await handler.uploadChunk(new TextEncoder().encode('123'));
  handler.dispose();
  assert.equal(client.removed.length, 0);
  assert.equal(messages.at(-1)!.type, 'sftp_upload_progress');
});

test('下载续传从指定偏移读取并回报绝对进度和总大小', async () => {
  const { client, messages, binary, handler } = setup();
  await handler.download('d1', '/root/file.bin', 4, 10, 1234);
  const start = messages[0]!;
  assert.equal(start.type, 'sftp_download_start');
  assert.equal(start.filename, 'file.bin');
  assert.equal(start.offset, 4);
  assert.equal(start.size, 10);
  assert.equal(start.mtime, 1234);
  assert.equal(start.permissions, 0o644);
  assert.equal(client.opened[0].flags, SFTP_OPEN_FLAGS.READ);
  assert.deepEqual(Buffer.concat(binary), Buffer.from('456789'));
  const progress = messages.filter((message) => message.type === 'sftp_download_progress');
  assert.equal(progress.at(-1)!.loaded, 10);
  assert.equal(progress.at(-1)!.total, 10);
  assert.equal(messages.at(-1)!.type, 'sftp_download_done');
  assert.equal(messages.at(-1)!.size, 10);
});

test('下载续传校验文件大小和修改时间，变化时拒绝并返回 conflict', async () => {
  for (const [expectedSize, expectedMtime] of [[9, 1234], [10, 1200]]) {
    const { client, messages, binary, handler } = setup();
    await handler.download('d2', '/root/file.bin', 4, expectedSize, expectedMtime);
    assert.equal(messages[0].type, 'sftp_error');
    assert.equal(messages[0].conflict, true);
    assert.equal(client.opened.length, 0);
    assert.equal(binary.length, 0);
  }
});

test('下载偏移越界或非法时在打开文件前拒绝', async () => {
  for (const offset of [-1, 11, 1.5]) {
    const { client, messages, handler } = setup();
    await handler.download('d3', '/root/file.bin', offset);
    assert.equal(messages[0].type, 'sftp_error');
    assert.equal(client.opened.length, 0);
  }
});

test('下载拒绝目录、符号链接和特殊文件且不打开读取', async () => {
  for (const permissions of [0o040755, 0o120777, 0o020644, 0o010644]) {
    const { client, messages, binary, handler } = setup();
    client.attrs = { size: 10, mtime: 1234, permissions };
    await handler.download('d4', '/root/file.bin', 0);
    assert.equal(messages[0].type, 'sftp_error');
    assert.match(messages[0].message, /not a regular file/);
    assert.equal(client.opened.length, 0);
    assert.equal(binary.length, 0);
  }
});

test('上传新文件使用客户端传来的普通权限位，覆盖写仍保留目标权限', async () => {
  {
    const { client, messages, handler } = setup();
    await handler.startUpload('p1', '/root/new.txt', 5, false, undefined, { permissions: 0o751 });
    assert.equal(messages[0].type, 'sftp_upload_ready');
    assert.equal(client.opened[0].attrs?.permissions, 0o751);
  }
  {
    const { client, messages, handler } = setup();
    client.destination = { size: 5, mtime: 2000, permissions: 0o100640 };
    await handler.startUpload('p2', '/root/app.ts', 5, true, 2000, { permissions: 0o777 });
    assert.equal(messages[0].type, 'sftp_upload_ready');
    assert.equal(client.opened[0].attrs?.permissions, 0o640);
  }
  {
    const { client, messages, handler } = setup();
    client.destination = { size: 5, mtime: 2000, permissions: undefined };
    await handler.startUpload('p3', '/root/app.ts', 5, true, 2000, { permissions: 0o755 });
    assert.equal(messages[0].type, 'sftp_upload_ready');
    assert.equal(client.opened[0].attrs?.permissions, 0o755);
  }
});

test('上传权限位校验为普通模式，拒绝特殊位和非法值', async () => {
  for (const permissions of [-1, 1.5, 0o1000, 0o7777, 0o100000]) {
    const { client, messages, handler } = setup();
    await handler.startUpload('p4', '/root/new.txt', 5, false, undefined, { permissions });
    assert.equal(messages[0].type, 'sftp_error');
    assert.match(messages[0].message, /permissions/);
    assert.equal(client.opened.length, 0);
  }
});

test('覆盖上传拒绝符号链接、目录和特殊文件目标且不创建临时文件', async () => {
  for (const [permissions, pattern] of [
    [0o120777, /symbolic link/],
    [0o040755, /not a regular file/],
    [0o020644, /not a regular file/],
  ] as const) {
    const { client, messages, handler } = setup();
    client.destination = { size: 5, mtime: 2000, permissions };
    await handler.startUpload('p5', '/root/app.ts', 5, true, 2000, { permissions: 0o644 });
    assert.equal(messages[0].type, 'sftp_error');
    assert.match(messages[0].message, pattern);
    assert.equal(client.opened.length, 0);
    assert.equal(client.removed.length, 0);
  }
});
