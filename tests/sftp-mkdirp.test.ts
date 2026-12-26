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

class FakeClient {
  readonly existing = new Map<string, number>();
  readonly mkdirs: Array<{ path: string; permissions?: number }> = [];
  mkdirError: Error | null = null;

  async mkdir(path: string, attrs?: { permissions?: number }) {
    this.mkdirs.push({ path, permissions: attrs?.permissions });
    if (this.mkdirError) throw this.mkdirError;
    if (this.existing.has(path)) throw new SFTPStatusError(4, 1, 'Failure');
    this.existing.set(path, 0o040755);
  }

  async lstat(path: string) {
    const permissions = this.existing.get(path);
    if (permissions === undefined) throw new SFTPStatusError(2, 2, 'No such file');
    return { flags: 4, permissions, size: 0 };
  }

  dispose() { /* no-op */ }
}

function setup() {
  const client = new FakeClient();
  const messages: Array<Record<string, any>> = [];
  const handler = new SFTPHandler(
    {} as any,
    async () => { /* unused */ },
    (message: Record<string, any>) => messages.push(message),
    () => { /* unused */ },
  );
  (handler as any).client = client;
  (handler as any).ready = true;
  return { client, messages, handler };
}

test('递归建目录逐级创建并跳过已存在的目录', async () => {
  const { client, messages, handler } = setup();
  client.existing.set('/root', 0o040755);
  await handler.mkdirp('m1', '/root/a/b/c/');
  assert.deepEqual(client.mkdirs.map((item) => item.path), [
    '/root', '/root/a', '/root/a/b', '/root/a/b/c',
  ]);
  assert.ok(client.mkdirs.every((item) => item.permissions === 0o755));
  assert.equal(client.existing.get('/root/a/b/c'), 0o040755);
  assert.deepEqual(messages.at(-1), { type: 'sftp_mkdirp_result', requestId: 'm1', path: '/root/a/b/c/', success: true });
});

test('递归建目录支持相对路径和根目录，并忽略点段', async () => {
  const { client, messages, handler } = setup();
  await handler.mkdirp('m2', 'a/./b');
  assert.deepEqual(client.mkdirs.map((item) => item.path), ['a', 'a/b']);
  client.mkdirs.length = 0;
  await handler.mkdirp('m3', '/');
  assert.equal(client.mkdirs.length, 0);
  assert.equal(messages.at(-1)!.type, 'sftp_mkdirp_result');
});

test('递归建目录拒绝父目录穿越和非常规路径组件', async () => {
  {
    const { client, messages, handler } = setup();
    await handler.mkdirp('m4', '/root/../etc');
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.match(messages.at(-1)!.message, /recursive directory creation/);
    assert.equal(client.mkdirs.length, 0);
  }
  {
    const { client, messages, handler } = setup();
    client.existing.set('/root/file', 0o100644);
    await handler.mkdirp('m5', '/root/file/sub');
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.equal(messages.at(-1)!.conflict, true);
    assert.match(messages.at(-1)!.message, /not a directory/);
  }
  {
    const { client, messages, handler } = setup();
    client.existing.set('/root/link', 0o120777);
    await handler.mkdirp('m6', '/root/link/sub');
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.equal(messages.at(-1)!.conflict, true);
  }
});

test('递归建目录在权限或底层错误时保留原始错误', async () => {
  const { client, messages, handler } = setup();
  client.mkdirError = new SFTPStatusError(3, 7, 'Permission denied');
  await handler.mkdirp('m7', '/root/a');
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.equal(messages.at(-1)!.code, 3);
});

test('递归建目录复用本连接已确认的目录，只创建缺失段', async () => {
  const { client, messages, handler } = setup();
  client.existing.set('/root', 0o040755);
  await handler.mkdirp('m8', '/root/a/b');
  assert.deepEqual(client.mkdirs.map((item) => item.path), ['/root', '/root/a', '/root/a/b']);
  client.mkdirs.length = 0;
  await handler.mkdirp('m9', '/root/a/c/d');
  assert.deepEqual(client.mkdirs.map((item) => item.path), ['/root/a/c', '/root/a/c/d']);
  assert.equal(messages.at(-1)!.type, 'sftp_mkdirp_result');
});
