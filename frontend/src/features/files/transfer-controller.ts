import { numberValue, type JsonRecord } from './model';
import type { EditorUploadRequest } from './editor-types';
import { DownloadTransfer } from './download-transfer';
import { FolderUploadController } from './folder-upload-controller';
import { SingleUploadController } from './single-upload-controller';
import type { FileTransferDeps, TransferHost } from './transfer-types';

/** 文件传输协调器：上行由单文件/目录控制器分块续传，下行交给浏览器原生 HTTP 下载。 */
export class FileTransferController {
  private readonly deps: FileTransferDeps;
  private readonly single: SingleUploadController;
  private readonly folder: FolderUploadController;
  private readonly downloader: DownloadTransfer;

  constructor(deps: FileTransferDeps) {
    this.deps = deps;
    const host: TransferHost = {
      isBusy: () => this.hasTransfer(),
      canQueueDownload: () => !this.hasUploadWork() && !this.deps.hasEditorActivity(),
      abort: (updateControls) => this.abort(updateControls),
      failTransfer: (message) => this.failTransfer(message),
    };
    this.single = new SingleUploadController(
      deps,
      host,
      () => this.folder.hasWork() ? this.folder.rootName() ?? '' : null,
    );
    this.folder = new FolderUploadController({
      deps,
      transferHost: host,
      isConfirmationPending: () => this.single.isConfirmationPending(),
      uploadState: () => this.single.current(),
      setUploadState: (state) => this.single.replaceState(state),
      createUploadId: () => this.single.createUploadId(),
      sendUploadStart: (state, resume) => this.single.sendUploadStart(state, resume),
      sendUploadCancel: (state) => this.single.sendUploadCancel(state),
    });
    this.downloader = new DownloadTransfer(deps, host);
  }

  private hasUploadWork(): boolean {
    return this.single.hasWork() || this.folder.hasWork();
  }

  hasActiveTransfers(): boolean {
    return this.hasUploadWork() || this.downloader.hasWork();
  }

  /** SFTP 断线自动重连时保留可续传的上传任务与支持断点续传的流式下载。 */
  hasResumableTransfers(): boolean {
    return this.hasUploadWork() || this.downloader.hasResumable();
  }

  isUploadConfirmationPending(): boolean {
    return this.single.isConfirmationPending();
  }

  /** 进度条语言刷新所需的取消 / 结束状态。 */
  progressFlags(operation: 'upload' | 'download'): { cancelling: boolean; endSent: boolean } {
    if (operation === 'download') return this.downloader.progressFlags();
    const cancelling = (this.single.cancelling() ?? this.folder.cancelling()) ?? false;
    return {
      cancelling,
      endSent: this.single.isEndSent(),
    };
  }

  /** 上传/编辑器空闲时允许继续往有界下载队列里添加任务。 */
  canStartDownload(): boolean {
    return !this.hasUploadWork() && !this.deps.hasEditorActivity();
  }

  setLanguage(): void {
    this.downloader.setLanguage();
  }

  private hasTransfer(): boolean {
    return this.hasActiveTransfers() || this.deps.hasEditorActivity();
  }

  async upload(file: File, destination?: string): Promise<void> {
    await this.single.upload(file, destination);
  }

  downloadSelected(): void {
    this.downloader.downloadSelected();
  }

  cancelTransfer(): void {
    if (this.cancelUpload()) return;
    this.downloader.requestCancel();
  }

  cancelDownloadTask(requestId: string): void {
    this.downloader.cancelTask(requestId);
  }

  private cancelUpload(): boolean {
    if (this.folder.cancelWithoutFile()) return true;
    const upload = this.single.current();
    if (!upload) return false;
    if (upload.cancelling || upload.endSent) return true;
    upload.cancelling = true;
    this.folder.markCancelling();
    this.deps.setStatus({ zh: '正在取消传输…', en: 'Cancelling transfer…' });
    this.deps.updateProgressLanguage();
    this.single.sendUploadCancel(upload);
    return true;
  }

  /** 编辑器保存复用上传通道；接管上传状态并启动上传。 */
  beginEditorUpload(request: EditorUploadRequest): void {
    this.single.beginEditorUpload(request);
  }

  /** 连接重置：上传保留续传状态；可续传的流式下载保留字节，其余浏览器原生下载收尾。 */
  onConnectionReset(preserveTransfer: boolean): void {
    this.single.handleConnectionReset(preserveTransfer);
    if (!preserveTransfer) {
      this.abort(false);
      return;
    }
    this.folder.onConnectionReset();
    this.downloader.handleConnectionLost();
  }

  /** 连接失效：中止不可续传的浏览器原生下载并提示重新发起；可续传的流式下载保留等待重连。 */
  abortDownload(): void {
    if (!this.downloader.hasWork()) return;
    if (this.downloader.handleConnectionLost()) return;
    this.downloader.abort();
    this.deps.closeDownloads();
    this.deps.hideProgress();
    this.deps.showError(this.deps.localize({
      zh: '连接中断，下载未能完成，请重新发起。',
      en: 'The connection was lost before the download finished; start it again.',
    }));
    this.deps.updateControls();
  }

