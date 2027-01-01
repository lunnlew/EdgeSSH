import { planFolderUpload } from './folder-upload-plan';
import { fileMtimeSeconds } from './single-upload-controller';
import type { JsonRecord, LocalizedText } from './model';
import type {
  FileTransferDeps, FolderUploadEntry, FolderUploadState, TransferHost, UploadState,
} from './transfer-types';

export interface FolderUploadHost {
  readonly deps: FileTransferDeps;
  readonly transferHost: TransferHost;
  isConfirmationPending(): boolean;
  uploadState(): UploadState | null;
  setUploadState(state: UploadState | null): void;
  createUploadId(): string;
  sendUploadStart(state: UploadState, resume: boolean): void;
  sendUploadCancel(state: UploadState): void;
}

/** 目录上传状态机：准备远端目录、逐个上传文件、冲突确认与取消收尾。 */
export class FolderUploadController {
  private readonly deps: FileTransferDeps;
  private readonly host: FolderUploadHost;
  private folder: FolderUploadState | null = null;

  constructor(host: FolderUploadHost) {
    this.host = host;
    this.deps = host.deps;
  }

  hasWork(): boolean {
    return this.folder !== null;
  }

  cancelling(): boolean | null {
    return this.folder ? this.folder.cancelling : null;
  }

  rootName(): string | null {
    return this.folder?.rootName ?? null;
  }

  async upload(files: File[]): Promise<void> {
    if (!this.deps.isReady() || this.host.transferHost.isBusy() || this.host.isConfirmationPending()) return;
    if (files.length === 0) {
      this.deps.showError(this.deps.localize({ zh: '所选目录中没有可上传的文件。', en: 'The selected folder has no files to upload.' }));
      return;
    }
    const generation = this.deps.generation();
    let plan: ReturnType<typeof planFolderUpload>;
    try {
      plan = planFolderUpload(files, this.deps.cwd(), (copy) => this.deps.localize(copy));
    } catch (error) {
      this.deps.showError(error instanceof Error ? error.message : String(error));
      return;
    }
    if (generation !== this.deps.generation() || !this.deps.isReady() || this.host.transferHost.isBusy() || !this.deps.isSocketOpen()) return;
    this.folder = {
      generation: this.deps.generation(), rootName: plan.rootName, remoteBase: plan.remoteBase,
      directories: plan.directories, directoryIndex: 0,
      files: plan.files, fileIndex: 0, overwrite: false, promptingConflict: false, cancelling: false,
      pendingMkdirp: null, totalSize: plan.totalSize,
    };
    this.deps.showProgress('upload', plan.rootName, 0);
    this.deps.setStatus({ zh: `正在准备上传目录 ${plan.rootName}…`, en: `Preparing to upload folder ${plan.rootName}…` });
    this.deps.updateControls();
    this.advance();
  }

  onConnectionReset(): void {
    if (!this.folder) return;
    this.folder.generation = this.deps.generation();
    this.folder.pendingMkdirp = null;
  }

  abort(): void {
    if (this.folder?.pendingMkdirp) this.deps.deletePending(this.folder.pendingMkdirp);
    this.folder = null;
  }

  resume(): boolean {
    const folder = this.folder;
    if (!folder) return false;
    folder.generation = this.deps.generation();
    folder.pendingMkdirp = null;
    if (folder.cancelling) {
      this.finish(true);
      return true;
    }
    this.deps.showProgress('upload', folder.rootName, 0);
    this.deps.setStatus({
      zh: `连接已恢复，继续准备上传目录 ${folder.rootName}…`,
      en: `Connection restored; continuing folder upload ${folder.rootName}…`,
    });
    this.deps.updateProgressLanguage();
    this.advance();
    return true;
  }

  handleMkdirpResult(message: JsonRecord): boolean {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const folder = this.folder;
    if (!folder || folder.pendingMkdirp !== requestId) return false;
    if (requestId) this.deps.deletePending(requestId);
    folder.pendingMkdirp = null;
    folder.directoryIndex++;
    this.advance();
    return true;
  }

  handlePendingError(requestId: string, message: JsonRecord): boolean {
    const folder = this.folder;
    if (!requestId || !folder || folder.pendingMkdirp !== requestId) return false;
    this.deps.deletePending(requestId);
    folder.pendingMkdirp = null;
    const detail = typeof message.message === 'string' && message.message
      ? message.message
      : this.deps.localize({ zh: '无法创建远端目录。', en: 'Could not create the remote folder.' });
    this.fail(detail);
    return true;
  }

