import type { SftpClientMessage } from '../../../../src/shared/protocol';
import type { DownloadProgressView } from './download-queue';
import type { LocalizedText, SFTPEntry } from './model';

/** 上传来源：本地文件或编辑器里的文本内容。 */
export interface UploadSource {
  name: string;
  size: number;
  slice(start: number, end: number): Promise<ArrayBuffer>;
}

export interface UploadState {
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
  /** 本地源文件 mtime（Unix 秒）：上传完成后由服务端尽力保留到远端。 */
  sourceMtime?: number;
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

/** 浏览器原生下载状态：字节由 HTTP 响应直接写入磁盘，前端只跟踪进度与取消。 */
export interface DownloadState {
  generation: number;
  requestId: string;
  path: string;
  /** 进度与状态显示名；目录下载为 `<目录名>.zip`。 */
  name: string;
  /** 目录下载的根目录名；文件下载为 null。 */
  folderRoot: string | null;
  expectedSize: number | null;
  started: boolean;
  cancelling: boolean;
  cancelSent: boolean;
}

export interface FolderUploadEntry {
  file: File;
  relative: string;
  remotePath: string;
  size: number;
}

export interface FolderUploadState {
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

export interface FileTransferDeps {
  localize(copy: LocalizedText): string;
  confirmAction(message: string): boolean | Promise<boolean>;
  isReady(): boolean;
  isSocketOpen(): boolean;
  generation(): number;
  cwd(): string;
  hasEditorActivity(): boolean;
  selectedEntry(): SFTPEntry | null;
  selectedEntries(): SFTPEntry[];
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
  renderDownloadProgress(view: DownloadProgressView | null): void;
  downloadUrl(kind: 'file' | 'folder', path: string, requestId: string): string | null;
  openDownload(url: string, requestId: string): void;
  closeDownload(requestId: string): void;
  closeDownloads(): void;
  completeEditorSave(mtime: number | null): void;
  abortEditorSave(): void;
  handleEditorSaveError(conflict: boolean, fromAutosave: boolean, serverMessage: string): void;
}

/** 上传与下载子控制器共享的协调入口，由 FileTransferController 实现。 */
export interface TransferHost {
  isBusy(): boolean;
  /** 上传/编辑器空闲时允许把新的下载排入队列。 */
  canQueueDownload(): boolean;
  abort(updateControls: boolean): void;
  failTransfer(message: string): void;
}
