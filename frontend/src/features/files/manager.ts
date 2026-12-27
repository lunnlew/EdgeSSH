import type { FileListView } from './list-view';
import type { FileSortKey } from './sort';
import { FileBrowserController } from './list-controller';
import { FileEditorSession } from './editor-session';
import { FileTransferController } from './transfer-controller';
import { FileActionController } from './actions';
import { FileDirectoryController, type CwdChangeListener } from './directory-controller';
import { DISCONNECTED_CHANNEL, FileFeedbackController } from './feedback-controller';
import { FileControlsController } from './controls-controller';
import type { FileManagerElements } from './elements';
import { FileRequestTracker } from './request-tracker';
import { FileConnectionController, type FileConnectionData } from './connection-controller';
import {
  normalizePath, joinPath, isRecord,
  type LocalizedText, type SFTPEntry, type JsonRecord,
} from './model';

export interface FileManagerOptions {
  elements: FileManagerElements;
  getLanguage?: () => string;
  confirm?: (message: string) => boolean | Promise<boolean>;
  prompt?: (message: string, defaultValue?: string) => string | null | Promise<string | null>;
  onError?: (message: string) => void;
  onStatus?: (message: string) => void;
}

export class FileManager {
  private readonly elements: FileManagerElements;
  private readonly getLanguage: () => string;
  private readonly confirmAction: NonNullable<FileManagerOptions['confirm']>;
  private readonly promptAction: NonNullable<FileManagerOptions['prompt']>;
  private readonly onError?: FileManagerOptions['onError'];
  private readonly onStatus?: FileManagerOptions['onStatus'];
  private readonly bindings = new AbortController();
  private readonly feedback: FileFeedbackController;
  private readonly connection: FileConnectionController;
  private readonly controls: FileControlsController;
  private readonly browser: FileBrowserController;
  private readonly editorSession: FileEditorSession;
  private readonly transfer: FileTransferController;
  private readonly actions: FileActionController;
  private readonly directory: FileDirectoryController;

  private readonly requests = new FileRequestTracker();
  private ready = false;

