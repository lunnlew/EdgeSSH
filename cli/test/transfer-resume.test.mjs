import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, lstat, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { downloadResumable, downloadToStdoutResumable, uploadResumable } from '../lib/transfer.mjs';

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

  const sourcePermissions = (await stat(path)).mode & 0o777;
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
  assert.equal(starts[0].permissions, sourcePermissions);
  assert.equal(starts[1].permissions, sourcePermissions);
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

test('upload rejects directories and non-regular local sources before connecting', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-upload-kind-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let opens = 0;
  const openChannel = async () => {
    opens++;
    return { channel: scriptedChannel({ send() {}, async next() { throw new Error('should not connect'); } }), close() {} };
  };
  await assert.rejects(uploadResumable(openChannel, directory, '/tmp/dir', false), /is a directory/);
  if (process.platform !== 'win32') {
    const link = join(directory, 'dir-link');
    await symlink(directory, link);
    await assert.rejects(uploadResumable(openChannel, link, '/tmp/dir-link', false), /is a directory/);
  }
  assert.equal(opens, 0);
});

function constantDownloadChannel(source, permissions, mtime = 1) {
  const queue = [
    {
      type: 'sftp_download_start', requestId: 'cli', filename: 'remote.bin',
      ...(permissions === undefined ? {} : { permissions }), size: source.length, mtime,
    },
    source,
    { type: 'sftp_download_done', requestId: 'cli', filename: 'remote.bin', size: source.length },
  ];
  const channel = scriptedChannel({
    send(message) { assert.equal(message.type, 'sftp_download'); },
    async next() {
      const item = queue.shift();
      if (!item) throw new Error('No more scripted download messages');
      return item;
    },
  });
  return { channel, close() {} };
}

test('download applies remote permissions to new local files and keeps existing permissions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-download-mode-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = Buffer.from('mode-content');
  const target = join(directory, 'new.bin');
  await downloadResumable(async () => constantDownloadChannel(source, 0o751), '/tmp/remote.bin', target, false, { retries: 0 });
  assert.deepEqual(await readFile(target), source);
  if (process.platform !== 'win32') {
    assert.equal((await stat(target)).mode & 0o777, 0o751 & ~process.umask() & 0o777);
  }

  const existing = join(directory, 'existing.bin');
  await writeFile(existing, 'old');
  if (process.platform !== 'win32') await chmod(existing, 0o640);
  await downloadResumable(async () => constantDownloadChannel(source, 0o700), '/tmp/remote.bin', existing, true, { retries: 0 });
  assert.deepEqual(await readFile(existing), source);
  if (process.platform !== 'win32') assert.equal((await stat(existing)).mode & 0o777, 0o640);
});

test('download replaces local destination symlinks on force like rsync, keeping the old target', async t => {
  if (process.platform === 'win32') return;
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-download-link-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = Buffer.from('new-content');
  const oldTarget = join(directory, 'old-target');
  await writeFile(oldTarget, 'keep');
  const link = join(directory, 'download-link');
  await symlink(oldTarget, link);
  await downloadResumable(async () => constantDownloadChannel(source, 0o700), '/tmp/remote.bin', link, true, { retries: 0 });
  assert.equal((await lstat(link)).isSymbolicLink(), false);
  assert.deepEqual(await readFile(link), source);
  assert.equal(await readFile(oldTarget, 'utf8'), 'keep');
  assert.equal((await stat(link)).mode & 0o777, 0o700 & ~process.umask() & 0o777);
});

test('download rejects non-force existing destinations and force directories before opening a channel', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-download-target-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const existing = join(directory, 'existing.bin');
  await writeFile(existing, 'old');
  let opens = 0;
  const openChannel = async () => {
    opens++;
    return { channel: scriptedChannel({ send() {}, async next() { throw new Error('should not connect'); } }), close() {} };
  };
  await assert.rejects(downloadResumable(openChannel, '/tmp/remote.bin', existing, false), /already exists; use --force/);
  await assert.rejects(downloadResumable(openChannel, '/tmp/remote.bin', directory, true), /destination is a directory/);
  assert.equal(opens, 0);
  assert.equal(await readFile(existing, 'utf8'), 'old');
});

