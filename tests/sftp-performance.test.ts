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

const CHUNK = 64 * 1024;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 50; index++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(`timed out waiting for ${label}`);
}

function setup(client: unknown) {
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
  return { messages, binary, handler };
}

class UploadClient {
  readonly writes: Array<{ offset: number; length: number }> = [];
  readonly gates: Array<ReturnType<typeof deferred<void>>> = [];
  readonly removed: string[] = [];
  readonly renames: Array<[string, string]> = [];
  openedPath = '';
  closed = 0;

  async lstat(_path: string): Promise<never> {
    throw new SFTPStatusError(2, 2, 'No such file');
  }
  async openFile(path: string) {
    this.openedPath = path;
    return new Uint8Array([1]);
  }
  writeFile(_handle: Uint8Array, offset: number, data: Uint8Array): Promise<void> {
    this.writes.push({ offset, length: data.length });
    const gate = deferred<void>();
    this.gates.push(gate);
    return gate.promise;
  }
  async closeHandle() { this.closed++; }
  async removeFile(path: string) { this.removed.push(path); }
  async rename(from: string, to: string) { this.renames.push([from, to]); }
  dispose() { /* no-op */ }
}

test('上传块并发发出 WRITE，并按原始块顺序回报进度', async () => {
  const client = new UploadClient();
  const { messages, handler } = setup(client);
  await handler.startUpload('pipeline', '/root/big.bin', CHUNK * 2, false);
  assert.equal(messages[0].type, 'sftp_upload_ready');
  const first = handler.uploadChunk(new Uint8Array(CHUNK));
  const second = handler.uploadChunk(new Uint8Array(CHUNK));
  // 两个 WRITE 在前一个确认前都已发往 SFTP 客户端，不再逐块等待 RTT。
  assert.deepEqual(client.writes, [
    { offset: 0, length: CHUNK },
    { offset: CHUNK, length: CHUNK },
  ]);
  assert.equal(messages.filter((message) => message.type === 'sftp_upload_progress').length, 0);
  // 后一块先写入完成也不能越过前一块回报，浏览器/CLI 的窗口 ACK 依赖严格顺序。
  client.gates[1].resolve();
  await tick();
  assert.equal(messages.filter((message) => message.type === 'sftp_upload_progress').length, 0);
  client.gates[0].resolve();
  await Promise.all([first, second]);
  const progress = messages.filter((message) => message.type === 'sftp_upload_progress');
  assert.deepEqual(progress.map((message) => message.loaded), [CHUNK, CHUNK * 2]);
  assert.equal(progress.at(-1)!.total, CHUNK * 2);
  await handler.finishUpload('pipeline');
  assert.equal(messages.at(-1)!.type, 'sftp_upload_complete');
  assert.equal(messages.at(-1)!.size, CHUNK * 2);
});

test('上传写入失败时停止后续确认、只报一次错误并清理临时文件', async () => {
  const client = new UploadClient();
  const { messages, handler } = setup(client);
  await handler.startUpload('failure', '/root/big.bin', CHUNK * 2, false);
  const temporary = client.openedPath;
  const first = handler.uploadChunk(new Uint8Array(CHUNK));
  const second = handler.uploadChunk(new Uint8Array(CHUNK));
  client.gates[0].reject(new Error('disk full'));
  await first;
  client.gates[1].resolve();
  await second;
  const errors = messages.filter((message) => message.type === 'sftp_error');
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /disk full/);
  assert.equal(messages.filter((message) => message.type === 'sftp_upload_progress').length, 0);
  assert.deepEqual(client.removed, [temporary]);
  assert.equal(client.renames.length, 0);
});

class DownloadClient {
  readonly content = Uint8Array.from({ length: 200 * 1024 }, (_, index) => index % 251);
  readonly reads: Array<{ offset: number; length: number; gate: ReturnType<typeof deferred<Uint8Array | null>> }> = [];

