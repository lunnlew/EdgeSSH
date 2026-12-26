import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readTextRemote } from '../lib/operations.mjs';

function channelWith(messages) {
  const sent = [];
  const queue = [...messages];
  return {
    sent,
    send(message) { sent.push(message); },
    next() {
      if (queue.length === 0) return Promise.reject(new Error('test queue exhausted'));
      return Promise.resolve(queue.shift());
    },
  };
}

test('readTextRemote 按 sftp_read_text 协议收集二进制分片并返回 UTF-8 文本', async () => {
  const bytes = Buffer.from('你好\nworld\n', 'utf8');
  const split = bytes.indexOf(Buffer.from('好')) + 1; // 在“好”的多字节序列中间切开
  const channel = channelWith([
    { type: 'sftp_read_text_start', requestId: 'cli', path: '/tmp/note.txt' },
    bytes.subarray(0, split),
    bytes.subarray(split),
    { type: 'sftp_read_text_result', requestId: 'cli', path: '/tmp/note.txt', size: bytes.length, mtime: 1_790_100_000 },
    { type: 'host_key', ignored: true },
  ]);
  const result = await readTextRemote(channel, '/tmp/note.txt');
  assert.deepEqual(channel.sent, [{ type: 'sftp_read_text', requestId: 'cli', path: '/tmp/note.txt' }]);
  assert.equal(result.path, '/tmp/note.txt');
  assert.equal(result.content, '你好\nworld\n');
  assert.equal(result.size, bytes.length);
  assert.equal(result.mtime, 1_790_100_000);
  assert.deepEqual(result.bytes, bytes);
  assert.equal(JSON.stringify({ ...result, bytes: undefined }).includes('bytes'), false);
});

test('readTextRemote 拒绝超限文本、大小变化和非法编码', async () => {
  const tooLarge = channelWith([
    { type: 'sftp_read_text_start', requestId: 'cli', path: '/big.txt' },
    Buffer.alloc(2 * 1024 * 1024 + 1, 0x61),
  ]);
  await assert.rejects(readTextRemote(tooLarge, '/big.txt'), /2 MiB text read limit/);

  const mismatch = channelWith([
    { type: 'sftp_read_text_start', requestId: 'cli', path: '/a.txt' },
    Buffer.from('abc'),
    { type: 'sftp_read_text_result', requestId: 'cli', path: '/a.txt', size: 4, mtime: null },
  ]);
  await assert.rejects(readTextRemote(mismatch, '/a.txt'), /size changed/);

  const invalid = channelWith([
    { type: 'sftp_read_text_start', requestId: 'cli', path: '/bin.dat' },
    Buffer.from([0xff, 0xfe]),
    { type: 'sftp_read_text_result', requestId: 'cli', path: '/bin.dat', size: 2, mtime: null },
  ]);
  await assert.rejects(readTextRemote(invalid, '/bin.dat'), /valid UTF-8/);

  const premature = channelWith([
    Buffer.from('data'),
  ]);
  await assert.rejects(readTextRemote(premature, '/x'), /before text read started/);
});

test('readTextRemote 透传服务端文本错误字段', async () => {
  const channel = channelWith([
    { type: 'sftp_error', requestId: 'cli', operation: 'read', reason: 'binary', message: 'File appears to be binary' },
  ]);
  await assert.rejects(readTextRemote(channel, '/bin.dat'), error => {
    assert.equal(error.message, 'File appears to be binary');
    assert.equal(error.reason, 'binary');
    assert.equal(error.operation, 'read');
    assert.equal(error.requestId, 'cli');
    return true;
  });
});
