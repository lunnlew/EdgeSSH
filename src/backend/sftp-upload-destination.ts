import { SFTP_STATUS, SFTPStatusError, getSFTPFileKind, type SFTPAttrs, type SFTPClient } from '../ssh/sftp';
import { SFTPConflictError } from './sftp-errors';

export interface SftpUploadDestinationHost {
  client(): SFTPClient;
  validatePath(path: string): void;
  safeSize(attrs: SFTPAttrs): number | null;
}

/**
 * 覆盖写前用 lstat 读取目标类型与权限位；带 expectedMtime 时同时做并发冲突校验，
 * 不一致直接抛 SFTPConflictError（只在控制消息里回报，不创建任何文件）。
 * 拒绝覆盖符号链接、目录和特殊文件，避免静默替换目标类型或跟随链接写到别处。
 */
export async function destinationPermissions(
  host: SftpUploadDestinationHost,
  path: string,
  expectedMtime?: number | null,
): Promise<number | undefined> {
  const checkMtime = expectedMtime !== undefined && expectedMtime !== null;
  let attrs: SFTPAttrs;
  try {
    attrs = await host.client().lstat(path);
  } catch (error) {
    if (!checkMtime) return undefined;
    if (error instanceof SFTPStatusError && error.code === SFTP_STATUS.NO_SUCH_FILE) {
      throw new SFTPConflictError('The remote file was removed since it was opened');
    }
    throw error;
  }
  const kind = getSFTPFileKind(attrs);
  if (kind !== 'file' && kind !== 'unknown') {
    throw new Error(kind === 'symlink'
      ? 'Refusing to overwrite a remote symbolic link destination'
      : 'Remote upload destination is not a regular file');
  }
  if (checkMtime && attrs.mtime !== expectedMtime) {
    throw new SFTPConflictError();
  }
  return attrs.permissions === undefined ? undefined : attrs.permissions & 0o7777;
}

export function temporaryUploadPath(host: SftpUploadDestinationHost, path: string): string {
  const separator = path.lastIndexOf('/');
  const parent = separator >= 0 ? path.slice(0, separator + 1) : '';
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const temporary = `${parent}.cf-webssh-upload-${suffix}`;
  host.validatePath(temporary);
  return temporary;
}

export function uploadPath(host: SftpUploadDestinationHost, path: string, uploadId?: string): string {
  if (uploadId === undefined) return temporaryUploadPath(host, path);
  const separator = path.lastIndexOf('/');
  const parent = separator >= 0 ? path.slice(0, separator + 1) : '';
  const temporary = `${parent}.cf-webssh-upload-${uploadId}`;
  host.validatePath(temporary);
  if (temporary === path) throw new Error('Upload temporary path conflicts with destination');
  return temporary;
}

/**
 * 续传覆盖上传时先校验目标是否仍满足 expectedMtime；校验失败说明本次上传无法继续，
 * 清理已留下的临时半文件，避免冲突后残留。
 */
export async function destinationPermissionsForUpload(
  host: SftpUploadDestinationHost,
  path: string,
  expectedMtime: number | null | undefined,
  uploadId: string | undefined,
  resume: boolean,
): Promise<number | undefined> {
  try {
    return await destinationPermissions(host, path, expectedMtime);
  } catch (error) {
    if (resume && uploadId !== undefined) {
      await host.client().removeFile(uploadPath(host, path, uploadId)).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * 读取可续传的半文件现有大小；不存在返回 null。拒绝符号链接等非普通文件，
 * 以及比声明上传大小还大的不匹配状态。
 */
export async function existingUploadOffset(
  host: SftpUploadDestinationHost,
  path: string,
  size: number,
): Promise<number | null> {
  let attrs: SFTPAttrs;
  try {
    attrs = await host.client().lstat(path);
  } catch (error) {
    if (error instanceof SFTPStatusError && error.code === SFTP_STATUS.NO_SUCH_FILE) return null;
    throw error;
  }
  if (getSFTPFileKind(attrs) !== 'file') throw new Error('Remote upload path is not a regular file');
  const existing = host.safeSize(attrs);
  if (existing === null || existing > size) throw new Error('Remote partial upload does not match the declared size');
  return existing;
}

export async function assertDestinationAbsent(host: SftpUploadDestinationHost, path: string): Promise<void> {
  try {
    await host.client().lstat(path);
  } catch (error) {
    if (error instanceof SFTPStatusError && error.code === SFTP_STATUS.NO_SUCH_FILE) return;
    throw error;
  }
  throw new SFTPConflictError('The destination file already exists');
}
