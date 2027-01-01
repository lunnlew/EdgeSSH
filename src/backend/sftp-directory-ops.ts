import {
  SFTP_STATUS,
  SFTPStatusError,
  getSFTPFileKind,
  type SFTPAttrs,
  type SFTPClient,
} from '../ssh/sftp';
import {
  SFTPConflictError,
  SftpOperationError,
  SearchCancelledError,
  SearchTimeoutError,
} from './sftp-errors';
import {
  MAX_FILENAME_BYTES,
  MAX_KNOWN_DIRECTORIES,
  MAX_PATH_BYTES,
  MAX_RMTREE_DEPTH,
  MAX_RMTREE_ENTRIES,
  MAX_SEARCH_DEPTH,
  MAX_SEARCH_DURATION_MS,
  MAX_SEARCH_ENTRIES,
  MAX_SEARCH_QUERY_BYTES,
  MAX_SEARCH_RESULTS,
  RMTREE_CONCURRENCY,
  SEARCH_PROGRESS_INTERVAL_MS,
} from './sftp-limits';
import type { SftpSearchMatch } from '../shared/protocol';
import { sftpAuditTargetId, type SftpAuditSink, type SendJSON } from './sftp-types';

const encoder = new TextEncoder();

export interface SearchOptions {
  /** 注入虚拟时钟，便于确定性测试深度 / 条数 / 时限边界。 */
  readonly now?: () => number;
  readonly progressIntervalMs?: number;
}

function assertSafeRemotePathSyntax(path: string, label: string): void {
  if (typeof path !== 'string' || path.length === 0 || /[\0-\x1f\x7f]/.test(path)) {
    throw new Error(`Invalid ${label}`);
  }
  if (encoder.encode(path).length > MAX_PATH_BYTES) throw new Error(`${label} exceeds the maximum length`);
}

function splitPathSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '' && segment !== '.');
}

/**
 * 词法解析符号链接目标并校验边界：
 * 相对目标只能解析到链接所在目录的子树内，绝对目标从根目录解析，均不允许向上越界；
 * 同时拒绝自指链接，避免创建环或借软链逃逸到未授权目录。
 */
export function resolveSymlinkTarget(linkPath: string, target: string): string {
  assertSafeRemotePathSyntax(linkPath, 'symbolic link path');
  assertSafeRemotePathSyntax(target, 'symbolic link target');
  if (target.length === 0) throw new Error('Invalid symbolic link target');
  const absoluteLink = linkPath.startsWith('/');
  const absoluteTarget = target.startsWith('/');
  const linkSegments = splitPathSegments(linkPath);
  if (linkSegments.length === 0) throw new Error('Invalid symbolic link path');
  const baseSegments = absoluteTarget || (!absoluteLink && linkSegments.length === 1)
    ? []
    : linkSegments.slice(0, -1);
  const resolvedSegments = [...baseSegments];
  // 相对目标最远只能回退到链接所在目录；绝对目标最远只能回退到根目录。
  let relativeDepth = 0;
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (relativeDepth === 0) {
        throw new Error('Symbolic link target escapes its allowed directory');
      }
      relativeDepth--;
      resolvedSegments.pop();
      continue;
    }
    relativeDepth++;
    resolvedSegments.push(segment);
  }
  if (resolvedSegments.length === 0) throw new Error('Invalid symbolic link target');
  const prefix = absoluteLink || absoluteTarget ? '/' : '';
  const resolved = `${prefix}${resolvedSegments.join('/')}`;
  const resolvedLink = `${absoluteLink ? '/' : ''}${linkSegments.join('/')}`;
  if (resolved === resolvedLink) throw new Error('Symbolic link target must not point to itself');
  if (encoder.encode(resolved).length > MAX_PATH_BYTES) {
    throw new Error('Symbolic link target exceeds the maximum length');
  }
  return resolved;
}

function sanitizeSymlinkTarget(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || /[\0-\x1f\x7f]/.test(value)) return undefined;
  if (encoder.encode(value).length > MAX_PATH_BYTES) return undefined;
  return value;
}

