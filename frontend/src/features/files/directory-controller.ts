import type { SftpClientMessage } from '../../../../src/shared/protocol';
import {
  normalizePath, parentPath, parseSftpEntry,
  type JsonRecord, type LocalizedText, type SFTPEntry,
} from './model';
import type { StorageLike } from './paths';
import type { FileManagerElements } from './elements';
import type { PendingRequest } from './request-tracker';
import { DirectoryListingCache, type DirectoryListing } from './directory-cache';
import { PathHistory } from './path-history';

/** Listener invoked whenever the FileManager's current working directory changes. */
export type CwdChangeListener = (cwd: string) => void;

type FilePathsModule = typeof import('./paths');

export interface FileDirectoryDeps {
  elements: Pick<FileManagerElements, 'path' | 'loading' | 'empty' | 'error'>;
  localize(copy: LocalizedText): string;
  isChinese(): boolean;
  isReady(): boolean;
  isSocketOpen(): boolean;
  generation(): number;
  createRequest(
    operation: string,
    path: string,
    extra?: Partial<Pick<PendingRequest, 'historyMode' | 'historyIndex' | 'restorePath'>>,
  ): string;
  getPending(requestId: string): PendingRequest | undefined;
  isPending(requestId: string, pending: PendingRequest): boolean;
  deletePending(requestId: string): void;
  allocateTreeRequestId(): string;
  send(message: SftpClientMessage): void;
  reportServerError(message: JsonRecord): void;
  confirmDiscard(): boolean | Promise<boolean>;
  cancelOpenEditorRequest(): void;
  sortedEntries(entries: SFTPEntry[]): SFTPEntry[];
  applyListing(entries: SFTPEntry[], isTruncated: boolean, directoryChanged: boolean): LocalizedText;
  setStatus(copy: LocalizedText): void;
  showError(message: string): void;
  updateControls(): void;
}

/** localStorage 在隐私模式 / 被禁用时可能直接抛错，这里统一降级为「不记录」。 */
function resolvePathStorage(): Pick<StorageLike, 'getItem' | 'setItem'> | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** 目录导航、历史记录、目录缓存、目录树列表请求与路径记忆。 */
export class FileDirectoryController {
  private readonly deps: FileDirectoryDeps;
  private readonly location = new PathHistory();
  /** 用户主动切目录/刷新的序号；迟到的「恢复上次目录」不能覆盖它之后的操作。 */
  private navigationRevision = 0;
  private activeListRequest: string | null = null;
  /** 按目录缓存最近列表，供面板导航、目录树展开与祖先预取共享。 */
  private readonly listings: DirectoryListingCache;
  /** 当前主机 id；临时连接没有 id，不写 localStorage。 */
  private hostId: string | null = null;
  private readonly pathStorage: Pick<StorageLike, 'getItem' | 'setItem'> | null;
  private paths: FilePathsModule | null = null;
  private pathsLoading: Promise<FilePathsModule | null> | null = null;
  /** 恢复上次目录失败后，等回落列表返回时展示的提示。 */
  private listNotice: LocalizedText | null = null;
  /** Registered cwd-change listeners, notified on every successful cwd mutation. */
  private cwdListeners = new Set<CwdChangeListener>();

  constructor(deps: FileDirectoryDeps) {
    this.deps = deps;
    this.pathStorage = resolvePathStorage();
    this.listings = new DirectoryListingCache({
      generation: () => deps.generation(),
      allocateTreeRequestId: () => deps.allocateTreeRequestId(),
      send: (message) => deps.send(message),
    });
  }

  get cwd(): string {
    return this.location.currentPath;
  }

  get canGoBack(): boolean {
    return this.location.canGoBack;
  }

  get canGoUp(): boolean {
    return this.location.canGoUp;
  }

  get atHome(): boolean {
    return this.location.atHome;
  }

  setHostId(hostId: string | null): void {
    this.hostId = hostId;
  }

  hasActiveListRequest(): boolean {
    return this.activeListRequest !== null;
  }

  setListNotice(copy: LocalizedText | null): void {
    this.listNotice = copy;
  }

  clearNotice(): void {
    this.listNotice = null;
  }

  onCwdChange(listener: CwdChangeListener): () => void {
    this.cwdListeners.add(listener);
    return () => { this.cwdListeners.delete(listener); };
  }

  clearListeners(): void {
    this.cwdListeners.clear();
  }

  /** sftp_ready 后初始化目录位置。 */
  initializeConnection(cwd: string): void {
    this.location.initialize(cwd);
    this.emitCwdChange(cwd);
    this.deps.elements.path.value = cwd;
  }

  /** 连接关闭时丢弃在途列目录状态，保留当前位置直到重置连接。 */
  handleConnectionLost(): void {
    this.activeListRequest = null;
    this.listings.clear();
    this.listings.rejectAll(new Error('SFTP connection closed'));
  }

