import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliError } from '../lib/errors.mjs';
import { downloadResumable, uploadResumable } from '../lib/transfer.mjs';
import {
  downloadRecursive, resolveWithin, scanLocalDirectory, uploadRecursive, validateEntryName,
} from '../lib/recursive-transfer.mjs';

const CHUNK = 64 * 1024;
const LIMIT = 2 * 1024 * 1024 * 1024;

function retryableError(message) {
  const error = new Error(message);
  error.retryable = true;
  return error;
}

async function tempDir(t, prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function sftpError(message, extra = {}) {
  return { type: 'sftp_error', message, ...extra };
}

function toSftpError(item) {
  return cliError('remote', item.message, {
    sftp: true,
    ...(item.code === undefined ? {} : { code: item.code }),
    ...(item.operation === undefined ? {} : { operation: item.operation }),
    ...(item.conflict === true ? { conflict: true } : {}),
  });
}

// ---------------------------------------------------------------------------
// Fake remote SFTP server for downloads (list + download).
// ---------------------------------------------------------------------------

function file(data, options = {}) {
  return { type: 'file', data: Buffer.isBuffer(data) ? data : Buffer.from(data), mtime: options.mtime ?? 1_700_000_000, permissionsRaw: options.permissionsRaw ?? 0o100644 };
}

function directory(entries = {}, options = {}) {
  return { type: 'directory', entries, permissionsRaw: options.permissionsRaw ?? 0o40755 };
}

function makeDownloadServer(rootEntries, options = {}) {
  const root = directory(rootEntries, { permissionsRaw: options.rootPermissionsRaw ?? 0o40750 });
  const parent = directory({ remote: root });
  const requests = [];
  const downloads = [];
  const failOnce = new Map();
  for (const path of options.failOnce ?? []) failOnce.set(path, false);
  const denyPaths = new Set(options.denyPaths ?? []);

  function resolve(remotePath) {
    if (denyPaths.has(remotePath)) return { error: sftpError('Permission denied', { code: 13 }) };
    const normalized = remotePath === '' ? '/' : remotePath.replace(/\/+$/, '') || '/';
    if (normalized === '/') return { node: parent, resolved: '/' };
    if (normalized === '/remote') return { node: root, resolved: '/remote' };
    if (!normalized.startsWith('/remote/')) {
      return { error: sftpError(`No such file: ${remotePath}`, { code: 2 }) };
    }
    let node = root;
    let current = '/remote';
    for (const segment of normalized.slice('/remote/'.length).split('/')) {
      if (node.type !== 'directory' || !Object.hasOwn(node.entries, segment)) {
        return { error: sftpError(`No such file: ${remotePath}`, { code: 2 }) };
      }
      node = node.entries[segment];
      current = `${current}/${segment}`;
    }
    return { node, resolved: current };
  }

  function list(remotePath) {
    requests.push({ type: 'list', path: remotePath });
    const found = resolve(remotePath);
    if (found.error) return found.error;
    if (found.node.type !== 'directory') return sftpError(`Not a directory: ${remotePath}`, { code: 4 });
    if (options.truncateRoot && remotePath === '/remote') {
      return { type: 'sftp_list_result', requestId: 'cli', path: '/remote', isTruncated: true, entries: [] };
    }
    const entries = Object.entries(found.node.entries).map(([name, child]) => ({
      name,
      type: child.type,
      size: child.type === 'file' ? child.data.length : 0,
      mtime: child.mtime ?? 0,
      permissions: '',
      permissionsRaw: child.permissionsRaw ?? 0,
      ...(child.target === undefined ? {} : { target: child.target }),
    }));
    return { type: 'sftp_list_result', requestId: 'cli', path: found.resolved, isTruncated: false, entries };
  }

  function download(remotePath, offset, expectedSize, expectedMtime) {
    requests.push({ type: 'download', path: remotePath, offset });
    const found = resolve(remotePath);
    if (found.error) return { messages: [found.error] };
    const node = found.node;
    if (node.type !== 'file') return { messages: [sftpError('Remote download path is not a regular file')] };
    if (expectedSize !== undefined && expectedSize !== node.data.length) {
      return { messages: [sftpError('The remote file size changed since the download started', { conflict: true })] };
    }
    if (expectedMtime !== undefined && expectedMtime !== node.mtime) {
      return { messages: [sftpError('The remote file was modified since the download started', { conflict: true })] };
    }
    downloads.push({ path: remotePath, offset });
    const start = {
      type: 'sftp_download_start', requestId: 'cli', filename: remotePath.split('/').pop(), offset,
      size: node.data.length, mtime: node.mtime, permissions: node.permissionsRaw & 0o777,
    };
    if (failOnce.has(remotePath) && failOnce.get(remotePath) === false) {
      failOnce.set(remotePath, true);
      return { messages: [start, node.data.subarray(offset, offset + 1), { type: '__retryable__', message: 'WebSocket transport failed' }] };
    }
    return {
      messages: [
        start,
        ...(node.data.length > offset ? [node.data.subarray(offset)] : []),
        { type: 'sftp_download_done', requestId: 'cli', filename: start.filename, size: node.data.length },
      ],
    };
  }

  return {
    requests,
    downloads,
    openChannel() {
      const queue = [];
      const channel = {
        send(message) {
          if (message.type === 'sftp_list') queue.push(list(message.path));
          else if (message.type === 'sftp_download') {
            const result = download(message.path, message.offset ?? 0, message.expectedSize, message.expectedMtime);
            queue.push(...result.messages);
          } else throw new Error(`Unexpected download message ${message.type}`);
        },
        async until(type, onMessage) {
          for (;;) {
            const item = queue.shift();
            if (!item) throw new Error('No more scripted download messages');
            if (item.type === '__retryable__') throw retryableError(item.message);
            if (item.type === 'error' || item.type === 'sftp_error') throw toSftpError(item);
            if (item.type === type) return item;
            await onMessage?.(item);
          }
        },
      };
      return { channel, close() {} };
    },
  };
}

// ---------------------------------------------------------------------------
// Fake remote SFTP server for uploads (mkdirp/mkdir + upload).
// ---------------------------------------------------------------------------

function makeUploadServer(options = {}) {
  const files = new Map(Object.entries(options.files ?? {}).map(([path, data]) => [path, Buffer.from(data)]));
  const directories = new Set(options.directories ?? ['/']);
  const starts = [];
  const mkdirpCalls = [];
  const mkdirCalls = [];
  const uploads = new Map();
  const failOncePath = options.failOncePath ?? null;
  const failedOnce = new Set();
  let current = null;

  function existsAsNonDirectory(path) {
    return files.has(path);
  }

  function mkdirp(path) {
    mkdirpCalls.push(path);
    if (options.mkdirpUnsupported) return sftpError('Unsupported SFTP control message', { operation: 'mkdirp' });
    const absolute = path.startsWith('/');
    const segments = path.split('/').filter(segment => segment !== '' && segment !== '.');
    let currentPath = '';
    for (const segment of segments) {
      currentPath = currentPath === '' ? (absolute ? `/${segment}` : segment) : `${currentPath}/${segment}`;
      if (existsAsNonDirectory(currentPath)) {
        return sftpError('A remote path component exists and is not a directory', { operation: 'mkdirp', conflict: true });
      }
      directories.add(currentPath);
    }
    return { type: 'sftp_mkdirp_result', requestId: 'cli', path, success: true };
  }

  function mkdir(path) {
    mkdirCalls.push(path);
    if (directories.has(path) || files.has(path)) {
      return sftpError('File exists', { operation: 'mkdir', code: 11 });
    }
    const parent = path.replace(/\/[^/]+$/, '') || '/';
    if (!directories.has(parent)) return sftpError('No such file', { operation: 'mkdir', code: 2 });
    directories.add(path);
    return { type: 'sftp_mkdir_result', requestId: 'cli', path, success: true };
  }

  function openChannel() {
    const queue = [];
    const channel = {
      send(message) {
        if (Buffer.isBuffer(message)) {
          if (!current) throw new Error('No active upload');
          current.chunks.push(Buffer.from(message));
          current.received += message.length;
          queue.push({ type: 'sftp_upload_progress', requestId: 'cli', loaded: current.received, total: current.size });
          return;
        }
        if (message.type === 'sftp_mkdirp') queue.push(mkdirp(message.path));
        else if (message.type === 'sftp_mkdir') queue.push(mkdir(message.path));
        else if (message.type === 'sftp_upload_start') {
          starts.push(message);
          if (files.has(message.path) && !message.overwrite) {
            queue.push(sftpError('Remote destination already exists', { operation: 'upload', conflict: true }));
            return;
          }
          let state = message.resume && message.uploadId ? uploads.get(message.uploadId) : undefined;
          if (!state) {
            state = { path: message.path, size: message.size, chunks: [], received: 0 };
            if (message.uploadId) uploads.set(message.uploadId, state);
          }
          state.attempts = (state.attempts ?? 0) + 1;
          current = state;
          queue.push({ type: 'sftp_upload_ready', requestId: 'cli', path: message.path, size: message.size, offset: state.received, maxInFlightChunks: options.maxInFlightChunks ?? 8 });
        } else if (message.type === 'sftp_upload_end') {
          if (!current) throw new Error('No active upload');
          files.set(current.path, Buffer.concat(current.chunks));
          queue.push({ type: 'sftp_upload_complete', requestId: 'cli', path: current.path, size: current.received, ...(current.sourceMtime === undefined ? {} : { mtime: current.sourceMtime }) });
          current = null;
        } else throw new Error(`Unexpected upload message ${message.type}`);
      },
      async until(type, onMessage) {
        for (;;) {
          const item = queue.shift();
          if (!item) throw new Error('No more scripted upload messages');
          if (item.type === '__retryable__') throw retryableError(item.message);
          if (item.type === 'error' || item.type === 'sftp_error') throw toSftpError(item);
          if (item.type === type) {
            if (type === 'sftp_upload_progress' && failOncePath && current && current.path === failOncePath
              && !failedOnce.has(failOncePath) && current.attempts === 1) {
              failedOnce.add(failOncePath);
              // 第一个分块已被服务端接收；模拟连接中断，重连后应凭同一 uploadId 从 offset 续传。
              queue.length = 0;
              throw retryableError('Connection closed before completion (1006)');
            }
            return item;
          }
          await onMessage?.(item);
        }
      },
    };
    return { channel, close() {} };
  }

  return { files, directories, starts, mkdirpCalls, mkdirCalls, openChannel };
}

// ---------------------------------------------------------------------------
// Download tests
// ---------------------------------------------------------------------------

test('recursive download copies nested files and empty directories, skips symlinks/special files, applies modes and mtime', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-download-');
  const server = makeDownloadServer({
    'a.txt': file('hello', { mtime: 1_700_000_000, permissionsRaw: 0o100644 }),
    sub: directory({
      'b.txt': file('abc', { mtime: 1_700_000_001, permissionsRaw: 0o100600 }),
      empty: directory({}, { permissionsRaw: 0o40755 }),
    }, { permissionsRaw: 0o40700 }),
    link: { type: 'symlink', target: 'a.txt' },
    dev: { type: 'other' },
  });
  let opens = 0;
  const openChannel = async () => { opens++; return server.openChannel(); };
  const local = join(directory_, 'dest');
  const progress = [];
  const result = await downloadRecursive(openChannel, '/remote', local, false, {
    retries: 0,
    onProgress: (done, total, relative) => progress.push([done, total, relative]),
  });
  assert.deepEqual(result, { files: 2, directories: 3, skipped: 2, bytes: 8 });
  assert.equal(opens, 1);
  assert.equal(await readFile(join(local, 'a.txt'), 'utf8'), 'hello');
  assert.equal(await readFile(join(local, 'sub', 'b.txt'), 'utf8'), 'abc');
  assert.equal((await stat(join(local, 'sub', 'empty'))).isDirectory(), true);
  await assert.rejects(lstat(join(local, 'link')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(local, 'dev')), { code: 'ENOENT' });
  assert.deepEqual(progress, [[1, 2, 'a.txt'], [2, 2, 'sub/b.txt']]);
  assert.ok(Math.abs((await stat(join(local, 'a.txt'))).mtimeMs - 1_700_000_000_000) < 2000);
  if (process.platform !== 'win32') {
    const umask = process.umask();
    assert.equal((await stat(join(local, 'sub'))).mode & 0o777, 0o700 & ~umask & 0o777);
    assert.equal((await stat(join(local, 'sub', 'empty'))).mode & 0o777, 0o755 & ~umask & 0o777);
    assert.equal((await stat(local)).mode & 0o777, 0o750 & ~umask & 0o777);
  }
});

