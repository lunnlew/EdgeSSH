import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadDirectoryResumable, uploadDirectoryResumable } from '../lib/operations.mjs';

const CHUNK = 64 * 1024;

function retryableError(message) {
  const error = new Error(message);
  error.retryable = true;
  return error;
}

function normalizeRemote(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) throw new Error(`Fake remote requires absolute path: ${path}`);
  const trimmed = path.replace(/\/+$/, '');
  return trimmed || '/';
}

function parentPath(path) {
  if (path === '/') return null;
  const index = path.lastIndexOf('/');
  return index <= 0 ? '/' : path.slice(0, index);
}

function baseName(path) {
  return path === '/' ? '' : path.slice(path.lastIndexOf('/') + 1);
}

class FakeFs {
  constructor() {
    this.nodes = new Map([['/', { type: 'directory' }]]);
  }

  ensureDir(path) {
    let current = '';
    for (const part of normalizeRemote(path).split('/').filter(Boolean)) {
      current = `${current}/${part}`;
      if (!this.nodes.has(current)) this.nodes.set(current, { type: 'directory' });
    }
  }

  addDir(path) {
    this.ensureDir(path);
  }

  addFile(path, content, options = {}) {
    const normalized = normalizeRemote(path);
    this.ensureDir(parentPath(normalized));
    const buffer = Buffer.from(content);
    this.nodes.set(normalized, {
      type: 'file', content: buffer, mtime: options.mtime ?? 1_790_100_000,
      ...(options.reportedSize === undefined ? {} : { reportedSize: options.reportedSize }),
    });
  }

  addSymlink(path) {
    const normalized = normalizeRemote(path);
    this.ensureDir(parentPath(normalized));
    this.nodes.set(normalized, { type: 'symlink' });
  }

  fileText(path) {
    const node = this.nodes.get(normalizeRemote(path));
    assert.ok(node && node.type === 'file', `expected file ${path}`);
    return node.content.toString('utf8');
  }

