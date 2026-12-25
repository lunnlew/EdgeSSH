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
  attrs = new Map<string, Record<string, unknown>>([
    ['/root/file', { flags: 4, size: 12, permissions: 0o100644, uid: 1000, gid: 1001, atime: 111, mtime: 222 }],
    ['/root/link', { flags: 4, size: 7, permissions: 0o120777, uid: 1000, gid: 1001, atime: 111, mtime: 222 }],
    ['/root/target', { flags: 4, size: 345, permissions: 0o100600, uid: 0, gid: 0, atime: 333, mtime: 444 }],
  ]);
  statCalls: string[] = [];
  lstatCalls: string[] = [];
  setstatCalls: Array<{ path: string; attrs: Record<string, unknown> }> = [];
  symlinkCalls: Array<[string, string]> = [];
  readlinkCalls: string[] = [];
  readlinkValue: string | Error = '/root/target';
  statvfsError: Error | null = null;
  statvfsValue = {
    f_bsize: 4096, f_frsize: 4096, f_blocks: 1000, f_bfree: 200, f_bavail: 150,
    f_files: 50, f_ffree: 10, f_favail: 9, f_fsid: 0, f_flag: 0, f_namemax: 255,
  };

  async stat(path: string) {
    this.statCalls.push(path);
    if (path === '/root/link' && this.attrs.get(path)?.permissions === 0o120777) {
      return this.attrs.get('/root/target')!;
    }
    const attrs = this.attrs.get(path);
    if (!attrs) throw new SFTPStatusError(2, 1, 'No such file');
    return { ...attrs };
  }

  async lstat(path: string) {
    this.lstatCalls.push(path);
    const attrs = this.attrs.get(path);
    if (!attrs) throw new SFTPStatusError(2, 1, 'No such file');
    return { ...attrs };
  }

  async setstat(path: string, attrs: Record<string, unknown>) {
    this.setstatCalls.push({ path, attrs });
  }

  async symlink(target: string, link: string) {
    this.symlinkCalls.push([target, link]);
  }

  async readlink(path: string) {
    this.readlinkCalls.push(path);
    if (this.readlinkValue instanceof Error) throw this.readlinkValue;
    return this.readlinkValue;
  }

  async statvfs() {
    if (this.statvfsError) throw this.statvfsError;
    return { ...this.statvfsValue };
  }

  handles = new Map<string, Array<{ filename: string; longname: string; attrs: Record<string, unknown> }>>();
  handleSequence = 0;

  async openDir(path: string) {
    const attrs = this.attrs.get(path);
    if (!attrs || (Number(attrs.permissions) & 0o170000) !== 0o040000) throw new SFTPStatusError(2, 1, 'No such directory');
    const prefix = path.endsWith('/') ? path : `${path}/`;
    const entries = [];
    for (const [full, childAttrs] of this.attrs) {
      if (!full.startsWith(prefix) || full.slice(prefix.length).includes('/')) continue;
      entries.push({ filename: full.slice(prefix.length), longname: full.slice(prefix.length), attrs: { ...childAttrs } });
    }
    const handle = `handle-${++this.handleSequence}`;
    this.handles.set(handle, entries);
    return handle;
  }

  async readDir(handle: string) {
    const entries = this.handles.get(handle);
    if (!entries || entries.length === 0) return null;
    return entries.splice(0, 100);
  }

  async closeHandle(handle: string) {
    this.handles.delete(handle);
  }

  dispose() { /* no-op */ }
}

function setup(serverVersion?: string) {
  const client = new FakeClient();
  const messages: Array<Record<string, any>> = [];
  const handler = new SFTPHandler(
    {} as any,
    async () => { /* unused */ },
    (message: Record<string, any>) => messages.push(message),
    () => { /* unused */ },
    serverVersion === undefined ? undefined : { serverVersion },
  );
  (handler as any).client = client;
  (handler as any).ready = true;
  return { client, messages, handler };
}

test('stat uses lstat by default, includes symlink target, and follows with followSymlink', async () => {
  {
    const { client, messages, handler } = setup();
    await handler.stat('s1', '/root/file');
    assert.deepEqual(client.lstatCalls, ['/root/file']);
    assert.deepEqual(client.statCalls, []);
    assert.deepEqual(messages.at(-1), {
      type: 'sftp_stat_result', requestId: 's1', path: '/root/file', followSymlink: false,
      fileType: 'file', size: 12, mode: 0o100644, permissions: '-rw-r--r--',
      uid: 1000, gid: 1001, atime: 111, mtime: 222,
    });
  }
  {
    const { client, messages, handler } = setup();
    await handler.stat('s2', '/root/link');
    assert.equal(messages.at(-1)!.fileType, 'symlink');
    assert.equal(messages.at(-1)!.permissions, 'lrwxrwxrwx');
    assert.equal(messages.at(-1)!.target, '/root/target');
  }
  {
    const { client, messages, handler } = setup();
    await handler.stat('s3', '/root/link', true);
    assert.deepEqual(client.statCalls, ['/root/link']);
    assert.deepEqual(client.lstatCalls, []);
    assert.equal(messages.at(-1)!.followSymlink, true);
    assert.equal(messages.at(-1)!.fileType, 'file');
    assert.equal(messages.at(-1)!.size, 345);
    assert.equal(messages.at(-1)!.target, undefined);
  }
  {
    const { client, messages, handler } = setup();
    client.readlinkValue = new Error('readlink unsupported');
    await handler.stat('s4', '/root/link');
    assert.equal(messages.at(-1)!.type, 'sftp_stat_result');
    assert.equal(messages.at(-1)!.fileType, 'symlink');
    assert.equal(messages.at(-1)!.target, undefined);
  }
});

