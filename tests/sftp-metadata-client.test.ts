import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SFTPClient, SFTPStatusError } from '../src/ssh/sftp.ts';

const STATVFS_EXTENSION = 'statvfs@openssh.com';

function uint32(value: number): Buffer {
  const result = Buffer.alloc(4); result.writeUInt32BE(value); return result;
}
function uint64(value: number | bigint): Buffer {
  const result = Buffer.alloc(8); result.writeBigUInt64BE(BigInt(value)); return result;
}
function text(value: string): Buffer {
  const bytes = Buffer.from(value); return Buffer.concat([uint32(bytes.length), bytes]);
}
function frame(type: number, ...fields: Uint8Array[]): Buffer {
  const body = Buffer.concat([Buffer.from([type]), ...fields]);
  return Buffer.concat([uint32(body.length), body]);
}
function status(id: number, code = 0, description = ''): Buffer {
  return frame(101, uint32(id), uint32(code), text(description), text(''));
}
async function fixture(extensions: Array<[string, string]> = [], serverIdentification?: string) {
  const sent: Buffer[] = [];
  const client = new SFTPClient(packet => { sent.push(Buffer.from(packet)); }, { serverIdentification });
  const initialized = client.initialize();
  client.feed(frame(2, uint32(3), ...extensions.flatMap(([name, value]) => [text(name), text(value)])));
  await initialized;
  sent.length = 0;
  return { client, sent };
}

test('setstat sends SETSTAT path and attributes and surfaces status failures', async () => {
  const { client, sent } = await fixture();
  try {
    const pending = client.setstat('/tmp/file', { permissions: 0o640 });
    assert.deepEqual(sent, [frame(9, uint32(1), text('/tmp/file'), uint32(0x04), uint32(0o640))]);
    client.feed(status(1));
    await pending;

    const ownership = client.setstat('/tmp/file', { uid: 1000, gid: 1001 });
    assert.deepEqual(sent[1], frame(9, uint32(2), text('/tmp/file'), uint32(0x02), uint32(1000), uint32(1001)));
    client.feed(status(2, 3, 'Permission denied'));
    await assert.rejects(ownership, (error: unknown) => error instanceof SFTPStatusError && error.code === 3);

    const times = client.setstat('/tmp/file', { atime: 111, mtime: 222 });
    assert.deepEqual(sent[2], frame(9, uint32(3), text('/tmp/file'), uint32(0x08), uint32(111), uint32(222)));
    client.feed(status(3));
    await times;
  } finally { client.dispose(); }
});

test('readlink parses NAME response target and rejects malformed responses', async () => {
  const { client, sent } = await fixture();
  try {
    const pending = client.readlink('/tmp/link');
    assert.deepEqual(sent, [frame(19, uint32(1), text('/tmp/link'))]);
    client.feed(frame(104, uint32(1), uint32(1), text('/tmp/target path'), text('/tmp/target path'), uint32(0)));
    assert.equal(await pending, '/tmp/target path');

    const empty = client.readlink('/tmp/link');
    const emptyRejection = assert.rejects(empty, /expected one name/);
    assert.throws(() => client.feed(frame(104, uint32(2), uint32(0))), /expected one name/);
    await emptyRejection;
  } finally { client.dispose(); }
  for (const [packet, pattern] of [
    [frame(104, uint32(1), uint32(2),
      text('one'), text('one'), uint32(0),
      text('two'), text('two'), uint32(0)), /expected one name/],
    [frame(104, uint32(1), uint32(1), text('x'.repeat(4097)), text('x'), uint32(0)), /invalid target/],
  ] as const) {
    const { client } = await fixture();
    try {
      const pending = client.readlink('/tmp/link');
      const rejection = assert.rejects(pending, pattern);
      assert.throws(() => client.feed(packet), pattern);
      await rejection;
    } finally { client.dispose(); }
  }
  {
    const { client } = await fixture();
    try {
      const failed = client.readlink('/tmp/not-a-link');
      client.feed(status(1, 4, 'Failure'));
      await assert.rejects(failed, (error: unknown) => error instanceof SFTPStatusError && error.code === 4);
    } finally { client.dispose(); }
  }
});

test('symlink uses spec order for generic servers and reversed order for OpenSSH', async () => {
  {
    const { client, sent } = await fixture();
    try {
      const pending = client.symlink('/tmp/target', '/tmp/link');
      assert.deepEqual(sent, [frame(20, uint32(1), text('/tmp/link'), text('/tmp/target'))]);
      client.feed(status(1));
      await pending;
    } finally { client.dispose(); }
  }
  {
    const { client, sent } = await fixture([], 'SSH-2.0-OpenSSH_9.8p1');
    try {
      const pending = client.symlink('/tmp/target', '/tmp/link');
      assert.deepEqual(sent, [frame(20, uint32(1), text('/tmp/target'), text('/tmp/link'))]);
      client.feed(status(1, 4, 'Failure'));
      await assert.rejects(pending, SFTPStatusError);
    } finally { client.dispose(); }
  }
});

test('statvfs requires the OpenSSH extension, sends EXTENDED and parses 11 uint64 fields', async () => {
  {
    const { client } = await fixture();
    try {
      assert.throws(() => client.statvfs('/root'), /does not support statvfs/);
    } finally { client.dispose(); }
  }
  {
    const { client, sent } = await fixture([[STATVFS_EXTENSION, '2']]);
    try {
      const pending = client.statvfs('/root');
      assert.deepEqual(sent, [frame(200, uint32(1), text(STATVFS_EXTENSION), text('/root'))]);
      const values = [4096, 4096, 1000, 200, 150, 50, 10, 9, (1n << 60n) + 1n, 0, 255];
      client.feed(frame(201, uint32(1), ...values.map(uint64)));
      assert.deepEqual(await pending, {
        f_bsize: 4096, f_frsize: 4096, f_blocks: 1000, f_bfree: 200, f_bavail: 150,
        f_files: 50, f_ffree: 10, f_favail: 9, f_fsid: '1152921504606846977', f_flag: 0, f_namemax: 255,
      });

      const unsupported = client.statvfs('/root');
      client.feed(status(2, 8, 'Operation unsupported'));
      await assert.rejects(unsupported, (error: unknown) => error instanceof SFTPStatusError && error.code === 8);
    } finally { client.dispose(); }
  }
});
