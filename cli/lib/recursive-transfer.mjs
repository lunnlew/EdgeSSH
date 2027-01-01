import { chmod, lstat as fsLstat, mkdir, readdir as fsReaddir } from 'node:fs/promises';
import path from 'node:path';
import { cliError, hasErrorKind } from './errors.mjs';
import {
  MAX_TRANSFER_FILE_SIZE, TransferSession, downloadFileWithSession, inspectLocalPath, uploadFileWithSession,
} from './transfer.mjs';

/**
 * CLI 递归目录传输（get --recursive / put --recursive）。
 * 目录遍历、路径安全校验与汇总在本模块完成；单个文件仍复用 transfer.mjs 的
 * 断点续传、`.part` 原子落位、权限位、mtime 与 `--force` 语义。
 */
export const MAX_RECURSIVE_FILES = 5000;
export const MAX_RECURSIVE_DIRECTORIES = 5000;

const isWindows = process.platform === 'win32';

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** 保留已分类错误（auth/remote/usage）与 SFTP/可重试标记，仅补充上下文前缀。 */
function preserveErrorContext(error, prefix) {
  const text = `${prefix}: ${errorMessage(error)}`;
  if (hasErrorKind(error)) {
    return cliError(error.kind, text, {
      ...(error.sftp === true ? { sftp: true } : {}),
      ...(error.retryable === true ? { retryable: true } : {}),
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.operation === undefined ? {} : { operation: error.operation }),
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(error.conflict === true ? { conflict: true } : {}),
    });
  }
  return new Error(text);
}

/**
 * 校验单个目录条目名：拒绝空名、`.`/`..`、路径分隔符、绝对路径、控制字符与
 * Windows 非法字符，防止恶意 SFTP 服务端或异常本地条目逃逸目标目录。
 */
