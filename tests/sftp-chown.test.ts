import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { SFTPClient, SFTPStatusError } from '../src/ssh/sftp.ts';
import { parseChownRequest, parseExtractRequest } from '../src/backend/sftp-control-parser.ts';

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

async function clientFixture() {
  const sent: Buffer[] = [];
  const client = new SFTPClient((packet) => { sent.push(Buffer.from(packet)); });
  const initialized = client.initialize();
  client.feed(frame(2, uint32(3)));
  await initialized;
  sent.length = 0;
  return { client, sent };
}

test('SFTP client chown/setMtime use SETSTAT uid/gid and ACMODTIME attributes', async () => {
  const { client, sent } = await clientFixture();
  try {
    const chown = client.chown('/tmp/file', 1000, 100);
    assert.deepEqual(sent, [frame(9, uint32(1), text('/tmp/file'), uint32(0x2), uint32(1000), uint32(100))]);
    client.feed(frame(101, uint32(1), uint32(0), text(''), text('')));
    await chown;

    sent.length = 0;
    const mtime = client.setMtime('/tmp/file', 1_700_000_000);
    assert.deepEqual(sent, [frame(9, uint32(2), text('/tmp/file'), uint32(0x8), uint32(1_700_000_000), uint32(1_700_000_000))]);
    client.feed(frame(101, uint32(2), uint32(3), text('Permission denied'), text('')));
    await assert.rejects(mtime, SFTPStatusError);
  } finally { client.dispose(); }
});

test('chown and extract request parsing validate ids and paths', () => {
  assert.deepEqual(parseChownRequest({ uid: 1000, gid: 0 }), { uid: 1000, gid: 0 });
  assert.deepEqual(parseChownRequest({ uid: 1000 }), { uid: 1000 });
  assert.deepEqual(parseChownRequest({ gid: 0 }), { gid: 0 });
  assert.deepEqual(parseChownRequest({ uid: 0xffffffff, gid: 0xffffffff }), { uid: 0xffffffff, gid: 0xffffffff });
  for (const bad of [{}, { uid: -1 }, { gid: 1.5 }, { uid: '1000' }, { uid: 0x1_0000_0000 }, { gid: Number.NaN }]) {
    assert.throws(() => parseChownRequest(bad as Record<string, unknown>), /Invalid (uid|gid)/);
  }
  assert.deepEqual(parseExtractRequest({ path: '/root/a.zip' }), { path: '/root/a.zip' });
  assert.deepEqual(parseExtractRequest({ path: '/root/a.zip', targetDir: '/root/out' }), { path: '/root/a.zip', targetDir: '/root/out' });
  assert.throws(() => parseExtractRequest({ path: 1 }), /Invalid remote path/);
  assert.throws(() => parseExtractRequest({ path: '/a.zip', targetDir: null }), /Invalid remote path/);
});

