import type { SftpClientMessage } from '../../../../src/shared/protocol';
import type { LocalizedText, SFTPEntry } from './model';
import type { ZipWriter } from './zip';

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

export interface DownloadState {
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

export interface FolderDownloadEntry {
  relative: string;
  remotePath: string;
  size: number;
  mtime: number | null;
}

export interface FolderDownloadState {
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

/** 上传与下载子控制器共享的协调入口，由 FileTransferController 实现。 */
export interface TransferHost {
  isBusy(): boolean;
  abort(updateControls: boolean): void;
  failTransfer(message: string): void;
}