test('recursive download preserves mtime by default and honors --no-preserve-mtime', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-mtime-');
  const server = makeDownloadServer({ 'a.txt': file('x', { mtime: 1_650_000_000 }) });
  const openChannel = async () => server.openChannel();
  const kept = join(directory_, 'kept');
  await downloadRecursive(openChannel, '/remote', kept, false, { retries: 0 });
  assert.ok(Math.abs((await stat(join(kept, 'a.txt'))).mtimeMs - 1_650_000_000_000) < 2000);
  const fresh = join(directory_, 'fresh');
  await downloadRecursive(openChannel, '/remote', fresh, false, { retries: 0, preserveMtime: false });
  const ageSeconds = Math.abs(Date.now() - (await stat(join(fresh, 'a.txt'))).mtimeMs) / 1000;
  assert.ok(ageSeconds < 60, `expected current mtime, got ${ageSeconds}s old`);
});

test('recursive download rejects existing files without --force before transferring anything and overwrites with --force', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-overwrite-');
  const server = makeDownloadServer({
    'a.txt': file('new-a'),
    sub: directory({ 'b.txt': file('new-b') }),
  });
  const local = join(directory_, 'dest');
  await mkdir(join(local, 'sub'), { recursive: true });
  await writeFile(join(local, 'sub', 'b.txt'), 'old-b');
  if (process.platform !== 'win32') await chmod(join(local, 'sub', 'b.txt'), 0o640);
  let opens = 0;
  const openChannel = async () => { opens++; return server.openChannel(); };
  await assert.rejects(downloadRecursive(openChannel, '/remote', local, false, { retries: 0 }), error => {
    assert.match(error.message, /Local destination already exists; use --force to overwrite: sub\/b\.txt/);
    assert.equal(error.recursiveSummary.errors[0].path, 'sub/b.txt');
    assert.equal(error.recursiveSummary.files, 0);
    assert.equal(error.recursiveSummary.bytes, 0);
    return true;
  });
  assert.equal(opens, 1);
  await assert.rejects(lstat(join(local, 'a.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(join(local, 'sub', 'b.txt'), 'utf8'), 'old-b');

  const result = await downloadRecursive(openChannel, '/remote', local, true, { retries: 0 });
  assert.deepEqual(result, { files: 2, directories: 2, skipped: 0, bytes: 10 });
  assert.equal(await readFile(join(local, 'a.txt'), 'utf8'), 'new-a');
  assert.equal(await readFile(join(local, 'sub', 'b.txt'), 'utf8'), 'new-b');
  if (process.platform !== 'win32') assert.equal((await stat(join(local, 'sub', 'b.txt'))).mode & 0o777, 0o640);
});

test('recursive download rejects escaping or absolute remote entry names', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-traversal-');
  for (const badName of ['../escape.txt', '/abs.txt', 'a/b', '..', '.', 'bad\\name']) {
    const server = makeDownloadServer({ [badName]: file('x') });
    const local = join(directory_, 'out');
    await assert.rejects(downloadRecursive(async () => server.openChannel(), '/remote', local, false, { retries: 0 }), error => {
      assert.equal(error.kind, 'remote');
      assert.match(error.message, /Unsafe path entry name/);
      assert.equal(error.recursiveSummary.errors[0].path, badName);
      return true;
    });
    await assert.rejects(lstat(local), { code: 'ENOENT' });
    await assert.rejects(lstat(join(directory_, 'escape.txt')), { code: 'ENOENT' });
  }
});

test('recursive download maps sftp_list missing/permission errors and truncated listings', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-list-error-');
  const denied = makeDownloadServer({}, { denyPaths: ['/remote'] });
  await assert.rejects(downloadRecursive(async () => denied.openChannel(), '/remote', join(directory_, 'a'), false, { retries: 0 }), error => {
    assert.equal(error.kind, 'remote');
    assert.equal(error.sftp, true);
    assert.match(error.message, /Unable to list remote directory \/remote: Permission denied/);
    return true;
  });
  const missing = makeDownloadServer({});
  await assert.rejects(downloadRecursive(async () => missing.openChannel(), '/missing', join(directory_, 'b'), false, { retries: 0 }), error => {
    assert.equal(error.kind, 'remote');
    assert.equal(error.sftp, true);
    assert.match(error.message, /Unable to list remote directory \/missing: No such file/);
    return true;
  });
  const notDirectory = makeDownloadServer({ 'a.txt': file('x') });
  await assert.rejects(downloadRecursive(async () => notDirectory.openChannel(), '/remote/a.txt', join(directory_, 'c'), false, { retries: 0 }), /Not a directory/);
  const truncated = makeDownloadServer({ 'a.txt': file('x') }, { truncateRoot: true });
  await assert.rejects(downloadRecursive(async () => truncated.openChannel(), '/remote', join(directory_, 'd'), false, { retries: 0 }), error => {
    assert.equal(error.kind, 'remote');
    assert.match(error.message, /truncated/);
    return true;
  });
});

