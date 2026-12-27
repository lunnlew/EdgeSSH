import type { JsonRecord } from './model';
import type { EditorUploadRequest } from './editor-session';
import { DownloadTransfer } from './download-transfer';
import { UploadTransfer } from './upload-transfer';
import type { FileTransferDeps, TransferBinaryData, TransferHost } from './transfer-types';

/** 文件传输协调器：上行与下行子控制器共享生命周期、取消与错误归类。 */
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

  isUploadConfirmationPending(): boolean {
    return this.uploader.isUploadConfirmationPending();
  }

  /** 进度条语言刷新所需的取消 / 结束状态。 */
  progressFlags(operation: 'upload' | 'download'): { cancelling: boolean; endSent: boolean } {
    const transferCancelling = this.uploader.stateCancelling() ?? this.downloader.stateCancelling() ?? false;
    const folderCancelling = operation === 'upload' ? this.uploader.folderCancelling() : this.downloader.folderCancelling();
    return {
      cancelling: transferCancelling || folderCancelling,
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

  /** 连接重置：可选保留传输状态等待新会话续传，否则中断所有传输。 */
  onConnectionReset(preserveTransfer: boolean): void {
    this.uploader.onConnectionReset(preserveTransfer);
    this.downloader.onConnectionReset(preserveTransfer);
    if (!preserveTransfer) this.abort(false);
  }

  abort(updateControls: boolean): void {
    // 编辑器保存被中断（断开 / 取消 / 服务端拒绝）时，必须把编辑器从「正在保存」状态里放出来。
    const interruptedSave = this.uploader.abort();
    this.downloader.abort();
    this.deps.hideProgress();
    if (interruptedSave) this.deps.abortEditorSave();
    if (updateControls) this.deps.updateControls();
  }

  /**
   * SFTP 重连成功后，把未完成的传输从已确认位置继续：
   * 上传由服务端半文件大小决定起点，下载从客户端已收到的字节偏移继续。
   */
  resume(): void {
    if (this.uploader.resumeSingle()) return;
    if (this.downloader.resumeSingle()) return;
    if (this.uploader.resumeFolder()) return;
    this.downloader.resumeFolder();
  }

  async uploadFolder(files: File[]): Promise<void> {
    await this.uploader.uploadFolder(files);
  }

  handleFolderMkdirpResult(message: JsonRecord): boolean {
    return this.uploader.handleFolderMkdirpResult(message);
  }

  handleFolderListResult(message: JsonRecord): boolean {
    return this.downloader.handleFolderListResult(message);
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

  async handleBinary(data: TransferBinaryData, generation: number): Promise<void> {
    await this.downloader.handleBinary(data, generation);
  }

  handleDownloadDone(message: JsonRecord): void {
    this.downloader.handleDownloadDone(message);
  }

  /** 目录上传 / 目录下载在途请求失败时优先按对应目录流程收尾。 */
  handlePendingError(requestId: string, message: JsonRecord): boolean {
    return this.uploader.handlePendingError(requestId, message) || this.downloader.handlePendingError(requestId, message);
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
    if (this.downloader.failFolderTransfer(message)) return;
    const requestId = this.uploader.requestId() ?? this.downloader.requestId();
    if (requestId) this.deps.deletePending(requestId);
    this.abort(true);
    this.deps.showError(message);
  }
}
