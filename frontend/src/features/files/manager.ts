import type { FileListView } from './list-view';
import type { FileSortKey } from './sort';
import { FileBrowserController } from './list-controller';
import type { SftpClientMessage } from '../../../../src/shared/protocol';
import { FileEditorSession } from './editor-session';
import { FileTransferController } from './transfer-controller';
// 按主机记住路径的模块在连接成功后才按需加载，首屏不带这段逻辑。
import type { StorageLike } from './paths';
import {
  normalizePath, joinPath, parseNewDirectoryPath, parentPath, isRecord,
  sizeExceedsLimit, parseSftpEntry,
  type LocalizedText, type SFTPEntry, type JsonRecord, type NewDirectoryPath,
} from './model';


export interface FileManagerElements {
  panel: HTMLElement;
  path: HTMLInputElement;
  filter: HTMLInputElement;
  back: HTMLButtonElement;
  up: HTMLButtonElement;
  home: HTMLButtonElement;
  refresh: HTMLButtonElement;
  upload: HTMLButtonElement;
  uploadFolder: HTMLButtonElement;
  download: HTMLButtonElement;
  edit: HTMLButtonElement;
  chmod: HTMLButtonElement;
  mkdir: HTMLButtonElement;
  rename: HTMLButtonElement;
  delete: HTMLButtonElement;
  uploadInput: HTMLInputElement;
  uploadFolderInput: HTMLInputElement;
  tableWrap: HTMLElement;
  tableBody: HTMLTableSectionElement;
  loading: HTMLElement;
  empty: HTMLElement;
  error: HTMLElement;
  status: HTMLElement;
  progress: HTMLElement;
  progressLabel: HTMLElement;
  progressBar: HTMLProgressElement;
  progressCancel: HTMLButtonElement;
}

export interface FileManagerOptions {
  elements: FileManagerElements;
  getLanguage?: () => string;
  confirm?: (message: string) => boolean | Promise<boolean>;
  prompt?: (message: string, defaultValue?: string) => string | null | Promise<string | null>;
  onError?: (message: string) => void;
  onStatus?: (message: string) => void;
}

/** Listener invoked whenever the FileManager's current working directory changes. */
export type CwdChangeListener = (cwd: string) => void;

interface DirectoryListing {
  path: string;
  entries: SFTPEntry[];
  isTruncated: boolean;
}

/** 短时复用的目录结果：面板列表与目录树共享同一次 sftp_list。 */
const DIRECTORY_CACHE_TTL_MS = 10_000;
const DIRECTORY_CACHE_LIMIT = 64;

interface PendingRequest {
  generation: number;
  operation: string;
  path: string;
  historyMode?: 'push' | 'none' | 'index';
  historyIndex?: number;
  /** 这是「恢复上次目录」的请求；失败时回落 / 并提示，而不是当普通错误。 */
  restorePath?: boolean;
}

type SocketData = string | ArrayBuffer | ArrayBufferView | Blob;
type FilePathsModule = typeof import('./paths');

const DISCONNECTED: LocalizedText = {
  zh: '连接 SSH 后即可管理文件',
  en: 'Connect to SSH to manage files',
};

const DISCONNECTED_CHANNEL: LocalizedText = {
  zh: '文件管理连接已断开',
  en: 'File management connection lost',
};

// Auto-reconnect for the file manager after an unexpected drop.
// 多留一次重试窗口，避免主 SSH 重连较慢时文件通道先放弃、丢失可续传状态。
const RECONNECT_MAX_ATTEMPTS = 4;
const RECONNECT_DELAYS: readonly number[] = [1000, 2000, 4000, 6000];

function requiredElement<T extends Element>(root: ParentNode, id: string): T {
  const node = root.querySelector<T>(`#${id}`);
  if (!node) throw new Error(`Missing file manager element #${id}`);
  return node;
}

export function collectFileManagerElements(root: ParentNode = document): FileManagerElements {
  return {
    panel: requiredElement(root, 'file-manager-panel'),
    path: requiredElement(root, 'file-manager-path'),
    filter: requiredElement(root, 'file-filter'),
    back: requiredElement(root, 'file-back'),
    up: requiredElement(root, 'file-up'),
    home: requiredElement(root, 'file-home'),
    refresh: requiredElement(root, 'file-refresh'),
    upload: requiredElement(root, 'file-upload'),
    uploadFolder: requiredElement(root, 'file-upload-folder'),
    download: requiredElement(root, 'file-download'),
    edit: requiredElement(root, 'file-edit'),
    chmod: requiredElement(root, 'file-chmod'),
    mkdir: requiredElement(root, 'file-mkdir'),
    rename: requiredElement(root, 'file-rename'),
    delete: requiredElement(root, 'file-delete'),
    uploadInput: requiredElement(root, 'file-upload-input'),
    uploadFolderInput: requiredElement(root, 'file-upload-folder-input'),
    tableWrap: requiredElement(root, 'file-table-wrap'),
    tableBody: requiredElement(root, 'file-table-body'),
    loading: requiredElement(root, 'file-manager-loading'),
    empty: requiredElement(root, 'file-manager-empty'),
    error: requiredElement(root, 'file-manager-error'),
    status: requiredElement(root, 'file-manager-status'),
    progress: requiredElement(root, 'file-manager-progress'),
    progressLabel: requiredElement(root, 'file-manager-progress-label'),
    progressBar: requiredElement(root, 'file-manager-progress-bar'),
    progressCancel: requiredElement(root, 'file-manager-progress-cancel'),
  };
}