test('recursive download aborts when the file count exceeds the 5000 file limit', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-limit-');
  const entries = {};
  for (let index = 0; index < 5001; index++) entries[`f${String(index).padStart(4, '0')}.txt`] = file('');
  const server = makeDownloadServer(entries);
  const local = join(directory_, 'dest');
  await assert.rejects(downloadRecursive(async () => server.openChannel(), '/remote', local, false, { retries: 0 }), error => {
    assert.equal(error.kind, 'usage');
    assert.match(error.message, /more than 5000 files/);
    assert.equal(error.recursiveSummary.files, 0);
    return true;
  });
  assert.equal(server.requests.filter(request => request.type === 'download').length, 0);
  await assert.rejects(lstat(local), { code: 'ENOENT' });
});

test('recursive download retries only the interrupted file and does not redo completed files', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-download-retry-');
  const big = Buffer.alloc(CHUNK + 17, 9);
  const server = makeDownloadServer({
    'a.txt': file('first'),
    'b.bin': file(big, { mtime: 1_700_000_005 }),
  }, { failOnce: ['/remote/b.bin'] });
  const opened = [];
  const retries = [];
  const openChannel = async attempt => {
    opened.push(attempt);
    return server.openChannel();
  };
  const local = join(directory_, 'dest');
  const result = await downloadRecursive(openChannel, '/remote', local, false, {
    retries: 2,
    onRetry: (attempt, max, error) => retries.push([attempt, max, error.message]),
  });
  assert.deepEqual(result, { files: 2, directories: 1, skipped: 0, bytes: 5 + big.length });
  assert.deepEqual(opened, [0, 1]);
  assert.deepEqual(retries, [[1, 2, 'WebSocket transport failed']]);
  assert.equal(server.downloads.filter(item => item.path === '/remote/a.txt').length, 1);
  const bDownloads = server.downloads.filter(item => item.path === '/remote/b.bin');
  assert.equal(bDownloads.length, 2);
  assert.equal(bDownloads[0].offset, 0);
  assert.equal(bDownloads[1].offset, 1);
  assert.deepEqual(await readFile(join(local, 'b.bin')), big);
});