  abort(updateControls: boolean): void {
    this.folder.abort();
    // 编辑器保存被中断（断开 / 取消 / 服务端拒绝）时，必须把编辑器从「正在保存」状态里放出来。
    const interruptedSave = this.single.abort();
    this.downloader.abort();
    this.deps.closeDownloads();
    this.deps.hideProgress();
    if (interruptedSave) this.deps.abortEditorSave();
    if (updateControls) this.deps.updateControls();
  }

  /** SFTP 重连成功后仅续传仍在进行的上传任务与已中断的流式下载。 */
  resume(): void {
    if (!this.single.resume()) this.folder.resume();
    this.downloader.resume();
  }

  async uploadFolder(files: File[]): Promise<void> {
    await this.folder.upload(files);
  }

  handleFolderMkdirpResult(message: JsonRecord): boolean {
    return this.folder.handleMkdirpResult(message);
  }

  async handleUploadReady(message: JsonRecord): Promise<void> {
    await this.single.handleUploadReady(message);
  }

  async handleUploadProgress(message: JsonRecord): Promise<void> {
    await this.single.handleUploadProgress(message);
  }

  handleUploadComplete(message: JsonRecord): void {
    const state = this.single.matchUpload(message);
    if (!state) return;
    if (this.folder.hasWork() && state.editorContent === undefined) {
      this.deps.deletePending(state.requestId);
      this.single.replaceState(null);
      this.folder.onFileUploaded();
      return;
    }
    this.deps.deletePending(state.requestId);
    this.single.replaceState(null);
    this.deps.hideProgress();
    const mtime = numberValue(message.mtime);
    const savingEditor = state.editorContent !== undefined;
    if (savingEditor) this.deps.completeEditorSave(mtime);
    this.deps.setStatus(savingEditor
      ? { zh: `已保存 ${state.source.name}`, en: `Saved ${state.source.name}` }
      : { zh: `已上传 ${state.source.name}`, en: `Uploaded ${state.source.name}` });
    this.deps.updateControls();
    if (savingEditor) {
      this.deps.updateListedEntry(state.path, state.source.size, mtime);
    } else this.deps.refresh();
  }

  handleDownloadQueued(message: JsonRecord): void {
    this.downloader.handleDownloadQueued(message);
  }

  handleDownloadActive(message: JsonRecord): void {
    this.downloader.handleDownloadActive(message);
  }

  handleDownloadStart(message: JsonRecord): void {
    this.downloader.handleDownloadStart(message);
  }

  handleDownloadProgress(message: JsonRecord): void {
    this.downloader.handleDownloadProgress(message);
  }

  handleDownloadDone(message: JsonRecord): void {
    this.downloader.handleDownloadDone(message);
  }

  /** 目录上传在途请求失败时优先按目录流程收尾。 */
  handlePendingError(requestId: string, message: JsonRecord): boolean {
    return this.folder.handlePendingError(requestId, message);
  }

  /** 处理传输相关的服务端错误；返回 false 时交给调用方走普通错误提示。 */
  handleServerError(message: JsonRecord, requestId: string, serverMessage: string): boolean {
    return this.handleUploadServerError(message, requestId, serverMessage)
      || this.downloader.handleServerError(message, requestId, serverMessage);
  }

  private handleUploadServerError(message: JsonRecord, requestId: string, serverMessage: string): boolean {
    const current = this.single.current();
    const upload = current && requestId === current.requestId ? current : null;
    if (!upload) return false;
    if (this.folder.hasWork() && upload.editorContent === undefined) {
      this.deps.deletePending(requestId);
      this.single.replaceState(null);
      if (message.conflict === true) {
        void this.folder.handleConflict(message);
        return true;
      }
      this.folder.failCurrent(serverMessage);
      return true;
    }
    this.abort(true);
    if (message.conflict === true && upload.editorContent === undefined) {
      const detail = typeof message.message === 'string' ? message.message : '';
      this.deps.showError(/destination file already exists/i.test(detail)
        ? this.deps.localize({ zh: '远端已存在同名文件，未覆盖。', en: 'A file already exists at the destination; it was not overwritten.' })
        : this.deps.localize({
          zh: '远端文件已在传输期间被修改，传输已停止，请重新发起。',
          en: 'The remote file changed during the transfer; it stopped. Start it again.',
        }));
      return true;
    }
    if (upload.editorContent !== undefined) {
      this.deps.handleEditorSaveError(message.conflict === true, upload.autoSave === true, serverMessage);
      return true;
    }
    this.deps.showError(serverMessage);
    return true;
  }

  handleTransferCancelled(message: JsonRecord, operation: 'upload' | 'download'): void {
    if (operation === 'upload') this.single.handleTransferCancelled(message);
    else this.downloader.handleTransferCancelled(message);
  }

  private failTransfer(message: string): void {
    if (this.folder.hasWork() && this.single.hasWork()) {
      this.folder.failCurrent(message);
      return;
    }
    const requestId = this.single.requestId();
    if (requestId) this.deps.deletePending(requestId);
    this.abort(true);
    this.deps.showError(message);
  }
}