  list(path) {
    const normalized = normalizeRemote(path);
    const node = this.nodes.get(normalized);
    if (!node) throw new Error('No such file');
    if (node.type !== 'directory') throw new Error('Failure');
    const entries = [];
    for (const [full, child] of this.nodes) {
      if (full === normalized || parentPath(full) !== normalized) continue;
      entries.push({
        name: baseName(full),
        type: child.type,
        size: child.type === 'file' ? (child.reportedSize ?? child.content.length) : 0,
        mtime: child.mtime ?? 0,
        permissions: '0644',
      });
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    return { path: normalized, entries, isTruncated: false };
  }

  mkdirp(path) {
    const normalized = normalizeRemote(path);
    let current = '';
    for (const part of normalized.split('/').filter(Boolean)) {
      current = `${current}/${part}`;
      const existing = this.nodes.get(current);
      if (existing && existing.type !== 'directory') throw Object.assign(new Error('A remote path component exists and is not a directory'), { conflict: true });
      if (!existing) this.nodes.set(current, { type: 'directory' });
    }
  }
}

function createFakeChannel(fs, attempt, hooks = {}) {
  const queue = [];
  let failure = null;
  let upload = null;

  const push = (message) => queue.push(message);
  const pushError = (message) => push({ type: 'sftp_error', ...message });

  function handleJson(message) {
    const requestId = message.requestId;
    switch (message.type) {
      case 'sftp_list': {
        try {
          const listing = fs.list(message.path);
          push({ type: 'sftp_list_result', requestId, ...listing });
        } catch (error) {
          pushError({ requestId, operation: 'list', message: error.message });
        }
        return;
      }
      case 'sftp_mkdirp': {
        try {
          fs.mkdirp(message.path);
          push({ type: 'sftp_mkdirp_result', requestId, path: message.path, success: true });
        } catch (error) {
          pushError({ requestId, operation: 'mkdirp', message: error.message, ...(error.conflict ? { conflict: true } : {}) });
        }
        return;
      }
      case 'sftp_upload_start': {
        const path = normalizeRemote(message.path);
        if (typeof message.uploadId !== 'string') {
          pushError({ requestId, operation: 'upload', message: 'Invalid upload identifier' });
          return;
        }
        if (!message.overwrite && fs.nodes.has(path)) {
          pushError({ requestId, operation: 'upload', conflict: true, message: 'The destination file already exists' });
          return;
        }
        let state = fs.uploads.get(message.uploadId);
        if (message.resume === true && state) {
          assert.equal(state.path, path);
          assert.equal(state.size, message.size);
        } else {
          state = {
            uploadId: message.uploadId, requestId, path, size: message.size, overwrite: message.overwrite,
            data: Buffer.alloc(0),
          };
          fs.uploads.set(message.uploadId, state);
        }
        upload = { ...state, requestId };
        push({
          type: 'sftp_upload_ready', requestId, path, size: state.size,
          offset: message.resume === true && state.data ? state.data.length : state.data.length,
          maxInFlightChunks: 8,
        });
        return;
      }
      case 'sftp_upload_end': {
        if (!upload) {
          pushError({ requestId, operation: 'upload', message: 'No matching upload is in progress' });
          return;
        }
        if (upload.data.length !== upload.size) {
          pushError({ requestId, operation: 'upload', message: 'Upload ended before the declared size was received' });
          return;
        }
        if (!upload.overwrite && fs.nodes.has(upload.path)) {
          fs.uploads.delete(upload.uploadId);
          pushError({ requestId, operation: 'upload', conflict: true, message: 'The destination file already exists' });
          return;
        }
        fs.clock = (fs.clock ?? 1_790_100_000) + 1;
        fs.nodes.set(upload.path, { type: 'file', content: upload.data, mtime: fs.clock });
        fs.uploads.delete(upload.uploadId);
        push({ type: 'sftp_upload_complete', requestId, path: upload.path, size: upload.data.length, mtime: fs.clock });
        upload = null;
        return;
      }
      case 'sftp_upload_cancel': {
        if (upload) fs.uploads.delete(upload.uploadId);
        upload = null;
        push({ type: 'sftp_upload_cancelled', requestId });
        return;
      }
      case 'sftp_download': {
        const path = normalizeRemote(message.path);
        const node = fs.nodes.get(path);
        if (!node || node.type !== 'file') {
          pushError({ requestId, operation: 'download', message: 'No such file' });
          return;
        }
        const size = node.reportedSize ?? node.content.length;
        if (message.expectedSize !== undefined && message.expectedSize !== size) {
          pushError({ requestId, operation: 'download', conflict: true, message: 'The remote file size changed since the download started' });
          return;
        }
        if (message.expectedMtime !== undefined && message.expectedMtime !== node.mtime) {
          pushError({ requestId, operation: 'download', conflict: true, message: 'The remote file was modified since the download started' });
          return;
        }
        const offset = Number.isSafeInteger(message.offset) ? message.offset : 0;
        if (offset < 0 || offset > size) {
          pushError({ requestId, operation: 'download', message: 'Invalid download offset' });
          return;
        }
        const calls = hooks.downloadCounter ?? 0;
        hooks.downloadCounter = calls + 1;
        push({
          type: 'sftp_download_start', requestId, filename: baseName(path), size, offset, mtime: node.mtime,
        });
        const dropNow = hooks.dropDownloadAt === calls;
        const chunkSize = dropNow ? Math.min(CHUNK, node.content.length - offset) : node.content.length - offset;
        let position = offset;
        while (position < offset + chunkSize) {
          const end = Math.min(offset + chunkSize, position + CHUNK);
          push(node.content.subarray(position, end));
          position = end;
        }
        if (dropNow) {
          failure = retryableError('Connection closed before completion (1006)');
          return;
        }
        push({ type: 'sftp_download_progress', requestId, loaded: position, total: size });
        push({ type: 'sftp_download_done', requestId, filename: baseName(path), size: position });
        return;
      }
      default:
        throw new Error(`Fake channel does not support ${message.type}`);
    }
  }

  return {
    send(value) {
      if (Buffer.isBuffer(value)) {
        if (!upload) throw new Error('No upload in progress');
        upload.data = Buffer.concat([upload.data, value]);
        fs.uploads.get(upload.uploadId).data = upload.data;
        const progress = {
          type: 'sftp_upload_progress', requestId: upload.requestId, loaded: upload.data.length, total: upload.size,
        };
        fs.requests.push({ attempt, ...progress });
        push(progress);
        return;
      }
      fs.requests.push({ attempt, ...value });
      handleJson(value);
    },
    async until(type, onMessage, accept) {
      for (;;) {
        const item = queue.shift();
        if (item !== undefined) {
          if (!Buffer.isBuffer(item) && (item.type === 'error' || item.type === 'sftp_error')) {
            throw new Error(item.message || 'EdgeSSH operation failed');
          }
          if (!Buffer.isBuffer(item) && item.type === type && (!accept || accept(item))) return item;
          await onMessage?.(item);
          continue;
        }
        if (failure) throw failure;
        throw new Error(`No scripted response for ${type}`);
      }
    },
    close() { /* simulated socket */ },
  };
}

function fakeOpenChannel(fs, hooks = {}) {
  const openChannel = async attempt => {
    fs.openAttempts = fs.openAttempts ?? [];
    fs.openAttempts.push(attempt);
    const channel = createFakeChannel(fs, attempt, hooks);
    return {
      channel,
      close() {
        fs.closedAttempts = fs.closedAttempts ?? [];
        fs.closedAttempts.push(attempt);
      },
    };
  };
  return openChannel;
}

function setupFs() {
  const fs = new FakeFs();
  fs.uploads = new Map();
  fs.requests = [];
  return fs;
}

async function localFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-recursive-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function createLocalTree(root) {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'a.txt'), 'aaa');
  await mkdir(join(root, 'sub'), { recursive: true });
  await mkdir(join(root, 'empty'), { recursive: true });
  await writeFile(join(root, 'sub', 'b.txt'), 'bbbb');
  let symlinkCreated = true;
  try {
    await symlink(join(root, 'a.txt'), join(root, 'link.txt'));
  } catch (error) {
    if (error?.code === 'EEXIST') symlinkCreated = false;
    else if (process.platform === 'win32' && (error?.code === 'EPERM' || error?.code === 'EACCES')) symlinkCreated = false;
    else throw error;
  }
  return symlinkCreated;
}