test('recursive download rejects a local destination root that is a file or symlink before connecting', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-local-root-');
  const server = makeDownloadServer({ 'a.txt': file('x') });
  let opens = 0;
  const openChannel = async () => { opens++; return server.openChannel(); };
  const fileRoot = join(directory_, 'plain-file');
  await writeFile(fileRoot, 'data');
  await assert.rejects(downloadRecursive(openChannel, '/remote', fileRoot, false, { retries: 0 }), /Local destination is not a directory/);
  if (process.platform !== 'win32') {
    const linkRoot = join(directory_, 'link-root');
    await symlink(directory_, linkRoot);
    await assert.rejects(downloadRecursive(openChannel, '/remote', linkRoot, false, { retries: 0 }), /Local destination is not a directory/);
  }
  assert.equal(opens, 0);
});

test('non-recursive get/put directory errors keep their existing messages', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-single-file-');
  const openChannel = async () => { throw new Error('must not connect'); };
  await assert.rejects(uploadResumable(openChannel, directory_, '/tmp/dir', false), /Local path is a directory; only single-file upload is supported/);
  const existingDirectory = join(directory_, 'target');
  await mkdir(existingDirectory);
  await assert.rejects(downloadResumable(openChannel, '/tmp/file', existingDirectory, true), /Local destination is a directory; get only writes a single file/);
});

