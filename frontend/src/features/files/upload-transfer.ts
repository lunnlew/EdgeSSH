import type { SftpUploadStartMessage } from '../../../../src/shared/protocol';
import type { EditorUploadRequest } from './editor-session';
import {
  MAX_SFTP_UPLOAD_SIZE, SFTP_UPLOAD_CHUNK_SIZE,
  normalizePath, joinPath, splitWebkitRelativePath, numberValue,
  type JsonRecord, type LocalizedText,
} from './model';
import type {
  FileTransferDeps, FolderUploadEntry, FolderUploadState, TransferHost, UploadState,
} from './transfer-types';

/** 上传通道：单文件上传、目录上传与编辑器保存。 */
export class UploadTransfer {
  private readonly deps: FileTransferDeps;
  private readonly host: TransferHost;
  private uploadState: UploadState | null = null;
  private folderUpload: FolderUploadState | null = null;
  private uploadConfirmationPending = false;

  constructor(deps: FileTransferDeps, host: TransferHost) {
    this.deps = deps;
    this.host = host;
  }

  hasWork(): boolean {
    return this.uploadState !== null || this.folderUpload !== null;
  }

  isUploadConfirmationPending(): boolean {
    return this.uploadConfirmationPending;
  }

  stateCancelling(): boolean | null {
    return this.uploadState ? this.uploadState.cancelling : null;
  }

  folderCancelling(): boolean {
    return Boolean(this.folderUpload?.cancelling);
  }

  isEndSent(): boolean {
    return Boolean(this.uploadState?.endSent);
  }

  requestId(): string | null {
    return this.uploadState?.requestId ?? null;
  }