test('递归上传创建目录树、逐文件传输并在完成后汇总，多个文件复用同一通道', async t => {
  const directory = await localFixture(t);
  const source = join(directory, 'source');
  const symlinkCreated = await createLocalTree(source);
  const fs = setupFs();
  const result = await uploadDirectoryResumable(fakeOpenChannel(fs), source, '/remote/out/', false, { retries: 0 });
  assert.deepEqual(result, {
    path: '/remote/out', files: 2, directories: 2,
    skipped: symlinkCreated ? 1 : 0, size: 7,
  });
  assert.equal(fs.fileText('/remote/out/a.txt'), 'aaa');
  assert.equal(fs.fileText('/remote/out/sub/b.txt'), 'bbbb');
  assert.equal(fs.nodes.get('/remote/out/empty').type, 'directory');
  assert.equal(fs.openAttempts.length, 1);
  assert.equal(fs.uploads.size, 0);
  assert.equal(fs.requests.some((request) => request.type === 'sftp_mkdirp' && request.path === '/remote/out'), true);
  assert.equal(fs.requests.some((request) => request.type === 'sftp_upload_start' && request.path === '/remote/out/sub/b.txt'), true);
});

test('递归上传默认拒绝覆盖已有文件，--force 才替换，--recursive 目标已存在目录可继续写入', async t => {
  const directory = await localFixture(t);
  const source = join(directory, 'source');
  await mkdir(join(source, 'sub'), { recursive: true });
  await writeFile(join(source, 'a.txt'), 'new');
  await writeFile(join(source, 'sub', 'b.txt'), 'new-b');
  const fs = setupFs();
  fs.addFile('/remote/out/a.txt', 'old');
  await assert.rejects(
    uploadDirectoryResumable(fakeOpenChannel(fs), source, '/remote/out', false, { retries: 0 }),
    /destination file already exists/,
  );
  assert.equal(fs.fileText('/remote/out/a.txt'), 'old');
  const result = await uploadDirectoryResumable(fakeOpenChannel(fs), source, '/remote/out', true, { retries: 0 });
  assert.equal(result.files, 2);
  assert.equal(fs.fileText('/remote/out/a.txt'), 'new');
  assert.equal(fs.fileText('/remote/out/sub/b.txt'), 'new-b');
});

test('递归上传在连接本地文件系统前拒绝过深的本地目录', async t => {
  const directory = await localFixture(t);
  const source = join(directory, 'deep');
  let current = source;
  const parts = [];
  for (let depth = 0; depth <= 64; depth++) {
    const next = join(current, 'd');
    parts.push(next);
    current = next;
  }
  await mkdir(current, { recursive: true });
  const fs = setupFs();
  await assert.rejects(
    uploadDirectoryResumable(fakeOpenChannel(fs), source, '/remote/deep', false, { retries: 0 }),
    /too deep for recursive upload/,
  );
  assert.equal(fs.openAttempts ?? undefined, undefined);
});