// ---------------------------------------------------------------------------
// Upload tests
// ---------------------------------------------------------------------------

test('recursive upload creates remote directories, uploads nested files, skips symlinks and preserves metadata', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-upload-');
  const local = join(directory_, 'tree');
  await mkdir(join(local, 'sub', 'empty'), { recursive: true });
  await writeFile(join(local, 'a.txt'), 'alpha');
  await writeFile(join(local, 'sub', 'b.txt'), 'beta');
  let symlinkCreated = false;
  if (process.platform !== 'win32') {
    await symlink(join(local, 'a.txt'), join(local, 'link.txt'));
    symlinkCreated = true;
  }
  const server = makeUploadServer();
  const progress = [];
  const result = await uploadRecursive(async () => server.openChannel(), local, '/remote/dest', false, {
    retries: 0,
    onProgress: (done, total, relative) => progress.push([done, total, relative]),
  });
  assert.deepEqual(result, { files: 2, directories: 3, skipped: symlinkCreated ? 1 : 0, bytes: 9 });
  assert.deepEqual(server.mkdirpCalls, ['/remote/dest', '/remote/dest/sub', '/remote/dest/sub/empty']);
  assert.ok(server.directories.has('/remote/dest'));
  assert.ok(server.directories.has('/remote/dest/sub'));
  assert.ok(server.directories.has('/remote/dest/sub/empty'));
  assert.equal(server.files.get('/remote/dest/a.txt').toString('utf8'), 'alpha');
  assert.equal(server.files.get('/remote/dest/sub/b.txt').toString('utf8'), 'beta');
  assert.equal(server.files.has('/remote/dest/link.txt'), false);
  assert.deepEqual(progress, [[1, 2, 'a.txt'], [2, 2, 'sub/b.txt']]);
  const sourceStats = await stat(join(local, 'a.txt'));
  const start = server.starts.find(item => item.path === '/remote/dest/a.txt');
  assert.equal(start.overwrite, false);
  assert.equal(start.permissions, sourceStats.mode & 0o777);
  assert.equal(start.sourceMtime, Math.floor(sourceStats.mtimeMs / 1000));
});

