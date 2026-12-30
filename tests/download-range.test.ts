import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const result = await build({
  stdin: {
    contents: "export * from './src/backend/attachment-routes.ts'; export { SFTPConflictError, SFTPRangeNotSatisfiableError } from './src/backend/sftp-errors.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { downloadSFTP, SFTPConflictError, SFTPRangeNotSatisfiableError } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

const TOKEN = '00000000-0000-4000-8000-000000000000';

class FakeSession {
  lastArgs: Record<string, unknown> | null = null;
  result: { stream: ReadableStream<Uint8Array>; filename: string; size: number | null; mtime: number | null; offset: number } | null = null;
  error: Error | null = null;
  async openDownloadStream(requestId: string, kind: string, path: string, startOffset: number, expectedSize?: number | null, expectedMtime?: number | null) {
    this.lastArgs = { requestId, kind, path, startOffset, expectedSize, expectedMtime };
    if (this.error) throw this.error;
    return this.result!;
  }
}

function registry(session: FakeSession): unknown {
  return {
    getValid: () => ({ session }),
  };
}

function request(query: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://session.internal/sftp-download?${query}`, {
    headers: { 'x-sftp-attach-token': TOKEN, ...headers },
  });
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(controller) { controller.close(); } });
}

test('无 Range 头返回完整 200 流并暴露 Accept-Ranges', async () => {
  const session = new FakeSession();
  session.result = { stream: emptyStream(), filename: 'a.txt', size: 1000, mtime: 42, offset: 0 };
  const response = await downloadSFTP(request('kind=file&path=/root/a.txt&requestId=req-1'), registry(session) as never);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(response.headers.get('Content-Length'), '1000');
  assert.equal(response.headers.get('Content-Range'), null);
  assert.equal((session.lastArgs as any).startOffset, 0);
});

test('Range 头返回 206 部分内容并按绝对偏移读取', async () => {
  const session = new FakeSession();
  session.result = { stream: emptyStream(), filename: 'a.txt', size: 1000, mtime: 42, offset: 100 };
  const response = await downloadSFTP(
    request('kind=file&path=/root/a.txt&requestId=req-2', { Range: 'bytes=100-' }),
    registry(session) as never,
  );
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 100-999/1000');
  assert.equal(response.headers.get('Content-Length'), '900');
  assert.equal((session.lastArgs as any).startOffset, 100);
});

test('offset 查询参数等价于 Range 头并透传 expected 校验参数', async () => {
  const session = new FakeSession();
  session.result = { stream: emptyStream(), filename: 'a.txt', size: 500, mtime: 7, offset: 250 };
  const response = await downloadSFTP(
    request('kind=file&path=/root/a.txt&requestId=req-3&offset=250&expectedSize=500&expectedMtime=7'),
    registry(session) as never,
  );
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 250-499/500');
  assert.deepEqual(session.lastArgs, {
    requestId: 'req-3', kind: 'file', path: '/root/a.txt', startOffset: 250, expectedSize: 500, expectedMtime: 7,
  });
});

test('目录下载忽略 Range 参数并返回完整 200 流', async () => {
  const session = new FakeSession();
  session.result = { stream: emptyStream(), filename: 'dir.zip', size: 300, mtime: null, offset: 0 };
  const response = await downloadSFTP(
    request('kind=folder&path=/root/dir&requestId=req-4', { Range: 'bytes=100-' }),
    registry(session) as never,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Range'), null);
  assert.equal((session.lastArgs as any).startOffset, 0);
});

test('Range 越界映射为 416 并携带 Content-Range', async () => {
  const session = new FakeSession();
  session.error = new SFTPRangeNotSatisfiableError(1000);
  const response = await downloadSFTP(
    request('kind=file&path=/root/a.txt&requestId=req-5', { Range: 'bytes=2000-' }),
    registry(session) as never,
  );
  assert.equal(response.status, 416);
  assert.equal(response.headers.get('Content-Range'), 'bytes */1000');
});

test('远端大小/mtime 变化映射为 409 冲突', async () => {
  const session = new FakeSession();
  session.error = new SFTPConflictError('The remote file size changed since the download started');
  const response = await downloadSFTP(
    request('kind=file&path=/root/a.txt&requestId=req-6&offset=10&expectedSize=500'),
    registry(session) as never,
  );
  assert.equal(response.status, 409);
});

test('非法 offset 与缺失鉴权被拒绝', async () => {
  const session = new FakeSession();
  session.result = { stream: emptyStream(), filename: 'a.txt', size: 100, mtime: 1, offset: 0 };
  const bad = await downloadSFTP(request('kind=file&path=/root/a.txt&requestId=req-7&offset=abc'), registry(session) as never);
  assert.equal(bad.status, 400);
  const noToken = await downloadSFTP(new Request('https://session.internal/sftp-download?kind=file&path=/root/a.txt&requestId=req-8'), registry(session) as never);
  assert.equal(noToken.status, 401);
});