test('递归上传拒绝超过 2 GiB 总量的本地目录', async t => {
  const directory = await localFixture(t);
  const source = join(directory, 'big');
  await mkdir(source, { recursive: true });
  const { open: openFile } = await import('node:fs/promises');
  // 稀疏文件不需要实际写入数据，单文件各 1.2 GiB，但合计超过 2 GiB 上限。
  for (const name of ['huge1.bin', 'huge2.bin']) {
    const file = await openFile(join(source, name), 'w');
    try {
      await file.truncate(1200 * 1024 * 1024);
    } finally { await file.close(); }
  }
  const fs = setupFs();
  await assert.rejects(
    uploadDirectoryResumable(fakeOpenChannel(fs), source, '/remote/big', false, { retries: 0 }),
    /Directory upload exceeds the 2 GiB limit/,
  );
  assert.equal(fs.openAttempts ?? undefined, undefined);
});

test('递归下载创建本地目录树、跳过符号链接并汇总，多个文件复用同一通道', async t => {
  const directory = await localFixture(t);
  const target = join(directory, 'out');
  const fs = setupFs();
  fs.addDir('/remote');
  fs.addDir('/remote/empty');
  fs.addDir('/remote/sub');
  fs.addFile('/remote/a.txt', 'hello ');
  fs.addFile('/remote/sub/b.txt', 'world');
  fs.addSymlink('/remote/link');
  const result = await downloadDirectoryResumable(fakeOpenChannel(fs), '/remote', target, false, { retries: 0 });
  assert.deepEqual(result, { path: target, files: 2, directories: 2, skipped: 1, size: 11 });
  assert.equal(await readFile(join(target, 'a.txt'), 'utf8'), 'hello ');
  assert.equal(await readFile(join(target, 'sub', 'b.txt'), 'utf8'), 'world');
  assert.equal((await lstat(join(target, 'empty'))).isDirectory(), true);
  await assert.rejects(lstat(join(target, 'link')), { code: 'ENOENT' });
  assert.equal(fs.openAttempts.length, 1);
  const downloaded = fs.requests.filter((request) => request.type === 'sftp_download');
  assert.deepEqual(downloaded.map((request) => request.path), ['/remote/a.txt', '/remote/sub/b.txt']);
});

test('递归下载本地目标已存在时默认拒绝，--force 才写入并覆盖已有文件', async t => {
  const directory = await localFixture(t);
  const target = join(directory, 'out');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'a.txt'), 'old');
  const fs = setupFs();
  fs.addFile('/remote/a.txt', 'new');
  await assert.rejects(
    downloadDirectoryResumable(fakeOpenChannel(fs), '/remote', target, false, { retries: 0 }),
    /already exists; use --force/,
  );
  assert.equal(fs.openAttempts ?? undefined, undefined);
  assert.equal(await readFile(join(target, 'a.txt'), 'utf8'), 'old');
  const result = await downloadDirectoryResumable(fakeOpenChannel(fs), '/remote', target, true, { retries: 0 });
  assert.equal(result.files, 1);
  assert.equal(await readFile(join(target, 'a.txt'), 'utf8'), 'new');
});

test('递归下载在单文件超过 64 MiB 或总量超过 64 MiB 时于下载前拒绝', async t => {
  for (const [files, expected] of [
    [[['/remote/huge.bin', 64 * 1024 * 1024 + 1]], /File exceeds 64 MiB/],
    [[['/remote/a.bin', 40 * 1024 * 1024], ['/remote/b.bin', 40 * 1024 * 1024]], /Directory download exceeds the 64 MiB limit/],
  ]) {
    const directory = await localFixture(t);
    const target = join(directory, 'out');
    const fs = setupFs();
    for (const [path, size] of files) fs.addFile(path, 'tiny', { reportedSize: size });
    await assert.rejects(
      downloadDirectoryResumable(fakeOpenChannel(fs), '/remote', target, false, { retries: 0 }),
      expected,
    );
    assert.equal(fs.openAttempts.length, 1);
    assert.equal(fs.requests.some((request) => request.type === 'sftp_download'), false);
    await assert.rejects(lstat(target), { code: 'ENOENT' });
  }
});

test('递归下载拒绝无法安全表示的远端文件名，且不创建本地目标或发起下载', async t => {
  const directory = await localFixture(t);
  const target = join(directory, 'out');
  const fs = setupFs();
  fs.addFile('/remote/evil\\name.txt', 'x');
  await assert.rejects(
    downloadDirectoryResumable(fakeOpenChannel(fs), '/remote', target, false, { retries: 0 }),
    /Invalid remote entry name/,
  );
  assert.equal(fs.openAttempts.length, 1);
  assert.equal(fs.requests.some((request) => request.type === 'sftp_download'), false);
  await assert.rejects(lstat(target), { code: 'ENOENT' });
});