/** 从 POSIX longname（`link -> target`）中提取符号链接目标；不可信或不存在时返回 undefined。 */
export function parseSymlinkTargetFromLongname(longname: string): string | undefined {
  if (!longname || longname.length > 4096) return undefined;
  const match = /\s->\s(.+)$/.exec(longname.trim());
  return match ? sanitizeSymlinkTarget(match[1].trim()) : undefined;
}

/** SFTP v3 服务器对 SYMLINK/READLINK 失败返回的状态码并不一致（2/3/4/8），统一为可读文案并保留原始 code。 */
function explainSymlinkStatus(error: unknown): unknown {
  if (!(error instanceof SFTPStatusError)) return error;
  const unsupported = error.code === SFTP_STATUS.OP_UNSUPPORTED
    || (error.code === SFTP_STATUS.FAILURE
      && /unsupport|not supported|not implemented|not permitted/i.test(error.description));
  if (unsupported) {
    return new SFTPStatusError(
      error.code, error.requestId, 'This SFTP server does not support symbolic link operations', error.language,
    );
  }
  return error;
}

/** 写 / 删 / 递归路径的每一级已存在祖先必须是真实目录，绝不借助软链父目录越界。 */
export async function assertNoSymlinkAncestors(client: SFTPClient, path: string): Promise<void> {
  const trimmed = path.replace(/\/+$/, '');
  let slash = trimmed.lastIndexOf('/');
  while (slash > 0) {
    const ancestor = trimmed.slice(0, slash);
    let attrs: SFTPAttrs;
    try {
      attrs = await client.lstat(ancestor);
    } catch (error) {
      if (error instanceof SFTPStatusError && error.code === SFTP_STATUS.NO_SUCH_FILE) return;
      throw error;
    }
    const kind = getSFTPFileKind(attrs);
    if (kind === 'symlink') {
      throw new SFTPStatusError(
        SFTP_STATUS.PERMISSION_DENIED, 0, 'Refusing to traverse a symbolic link in the remote path', '',
      );
    }
    // 仅拦截软链祖先；非目录祖先由各操作自身的 lstat / mkdir 冲突校验处理。
    slash = ancestor.lastIndexOf('/');
  }
}

function relativeSearchName(root: string, child: string): string {
  return root === '/' ? child.slice(1) : child.slice(root.length + 1);
}

export interface SftpDirectoryHost {
  client(): SFTPClient;
  assertReady(): void;
  validatePath(path: string): void;
  reportError(operation: string, error: unknown, requestId?: string): void;
  sendJSON: SendJSON;
  audit?: SftpAuditSink;
  hostId?: () => string | undefined;
}

/** 远端目录变更操作：删除、递归删除、建目录、重命名与权限修改，带目录存在缓存。 */
export class SftpDirectoryOperations {
  private readonly host: SftpDirectoryHost;
  /** 近期已确认存在的目录，避免批量建目录 / 上传目录时重复 mkdir+lstat。 */
  private readonly knownDirectories = new Set<string>();

  constructor(host: SftpDirectoryHost) {
    this.host = host;
  }

