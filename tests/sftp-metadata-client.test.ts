import assert from 'node:assert/strict';
import { test } from 'node:test';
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
function status(id: number, code = 0, description = ''): Buffer {
  return frame(101, uint32(id), uint32(code), text(description), text(''));
}
async function fixture() {
  const sent: Buffer[] = [];
  const client = new SFTPClient(packet => { sent.push(Buffer.from(packet)); });
  const initialized = client.initialize();
  client.feed(frame(2, uint32(3)));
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

    const denied = client.setstat('/tmp/file', { permissions: 0o600 });
    assert.deepEqual(sent[1], frame(9, uint32(2), text('/tmp/file'), uint32(0x04), uint32(0o600)));
    client.feed(status(2, 3, 'Permission denied'));
    await assert.rejects(denied, (error: unknown) => error instanceof SFTPStatusError && error.code === 3);
  } finally { client.dispose(); }
});