  resetPendingRequests(): void {
    this.activeListRequest = null;
    this.listings.clear();
    this.listings.rejectAll(new Error('SFTP session reset'));
  }

  resetLocation(): void {
    this.location.reset();
  }

  markPathInput(): void {
    this.navigationRevision++;
  }

  list(path = this.location.currentPath): string | null {
    this.navigationRevision++;
    return this.requestList(path, 'push');
  }

  navigate(path: string): void {
    let normalized: string;
    try {
      normalized = normalizePath(path);
    } catch {
      this.deps.showError(this.deps.localize({ zh: '请输入有效的绝对路径。', en: 'Enter a valid absolute path.' }));
      return;
    }
    void this.navigateGuarded(normalized, 'push');
  }

  back(): void {
    if (!this.deps.isReady() || !this.location.canGoBack) return;
    void this.navigateGuarded(this.location.previousEntry!, 'index', this.location.previousIndex);
  }

  up(): void {
    if (this.deps.isReady()) void this.navigateGuarded(parentPath(this.location.currentPath), 'push');
  }

  home(): void {
    if (this.deps.isReady()) void this.navigateGuarded(this.location.homePath, 'push');
  }

  refresh(): void {
    if (!this.deps.isReady()) return;
    this.navigationRevision++;
    this.listings.clear();
    this.requestList(this.location.currentPath, 'none');
  }

  /** 连上后回到该主机上次访问的目录；目录已失效时由 handleServerError 回落 /。 */
  async restoreRememberedDirectory(home: string): Promise<void> {
    const generation = this.deps.generation();
    const navigationRevision = this.navigationRevision;
    const paths = await this.loadPathModule();
    if (generation !== this.deps.generation() || !this.deps.isReady() || navigationRevision !== this.navigationRevision) return;
    let remembered: string | null = null;
    if (paths && this.hostId) {
      const record = paths.readRememberedPath(this.pathStorage, this.hostId);
      if (record) {
        try {
          remembered = normalizePath(record.directory);
        } catch {
          remembered = null;
        }
      }
    }
    const restore = remembered !== null && remembered !== home ? remembered : null;
    this.deps.elements.path.value = restore ?? home;
    this.requestList(restore ?? home, restore ? 'push' : 'none', undefined, restore !== null);
  }

  /**
   * Fetch directory entries for the tree view **without** disturbing the
   * right-side panel (cwd, history, activeListRequest, or rendered entries).
   * Uses a `tree-` prefixed requestId so handleListResult / handleServerError
   * route the response to the tree channel instead of the normal list flow.
   */
  fetchDirectoryEntries(path: string): Promise<{ path: string; entries: SFTPEntry[]; isTruncated: boolean }> {
    if (!this.deps.isReady() || !this.deps.isSocketOpen()) {
      return Promise.reject(new Error(this.deps.localize({ zh: 'SFTP 尚未就绪。', en: 'SFTP is not ready.' })));
    }
    let normalized: string;
    try {
      normalized = normalizePath(path);
    } catch {
      return Promise.reject(new Error(this.deps.localize({ zh: '路径无效。', en: 'Invalid path.' })));
    }
    return this.listings.fetch(normalized).then((listing) => ({
      path: listing.path,
      entries: this.deps.sortedEntries(listing.entries),
      isTruncated: listing.isTruncated,
    }));
  }

  /** 切目录前先确认编辑器里的未保存改动。 */
  private async navigateGuarded(
    path: string,
    historyMode: PendingRequest['historyMode'],
    historyIndex?: number,
  ): Promise<void> {
    this.navigationRevision++;
    if (!(await this.deps.confirmDiscard())) return;
    if (!this.deps.isReady()) return;
    this.requestList(path, historyMode, historyIndex);
  }

  private loadPathModule(): Promise<FilePathsModule | null> {
    this.pathsLoading ??= import('./paths').then(
      (module) => {
        this.paths = module;
        return module;
      },
      () => null,
    );
    return this.pathsLoading;
  }

