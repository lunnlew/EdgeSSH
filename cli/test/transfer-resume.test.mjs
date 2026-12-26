import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { downloadResumable, downloadToStdoutResumable, uploadResumable } from '../lib/operations.mjs';

const CHUNK = 64 * 1024;

function retryableError(message) {
  const error = new Error(message);
  error.retryable = true;
  return error;
}

function scriptedChannel({ send, next }) {
  return {
    send,
    async until(type, onMessage) {
      for (;;) {
        const message = await next();
        if (message.type === 'error' || message.type === 'sftp_error') throw new Error(message.message || 'EdgeSSH operation failed');
        if (message.type === type) return message;
        await onMessage?.(message);
      }
    },
  };
}

async function fixtureFile(t, size) {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-resume-unit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.bin');
  const file = await open(path, 'w');
  const pattern = Buffer.alloc(size);
  for (let index = 0; index < size; index++) pattern[index] = (index * 37 + 11) & 0xff;
  await file.write(pattern, 0, size, 0);
  await file.close();
  return { path, directory, bytes: pattern };
}

test('resumable upload reconnects and continues from the server partial offset', async t => {
  const size = 3 * CHUNK + 7;
  const { path, bytes } = await fixtureFile(t, size);
  const remote = [];
  let remoteBytes = 0;
  const starts = [];
  const opened = [];
  const closed = [];
  const retries = [];

  const openChannel = async attempt => {
    opened.push(attempt);
    let pendingEnds = [];
    let progressCount = 0;
    const channel = {
      ready: null,
      ended: false,
      send(value) {
        if (Buffer.isBuffer(value)) {
          remote.push(Buffer.from(value));
          remoteBytes += value.length;
          pendingEnds.push(remoteBytes);
          return;
        }
        if (value.type === 'sftp_upload_start') {
          starts.push(value);
          pendingEnds = [];
          channel.ready = attempt === 0
            ? { maxInFlightChunks: 1 }
            : { offset: remoteBytes, maxInFlightChunks: 8 };
        } else if (value.type === 'sftp_upload_end') {
          channel.ended = true;
        }
      },
      async until(type) {
        if (type === 'sftp_upload_ready') return channel.ready;
        if (type === 'sftp_upload_progress') {
          progressCount++;
          if (attempt === 0 && progressCount === 2) throw retryableError('Connection closed before completion (1006)');
          const loaded = pendingEnds.shift();
          assert.ok(loaded !== undefined);
          return { loaded };
        }
        if (type === 'sftp_upload_complete') {
          assert.equal(channel.ended, true);
          return { size: remoteBytes };
        }
        assert.fail(`Unexpected wait for ${type}`);
      },
    };
    return {
      channel,
      close() { closed.push(attempt); },
    };
  };

  const result = await uploadResumable(openChannel, path, '/tmp/fixture.bin', false, {
    retries: 2,
    onRetry: (attempt, max, error) => retries.push({ attempt, max, message: error.message }),
  });
  assert.equal(result.size, size);
  assert.equal(remoteBytes, size);
  assert.equal(createHash('sha256').update(Buffer.concat(remote)).digest('hex'), createHash('sha256').update(bytes).digest('hex'));
  assert.equal(opened.length, 2);
  assert.deepEqual(closed, [0, 1]);
  assert.equal(starts.length, 2);
  assert.equal(starts[0].resume, undefined);
  assert.equal(starts[1].resume, true);
  assert.equal(starts[1].uploadId, starts[0].uploadId);
  assert.match(starts[0].uploadId, /^[A-Za-z0-9_-]{16,64}$/);
  assert.deepEqual(retries, [{ attempt: 1, max: 2, message: 'Connection closed before completion (1006)' }]);
});

test('resumable download keeps received bytes and requests the remaining offset', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-resume-download-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const local = join(directory, 'remote.bin');
  const total = 2 * CHUNK + 12345;
  const source = Buffer.alloc(total);
  for (let index = 0; index < total; index++) source[index] = (index * 13 + 5) & 0xff;
  const requests = [];
  const opened = [];
  const closed = [];
  const mtime = 1_790_100_000;

  const openChannel = async attempt => {
    opened.push(attempt);
    const queue = [];
    let failure = null;
    const channel = scriptedChannel({
      send(message) {
        assert.equal(message.type, 'sftp_download');
        requests.push(message);
        if (attempt === 0) {
          queue.push({ type: 'sftp_download_start', requestId: 'cli', filename: 'remote.bin', size: total, mtime });
          queue.push(source.subarray(0, CHUNK));
          failure = retryableError('WebSocket transport failed');
        } else {
          queue.push({ type: 'sftp_download_start', requestId: 'cli', filename: 'remote.bin', size: total, mtime });
          queue.push(source.subarray(CHUNK, 2 * CHUNK));
          queue.push(source.subarray(2 * CHUNK));
          queue.push({ type: 'sftp_download_done', requestId: 'cli', filename: 'remote.bin', size: total });
        }
      },
      async next() {
        const item = queue.shift();
        if (item) return item;
        if (failure) throw failure;
        throw new Error('No more scripted download messages');
      },
    });
    return { channel, close() { closed.push(attempt); } };
  };

  const result = await downloadResumable(openChannel, '/tmp/remote.bin', local, false, { retries: 2 });
  assert.equal(result.size, total);
  assert.deepEqual(await readFile(local), source);
  assert.equal(opened.length, 2);
  assert.deepEqual(closed, [0, 1]);
  assert.equal(requests[0].offset, 0);
  assert.equal(requests[0].expectedSize, undefined);
  assert.equal(requests[1].offset, CHUNK);
  assert.equal(requests[1].expectedSize, total);
  assert.equal(requests[1].expectedMtime, mtime);
});

