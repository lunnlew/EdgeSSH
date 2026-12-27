// 收藏与最近连接仅保存在当前浏览器，作为界面偏好，不写入 D1，也不产生 Worker 请求。
export const FAVORITE_HOSTS_STORAGE_KEY = 'workers-webssh.favoriteHostIds';
export const RECENT_HOSTS_STORAGE_KEY = 'workers-webssh.recentHosts';
const MAX_RECENT_HOSTS = 8;
const MAX_HOST_ID_LENGTH = 128;

export interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface RecentHostEntry {
  id: string;
  at: number;
}

function defaultStorage(): PreferenceStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function readJson(storage: PreferenceStorage | null, key: string): unknown {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) as unknown : null;
  } catch {
    return null;
  }
}

function validHostId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_HOST_ID_LENGTH;
}

function readFavorites(storage: PreferenceStorage | null): string[] {
  const value = readJson(storage, FAVORITE_HOSTS_STORAGE_KEY);
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(validHostId))];
}

function readRecents(storage: PreferenceStorage | null): RecentHostEntry[] {
  const value = readJson(storage, RECENT_HOSTS_STORAGE_KEY);
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const entries: RecentHostEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { id?: unknown; at?: unknown };
    if (!validHostId(record.id) || typeof record.at !== 'number' || !Number.isFinite(record.at)) continue;
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    entries.push({ id: record.id, at: record.at });
    if (entries.length >= MAX_RECENT_HOSTS) break;
  }
  return entries;
}

function write(storage: PreferenceStorage | null, key: string, value: unknown): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // 浏览器禁用存储或额度已满时，收藏仍在本页内存中生效。
  }
}

export class HostPreferences {
  private favorites: string[];
  private recents: RecentHostEntry[];
  private readonly storage: PreferenceStorage | null;

  constructor(storage: PreferenceStorage | null | undefined = defaultStorage()) {
    this.storage = storage ?? null;
    this.favorites = readFavorites(this.storage);
    this.recents = readRecents(this.storage);
  }

  isFavorite(hostId: string): boolean {
    return this.favorites.includes(hostId);
  }

  toggleFavorite(hostId: string): boolean {
    if (!validHostId(hostId)) return false;
    const next = !this.isFavorite(hostId);
    this.favorites = next
      ? [...this.favorites, hostId]
      : this.favorites.filter((id) => id !== hostId);
    write(this.storage, FAVORITE_HOSTS_STORAGE_KEY, this.favorites);
    return next;
  }

  get recentIds(): string[] {
    return this.recents.map((entry) => entry.id);
  }

  recordRecent(hostId: string, at = Date.now()): void {
    if (!validHostId(hostId)) return;
    const timestamp = Number.isFinite(at) ? at : Date.now();
    this.recents = [
      { id: hostId, at: timestamp },
      ...this.recents.filter((entry) => entry.id !== hostId),
    ].slice(0, MAX_RECENT_HOSTS);
    write(this.storage, RECENT_HOSTS_STORAGE_KEY, this.recents);
  }

  prune(validHostIds: Iterable<string>): void {
    const valid = new Set(validHostIds);
    const favorites = this.favorites.filter((id) => valid.has(id));
    const recents = this.recents.filter((entry) => valid.has(entry.id));
    if (favorites.length !== this.favorites.length) {
      this.favorites = favorites;
      write(this.storage, FAVORITE_HOSTS_STORAGE_KEY, this.favorites);
    }
    if (recents.length !== this.recents.length) {
      this.recents = recents;
      write(this.storage, RECENT_HOSTS_STORAGE_KEY, this.recents);
    }
  }
}
