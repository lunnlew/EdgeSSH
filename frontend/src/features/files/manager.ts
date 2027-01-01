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
import { FileMessageRouter } from './message-router';
import { FileConnectionController, type FileConnectionData } from './connection-controller';
import { FolderExportController } from './folder-export-controller';
import {
  entryPath, normalizePath,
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
  private readonly messages: FileMessageRouter;
  private readonly browser: FileBrowserController;
  private readonly editorSession: FileEditorSession;
  private readonly transfer: FileTransferController;
  private readonly actions: FileActionController;
  private readonly directory: FileDirectoryController;
  private readonly folderExport: FolderExportController;

  private readonly requests = new FileRequestTracker();
  private ready = false;
  private hostId: string | null = null;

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
        downloadQueue: this.elements.downloadQueue,
      },
      getLanguage: () => this.getLanguage(),
      onError: this.onError,
      onStatus: this.onStatus,
      progressFlags: (operation) => this.transfer.progressFlags(operation),
      clearNotice: () => this.directory.clearNotice(),
      updateControls: () => this.controls.update(),
      cancelDownloadTask: (requestId) => this.transfer.cancelDownloadTask(requestId),
    });
    this.connection = new FileConnectionController({
      onResetControllers: (preserveEditor, preserveTransfer) => this.resetControllers(preserveEditor, preserveTransfer),
      onOpen: () => this.init(),
      onConnecting: () => this.feedback.setStatus({ zh: '正在连接文件服务…', en: 'Connecting to file service…' }),
      onMessage: (data, generation) => this.messages.handle(data, generation),
      onMessageError: (error) => this.feedback.showError(error instanceof Error ? error.message : String(error)),
      onSocketError: () => this.feedback.showError(this.feedback.localize({ zh: '文件服务连接失败。', en: 'The file service connection failed.' })),
      onInvalidAddress: () => this.feedback.showError(this.feedback.localize({ zh: '文件传输地址无效。', en: 'The file transfer address is invalid.' })),
      onSocketClosed: (event, keepTransfers, willReconnect) => this.handleSocketClosed(event, keepTransfers, willReconnect),
      isTransferActive: () => this.transfer.hasResumableTransfers(),
      onReconnectScheduled: (resuming) => this.handleReconnectScheduled(resuming),
      onReconnectGiveUp: () => this.handleReconnectGiveUp(),
    });
    this.browser = new FileBrowserController({
      elements: this.elements,
      getLanguage: () => this.getLanguage(),
      isReady: () => this.ready,
      hasTransfer: () => this.hasTransfer(),
      cwd: () => this.directory.cwd,
      generation: () => this.connection.generation,
      createRequest: (operation, path) => this.requests.create(this.connection.generation, operation, path),
      deletePending: (requestId) => { this.requests.delete(requestId); },
      pendingOperation: (requestId) => this.requests.get(requestId),
      send: (message) => this.connection.send(message),
      setStatus: (copy) => this.feedback.setStatus(copy),
      updateStatusText: (copy) => this.feedback.updateStatusText(copy),
      showError: (message) => this.feedback.showError(message),
      showProgress: (operation, label, percent) => this.feedback.showProgress(operation, label, percent),
      hideProgress: () => this.feedback.hideProgress(),
      updateProgressLanguage: () => this.feedback.updateProgressLanguage(),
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
      reportServerError: (message) => this.messages.handleServerError(message),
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
      selectedEntries: () => this.browser.selectedEntries(),
      findListedEntry: (path) => this.browser.entries.find((entry) => entryPath(this.directory.cwd, entry) === path) ?? null,
      updateListedEntry: (path, size, mtime) => {
        const entry = this.browser.entries.find((item) => entryPath(this.directory.cwd, item) === path);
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
      renderDownloadProgress: (view) => this.feedback.renderDownloadProgress(view),
      downloadUrl: (kind, path, requestId) => this.connection.nativeDownloadUrl(kind, path, requestId),
      openDownload: (url, requestId) => this.feedback.openDownload(url, requestId),
      closeDownload: (requestId) => this.feedback.closeDownload(requestId),
      closeDownloads: () => this.feedback.closeDownloads(),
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
      reportServerError: (message) => this.messages.handleServerError(message),
      setStatus: (copy) => this.feedback.setStatus(copy),
      showError: (message) => this.feedback.showError(message),
      updateControls: () => this.controls.update(),
      beginEditorUpload: (request) => this.transfer.beginEditorUpload(request),
    });
    this.messages = new FileMessageRouter({
      connection: this.connection,
      requests: this.requests,
      feedback: this.feedback,
      directory: this.directory,
      browser: this.browser,
      editorSession: this.editorSession,
      transfer: this.transfer,
      actions: this.actions,
      onReady: (message) => this.handleReady(message),
    });
    this.folderExport = new FolderExportController({
      elements: { queue: this.elements.exportQueue },
      getLanguage: () => this.getLanguage(),
      localize: (copy) => this.feedback.localize(copy),
      setStatus: (copy) => this.feedback.setStatus(copy),
      showError: (message) => this.feedback.showError(message),
      cwd: () => this.directory.cwd,
      selectedEntry: () => this.browser.selectedEntry(),
      selectedEntries: () => this.browser.selectedEntries(),
    });
    this.controls = new FileControlsController({
      elements: this.elements,
      isReady: () => this.ready,
      hasTransfer: () => this.hasTransfer(),
      canStartDownload: () => this.transfer.canStartDownload(),
      selectedEntry: () => this.browser.selectedEntry(),
      selectedEntries: () => this.browser.selectedEntries(),
      canGoBack: () => this.directory.canGoBack,
      canGoUp: () => this.directory.canGoUp,
      atHome: () => this.directory.atHome,
      canEdit: (entry) => this.editorSession.canEdit(entry),
      editHint: (entry) => this.editorSession.editHint(entry),
      hasEditorSession: () => this.editorSession.hasSession(),
      isUploadConfirmationPending: () => this.transfer.isUploadConfirmationPending(),
      isSearchActive: () => this.browser.searchActive,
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
      exportSelected: () => { void this.folderExport.exportSelected(); },
      canExportSelected: () => this.folderExport.canExportSelected(),
      editSelected: () => this.editorSession.editSelected(),
      cancelTransfer: () => {
        if (this.browser.searchActive) this.browser.cancelRemoteSearch();
        else this.transfer.cancelTransfer();
      },
      createDirectory: () => { void this.actions.createDirectory(); },
      createSymlink: () => { void this.actions.createSymlink(); },
      readlinkSelected: () => this.actions.readlinkSelected(),
      search: () => this.browser.startRemoteSearch(),
      renameSelected: () => { void this.actions.renameSelected(); },
      chmodSelected: () => { void this.actions.chmodSelected(); },
      chownSelected: () => { void this.actions.chownSelected(); },
      extractSelected: () => { void this.actions.extractSelected(); },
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
    this.transfer.abortDownload();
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
    this.folderExport.destroy();
    this.directory.clearListeners();
    this.bindings.abort();
  }

  /** 供文件树等外部导航入口使用。 */
  navigate(path: string): void {
    this.directory.navigate(path);
  }

  setLanguage(): void {
    this.feedback.updateLanguage();
    this.transfer.setLanguage();
    this.folderExport.setLanguage();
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

  /** 由连接层告知当前主机 id；只有带 id 的连接才会记住路径并允许后台导出。 */
  setHostId(hostId: string | null): void {
    this.hostId = hostId;
    this.directory.pathMemory.setHostId(hostId);
    this.folderExport.setHostId(hostId);
  }

  selectEntry(index: number, modifiers?: { toggle?: boolean; range?: boolean }): void {
    this.browser.selectEntry(index, modifiers);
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
    await this.messages.handle(data, this.connection.generation);
  }

  private handleReady(message: JsonRecord): void {
    if (this.ready) return;
    let cwd: string;
    try { cwd = normalizePath(typeof message.cwd === 'string' ? message.cwd : '/'); } catch { cwd = '/'; }
    this.ready = true;
    this.directory.initializeConnection(cwd);
    this.controls.update();
    this.folderExport.refresh();
    this.transfer.resume();
    void this.directory.restoreRememberedDirectory(cwd);
  }

  private activateEntry(entry: SFTPEntry | null): void {
    if (!entry) return;
    if (entry.type === 'directory' || entry.type === 'symlink') {
      this.directory.navigate(entryPath(this.directory.cwd, entry));
    } else if (this.editorSession.canEdit(entry)) {
      this.editorSession.openEntry(entry);
    } else {
      this.transfer.downloadSelected();
    }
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