test('download rejects invalid or changed remote permissions instead of retrying', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-download-perm-change-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const invalid = Buffer.from('bad');
  let invalidRetries = 0;
  await assert.rejects(
    downloadResumable(
      async () => constantDownloadChannel(invalid, 0o100644),
      '/tmp/remote.bin',
      join(directory, 'invalid.bin'),
      false,
      { retries: 2, onRetry() { invalidRetries++; } },
    ),
    /Invalid remote file permissions/,
  );
  assert.equal(invalidRetries, 0);
  await assert.rejects(lstat(join(directory, 'invalid.bin')), { code: 'ENOENT' });

  const source = Buffer.alloc(2 * CHUNK, 5);
  const opened = [];
  const retries = [];
  const openChannel = async attempt => {
    opened.push(attempt);
    const queue = [{
      type: 'sftp_download_start', requestId: 'cli', filename: 'remote.bin',
      permissions: attempt === 0 ? 0o644 : 0o755, size: source.length, mtime: 1,
    }];
    if (attempt === 1) queue.push({ type: 'sftp_download_done', requestId: 'cli', filename: 'remote.bin', size: source.length });
    let failure = null;
    const channel = {
      send(message) { assert.equal(message.type, 'sftp_download'); },
      async until(type, onMessage) {
        for (;;) {
          const item = queue.shift();
          if (!item) {
            if (failure) throw failure;
            throw new Error('No more scripted download messages');
          }
          if (item.type === 'sftp_download_start') {
            await onMessage(item);
            if (attempt === 0) {
              await onMessage(source.subarray(0, CHUNK));
              failure = retryableError('WebSocket transport failed');
            } else {
              await onMessage(source.subarray(CHUNK));
              queue.unshift({ type: 'sftp_download_done', requestId: 'cli', filename: 'remote.bin', size: source.length });
            }
            continue;
          }
          if (item.type === type) return item;
          await onMessage?.(item);
        }
      },
    };
    return { channel, close() {} };
  };
  const target = join(directory, 'out.bin');
  await assert.rejects(downloadResumable(openChannel, '/tmp/remote.bin', target, false, {
    retries: 2,
    onRetry: (attempt, max, error) => retries.push({ attempt, max, message: error.message }),
  }), /Remote file permissions changed during download/);
  assert.deepEqual(opened, [0, 1]);
  assert.deepEqual(retries, [{ attempt: 1, max: 2, message: 'WebSocket transport failed' }]);
  await assert.rejects(lstat(target), { code: 'ENOENT' });
});

test('download enforces the 2 GiB limit from server metadata and accepts the exact boundary', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-download-limit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const limit = 2 * 1024 * 1024 * 1024;
  let opens = 0;
  const openChannel = async () => {
    opens++;
    const queue = [
      { type: 'sftp_download_start', requestId: 'cli', filename: 'huge.bin', size: limit + 1, mtime: 1 },
      { type: 'sftp_download_done', requestId: 'cli', filename: 'huge.bin', size: limit + 1 },
    ];
    return {
      channel: scriptedChannel({
        send(message) { assert.equal(message.type, 'sftp_download'); },
        async next() { return queue.shift(); },
      }),
      close() {},
    };
  };
  const target = join(directory, 'huge.bin');
  await assert.rejects(downloadResumable(openChannel, '/tmp/huge.bin', target, false, {
    retries: 3,
    onRetry() { assert.fail('download size limit must not retry'); },
  }), /File exceeds 2 GiB/);
  assert.equal(opens, 1);
  await assert.rejects(lstat(target), { code: 'ENOENT' });

  const boundaryQueue = [
    { type: 'sftp_download_start', requestId: 'cli', filename: 'limit.bin', size: limit, mtime: 1 },
    { type: 'sftp_error', operation: 'download', message: 'Remote read failed' },
  ];
  await assert.rejects(downloadResumable(async () => ({
    channel: scriptedChannel({
      send(message) { assert.equal(message.type, 'sftp_download'); },
      async next() { return boundaryQueue.shift() ?? { type: 'sftp_error', operation: 'download', message: 'Remote read failed' }; },
    }),
    close() {},
  }), '/tmp/limit.bin', join(directory, 'limit.bin'), false, { retries: 0 }), /Remote read failed/);
});

test('download retries are capped and aborting the transfer stops backoff', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-download-retry-guard-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const controller = new AbortController();
  let opens = 0;
  let maxSeen = 0;
  const target = join(directory, 'retry.bin');
  await assert.rejects(downloadResumable(async () => {
    opens++;
    return {
      channel: scriptedChannel({
        send() {},
        async next() { throw retryableError('WebSocket transport failed'); },
      }),
      close() {},
    };
  }, '/tmp/retry.bin', target, false, {
    retries: 99,
    signal: controller.signal,
    onRetry(_attempt, max) {
      maxSeen = max;
      controller.abort(new Error('transfer time budget exhausted'));
    },
  }), /transfer time budget exhausted/);
  assert.equal(maxSeen, 10);
  assert.equal(opens, 1);
  await assert.rejects(lstat(target), { code: 'ENOENT' });
});
