import type { SftpClientMessage, SftpUploadStartMessage } from '../../../../src/shared/protocol';
import type { EditorUploadRequest } from './editor-session';
import { ZipWriter } from './zip';
import {
  MAX_SFTP_FILE_SIZE, MAX_SFTP_UPLOAD_SIZE, SFTP_UPLOAD_CHUNK_SIZE,
  normalizePath, validateName, joinPath, splitWebkitRelativePath,
  remoteListingMtime, isRecord, numberValue, fileSizeValue,
  sizeExceedsLimit, transferSize, parseSftpEntry,
  type LocalizedText, type SFTPEntry, type JsonRecord,
} from './model';

/** 上传来源：本地文件或编辑器里的文本内容。 */
interface UploadSource {
  name: string;
  size: number;
  slice(start: number, end: number): Promise<ArrayBuffer>;
}

interface UploadState {
  generation: number;
  requestId: string;
  /** 客户端生成的随机标识；同一标识的中断上传可续传到同一远端半文件。 */
  uploadId: string;
  overwrite: boolean;
  /** 目录上传或其它场景下用于进度提示的显示名；缺省为 source.name。 */
  displayName?: string;
  source: UploadSource;
  path: string;
  /** 仅在编辑器保存时设置：用于 mtime 冲突校验。 */
  expectedMtime?: number | null;
  editorContent?: string;
  /** 这次保存是否由自动保存触发（决定冲突后是「恢复自动保存」还是保留草稿）。 */
  autoSave?: boolean;
  sent: number;
  acknowledged: number;
  sending: boolean;
  windowChunks: number;
  pendingEnds: number[];
  endSent: boolean;
  readyForData: boolean;
  cancelling: boolean;
  cancelSent: boolean;
}

interface DownloadState {
  generation: number;
  requestId: string;
  path: string;
  name: string;
  expectedSize: number | null;
  mtime: number | null;
  received: number;
  chunks: ArrayBuffer[];
  started: boolean;
  cancelling: boolean;
  cancelSent: boolean;
}

interface FolderUploadEntry {
  file: File;
  relative: string;
  remotePath: string;
  size: number;
}

interface FolderUploadState {
  generation: number;
  rootName: string;
  remoteBase: string;
  directories: string[];
  directoryIndex: number;
  files: FolderUploadEntry[];
  fileIndex: number;
  overwrite: boolean;
  promptingConflict: boolean;
  cancelling: boolean;
  pendingMkdirp: string | null;
  totalSize: number;
}

interface FolderDownloadEntry {
  relative: string;
  remotePath: string;
  size: number;
  mtime: number | null;
}

interface FolderDownloadState {
  generation: number;
  rootName: string;
  zip: ZipWriter;
  scanQueue: Array<{ remotePath: string; relative: string; depth: number }>;
  pendingList: string | null;
  directories: string[];
  files: FolderDownloadEntry[];
  fileIndex: number;
  entryCount: number;
  skipped: number;
  totalSize: number;
  completedBytes: number;
  prepared: boolean;
  cancelling: boolean;
}

export type TransferBinaryData = ArrayBuffer | ArrayBufferView | Blob;

export interface FileTransferDeps {
  localize(copy: LocalizedText): string;
  confirmAction(message: string): boolean | Promise<boolean>;
  isReady(): boolean;
  isSocketOpen(): boolean;
  generation(): number;
  cwd(): string;
  hasEditorActivity(): boolean;
  selectedEntry(): SFTPEntry | null;
  findListedEntry(path: string): SFTPEntry | null;
  updateListedEntry(path: string, size: number, mtime: number | null): void;
  refresh(): void;
  setListNotice(copy: LocalizedText | null): void;
  hasActiveListRequest(): boolean;
  createRequest(operation: string, path: string): string;
  deletePending(requestId: string): void;
  send(message: SftpClientMessage): void;
  sendBinary(buffer: ArrayBuffer): void;
  showError(message: string): void;
  setStatus(copy: LocalizedText): void;
  updateControls(): void;
  showProgress(operation: 'upload' | 'download', name: string, percent: number): void;
  hideProgress(): void;
  updateProgressLanguage(): void;
  saveBlob(blob: Blob, name: string): void;
  completeEditorSave(mtime: number | null): void;
  abortEditorSave(): void;
  handleEditorSaveError(conflict: boolean, fromAutosave: boolean, serverMessage: string): void;
}

/** 文件传输：单文件 / 目录上传、下载、续传、取消与进度状态。 */
export class FileTransferController {
  private readonly deps: FileTransferDeps;
  private uploadState: UploadState | null = null;
  private downloadState: DownloadState | null = null;
  private folderUpload: FolderUploadState | null = null;
  private folderDownload: FolderDownloadState | null = null;
  private uploadConfirmationPending = false;

  constructor(deps: FileTransferDeps) {
    this.deps = deps;
  }

  hasActiveTransfers(): boolean {
    return this.uploadState !== null || this.downloadState !== null
      || this.folderUpload !== null || this.folderDownload !== null;
  }

  isUploadConfirmationPending(): boolean {
    return this.uploadConfirmationPending;
  }

  /** 进度条语言刷新所需的取消 / 结束状态。 */
  progressFlags(operation: 'upload' | 'download'): { cancelling: boolean; endSent: boolean } {
    const transfer = this.uploadState ?? this.downloadState;
    const folder = operation === 'upload' ? this.folderUpload : this.folderDownload;
    return {
      cancelling: Boolean(transfer?.cancelling || folder?.cancelling),
      endSent: Boolean(this.uploadState?.endSent),
    };
  }

  private hasTransfer(): boolean {
    return this.hasActiveTransfers() || this.deps.hasEditorActivity();
  }