const bundle = await build({
  stdin: {
    contents: "export { SFTPHandler } from './src/backend/sftp-handler.ts'; export { SFTPStatusError, SFTP_STATUS } from './src/ssh/sftp.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SFTPHandler, SFTP_STATUS, SFTPStatusError: HandlerStatusError } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

class FakeClient {
  lstatAttrs: Record<string, unknown> | Error = { flags: 4, permissions: 0o100644, uid: 1000, gid: 50, size: 10 };
  chownError: Error | null = null;
  readonly chownCalls: Array<{ path: string; uid: number; gid: number }> = [];

  async lstat(path: string) {
    if (path === '/root/link') return { flags: 4, permissions: 0o120777 };
    if (this.lstatAttrs instanceof Error) throw this.lstatAttrs;
    return this.lstatAttrs;
  }

  async chown(path: string, uid: number, gid: number) {
    this.chownCalls.push({ path, uid, gid });
    if (this.chownError) throw this.chownError;
  }

  dispose() { /* no-op */ }
}

function setup() {
  const client = new FakeClient();
  const messages: Array<Record<string, any>> = [];
  const audits: Array<Record<string, any>> = [];
  const handler = new SFTPHandler(
    {} as any,
    async () => { /* unused */ },
    (message: Record<string, any>) => messages.push(message),
    () => { /* unused */ },
    { audit: (event: Record<string, any>) => audits.push(event), hostId: () => 'host-1' },
  );
  (handler as any).client = client;
  (handler as any).ready = true;
  return { client, messages, audits, handler };
}

test('chown updates uid/gid, fills omitted gid from lstat and records audit', async () => {
  const { client, messages, audits, handler } = setup();
  await handler.chown('c1', '/root/file.txt', 1000, 100);
  assert.deepEqual(client.chownCalls, [{ path: '/root/file.txt', uid: 1000, gid: 100 }]);
  assert.deepEqual(messages.at(-1), {
    type: 'sftp_chown_result', requestId: 'c1', path: '/root/file.txt', uid: 1000, gid: 100, success: true,
  });
  assert.deepEqual(audits, [{
    action: 'sftp.chown', targetType: 'sftp', targetId: 'host-1|u=1000|g=100|p=/root/file.txt',
  }]);

  client.chownCalls.length = 0;
  client.lstatAttrs = { flags: 4, permissions: 0o040755, uid: 0, gid: 42 };
  await handler.chown('c2', '/root/dir', 2000);
  assert.deepEqual(client.chownCalls, [{ path: '/root/dir', uid: 2000, gid: 42 }]);
  assert.equal(messages.at(-1)!.gid, 42);
  assert.equal(audits.at(-1)!.targetId, 'host-1|u=2000|g=42|p=/root/dir');

  // 仅提供 gid 时沿用当前 uid。
  client.chownCalls.length = 0;
  await handler.chown('c3', '/root/dir', undefined, 7);
  assert.deepEqual(client.chownCalls, [{ path: '/root/dir', uid: 0, gid: 7 }]);
});

test('chown rejects invalid ids, missing uid/gid metadata and symbolic links without side effects', async () => {
  const { client, messages, audits, handler } = setup();
  for (const [uid, gid] of [[-1, 1], [1, -1], [1.5, 1], [1, 1.5], [0x1_0000_0000, 1], ['1000', 1], [undefined, undefined]]) {
    await handler.chown('bad', '/root/file.txt', uid as any, gid as any);
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.equal(messages.at(-1)!.errorCode, 'chown_invalid_id');
  }
  assert.equal(client.chownCalls.length, 0);

  client.lstatAttrs = { flags: 4, permissions: 0o100644 };
  await handler.chown('missing', '/root/file.txt', 1000);
  assert.equal(messages.at(-1)!.errorCode, 'chown_unsupported');
  assert.match(messages.at(-1)!.message, /did not report the current gid/);

  await handler.chown('link', '/root/link', 1000, 100);
  assert.equal(messages.at(-1)!.errorCode, 'chown_symlink_refused');
  assert.equal(client.chownCalls.length, 0);

  await handler.chown('traverse', '/root/link/child', 1000, 100);
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.match(messages.at(-1)!.message, /Refusing to traverse a symbolic link/);
  assert.equal(audits.length, 0);
});

test('chown maps permission denied, unsupported and missing paths to explicit error codes', async () => {
  const { client, messages, handler } = setup();
  client.chownError = new HandlerStatusError(SFTP_STATUS.PERMISSION_DENIED, 3, 'Permission denied', '');
  await handler.chown('denied', '/root/file.txt', 1000, 100);
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.equal(messages.at(-1)!.code, 3);
  assert.equal(messages.at(-1)!.errorCode, 'chown_permission_denied');
  assert.match(messages.at(-1)!.message, /requires root or CAP_CHOWN/);

  client.chownError = new HandlerStatusError(SFTP_STATUS.OP_UNSUPPORTED, 4, 'Operation unsupported', '');
  await handler.chown('unsupported', '/root/file.txt', 1000, 100);
  assert.equal(messages.at(-1)!.code, 8);
  assert.equal(messages.at(-1)!.errorCode, 'chown_unsupported');
  assert.match(messages.at(-1)!.message, /does not support changing file ownership/);

  client.chownError = new HandlerStatusError(SFTP_STATUS.FAILURE, 4, 'SETSTAT not supported by server', '');
  await handler.chown('failure-unsupported', '/root/file.txt', 1000, 100);
  assert.equal(messages.at(-1)!.errorCode, 'chown_unsupported');

  client.chownError = null;
  client.lstatAttrs = new HandlerStatusError(SFTP_STATUS.NO_SUCH_FILE, 2, 'No such file', '');
  await handler.chown('missing-path', '/root/nope', 1000, 100);
  assert.equal(messages.at(-1)!.code, 2);
  assert.equal(messages.at(-1)!.errorCode, 'chown_not_found');
  assert.match(messages.at(-1)!.message, /does not exist/);
});