/** localStorage 在隐私模式 / 被禁用时可能直接抛错，这里统一降级为「不记录」。 */
function resolvePathStorage(): Pick<StorageLike, 'getItem' | 'setItem'> | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export class FileManager {
  private readonly elements: FileManagerElements;
  private readonly getLanguage: () => string;
  private readonly confirmAction: NonNullable<FileManagerOptions['confirm']>;
  private readonly promptAction: NonNullable<FileManagerOptions['prompt']>;
  private readonly onError?: FileManagerOptions['onError'];
  private readonly onStatus?: FileManagerOptions['onStatus'];
  private readonly bindings = new AbortController();
  private readonly browser: FileBrowserController;
  private readonly editorSession: FileEditorSession;
  private readonly transfer: FileTransferController;

  private socket: WebSocket | null = null;
  private generation = 0;
  private requestSequence = 0;
  private ready = false;
  private cwd = '/';
  private homePath = '/';
  private history = ['/'];
  private historyIndex = 0;
  /** 用户主动切目录/刷新的序号；迟到的「恢复上次目录」不能覆盖它之后的操作。 */
  private navigationRevision = 0;
  private pending = new Map<string, PendingRequest>();
  private activeListRequest: string | null = null;
  /** 按目录缓存最近列表，供面板导航、目录树展开与祖先预取共享。 */
  private readonly directoryCache = new Map<string, { listing: DirectoryListing; fetchedAt: number }>();
  private readonly directoryFetches = new Map<string, Promise<DirectoryListing>>();
  private directoryCacheRevision = 0;
  /** 当前主机 id；临时连接没有 id，不写 localStorage。 */
  private hostId: string | null = null;
  private readonly pathStorage: Pick<StorageLike, 'getItem' | 'setItem'> | null;
  private paths: FilePathsModule | null = null;
  private pathsLoading: Promise<FilePathsModule | null> | null = null;
  /** 恢复上次目录失败后，等回落列表返回时展示的提示。 */
  private listNotice: LocalizedText | null = null;
  private messageQueue: Promise<void> = Promise.resolve();
  private statusCopy: LocalizedText = DISCONNECTED;
  /** Auto-reconnect state: true while the SSH session is alive and we want a file channel. */
  private wantConnection = false;
  /** Last attach URL, saved for reconnection. */
  private url: string | null = null;
  /** Pending reconnect timer id, null when idle. */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Current reconnect attempt count (0 = no attempt). */
  private reconnectAttempts = 0;
  /** Pending tree-view directory fetch promises, keyed by `tree-` prefixed requestId. */
  private treeLists = new Map<string, {
    resolve: (value: { path: string; entries: SFTPEntry[]; isTruncated: boolean }) => void;
    reject: (error: Error) => void;
    generation: number;
  }>();
  /** Registered cwd-change listeners, notified on every successful cwd mutation. */
  private cwdListeners = new Set<CwdChangeListener>();

  constructor(options: FileManagerOptions) {
    this.elements = options.elements;
    this.getLanguage = options.getLanguage ?? (() => document.documentElement.lang || 'zh-CN');
    this.confirmAction = options.confirm ?? ((message) => window.confirm(message));
    this.promptAction = options.prompt ?? ((message, value) => window.prompt(message, value));
    this.onError = options.onError;
    this.onStatus = options.onStatus;
    this.pathStorage = resolvePathStorage();
    this.browser = new FileBrowserController({
      elements: this.elements,
      getLanguage: () => this.getLanguage(),
      isReady: () => this.ready,
      setStatus: (copy) => this.setStatus(copy),
      updateStatusText: (copy) => this.updateStatusText(copy),
      updateControls: () => this.updateControls(),
      activate: (entry) => this.activateEntry(entry),
    });
    this.transfer = new FileTransferController({
      localize: (copy) => this.localize(copy),
      confirmAction: this.confirmAction,
      isReady: () => this.ready,
      isSocketOpen: () => this.isSocketOpen(),
      generation: () => this.generation,
      cwd: () => this.cwd,
      hasEditorActivity: () => this.editorSession.hasPendingActivity(),
      selectedEntry: () => this.browser.selectedEntry(),
      findListedEntry: (path) => this.browser.entries.find((entry) => joinPath(this.cwd, entry.name) === path) ?? null,
      updateListedEntry: (path, size, mtime) => {
        const entry = this.browser.entries.find((item) => joinPath(this.cwd, item.name) === path);
        if (!entry) return;
        entry.size = size;
        if (mtime !== null) entry.mtime = mtime;
        this.browser.render();
      },
      refresh: () => this.refresh(),
      setListNotice: (copy) => { this.listNotice = copy; },
      hasActiveListRequest: () => this.activeListRequest !== null,
      createRequest: (operation, path) => this.createRequest(operation, path),
      deletePending: (requestId) => { this.pending.delete(requestId); },
      send: (message) => this.send(message),
      sendBinary: (buffer) => { this.socket!.send(buffer); },
      showError: (message) => this.showError(message),
      setStatus: (copy) => this.setStatus(copy),
      updateControls: () => this.updateControls(),
      showProgress: (operation, name, percent) => this.showProgress(operation, name, percent),
      hideProgress: () => this.hideProgress(),
      updateProgressLanguage: () => this.updateProgressLanguage(),
      saveBlob: (blob, name) => this.saveBlob(blob, name),
      completeEditorSave: (mtime) => this.editorSession.completeSave(mtime),
      abortEditorSave: () => this.editorSession.handleTransferAborted(),
      handleEditorSaveError: (conflict, fromAutosave, serverMessage) => this.editorSession.handleSaveError(conflict, fromAutosave, serverMessage),
    });
    this.editorSession = new FileEditorSession({
      elements: { panel: this.elements.panel, error: this.elements.error },
      localize: (copy) => this.localize(copy),
      confirmAction: this.confirmAction,
      isReady: () => this.ready,
      isSocketOpen: () => this.isSocketOpen(),
      generation: () => this.generation,
      cwd: () => this.cwd,
      hasTransfer: () => this.hasTransfer(),
      selectedEntry: () => this.browser.selectedEntry(),
      createRequest: (operation, path) => this.createRequest(operation, path),
      deletePending: (requestId) => { this.pending.delete(requestId); },
      send: (message) => this.send(message),
      reportServerError: (message) => this.handleServerError(message),
      setStatus: (copy) => this.setStatus(copy),
      showError: (message) => this.showError(message),
      updateControls: () => this.updateControls(),
      beginEditorUpload: (request) => this.transfer.beginEditorUpload(request),
    });
    this.bindControls();
    this.renderDisconnected();
  }

  attach(url: string): void {
    this.clearReconnectTimer();
    // 自动重连沿用同一个页面状态：编辑器草稿与正在进行的传输不能因为一次断线就丢掉。
    this.resetConnection(true, true);
    this.wantConnection = true;
    this.url = url;
    let target: URL;
    try {
      target = new URL(url, window.location.href);
      if (target.protocol === 'http:') target.protocol = 'ws:';
      if (target.protocol === 'https:') target.protocol = 'wss:';
      const expectedProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      if (target.host !== window.location.host || target.protocol !== expectedProtocol || target.username || target.password) {
        throw new Error('SFTP WebSocket must use the current origin');
      }
      target.hash = '';
    } catch (error) {
      this.showError(this.localize({ zh: '文件传输地址无效。', en: 'The file transfer address is invalid.' }));
      throw error;
    }

    const generation = this.generation;
    const socket = new WebSocket(target);
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    this.setStatus({ zh: '正在连接文件服务…', en: 'Connecting to file service…' });

    socket.addEventListener('open', () => {
      if (!this.isCurrent(socket, generation)) return;
      if (this.reconnectAttempts > 0) {
        console.log(
          `[WS-Reconnect] ${new Date().toISOString()} | SFTP | reconnect_success | attempt=${this.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS}`,
        );
      }
      this.reconnectAttempts = 0;
      this.init();
    });
    socket.addEventListener('message', (event: MessageEvent<SocketData>) => {
      this.messageQueue = this.messageQueue
        .then(() => this.handleSocketData(event.data, generation))
        .catch((error: unknown) => this.showError(error instanceof Error ? error.message : String(error)));
    });
    socket.addEventListener('error', () => {
      if (this.isCurrent(socket, generation)) {
        this.showError(this.localize({ zh: '文件服务连接失败。', en: 'The file service connection failed.' }));
      }
    });
    socket.addEventListener('close', (event: CloseEvent) => {
      if (!this.isCurrent(socket, generation)) return;
      console.log(
        `[WS-Reconnect] ${new Date().toISOString()} | SFTP | disconnect | code=${event.code} | reason="${event.reason}"`,
      );
      const hadTransfer = this.transfer.hasActiveTransfers();
      // 主 SSH 重连后服务端会关闭旧 SFTP 通道（1000）并下发新的 sftp_attach；
      // 只有确实可能恢复会话时才保留传输状态，等待 sftp_ready 后续传。
      const keepTransfers = this.wantConnection && hadTransfer && event.code !== 1005;
      this.socket = null;
      this.ready = false;
      if (!keepTransfers) this.transfer.abort(false);
      this.pending.clear();
      this.editorSession.resetRequests();
      this.activeListRequest = null;
      this.clearDirectoryCache();
      this.rejectTreeLists(new Error('SFTP connection closed'));
      if (event.code !== 1000 && event.code !== 1005 && this.wantConnection) {
        // Unexpected drop. Auto-reconnect unless the user intentionally tore the session down.
        this.scheduleReconnect();
      } else if (keepTransfers) {
        this.setStatus({
          zh: '文件管理连接已断开，等待 SSH 重连后继续传输…',
          en: 'File-management connection lost; waiting for SSH to reconnect and resume the transfer…',
        });
        this.updateControls();
      } else {
        this.renderDisconnected(true, this.describeClose(event));
      }
    });
  }

  init(): void {
    if (!this.isSocketOpen()) return;
    this.send({ type: 'sftp_init' });
    this.setStatus({ zh: '正在初始化 SFTP…', en: 'Initializing SFTP…' });
  }

  reset(): void {
    this.resetConnection(false);
  }

  /** 页面即将卸载时用：编辑器里还有没保存（且可能还在 3 秒防抖窗口内）的改动。 */
  hasUnsavedEditorChanges(): boolean {
    return this.editorSession.hasUnsavedChanges();
  }

  private resetConnection(preserveEditor: boolean, preserveTransfer = false): void {
    this.wantConnection = false;
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    this.generation++;
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    this.pending.clear();
    this.activeListRequest = null;
    this.browser.cancelPending();
    this.clearDirectoryCache();
    this.rejectTreeLists(new Error('SFTP session reset'));
    this.transfer.onConnectionReset(preserveTransfer);
    if (socket) {
      if (socket.readyState === WebSocket.OPEN) {
        const close: SftpClientMessage = { type: 'sftp_close' };
        try { socket.send(JSON.stringify(close)); } catch { /* Socket is already unusable. */ }
      }
      if (socket.readyState < WebSocket.CLOSING) socket.close(1000, 'SFTP client reset');
    }
    this.cwd = '/';
    this.homePath = '/';
    this.history = ['/'];
    this.historyIndex = 0;
    this.editorSession.resetRequests();
    if (preserveEditor) this.editorSession.cancelAutosave();
    else this.editorSession.close();
    this.renderDisconnected();
  }

  destroy(): void {
    this.reset();
    this.cwdListeners.clear();
    this.bindings.abort();
  }

  list(path = this.cwd): string | null {
    this.navigationRevision++;
    return this.requestList(path, 'push');
  }

  navigate(path: string): void {
    let normalized: string;
    try {
      normalized = normalizePath(path);
    } catch {
      this.showError(this.localize({ zh: '请输入有效的绝对路径。', en: 'Enter a valid absolute path.' }));
      return;
    }
    void this.navigateGuarded(normalized, 'push');
  }

  back(): void {
    if (!this.ready || this.historyIndex <= 0) return;
    void this.navigateGuarded(this.history[this.historyIndex - 1], 'index', this.historyIndex - 1);
  }

  up(): void {
    if (this.ready) void this.navigateGuarded(parentPath(this.cwd), 'push');
  }

  home(): void {
    if (this.ready) void this.navigateGuarded(this.homePath, 'push');
  }

  /** 切目录前先确认编辑器里的未保存改动。 */
  private async navigateGuarded(
    path: string,
    historyMode: PendingRequest['historyMode'],
    historyIndex?: number,
  ): Promise<void> {
    this.navigationRevision++;
    if (!(await this.editorSession.confirmDiscard())) return;
    if (!this.ready) return;
    this.requestList(path, historyMode, historyIndex);
  }

  refresh(): void {
    if (!this.ready) return;
    this.navigationRevision++;
    this.clearDirectoryCache();
    this.requestList(this.cwd, 'none');
  }

  setLanguage(): void {
    this.updateStatusText(this.statusCopy);
    this.browser.refreshLanguage();
    this.updateProgressLanguage();
    this.editorSession.setLanguage();
    this.updateControls();
  }

  /** 未保存的编辑器内容会阻止切目录 / 断开连接；供 FilePage 与导航共用。 */
  confirmEditorLeave(): boolean {
    return this.editorSession.confirmLeave();
  }

  prepareDisconnect(): Promise<boolean> {
    return this.editorSession.prepareDisconnect();
  }

  setListView(view: FileListView | null): void {
    this.browser.setListView(view);
  }

  /** 切换本地排序：只重排当前目录已加载条目，不发起 SFTP 请求。 */
  sortBy(key: FileSortKey): void {
    this.browser.sortBy(key);
  }

  /** 由连接层告知当前主机 id；只有带 id 的连接才会记住路径。 */
  setHostId(hostId: string | null): void {
    this.hostId = hostId;
  }

  selectEntry(index: number): void {
    this.browser.selectEntry(index);
  }

  activateIndex(index: number): void {
    this.browser.activateIndex(index);
  }

  /**
   * Fetch directory entries for the tree view **without** disturbing the
   * right-side panel (cwd, history, activeListRequest, or rendered entries).
   * Uses a `tree-` prefixed requestId so handleListResult / handleServerError
   * route the response to the tree channel instead of the normal list flow.
   */
  fetchDirectoryEntries(path: string): Promise<{ path: string; entries: SFTPEntry[]; isTruncated: boolean }> {
    if (!this.ready || !this.isSocketOpen()) {
      return Promise.reject(new Error(this.localize({ zh: 'SFTP 尚未就绪。', en: 'SFTP is not ready.' })));
    }
    let normalized: string;
    try {
      normalized = normalizePath(path);
    } catch {
      return Promise.reject(new Error(this.localize({ zh: '路径无效。', en: 'Invalid path.' })));
    }
    return this.fetchDirectoryListing(normalized).then((listing) => ({
      path: listing.path,
      entries: this.browser.sortedEntries(listing.entries),
      isTruncated: listing.isTruncated,
    }));
  }

  /** 同一目录的并发请求（面板、目录树、祖先预取）共享一次在途 sftp_list。 */
  private fetchDirectoryListing(path: string): Promise<DirectoryListing> {
    const cached = this.directoryCache.get(path);
    if (cached) {
      if (Date.now() - cached.fetchedAt <= DIRECTORY_CACHE_TTL_MS) {
        this.directoryCache.delete(path);
        this.directoryCache.set(path, cached);
        return Promise.resolve(cached.listing);
      }
      this.directoryCache.delete(path);
    }
    const inflight = this.directoryFetches.get(path);
    if (inflight) return inflight;
    const generation = this.generation;
    const revision = this.directoryCacheRevision;
    const requestId = `tree-${generation}-${++this.requestSequence}`;
    const response = new Promise<DirectoryListing>((resolve, reject) => {
      this.treeLists.set(requestId, { resolve, reject, generation });
      this.send({ type: 'sftp_list', requestId, path });
    });
    const resolved = response.then((listing) => {
      if (generation === this.generation && revision === this.directoryCacheRevision) {
        this.storeDirectoryListing(path, listing);
      }
      return listing;
    });
    let tracked: Promise<DirectoryListing>;
    tracked = resolved.finally(() => {
      if (this.directoryFetches.get(path) === tracked) this.directoryFetches.delete(path);
    });
    this.directoryFetches.set(path, tracked);
    return tracked;
  }

  private storeDirectoryListing(path: string, listing: DirectoryListing): void {
    if (this.directoryCache.has(path)) this.directoryCache.delete(path);
    this.directoryCache.set(path, { listing, fetchedAt: Date.now() });
    while (this.directoryCache.size > DIRECTORY_CACHE_LIMIT) {
      const oldest = this.directoryCache.keys().next().value;
      if (oldest === undefined) break;
      this.directoryCache.delete(oldest);
    }
  }

  private clearDirectoryCache(): void {
    this.directoryCacheRevision++;
    this.directoryCache.clear();
    this.directoryFetches.clear();
  }

  /**
   * Register a listener that fires whenever the current working directory
   * changes (after a successful list navigation or sftp_ready). Returns an
   * unsubscribe function.
   */
  onCwdChange(listener: CwdChangeListener): () => void {
    this.cwdListeners.add(listener);
    return () => { this.cwdListeners.delete(listener); };
  }

  async handle(data: SocketData): Promise<void> {
    await this.handleSocketData(data, this.generation);
  }

  private bindControls(): void {
    const signal = this.bindings.signal;
    this.elements.path.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      this.navigate(this.elements.path.value);
    }, { signal });
    // 用户开始编辑路径时，迟到的「恢复上次目录」不得覆盖输入。
    this.elements.path.addEventListener('input', () => {
      this.navigationRevision++;
    }, { signal });
    this.elements.back.addEventListener('click', () => this.back(), { signal });
    this.elements.up.addEventListener('click', () => this.up(), { signal });
    this.elements.home.addEventListener('click', () => this.home(), { signal });
    this.elements.refresh.addEventListener('click', () => this.refresh(), { signal });
    this.elements.upload.addEventListener('click', () => this.elements.uploadInput.click(), { signal });
    this.elements.uploadInput.addEventListener('change', () => {
      const file = this.elements.uploadInput.files?.[0];
      this.elements.uploadInput.value = '';
      if (file) void this.transfer.upload(file);
    }, { signal });
    this.elements.uploadFolder.addEventListener('click', () => this.elements.uploadFolderInput.click(), { signal });
    this.elements.uploadFolderInput.addEventListener('change', () => {
      const files = Array.from(this.elements.uploadFolderInput.files ?? []);
      this.elements.uploadFolderInput.value = '';
      if (files.length > 0) void this.transfer.uploadFolder(files);
      else this.showError(this.localize({ zh: '所选目录中没有可上传的文件（空目录请使用 CLI `put -r`）。', en: 'The selected folder has no files to upload (use CLI `put -r` for empty folders).' }));
    }, { signal });
    this.elements.download.addEventListener('click', () => this.transfer.downloadSelected(), { signal });
    this.elements.edit.addEventListener('click', () => this.editorSession.editSelected(), { signal });
    this.elements.progressCancel.addEventListener('click', () => this.transfer.cancelTransfer(), { signal });
    this.elements.mkdir.addEventListener('click', () => void this.createDirectory(), { signal });
    this.elements.rename.addEventListener('click', () => void this.renameSelected(), { signal });
    this.elements.chmod.addEventListener('click', () => void this.chmodSelected(), { signal });
    this.elements.delete.addEventListener('click', () => void this.deleteSelected(), { signal });
    this.browser.bind(signal);
  }

  private async handleSocketData(data: SocketData, generation: number): Promise<void> {
    if (generation !== this.generation) return;
    if (typeof data !== 'string') {
      await this.handleBinary(data, generation);
      return;
    }
    let message: JsonRecord;
    try {
      const parsed: unknown = JSON.parse(data);
      if (!isRecord(parsed)) throw new Error('Invalid SFTP response');
      message = parsed;
    } catch {
      this.showError(this.localize({ zh: '文件服务返回了无效响应。', en: 'The file service returned an invalid response.' }));
      return;
    }
    const type = typeof message.type === 'string' ? message.type : '';
    if (type === 'pong') return;
    if (type === 'sftp_ready') {
      this.handleReady(message);
      return;
    }
    if (type === 'sftp_list_result') {
      if (this.transfer.handleFolderListResult(message)) return;
      this.handleListResult(message);
      return;
    }
    if (type === 'sftp_read_text_start' && typeof message.requestId === 'string') {
      this.editorSession.startTextRead(message.requestId);
      return;
    }
    if (type === 'sftp_read_text_result') {
      await this.editorSession.handleTextResult(message);
      return;
    }
    if (type === 'sftp_upload_ready') {
      await this.transfer.handleUploadReady(message);
      return;
    }
    if (type === 'sftp_upload_progress') {
      await this.transfer.handleUploadProgress(message);
      return;
    }
    if (type === 'sftp_upload_complete') {
      this.transfer.handleUploadComplete(message);
      return;
    }
    if (type === 'sftp_download_start') {
      this.transfer.handleDownloadStart(message);
      return;
    }
    if (type === 'sftp_download_progress') {
      this.transfer.handleDownloadProgress(message);
      return;
    }
    if (type === 'sftp_download_done') {
      this.transfer.handleDownloadDone(message);
      return;
    }
    if (type === 'sftp_upload_cancelled' || type === 'sftp_download_cancelled') {
      this.transfer.handleTransferCancelled(message, type === 'sftp_upload_cancelled' ? 'upload' : 'download');
      return;
    }
    if (type === 'sftp_error') {
      this.handleServerError(message);
      return;
    }
    if (type === 'sftp_closed') {
      if (this.transfer.hasActiveTransfers()) {
        this.transfer.abort(true);
        this.showError(this.localize({
          zh: '文件服务已关闭，传输未能完成，请重新发起。',
          en: 'The file service closed before the transfer finished; start it again.',
        }));
      }
      this.socket?.close(1000, 'SFTP service closed');
      return;
    }
    if (type === 'sftp_mkdirp_result') {
      if (!this.transfer.handleFolderMkdirpResult(message)) this.handleMutationResult(message);
      return;
    }
    if (type.endsWith('_result')) this.handleMutationResult(message);
  }

  private handleReady(message: JsonRecord): void {
    if (this.ready) return;
    let cwd: string;
    try { cwd = normalizePath(typeof message.cwd === 'string' ? message.cwd : '/'); } catch { cwd = '/'; }
    this.ready = true;
    this.cwd = cwd;
    this.emitCwdChange(cwd);
    this.homePath = cwd;
    this.history = [cwd];
    this.historyIndex = 0;
    this.elements.path.value = cwd;
    this.updateControls();
    this.transfer.resume();
    void this.restoreRememberedDirectory(cwd);
  }

  /** 连上后回到该主机上次访问的目录；目录已失效时由 handleServerError 回落 /。 */
  private async restoreRememberedDirectory(home: string): Promise<void> {
    const generation = this.generation;
    const navigationRevision = this.navigationRevision;
    const paths = await this.loadPathModule();
    if (generation !== this.generation || !this.ready || navigationRevision !== this.navigationRevision) return;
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
    this.elements.path.value = restore ?? home;
    this.requestList(restore ?? home, restore ? 'push' : 'none', undefined, restore !== null);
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
    if (!this.ready || !this.isSocketOpen()) return null;
    let normalized: string;
    try { normalized = normalizePath(path); } catch {
      this.showError(this.localize({ zh: '请输入有效的绝对路径。', en: 'Enter a valid absolute path.' }));
      return null;
    }
    if (this.activeListRequest) this.pending.delete(this.activeListRequest);
    // 切目录会让还在途中的「打开编辑器」请求过期，避免迟到结果在新目录里弹出编辑器。
    if (normalized !== this.cwd) this.editorSession.cancelOpenRequest();
    const requestId = this.createRequest('list', normalized, { historyMode, historyIndex, restorePath });
    const pending = this.pending.get(requestId)!;
    this.activeListRequest = requestId;
    this.elements.loading.hidden = false;
    this.elements.empty.hidden = true;
    this.elements.error.hidden = true;
    this.setStatus({ zh: `正在读取 ${normalized}`, en: `Loading ${normalized}` });
    void this.fetchDirectoryListing(normalized).then(
      (listing) => this.applyDirectoryListing(requestId, pending, listing),
      (error) => {
        if (this.pending.get(requestId) !== pending) return;
        this.handleServerError({
          type: 'sftp_error',
          requestId,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return requestId;
  }

  private applyDirectoryListing(requestId: string, pending: PendingRequest, listing: DirectoryListing): void {
    if (this.pending.get(requestId) !== pending) return;
    if (pending.generation !== this.generation || pending.operation !== 'list') return;
    this.pending.delete(requestId);
    if (requestId !== this.activeListRequest) return;
    this.activeListRequest = null;
    const path = listing.path;
    const directoryChanged = path !== this.cwd || pending.historyMode !== 'none';
    this.cwd = path;
    this.emitCwdChange(path);
    this.rememberDirectory(path);
    if (pending.historyMode === 'push' && this.history[this.historyIndex] !== path) {
      this.history = this.history.slice(0, this.historyIndex + 1);
      this.history.push(path);
      this.historyIndex = this.history.length - 1;
    } else if (pending.historyMode === 'index' && pending.historyIndex !== undefined) {
      this.historyIndex = pending.historyIndex;
    }
    this.elements.path.value = path;
    this.elements.loading.hidden = true;
    this.elements.error.hidden = true;
    const listStatus = this.browser.applyListing(listing.entries, listing.isTruncated, directoryChanged);
    const notice = this.listNotice;
    this.listNotice = null;
    this.setStatus(notice ?? listStatus);
    this.updateControls();
  }

  private handleListResult(message: JsonRecord): void {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    // 面板列表请求也经由共享 tree- 通道返回，由 fetchDirectoryListing 的 Promise 驱动渲染。
    if (requestId.startsWith('tree-')) {
      this.resolveTreeList(message, requestId);
    }
  }

  private activateEntry(entry: SFTPEntry | null): void {
    if (!entry) return;
    if (entry.type === 'directory' || entry.type === 'symlink') {
      this.navigate(joinPath(this.cwd, entry.name));
    } else if (this.editorSession.canEdit(entry)) {
      this.editorSession.openEntry(entry);
    } else {
      this.transfer.downloadSelected();
    }
  }

  private async createDirectory(): Promise<void> {
    if (!this.ready || this.hasTransfer()) return;
    const input = await this.promptAction(this.localize({
      zh: '新文件夹路径（单级名称，或 a/b/c 多级路径；以 / 开头为绝对路径）',
      en: 'New folder path (a name, nested a/b/c, or absolute /path)',
    }), '');
    if (input === null) return;
    let target: NewDirectoryPath;
    try {
      target = parseNewDirectoryPath(this.cwd, input);
    } catch {
      this.showError(this.localize({
        zh: '文件夹路径无效（不能为空、包含 .. 段或控制字符）。',
        en: 'The folder path is invalid (empty, contains a ".." segment, or has control characters).',
      }));
      return;
    }
    const requestId = this.createRequest(target.recursive ? 'mkdirp' : 'mkdir', target.path);
    this.send(target.recursive
      ? { type: 'sftp_mkdirp', requestId, path: target.path }
      : { type: 'sftp_mkdir', requestId, path: target.path });
    this.setStatus({ zh: '正在新建文件夹…', en: 'Creating folder…' });
  }

  private async renameSelected(): Promise<void> {
    const entry = this.browser.selectedEntry();
    if (!this.ready || !entry || this.hasTransfer()) return;
    const input = await this.promptAction(this.localize({ zh: '输入新名称', en: 'Enter a new name' }), entry.name);
    if (input === null || input === entry.name) return;
    let newPath: string;
    try { newPath = joinPath(this.cwd, input); } catch {
      this.showError(this.localize({ zh: '文件名无效。', en: 'The file name is invalid.' }));
      return;
    }
    const oldPath = joinPath(this.cwd, entry.name);
    const requestId = this.createRequest('rename', oldPath);
    this.send({ type: 'sftp_rename', requestId, oldPath, newPath });
    this.setStatus({ zh: '正在重命名…', en: 'Renaming…' });
  }

  private async deleteSelected(): Promise<void> {
    const entry = this.browser.selectedEntry();
    if (!this.ready || !entry || this.hasTransfer()) return;
    const directory = entry.type === 'directory';
    const confirmed = await this.confirmAction(directory ? this.localize({
      zh: `确定要删除目录“${entry.name}”及其中的所有内容吗？此操作无法撤销。`,
      en: `Delete the folder “${entry.name}” and everything inside it? This cannot be undone.`,
    }) : this.localize({
      zh: `确定要删除“${entry.name}”吗？此操作无法撤销。`,
      en: `Delete “${entry.name}”? This cannot be undone.`,
    }));
    if (!confirmed) return;
    const path = joinPath(this.cwd, entry.name);
    const operation = directory ? 'rmtree' : 'delete';
    const requestId = this.createRequest(operation, path);
    this.send(directory
      ? { type: 'sftp_rmtree', requestId, path }
      : { type: 'sftp_delete', requestId, path });
    this.setStatus({ zh: '正在删除…', en: 'Deleting…' });
  }

  private async chmodSelected(): Promise<void> {
    const entry = this.browser.selectedEntry();
    if (!this.ready || !entry || this.hasTransfer() || (entry.type !== 'file' && entry.type !== 'directory')) return;
    const raw = typeof entry.permissionsRaw === 'number'
      ? entry.permissionsRaw & 0o7777
      : typeof entry.permissionsRaw === 'string' && /^\d+$/.test(entry.permissionsRaw)
        ? Number(entry.permissionsRaw) & 0o7777
        : 0o644;
    const input = await this.promptAction(this.localize({
      zh: `输入“${entry.name}”的新权限（八进制，例如 644 或 755）`,
      en: `Enter the new permissions for “${entry.name}” (octal, e.g. 644 or 755)`,
    }), raw.toString(8).padStart(3, '0'));
    if (input === null) return;
    const trimmed = input.trim();
    if (!/^[0-7]{3,4}$/.test(trimmed) || Number.parseInt(trimmed, 8) > 0o7777) {
      this.showError(this.localize({ zh: '权限必须是 3 到 4 位八进制数（000–7777）。', en: 'Permissions must be a 3–4 digit octal mode (000–7777).' }));
      return;
    }
    const mode = Number.parseInt(trimmed, 8);
    const path = joinPath(this.cwd, entry.name);
    const requestId = this.createRequest('chmod', path);
    this.send({ type: 'sftp_chmod', requestId, path, mode });
    this.setStatus({ zh: '正在修改权限…', en: 'Updating permissions…' });
  }

  private handleMutationResult(message: JsonRecord): void {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const pending = this.pending.get(requestId);
    if (!pending || pending.generation !== this.generation || !['mkdir', 'mkdirp', 'rename', 'delete', 'rmdir', 'rmtree', 'chmod'].includes(pending.operation)) return;
    this.pending.delete(requestId);
    this.setStatus({ zh: '操作完成', en: 'Operation completed' });
    this.refresh();
  }

  private async handleBinary(data: Exclude<SocketData, string>, generation: number): Promise<void> {
    if (await this.editorSession.handleBinary(data, generation)) return;
    await this.transfer.handleBinary(data, generation);
  }

  private handleServerError(message: JsonRecord): void {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    this.editorSession.discardTextRead(requestId);
    // === Tree-view fetch error: route to tree channel, never enter right-side error handling ===
    if (requestId.startsWith('tree-')) {
      this.rejectTreeList(message, requestId);
      return;
    }
    if (this.transfer.handlePendingError(requestId, message)) return;
    const pending = requestId ? this.pending.get(requestId) : undefined;
    // 打开编辑器失败不依赖 pending 是否还在（读取请求可能已被取消）。
    if (this.editorSession.handleReadError(requestId, pending?.operation, message)) return;
    // 冲突后「以远端为准」的重新读取失败：保留草稿与暂停状态，只报错。
    if (this.editorSession.handleReloadError(requestId, message)) return;
    if (requestId && (!pending || pending.generation !== this.generation)) return;
    if (requestId) this.pending.delete(requestId);
    if (pending?.operation === 'list' && requestId !== this.activeListRequest) return;
    if (requestId === this.activeListRequest) {
      this.activeListRequest = null;
      this.elements.loading.hidden = true;
    }
    // 恢复上次目录失败：回落到 / 并提示一句，不把用户丢在错误面板里。
    if (pending?.operation === 'list' && pending.restorePath) {
      this.listNotice = {
        zh: '上次访问的目录已不可用，已回到 /。',
        en: 'The last visited folder is unavailable; returned to /.',
      };
      this.requestList('/', 'none');
      return;
    }
    const fallback = this.localize({ zh: '文件操作失败。', en: 'The file operation failed.' });
    const serverMessage = typeof message.message === 'string' && message.message ? message.message : fallback;
    if (this.transfer.handleServerError(message, requestId, serverMessage)) return;
    this.showError(serverMessage);
  }

  /** Resolve a pending tree-view fetch promise with parsed, sorted entries. */
  private resolveTreeList(message: JsonRecord, requestId: string): void {
    const entry = this.treeLists.get(requestId);
    if (!entry || entry.generation !== this.generation) return;
    this.treeLists.delete(requestId);
    let path: string;
    try { path = normalizePath(typeof message.path === 'string' ? message.path : ''); }
    catch {
      entry.reject(new Error(
        this.localize({ zh: '目录列表数据异常。', en: 'The directory listing response was malformed.' }),
        { cause: 'invalid path in tree list result' },
      ));
      return;
    }
    if (!Array.isArray(message.entries)) {
      entry.reject(new Error(
        this.localize({ zh: '目录列表数据异常。', en: 'The directory listing response was malformed.' }),
        { cause: 'invalid entries in tree list result' },
      ));
      return;
    }
    const entries = message.entries
      .map((raw) => parseSftpEntry(raw))
      .filter((item): item is SFTPEntry => item !== null);
    entries.sort((left, right) => {
      if (left.type === 'directory' && right.type !== 'directory') return -1;
      if (left.type !== 'directory' && right.type === 'directory') return 1;
      return left.name.localeCompare(right.name, this.isChinese() ? 'zh-CN' : 'en', { numeric: true, sensitivity: 'base' });
    });
    entry.resolve({ path, entries, isTruncated: message.isTruncated === true });
  }

  /** Reject a single pending tree-view fetch promise with the server error message. */
  private rejectTreeList(message: JsonRecord, requestId: string): void {
    const entry = this.treeLists.get(requestId);
    if (!entry || entry.generation !== this.generation) return;
    this.treeLists.delete(requestId);
    const fallback = this.localize({ zh: '文件操作失败。', en: 'The file operation failed.' });
    const serverMessage = typeof message.message === 'string' && message.message ? message.message : fallback;
    entry.reject(new Error(serverMessage));
  }

  /** Reject all pending tree-view fetch promises (used on reset / close / destroy). */
  private rejectTreeLists(error: Error): void {
    this.treeLists.forEach((entry) => {
      entry.reject(error);
    });
    this.treeLists.clear();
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

  private createRequest(operation: string, path: string, extra: Partial<PendingRequest> = {}): string {
    const requestId = `${this.generation}-${++this.requestSequence}`;
    this.pending.set(requestId, { generation: this.generation, operation, path, ...extra });
    return requestId;
  }

  private send(message: SftpClientMessage): void {
    if (this.isSocketOpen()) this.socket!.send(JSON.stringify(message));
  }

  private isSocketOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  private isCurrent(socket: WebSocket, generation: number): boolean {
    return this.socket === socket && this.generation === generation;
  }

  private hasTransfer(): boolean {
    return this.transfer.hasActiveTransfers() || this.editorSession.hasPendingActivity();
  }

  private updateControls(): void {
    const selected = this.browser.selectedEntry();
    const idle = this.ready && !this.hasTransfer() && !this.transfer.isUploadConfirmationPending();
    this.elements.path.disabled = !this.ready;
    this.elements.filter.disabled = !this.ready;
    this.elements.tableWrap.querySelectorAll<HTMLButtonElement>('.file-table button[data-sort-key]')
      .forEach((button) => { button.disabled = !this.ready; });
    this.elements.back.disabled = !this.ready || this.historyIndex <= 0;
    this.elements.up.disabled = !this.ready || this.cwd === '/';
    // 列目录失败时 cwd 仍是上次成功路径，允许用主目录按钮恢复，而不把错误页锁在原处。
    this.elements.home.disabled = !this.ready || (this.cwd === this.homePath && this.elements.error.hidden);
    this.elements.refresh.disabled = !this.ready;
    this.elements.upload.disabled = !idle;
    this.elements.uploadFolder.disabled = !idle;
    this.elements.mkdir.disabled = !idle;
    this.elements.chmod.disabled = !idle || !selected || (selected.type !== 'file' && selected.type !== 'directory');
    const downloadable = selected && (selected.type === 'file' || selected.type === 'directory');
    this.elements.download.disabled = !idle || !downloadable
      || (selected?.type === 'file' && sizeExceedsLimit(selected.size));
    const downloadHint = selected?.type === 'directory'
      ? this.localize({ zh: '下载目录（打包为 ZIP）', en: 'Download folder (as ZIP)' })
      : this.localize({ zh: '下载', en: 'Download' });
    this.elements.download.title = downloadHint;
    this.elements.download.setAttribute('aria-label', downloadHint);
    const editable = selected !== null && this.editorSession.canEdit(selected);
    this.elements.edit.disabled = !idle || this.editorSession.hasSession() || !editable;
    const editLabel = editable || !selected
      ? this.localize({ zh: '编辑', en: 'Edit' })
      : this.editorSession.editHint(selected);
    this.elements.edit.title = editLabel;
    this.elements.edit.setAttribute('aria-label', editLabel);
    this.elements.rename.disabled = !idle || !selected;
    this.elements.delete.disabled = !idle || !selected;
  }

  private renderDisconnected(channelLost = false, detail?: LocalizedText): void {
    this.browser.resetListing();
    this.elements.loading.hidden = true;
    this.elements.empty.hidden = true;
    this.elements.error.hidden = true;
    this.elements.path.value = '/';
    this.hideProgress();
    if (channelLost) this.setStatus(detail ?? DISCONNECTED_CHANNEL);
    else this.updateStatusText(DISCONNECTED);
    this.updateControls();
  }

  private describeClose(event: CloseEvent): LocalizedText | undefined {
    if (event.code === 1000) return undefined;
    const codeInfo = this.isChinese()
      ? `代码 ${event.code}${event.reason ? `：${event.reason}` : ''}`
      : `code ${event.code}${event.reason ? `: ${event.reason}` : ''}`;
    const base = DISCONNECTED_CHANNEL;
    return { zh: `${base.zh}（${codeInfo}）`, en: `${base.en} (${codeInfo})` };
  }

  private showError(message: string): void {
    this.listNotice = null;
    this.elements.loading.hidden = true;
    this.elements.empty.hidden = true;
    this.elements.error.textContent = message;
    this.elements.error.hidden = false;
    this.updateStatusText({ zh: message, en: message });
    this.onError?.(message);
    this.updateControls();
  }

  private scheduleReconnect(): void {
    if (!this.wantConnection || !this.url || this.reconnectTimer !== null) return;
    this.reconnectAttempts++;
    if (this.reconnectAttempts > RECONNECT_MAX_ATTEMPTS) {
      console.log(
        `[WS-Reconnect] ${new Date().toISOString()} | SFTP | give_up | attempt=${this.reconnectAttempts - 1}/${RECONNECT_MAX_ATTEMPTS}`,
      );
      this.reconnectAttempts = 0;
      const hadTransfer = this.transfer.hasActiveTransfers();
      this.transfer.abort(true);
      this.renderDisconnected(true, { zh: '文件管理重连失败。', en: 'File manager reconnect failed.' });
      if (hadTransfer) {
        this.showError(this.localize({
          zh: '连接中断，传输未能完成，请重新发起。',
          en: 'The connection was lost before the transfer finished; start it again.',
        }));
      }
      return;
    }
    const delayIndex = this.reconnectAttempts - 1;
    const delay = delayIndex < RECONNECT_DELAYS.length
      ? RECONNECT_DELAYS[delayIndex]
      : RECONNECT_DELAYS[RECONNECT_DELAYS.length - 1];
    console.log(
      `[WS-Reconnect] ${new Date().toISOString()} | SFTP | reconnect_attempt | attempt=${this.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS}`,
    );
    const resuming = this.transfer.hasActiveTransfers();
    this.setStatus(resuming
      ? {
        zh: '文件管理连接已断开，正在重连并续传…',
        en: 'File manager disconnected; reconnecting and resuming the transfer…',
      }
      : {
        zh: '文件管理连接已断开，正在重连…',
        en: 'File manager disconnected; reconnecting…',
      });
    const attempts = this.reconnectAttempts;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.wantConnection || !this.url) return;
      try {
        this.attach(this.url);
      } catch {
        console.log(
          `[WS-Reconnect] ${new Date().toISOString()} | SFTP | reconnect_failed | attempt=${attempts}/${RECONNECT_MAX_ATTEMPTS}`,
        );
        // attach() → reset() zeroed the counter; restore so the next
        // close handler's scheduleReconnect() continues accumulating.
        if (this.wantConnection) {
          this.reconnectAttempts = attempts;
        }
        this.scheduleReconnect();
        return;
      }
      // Successful attach(). The open handler will log reconnect_success
      // once the WebSocket actually connects; for now restore the counter
      // so that if a close fires before open confirms, back-off continues.
      if (this.wantConnection) {
        this.reconnectAttempts = attempts;
      }
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setStatus(copy: LocalizedText): void {
    this.updateStatusText(copy);
    this.onStatus?.(this.localize(copy));
  }

  private updateStatusText(copy: LocalizedText): void {
    this.statusCopy = copy;
    this.elements.status.dataset.i18nZh = copy.zh;
    this.elements.status.dataset.i18nEn = copy.en;
    this.elements.status.textContent = this.localize(copy);
  }

  private showProgress(operation: 'upload' | 'download', name: string, percent: number): void {
    this.elements.progress.dataset.operation = operation;
    this.elements.progress.dataset.name = name;
    this.elements.progress.hidden = false;
    this.elements.progressCancel.disabled = false;
    this.elements.progressBar.value = Math.max(0, Math.min(100, percent));
    this.updateProgressLanguage();
  }

  private updateProgressLanguage(): void {
    if (this.elements.progress.hidden) return;
    const operation = this.elements.progress.dataset.operation === 'upload' ? 'upload' : 'download';
    const { cancelling, endSent } = this.transfer.progressFlags(operation);
    const name = this.elements.progress.dataset.name ?? '';
    const verb = operation === 'upload'
      ? this.localize({ zh: '上传', en: 'Uploading' })
      : this.localize({ zh: '下载', en: 'Downloading' });
    this.elements.progressLabel.textContent = cancelling
      ? this.localize({ zh: `正在取消 ${name}…`, en: `Cancelling ${name}…` })
      : `${verb} ${name} ${Math.round(this.elements.progressBar.value)}%`;
    this.elements.progressCancel.disabled = Boolean(cancelling || endSent);
    this.elements.progressCancel.textContent = cancelling
      ? this.localize({ zh: '取消中…', en: 'Cancelling…' })
      : this.localize({ zh: '取消', en: 'Cancel' });
  }

  private hideProgress(): void {
    this.elements.progress.hidden = true;
    this.elements.progressBar.value = 0;
    this.elements.progressLabel.textContent = '';
    this.elements.progressCancel.disabled = false;
    this.elements.progressCancel.textContent = this.localize({ zh: '取消', en: 'Cancel' });
    delete this.elements.progress.dataset.operation;
    delete this.elements.progress.dataset.name;
  }

  private saveBlob(blob: Blob, name: string): void {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private localize(copy: LocalizedText): string {
    return this.isChinese() ? copy.zh : copy.en;
  }

  private isChinese(): boolean {
    return this.getLanguage().toLowerCase().startsWith('zh');
  }
}