  async upload(file: File, destination?: string): Promise<void> {
    if (!this.deps.isReady() || this.hasTransfer() || this.uploadConfirmationPending) return;
    if (file.size > MAX_SFTP_UPLOAD_SIZE) {
      this.deps.showError(this.deps.localize({ zh: '上传文件不能超过 2 GiB。', en: 'Uploads cannot exceed 2 GiB.' }));
      return;
    }
    let path: string;
    try { path = normalizePath(destination ?? joinPath(this.deps.cwd(), file.name)); } catch {
      this.deps.showError(this.deps.localize({ zh: '上传文件名无效。', en: 'The upload file name is invalid.' }));
      return;
    }
    const existing = this.deps.findListedEntry(path);
    const generation = this.deps.generation();
    let overwrite = false;
    if (existing) {
      this.uploadConfirmationPending = true;
      this.deps.updateControls();
      try {
        overwrite = await this.deps.confirmAction(this.deps.localize({
          zh: `“${existing.name}”已存在。是否覆盖？此操作无法撤销。`,
          en: `“${existing.name}” already exists. Overwrite it? This cannot be undone.`,
        }));
      } catch {
        if (generation === this.deps.generation()) {
          this.deps.showError(this.deps.localize({ zh: '无法确认是否覆盖文件。', en: 'Could not confirm whether to overwrite the file.' }));
        }
        return;
      } finally {
        if (generation === this.deps.generation()) {
          this.uploadConfirmationPending = false;
          this.deps.updateControls();
        }
      }
      if (!overwrite) return;
    }
    if (generation !== this.deps.generation() || !this.deps.isReady() || this.hasTransfer() || !this.deps.isSocketOpen()) return;
    const requestId = this.deps.createRequest('upload', path);
    this.uploadState = {
      generation: this.deps.generation(),
      requestId,
      uploadId: this.createUploadId(),
      overwrite,
      source: { name: file.name, size: file.size, slice: (start, end) => file.slice(start, end).arrayBuffer() },
      path,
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
    this.deps.showProgress('upload', file.name, 0);
    this.sendUploadStart(this.uploadState, false);
    this.deps.updateControls();
  }

  downloadSelected(): void {
    const entry = this.deps.selectedEntry();
    if (!this.deps.isReady() || !entry || this.hasTransfer()) return;
    if (entry.type === 'directory') {
      this.downloadFolder(entry);
      return;
    }
    if (entry.type !== 'file') return;
    if (sizeExceedsLimit(entry.size)) {
      this.deps.showError(this.deps.localize({ zh: '文件不能超过 64 MiB。', en: 'Files cannot exceed 64 MiB.' }));
      return;
    }
    const path = joinPath(this.deps.cwd(), entry.name);
    const requestId = this.deps.createRequest('download', path);
    this.downloadState = {
      generation: this.deps.generation(),
      requestId,
      path,
      name: entry.name,
      expectedSize: transferSize(entry.size),
      mtime: null,
      received: 0,
      chunks: [],
      started: false,
      cancelling: false,
      cancelSent: false,
    };
    this.deps.showProgress('download', entry.name, 0);
    this.deps.send({ type: 'sftp_download', requestId, path, offset: 0 });
    this.deps.updateControls();
  }

  cancelTransfer(): void {
    this.requestTransferCancel();
  }

  /** 编辑器保存复用上传通道；接管上传状态并启动上传。 */
  beginEditorUpload(request: EditorUploadRequest): void {
    const requestId = this.deps.createRequest('upload', request.path);
    this.uploadState = {
      generation: this.deps.generation(),
      requestId,
      uploadId: this.createUploadId(),
      overwrite: true,
      source: request.source,
      path: request.path,
      expectedMtime: request.expectedMtime,
      editorContent: request.content,
      autoSave: request.autoSave,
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
    this.deps.showProgress('upload', request.name, 0);
    this.deps.updateControls();
    this.sendUploadStart(this.uploadState, false);
  }

  /** 连接重置：可选保留传输状态等待新会话续传，否则中断所有传输。 */
  onConnectionReset(preserveTransfer: boolean): void {
    this.uploadConfirmationPending = false;
    if (preserveTransfer) {
      const generation = this.deps.generation();
      // 新会话/新 SFTP 通道沿用同一传输状态，由 sftp_ready 后的续传流程重新协商偏移。
      if (this.uploadState) this.uploadState.generation = generation;
      if (this.downloadState) this.downloadState.generation = generation;
      if (this.folderUpload) {
        this.folderUpload.generation = generation;
        this.folderUpload.pendingMkdirp = null;
      }
      if (this.folderDownload) {
        this.folderDownload.generation = generation;
        this.folderDownload.pendingList = null;
      }
      return;
    }
    this.abort(false);
  }

  abort(updateControls: boolean): void {
    if (this.folderUpload?.pendingMkdirp) this.deps.deletePending(this.folderUpload.pendingMkdirp);
    if (this.folderDownload?.pendingList) this.deps.deletePending(this.folderDownload.pendingList);
    // 编辑器保存被中断（断开 / 取消 / 服务端拒绝）时，必须把编辑器从「正在保存」状态里放出来。
    const interrupted = this.uploadState;
    const interruptedSave = interrupted?.editorContent !== undefined;
    this.uploadState = null;
    this.downloadState = null;
    this.folderUpload = null;
    this.folderDownload = null;
    this.deps.hideProgress();
    if (interruptedSave) this.deps.abortEditorSave();
    if (updateControls) this.deps.updateControls();
  }

  /**
   * SFTP 重连成功后，把未完成的单一传输从已确认位置继续：
   * 上传由服务端半文件大小决定起点，下载从客户端已收到的字节偏移继续。
   */
  resume(): void {
    const generation = this.deps.generation();
    const upload = this.uploadState;
    if (upload) {
      upload.generation = generation;
      upload.readyForData = false;
      upload.sending = false;
      upload.pendingEnds = [];
      upload.endSent = false;
      upload.cancelSent = false;
      const uploadName = upload.displayName ?? upload.source.name;
      this.deps.showProgress('upload', uploadName, upload.source.size > 0
        ? (upload.acknowledged / upload.source.size) * 100
        : 100);
      this.deps.setStatus({
        zh: `连接已恢复，正在续传 ${uploadName}…`,
        en: `Connection restored; resuming ${uploadName}…`,
      });
      this.deps.updateProgressLanguage();
      this.sendUploadStart(upload, true);
      return;
    }
    const download = this.downloadState;
    if (download) {
      download.generation = generation;
      if (download.cancelling) {
        this.completeCancelledTransfer(download);
        return;
      }
      download.started = false;
      download.cancelSent = false;
      const folderDownload = this.folderDownload;
      const downloadName = folderDownload ? `${folderDownload.rootName}.zip` : download.name;
      const downloadPercent = folderDownload && folderDownload.totalSize > 0
        ? ((folderDownload.completedBytes + download.received) / folderDownload.totalSize) * 100
        : download.expectedSize && download.expectedSize > 0
          ? (download.received / download.expectedSize) * 100
          : 0;
      this.deps.showProgress('download', downloadName, downloadPercent);
      this.deps.setStatus({
        zh: `连接已恢复，正在续传 ${downloadName}…`,
        en: `Connection restored; resuming ${downloadName}…`,
      });
      this.deps.updateProgressLanguage();
      this.deps.send({
        type: 'sftp_download', requestId: download.requestId, path: download.path, offset: download.received,
        ...(download.expectedSize === null ? {} : { expectedSize: download.expectedSize }),
        ...(download.mtime === null ? {} : { expectedMtime: download.mtime }),
      });
      return;
    }
    const folderUpload = this.folderUpload;
    if (folderUpload) {
      folderUpload.generation = generation;
      folderUpload.pendingMkdirp = null;
      if (folderUpload.cancelling) {
        this.finishFolderUpload(true);
        return;
      }
      this.deps.showProgress('upload', folderUpload.rootName, 0);
      this.deps.setStatus({
        zh: `连接已恢复，继续准备上传目录 ${folderUpload.rootName}…`,
        en: `Connection restored; continuing folder upload ${folderUpload.rootName}…`,
      });
      this.deps.updateProgressLanguage();
      this.advanceFolderUpload();
      return;
    }
    const folderDownload = this.folderDownload;
    if (folderDownload) {
      folderDownload.generation = generation;
      folderDownload.pendingList = null;
      if (folderDownload.cancelling) {
        this.finishFolderDownload(true);
        return;
      }
      this.deps.showProgress('download', `${folderDownload.rootName}.zip`, folderDownload.totalSize > 0
        ? (folderDownload.completedBytes / folderDownload.totalSize) * 100
        : 0);
      this.deps.setStatus({
        zh: `连接已恢复，继续下载目录 ${folderDownload.rootName}…`,
        en: `Connection restored; continuing folder download ${folderDownload.rootName}…`,
      });
      this.deps.updateProgressLanguage();
      this.advanceFolderDownload();
    }
  }

  private sendUploadStart(state: UploadState, resume: boolean): void {
    const message: SftpUploadStartMessage = {
      type: 'sftp_upload_start', requestId: state.requestId, path: state.path,
      size: state.source.size, overwrite: state.overwrite, uploadId: state.uploadId,
      ...(resume ? { resume: true } : {}),
    };
    // 仅在编辑器保存时设置：undefined 表示不校验版本，null 表示用户已确认强制覆盖。
    if (state.expectedMtime !== undefined) message.expectedMtime = state.expectedMtime;
    this.deps.send(message);
  }

  private createUploadId(): string {
    return crypto.randomUUID().replaceAll('-', '');
  }

  async uploadFolder(files: File[]): Promise<void> {
    if (!this.deps.isReady() || this.hasTransfer() || this.uploadConfirmationPending) return;
    if (files.length === 0) {
      this.deps.showError(this.deps.localize({ zh: '所选目录中没有可上传的文件。', en: 'The selected folder has no files to upload.' }));
      return;
    }
    const generation = this.deps.generation();
    let rootName = '';
    let remoteBase = '';
    let totalSize = 0;
    const directoryDepths = new Map<string, number>();
    const entries: FolderUploadEntry[] = [];
    try {
      for (const file of files) {
        if (!file || typeof file.name !== 'string' || typeof file.size !== 'number' || typeof file.slice !== 'function') {
          throw new Error('Invalid folder entry');
        }
        const segments = splitWebkitRelativePath(file.webkitRelativePath || '');
        if (!rootName) {
          rootName = segments[0];
          remoteBase = joinPath(this.deps.cwd(), rootName);
        } else if (segments[0] !== rootName) {
          throw new Error('All files must belong to the same folder');
        }
        const size = numberValue(file.size);
        if (size === null || size > MAX_SFTP_UPLOAD_SIZE) {
          throw new Error(this.deps.localize({ zh: '上传文件不能超过 2 GiB。', en: 'Uploads cannot exceed 2 GiB.' }));
        }
        totalSize += size;
        if (totalSize > MAX_SFTP_UPLOAD_SIZE) {
          throw new Error(this.deps.localize({ zh: '目录上传总大小不能超过 2 GiB。', en: 'A folder upload cannot exceed 2 GiB in total.' }));
        }
        const directorySegments = segments.slice(1, -1);
        if (directorySegments.length > 64) {
          throw new Error(this.deps.localize({ zh: '目录层级超过 64 层，无法上传。', en: 'The folder tree is too deep to upload (maximum 64 levels).' }));
        }
        directoryDepths.set(remoteBase, 0);
        let parent = remoteBase;
        for (let depth = 1; depth <= directorySegments.length; depth++) {
          parent = joinPath(parent, directorySegments[depth - 1]);
          if (!directoryDepths.has(parent)) directoryDepths.set(parent, depth);
        }
        entries.push({
          file,
          relative: segments.slice(1).join('/'),
          remotePath: joinPath(parent, segments[segments.length - 1]),
          size,
        });
      }
      const entryCount = entries.length + Math.max(0, directoryDepths.size - 1);
      if (entryCount > 10_000) {
        throw new Error(this.deps.localize({ zh: '目录项超过 10000 个，拒绝上传。', en: 'The folder contains more than 10000 entries; refusing to upload.' }));
      }
    } catch (error) {
      this.deps.showError(error instanceof Error ? error.message : String(error));
      return;
    }
    if (generation !== this.deps.generation() || !this.deps.isReady() || this.hasTransfer() || !this.deps.isSocketOpen()) return;
    const directories = [...directoryDepths.entries()]
      .sort(([leftPath, leftDepth], [rightPath, rightDepth]) => leftDepth - rightDepth || (leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0))
      .map(([path]) => path);
    entries.sort((left, right) => (left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0));
    this.folderUpload = {
      generation: this.deps.generation(), rootName, remoteBase, directories, directoryIndex: 0,
      files: entries, fileIndex: 0, overwrite: false, promptingConflict: false, cancelling: false,
      pendingMkdirp: null, totalSize,
    };
    this.deps.showProgress('upload', rootName, 0);
    this.deps.setStatus({ zh: `正在准备上传目录 ${rootName}…`, en: `Preparing to upload folder ${rootName}…` });
    this.deps.updateControls();
    this.advanceFolderUpload();
  }

  private advanceFolderUpload(): void {
    const folder = this.folderUpload;
    if (!folder || folder.generation !== this.deps.generation()) return;
    if (folder.cancelling) {
      this.finishFolderUpload(true);
      return;
    }
    if (!this.deps.isReady() || !this.deps.isSocketOpen()) return;
    if (folder.promptingConflict || folder.pendingMkdirp || this.uploadState) return;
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
      this.finishFolderUpload(false);
      return;
    }
    this.startFolderFileUpload(folder, folder.files[folder.fileIndex]);
  }

  private startFolderFileUpload(folder: FolderUploadState, entry: FolderUploadEntry): void {
    if (!this.deps.isReady() || !this.deps.isSocketOpen() || this.uploadState) return;
    const requestId = this.deps.createRequest('upload', entry.remotePath);
    const displayName = `${folder.rootName}/${entry.relative}`;
    this.uploadState = {
      generation: this.deps.generation(),
      requestId,
      uploadId: this.createUploadId(),
      overwrite: folder.overwrite,
      displayName,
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
    this.deps.showProgress('upload', displayName, 0);
    this.deps.setStatus({
      zh: `正在上传目录 ${folder.rootName}（${folder.fileIndex + 1}/${folder.files.length}）：${entry.relative}`,
      en: `Uploading folder ${folder.rootName} (${folder.fileIndex + 1}/${folder.files.length}): ${entry.relative}`,
    });
    this.sendUploadStart(this.uploadState, false);
    this.deps.updateControls();
  }

  private finishFolderUpload(cancelled: boolean, notice?: LocalizedText): void {
    const folder = this.folderUpload;
    if (!folder) return;
    if (folder.pendingMkdirp) this.deps.deletePending(folder.pendingMkdirp);
    this.folderUpload = null;
    this.uploadState = null;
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

  private failFolderUpload(message: string): void {
    const folder = this.folderUpload;
    if (folder?.pendingMkdirp) this.deps.deletePending(folder.pendingMkdirp);
    this.abort(true);
    this.deps.showError(message);
  }

  private async handleFolderUploadConflict(message: JsonRecord): Promise<void> {
    const folder = this.folderUpload;
    if (!folder || folder.generation !== this.deps.generation()) return;
    const detail = typeof message.message === 'string' ? message.message : '';
    if (!/destination file already exists/i.test(detail) || folder.overwrite || folder.promptingConflict) {
      this.failFolderUpload(detail || this.deps.localize({ zh: '上传目录失败。', en: 'The folder upload failed.' }));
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
    if (this.folderUpload !== folder) return;
    folder.promptingConflict = false;
    if (folder.cancelling) {
      this.finishFolderUpload(true);
      return;
    }
    if (!overwrite) {
      this.finishFolderUpload(true, {
        zh: `已取消上传目录 ${folder.rootName}：远端存在同名文件。`,
        en: `Upload of folder ${folder.rootName} cancelled: a remote file already exists.`,
      });
      return;
    }
    folder.overwrite = true;
    this.advanceFolderUpload();
  }

  handleFolderMkdirpResult(message: JsonRecord): boolean {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const folder = this.folderUpload;
    if (!folder || folder.pendingMkdirp !== requestId) return false;
    if (requestId) this.deps.deletePending(requestId);
    folder.pendingMkdirp = null;
    folder.directoryIndex++;
    this.advanceFolderUpload();
    return true;
  }

  private downloadFolder(entry: SFTPEntry): void {
    if (!this.deps.isReady() || !this.deps.isSocketOpen() || this.hasTransfer()) return;
    let rootName: string;
    let remoteRoot: string;
    try {
      rootName = validateName(entry.name);
      remoteRoot = joinPath(this.deps.cwd(), rootName);
    } catch {
      this.deps.showError(this.deps.localize({ zh: '文件夹名称无效。', en: 'The folder name is invalid.' }));
      return;
    }
    this.folderDownload = {
      generation: this.deps.generation(), rootName, zip: new ZipWriter(),
      scanQueue: [{ remotePath: remoteRoot, relative: '', depth: 0 }], pendingList: null,
      directories: [], files: [], fileIndex: 0, entryCount: 0, skipped: 0,
      totalSize: 0, completedBytes: 0, prepared: false, cancelling: false,
    };
    this.deps.showProgress('download', `${rootName}.zip`, 0);
    this.deps.setStatus({ zh: `正在扫描目录 ${rootName}…`, en: `Scanning folder ${rootName}…` });
    this.deps.updateControls();
    this.advanceFolderDownload();
  }

  private advanceFolderDownload(): void {
    const folder = this.folderDownload;
    if (!folder || folder.generation !== this.deps.generation()) return;
    if (folder.cancelling) {
      this.finishFolderDownload(true);
      return;
    }
    if (!this.deps.isReady() || !this.deps.isSocketOpen()) return;
    if (folder.pendingList || this.downloadState) return;
    if (folder.scanQueue.length > 0) {
      const item = folder.scanQueue[0];
      const requestId = this.deps.createRequest('folderList', item.remotePath);
      folder.pendingList = requestId;
      this.deps.send({ type: 'sftp_list', requestId, path: item.remotePath });
      return;
    }
    if (!folder.prepared) {
      folder.prepared = true;
      folder.directories.sort((left, right) => {
        const leftDepth = left.split('/').length;
        const rightDepth = right.split('/').length;
        return leftDepth - rightDepth || (left < right ? -1 : left > right ? 1 : 0);
      });
      folder.files.sort((left, right) => (left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0));
      folder.zip.addDirectory(`${folder.rootName}/`);
      for (const directory of folder.directories) {
        folder.zip.addDirectory(`${folder.rootName}/${directory}/`);
      }
    }
    if (folder.fileIndex >= folder.files.length) {
      this.finishFolderDownload(false);
      return;
    }
    this.startFolderFileDownload(folder, folder.files[folder.fileIndex]);
  }

  handleFolderListResult(message: JsonRecord): boolean {
    const folder = this.folderDownload;
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    if (!folder || folder.pendingList !== requestId) return false;
    if (requestId) this.deps.deletePending(requestId);
    folder.pendingList = null;
    const item = folder.scanQueue.shift();
    if (!item) return true;
    if (message.isTruncated === true) {
      this.failFolderDownload(this.deps.localize({
        zh: '远端目录项过多，目录列表被截断，无法打包下载。',
        en: 'The remote directory listing was truncated; it cannot be downloaded as a ZIP.',
      }));
      return true;
    }
    if (!Array.isArray(message.entries)) {
      this.failFolderDownload(this.deps.localize({ zh: '文件服务返回了无效目录列表。', en: 'The file service returned an invalid directory listing.' }));
      return true;
    }
    let resolvedPath: string;
    try {
      resolvedPath = normalizePath(typeof message.path === 'string' ? message.path : item.remotePath);
    } catch {
      this.failFolderDownload(this.deps.localize({ zh: '文件服务返回了无效路径。', en: 'The file service returned an invalid path.' }));
      return true;
    }
    const rawEntries = [...message.entries] as unknown[];
    rawEntries.sort((left, right) => {
      const leftName = isRecord(left) && typeof left.name === 'string' ? left.name : '';
      const rightName = isRecord(right) && typeof right.name === 'string' ? right.name : '';
      return leftName < rightName ? -1 : leftName > rightName ? 1 : 0;
    });
    for (const raw of rawEntries) {
      const parsed = parseSftpEntry(raw);
      if (!parsed || parsed.name.includes('\\')) {
        this.failFolderDownload(this.deps.localize({ zh: '远端目录包含无效的文件名，无法打包下载。', en: 'The remote directory contains an invalid filename; it cannot be downloaded as a ZIP.' }));
        return true;
      }
      folder.entryCount++;
      if (folder.entryCount > 10_000) {
        this.failFolderDownload(this.deps.localize({
          zh: '远端目录项超过 10000 个，拒绝打包下载。',
          en: 'The remote folder contains more than 10000 entries; refusing to build the ZIP.',
        }));
        return true;
      }
      const relative = item.relative ? `${item.relative}/${parsed.name}` : parsed.name;
      let remotePath: string;
      try {
        remotePath = joinPath(resolvedPath, parsed.name);
      } catch {
        this.failFolderDownload(this.deps.localize({ zh: '远端路径无效。', en: 'The remote path is invalid.' }));
        return true;
      }
      if (parsed.type === 'directory') {
        const depth = item.depth + 1;
        if (depth > 64) {
          this.failFolderDownload(this.deps.localize({ zh: '远端目录层级超过 64 层，无法打包下载。', en: 'The remote folder tree is deeper than 64 levels and cannot be downloaded as a ZIP.' }));
          return true;
        }
        folder.directories.push(relative);
        folder.scanQueue.push({ remotePath, relative, depth });
      } else if (parsed.type === 'file') {
        const rawSize = fileSizeValue(raw && isRecord(raw) ? raw.size : undefined);
        if (rawSize === null) {
          this.failFolderDownload(this.deps.localize({ zh: '远端文件大小数据异常，无法打包下载。', en: 'The remote file size is invalid; it cannot be downloaded as a ZIP.' }));
          return true;
        }
        if (sizeExceedsLimit(rawSize)) {
          this.failFolderDownload(this.deps.localize({ zh: '目录中存在超过 64 MiB 的文件，无法打包下载。', en: 'The folder contains a file larger than 64 MiB; it cannot be downloaded as a ZIP.' }));
          return true;
        }
        const size = transferSize(rawSize);
        if (size === null) {
          this.failFolderDownload(this.deps.localize({ zh: '远端文件大小数据异常，无法打包下载。', en: 'The remote file size is invalid; it cannot be downloaded as a ZIP.' }));
          return true;
        }
        folder.totalSize += size;
        if (folder.totalSize > MAX_SFTP_FILE_SIZE) {
          this.failFolderDownload(this.deps.localize({ zh: '目录下载总大小超过 64 MiB，无法打包下载。', en: 'The folder exceeds the 64 MiB download limit and cannot be downloaded as a ZIP.' }));
          return true;
        }
        const rawMtime = raw && isRecord(raw) ? raw.mtime : undefined;
        folder.files.push({ relative, remotePath, size, mtime: remoteListingMtime(rawMtime) });
      } else {
        folder.skipped++;
      }
    }
    this.deps.setStatus({
      zh: `正在扫描目录 ${folder.rootName}（${folder.directories.length} 个目录，${folder.files.length} 个文件）…`,
      en: `Scanning folder ${folder.rootName} (${folder.directories.length} folders, ${folder.files.length} files)…`,
    });
    this.deps.updateProgressLanguage();
    this.advanceFolderDownload();
    return true;
  }

  private startFolderFileDownload(folder: FolderDownloadState, entry: FolderDownloadEntry): void {
    if (!this.deps.isReady() || !this.deps.isSocketOpen() || this.downloadState) return;
    const requestId = this.deps.createRequest('download', entry.remotePath);
    this.downloadState = {
      generation: this.deps.generation(),
      requestId,
      path: entry.remotePath,
      name: `${folder.rootName}/${entry.relative}`,
      expectedSize: entry.size,
      mtime: null,
      received: 0,
      chunks: [],
      started: false,
      cancelling: false,
      cancelSent: false,
    };
    this.deps.showProgress('download', `${folder.rootName}.zip`, folder.totalSize > 0
      ? (folder.completedBytes / folder.totalSize) * 100
      : 0);
    this.deps.setStatus({
      zh: `正在下载目录 ${folder.rootName}（${folder.fileIndex + 1}/${folder.files.length}）：${entry.relative}`,
      en: `Downloading folder ${folder.rootName} (${folder.fileIndex + 1}/${folder.files.length}): ${entry.relative}`,
    });
    this.deps.updateProgressLanguage();
    this.deps.send({
      type: 'sftp_download', requestId, path: entry.remotePath,
      offset: 0, expectedSize: entry.size,
      ...(entry.mtime === null ? {} : { expectedMtime: entry.mtime }),
    });
    this.deps.updateControls();
  }

  private finishFolderDownload(cancelled: boolean): void {
    const folder = this.folderDownload;
    if (!folder) return;
    if (folder.pendingList) this.deps.deletePending(folder.pendingList);
    this.folderDownload = null;
    this.downloadState = null;
    this.deps.hideProgress();
    if (cancelled) {
      this.deps.setStatus({ zh: `已取消下载目录 ${folder.rootName}`, en: `Download of folder ${folder.rootName} cancelled` });
      this.deps.updateControls();
      return;
    }
    try {
      this.deps.saveBlob(new Blob(folder.zip.finishParts(), { type: 'application/zip' }), `${folder.rootName}.zip`);
      const copy: LocalizedText = {
        zh: `已下载目录 ${folder.rootName}（${folder.files.length} 个文件，已打包为 ZIP）`,
        en: `Downloaded folder ${folder.rootName} (${folder.files.length} files, packaged as ZIP)`,
      };
      this.deps.setStatus(copy);
      if (this.deps.hasActiveListRequest()) this.deps.setListNotice(copy);
    } catch (error) {
      this.deps.showError(error instanceof Error ? error.message : String(error));
      return;
    }
    this.deps.updateControls();
  }

  private failFolderDownload(message: string): void {
    const folder = this.folderDownload;
    const active = this.downloadState;
    if (active && active.started && !active.cancelSent && this.deps.isSocketOpen()) {
      active.cancelSent = true;
      this.deps.send({ type: 'sftp_download_cancel', requestId: active.requestId });
    }
    if (folder?.pendingList) this.deps.deletePending(folder.pendingList);
    this.abort(true);
    this.deps.showError(message);
  }

  async handleUploadReady(message: JsonRecord): Promise<void> {
    const state = this.matchUpload(message);
    if (!state || state.readyForData) return;
    const offset = numberValue(message.offset) ?? 0;
    if (offset > state.source.size) {
      // 服务端半文件大于本地来源：数据不一致，不能继续写入或提交。
      state.readyForData = true;
      this.sendUploadCancel(state);
      this.failTransfer(this.deps.localize({ zh: '远端半文件与本地文件大小不一致，无法续传。', en: 'The remote partial file does not match the local file size; the transfer cannot resume.' }));
      return;
    }
    state.readyForData = true;
    state.windowChunks = message.maxInFlightChunks === 8 ? 8 : 1;
    // 以服务端实际已落盘字节为准：断线前在途但未确认的块可能已写入，也可能完全丢失。
    state.sent = offset;
    state.acknowledged = offset;
    state.pendingEnds = [];
    state.sending = false;
    state.endSent = false;
    state.cancelSent = false;
    this.deps.showProgress('upload', state.displayName ?? state.source.name, state.source.size === 0 ? 100 : (offset / state.source.size) * 100);
    if (state.cancelling) {
      this.sendUploadCancel(state);
      return;
    }
    await this.sendNextUploadChunk(state);
  }

  async handleUploadProgress(message: JsonRecord): Promise<void> {
    const state = this.matchUpload(message);
    if (!state) return;
    const acknowledged = numberValue(message.loaded) ?? numberValue(message.transferred) ?? numberValue(message.received) ?? numberValue(message.bytes) ?? state.sent;
    // 每次确认必须对应最早的完整块，不能让部分或重复 ACK 提前释放窗口。
    if (acknowledged !== state.pendingEnds.shift()) {
      this.sendUploadCancel(state);
      this.failTransfer(this.deps.localize({ zh: '上传确认进度不匹配，传输已停止。', en: 'Upload acknowledgement mismatch; transfer stopped.' }));
      return;
    }
    state.acknowledged = acknowledged;
    this.deps.showProgress('upload', state.displayName ?? state.source.name, state.source.size === 0 ? 100 : (state.acknowledged / state.source.size) * 100);
    if (state.cancelling) {
      this.sendUploadCancel(state);
      return;
    }
    await this.sendNextUploadChunk(state);
  }

  private async sendNextUploadChunk(state: UploadState): Promise<void> {
    if (state !== this.uploadState || state.generation !== this.deps.generation() || !state.readyForData
      || state.cancelling || state.sending || state.endSent || !this.deps.isSocketOpen()) return;
    state.sending = true;
    try {
      // 只预读协商窗口内的小块；大文件不会整体进入浏览器或 Worker 内存。
      while (state.sent < state.source.size && state.pendingEnds.length < state.windowChunks) {
        const end = Math.min(state.source.size, state.sent + SFTP_UPLOAD_CHUNK_SIZE);
        const chunk = await state.source.slice(state.sent, end);
        if (state !== this.uploadState || state.generation !== this.deps.generation() || state.cancelling || !this.deps.isSocketOpen()) return;
        if (chunk.byteLength !== end - state.sent) throw new Error('Local file changed during upload');
        state.sent = end;
        state.pendingEnds.push(end);
        this.deps.sendBinary(chunk);
      }
      // 所有字节得到远端写入确认后才提交，避免把“已发送”误报为成功。
      if (state.acknowledged === state.source.size) {
        state.endSent = true;
        this.deps.updateProgressLanguage();
        this.deps.send({ type: 'sftp_upload_end', requestId: state.requestId });
      }
    } catch (error) {
      if (state === this.uploadState) {
        this.sendUploadCancel(state);
        this.failTransfer(error instanceof Error ? error.message : String(error));
      }
    } finally { state.sending = false; }
  }

  handleUploadComplete(message: JsonRecord): void {
    const state = this.matchUpload(message);
    if (!state) return;
    if (this.folderUpload && state.editorContent === undefined) {
      this.deps.deletePending(state.requestId);
      this.uploadState = null;
      this.folderUpload.fileIndex++;
      this.advanceFolderUpload();
      return;
    }
    this.deps.deletePending(state.requestId);
    this.uploadState = null;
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

  handleDownloadStart(message: JsonRecord): void {
    const state = this.matchDownload(message);
    if (!state || state.started) return;
    state.started = true;
    const size = numberValue(message.size);
    const mtime = numberValue(message.mtime);
    if (size !== null) {
      if (state.expectedSize !== null && state.expectedSize !== size) {
        this.failDownloadState(state, this.deps.localize({ zh: '远端文件大小在下载期间发生变化，无法续传。', en: 'The remote file size changed during the download; it cannot resume.' }));
        return;
      }
      state.expectedSize = size;
    }
    if (mtime !== null) {
      if (state.mtime !== null && state.mtime !== mtime) {
        this.failDownloadState(state, this.deps.localize({ zh: '远端文件在下载期间已被修改，无法续传。', en: 'The remote file changed during the download; it cannot resume.' }));
        return;
      }
      state.mtime = mtime;
    }
    if (state.expectedSize !== null && state.received > state.expectedSize) {
      this.failDownloadState(state, this.deps.localize({ zh: '下载续传位置超过文件大小。', en: 'The download resume offset exceeds the file size.' }));
      return;
    }
    if (state.cancelling) {
      this.sendDownloadCancel(state);
      return;
    }
    if (state.expectedSize !== null && state.expectedSize > MAX_SFTP_FILE_SIZE) {
      state.cancelling = true;
      this.deps.setStatus({ zh: '正在取消传输…', en: 'Cancelling transfer…' });
      this.deps.updateProgressLanguage();
      this.sendDownloadCancel(state);
    }
  }

  private failDownloadState(state: DownloadState, message: string): void {
    if (state.started && !state.cancelSent && this.deps.isSocketOpen()) {
      state.cancelSent = true;
      this.deps.send({ type: 'sftp_download_cancel', requestId: state.requestId });
    }
    this.failTransfer(message);
  }

  handleDownloadProgress(message: JsonRecord): void {
    const state = this.matchDownload(message);
    if (!state || state.cancelling) return;
    const received = numberValue(message.loaded) ?? numberValue(message.transferred) ?? numberValue(message.sent) ?? numberValue(message.bytes) ?? state.received;
    const total = numberValue(message.total) ?? numberValue(message.size) ?? state.expectedSize;
    const folder = this.folderDownload;
    if (folder && this.downloadState === state) {
      const percent = folder.totalSize > 0
        ? Math.min(100, ((folder.completedBytes + received) / folder.totalSize) * 100)
        : 0;
      this.deps.showProgress('download', `${folder.rootName}.zip`, percent);
      return;
    }
    const percent = total && total > 0 ? Math.min(100, (received / total) * 100) : 0;
    this.deps.showProgress('download', state.name, percent);
  }

  async handleBinary(data: TransferBinaryData, generation: number): Promise<void> {
    const state = this.downloadState;
    if (!state || state.generation !== generation || generation !== this.deps.generation()) return;
    let buffer: ArrayBuffer;
    if (data instanceof Blob) buffer = await data.arrayBuffer();
    else if (ArrayBuffer.isView(data)) buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    else buffer = data;
    if (state !== this.downloadState || state.generation !== this.deps.generation()) return;
    if (state.cancelling) return;
    if (state.received + buffer.byteLength > MAX_SFTP_FILE_SIZE) {
      state.cancelling = true;
      this.deps.setStatus({ zh: '正在取消传输…', en: 'Cancelling transfer…' });
      this.deps.updateProgressLanguage();
      this.sendDownloadCancel(state);
      return;
    }
    state.chunks.push(buffer);
    state.received += buffer.byteLength;
    const folder = this.folderDownload;
    if (folder && this.downloadState === state) {
      this.deps.showProgress('download', `${folder.rootName}.zip`, folder.totalSize > 0
        ? Math.min(100, ((folder.completedBytes + state.received) / folder.totalSize) * 100)
        : 0);
      return;
    }
    const total = state.expectedSize;
    this.deps.showProgress('download', state.name, total && total > 0 ? (state.received / total) * 100 : 0);
  }

  handleDownloadDone(message: JsonRecord): void {
    const state = this.matchDownload(message);
    if (!state) return;
    if (state.cancelling) {
      this.completeCancelledTransfer(state);
      return;
    }
    const doneSize = numberValue(message.size);
    const expectedSize = doneSize ?? state.expectedSize;
    if (expectedSize !== null && state.received !== expectedSize) {
      this.failTransfer(this.deps.localize({ zh: '下载未完成，文件大小不匹配。', en: 'The download is incomplete: file size mismatch.' }));
      return;
    }
    const folder = this.folderDownload;
    if (folder && this.downloadState === state) {
      const entry = folder.files[folder.fileIndex];
      if (!entry) {
        this.failFolderDownload(this.deps.localize({ zh: '目录下载状态不一致，请重新发起。', en: 'Folder download state is inconsistent; start it again.' }));
        return;
      }
      const bytes = new Uint8Array(state.received);
      let offset = 0;
      for (const chunk of state.chunks) {
        bytes.set(new Uint8Array(chunk), offset);
        offset += chunk.byteLength;
      }
      folder.zip.addFile(`${folder.rootName}/${entry.relative}`, bytes, entry.mtime);
      folder.completedBytes += state.received;
      folder.fileIndex++;
      this.deps.deletePending(state.requestId);
      this.downloadState = null;
      this.deps.showProgress('download', `${folder.rootName}.zip`, folder.totalSize > 0
        ? Math.min(100, (folder.completedBytes / folder.totalSize) * 100)
        : 100);
      this.deps.setStatus({
        zh: `正在下载目录 ${folder.rootName}（${folder.fileIndex}/${folder.files.length}）…`,
        en: `Downloading folder ${folder.rootName} (${folder.fileIndex}/${folder.files.length})…`,
      });
      this.deps.updateProgressLanguage();
      this.advanceFolderDownload();
      return;
    }
    this.deps.deletePending(state.requestId);
    this.downloadState = null;
    this.deps.saveBlob(new Blob(state.chunks), state.name);
    this.deps.hideProgress();
    this.deps.setStatus({ zh: `已下载 ${state.name}`, en: `Downloaded ${state.name}` });
    this.deps.updateControls();
  }

  /** 目录上传 / 目录下载在途请求失败时优先按对应目录流程收尾。 */
  handlePendingError(requestId: string, message: JsonRecord): boolean {
    const folderUploadPending = this.folderUpload;
    if (requestId && folderUploadPending && folderUploadPending.pendingMkdirp === requestId) {
      this.deps.deletePending(requestId);
      folderUploadPending.pendingMkdirp = null;
      const detail = typeof message.message === 'string' && message.message
        ? message.message
        : this.deps.localize({ zh: '无法创建远端目录。', en: 'Could not create the remote folder.' });
      this.failFolderUpload(detail);
      return true;
    }
    const folderDownloadPending = this.folderDownload;
    if (requestId && folderDownloadPending && folderDownloadPending.pendingList === requestId) {
      this.deps.deletePending(requestId);
      folderDownloadPending.pendingList = null;
      const detail = typeof message.message === 'string' && message.message
        ? message.message
        : this.deps.localize({ zh: '无法读取远端目录。', en: 'Could not read the remote folder.' });
      this.failFolderDownload(detail);
      return true;
    }
    return false;
  }

  /** 处理传输相关的服务端错误；返回 false 时交给调用方走普通错误提示。 */
  handleServerError(message: JsonRecord, requestId: string, serverMessage: string): boolean {
    const upload = requestId === this.uploadState?.requestId ? this.uploadState : null;
    const download = requestId === this.downloadState?.requestId ? this.downloadState : null;
    if (this.folderUpload && upload && upload.editorContent === undefined) {
      this.deps.deletePending(requestId);
      this.uploadState = null;
      if (message.conflict === true) {
        void this.handleFolderUploadConflict(message);
        return true;
      }
      this.failFolderUpload(serverMessage);
      return true;
    }
    if (this.folderDownload && download) {
      this.deps.deletePending(requestId);
      this.failFolderDownload(message.conflict === true
        ? this.deps.localize({ zh: '远端文件在目录下载期间发生变化，已停止，请重新发起。', en: 'A remote file changed during the folder download; it stopped. Start it again.' })
        : serverMessage);
      return true;
    }
    const transfer = upload ?? download;
    if (transfer) {
      this.abort(true);
      if (message.conflict === true && upload?.editorContent === undefined) {
        const detail = typeof message.message === 'string' ? message.message : '';
        this.deps.showError(/destination file already exists/i.test(detail)
          ? this.deps.localize({ zh: '远端已存在同名文件，未覆盖。', en: 'A file already exists at the destination; it was not overwritten.' })
          : this.deps.localize({
            zh: '远端文件已在传输期间被修改，传输已停止，请重新发起。',
            en: 'The remote file changed during the transfer; it stopped. Start it again.',
          }));
        return true;
      }
    }
    if (upload?.editorContent !== undefined) {
      this.deps.handleEditorSaveError(message.conflict === true, upload.autoSave === true, serverMessage);
      return true;
    }
    if (transfer) {
      this.deps.showError(serverMessage);
      return true;
    }
    return false;
  }

  handleTransferCancelled(message: JsonRecord, operation: 'upload' | 'download'): void {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const state = operation === 'upload' ? this.uploadState : this.downloadState;
    if (!state || state.requestId !== requestId || state.generation !== this.deps.generation() || !state.cancelling) return;
    this.completeCancelledTransfer(state);
  }

  private completeCancelledTransfer(state: UploadState | DownloadState): void {
    if (state !== this.uploadState && state !== this.downloadState) return;
    const cancelledFolderUpload = this.folderUpload;
    const cancelledFolderDownload = this.folderDownload;
    this.deps.deletePending(state.requestId);
    this.abort(true);
    if (cancelledFolderUpload) {
      this.deps.setStatus({ zh: `已取消上传目录 ${cancelledFolderUpload.rootName}`, en: `Upload of folder ${cancelledFolderUpload.rootName} cancelled` });
    } else if (cancelledFolderDownload) {
      this.deps.setStatus({ zh: `已取消下载目录 ${cancelledFolderDownload.rootName}`, en: `Download of folder ${cancelledFolderDownload.rootName} cancelled` });
    } else {
      this.deps.setStatus({ zh: '传输已取消', en: 'Transfer cancelled' });
    }
  }

  private requestTransferCancel(): void {
    if (this.folderUpload && !this.uploadState) {
      this.finishFolderUpload(true);
      return;
    }
    if (this.folderDownload && !this.downloadState) {
      this.finishFolderDownload(true);
      return;
    }
    const upload = this.uploadState;
    const transfer = upload ?? this.downloadState;
    if (!transfer || transfer.cancelling || upload?.endSent) return;
    transfer.cancelling = true;
    if (this.folderUpload) this.folderUpload.cancelling = true;
    if (this.folderDownload) this.folderDownload.cancelling = true;
    this.deps.setStatus({ zh: '正在取消传输…', en: 'Cancelling transfer…' });
    this.deps.updateProgressLanguage();
    if (upload) this.sendUploadCancel(upload);
    else this.sendDownloadCancel(transfer as DownloadState);
  }

  private sendUploadCancel(state: UploadState): void {
    if (state !== this.uploadState || state.cancelSent || !state.readyForData || !this.deps.isSocketOpen()) return;
    state.cancelSent = true;
    this.deps.send({ type: 'sftp_upload_cancel', requestId: state.requestId });
  }

  private sendDownloadCancel(state: DownloadState): void {
    if (state !== this.downloadState || state.cancelSent || !state.started || !this.deps.isSocketOpen()) return;
    state.cancelSent = true;
    this.deps.send({ type: 'sftp_download_cancel', requestId: state.requestId });
  }

  private matchUpload(message: JsonRecord): UploadState | null {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const state = this.uploadState;
    return state && state.requestId === requestId && state.generation === this.deps.generation() ? state : null;
  }

  private matchDownload(message: JsonRecord): DownloadState | null {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const state = this.downloadState;
    return state && state.requestId === requestId && state.generation === this.deps.generation() ? state : null;
  }

  private failTransfer(message: string): void {
    if (this.folderUpload && this.uploadState) {
      this.failFolderUpload(message);
      return;
    }
    if (this.folderDownload && this.downloadState) {
      this.failFolderDownload(message);
      return;
    }
    const requestId = this.uploadState?.requestId ?? this.downloadState?.requestId;
    if (requestId) this.deps.deletePending(requestId);
    this.abort(true);
    this.deps.showError(message);
  }
}