test('chmod validates octal modes and calls SETSTAT permissions', async () => {
  const { client, messages, handler } = setup();
  await handler.chmod('c1', '/root/file', 0o640);
  assert.deepEqual(client.setstatCalls, [{ path: '/root/file', attrs: { permissions: 0o640 } }]);
  assert.deepEqual(messages.at(-1), { type: 'sftp_chmod_result', requestId: 'c1', path: '/root/file', mode: 0o640, success: true });
  await handler.chmod('c2', '/root/file', 0o4755);
  assert.equal(messages.at(-1)!.mode, 0o4755);
  for (const mode of [-1, 0o10000, 1.5, '644', Number.NaN]) {
    client.setstatCalls.length = 0;
    await handler.chmod('bad', '/root/file', mode as any);
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.match(messages.at(-1)!.message, /Invalid permission mode/);
    assert.equal(client.setstatCalls.length, 0);
  }
});

test('chown fills omitted numeric uid or gid from stat and validates IDs', async () => {
  {
    const { client, messages, handler } = setup();
    await handler.chown('o1', '/root/file', 2000, undefined);
    assert.deepEqual(client.statCalls, ['/root/file']);
    assert.deepEqual(client.setstatCalls, [{ path: '/root/file', attrs: { uid: 2000, gid: 1001 } }]);
    assert.deepEqual(messages.at(-1), { type: 'sftp_chown_result', requestId: 'o1', path: '/root/file', uid: 2000, gid: 1001, success: true });
  }
  {
    const { client, messages, handler } = setup();
    await handler.chown('o2', '/root/file', undefined, 2001);
    assert.deepEqual(client.statCalls, ['/root/file']);
    assert.deepEqual(client.setstatCalls, [{ path: '/root/file', attrs: { uid: 1000, gid: 2001 } }]);
    assert.equal(messages.at(-1)!.uid, 1000);
    assert.equal(messages.at(-1)!.gid, 2001);
  }
  {
    const { client, messages, handler } = setup();
    await handler.chown('o3', '/root/file', 1, 2);
    assert.deepEqual(client.statCalls, []);
    assert.deepEqual(client.setstatCalls, [{ path: '/root/file', attrs: { uid: 1, gid: 2 } }]);
  }
  {
    const { client, messages, handler } = setup();
    await handler.chown('o4', '/root/file', undefined, undefined);
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.match(messages.at(-1)!.message, /uid or gid is required/);
    await handler.chown('o5', '/root/file', -1, 0);
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    await handler.chown('o6', '/root/file', 0x100000000, 0);
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.equal(client.setstatCalls.length, 0);
  }
  {
    const { client, messages, handler } = setup();
    client.attrs.set('/root/file', { ...client.attrs.get('/root/file')!, uid: undefined });
    await handler.chown('o7', '/root/file', undefined, 2001);
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.match(messages.at(-1)!.message, /numeric uid/);
    assert.equal(client.setstatCalls.length, 0);
  }
});

test('settime sets remote atime/mtime and validates uint32 seconds', async () => {
  const { client, messages, handler } = setup();
  await handler.settime('t1', '/root/file', 111, 222);
  assert.deepEqual(client.setstatCalls, [{ path: '/root/file', attrs: { atime: 111, mtime: 222 } }]);
  assert.deepEqual(messages.at(-1), { type: 'sftp_settime_result', requestId: 't1', path: '/root/file', atime: 111, mtime: 222, success: true });
  for (const [atime, mtime] of [[-1, 0], [0, 0x100000000], [1.5, 2], [1, Number.NaN]]) {
    client.setstatCalls.length = 0;
    await handler.settime('bad', '/root/file', atime, mtime);
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.match(messages.at(-1)!.message, /Invalid file time/);
    assert.equal(client.setstatCalls.length, 0);
  }
});