  async handleConflict(message: JsonRecord): Promise<void> {
    const folder = this.folder;
    if (!folder || folder.generation !== this.deps.generation()) return;
    const detail = typeof message.message === 'string' ? message.message : '';
    if (!/destination file already exists/i.test(detail) || folder.overwrite || folder.promptingConflict) {
      this.fail(detail || this.deps.localize({ zh: '上传目录失败。', en: 'The folder upload failed.' }));
      return;
    }
    folder.promptingConflict = true;
    this.deps.setStatus({ zh: '等待确认是否覆盖远端同名文件…', en: 'Waiting for confirmation to overwrite remote files…' });
    this.deps.updateControls();
    let overwrite = false;
    try {
      overwrite = await this.deps.confirmAction(this.deps.localize({
        zh: `远端已存在同名文件。是否覆盖目录 ${folder.rootName} 中所有同名文件？此操作无法撤销。`,
        en: `Files with the same name already exist remotely. Overwrite matching files in folder ${folder.rootName}? This cannot be undone.`,
      }));
    } catch {
      overwrite = false;
    }
    if (this.folder !== folder) return;
    folder.promptingConflict = false;
    if (folder.cancelling) {
      this.finish(true);
      return;
    }
    if (!overwrite) {
      this.finish(true, {
        zh: `已取消上传目录 ${folder.rootName}：远端存在同名文件。`,
        en: `Upload of folder ${folder.rootName} cancelled: a remote file already exists.`,
      });
      return;
    }
    folder.overwrite = true;
    this.advance();
  }

  failCurrent(message: string): void {
    this.fail(message);
  }

  onFileUploaded(): void {
    const folder = this.folder;
    if (!folder) return;
    folder.fileIndex++;
    this.advance();
  }

  cancelWithoutFile(): boolean {
    if (!this.folder || this.host.uploadState()) return false;
    this.finish(true);
    return true;
  }

  markCancelling(): void {
    if (this.folder) this.folder.cancelling = true;
  }

  private advance(): void {
    const folder = this.folder;
    if (!folder || folder.generation !== this.deps.generation()) return;
    if (folder.cancelling) {
      this.finish(true);
      return;
    }
    if (!this.deps.isReady() || !this.deps.isSocketOpen()) return;
    if (folder.promptingConflict || folder.pendingMkdirp || this.host.uploadState()) return;
    if (folder.directoryIndex < folder.directories.length) {
      const path = folder.directories[folder.directoryIndex];
      const requestId = this.deps.createRequest('mkdirp', path);
      folder.pendingMkdirp = requestId;
      this.deps.setStatus({
        zh: `正在创建远端目录（${folder.directoryIndex + 1}/${folder.directories.length}）…`,
        en: `Creating remote folders (${folder.directoryIndex + 1}/${folder.directories.length})…`,
      });
      this.deps.updateProgressLanguage();
      this.deps.send({ type: 'sftp_mkdirp', requestId, path });
      return;
    }
    if (folder.fileIndex >= folder.files.length) {
      this.finish(false);
      return;
    }
    this.startFile(folder, folder.files[folder.fileIndex]);
  }

  private startFile(folder: FolderUploadState, entry: FolderUploadEntry): void {
    if (!this.deps.isReady() || !this.deps.isSocketOpen() || this.host.uploadState()) return;
    const requestId = this.deps.createRequest('upload', entry.remotePath);
    const displayName = `${folder.rootName}/${entry.relative}`;
    const sourceMtime = fileMtimeSeconds(entry.file.lastModified);
    const state: UploadState = {
      generation: this.deps.generation(),
      requestId,
      uploadId: this.host.createUploadId(),
      overwrite: folder.overwrite,
      displayName,
      ...(sourceMtime === undefined ? {} : { sourceMtime }),
      source: {
        name: entry.file.name,
        size: entry.size,
        slice: (start, end) => entry.file.slice(start, end).arrayBuffer(),
      },
      path: entry.remotePath,
      sent: 0,
      acknowledged: 0,
      sending: false,
      windowChunks: 1,
      pendingEnds: [],
      endSent: false,
      readyForData: false,
      cancelling: false,
      cancelSent: false,
    };
    this.host.setUploadState(state);
    this.deps.showProgress('upload', displayName, 0);
    this.deps.setStatus({
      zh: `正在上传目录 ${folder.rootName}（${folder.fileIndex + 1}/${folder.files.length}）：${entry.relative}`,
      en: `Uploading folder ${folder.rootName} (${folder.fileIndex + 1}/${folder.files.length}): ${entry.relative}`,
    });
    this.host.sendUploadStart(state, false);
    this.deps.updateControls();
  }

  private finish(cancelled: boolean, notice?: LocalizedText): void {
    const folder = this.folder;
    if (!folder) return;
    if (folder.pendingMkdirp) this.deps.deletePending(folder.pendingMkdirp);
    this.folder = null;
    this.host.setUploadState(null);
    this.deps.hideProgress();
    const copy = notice ?? (cancelled
      ? { zh: `已取消上传目录 ${folder.rootName}`, en: `Upload of folder ${folder.rootName} cancelled` }
      : {
        zh: `已上传目录 ${folder.rootName}（${folder.files.length} 个文件）`,
        en: `Uploaded folder ${folder.rootName} (${folder.files.length} files)`,
      });
    this.deps.setStatus(copy);
    this.deps.updateControls();
    if (this.deps.isReady() && this.deps.isSocketOpen()) {
      this.deps.setListNotice(copy);
      this.deps.refresh();
    }
  }

  private fail(message: string): void {
    this.host.transferHost.abort(true);
    this.deps.showError(message);
  }
}
