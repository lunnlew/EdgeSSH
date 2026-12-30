export const MAX_SFTP_FILE_SIZE = 2 * 1024 * 1024 * 1024;
export const MAX_SFTP_UPLOAD_SIZE = 2 * 1024 * 1024 * 1024;
export const SFTP_UPLOAD_CHUNK_SIZE = 64 * 1024;

export interface SFTPEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number | string;
  mtime: string | number;
  permissions: string | number;
  permissionsRaw?: string | number;
  uid?: string | number;
  gid?: string | number;
  owner?: string;
  group?: string;
  /** 搜索结果中的完整远端路径；存在时操作该条目直接使用它而非拼接当前目录。 */
  path?: string;
  /** 符号链接目标。 */
  target?: string;
}

export interface LocalizedText {
  zh: string;
  en: string;
}

export type JsonRecord = Record<string, unknown>;

export interface NewDirectoryPath {
  path: string;
  recursive: boolean;
}

export function normalizePath(input: string): string {
  if (typeof input !== 'string' || input.length === 0 || new TextEncoder().encode(input).length > 4096) throw new Error('Invalid path');
  if (!input.startsWith('/') || /[\0-\x1f\x7f]/.test(input)) throw new Error('Invalid path');
  return input;
}

export function validateName(input: string): string {
  const name = input;
  if (!name || name === '.' || name === '..' || name.length > 255 || name.includes('/') || /[\0-\x1f\x7f]/.test(name)) {
    throw new Error('Invalid file name');
  }
  return name;
}

export function joinPath(parent: string, name: string): string {
  return normalizePath(`${parent.endsWith('/') ? parent : `${parent}/`}${validateName(name)}`);
}

/** 搜索结果可能包含相对子路径，此时应优先使用服务端给出的完整路径。 */
export function entryPath(cwd: string, entry: SFTPEntry): string {
  return entry.path ? normalizePath(entry.path) : joinPath(cwd, entry.name);
}

/** 单级相对名称沿用 mkdir；多级、带 ./ 或绝对路径用 mkdirp 兼容已有目录。 */
export function parseNewDirectoryPath(cwd: string, input: string): NewDirectoryPath {
  if (typeof input !== 'string' || input.length === 0) throw new Error('Invalid folder path');
  const rawSegments = input.split('/');
  const absolute = input.startsWith('/');
  const segments: string[] = [];
  let recursive = absolute || rawSegments.length > 1;
  for (const raw of rawSegments) {
    if (raw === '') continue;
    if (raw === '.') {
      recursive = true;
      continue;
    }
    validateName(raw);
    segments.push(raw);
  }
  if (segments.length === 0) throw new Error('Invalid folder path');
  const base = absolute ? '/' : (cwd.endsWith('/') ? cwd : `${cwd}/`);
  return { path: normalizePath(`${base}${segments.join('/')}`), recursive };
}

export function splitWebkitRelativePath(path: string): string[] {
  if (typeof path !== 'string' || path.length === 0) throw new Error('Invalid folder path');
  const segments = path.split('/');
  if (segments.length < 2) throw new Error('Invalid folder path');
  for (const segment of segments) {
    validateName(segment);
    if (segment.includes('\\')) throw new Error('Invalid folder path');
  }
  return segments;
}

export function remoteListingMtime(value: unknown): number | null {
  const numeric = numberValue(value);
  if (numeric !== null && numeric > 0) return numeric;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function parentPath(path: string): string {
  let normalized = normalizePath(path);
  while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  if (normalized === '/') return '/';
  return normalized.slice(0, normalized.lastIndexOf('/')) || '/';
}

export function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function numberValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function fileSizeValue(value: unknown): number | string | null {
  const numeric = numberValue(value);
  if (numeric !== null) return numeric;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  return value.replace(/^0+(?=\d)/, '');
}

export function sizeExceedsLimit(value: number | string): boolean {
  if (typeof value === 'number') return value > MAX_SFTP_FILE_SIZE;
  const limit = String(MAX_SFTP_FILE_SIZE);
  return value.length > limit.length || (value.length === limit.length && value > limit);
}

export function transferSize(value: unknown): number | null {
  const size = fileSizeValue(value);
  if (size === null || sizeExceedsLimit(size)) return null;
  return typeof size === 'number' ? size : Number(size);
}

export function parseSftpEntry(value: unknown): SFTPEntry | null {
  if (!isRecord(value) || typeof value.name !== 'string') return null;
  let name: string;
  try { name = validateName(value.name); } catch { return null; }
  const rawType = typeof value.type === 'string' ? value.type.toLowerCase() : 'other';
  const type: SFTPEntry['type'] = rawType === 'dir' || rawType === 'directory'
    ? 'directory'
    : rawType === 'file' || rawType === 'regular'
      ? 'file'
      : rawType === 'link' || rawType === 'symlink'
        ? 'symlink'
        : 'other';
  return {
    name,
    type,
    size: fileSizeValue(value.size) ?? 0,
    mtime: typeof value.mtime === 'string' || typeof value.mtime === 'number' ? value.mtime : '',
    permissions: typeof value.permissions === 'string' || typeof value.permissions === 'number' ? value.permissions : '',
    permissionsRaw: typeof value.permissionsRaw === 'string' || typeof value.permissionsRaw === 'number' ? value.permissionsRaw : undefined,
    uid: typeof value.uid === 'string' || typeof value.uid === 'number' ? value.uid : undefined,
    gid: typeof value.gid === 'string' || typeof value.gid === 'number' ? value.gid : undefined,
    owner: typeof value.owner === 'string' ? value.owner : undefined,
    group: typeof value.group === 'string' ? value.group : undefined,
    target: typeof value.target === 'string' && value.target ? value.target : undefined,
  };
}
