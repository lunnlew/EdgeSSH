import { ZipWriter } from './zip';
import {
  MAX_SFTP_FILE_SIZE, normalizePath, validateName, joinPath,
  remoteListingMtime, isRecord, numberValue, fileSizeValue,
  sizeExceedsLimit, transferSize, parseSftpEntry,
  type LocalizedText, type SFTPEntry, type JsonRecord,
} from './model';
import type {
  DownloadState, FileTransferDeps, FolderDownloadEntry, FolderDownloadState,
  TransferBinaryData, TransferHost,
} from './transfer-types';

/** 下载通道：单文件下载、目录打包下载与续传。 */
export class DownloadTransfer {
  private readonly deps: FileTransferDeps;
  private readonly host: TransferHost;
  private downloadState: DownloadState | null = null;
  private folderDownload: FolderDownloadState | null = null;

  constructor(deps: FileTransferDeps, host: TransferHost) {
    this.deps = deps;
    this.host = host;
  }

  hasWork(): boolean {
    return this.downloadState !== null || this.folderDownload !== null;
  }

  stateCancelling(): boolean | null {
    return this.downloadState ? this.downloadState.cancelling : null;
  }

  folderCancelling(): boolean {
    return Boolean(this.folderDownload?.cancelling);
  }

  requestId(): string | null {
    return this.downloadState?.requestId ?? null;
  }

  downloadSelected(): void {
    const entry = this.deps.selectedEntry();
    if (!this.deps.isReady() || !entry || this.host.isBusy()) return;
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

  /** 连接重置：可选保留下载状态等待新会话续传，否则只清理状态（由调用方统一收尾）。 */
  onConnectionReset(preserveTransfer: boolean): void {
    if (!preserveTransfer) return;
    const generation = this.deps.generation();
    if (this.downloadState) this.downloadState.generation = generation;
    if (this.folderDownload) {
      this.folderDownload.generation = generation;
      this.folderDownload.pendingList = null;
    }
  }

  abort(): void {
    if (this.folderDownload?.pendingList) this.deps.deletePending(this.folderDownload.pendingList);
    this.downloadState = null;
    this.folderDownload = null;
  }

  resumeSingle(): boolean {
    const download = this.downloadState;
    if (!download) return false;
    download.generation = this.deps.generation();
    if (download.cancelling) {
      this.completeCancelledDownload(download);
      return true;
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
    return true;
  }

  resumeFolder(): boolean {
    const folderDownload = this.folderDownload;
    if (!folderDownload) return false;
    folderDownload.generation = this.deps.generation();
    folderDownload.pendingList = null;
    if (folderDownload.cancelling) {
      this.finishFolderDownload(true);
      return true;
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
    return true;
  }

  private downloadFolder(entry: SFTPEntry): void {
    if (!this.deps.isReady() || !this.deps.isSocketOpen() || this.host.isBusy()) return;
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
    const active = this.downloadState;
    if (active && active.started && !active.cancelSent && this.deps.isSocketOpen()) {
      active.cancelSent = true;
      this.deps.send({ type: 'sftp_download_cancel', requestId: active.requestId });
    }
    this.host.abort(true);
    this.deps.showError(message);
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
    this.host.failTransfer(message);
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
      this.completeCancelledDownload(state);
      return;
    }
    const doneSize = numberValue(message.size);
    const expectedSize = doneSize ?? state.expectedSize;
    if (expectedSize !== null && state.received !== expectedSize) {
      this.host.failTransfer(this.deps.localize({ zh: '下载未完成，文件大小不匹配。', en: 'The download is incomplete: file size mismatch.' }));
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

  /** 目录下载在途列表请求失败时按下载流程收尾。 */
  handlePendingError(requestId: string, message: JsonRecord): boolean {
    const folderDownloadPending = this.folderDownload;
    if (!requestId || !folderDownloadPending || folderDownloadPending.pendingList !== requestId) return false;
    this.deps.deletePending(requestId);
    folderDownloadPending.pendingList = null;
    const detail = typeof message.message === 'string' && message.message
      ? message.message
      : this.deps.localize({ zh: '无法读取远端目录。', en: 'Could not read the remote folder.' });
    this.failFolderDownload(detail);
    return true;
  }

  /** 处理下载相关的服务端错误；返回 false 表示不属于下载请求。 */
  handleServerError(message: JsonRecord, requestId: string, serverMessage: string): boolean {
    const download = requestId === this.downloadState?.requestId ? this.downloadState : null;
    if (!download) return false;
    if (this.folderDownload) {
      this.deps.deletePending(requestId);
      this.failFolderDownload(message.conflict === true
        ? this.deps.localize({ zh: '远端文件在目录下载期间发生变化，已停止，请重新发起。', en: 'A remote file changed during the folder download; it stopped. Start it again.' })
        : serverMessage);
      return true;
    }
    this.host.abort(true);
    if (message.conflict === true) {
      const detail = typeof message.message === 'string' ? message.message : '';
      this.deps.showError(/destination file already exists/i.test(detail)
        ? this.deps.localize({ zh: '远端已存在同名文件，未覆盖。', en: 'A file already exists at the destination; it was not overwritten.' })
        : this.deps.localize({
          zh: '远端文件已在传输期间被修改，传输已停止，请重新发起。',
          en: 'The remote file changed during the transfer; it stopped. Start it again.',
        }));
      return true;
    }
    this.deps.showError(serverMessage);
    return true;
  }

  handleTransferCancelled(message: JsonRecord): void {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const state = this.downloadState;
    if (!state || state.requestId !== requestId || state.generation !== this.deps.generation() || !state.cancelling) return;
    this.completeCancelledDownload(state);
  }

  failFolderTransfer(message: string): boolean {
    if (!this.folderDownload || !this.downloadState) return false;
    this.failFolderDownload(message);
    return true;
  }

  requestCancel(): boolean {
    if (this.folderDownload && !this.downloadState) {
      this.finishFolderDownload(true);
      return true;
    }
    const download = this.downloadState;
    if (!download) return false;
    if (download.cancelling) return true;
    download.cancelling = true;
    if (this.folderDownload) this.folderDownload.cancelling = true;
    this.deps.setStatus({ zh: '正在取消传输…', en: 'Cancelling transfer…' });
    this.deps.updateProgressLanguage();
    this.sendDownloadCancel(download);
    return true;
  }

  private completeCancelledDownload(state: DownloadState): void {
    if (state !== this.downloadState) return;
    const cancelledFolderDownload = this.folderDownload;
    this.deps.deletePending(state.requestId);
    this.host.abort(true);
    if (cancelledFolderDownload) {
      this.deps.setStatus({ zh: `已取消下载目录 ${cancelledFolderDownload.rootName}`, en: `Download of folder ${cancelledFolderDownload.rootName} cancelled` });
    } else {
      this.deps.setStatus({ zh: '传输已取消', en: 'Transfer cancelled' });
    }
  }

  private sendDownloadCancel(state: DownloadState): void {
    if (state !== this.downloadState || state.cancelSent || !state.started || !this.deps.isSocketOpen()) return;
    state.cancelSent = true;
    this.deps.send({ type: 'sftp_download_cancel', requestId: state.requestId });
  }

  private matchDownload(message: JsonRecord): DownloadState | null {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const state = this.downloadState;
    return state && state.requestId === requestId && state.generation === this.deps.generation() ? state : null;
  }
}