  async stat() {
    return { flags: 4, permissions: 0o100644, size: this.content.length, mtime: 1234 };
  }
  async openFile() { return new Uint8Array([1]); }
  readFile(_handle: Uint8Array, offset: number, length: number): Promise<Uint8Array | null> {
    const gate = deferred<Uint8Array | null>();
    this.reads.push({ offset, length, gate });
    return gate.promise;
  }
  async closeHandle() { /* no-op */ }
  dispose() { /* no-op */ }
}

test('下载使用有界预读窗口，乱序完成后仍按偏移顺序发送数据与进度', async () => {
  const client = new DownloadClient();
  const { messages, binary, handler } = setup(client);
  const downloading = handler.download('d1', '/root/file.bin');
  await waitFor(() => client.reads.length === 4, 'four pipelined reads');
  assert.deepEqual(client.reads.map((read) => read.offset), [0, 64 * 1024, 128 * 1024, 192 * 1024]);
  assert.deepEqual(client.reads.map((read) => read.length), [64 * 1024, 64 * 1024, 64 * 1024, 8 * 1024]);
  for (const index of [3, 2, 1]) {
    const read = client.reads[index];
    read.gate.resolve(client.content.slice(read.offset, read.offset + read.length));
  }
  await tick();
  assert.equal(binary.length, 0, 'later chunks must not overtake the first chunk');
  const first = client.reads[0];
  first.gate.resolve(client.content.slice(first.offset, first.offset + first.length));
  await downloading;
  assert.deepEqual(binary, [...Array(4)].map((_, index) => {
    const offset = index * 64 * 1024;
    return client.content.slice(offset, Math.min(client.content.length, offset + 64 * 1024));
  }));
  const progress = messages.filter((message) => message.type === 'sftp_download_progress');
  assert.deepEqual(progress.map((message) => message.loaded), [65536, 131072, 196608, 204800]);
  assert.equal(messages.at(-1)!.type, 'sftp_download_done');
  assert.equal(messages.at(-1)!.size, 204800);
});

class RmtreeClient {
  readonly removed: string[] = [];
  readonly gates = new Map<string, ReturnType<typeof deferred<void>>>();
  readonly rmdirs: string[] = [];
  readonly directories: Record<string, Array<Record<string, unknown>>> = {
    '/root/dir': ['f1', 'f2', 'f3', 'f4', 'sub'].map((filename) => ({
      filename, longname: '',
      attrs: { flags: 4, permissions: filename === 'sub' ? 0o040755 : 0o100644 },
    })),
    '/root/dir/sub': [{ filename: 'nested', longname: '', attrs: { flags: 4, permissions: 0o100644 } }],
  };

  async lstat(path: string) {
    return path === '/root/dir' || path === '/root/dir/sub'
      ? { flags: 4, permissions: 0o040755 }
      : { flags: 4, permissions: 0o100644 };
  }
  async realpath() { return '/root/dir'; }
  async openDir(path: string) { return new TextEncoder().encode(path); }
  async readDir(handle: Uint8Array) {
    const path = new TextDecoder().decode(handle);
    const batch = this.directories[path] ?? [];
    delete this.directories[path];
    return batch.length > 0 ? batch : null;
  }
  async closeHandle() { /* no-op */ }
  removeFile(path: string): Promise<void> {
    this.removed.push(path);
    const gate = deferred<void>();
    this.gates.set(path, gate);
    return gate.promise;
  }
  async rmdir(path: string) { this.rmdirs.push(path); }
  dispose() { /* no-op */ }
}

test('递归删除并发移除同级文件，但子目录先于父目录移除', async () => {
  const client = new RmtreeClient();
  const { messages, handler } = setup(client);
  const deleting = handler.rmtree('r1', '/root/dir');
  await waitFor(() => client.removed.length === 5, 'all sibling files to start');
  assert.deepEqual(client.rmdirs, [], 'directories wait until files finish');
  for (const gate of client.gates.values()) gate.resolve();
  await deleting;
  assert.deepEqual(client.rmdirs, ['/root/dir/sub', '/root/dir']);
  assert.equal(messages.at(-1)!.type, 'sftp_rmtree_result');
  assert.equal(messages.at(-1)!.deleted, 6);
});
