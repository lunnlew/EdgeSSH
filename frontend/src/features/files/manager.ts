import type { FileListView } from './list-view';
import type { FileSortKey } from './sort';
import { FileBrowserController } from './list-controller';
import type { SftpClientMessage } from '../../../../src/shared/protocol';
import { FileEditorSession } from './editor-session';
import { FileTransferController } from './transfer-controller';
import { FileActionController } from './actions';
import { FileDirectoryController, type CwdChangeListener } from './directory-controller';
import {
  normalizePath, joinPath, isRecord,
  sizeExceedsLimit,
  type LocalizedText, type SFTPEntry, type JsonRecord,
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

export interface PendingRequest {
  generation: number;
  operation: string;
  path: string;
  historyMode?: 'push' | 'none' | 'index';
  historyIndex?: number;
  /** 这是「恢复上次目录」的请求；失败时回落 / 并提示，而不是当普通错误。 */
  restorePath?: boolean;
}

type SocketData = string | ArrayBuffer | ArrayBufferView | Blob;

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
  private readonly actions: FileActionController;
  private readonly directory: FileDirectoryController;

  private socket: WebSocket | null = null;
  private generation = 0;
  private requestSequence = 0;
  private ready = false;
  private pending = new Map<string, PendingRequest>();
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

  constructor(options: FileManagerOptions) {
    this.elements = options.elements;
    this.getLanguage = options.getLanguage ?? (() => document.documentElement.lang || 'zh-CN');
    this.confirmAction = options.confirm ?? ((message) => window.confirm(message));
    this.promptAction = options.prompt ?? ((message, value) => window.prompt(message, value));
    this.onError = options.onError;
    this.onStatus = options.onStatus;
    this.browser = new FileBrowserController({
      elements: this.elements,
      getLanguage: () => this.getLanguage(),
      isReady: () => this.ready,
      setStatus: (copy) => this.setStatus(copy),
      updateStatusText: (copy) => this.updateStatusText(copy),
      updateControls: () => this.updateControls(),
      activate: (entry) => this.activateEntry(entry),
    });
    this.directory = new FileDirectoryController({
      elements: {
        path: this.elements.path,
        loading: this.elements.loading,
        empty: this.elements.empty,
        error: this.elements.error,
      },
      localize: (copy) => this.localize(copy),
      isChinese: () => this.isChinese(),
      isReady: () => this.ready,
      isSocketOpen: () => this.isSocketOpen(),
      generation: () => this.generation,
      createRequest: (operation, path, extra) => this.createRequest(operation, path, extra),
      getPending: (requestId) => this.pending.get(requestId),
      isPending: (requestId, pending) => this.pending.get(requestId) === pending,
      deletePending: (requestId) => { this.pending.delete(requestId); },
      allocateTreeRequestId: () => `tree-${this.generation}-${++this.requestSequence}`,
      send: (message) => this.send(message),
      reportServerError: (message) => this.handleServerError(message),
      confirmDiscard: () => this.editorSession.confirmDiscard(),
      cancelOpenEditorRequest: () => this.editorSession.cancelOpenRequest(),
      sortedEntries: (entries) => this.browser.sortedEntries(entries),
      applyListing: (entries, isTruncated, directoryChanged) => this.browser.applyListing(entries, isTruncated, directoryChanged),
      setStatus: (copy) => this.setStatus(copy),
      showError: (message) => this.showError(message),
      updateControls: () => this.updateControls(),
    });
    this.transfer = new FileTransferController({
      localize: (copy) => this.localize(copy),
      confirmAction: this.confirmAction,
      isReady: () => this.ready,
      isSocketOpen: () => this.isSocketOpen(),
      generation: () => this.generation,
      cwd: () => this.directory.cwd,
      hasEditorActivity: () => this.editorSession.hasPendingActivity(),
      selectedEntry: () => this.browser.selectedEntry(),
      findListedEntry: (path) => this.browser.entries.find((entry) => joinPath(this.directory.cwd, entry.name) === path) ?? null,
      updateListedEntry: (path, size, mtime) => {
        const entry = this.browser.entries.find((item) => joinPath(this.directory.cwd, item.name) === path);
        if (!entry) return;
        entry.size = size;
        if (mtime !== null) entry.mtime = mtime;
        this.browser.render();
      },
      refresh: () => this.directory.refresh(),
      setListNotice: (copy) => this.directory.setListNotice(copy),
      hasActiveListRequest: () => this.directory.hasActiveListRequest(),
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
    this.actions = new FileActionController({
      localize: (copy) => this.localize(copy),
      confirmAction: this.confirmAction,
      promptAction: this.promptAction,
      isReady: () => this.ready,
      hasTransfer: () => this.hasTransfer(),
      cwd: () => this.directory.cwd,
      generation: () => this.generation,
      selectedEntry: () => this.browser.selectedEntry(),
      createRequest: (operation, path) => this.createRequest(operation, path),
      deletePending: (requestId) => { this.pending.delete(requestId); },
      pendingOperation: (requestId) => this.pending.get(requestId),
      send: (message) => this.send(message),
      setStatus: (copy) => this.setStatus(copy),
      showError: (message) => this.showError(message),
      refresh: () => this.directory.refresh(),
    });
    this.editorSession = new FileEditorSession({
      elements: { panel: this.elements.panel, error: this.elements.error },
      localize: (copy) => this.localize(copy),
      confirmAction: this.confirmAction,
      isReady: () => this.ready,
      isSocketOpen: () => this.isSocketOpen(),
      generation: () => this.generation,
      cwd: () => this.directory.cwd,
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
      this.directory.handleConnectionLost();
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
    this.browser.cancelPending();
    this.directory.resetPendingRequests();
    this.transfer.onConnectionReset(preserveTransfer);
    if (socket) {
      if (socket.readyState === WebSocket.OPEN) {
        const close: SftpClientMessage = { type: 'sftp_close' };
        try { socket.send(JSON.stringify(close)); } catch { /* Socket is already unusable. */ }
      }
      if (socket.readyState < WebSocket.CLOSING) socket.close(1000, 'SFTP client reset');
    }
    this.directory.resetLocation();
    this.editorSession.resetRequests();
    if (preserveEditor) this.editorSession.cancelAutosave();
    else this.editorSession.close();
    this.renderDisconnected();
  }

  destroy(): void {
    this.reset();
    this.directory.clearListeners();
    this.bindings.abort();
  }

  /** 供文件树等外部导航入口使用。 */
  navigate(path: string): void {
    this.directory.navigate(path);
  }

  setLanguage(): void {
    this.updateStatusText(this.statusCopy);
    this.browser.refreshLanguage();
    this.updateProgressLanguage();
    this.editorSession.setLanguage();
    this.updateControls();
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
    this.directory.setHostId(hostId);
  }

  selectEntry(index: number): void {
    this.browser.selectEntry(index);
  }

  activateIndex(index: number): void {
    this.browser.activateIndex(index);
  }

  /** 文件树展开节点时按需拉取目录条目，不影响右侧面板。 */
  fetchDirectoryEntries(path: string): Promise<{ path: string; entries: SFTPEntry[]; isTruncated: boolean }> {
    return this.directory.fetchDirectoryEntries(path);
  }

  /** 注册当前目录变化监听，返回取消订阅函数。 */
  onCwdChange(listener: CwdChangeListener): () => void {
    return this.directory.onCwdChange(listener);
  }

  async handle(data: SocketData): Promise<void> {
    await this.handleSocketData(data, this.generation);
  }

  private bindControls(): void {
    const signal = this.bindings.signal;
    this.elements.path.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      this.directory.navigate(this.elements.path.value);
    }, { signal });
    // 用户开始编辑路径时，迟到的「恢复上次目录」不得覆盖输入。
    this.elements.path.addEventListener('input', () => {
      this.directory.markPathInput();
    }, { signal });
    this.elements.back.addEventListener('click', () => this.directory.back(), { signal });
    this.elements.up.addEventListener('click', () => this.directory.up(), { signal });
    this.elements.home.addEventListener('click', () => this.directory.home(), { signal });
    this.elements.refresh.addEventListener('click', () => this.directory.refresh(), { signal });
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
    this.elements.mkdir.addEventListener('click', () => void this.actions.createDirectory(), { signal });
    this.elements.rename.addEventListener('click', () => void this.actions.renameSelected(), { signal });
    this.elements.chmod.addEventListener('click', () => void this.actions.chmodSelected(), { signal });
    this.elements.delete.addEventListener('click', () => void this.actions.deleteSelected(), { signal });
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
      this.directory.handleListResult(message);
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
      if (!this.transfer.handleFolderMkdirpResult(message)) this.actions.handleMutationResult(message);
      return;
    }
    if (type.endsWith('_result')) this.actions.handleMutationResult(message);
  }

  private handleReady(message: JsonRecord): void {
    if (this.ready) return;
    let cwd: string;
    try { cwd = normalizePath(typeof message.cwd === 'string' ? message.cwd : '/'); } catch { cwd = '/'; }
    this.ready = true;
    this.directory.initializeConnection(cwd);
    this.updateControls();
    this.transfer.resume();
    void this.directory.restoreRememberedDirectory(cwd);
  }

  private activateEntry(entry: SFTPEntry | null): void {
    if (!entry) return;
    if (entry.type === 'directory' || entry.type === 'symlink') {
      this.directory.navigate(joinPath(this.directory.cwd, entry.name));
    } else if (this.editorSession.canEdit(entry)) {
      this.editorSession.openEntry(entry);
    } else {
      this.transfer.downloadSelected();
    }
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
      this.directory.rejectTreeList(message, requestId);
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
    if (this.directory.handleListError(requestId, pending) !== 'continue') return;
    const fallback = this.localize({ zh: '文件操作失败。', en: 'The file operation failed.' });
    const serverMessage = typeof message.message === 'string' && message.message ? message.message : fallback;
    if (this.transfer.handleServerError(message, requestId, serverMessage)) return;
    this.showError(serverMessage);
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
    this.elements.back.disabled = !this.ready || !this.directory.canGoBack;
    this.elements.up.disabled = !this.ready || !this.directory.canGoUp;
    // 列目录失败时 cwd 仍是上次成功路径，允许用主目录按钮恢复，而不把错误页锁在原处。
    this.elements.home.disabled = !this.ready || (this.directory.atHome && this.elements.error.hidden);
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
    this.directory.clearNotice();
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