export function validateEntryName(name, kind = 'remote') {
  if (typeof name !== 'string' || name.length === 0 || name === '.' || name === '..'
    || name.includes('/') || name.includes('\\') || name.includes('\0')
    || /[\u0000-\u001f\u007f]/.test(name)
    || path.posix.basename(name) !== name || path.posix.isAbsolute(name)
    || (isWindows && /[:*?"<>|]/.test(name))) {
    throw cliError(kind, `Unsafe path entry name: ${JSON.stringify(name)}`);
  }
  return name;
}

/** 将已校验的相对路径片段解析到本地根目录内，拒绝规范化后逃逸的路径。 */
export function resolveWithin(root, segments, kind = 'usage') {
  const base = path.resolve(root);
  const target = path.resolve(base, ...segments);
  const relative = path.relative(base, target);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw cliError(kind, `Path escapes destination directory: ${segments.join('/')}`);
  }
  return target;
}

/** 规范化并校验相对 POSIX 路径，拒绝 `..`、绝对路径与反斜杠。 */
export function assertSafeRelativePath(relative, kind = 'remote') {
  if (typeof relative !== 'string' || relative.length === 0
    || relative.includes('\\') || relative.includes('\0')
    || path.posix.isAbsolute(relative)
    || path.posix.normalize(relative) !== relative
    || relative === '..' || relative.startsWith('../')) {
    throw cliError(kind, `Unsafe relative path: ${JSON.stringify(relative)}`);
  }
  return relative;
}

function directoryPermissions(raw) {
  if (!Number.isSafeInteger(raw) || raw <= 0) return undefined;
  return raw & 0o777;
}

function applyUmask(mode) {
  const umask = typeof process.umask === 'function' ? process.umask() : 0;
  return mode & ~umask & 0o777;
}

function attachSummary(error, summary, current, prefix) {
  const wrapped = preserveErrorContext(error, prefix);
  wrapped.recursiveSummary = {
    ...summary,
    errors: [{ path: current || '.', message: errorMessage(error) }],
  };
  return wrapped;
}

function assertSummaryShape(summary) {
  return { files: summary.files, directories: summary.directories, skipped: summary.skipped, bytes: summary.bytes };
}

/** 远端目录列表请求；失败保留 SFTP 错误分类并补充路径上下文，截断视为错误而非静默继续。 */
async function listRemoteDirectory(session, remotePath, onRetry) {
  let result;
  try {
    result = await session.run(async channel => {
      channel.send({ type: 'sftp_list', requestId: 'cli', path: remotePath });
      const message = await channel.until('sftp_list_result');
      if (!Array.isArray(message.entries)) throw new Error('Invalid remote directory listing');
      return message;
    }, onRetry);
  } catch (error) {
    throw preserveErrorContext(error, `Unable to list remote directory ${remotePath}`);
  }
  if (result.isTruncated === true) {
    throw cliError('remote', `Remote directory listing was truncated for ${remotePath}; transfer it in smaller parts`);
  }
  return result;
}

/** 尽力从父目录列表取得远端根目录的权限位；取不到时返回 undefined（按 umask 默认创建）。 */
async function fetchRemoteRootMode(session, resolvedRoot, onRetry) {
  if (resolvedRoot === '/' || resolvedRoot === '') return undefined;
  const parent = path.posix.dirname(resolvedRoot);
  const name = path.posix.basename(resolvedRoot);
  if (!name || name === '.' || name === '..' || name.includes('/')) return undefined;
  try {
    const listing = await session.run(async channel => {
      channel.send({ type: 'sftp_list', requestId: 'cli', path: parent });
      return await channel.until('sftp_list_result');
    }, onRetry);
    const entry = Array.isArray(listing.entries) ? listing.entries.find(item => item?.name === name) : undefined;
    return entry?.type === 'directory' ? directoryPermissions(entry.permissionsRaw) : undefined;
  } catch {
    return undefined;
  }
}

async function ensureLocalDirectory(localPath, mode) {
  const existing = await inspectLocalPath(localPath);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Local destination is not a directory: ${localPath}`);
    }
    return;
  }
  const targetMode = applyUmask(mode ?? 0o777);
  await mkdir(localPath, { recursive: true, mode: targetMode });
  try {
    await chmod(localPath, targetMode);
  } catch (error) {
    throw new Error(`Unable to apply local directory permissions: ${errorMessage(error)}`);
  }
}

function localFileConflictMessage(relative, existing, force) {
  if (!force) return `Local destination already exists; use --force to overwrite: ${relative}`;
  if (existing.isDirectory()) return `Local destination is a directory; get only writes a single file: ${relative}`;
  if (!existing.isFile() && !existing.isSymbolicLink()) {
    return `Local destination is not a regular file; get only writes a single file: ${relative}`;
  }
  return null;
}

async function planDownload(session, remoteDir, localRoot, force, onRetry, setCurrent) {
  const rootListing = await listRemoteDirectory(session, remoteDir, onRetry);
  const resolvedRoot = typeof rootListing.path === 'string' && rootListing.path ? rootListing.path : remoteDir;
  const directories = [];
  const files = [];
  let skipped = 0;
  const walk = async (remotePath, relativeSegments, listing) => {
    const entries = listing ?? await listRemoteDirectory(session, remotePath, onRetry);
    for (const entry of entries.entries) {
      setCurrent(typeof entry?.name === 'string' && entry.name ? entry.name : '.');
      const name = validateEntryName(entry?.name, 'remote');
      const segments = [...relativeSegments, name];
      const relative = assertSafeRelativePath(segments.join('/'), 'remote');
      setCurrent(relative);
      const localPath = resolveWithin(localRoot, segments, 'remote');
      if (entry.type === 'directory') {
        if (directories.length + 1 > MAX_RECURSIVE_DIRECTORIES) {
          throw cliError('usage', `Directory tree contains more than ${MAX_RECURSIVE_DIRECTORIES} directories: ${relative}`);
        }
        const childRemote = path.posix.join(remotePath, name);
        directories.push({ relative, remotePath: childRemote, localPath, mode: directoryPermissions(entry.permissionsRaw) });
        await walk(childRemote, segments);
      } else if (entry.type === 'file') {
        if (files.length + 1 > MAX_RECURSIVE_FILES) {
          throw cliError('usage', `Directory tree contains more than ${MAX_RECURSIVE_FILES} files: ${relative}`);
        }
        if (typeof entry.size === 'string' || (typeof entry.size === 'number' && entry.size > MAX_TRANSFER_FILE_SIZE)) {
          throw new Error(`File exceeds 2 GiB: ${relative}`);
        }
        files.push({ relative, remotePath: path.posix.join(remotePath, name), localPath });
      } else {
        // 符号链接与设备/FIFO/socket 等特殊文件跳过并计数，不跟随符号链接。
        skipped++;
      }
    }
  };
  await walk(resolvedRoot, [], rootListing);
  for (const directory of directories) {
    const existing = await inspectLocalPath(directory.localPath);
    if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
      throw new Error(`Local destination is not a directory: ${directory.relative}`);
    }
  }
  for (const file of files) {
    const existing = await inspectLocalPath(file.localPath);
    if (!existing) continue;
    const message = localFileConflictMessage(file.relative, existing, force);
    if (message) throw new Error(message);
  }
  return { resolvedRoot, directories, files, skipped };
}

/**
 * 下载远端目录树到本地目录。
 * 默认对已存在的本地目标文件报错中止（与单文件一致），`--force` 覆盖。
 * 失败时在错误对象上附带 `recursiveSummary`（含已传输计数与失败相对路径）。
 */
export async function downloadRecursive(openChannel, remoteDir, localDir, force, options = {}) {
  const summary = { files: 0, directories: 0, skipped: 0, bytes: 0 };
  const onRetry = options.onRetry;
  const preserveMtime = options.preserveMtime !== false;
  let current = '';
  try {
    const localRoot = path.resolve(localDir);
    current = '.';
    const existingRoot = await inspectLocalPath(localRoot);
    if (existingRoot && (existingRoot.isSymbolicLink() || !existingRoot.isDirectory())) {
      throw new Error(`Local destination is not a directory: ${localDir}`);
    }
    const session = new TransferSession(openChannel, options);
    try {
      const plan = await planDownload(session, remoteDir, localRoot, force, onRetry, value => { current = value; });
      summary.skipped = plan.skipped;
      const rootMode = await fetchRemoteRootMode(session, plan.resolvedRoot, onRetry);
      current = '.';
      await ensureLocalDirectory(localRoot, rootMode);
      summary.directories = 1;
      for (const directory of plan.directories) {
        current = directory.relative;
        await ensureLocalDirectory(directory.localPath, directory.mode);
        summary.directories++;
      }
      let completed = 0;
      for (const file of plan.files) {
        current = file.relative;
        const { size } = await downloadFileWithSession(
          session, file.remotePath, file.localPath, force, onRetry, preserveMtime,
        );
        summary.files++;
        summary.bytes += size;
        completed++;
        options.onProgress?.(completed, plan.files.length, file.relative);
      }
      return assertSummaryShape(summary);
    } finally {
      session.close();
    }
  } catch (error) {
    if (error?.recursiveSummary) throw error;
    throw attachSummary(error, summary, current, current && current !== '.'
      ? `Recursive download failed at ${current}` : 'Recursive download failed');
  }
}

/** 远端目录创建：优先 sftp_mkdirp；旧服务端不支持时退回逐级 sftp_mkdir 并忽略已存在错误。 */
async function ensureRemoteDirectory(session, remotePath, onRetry) {
  try {
    await session.run(async channel => {
      channel.send({ type: 'sftp_mkdirp', requestId: 'cli', path: remotePath });
      const result = await channel.until('sftp_mkdirp_result');
      if (result.success !== true) throw new Error('Remote directory creation failed');
    }, onRetry);
  } catch (error) {
    if (error?.sftp === true && /Unsupported SFTP control message/i.test(errorMessage(error))) {
      await mkdirRemoteComponents(session, remotePath, onRetry);
      return;
    }
    throw preserveErrorContext(error, `Unable to create remote directory ${remotePath}`);
  }
}

function isAlreadyExistsError(error) {
  return error?.code === 11 || /exist/i.test(errorMessage(error));
}

async function mkdirRemoteComponents(session, remotePath, onRetry) {
  const absolute = remotePath.startsWith('/');
  const segments = remotePath.split('/').filter(segment => segment !== '' && segment !== '.');
  if (segments.includes('..')) throw new Error('Invalid remote path for directory creation');
  let current = '';
  for (const segment of segments) {
    current = current === '' ? (absolute ? `/${segment}` : segment) : `${current}/${segment}`;
    try {
      await session.run(async channel => {
        channel.send({ type: 'sftp_mkdir', requestId: 'cli', path: current });
        await channel.until('sftp_mkdir_result');
      }, onRetry);
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
    }
  }
}

/**
 * 递归扫描本地目录树（lstat，不跟随符号链接）。符号链接与特殊文件跳过并计数，
 * 文件数与单文件大小上限在传输前检查。`lstat`/`readdir` 可注入以便测试。
 */
export async function scanLocalDirectory(root, options = {}, setCurrent) {
  const lstat = options.lstat ?? fsLstat;
  const readdir = options.readdir ?? fsReaddir;
  const directories = [];
  const files = [];
  let skipped = 0;
  const walk = async (localDir, relativeSegments) => {
    const entries = await readdir(localDir, { withFileTypes: true });
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      setCurrent?.(typeof entry.name === 'string' && entry.name ? entry.name : '.');
      const name = validateEntryName(entry.name, 'usage');
      const segments = [...relativeSegments, name];
      const relative = assertSafeRelativePath(segments.join('/'), 'usage');
      setCurrent?.(relative);
      const localPath = path.join(localDir, name);
      const info = await lstat(localPath);
      if (info.isSymbolicLink()) {
        skipped++;
        continue;
      }
      if (info.isDirectory()) {
        if (directories.length + 1 > MAX_RECURSIVE_DIRECTORIES) {
          throw cliError('usage', `Directory tree contains more than ${MAX_RECURSIVE_DIRECTORIES} directories: ${relative}`);
        }
        directories.push({ relative, localPath, segments });
        await walk(localPath, segments);
      } else if (info.isFile()) {
        if (typeof info.size === 'number' && info.size > MAX_TRANSFER_FILE_SIZE) {
          throw new Error(`File exceeds 2 GiB: ${relative}`);
        }
        if (files.length + 1 > MAX_RECURSIVE_FILES) {
          throw cliError('usage', `Directory tree contains more than ${MAX_RECURSIVE_FILES} files: ${relative}`);
        }
        files.push({ relative, localPath, size: info.size, segments });
      } else {
        skipped++;
      }
    }
  };
  await walk(path.resolve(root), []);
  return { directories, files, skipped };
}

/**
 * 上传本地目录树到远端目录。远端目录自动逐级创建；文件复用 uploadFileWithSession
 * 的续传、权限位与 mtime 语义；无 `--force` 时远端已存在文件由服务端拒绝并中止。
 */
export async function uploadRecursive(openChannel, localDir, remoteDir, force, options = {}) {
  const summary = { files: 0, directories: 0, skipped: 0, bytes: 0 };
  const onRetry = options.onRetry;
  const preserveMtime = options.preserveMtime !== false;
  let current = '';
  try {
    const localRoot = path.resolve(localDir);
    current = '.';
    const rootInfo = await fsLstat(localRoot);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      throw new Error('Local source is not a directory; put --recursive requires a local directory');
    }
    const plan = await scanLocalDirectory(localRoot, options, value => { current = value; });
    summary.skipped = plan.skipped;
    const session = new TransferSession(openChannel, options);
    try {
      current = '.';
      await ensureRemoteDirectory(session, remoteDir, onRetry);
      summary.directories = 1;
      for (const directory of plan.directories) {
        current = directory.relative;
        const remotePath = path.posix.join(remoteDir, ...directory.segments);
        assertSafeRelativePath(directory.relative, 'usage');
        await ensureRemoteDirectory(session, remotePath, onRetry);
        summary.directories++;
      }
      let completed = 0;
      for (const file of plan.files) {
        current = file.relative;
        const remotePath = path.posix.join(remoteDir, ...file.segments);
        const result = await uploadFileWithSession(
          session, file.localPath, remotePath, force, onRetry, preserveMtime,
        );
        summary.files++;
        summary.bytes += typeof result?.size === 'number' ? result.size : (file.size ?? 0);
        completed++;
        options.onProgress?.(completed, plan.files.length, file.relative);
      }
      return assertSummaryShape(summary);
    } finally {
      session.close();
    }
  } catch (error) {
    if (error?.recursiveSummary) throw error;
    throw attachSummary(error, summary, current, current && current !== '.'
      ? `Recursive upload failed at ${current}` : 'Recursive upload failed');
  }
}
