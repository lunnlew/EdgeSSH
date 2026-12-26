/** 文件列表本地排序：只重排当前目录已加载的条目，不发起 SFTP / Worker 请求。 */
export type FileSortKey = 'name' | 'size' | 'type' | 'mtime';
export type FileSortDirection = 'asc' | 'desc';

export interface FileSort {
  key: FileSortKey;
  direction: FileSortDirection;
}

export interface SortableFileEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number | string;
  mtime: string | number;
}

export const FILE_SORT_STORAGE_KEY = 'workers-webssh.fileSort';
export const DEFAULT_FILE_SORT: FileSort = { key: 'name', direction: 'asc' };

const SORT_KEYS: readonly FileSortKey[] = ['name', 'size', 'type', 'mtime'];

export function isFileSortKey(value: unknown): value is FileSortKey {
  return typeof value === 'string' && (SORT_KEYS as readonly string[]).includes(value);
}

export function isFileSortDirection(value: unknown): value is FileSortDirection {
  return value === 'asc' || value === 'desc';
}

export function parseFileSort(value: unknown): FileSort {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_FILE_SORT };
  const candidate = value as Record<string, unknown>;
  if (!isFileSortKey(candidate.key) || !isFileSortDirection(candidate.direction)) return { ...DEFAULT_FILE_SORT };
  return { key: candidate.key, direction: candidate.direction };
}

type SortStorage = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): SortStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export function loadFileSort(storage?: SortStorage | null): FileSort {
  try {
    const raw = (storage ?? defaultStorage())?.getItem(FILE_SORT_STORAGE_KEY);
    return raw ? parseFileSort(JSON.parse(raw)) : { ...DEFAULT_FILE_SORT };
  } catch {
    return { ...DEFAULT_FILE_SORT };
  }
}

export function saveFileSort(sort: FileSort, storage?: SortStorage | null): void {
  try {
    (storage ?? defaultStorage())?.setItem(FILE_SORT_STORAGE_KEY, JSON.stringify(sort));
  } catch { /* 存储不可用时仍保留当前页面排序。 */ }
}

/** 点同一列切换升降序；换列时名称/类型默认升序，大小/修改时间默认降序。 */
export function nextFileSort(current: FileSort, key: FileSortKey): FileSort {
  if (current.key === key) return { key, direction: current.direction === 'asc' ? 'desc' : 'asc' };
  return { key, direction: key === 'size' || key === 'mtime' ? 'desc' : 'asc' };
}

function numericSize(value: number | string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function mtimeValue(value: string | number): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 0;
    return Math.abs(value) < 100_000_000_000 ? value * 1000 : value;
  }
  if (!value.trim()) return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return Math.abs(numeric) < 100_000_000_000 ? numeric * 1000 : numeric;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function typeRank(type: SortableFileEntry['type']): number {
  return type === 'directory' ? 0 : type === 'file' ? 1 : type === 'symlink' ? 2 : 3;
}

/** 目录始终排在文件/链接之前；同值时按当前语言的自然名称顺序稳定排列。 */
export function sortFileEntries<T extends SortableFileEntry>(entries: readonly T[], sort: FileSort, locale: string): T[] {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  const compareNames = (left: T, right: T) => collator.compare(left.name, right.name);
  return [...entries].sort((left, right) => {
    const leftDirectory = left.type === 'directory';
    const rightDirectory = right.type === 'directory';
    if (leftDirectory !== rightDirectory) return leftDirectory ? -1 : 1;
    let result: number;
    switch (sort.key) {
      case 'size':
        result = numericSize(left.size) - numericSize(right.size);
        break;
      case 'type':
        result = typeRank(left.type) - typeRank(right.type);
        break;
      case 'mtime':
        result = mtimeValue(left.mtime) - mtimeValue(right.mtime);
        break;
      default:
        result = compareNames(left, right);
    }
    if (result === 0) return compareNames(left, right);
    return sort.direction === 'asc' ? result : -result;
  });
}