test('recursive upload rejects existing remote files without --force and overwrites with --force', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-upload-force-');
  const local = join(directory_, 'tree');
  await mkdir(local, { recursive: true });
  await writeFile(join(local, 'a.txt'), 'new-content');
  const server = makeUploadServer({ files: { '/remote/dest/a.txt': 'old-content' }, directories: ['/', '/remote', '/remote/dest'] });
  await assert.rejects(uploadRecursive(async () => server.openChannel(), local, '/remote/dest', false, { retries: 0 }), error => {
    assert.match(error.message, /Recursive upload failed at a\.txt: Remote destination already exists/);
    assert.equal(error.recursiveSummary.errors[0].path, 'a.txt');
    assert.equal(error.recursiveSummary.files, 0);
    assert.equal(error.recursiveSummary.directories, 1);
    return true;
  });
  assert.equal(server.files.get('/remote/dest/a.txt').toString('utf8'), 'old-content');

  const result = await uploadRecursive(async () => server.openChannel(), local, '/remote/dest', true, { retries: 0 });
  assert.deepEqual(result, { files: 1, directories: 1, skipped: 0, bytes: 11 });
  assert.equal(server.files.get('/remote/dest/a.txt').toString('utf8'), 'new-content');
  assert.equal(server.starts.at(-1).overwrite, true);
});