  constructor(options: FileManagerOptions) {
    this.elements = options.elements;
    this.getLanguage = options.getLanguage ?? (() => document.documentElement.lang || 'zh-CN');
    this.confirmAction = options.confirm ?? ((message) => window.confirm(message));
    this.promptAction = options.prompt ?? ((message, value) => window.prompt(message, value));
    this.onError = options.onError;
    this.onStatus = options.onStatus;
    this.feedback = new FileFeedbackController({
      elements: {
        status: this.elements.status,
        loading: this.elements.loading,
        empty: this.elements.empty,
        error: this.elements.error,
        progress: this.elements.progress,
        progressLabel: this.elements.progressLabel,
        progressBar: this.elements.progressBar,
        progressCancel: this.elements.progressCancel,
      },
      getLanguage: () => this.getLanguage(),
      onError: this.onError,
      onStatus: this.onStatus,
      progressFlags: (operation) => this.transfer.progressFlags(operation),
      clearNotice: () => this.directory.clearNotice(),
      updateControls: () => this.controls.update(),
    });
    this.connection = new FileConnectionController({
      onResetControllers: (preserveEditor, preserveTransfer) => this.resetControllers(preserveEditor, preserveTransfer),
      onOpen: () => this.init(),
      onConnecting: () => this.feedback.setStatus({ zh: '正在连接文件服务…', en: 'Connecting to file service…' }),
      onMessage: (data, generation) => this.handleSocketData(data, generation),
      onMessageError: (error) => this.feedback.showError(error instanceof Error ? error.message : String(error)),
      onSocketError: () => this.feedback.showError(this.feedback.localize({ zh: '文件服务连接失败。', en: 'The file service connection failed.' })),
      onInvalidAddress: () => this.feedback.showError(this.feedback.localize({ zh: '文件传输地址无效。', en: 'The file transfer address is invalid.' })),
      onSocketClosed: (event, keepTransfers, willReconnect) => this.handleSocketClosed(event, keepTransfers, willReconnect),
      isTransferActive: () => this.transfer.hasActiveTransfers(),
      onReconnectScheduled: (resuming) => this.handleReconnectScheduled(resuming),
      onReconnectGiveUp: () => this.handleReconnectGiveUp(),
    });
    this.browser = new FileBrowserController({
      elements: this.elements,
      getLanguage: () => this.getLanguage(),
      isReady: () => this.ready,
      setStatus: (copy) => this.feedback.setStatus(copy),
      updateStatusText: (copy) => this.feedback.updateStatusText(copy),
      updateControls: () => this.controls.update(),
      activate: (entry) => this.activateEntry(entry),
    });
    this.directory = new FileDirectoryController({
      elements: {
        path: this.elements.path,
        loading: this.elements.loading,
        empty: this.elements.empty,
        error: this.elements.error,
      },
      localize: (copy) => this.feedback.localize(copy),
      isChinese: () => this.feedback.isChinese(),
      isReady: () => this.ready,
      isSocketOpen: () => this.connection.isSocketOpen(),
      generation: () => this.connection.generation,
      createRequest: (operation, path, extra) => this.requests.create(this.connection.generation, operation, path, extra),
      getPending: (requestId) => this.requests.get(requestId),
      isPending: (requestId, pending) => this.requests.is(requestId, pending),
      deletePending: (requestId) => { this.requests.delete(requestId); },
      allocateTreeRequestId: () => this.requests.allocateTreeId(this.connection.generation),
      send: (message) => this.connection.send(message),
      reportServerError: (message) => this.handleServerError(message),
      confirmDiscard: () => this.editorSession.confirmDiscard(),
      cancelOpenEditorRequest: () => this.editorSession.cancelOpenRequest(),
      sortedEntries: (entries) => this.browser.sortedEntries(entries),
      applyListing: (entries, isTruncated, directoryChanged) => this.browser.applyListing(entries, isTruncated, directoryChanged),
      setStatus: (copy) => this.feedback.setStatus(copy),
      showError: (message) => this.feedback.showError(message),
      updateControls: () => this.controls.update(),
    });
    this.transfer = new FileTransferController({
      localize: (copy) => this.feedback.localize(copy),
      confirmAction: this.confirmAction,
      isReady: () => this.ready,
      isSocketOpen: () => this.connection.isSocketOpen(),
      generation: () => this.connection.generation,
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
      createRequest: (operation, path) => this.requests.create(this.connection.generation, operation, path),
      deletePending: (requestId) => { this.requests.delete(requestId); },
      send: (message) => this.connection.send(message),
      sendBinary: (buffer) => this.connection.sendBinary(buffer),
      showError: (message) => this.feedback.showError(message),
      setStatus: (copy) => this.feedback.setStatus(copy),
      updateControls: () => this.controls.update(),
      showProgress: (operation, name, percent) => this.feedback.showProgress(operation, name, percent),
      hideProgress: () => this.feedback.hideProgress(),
      updateProgressLanguage: () => this.feedback.updateProgressLanguage(),
      saveBlob: (blob, name) => this.feedback.saveBlob(blob, name),
      completeEditorSave: (mtime) => this.editorSession.completeSave(mtime),
      abortEditorSave: () => this.editorSession.handleTransferAborted(),
      handleEditorSaveError: (conflict, fromAutosave, serverMessage) => this.editorSession.handleSaveError(conflict, fromAutosave, serverMessage),
    });
    this.actions = new FileActionController({
      localize: (copy) => this.feedback.localize(copy),
      confirmAction: this.confirmAction,
      promptAction: this.promptAction,
      isReady: () => this.ready,
      hasTransfer: () => this.hasTransfer(),
      cwd: () => this.directory.cwd,
      generation: () => this.connection.generation,
      selectedEntry: () => this.browser.selectedEntry(),
      createRequest: (operation, path) => this.requests.create(this.connection.generation, operation, path),
      deletePending: (requestId) => { this.requests.delete(requestId); },
      pendingOperation: (requestId) => this.requests.get(requestId),
      send: (message) => this.connection.send(message),
      setStatus: (copy) => this.feedback.setStatus(copy),
      showError: (message) => this.feedback.showError(message),
      refresh: () => this.directory.refresh(),
    });
    this.editorSession = new FileEditorSession({
      elements: { panel: this.elements.panel, error: this.elements.error },
      localize: (copy) => this.feedback.localize(copy),
      confirmAction: this.confirmAction,
      isReady: () => this.ready,
      isSocketOpen: () => this.connection.isSocketOpen(),
      generation: () => this.connection.generation,
      cwd: () => this.directory.cwd,
      hasTransfer: () => this.hasTransfer(),
      selectedEntry: () => this.browser.selectedEntry(),
      createRequest: (operation, path) => this.requests.create(this.connection.generation, operation, path),
      deletePending: (requestId) => { this.requests.delete(requestId); },
      send: (message) => this.connection.send(message),
      reportServerError: (message) => this.handleServerError(message),
      setStatus: (copy) => this.feedback.setStatus(copy),
      showError: (message) => this.feedback.showError(message),
      updateControls: () => this.controls.update(),
      beginEditorUpload: (request) => this.transfer.beginEditorUpload(request),
    });
    this.controls = new FileControlsController({
      elements: this.elements,
      isReady: () => this.ready,
      hasTransfer: () => this.hasTransfer(),
      selectedEntry: () => this.browser.selectedEntry(),
      canGoBack: () => this.directory.canGoBack,
      canGoUp: () => this.directory.canGoUp,
      atHome: () => this.directory.atHome,
      canEdit: (entry) => this.editorSession.canEdit(entry),
      editHint: (entry) => this.editorSession.editHint(entry),
      hasEditorSession: () => this.editorSession.hasSession(),
      isUploadConfirmationPending: () => this.transfer.isUploadConfirmationPending(),
      localize: (copy) => this.feedback.localize(copy),
      showError: (message) => this.feedback.showError(message),
      navigate: (path) => this.directory.navigate(path),
      markPathInput: () => this.directory.markPathInput(),
      goBack: () => this.directory.back(),
      goUp: () => this.directory.up(),
      goHome: () => this.directory.home(),
      refresh: () => this.directory.refresh(),
      upload: (file) => { void this.transfer.upload(file); },
      uploadFolder: (files) => { void this.transfer.uploadFolder(files); },
      downloadSelected: () => this.transfer.downloadSelected(),
      editSelected: () => this.editorSession.editSelected(),
      cancelTransfer: () => this.transfer.cancelTransfer(),
      createDirectory: () => { void this.actions.createDirectory(); },
      renameSelected: () => { void this.actions.renameSelected(); },
      chmodSelected: () => { void this.actions.chmodSelected(); },
      deleteSelected: () => { void this.actions.deleteSelected(); },
      bindBrowser: (signal) => this.browser.bind(signal),
    });
    this.controls.bind(this.bindings.signal);
    this.renderDisconnected();
  }