test('递归下载中途断线时只续传当前文件，后续文件复用新通道且不重复下载', async t => {
  const directory = await localFixture(t);
  const target = join(directory, 'out');
  const fs = setupFs();
  const big = Buffer.alloc(150_000);
  for (let index = 0; index < big.length; index++) big[index] = index % 251;
  fs.addFile('/remote/a.txt', 'small');
  fs.addFile('/remote/big.bin', big);
  const hooks = { downloadCounter: 0, dropDownloadAt: 1 };
  const retries = [];
  const result = await downloadDirectoryResumable(fakeOpenChannel(fs, hooks), '/remote', target, false, {
    retries: 2,
    onRetry: (attempt, max, error) => retries.push({ attempt, max, message: error.message }),
  });
  assert.equal(result.files, 2);
  assert.equal(result.size, 5 + big.length);
  assert.equal(await readFile(join(target, 'a.txt'), 'utf8'), 'small');
  assert.deepEqual(await readFile(join(target, 'big.bin')), big);
  assert.equal(fs.openAttempts.length, 2);
  assert.deepEqual(fs.closedAttempts, [0, 1]);
  const downloads = fs.requests.filter((request) => request.type === 'sftp_download');
  assert.deepEqual(downloads.map((request) => [request.path, request.offset]), [
    ['/remote/a.txt', 0],
    ['/remote/big.bin', 0],
    ['/remote/big.bin', CHUNK],
  ]);
  assert.deepEqual(downloads[2].expectedSize, big.length);
  assert.equal(downloads[2].expectedMtime, 1_790_100_000);
  assert.deepEqual(retries, [{ attempt: 1, max: 2, message: 'big.bin: Connection closed before completion (1006)' }]);
});

test('递归上传中途断线后复用 uploadId 续传当前文件，且后续文件继续复用会话', async t => {
  const directory = await localFixture(t);
  const source = join(directory, 'source');
  await mkdir(source, { recursive: true });
  const big = Buffer.alloc(150_000);
  for (let index = 0; index < big.length; index++) big[index] = (index * 7 + 3) % 251;
  await writeFile(join(source, 'a.txt'), 'small');
  await writeFile(join(source, 'big.bin'), big);
  const fs = setupFs();
  const hooks = { dropUploadAt: 1, uploadCounter: 0 };
  // 模拟第一个文件上传完成后的第二个文件首块写完后断线：第二次 upload_start 需要携带 resume。
  const originalCreate = createFakeChannel;
  const openChannel = async attempt => {
    fs.openAttempts = fs.openAttempts ?? [];
    fs.openAttempts.push(attempt);
    const channel = originalCreate(fs, attempt, hooks);
    const originalSend = channel.send.bind(channel);
    channel.send = value => {
      if (Buffer.isBuffer(value) && hooks.dropPending) {
        hooks.dropPending = false;
        // 让这一块落盘并确认，再在下一块前模拟连接断开。
        originalSend(value);
        hooks.failOnNextWait = true;
        return;
      }
      originalSend(value);
      if (!Buffer.isBuffer(value) && value.type === 'sftp_upload_start') {
        hooks.uploadCounter++;
        if (hooks.uploadCounter === 2 && hooks.dropUploadAt === 1) hooks.dropPending = true;
      }
    };
    const originalUntil = channel.until.bind(channel);
    channel.until = async (...args) => {
      if (hooks.failOnNextWait && args[0] === 'sftp_upload_progress') {
        hooks.failOnNextWait = false;
        throw retryableError('WebSocket transport failed');
      }
      return originalUntil(...args);
    };
    return { channel, close() { fs.closedAttempts = fs.closedAttempts ?? []; fs.closedAttempts.push(attempt); } };
  };
  const retries = [];
  const result = await uploadDirectoryResumable(openChannel, source, '/remote/out', false, {
    retries: 2,
    onRetry: (attempt, max, error) => retries.push({ attempt, max, message: error.message }),
  });
  assert.equal(result.files, 2);
  assert.equal(result.size, 5 + big.length);
  assert.equal(fs.fileText('/remote/out/a.txt'), 'small');
  assert.deepEqual(fs.nodes.get('/remote/out/big.bin').content, big);
  assert.equal(fs.openAttempts.length, 2);
  const starts = fs.requests.filter((request) => request.type === 'sftp_upload_start');
  const resumed = starts.find((request) => request.path === '/remote/out/big.bin' && request.resume === true);
  assert.ok(resumed);
  assert.match(resumed.uploadId, /^[A-Za-z0-9_-]{16,64}$/);
  assert.equal(retries.length, 1);
  assert.match(retries[0].message, /big\.bin: /);
});