test('recursive upload rejects files above 2 GiB before connecting and names the file', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-upload-limit-');
  const local = join(directory_, 'tree');
  await mkdir(local, { recursive: true });
  await writeFile(join(local, 'big.bin'), 'small-on-disk');
  await writeFile(join(local, 'small.txt'), 'ok');

  const fakeReaddir = async () => [{ name: 'big.bin' }];
  const fakeLstat = async () => ({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, size: LIMIT + 1 });
  await assert.rejects(scanLocalDirectory('/fake', { readdir: fakeReaddir, lstat: fakeLstat }), /File exceeds 2 GiB: big\.bin/);

  let opens = 0;
  const openChannel = async () => { opens++; throw new Error('must not connect'); };
  const oversizedLstat = async path => {
    const info = await lstat(path);
    if (path.endsWith('big.bin')) {
      return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, size: LIMIT + 1 };
    }
    return info;
  };
  await assert.rejects(uploadRecursive(openChannel, local, '/remote/dest', false, { retries: 0, lstat: oversizedLstat }), error => {
    assert.match(error.message, /File exceeds 2 GiB: big\.bin/);
    assert.equal(error.recursiveSummary.errors[0].path, 'big.bin');
    assert.equal(error.recursiveSummary.files, 0);
    return true;
  });
  assert.equal(opens, 0);
});

test('recursive upload retries the interrupted file from the server offset without redoing completed files', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-upload-retry-');
  const local = join(directory_, 'tree');
  await mkdir(local, { recursive: true });
  await writeFile(join(local, 'a.txt'), 'first');
  const middle = Buffer.alloc(2 * CHUNK + 123);
  for (let index = 0; index < middle.length; index++) middle[index] = (index * 31 + 7) & 0xff;
  await writeFile(join(local, 'b.bin'), middle);
  await writeFile(join(local, 'c.txt'), 'last');
  const server = makeUploadServer({ failOncePath: '/remote/dest/b.bin', maxInFlightChunks: 1 });
  const opened = [];
  const retries = [];
  const openChannel = async attempt => {
    opened.push(attempt);
    return server.openChannel();
  };
  const result = await uploadRecursive(openChannel, local, '/remote/dest', false, {
    retries: 2,
    onRetry: (attempt, max, error) => retries.push([attempt, max, error.message]),
  });
  assert.deepEqual(result, { files: 3, directories: 1, skipped: 0, bytes: 5 + middle.length + 4 });
  assert.deepEqual(opened, [0, 1]);
  assert.deepEqual(retries, [[1, 2, 'Connection closed before completion (1006)']]);
  const startsFor = path => server.starts.filter(item => item.path === path);
  assert.equal(startsFor('/remote/dest/a.txt').length, 1);
  assert.equal(startsFor('/remote/dest/c.txt').length, 1);
  const middleStarts = startsFor('/remote/dest/b.bin');
  assert.equal(middleStarts.length, 2);
  assert.equal(middleStarts[0].resume, undefined);
  assert.equal(middleStarts[1].resume, true);
  assert.equal(middleStarts[1].uploadId, middleStarts[0].uploadId);
  assert.equal(server.files.get('/remote/dest/a.txt').toString('utf8'), 'first');
  assert.equal(server.files.get('/remote/dest/c.txt').toString('utf8'), 'last');
  assert.deepEqual(server.files.get('/remote/dest/b.bin'), middle);
});

