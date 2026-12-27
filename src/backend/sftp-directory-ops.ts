import {
  SFTPStatusError,
  getSFTPFileKind,
  type SFTPAttrs,
  type SFTPClient,
} from '../ssh/sftp';
import { SFTPConflictError } from './sftp-errors';
import {
  MAX_FILENAME_BYTES,
  MAX_KNOWN_DIRECTORIES,
  MAX_RMTREE_DEPTH,
  MAX_RMTREE_ENTRIES,
  RMTREE_CONCURRENCY,
} from './sftp-limits';
import type { SendJSON } from './sftp-types';

export interface SftpDirectoryHost {
  client(): SFTPClient;
  assertReady(): void;
  validatePath(path: string): void;
  reportError(operation: string, error: unknown, requestId?: string): void;
  sendJSON: SendJSON;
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
