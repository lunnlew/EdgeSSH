import type { UploadResumeOptions } from './sftp-upload';

export interface DownloadRequestFields {
  offset: number;
  expectedSize?: number;
  expectedMtime?: number;
}

export interface UploadStartFields {
  size: number;
  overwrite: boolean;
  expectedMtime?: number | null;
  sourceMtime?: number;
  options: UploadResumeOptions;
}

export interface ChownRequestFields {
  uid?: number;
  gid?: number;
}

export interface ExtractRequestFields {
  path: string;
  targetDir?: string;
}

export interface SearchRequestFields {
  path: string;
  query: string;
}

export interface SymlinkRequestFields {
  linkPath: string;
  target: string;
}

export function parseSftpRequestId(value: unknown): string;
export function parseSftpRequestId(value: unknown, required: true): string;
export function parseSftpRequestId(value: unknown, required: false): string | undefined;
export function parseSftpRequestId(value: unknown, required = true): string | undefined {
  if (typeof value === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (!required) return undefined;
  throw new Error('Invalid SFTP request identifier');
}

export function parseSftpPath(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid remote path');
  return value;
}

export function parseOptionalNonNegativeInteger(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}`);
  return value;
}

export function parseDownloadRequest(value: Record<string, unknown>): DownloadRequestFields {
  const offset = value.offset === undefined ? 0 : value.offset;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid download offset');
  const expectedSize = parseOptionalNonNegativeInteger(value.expectedSize, 'download size');
  const expectedMtime = parseOptionalNonNegativeInteger(value.expectedMtime, 'download modification time');
  return { offset, expectedSize, expectedMtime };
}

export function parseUploadStart(value: Record<string, unknown>): UploadStartFields {
  if (typeof value.size !== 'number') throw new Error('Invalid upload size');
  if (typeof value.overwrite !== 'boolean') throw new Error('Invalid upload overwrite option');
  const expectedMtime = value.expectedMtime;
  if (expectedMtime !== undefined && expectedMtime !== null
    && (typeof expectedMtime !== 'number' || !Number.isSafeInteger(expectedMtime) || expectedMtime < 0)) {
    throw new Error('Invalid expected modification time');
  }
  if (value.resume !== undefined && typeof value.resume !== 'boolean') throw new Error('Invalid upload resume option');
  if (value.uploadId !== undefined && (typeof value.uploadId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(value.uploadId))) {
    throw new Error('Invalid upload identifier');
  }
  const permissions = value.permissions;
  if (permissions !== undefined
    && (typeof permissions !== 'number' || !Number.isSafeInteger(permissions) || permissions < 0 || permissions > 0o777)) {
    throw new Error('Invalid upload permissions');
  }
  const sourceMtime = value.sourceMtime;
  if (sourceMtime !== undefined
    && (typeof sourceMtime !== 'number' || !Number.isSafeInteger(sourceMtime) || sourceMtime < 0 || sourceMtime > 0xffffffff)) {
    throw new Error('Invalid source modification time');
  }
  return {
    size: value.size,
    overwrite: value.overwrite,
    expectedMtime: expectedMtime as number | null | undefined,
    ...(sourceMtime === undefined ? {} : { sourceMtime }),
    options: {
      uploadId: value.uploadId as string | undefined,
      resume: value.resume === true,
      permissions: permissions as number | undefined,
    },
  };
}

export function parseUidGid(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

export function parseChownRequest(value: Record<string, unknown>): ChownRequestFields {
  const uid = parseUidGid(value.uid, 'uid');
  const gid = parseUidGid(value.gid, 'gid');
  if (uid === undefined && gid === undefined) throw new Error('Invalid uid or gid');
  return { ...(uid === undefined ? {} : { uid }), ...(gid === undefined ? {} : { gid }) };
}

export function parseExtractRequest(value: Record<string, unknown>): ExtractRequestFields {
  const path = parseSftpPath(value.path);
  const targetDir = value.targetDir === undefined ? undefined : parseSftpPath(value.targetDir);
  return { path, ...(targetDir === undefined ? {} : { targetDir }) };
}

export function parsePermissionMode(value: unknown): number {
  if (typeof value !== 'number') throw new Error('Invalid permission mode');
  return value;
}

export function parseSearchRequest(value: Record<string, unknown>): SearchRequestFields {
  const path = parseSftpPath(value.path);
  if (typeof value.query !== 'string') throw new Error('Invalid search query');
  return { path, query: value.query };
}

export function parseSymlinkRequest(value: Record<string, unknown>): SymlinkRequestFields {
  return { linkPath: parseSftpPath(value.linkPath), target: parseSftpPath(value.target) };
}