test('recursive chmod/chown traverse directories, skip symlinks, apply children before root, and reject symlink roots', async () => {
  const { client, messages, handler } = setup();
  client.attrs.set('/root', { flags: 4, size: 0, permissions: 0o040755, uid: 1000, gid: 1001, atime: 1, mtime: 2 });
  client.attrs.set('/root/sub', { flags: 4, size: 0, permissions: 0o040755, uid: 1000, gid: 1001, atime: 1, mtime: 2 });
  client.attrs.set('/root/sub/deep.txt', { flags: 4, size: 2, permissions: 0o100644, uid: 1000, gid: 1001, atime: 1, mtime: 2 });

  await handler.chmod('r1', '/root', 0o640, true);
  assert.deepEqual(client.setstatCalls.map((call) => [call.path, call.attrs]), [
    ['/root/file', { permissions: 0o640 }],
    ['/root/target', { permissions: 0o640 }],
    ['/root/sub/deep.txt', { permissions: 0o640 }],
    ['/root/sub', { permissions: 0o640 }],
    ['/root', { permissions: 0o640 }],
  ]);
  assert.deepEqual(messages.at(-1), {
    type: 'sftp_chmod_result', requestId: 'r1', path: '/root', mode: 0o640, recursive: true,
    files: 3, directories: 2, skipped: 1, success: true,
  });

  client.setstatCalls.length = 0;
  await handler.chown('r2', '/root', 2000, undefined, true);
  assert.deepEqual(client.setstatCalls.map((call) => [call.path, call.attrs]), [
    ['/root/file', { uid: 2000, gid: 1001 }],
    ['/root/target', { uid: 2000, gid: 0 }],
    ['/root/sub/deep.txt', { uid: 2000, gid: 1001 }],
    ['/root/sub', { uid: 2000, gid: 1001 }],
    ['/root', { uid: 2000, gid: 1001 }],
  ]);
  assert.equal(messages.at(-1)!.type, 'sftp_chown_result');
  assert.equal(messages.at(-1)!.uid, 2000);
  assert.equal(messages.at(-1)!.gid, 1001);
  assert.equal(messages.at(-1)!.files, 3);
  assert.equal(messages.at(-1)!.directories, 2);
  assert.equal(messages.at(-1)!.skipped, 1);

  client.setstatCalls.length = 0;
  await handler.chmod('r3', '/root/file', 0o600, true);
  assert.deepEqual(client.setstatCalls, [{ path: '/root/file', attrs: { permissions: 0o600 } }]);
  assert.equal(messages.at(-1)!.files, 1);
  assert.equal(messages.at(-1)!.directories, 0);

  client.setstatCalls.length = 0;
  await handler.chmod('r4', '/root/link', 0o600, true);
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.match(messages.at(-1)!.message, /Recursive operation requires/);
  await handler.chown('r5', '/root/link', 1, 2, true);
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.equal(client.setstatCalls.length, 0);
});

test('readlink and symlink validate paths and report results or errors', async () => {
  {
    const { client, messages, handler } = setup();
    await handler.readlink('r1', '/root/link');
    assert.deepEqual(client.readlinkCalls, ['/root/link']);
    assert.deepEqual(messages.at(-1), { type: 'sftp_readlink_result', requestId: 'r1', path: '/root/link', target: '/root/target' });
  }
  {
    const { client, messages, handler } = setup();
    client.readlinkValue = new Error('Not a symbolic link');
    await handler.readlink('r2', '/root/file');
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.match(messages.at(-1)!.message, /Not a symbolic link/);
    client.readlinkValue = '';
    await handler.readlink('r3', '/root/link');
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    client.readlinkValue = 'x'.repeat(4097);
    await handler.readlink('r4', '/root/link');
    assert.equal(messages.at(-1)!.type, 'sftp_error');
  }
  {
    const { client, messages, handler } = setup();
    await handler.symlink('s1', 'target/relative', '/root/new-link');
    assert.deepEqual(client.symlinkCalls, [['target/relative', '/root/new-link']]);
    assert.deepEqual(messages.at(-1), {
      type: 'sftp_symlink_result', requestId: 's1', path: '/root/new-link', target: 'target/relative', success: true,
    });
    await handler.symlink('s2', '/root/file', '/root/file');
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    await handler.symlink('s3', '', '/root/new-link');
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    await handler.symlink('s4', 'ok', 'bad\0path');
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.equal(client.symlinkCalls.length, 1);
  }
});

test('statvfs returns OpenSSH filesystem stats or reports unsupported errors', async () => {
  {
    const { messages, handler } = setup('SSH-2.0-OpenSSH_9.8');
    await handler.statvfs('v1', '/root/file');
    assert.deepEqual(messages.at(-1), {
      type: 'sftp_statvfs_result', requestId: 'v1', path: '/root/file',
      f_bsize: 4096, f_frsize: 4096, f_blocks: 1000, f_bfree: 200, f_bavail: 150,
      f_files: 50, f_ffree: 10, f_favail: 9, f_fsid: 0, f_flag: 0, f_namemax: 255,
    });
  }
  {
    const { client, messages, handler } = setup();
    client.statvfsError = new Error('SFTP server does not support statvfs');
    await handler.statvfs('v2', '/root/file');
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.match(messages.at(-1)!.message, /statvfs/);
  }
});
