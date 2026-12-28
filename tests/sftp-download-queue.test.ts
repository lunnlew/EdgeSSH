import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const result = await build({
  stdin: {
    contents: "export * from './src/backend/sftp-handler.ts'; export { SFTPStatusError } from './src/ssh/sftp.ts'; export { MAX_QUEUED_DOWNLOADS } from './src/backend/sftp-limits.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SFTPHandler, SFTPStatusError, MAX_QUEUED_DOWNLOADS } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

type Attrs = { size: number; mtime: number; permissions: number };

class FakeClient {
  readonly files = new Map<string, Buffer>();
  readonly attrs = new Map<string, Attrs>();
  readonly opened: string[] = [];
  readonly closed: number[] = [];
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

  async closeHandle(): Promise<void> {
    this.closed.push(1);
  }

  dispose(): void { /* no-op */ }
}

function addFile(client: FakeClient, path: string, content: string | Buffer, mtime = 1_790_100_000): void {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
  client.files.set(path, data);
  client.attrs.set(path, { size: data.length, mtime, permissions: 0o100644 });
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

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test('下载队列按入队顺序串行执行并广播排队位置与激活状态', async () => {
  assert.equal(MAX_QUEUED_DOWNLOADS, 3);
  const { client, messages, handler } = setup();
  addFile(client, '/root/a.txt', 'alpha');
  addFile(client, '/root/b.txt', 'bravo');
  addFile(client, '/root/c.txt', 'charlie');

  const first = await handler.openDownloadStream('q1', '/root/a.txt');
  const secondPromise = handler.openDownloadStream('q2', '/root/b.txt');
  const thirdPromise = handler.openDownloadStream('q3', '/root/c.txt');
  await tick();

  // 活跃任务立即开始，不产生排队事件；后两个任务按 FIFO 排队并收到位置更新。
  assert.equal(messages.filter((message) => message.type === 'sftp_download_active').length, 0);
  assert.deepEqual(
    messages.filter((message) => message.type === 'sftp_download_queued')
      .map((message) => [message.requestId, message.position, message.queueLength]),
    [['q2', 1, 1], ['q2', 1, 2], ['q3', 2, 2]],
  );
  assert.equal((handler as any).downloads.queuedCount, 2);

  assert.equal((await readAll(first.stream)).toString(), 'alpha');
  const second = await secondPromise;
  assert.ok(messages.some((message) => message.type === 'sftp_download_active' && message.requestId === 'q2'));
  assert.equal((await readAll(second.stream)).toString(), 'bravo');
  const third = await thirdPromise;
  assert.equal((await readAll(third.stream)).toString(), 'charlie');

  const active = messages.filter((message) => message.type === 'sftp_download_active').map((message) => message.requestId);
  assert.deepEqual(active, ['q2', 'q3']);
  // 每个请求的 active 一定早于其 download_start。
  for (const requestId of ['q2', 'q3']) {
    const activeIndex = messages.findIndex((message) => message.type === 'sftp_download_active' && message.requestId === requestId);
    const startIndex = messages.findIndex((message) => message.type === 'sftp_download_start' && message.requestId === requestId);
    assert.ok(activeIndex >= 0 && startIndex > activeIndex);
  }
  assert.deepEqual(client.opened, ['/root/a.txt', '/root/b.txt', '/root/c.txt']);
  assert.equal(messages.filter((message) => message.type === 'sftp_download_done').length, 3);
  assert.equal((handler as any).downloads.current, null);
  assert.equal((handler as any).downloads.queuedCount, 0);
});

test('排队数量达到上限时明确拒绝新下载而不是无界堆积', async () => {
  const { client, messages, handler } = setup();
  for (const [name, content] of [['a', 'a'], ['b', 'b'], ['c', 'c'], ['d', 'd'], ['e', 'e']]) {
    addFile(client, `/root/${name}.txt`, content);
  }
  const first = await handler.openDownloadStream('q1', '/root/a.txt');
  const queued = [
    handler.openDownloadStream('q2', '/root/b.txt'),
    handler.openDownloadStream('q3', '/root/c.txt'),
    handler.openDownloadStream('q4', '/root/d.txt'),
  ];
  await tick();
  assert.equal((handler as any).downloads.queuedCount, MAX_QUEUED_DOWNLOADS);
  await assert.rejects(handler.openDownloadStream('q5', '/root/e.txt'), /queue is full/i);
  const errors = messages.filter((message) => message.type === 'sftp_error' && message.requestId === 'q5');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].operation, 'download');
  assert.match(errors[0].message, /queue is full/i);
  assert.equal((handler as any).downloads.queuedCount, MAX_QUEUED_DOWNLOADS);
  assert.ok(!client.opened.includes('/root/e.txt'));

  // 清空队列，确保被接受的任务都能按顺序完成。
  assert.equal((await readAll(first.stream)).toString(), 'a');
  const contents: string[] = [];
  for (const pending of queued) {
    const download = await pending;
    contents.push((await readAll(download.stream)).toString());
  }
  assert.deepEqual(contents, ['b', 'c', 'd']);
  assert.equal((handler as any).downloads.current, null);
});

test('取消排队中的下载会移出队列、立即通知并前移后续任务位置', async () => {
  const { client, messages, handler } = setup();
  addFile(client, '/root/a.txt', 'a');
  addFile(client, '/root/b.txt', 'b');
  addFile(client, '/root/c.txt', 'c');

  const first = await handler.openDownloadStream('q1', '/root/a.txt');
  const secondPromise = handler.openDownloadStream('q2', '/root/b.txt');
  const thirdPromise = handler.openDownloadStream('q3', '/root/c.txt');
  await tick();
  handler.cancelDownload('q2');
  await assert.rejects(secondPromise, /Download cancelled/);
  assert.equal(messages.filter((message) => message.type === 'sftp_download_cancelled' && message.requestId === 'q2').length, 1);
  assert.equal(messages.filter((message) => message.type === 'sftp_error' && message.requestId === 'q2').length, 0);
  const lastQueued = messages.filter((message) => message.type === 'sftp_download_queued' && message.requestId === 'q3').at(-1)!;
  assert.equal(lastQueued.position, 1);
  assert.equal(lastQueued.queueLength, 1);

  assert.equal((await readAll(first.stream)).toString(), 'a');
  const third = await thirdPromise;
  assert.equal((await readAll(third.stream)).toString(), 'c');
  assert.ok(!client.opened.includes('/root/b.txt'));
  assert.equal(messages.filter((message) => message.type === 'sftp_download_done' && message.requestId === 'q3').length, 1);
  assert.equal((handler as any).downloads.queuedCount, 0);
});

test('取消活跃下载后自动推进排队中的下一个任务', async () => {
  const { client, messages, handler } = setup();
  addFile(client, '/root/a.txt', 'aaaa');
  addFile(client, '/root/b.txt', 'bbbb');

  const first = await handler.openDownloadStream('q1', '/root/a.txt');
  const secondPromise = handler.openDownloadStream('q2', '/root/b.txt');
  await tick();
  handler.cancelDownload('q1');
  await assert.rejects(readAll(first.stream), /cancelled/i);
  assert.equal(messages.filter((message) => message.type === 'sftp_download_cancelled' && message.requestId === 'q1').length, 1);
  const second = await secondPromise;
  assert.equal((await readAll(second.stream)).toString(), 'bbbb');
  assert.ok(messages.some((message) => message.type === 'sftp_download_active' && message.requestId === 'q2'));
  assert.ok(messages.some((message) => message.type === 'sftp_download_done' && message.requestId === 'q2'));
  assert.equal(messages.filter((message) => message.type === 'sftp_error').length, 0);
  assert.equal(client.closed.length, 2);
  assert.equal((handler as any).downloads.current, null);
});

test('活跃下载失败后自动推进排队中的下一个任务', async () => {
  const { client, messages, handler } = setup();
  addFile(client, '/root/a.txt', 'a'.repeat(200_000));
  addFile(client, '/root/b.txt', 'bravo');
  client.maxData = 32 * 1024;
  client.errorAtOffset = 64 * 1024;

  const first = await handler.openDownloadStream('q1', '/root/a.txt');
  const secondPromise = handler.openDownloadStream('q2', '/root/b.txt');
  await tick();
  await assert.rejects(readAll(first.stream), /SFTP read failed/);
  const errors = messages.filter((message) => message.type === 'sftp_error' && message.requestId === 'q1');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].operation, 'download');

  const second = await secondPromise;
  assert.equal((await readAll(second.stream)).toString(), 'bravo');
  assert.ok(messages.some((message) => message.type === 'sftp_download_done' && message.requestId === 'q2'));
  assert.equal((handler as any).downloads.current, null);
  assert.equal((handler as any).downloads.queuedCount, 0);
});