  attach(url: string): void {
    this.connection.attach(url);
  }

  init(): void {
    if (!this.connection.isSocketOpen()) return;
    this.connection.send({ type: 'sftp_init' });
    this.feedback.setStatus({ zh: '正在初始化 SFTP…', en: 'Initializing SFTP…' });
  }

  reset(): void {
    this.connection.reset();
  }

  /** 页面即将卸载时用：编辑器里还有没保存（且可能还在 3 秒防抖窗口内）的改动。 */
  hasUnsavedEditorChanges(): boolean {
    return this.editorSession.hasUnsavedChanges();
  }

  private resetControllers(preserveEditor: boolean, preserveTransfer: boolean): void {
    this.ready = false;
    this.requests.clear();
    this.browser.cancelPending();
    this.directory.resetPendingRequests();
    this.transfer.onConnectionReset(preserveTransfer);
    this.directory.resetLocation();
    this.editorSession.resetRequests();
    if (preserveEditor) this.editorSession.cancelAutosave();
    else this.editorSession.close();
    this.renderDisconnected();
  }

  private handleSocketClosed(event: CloseEvent, keepTransfers: boolean, willReconnect: boolean): void {
    this.ready = false;
    if (!keepTransfers) this.transfer.abort(false);
    this.requests.clear();
    this.editorSession.resetRequests();
    this.directory.handleConnectionLost();
    if (willReconnect) return;
    if (keepTransfers) {
      this.feedback.setStatus({
        zh: '文件管理连接已断开，等待 SSH 重连后继续传输…',
        en: 'File-management connection lost; waiting for SSH to reconnect and resume the transfer…',
      });
      this.controls.update();
    } else {
      this.renderDisconnected(true, this.describeClose(event));
    }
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
    this.feedback.updateLanguage();
    this.browser.refreshLanguage();
    this.editorSession.setLanguage();
    this.controls.update();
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

  async handle(data: FileConnectionData): Promise<void> {
    await this.handleSocketData(data, this.connection.generation);
  }

  private async handleSocketData(data: FileConnectionData, generation: number): Promise<void> {
    if (generation !== this.connection.generation) return;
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
      this.feedback.showError(this.feedback.localize({ zh: '文件服务返回了无效响应。', en: 'The file service returned an invalid response.' }));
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
        this.feedback.showError(this.feedback.localize({
          zh: '文件服务已关闭，传输未能完成，请重新发起。',
          en: 'The file service closed before the transfer finished; start it again.',
        }));
      }
      this.connection.close(1000, 'SFTP service closed');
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
    this.controls.update();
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

  private async handleBinary(data: Exclude<FileConnectionData, string>, generation: number): Promise<void> {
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
    const pending = requestId ? this.requests.get(requestId) : undefined;
    // 打开编辑器失败不依赖 pending 是否还在（读取请求可能已被取消）。
    if (this.editorSession.handleReadError(requestId, pending?.operation, message)) return;
    // 冲突后「以远端为准」的重新读取失败：保留草稿与暂停状态，只报错。
    if (this.editorSession.handleReloadError(requestId, message)) return;
    if (requestId && (!pending || pending.generation !== this.connection.generation)) return;
    if (requestId) this.requests.delete(requestId);
    if (this.directory.handleListError(requestId, pending) !== 'continue') return;
    const fallback = this.feedback.localize({ zh: '文件操作失败。', en: 'The file operation failed.' });
    const serverMessage = typeof message.message === 'string' && message.message ? message.message : fallback;
    if (this.transfer.handleServerError(message, requestId, serverMessage)) return;
    this.feedback.showError(serverMessage);
  }

  private hasTransfer(): boolean {
    return this.transfer.hasActiveTransfers() || this.editorSession.hasPendingActivity();
  }

  private renderDisconnected(channelLost = false, detail?: LocalizedText): void {
    this.browser.resetListing();
    this.elements.loading.hidden = true;
    this.elements.empty.hidden = true;
    this.elements.error.hidden = true;
    this.elements.path.value = '/';
    this.feedback.showDisconnected(channelLost, detail);
    this.controls.update();
  }

  private describeClose(event: CloseEvent): LocalizedText | undefined {
    if (event.code === 1000) return undefined;
    const codeInfo = this.feedback.isChinese()
      ? `代码 ${event.code}${event.reason ? `：${event.reason}` : ''}`
      : `code ${event.code}${event.reason ? `: ${event.reason}` : ''}`;
    const base = DISCONNECTED_CHANNEL;
    return { zh: `${base.zh}（${codeInfo}）`, en: `${base.en} (${codeInfo})` };
  }

  private handleReconnectGiveUp(): void {
    const hadTransfer = this.transfer.hasActiveTransfers();
    this.transfer.abort(true);
    this.renderDisconnected(true, { zh: '文件管理重连失败。', en: 'File manager reconnect failed.' });
    if (hadTransfer) {
      this.feedback.showError(this.feedback.localize({
        zh: '连接中断，传输未能完成，请重新发起。',
        en: 'The connection was lost before the transfer finished; start it again.',
      }));
    }
  }

  private handleReconnectScheduled(resuming: boolean): void {
    this.feedback.setStatus(resuming
      ? {
        zh: '文件管理连接已断开，正在重连并续传…',
        en: 'File manager disconnected; reconnecting and resuming the transfer…',
      }
      : {
        zh: '文件管理连接已断开，正在重连…',
        en: 'File manager disconnected; reconnecting…',
      });
  }
}