test('server-side transfer errors are not retried, and retry exhaustion surfaces the last error', async t => {
  const size = CHUNK;
  const { path, directory } = await fixtureFile(t, size);
  const local = join(directory, 'out.bin');
  let opens = 0;

  await assert.rejects(
    uploadResumable(async () => {
      opens++;
      const channel = scriptedChannel({
        send() { /* ignore */ },
        async next() { return { type: 'sftp_error', operation: 'upload', message: 'Permission denied' }; },
      });
      return { channel, close() {} };
    }, path, '/tmp/denied.bin', false, { retries: 3 }),
    /Permission denied/,
  );
  assert.equal(opens, 1);

  opens = 0;
  await assert.rejects(
    uploadResumable(async () => {
      opens++;
      const channel = scriptedChannel({
        send() { /* ignore */ },
        async next() { throw retryableError('Connection closed before completion (1006)'); },
      });
      return { channel, close() {} };
    }, path, '/tmp/fail.bin', false, { retries: 1, onRetry() {} }),
    /Connection closed/,
  );
  assert.equal(opens, 2);
});

test('stdout download streams raw bytes and resumes at the already emitted offset', async () => {
  const total = 2 * CHUNK + 12345;
  const source = Buffer.alloc(total);
  for (let index = 0; index < total; index++) source[index] = (index * 17 + 3) & 0xff;
  const requests = [];
  const opened = [];
  const closed = [];
  const retries = [];
  const mtime = 1_790_100_001;
  const chunks = [];
  const stdout = new Writable({
    write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); },
  });

  const openChannel = async attempt => {
    opened.push(attempt);
    const queue = [];
    let failure = null;
    const channel = scriptedChannel({
      send(message) {
        assert.equal(message.type, 'sftp_download');
        requests.push(message);
        if (attempt === 0) {
          queue.push({ type: 'sftp_download_start', requestId: 'cli', filename: 'remote.bin', size: total, mtime });
          queue.push(source.subarray(0, CHUNK));
          failure = retryableError('WebSocket transport failed');
        } else {
          queue.push({ type: 'sftp_download_start', requestId: 'cli', filename: 'remote.bin', size: total, mtime });
          queue.push(source.subarray(CHUNK, 2 * CHUNK));
          queue.push(source.subarray(2 * CHUNK));
          queue.push({ type: 'sftp_download_done', requestId: 'cli', filename: 'remote.bin', size: total });
        }
      },
      async next() {
        const item = queue.shift();
        if (item) return item;
        if (failure) throw failure;
        throw new Error('No more scripted download messages');
      },
    });
    return { channel, close() { closed.push(attempt); } };
  };

  const result = await downloadToStdoutResumable(openChannel, '/tmp/remote.bin', {
    retries: 2,
    onRetry: (attempt, max, error) => retries.push({ attempt, max, message: error.message }),
  }, { stdout });
  assert.deepEqual(result, { path: '-', size: total });
  assert.deepEqual(Buffer.concat(chunks), source);
  assert.equal(opened.length, 2);
  assert.deepEqual(closed, [0, 1]);
  assert.equal(requests[0].offset, 0);
  assert.equal(requests[0].expectedSize, undefined);
  assert.equal(requests[1].offset, CHUNK);
  assert.equal(requests[1].expectedSize, total);
  assert.equal(requests[1].expectedMtime, mtime);
  assert.deepEqual(retries, [{ attempt: 1, max: 2, message: 'WebSocket transport failed' }]);
});

test('stdout download write failures are not retried', async () => {
  const source = Buffer.alloc(2 * CHUNK, 7);
  let opens = 0, writes = 0;
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      writes++;
      if (writes === 1) callback();
      else callback(new Error('broken pipe'));
    },
  });
  await assert.rejects(downloadToStdoutResumable(async () => {
    opens++;
    const queue = [
      { type: 'sftp_download_start', requestId: 'cli', filename: 'remote.bin', size: source.length, mtime: 1 },
      source.subarray(0, CHUNK),
      source.subarray(CHUNK),
      { type: 'sftp_download_done', requestId: 'cli', filename: 'remote.bin', size: source.length },
    ];
    const channel = scriptedChannel({
      send(message) { assert.equal(message.type, 'sftp_download'); },
      async next() { return queue.shift(); },
    });
    return { channel, close() {} };
  }, '/tmp/remote.bin', { retries: 3, onRetry() { assert.fail('stdout write failure must not retry'); } }, { stdout }),
  /Unable to write download to stdout: broken pipe/);
  assert.equal(opens, 1);
});