test('CLI 下载与在线文本读取走同一有界队列并保持既有协议', async () => {
  const { client, messages, binary, handler } = setup();
  addFile(client, '/root/a.txt', 'active');
  addFile(client, '/root/b.txt', 'cli-bytes');
  addFile(client, '/root/c.txt', 'text-bytes');

  const first = await handler.openDownloadStream('q1', '/root/a.txt');
  const cli = handler.download('cli', '/root/b.txt', 0);
  const text = handler.readText('r1', '/root/c.txt');
  await tick();
  assert.deepEqual(
    messages.filter((message) => message.type === 'sftp_download_queued' && (message.requestId === 'cli' || message.requestId === 'r1'))
      .at(-1)!,
    { type: 'sftp_download_queued', requestId: 'r1', position: 2, queueLength: 2 },
  );
  // 活跃任务完成前，CLI 下载与服务端文本读取都不会提前打开远端文件。
  assert.deepEqual(client.opened, ['/root/a.txt']);

  assert.equal((await readAll(first.stream)).toString(), 'active');
  await cli;
  await text;
  assert.deepEqual(client.opened, ['/root/a.txt', '/root/b.txt', '/root/c.txt']);
  const cliStart = messages.find((message) => message.type === 'sftp_download_start' && message.requestId === 'cli');
  assert.equal(cliStart?.filename, 'b.txt');
  const cliDone = messages.find((message) => message.type === 'sftp_download_done' && message.requestId === 'cli');
  assert.equal(cliDone?.size, 'cli-bytes'.length);
  assert.ok(messages.some((message) => message.type === 'sftp_read_text_start' && message.requestId === 'r1'));
  assert.ok(messages.some((message) => message.type === 'sftp_read_text_result' && message.requestId === 'r1'));
  const combined = Buffer.concat(binary.map((chunk) => Buffer.from(chunk))).toString();
  assert.equal(combined, 'cli-bytestext-bytes');
  assert.equal(messages.filter((message) => message.type === 'sftp_error').length, 0);
});

