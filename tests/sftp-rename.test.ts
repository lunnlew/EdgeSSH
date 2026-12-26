import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { SFTPClient, SFTPStatusError } from '../src/ssh/sftp.ts';

function uint32(value: number): Buffer {
  const result = Buffer.alloc(4); result.writeUInt32BE(value); return result;
}
function text(value: string): Buffer {
  const bytes = Buffer.from(value); return Buffer.concat([uint32(bytes.length), bytes]);
}
function frame(type: number, ...fields: Uint8Array[]): Buffer {
  const body = Buffer.concat([Buffer.from([type]), ...fields]);
  return Buffer.concat([uint32(body.length), body]);
}
async function fixture(extension?: string) {
  const sent: Buffer[] = [];
  const client = new SFTPClient(packet => { sent.push(Buffer.from(packet)); });
  const initialized = client.initialize();
  client.feed(frame(2, uint32(3), ...(extension === undefined ? [] : [text('posix-rename@openssh.com'), text(extension)])));
  await initialized; sent.length = 0;
  return { client, sent };
}

test('atomic overwrite uses the negotiated OpenSSH extension and STATUS response', async () => {
  const { client, sent } = await fixture('1');
  try {
    const renamed = client.rename('/tmp/upload', '/tmp/existing', true);
    assert.deepEqual(sent, [frame(200, uint32(1), text('posix-rename@openssh.com'), text('/tmp/upload'), text('/tmp/existing'))]);
    client.feed(frame(101, uint32(1), uint32(0), text(''), text('')));
    await renamed;
  } finally { client.dispose(); }
});
test('ordinary rename retains SFTP v3 no-overwrite semantics', async () => {
  const { client, sent } = await fixture('1');
  try {
    const renamed = client.rename('old', 'new');
    assert.deepEqual(sent, [frame(18, uint32(1), text('old'), text('new'))]);
    client.feed(frame(101, uint32(1), uint32(4), text('existing target'), text('')));
    await assert.rejects(renamed, SFTPStatusError);
  } finally { client.dispose(); }
});
test('missing or unknown atomic rename extension sends no destructive request', async () => {
  for (const version of [undefined, '2']) {
    const { client, sent } = await fixture(version);
    try {
      await assert.rejects(client.rename('upload', 'existing', true), /does not support atomic overwrite/);
      assert.deepEqual(sent, []);
    } finally { client.dispose(); }
  }
});

test('lstat uses SFTP LSTAT and parses symlink attributes', async () => {
  const { client, sent } = await fixture('1');
  try {
    const pending = client.lstat('/tmp/link');
    assert.deepEqual(sent, [frame(7, uint32(1), text('/tmp/link'))]);
    client.feed(frame(105, uint32(1), uint32(4), uint32(0o120777)));
    assert.equal((await pending).permissions, 0o120777);
  } finally { client.dispose(); }
});

