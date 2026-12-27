import type { EditorUploadRequest } from './editor-types';
import { numberValue, type JsonRecord } from './model';
import { FolderUploadController } from './folder-upload-controller';
import { SingleUploadController } from './single-upload-controller';
import type { FileTransferDeps, TransferHost } from './transfer-types';

/** 上传通道协调器：单文件/编辑器保存交给 SingleUploadController，目录上传交给 FolderUploadController。 */
export class UploadTransfer {
  private readonly deps: FileTransferDeps;
  private readonly host: TransferHost;
  private readonly single: SingleUploadController;
  private readonly folderUploader: FolderUploadController;

  constructor(deps: FileTransferDeps, host: TransferHost) {
    this.deps = deps;
    this.host = host;
    this.single = new SingleUploadController(
      deps,
      host,
      () => this.folderUploader.hasWork() ? this.folderUploader.rootName() ?? '' : null,
    );
    this.folderUploader = new FolderUploadController({
      deps,
      transferHost: host,
      isConfirmationPending: () => this.single.isConfirmationPending(),
      uploadState: () => this.single.current(),
      setUploadState: (state) => this.single.replaceState(state),
      createUploadId: () => this.single.createUploadId(),
      sendUploadStart: (state, resume) => this.single.sendUploadStart(state, resume),
      sendUploadCancel: (state) => this.single.sendUploadCancel(state),
    });
  }

  hasWork(): boolean {
    return this.single.hasWork() || this.folderUploader.hasWork();
  }

  isUploadConfirmationPending(): boolean {
    return this.single.isConfirmationPending();
  }

  stateCancelling(): boolean | null {
    const cancelling = this.single.cancelling();
    return cancelling !== null ? cancelling : this.folderUploader.cancelling();
  }

  isEndSent(): boolean {
    return this.single.isEndSent();
  }

  requestId(): string | null {
    return this.single.requestId();
  }

  async upload(file: File, destination?: string): Promise<void> {
    await this.single.upload(file, destination);
  }

  /** 编辑器保存复用上传通道；接管上传状态并启动上传。 */
  beginEditorUpload(request: EditorUploadRequest): void {
    this.single.beginEditorUpload(request);
  }

  /** 连接重置：可选保留上传状态等待新会话续传，否则只清理状态（由调用方统一收尾）。 */
  onConnectionReset(preserveTransfer: boolean): void {
    this.single.handleConnectionReset(preserveTransfer);
    if (!preserveTransfer) return;
    this.folderUploader.onConnectionReset();
  }

  /** 清理上传状态；返回是否中断了编辑器保存。 */
  abort(): boolean {
    this.folderUploader.abort();
    return this.single.abort();
  }

  resumeSingle(): boolean {
    return this.single.resume();
  }

  resumeFolder(): boolean {
    return this.folderUploader.resume();
  }

  async uploadFolder(files: File[]): Promise<void> {
    await this.folderUploader.upload(files);
  }

  handleFolderMkdirpResult(message: JsonRecord): boolean {
    return this.folderUploader.handleMkdirpResult(message);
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
    if (this.folderUploader.hasWork() && state.editorContent === undefined) {
      this.deps.deletePending(state.requestId);
      this.single.replaceState(null);
      this.folderUploader.onFileUploaded();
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

  /** 目录上传 / 单文件上传在途请求失败时按上传流程收尾。 */
  handlePendingError(requestId: string, message: JsonRecord): boolean {
    return this.folderUploader.handlePendingError(requestId, message);
  }

  /** 处理上传相关的服务端错误；返回 false 表示不属于上传请求。 */
  handleServerError(message: JsonRecord, requestId: string, serverMessage: string): boolean {
    const current = this.single.current();
    const upload = current && requestId === current.requestId ? current : null;
    if (!upload) return false;
    if (this.folderUploader.hasWork() && upload.editorContent === undefined) {
      this.deps.deletePending(requestId);
      this.single.replaceState(null);
      if (message.conflict === true) {
        void this.folderUploader.handleConflict(message);
        return true;
      }
      this.folderUploader.failCurrent(serverMessage);
      return true;
    }
    this.host.abort(true);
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

  handleTransferCancelled(message: JsonRecord): void {
    this.single.handleTransferCancelled(message);
  }

  failFolderTransfer(message: string): boolean {
    if (!this.folderUploader.hasWork() || !this.single.hasWork()) return false;
    this.folderUploader.failCurrent(message);
    return true;
  }

  requestCancel(): boolean {
    if (this.folderUploader.cancelWithoutFile()) return true;
    const upload = this.single.current();
    if (!upload) return false;
    if (upload.cancelling || upload.endSent) return true;
    upload.cancelling = true;
    this.folderUploader.markCancelling();
    this.deps.setStatus({ zh: '正在取消传输…', en: 'Cancelling transfer…' });
    this.deps.updateProgressLanguage();
    this.single.sendUploadCancel(upload);
    return true;
  }
}
