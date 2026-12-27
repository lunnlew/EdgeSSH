import type { JsonRecord } from './model';
import type { EditorUploadRequest } from './editor-session';
import { DownloadTransfer } from './download-transfer';
import { UploadTransfer } from './upload-transfer';
import type { FileTransferDeps, TransferHost } from './transfer-types';

/** 文件传输协调器：上行走 WebSocket 分块续传，下行交给浏览器原生 HTTP 下载。 */
export class FileTransferController {
  private readonly deps: FileTransferDeps;
  private readonly uploader: UploadTransfer;
  private readonly downloader: DownloadTransfer;

  constructor(deps: FileTransferDeps) {
    this.deps = deps;
    const host: TransferHost = {
      isBusy: () => this.hasTransfer(),
      abort: (updateControls) => this.abort(updateControls),
      failTransfer: (message) => this.failTransfer(message),
    };
    this.uploader = new UploadTransfer(deps, host);
    this.downloader = new DownloadTransfer(deps, host);
  }

  hasActiveTransfers(): boolean {
    return this.uploader.hasWork() || this.downloader.hasWork();
  }

  /** SFTP 断线自动重连时只保留可续传的上传任务；浏览器原生下载无法续传。 */
  hasResumableTransfers(): boolean {
    return this.uploader.hasWork();
  }

  isUploadConfirmationPending(): boolean {
    return this.uploader.isUploadConfirmationPending();
  }

  /** 进度条语言刷新所需的取消 / 结束状态。 */
  progressFlags(operation: 'upload' | 'download'): { cancelling: boolean; endSent: boolean } {
    const cancelling = (operation === 'upload' ? this.uploader.stateCancelling() : this.downloader.stateCancelling()) ?? false;
    return {
      cancelling,
      endSent: this.uploader.isEndSent(),
    };
  }

  private hasTransfer(): boolean {
    return this.hasActiveTransfers() || this.deps.hasEditorActivity();
  }

  async upload(file: File, destination?: string): Promise<void> {
    await this.uploader.upload(file, destination);
  }

  downloadSelected(): void {
    this.downloader.downloadSelected();
  }

  cancelTransfer(): void {
    if (this.uploader.requestCancel()) return;
    this.downloader.requestCancel();
  }

  /** 编辑器保存复用上传通道；接管上传状态并启动上传。 */
  beginEditorUpload(request: EditorUploadRequest): void {
    this.uploader.beginEditorUpload(request);
  }

  /** 连接重置：上传保留续传状态；浏览器原生下载在连接失效后无法续传，直接收尾提示重新发起。 */
  onConnectionReset(preserveTransfer: boolean): void {
    this.uploader.onConnectionReset(preserveTransfer);
    if (!preserveTransfer) {
      this.abort(false);
      return;
    }
    this.abortDownload();
  }

  /** 连接失效时中止浏览器原生下载状态并提示重新发起。 */
  abortDownload(): void {
    if (!this.downloader.hasWork()) return;
    this.downloader.abort();
    this.deps.hideProgress();
    this.deps.showError(this.deps.localize({
      zh: '连接中断，下载未能完成，请重新发起。',
      en: 'The connection was lost before the download finished; start it again.',
    }));
    this.deps.updateControls();
  }

  abort(updateControls: boolean): void {
    // 编辑器保存被中断（断开 / 取消 / 服务端拒绝）时，必须把编辑器从「正在保存」状态里放出来。
    const interruptedSave = this.uploader.abort();
    this.downloader.abort();
    this.deps.hideProgress();
    if (interruptedSave) this.deps.abortEditorSave();
    if (updateControls) this.deps.updateControls();
  }

  /** SFTP 重连成功后仅续传仍在进行的上传任务。 */
  resume(): void {
    if (this.uploader.resumeSingle()) return;
    this.uploader.resumeFolder();
  }

  async uploadFolder(files: File[]): Promise<void> {
    await this.uploader.uploadFolder(files);
  }

  handleFolderMkdirpResult(message: JsonRecord): boolean {
    return this.uploader.handleFolderMkdirpResult(message);
  }

  async handleUploadReady(message: JsonRecord): Promise<void> {
    await this.uploader.handleUploadReady(message);
  }

  async handleUploadProgress(message: JsonRecord): Promise<void> {
    await this.uploader.handleUploadProgress(message);
  }

  handleUploadComplete(message: JsonRecord): void {
    this.uploader.handleUploadComplete(message);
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
    return this.uploader.handlePendingError(requestId, message);
  }

  /** 处理传输相关的服务端错误；返回 false 时交给调用方走普通错误提示。 */
  handleServerError(message: JsonRecord, requestId: string, serverMessage: string): boolean {
    return this.uploader.handleServerError(message, requestId, serverMessage)
      || this.downloader.handleServerError(message, requestId, serverMessage);
  }

  handleTransferCancelled(message: JsonRecord, operation: 'upload' | 'download'): void {
    if (operation === 'upload') this.uploader.handleTransferCancelled(message);
    else this.downloader.handleTransferCancelled(message);
  }

  private failTransfer(message: string): void {
    if (this.uploader.failFolderTransfer(message)) return;
    const requestId = this.uploader.requestId();
    if (requestId) this.deps.deletePending(requestId);
    this.abort(true);
    this.deps.showError(message);
  }
}