const bundle = await build({ stdin: { contents: "export { SFTPHandler } from './src/backend/sftp-handler.ts';", resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' }, bundle: true, format: 'esm', platform: 'neutral', write: false });
const { SFTPHandler } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

for (const failure of [false, true]) {
  test(`overwrite upload ${failure ? 'failure removes only temporary file' : 'commits with atomic rename'}`, async () => {
    const messages: any[] = [], renames: unknown[][] = [], removed: string[] = [];
    let temporary = '';
    const handler = new SFTPHandler({}, async () => {}, (message: unknown) => messages.push(message), () => {});
    handler.ready = true;
    handler.client = {
      lstat: async () => ({ flags: 4, permissions: 0o100644, size: 0, mtime: 1 }),
      openFile: async (path: string) => { temporary = path; return new Uint8Array([1]); },
      closeHandle: async () => {},
      rename: async (...args: unknown[]) => { renames.push(args); if (failure) throw new Error('atomic rename failed'); },
      removeFile: async (path: string) => { removed.push(path); },
    };
    await handler.startUpload('test', '/tmp/existing', 0, true);
    await handler.finishUpload('test');
    assert.match(temporary, /^\/tmp\/\.cf-webssh-upload-/);
    assert.deepEqual(renames, [[temporary, '/tmp/existing', true]]);
    assert.deepEqual(removed, failure ? [temporary] : []);
    assert.equal(messages.at(-1).type, failure ? 'sftp_error' : 'sftp_upload_complete');
  });
}

test('recursive delete removes nested entries deepest-first without following symlinks', async () => {
  const messages: any[] = [], removed: string[] = [], rmdirs: string[] = [];
  const dirAttrs = { flags: 4, permissions: 0o040755 };
  const fileAttrs = { flags: 4, permissions: 0o100644 };
  const linkAttrs = { flags: 4, permissions: 0o120777 };
  const tree: Record<string, any[]> = {
    '/root/dir': [
      { filename: '.', longname: '', attrs: dirAttrs },
      { filename: '..', longname: '', attrs: dirAttrs },
      { filename: 'file.txt', longname: '', attrs: fileAttrs },
      { filename: 'link', longname: '', attrs: linkAttrs },
      { filename: 'sub', longname: '', attrs: dirAttrs },
    ],
    '/root/dir/sub': [{ filename: 'nested.txt', longname: '', attrs: fileAttrs }],
  };
  const handler = new SFTPHandler({}, async () => {}, (message: unknown) => messages.push(message), () => {});
  handler.ready = true;
  handler.client = {
    lstat: async (path: string) => path === '/root/dir/link' ? linkAttrs : (path === '/root/dir' || path === '/root/dir/sub') ? dirAttrs : fileAttrs,
    realpath: async (path: string) => path,
    openDir: async (path: string) => new TextEncoder().encode(path),
    readDir: async (handle: Uint8Array) => { const batch = tree[new TextDecoder().decode(handle)] ?? []; delete tree[new TextDecoder().decode(handle)]; return batch.length ? batch : null; },
    closeHandle: async () => {},
    removeFile: async (path: string) => { removed.push(path); },
    rmdir: async (path: string) => { rmdirs.push(path); },
  };
  await handler.rmtree('test', '/root/dir/');
  assert.deepEqual(removed, ['/root/dir/file.txt', '/root/dir/link', '/root/dir/sub/nested.txt']);
  assert.deepEqual(rmdirs, ['/root/dir/sub', '/root/dir']);
  assert.deepEqual(messages.at(-1), { type: 'sftp_rmtree_result', requestId: 'test', path: '/root/dir', success: true, deleted: 4 });
});

test('recursive delete refuses unsafe targets and never deletes when the entry limit is exceeded', async () => {
  const messages: any[] = [], removed: string[] = [], rmdirs: string[] = [];
  const dirAttrs = { flags: 4, permissions: 0o040755 };
  const handler = new SFTPHandler({}, async () => {}, (message: unknown) => messages.push(message), () => {});
  handler.ready = true;
  handler.client = {
    lstat: async (path: string) => path === '/root/link' ? { flags: 4, permissions: 0o120777 } : dirAttrs,
    realpath: async () => '/',
    openDir: async () => new Uint8Array([1]),
    readDir: async () => Array.from({ length: 10_001 }, (_, index) => ({ filename: `f${index}`, longname: '', attrs: { flags: 4, permissions: 0o100644 } })),
    closeHandle: async () => {},
    removeFile: async (path: string) => { removed.push(path); },
    rmdir: async (path: string) => { rmdirs.push(path); },
  };
  await handler.rmtree('root', '/');
  assert.match(messages.at(-1).message, /Refusing to delete the remote root directory/);
  await handler.rmtree('dotdot', '/root/dir/../');
  assert.match(messages.at(-1).message, /Invalid remote path/);
  await handler.rmtree('link', '/root/link');
  assert.match(messages.at(-1).message, /requires a directory/);
  handler.client.realpath = async () => '/root';
  await handler.rmtree('limit', '/root/deep');
  assert.match(messages.at(-1).message, /more than 10000 entries/);
  assert.deepEqual(removed, []);
  assert.deepEqual(rmdirs, []);
});
