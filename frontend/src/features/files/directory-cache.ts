import type { SftpClientMessage } from '../../../../src/shared/protocol';
import type { SFTPEntry } from './model';

export interface DirectoryListing {
  path: string;
  entries: SFTPEntry[];
  isTruncated: boolean;
}

/** 短时复用的目录结果：面板列表与目录树共享同一次 sftp_list。 */
const DIRECTORY_CACHE_TTL_MS = 10_000;
const DIRECTORY_CACHE_LIMIT = 64;

export interface DirectoryCacheHost {
  generation(): number;
  allocateTreeRequestId(): string;
  send(message: SftpClientMessage): void;
}

interface PendingTreeList {
  resolve: (value: DirectoryListing) => void;
  reject: (error: Error) => void;
  generation: number;
}

/** 目录列表的共享缓存、在途请求合并与 tree- 响应 Promise 结算。 */
export class DirectoryListingCache {
  private readonly cache = new Map<string, { listing: DirectoryListing; fetchedAt: number }>();
  private readonly fetches = new Map<string, Promise<DirectoryListing>>();
  private readonly treeLists = new Map<string, PendingTreeList>();
  private revision = 0;
  private readonly host: DirectoryCacheHost;

  constructor(host: DirectoryCacheHost) {
    this.host = host;
  }

  /** 同一目录的并发请求（面板、目录树、祖先预取）共享一次在途 sftp_list。 */
  fetch(path: string): Promise<DirectoryListing> {
    const cached = this.cache.get(path);
    if (cached) {
      if (Date.now() - cached.fetchedAt <= DIRECTORY_CACHE_TTL_MS) {
        this.cache.delete(path);
        this.cache.set(path, cached);
        return Promise.resolve(cached.listing);
      }
      this.cache.delete(path);
    }
    const inflight = this.fetches.get(path);
    if (inflight) return inflight;
    const generation = this.host.generation();
    const revision = this.revision;
    const requestId = this.host.allocateTreeRequestId();
    const response = new Promise<DirectoryListing>((resolve, reject) => {
      this.treeLists.set(requestId, { resolve, reject, generation });
      this.host.send({ type: 'sftp_list', requestId, path });
    });
    const resolved = response.then((listing) => {
      if (generation === this.host.generation() && revision === this.revision) {
        this.store(path, listing);
      }
      return listing;
    });
    let tracked: Promise<DirectoryListing>;
    tracked = resolved.finally(() => {
      if (this.fetches.get(path) === tracked) this.fetches.delete(path);
    });
    this.fetches.set(path, tracked);
    return tracked;
  }

  /** 仅在请求仍属于当前连接代际时解析并结算 Promise。 */
  resolve(requestId: string, parse: () => DirectoryListing): void {
    const entry = this.treeLists.get(requestId);
    if (!entry || entry.generation !== this.host.generation()) return;
    this.treeLists.delete(requestId);
    try {
      entry.resolve(parse());
    } catch (error) {
      entry.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  reject(requestId: string, createError: () => Error): void {
    const entry = this.treeLists.get(requestId);
    if (!entry || entry.generation !== this.host.generation()) return;
    this.treeLists.delete(requestId);
    entry.reject(createError());
  }

  rejectAll(error: Error): void {
    this.treeLists.forEach((entry) => {
      entry.reject(error);
    });
    this.treeLists.clear();
  }

  clear(): void {
    this.revision++;
    this.cache.clear();
    this.fetches.clear();
  }

  private store(path: string, listing: DirectoryListing): void {
    if (this.cache.has(path)) this.cache.delete(path);
    this.cache.set(path, { listing, fetchedAt: Date.now() });
    while (this.cache.size > DIRECTORY_CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}