  private requestList(
    path: string,
    historyMode: PendingRequest['historyMode'],
    historyIndex?: number,
    restorePath = false,
  ): string | null {
    if (!this.deps.isReady() || !this.deps.isSocketOpen()) return null;
    let normalized: string;
    try { normalized = normalizePath(path); } catch {
      this.deps.showError(this.deps.localize({ zh: '请输入有效的绝对路径。', en: 'Enter a valid absolute path.' }));
      return null;
    }
    if (this.activeListRequest) this.deps.deletePending(this.activeListRequest);
    // 切目录会让还在途中的「打开编辑器」请求过期，避免迟到结果在新目录里弹出编辑器。
    if (normalized !== this.location.currentPath) this.deps.cancelOpenEditorRequest();
    const requestId = this.deps.createRequest('list', normalized, { historyMode, historyIndex, restorePath });
    const pending = this.deps.getPending(requestId);
    if (!pending) return null;
    this.activeListRequest = requestId;
    this.deps.elements.loading.hidden = false;
    this.deps.elements.empty.hidden = true;
    this.deps.elements.error.hidden = true;
    this.deps.setStatus({ zh: `正在读取 ${normalized}`, en: `Loading ${normalized}` });
    void this.listings.fetch(normalized).then(
      (listing) => this.applyDirectoryListing(requestId, pending, listing),
      (error) => {
        if (!this.deps.isPending(requestId, pending)) return;
        this.deps.reportServerError({
          type: 'sftp_error',
          requestId,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return requestId;
  }

  private applyDirectoryListing(requestId: string, pending: PendingRequest, listing: DirectoryListing): void {
    if (!this.deps.isPending(requestId, pending)) return;
    if (pending.generation !== this.deps.generation() || pending.operation !== 'list') return;
    this.deps.deletePending(requestId);
    if (requestId !== this.activeListRequest) return;
    this.activeListRequest = null;
    const path = listing.path;
    const directoryChanged = path !== this.location.currentPath || pending.historyMode !== 'none';
    this.location.commit(path, pending.historyMode, pending.historyIndex);
    this.emitCwdChange(path);
    this.rememberDirectory(path);
    this.deps.elements.path.value = path;
    this.deps.elements.loading.hidden = true;
    this.deps.elements.error.hidden = true;
    const listStatus = this.deps.applyListing(listing.entries, listing.isTruncated, directoryChanged);
    const notice = this.listNotice;
    this.listNotice = null;
    this.deps.setStatus(notice ?? listStatus);
    this.deps.updateControls();
  }

  /** 面板列表请求也经由共享 tree- 通道返回，由 DirectoryListingCache.fetch 的 Promise 驱动渲染。 */
  handleListResult(message: JsonRecord): void {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    if (requestId.startsWith('tree-')) {
      this.resolveTreeList(message, requestId);
    }
  }

  /** 处理列目录请求的错误：过期请求直接忽略，恢复上次目录失败时回落 /。 */
  handleListError(requestId: string, pending: PendingRequest | undefined): 'ignore' | 'handled' | 'continue' {
    if (pending?.operation === 'list' && requestId !== this.activeListRequest) return 'ignore';
    if (requestId === this.activeListRequest) {
      this.activeListRequest = null;
      this.deps.elements.loading.hidden = true;
    }
    // 恢复上次目录失败：回落到 / 并提示一句，不把用户丢在错误面板里。
    if (pending?.operation === 'list' && pending.restorePath) {
      this.listNotice = {
        zh: '上次访问的目录已不可用，已回到 /。',
        en: 'The last visited folder is unavailable; returned to /.',
      };
      this.requestList('/', 'none');
      return 'handled';
    }
    return 'continue';
  }

  /** Resolve a pending tree-view fetch promise with parsed, sorted entries. */
  private resolveTreeList(message: JsonRecord, requestId: string): void {
    this.listings.resolve(requestId, () => {
      let path: string;
      try { path = normalizePath(typeof message.path === 'string' ? message.path : ''); }
      catch {
        throw new Error(
          this.deps.localize({ zh: '目录列表数据异常。', en: 'The directory listing response was malformed.' }),
          { cause: 'invalid path in tree list result' },
        );
      }
      if (!Array.isArray(message.entries)) {
        throw new Error(
          this.deps.localize({ zh: '目录列表数据异常。', en: 'The directory listing response was malformed.' }),
          { cause: 'invalid entries in tree list result' },
        );
      }
      const entries = message.entries
        .map((raw) => parseSftpEntry(raw))
        .filter((item): item is SFTPEntry => item !== null);
      entries.sort((left, right) => {
        if (left.type === 'directory' && right.type !== 'directory') return -1;
        if (left.type !== 'directory' && right.type === 'directory') return 1;
        return left.name.localeCompare(right.name, this.deps.isChinese() ? 'zh-CN' : 'en', { numeric: true, sensitivity: 'base' });
      });
      return { path, entries, isTruncated: message.isTruncated === true };
    });
  }

  /** Reject a single pending tree-view fetch promise with the server error message. */
  rejectTreeList(message: JsonRecord, requestId: string): void {
    this.listings.reject(requestId, () => {
      const fallback = this.deps.localize({ zh: '文件操作失败。', en: 'The file operation failed.' });
      const serverMessage = typeof message.message === 'string' && message.message ? message.message : fallback;
      return new Error(serverMessage);
    });
  }

  /** 记录该主机最后成功列出的目录（localStorage 只存主机 id、路径、时间戳）。 */
  private rememberDirectory(directory: string): void {
    if (!this.hostId || !this.paths) return;
    this.paths.writeRememberedPath(this.pathStorage, this.hostId, directory);
  }

  /** Notify all registered cwd-change listeners. Listener errors are swallowed. */
  private emitCwdChange(cwd: string): void {
    this.cwdListeners.forEach((listener) => {
      try { listener(cwd); } catch { /* listener errors are non-fatal */ }
    });
  }
}