test('同一 requestId 重复入队会被拒绝，释放后可复用', async () => {
  const { client, messages, handler } = setup();
  addFile(client, '/root/a.txt', 'a');
  const first = await handler.openDownloadStream('same', '/root/a.txt');
  await assert.rejects(handler.openDownloadStream('same', '/root/a.txt'), /already in progress/);
  assert.equal(messages.filter((message) => message.type === 'sftp_error' && message.requestId === 'same').length, 1);
  assert.equal((await readAll(first.stream)).toString(), 'a');
  const again = await handler.openDownloadStream('same', '/root/a.txt');
  assert.equal((await readAll(again.stream)).toString(), 'a');
});

test('会话释放时拒绝仍在排队的下载，避免等待方悬挂', async () => {
  const { client, handler } = setup();
  addFile(client, '/root/a.txt', 'a'.repeat(100_000));
  addFile(client, '/root/b.txt', 'b');
  const first = await handler.openDownloadStream('q1', '/root/a.txt');
  const second = handler.openDownloadStream('q2', '/root/b.txt');
  await tick();
  handler.dispose();
  await assert.rejects(second, /SFTP session closed/);
  await assert.rejects(readAll(first.stream), /cancelled/i);
  assert.equal((handler as any).downloads.queuedCount, 0);
});