test('recursive upload falls back to component-wise sftp_mkdir when sftp_mkdirp is unsupported', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-mkdir-fallback-');
  const local = join(directory_, 'tree');
  await mkdir(join(local, 'sub'), { recursive: true });
  await writeFile(join(local, 'sub', 'a.txt'), 'value');
  const server = makeUploadServer({ mkdirpUnsupported: true });
  const result = await uploadRecursive(async () => server.openChannel(), local, '/remote/dest', false, { retries: 0 });
  assert.deepEqual(result, { files: 1, directories: 2, skipped: 0, bytes: 5 });
  assert.ok(server.mkdirCalls.includes('/remote'));
  assert.ok(server.mkdirCalls.includes('/remote/dest'));
  assert.ok(server.mkdirCalls.includes('/remote/dest/sub'));
  assert.equal(server.files.get('/remote/dest/sub/a.txt').toString('utf8'), 'value');
});

test('recursive upload rejects unsafe local entry names and non-directory sources before connecting', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-upload-escape-');
  const local = join(directory_, 'tree');
  await mkdir(local, { recursive: true });
  await writeFile(join(local, 'a.txt'), 'x');
  assert.throws(() => validateEntryName('..', 'usage'), /Unsafe path entry name/);
  assert.throws(() => validateEntryName('a/b', 'usage'), /Unsafe path entry name/);
  assert.throws(() => resolveWithin(local, ['..', 'outside'], 'usage'), /escapes destination directory/);

  let opens = 0;
  const openChannel = async () => { opens++; throw new Error('must not connect'); };
  await assert.rejects(uploadRecursive(openChannel, local, '/remote/dest', false, {
    retries: 0,
    readdir: async () => [{ name: '../escape.txt' }],
  }), /Unsafe path entry name/);
  const fileSource = join(directory_, 'plain-file');
  await writeFile(fileSource, 'data');
  await assert.rejects(uploadRecursive(openChannel, fileSource, '/remote/dest', false, { retries: 0 }), /Local source is not a directory/);
  if (process.platform !== 'win32') {
    const linkSource = join(directory_, 'link-source');
    await symlink(local, linkSource);
    await assert.rejects(uploadRecursive(openChannel, linkSource, '/remote/dest', false, { retries: 0 }), /Local source is not a directory/);
  }
  assert.equal(opens, 0);
});

test('recursive upload aborts when the local file count exceeds the 5000 file limit', async t => {
  const directory_ = await tempDir(t, 'edgessh-rec-upload-count-');
  const local = join(directory_, 'tree');
  await mkdir(local, { recursive: true });
  const names = Array.from({ length: 5001 }, (_, index) => ({ name: `f${String(index).padStart(4, '0')}.txt` }));
  const openChannel = async () => { throw new Error('must not connect'); };
  await assert.rejects(uploadRecursive(openChannel, local, '/remote/dest', false, {
    retries: 0,
    readdir: async () => names,
    lstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, size: 0 }),
  }), error => {
    assert.equal(error.kind, 'usage');
    assert.match(error.message, /more than 5000 files/);
    assert.equal(error.recursiveSummary.files, 0);
    return true;
  });
});