  async upload(file: File, destination?: string): Promise<void> {
    if (!this.deps.isReady() || this.host.isBusy() || this.uploadConfirmationPending) return;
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
    if (generation !== this.deps.generation() || !this.deps.isReady() || this.host.isBusy() || !this.deps.isSocketOpen()) return;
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

  /** 连接重置：可选保留上传状态等待新会话续传，否则只清理状态（由调用方统一收尾）。 */
  onConnectionReset(preserveTransfer: boolean): void {
    this.uploadConfirmationPending = false;
    if (!preserveTransfer) return;
    const generation = this.deps.generation();
    // 新会话/新 SFTP 通道沿用同一传输状态，由 sftp_ready 后的续传流程重新协商偏移。
    if (this.uploadState) this.uploadState.generation = generation;
    if (this.folderUpload) {
      this.folderUpload.generation = generation;
      this.folderUpload.pendingMkdirp = null;
    }
  }

  /** 清理上传状态；返回是否中断了编辑器保存。 */
  abort(): boolean {
    if (this.folderUpload?.pendingMkdirp) this.deps.deletePending(this.folderUpload.pendingMkdirp);
    // 编辑器保存被中断（断开 / 取消 / 服务端拒绝）时，必须把编辑器从「正在保存」状态里放出来。
    const interrupted = this.uploadState;
    const interruptedSave = interrupted?.editorContent !== undefined;
    this.uploadState = null;
    this.folderUpload = null;
    return interruptedSave;
  }

  resumeSingle(): boolean {
    const upload = this.uploadState;
    if (!upload) return false;
    upload.generation = this.deps.generation();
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
    return true;
  }

  resumeFolder(): boolean {
    const folderUpload = this.folderUpload;
    if (!folderUpload) return false;
    folderUpload.generation = this.deps.generation();
    folderUpload.pendingMkdirp = null;
    if (folderUpload.cancelling) {
      this.finishFolderUpload(true);
      return true;
    }
    this.deps.showProgress('upload', folderUpload.rootName, 0);
    this.deps.setStatus({
      zh: `连接已恢复，继续准备上传目录 ${folderUpload.rootName}…`,
      en: `Connection restored; continuing folder upload ${folderUpload.rootName}…`,
    });
    this.deps.updateProgressLanguage();
    this.advanceFolderUpload();
    return true;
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
    if (!this.deps.isReady() || this.host.isBusy() || this.uploadConfirmationPending) return;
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
    if (generation !== this.deps.generation() || !this.deps.isReady() || this.host.isBusy() || !this.deps.isSocketOpen()) return;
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
    this.host.abort(true);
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

  async handleUploadReady(message: JsonRecord): Promise<void> {
    const state = this.matchUpload(message);
    if (!state || state.readyForData) return;
    const offset = numberValue(message.offset) ?? 0;
    if (offset > state.source.size) {
      // 服务端半文件大于本地来源：数据不一致，不能继续写入或提交。
      state.readyForData = true;
      this.sendUploadCancel(state);
      this.host.failTransfer(this.deps.localize({ zh: '远端半文件与本地文件大小不一致，无法续传。', en: 'The remote partial file does not match the local file size; the transfer cannot resume.' }));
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
      this.host.failTransfer(this.deps.localize({ zh: '上传确认进度不匹配，传输已停止。', en: 'Upload acknowledgement mismatch; transfer stopped.' }));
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
        this.host.failTransfer(error instanceof Error ? error.message : String(error));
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

  /** 目录上传 / 单文件上传在途请求失败时按上传流程收尾。 */
  handlePendingError(requestId: string, message: JsonRecord): boolean {
    const folderUploadPending = this.folderUpload;
    if (!requestId || !folderUploadPending || folderUploadPending.pendingMkdirp !== requestId) return false;
    this.deps.deletePending(requestId);
    folderUploadPending.pendingMkdirp = null;
    const detail = typeof message.message === 'string' && message.message
      ? message.message
      : this.deps.localize({ zh: '无法创建远端目录。', en: 'Could not create the remote folder.' });
    this.failFolderUpload(detail);
    return true;
  }

  /** 处理上传相关的服务端错误；返回 false 表示不属于上传请求。 */
  handleServerError(message: JsonRecord, requestId: string, serverMessage: string): boolean {
    const upload = requestId === this.uploadState?.requestId ? this.uploadState : null;
    if (!upload) return false;
    if (this.folderUpload && upload.editorContent === undefined) {
      this.deps.deletePending(requestId);
      this.uploadState = null;
      if (message.conflict === true) {
        void this.handleFolderUploadConflict(message);
        return true;
      }
      this.failFolderUpload(serverMessage);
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
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const state = this.uploadState;
    if (!state || state.requestId !== requestId || state.generation !== this.deps.generation() || !state.cancelling) return;
    this.completeCancelledUpload(state);
  }

  failFolderTransfer(message: string): boolean {
    if (!this.folderUpload || !this.uploadState) return false;
    this.failFolderUpload(message);
    return true;
  }

  requestCancel(): boolean {
    if (this.folderUpload && !this.uploadState) {
      this.finishFolderUpload(true);
      return true;
    }
    const upload = this.uploadState;
    if (!upload) return false;
    if (upload.cancelling || upload.endSent) return true;
    upload.cancelling = true;
    if (this.folderUpload) this.folderUpload.cancelling = true;
    this.deps.setStatus({ zh: '正在取消传输…', en: 'Cancelling transfer…' });
    this.deps.updateProgressLanguage();
    this.sendUploadCancel(upload);
    return true;
  }

  private completeCancelledUpload(state: UploadState): void {
    if (state !== this.uploadState) return;
    const cancelledFolderUpload = this.folderUpload;
    this.deps.deletePending(state.requestId);
    this.host.abort(true);
    if (cancelledFolderUpload) {
      this.deps.setStatus({ zh: `已取消上传目录 ${cancelledFolderUpload.rootName}`, en: `Upload of folder ${cancelledFolderUpload.rootName} cancelled` });
    } else {
      this.deps.setStatus({ zh: '传输已取消', en: 'Transfer cancelled' });
    }
  }

  private sendUploadCancel(state: UploadState): void {
    if (state !== this.uploadState || state.cancelSent || !state.readyForData || !this.deps.isSocketOpen()) return;
    state.cancelSent = true;
    this.deps.send({ type: 'sftp_upload_cancel', requestId: state.requestId });
  }

  private matchUpload(message: JsonRecord): UploadState | null {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const state = this.uploadState;
    return state && state.requestId === requestId && state.generation === this.deps.generation() ? state : null;
  }
}