  async remove(requestId: string, path: string, directory: boolean): Promise<void> {
    const operation = directory ? 'rmdir' : 'delete';
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      await assertNoSymlinkAncestors(this.host.client(), path);
      if (directory) {
        await this.host.client().rmdir(path);
        this.forgetKnownDirectories(path);
      } else {
        await this.host.client().removeFile(path);
      }
      this.host.sendJSON(directory
        ? { type: 'sftp_rmdir_result', requestId, path, success: true }
        : { type: 'sftp_delete_result', requestId, path, success: true });
    } catch (error) {
      this.host.reportError(operation, error, requestId);
    }
  }


  /**
   * 递归删除目录。先遍历收集全部子项，超过上限时不删除任何内容；
   * 删除阶段不跟随符号链接，目录按由深到浅的顺序移除。
   */
  async rmtree(requestId: string, path: string): Promise<void> {
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      const target = path.replace(/\/+$/, '');
      if (!target) throw new Error('Refusing to delete the remote root directory');
      const segments = target.split('/');
      if (segments.includes('.') || segments.includes('..')) throw new Error('Invalid remote path for recursive delete');
      this.host.validatePath(target);
      await assertNoSymlinkAncestors(this.host.client(), target);
      if (getSFTPFileKind(await this.host.client().lstat(target)) !== 'directory') {
        throw new Error('Recursive delete requires a directory');
      }
      if (/^\/+$/.test(await this.host.client().realpath(target))) throw new Error('Refusing to delete the remote root directory');
      const encoder = new TextEncoder();
      const files: string[] = [];
      const directories: Array<{ path: string; depth: number; order: number }> = [];
      let count = 0;
      const walk = async (directory: string, depth: number): Promise<void> => {
        if (depth > MAX_RMTREE_DEPTH) throw new Error('Directory tree is too deep to delete recursively');
        if (getSFTPFileKind(await this.host.client().lstat(directory)) !== 'directory') {
          throw new Error('Remote directory changed during recursive delete');
        }
        const handle = await this.host.client().openDir(directory);
        try {
          for (;;) {
            const batch = await this.host.client().readDir(handle);
            if (batch === null || batch.length === 0) break;
            for (const entry of batch) {
              if (entry.filename === '.' || entry.filename === '..') continue;
              const filenameBytes = encoder.encode(entry.filename).length;
              if (filenameBytes < 1 || filenameBytes > MAX_FILENAME_BYTES || entry.filename.includes('\0') || entry.filename.includes('/')) {
                throw new Error('SFTP server returned an invalid filename');
              }
              if (++count > MAX_RMTREE_ENTRIES) {
                throw new Error(`Directory contains more than ${MAX_RMTREE_ENTRIES} entries; refusing to delete recursively`);
              }
              const child = directory.endsWith('/') ? `${directory}${entry.filename}` : `${directory}/${entry.filename}`;
              this.host.validatePath(child);
              let kind = getSFTPFileKind(entry.attrs);
              if (kind === 'unknown') kind = getSFTPFileKind(await this.host.client().lstat(child));
              if (kind === 'directory') {
                directories.push({ path: child, depth: depth + 1, order: directories.length });
                await walk(child, depth + 1);
              } else {
                files.push(child);
              }
            }
          }
        } finally {
          await this.host.client().closeHandle(handle).catch(() => undefined);
        }
      };
      await walk(target, 0);
      // 同级条目可并发删除，但目录按深度从深到浅分波执行，保证子目录先于父目录移除。
      await this.runBoundedTasks(files, RMTREE_CONCURRENCY, async (file) => {
        await this.host.client().removeFile(file);
      });
      const orderedDirectories = [...directories].sort((left, right) => (
        right.depth - left.depth || right.order - left.order
      ));
      for (let index = 0; index < orderedDirectories.length;) {
        const depth = orderedDirectories[index].depth;
        const level: string[] = [];
        while (index < orderedDirectories.length && orderedDirectories[index].depth === depth) {
          level.push(orderedDirectories[index].path);
          index++;
        }
        await this.runBoundedTasks(level, RMTREE_CONCURRENCY, async (directory) => {
          await this.host.client().rmdir(directory);
        });
      }
      await this.host.client().rmdir(target);
      this.forgetKnownDirectories(target);
      this.host.sendJSON({ type: 'sftp_rmtree_result', requestId, path: target, success: true, deleted: count });
    } catch (error) {
      this.host.reportError('rmtree', error, requestId);
    }
  }


  async mkdir(requestId: string, path: string): Promise<void> {
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      await assertNoSymlinkAncestors(this.host.client(), path);
      await this.host.client().mkdir(path, { permissions: 0o755 });
      this.remember(path);
      this.host.sendJSON({ type: 'sftp_mkdir_result', requestId, path, success: true });
    } catch (error) {
      this.host.reportError('mkdir', error, requestId);
    }
  }


  /** 递归创建目录；已存在的目录跳过，符号链接或普通文件占用路径时明确拒绝。 */
  async mkdirp(requestId: string, path: string): Promise<void> {
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      const absolute = path.startsWith('/');
      const segments = path.split('/').filter((segment) => segment !== '' && segment !== '.');
      if (segments.includes('..')) throw new Error('Invalid remote path for recursive directory creation');
      // 复用本连接内已确认存在的目录：上传目录时后续每个子目录只需 1 次 mkdir。
      // 若命中缓存但实际已被外部删除，清空缓存后从头按原始流程重试一次。
      for (let attempt = 0; ; attempt++) {
        let skippedKnown = false;
        try {
          let current = '';
          for (const segment of segments) {
            current = current === ''
              ? (absolute ? `/${segment}` : segment)
              : `${current}/${segment}`;
            this.host.validatePath(current);
            if (this.knownDirectories.has(current)) {
              skippedKnown = true;
              continue;
            }
            try {
              await this.host.client().mkdir(current, { permissions: 0o755 });
              this.remember(current);
            } catch (error) {
              if (!(error instanceof SFTPStatusError)) throw error;
              let attrs: SFTPAttrs;
              try {
                attrs = await this.host.client().lstat(current);
              } catch {
                throw error;
              }
              if (getSFTPFileKind(attrs) !== 'directory') {
                throw new SFTPConflictError('A remote path component exists and is not a directory');
              }
              this.remember(current);
            }
          }
          break;
        } catch (error) {
          if (!skippedKnown || attempt > 0) throw error;
          this.knownDirectories.clear();
        }
      }
      this.host.sendJSON({ type: 'sftp_mkdirp_result', requestId, path, success: true });
    } catch (error) {
      this.host.reportError('mkdirp', error, requestId);
    }
  }


  async rename(requestId: string, oldPath: string, newPath: string): Promise<void> {
    try {
      this.host.assertReady();
      this.host.validatePath(oldPath);
      this.host.validatePath(newPath);
      await this.host.client().rename(oldPath, newPath);
      this.forgetKnownDirectories(oldPath);
      this.host.sendJSON({ type: 'sftp_rename_result', requestId, oldPath, newPath, success: true });
    } catch (error) {
      this.host.reportError('rename', error, requestId);
    }
  }


  async chmod(requestId: string, path: string, mode: number): Promise<void> {
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
        throw new Error('Invalid permission mode');
      }
      await this.host.client().setstat(path, { permissions: mode });
      this.host.sendJSON({ type: 'sftp_chmod_result', requestId, path, mode, success: true });
    } catch (error) {
      this.host.reportError('chmod', error, requestId);
    }
  }


  /**
   * 修改属主/属组：SFTP v3 通过 SETSTAT 的 UID_GID 属性提交（该属性要求 uid/gid 同时给出，
   * 缺省的一方沿用当前 lstat 值）。权限不足、服务器不支持、路径不存在都映射为明确错误码，
   * 绝不静默成功；拒绝跟随符号链接修改目标所有权。
   */
  async chown(requestId: string, path: string, uidInput?: number, gidInput?: number): Promise<void> {
    let uid = uidInput;
    let gid = gidInput;
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      assertSafeRemotePathSyntax(path, 'remote path');
      const validateId = (value: unknown, label: string): number | undefined => {
        if (value === undefined) return undefined;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
          throw new SftpOperationError('chown_invalid_id', `Invalid ${label}`);
        }
        return value;
      };
      uid = validateId(uid, 'uid');
      gid = validateId(gid, 'gid');
      if (uid === undefined && gid === undefined) throw new SftpOperationError('chown_invalid_id', 'Invalid uid or gid');
      await assertNoSymlinkAncestors(this.host.client(), path);
      let attrs: SFTPAttrs;
      try {
        attrs = await this.host.client().lstat(path);
      } catch (error) {
        throw this.explainChownStatus(error, uid, gid);
      }
      if (getSFTPFileKind(attrs) === 'symlink') {
        throw new SftpOperationError('chown_symlink_refused', 'Refusing to change ownership of a symbolic link');
      }
      if (uid === undefined) {
        if (attrs.uid === undefined) throw new SftpOperationError('chown_unsupported', 'SFTP server did not report the current uid');
        uid = attrs.uid;
      }
      if (gid === undefined) {
        if (attrs.gid === undefined) throw new SftpOperationError('chown_unsupported', 'SFTP server did not report the current gid');
        gid = attrs.gid;
      }
      try {
        await this.host.client().chown(path, uid, gid);
      } catch (error) {
        throw this.explainChownStatus(error, uid, gid);
      }
      this.host.sendJSON({ type: 'sftp_chown_result', requestId, path, uid, gid, success: true });
      this.host.audit?.({
        action: 'sftp.chown',
        targetType: 'sftp',
        targetId: sftpAuditTargetId(this.host.hostId?.(), [`u=${uid}`, `g=${gid}`, `p=${path}`]),
      });
    } catch (error) {
      this.host.reportError('chown', error, requestId);
    }
  }

  /** 将 SFTP STATUS/网络错误映射为前端可判定的受控错误码与明确文案。 */
  private explainChownStatus(error: unknown, uid: number | undefined, gid: number | undefined): unknown {
    if (error instanceof SftpOperationError) return error;
    if (!(error instanceof SFTPStatusError)) return error;
    const text = `${error.description}`;
    if (error.code === SFTP_STATUS.PERMISSION_DENIED
      || (error.code === SFTP_STATUS.FAILURE && /permission|denied|not permitted/i.test(text))) {
      return new SftpOperationError(
        'chown_permission_denied',
        `Permission denied: changing ownership of uid ${uid ?? '?'} gid ${gid ?? '?'} requires root or CAP_CHOWN`,
        error.code,
      );
    }
    if (error.code === SFTP_STATUS.OP_UNSUPPORTED
      || (error.code === SFTP_STATUS.FAILURE && /unsupport|not supported|not implemented/i.test(text))) {
      return new SftpOperationError(
        'chown_unsupported',
        'This SFTP server does not support changing file ownership',
        error.code,
      );
    }
    if (error.code === SFTP_STATUS.NO_SUCH_FILE) {
      return new SftpOperationError('chown_not_found', 'Remote path does not exist', error.code);
    }
    return error;
  }

  /**
   * 有界递归文件名搜索：深度命中、条数、总条目与时间任一超限即显式报错；
   * 遍历绝不进入符号链接目录，命中符号链接时附带其目标供展示。
   */
  async search(
    requestId: string,
    path: string,
    query: string,
    signal: AbortSignal,
    options: SearchOptions = {},
  ): Promise<void> {
    const now = options.now ?? Date.now;
    const progressIntervalMs = options.progressIntervalMs ?? SEARCH_PROGRESS_INTERVAL_MS;
    const startedAt = now();
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      const trimmedQuery = query.trim();
      if (!trimmedQuery || encoder.encode(trimmedQuery).length > MAX_SEARCH_QUERY_BYTES
        || /[\0-\x1f\x7f]/.test(trimmedQuery)) {
        throw new Error('Invalid search query');
      }
      const root = path.replace(/\/+$/, '') || '/';
      const segments = root.split('/');
      if (segments.includes('.') || segments.includes('..')) throw new Error('Invalid remote path for search');
      this.host.validatePath(root);
      const rootAttrs = await this.bounded(this.host.client().lstat(root), startedAt, signal, now);
      if (getSFTPFileKind(rootAttrs) !== 'directory') throw new Error('Remote search root must be a directory');

      const needle = trimmedQuery.toLocaleLowerCase();
      const matches: SftpSearchMatch[] = [];
      const stack: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }];
      let visited = 0;
      let lastProgressAt = startedAt;
      let lastProgressVisited = 0;
      let lastProgressPath = '';
      const checkBounds = (): void => {
        if (signal.aborted) throw new SearchCancelledError();
        if (now() - startedAt >= MAX_SEARCH_DURATION_MS) throw new SearchTimeoutError();
      };
      const emitProgress = (depth: number, currentPath: string, force = false): void => {
        if (!force && currentPath === lastProgressPath
          && now() - lastProgressAt < progressIntervalMs && visited - lastProgressVisited < 100) return;
        lastProgressAt = now();
        lastProgressVisited = visited;
        lastProgressPath = currentPath;
        this.host.sendJSON({
          type: 'sftp_search_progress', requestId, visited, matches: matches.length, depth,
          maxDepth: MAX_SEARCH_DEPTH, maxResults: MAX_SEARCH_RESULTS, maxDurationMs: MAX_SEARCH_DURATION_MS,
        });
      };
      emitProgress(0, root, true);

      while (stack.length > 0) {
        checkBounds();
        const current = stack.pop()!;
        const handle = await this.bounded(this.host.client().openDir(current.path), startedAt, signal, now);
        try {
          for (;;) {
            checkBounds();
            const batch = await this.bounded(this.host.client().readDir(handle), startedAt, signal, now);
            if (batch === null || batch.length === 0) break;
            for (const entry of batch) {
              checkBounds();
              if (entry.filename === '.' || entry.filename === '..') continue;
              const filenameBytes = encoder.encode(entry.filename).length;
              if (filenameBytes < 1 || filenameBytes > MAX_FILENAME_BYTES
                || entry.filename.includes('\0') || entry.filename.includes('/')) {
                throw new Error('SFTP server returned an invalid filename');
              }
              if (++visited > MAX_SEARCH_ENTRIES) {
                throw new Error(`Remote search exceeded ${MAX_SEARCH_ENTRIES} entries`);
              }
              const child = current.path.endsWith('/')
                ? `${current.path}${entry.filename}`
                : `${current.path}/${entry.filename}`;
              this.host.validatePath(child);
              let kind = getSFTPFileKind(entry.attrs);
              if (kind === 'unknown') {
                kind = getSFTPFileKind(await this.bounded(this.host.client().lstat(child), startedAt, signal, now));
              }
              const name = relativeSearchName(root, child);
              const matched = entry.filename.toLocaleLowerCase().includes(needle);
              if (matched && matches.length >= MAX_SEARCH_RESULTS) {
                throw new Error(`Remote search exceeded ${MAX_SEARCH_RESULTS} matches`);
              }
              if (kind === 'symlink') {
                if (matched) {
                  let target: string | undefined;
                  try {
                    target = sanitizeSymlinkTarget(await this.bounded(this.host.client().readlink(child), startedAt, signal, now));
                  } catch (error) {
                    if (error instanceof SearchCancelledError || error instanceof SearchTimeoutError) throw error;
                    target = parseSymlinkTargetFromLongname(entry.longname);
                  }
                  matches.push({ name, path: child, type: 'symlink', ...(target ? { target } : {}) });
                }
                continue;
              }
              if (kind === 'directory') {
                if (current.depth + 1 > MAX_SEARCH_DEPTH) {
                  throw new Error(`Remote search exceeded the maximum depth of ${MAX_SEARCH_DEPTH} levels`);
                }
                stack.push({ path: child, depth: current.depth + 1 });
              }
              if (matched) {
                matches.push({
                  name, path: child,
                  type: kind === 'directory' ? 'directory' : kind === 'file' ? 'file' : 'other',
                  ...(entry.attrs.size !== undefined ? { size: entry.attrs.size } : {}),
                  ...(entry.attrs.mtime !== undefined ? { mtime: entry.attrs.mtime } : {}),
                });
              }
            }
            emitProgress(current.depth, current.path);
          }
        } finally {
          await this.host.client().closeHandle(handle).catch(() => undefined);
        }
        emitProgress(current.depth, current.path);
      }
      checkBounds();
      matches.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
      this.host.sendJSON({
        type: 'sftp_search_result', requestId, path: root, query: trimmedQuery,
        matches, visited, durationMs: now() - startedAt,
      });
    } catch (error) {
      if (error instanceof SearchCancelledError || error instanceof SearchTimeoutError) throw error;
      throw error;
    }
  }

  /** 查看符号链接目标；先以 lstat 确认条目确实是软链，不跟随目标。 */
  async readlink(requestId: string, path: string): Promise<void> {
    try {
      this.host.assertReady();
      this.host.validatePath(path);
      assertSafeRemotePathSyntax(path, 'remote path');
      const attrs = await this.host.client().lstat(path);
      if (getSFTPFileKind(attrs) !== 'symlink') {
        throw new SFTPStatusError(SFTP_STATUS.FAILURE, 0, 'Remote path is not a symbolic link', '');
      }
      const target = sanitizeSymlinkTarget(await this.host.client().readlink(path));
      if (!target) throw new Error('SFTP server returned an invalid symbolic link target');
      this.host.sendJSON({ type: 'sftp_readlink_result', requestId, path, target });
    } catch (error) {
      this.host.reportError('readlink', explainSymlinkStatus(error), requestId);
    }
  }

  /** 创建符号链接；拒绝越界目标、软链父目录与已存在的目标路径，绝不覆盖。 */
  async symlink(requestId: string, linkPath: string, target: string): Promise<void> {
    try {
      this.host.assertReady();
      this.host.validatePath(linkPath);
      this.host.validatePath(target);
      const resolvedTarget = resolveSymlinkTarget(linkPath, target);
      await assertNoSymlinkAncestors(this.host.client(), linkPath);
      try {
        await this.host.client().lstat(linkPath);
      } catch (error) {
        if (!(error instanceof SFTPStatusError) || error.code !== SFTP_STATUS.NO_SUCH_FILE) throw error;
        await this.host.client().symlink(linkPath, target);
        this.host.sendJSON({
          type: 'sftp_symlink_result', requestId, linkPath, target, resolvedTarget, success: true,
        });
        return;
      }
      throw new SFTPConflictError('Symbolic link path already exists');
    } catch (error) {
      this.host.reportError('symlink', explainSymlinkStatus(error), requestId);
    }
  }

  private bounded<T>(
    promise: Promise<T>,
    startedAt: number,
    signal: AbortSignal,
    now: () => number,
  ): Promise<T> {
    if (signal.aborted) return Promise.reject(new SearchCancelledError());
    const remaining = MAX_SEARCH_DURATION_MS - (now() - startedAt);
    if (remaining <= 0) return Promise.reject(new SearchTimeoutError());
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new SearchTimeoutError()), remaining);
      const onAbort = () => reject(new SearchCancelledError());
      signal.addEventListener('abort', onAbort, { once: true });
      const cleanup = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      promise.then(
        (value) => { cleanup(); resolve(value); },
        (error) => { cleanup(); reject(error); },
      );
    });
  }

  remember(path: string): void {
    if (!path || path === '.') return;
    if (this.knownDirectories.has(path)) this.knownDirectories.delete(path);
    else if (this.knownDirectories.size >= MAX_KNOWN_DIRECTORIES) {
      const oldest = this.knownDirectories.values().next().value;
      if (oldest !== undefined) this.knownDirectories.delete(oldest);
    }
    this.knownDirectories.add(path);
  }

  private forgetKnownDirectories(path: string): void {
    const prefix = path === '/' ? '/' : `${path.replace(/\/+$/, '')}/`;
    const trimmed = path.replace(/\/+$/, '') || '/';
    for (const known of this.knownDirectories) {
      if (known === trimmed || known === path || known.startsWith(prefix)) this.knownDirectories.delete(known);
    }
  }

  private async runBoundedTasks<T>(
    items: readonly T[],
    limit: number,
    task: (item: T) => Promise<void>,
  ): Promise<void> {
    if (items.length === 0) return;
    let cursor = 0;
    let failure: unknown;
    let failed = false;
    const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
      while (!failed) {
        const index = cursor++;
        if (index >= items.length) return;
        try {
          await task(items[index]);
        } catch (error) {
          if (!failed) {
            failed = true;
            failure = error;
          }
        }
      }
    });
    await Promise.all(workers);
    if (failed) throw failure;
  }


  clearKnownDirectories(): void {
    this.knownDirectories.clear();
  }
}
