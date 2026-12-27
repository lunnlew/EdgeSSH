import {
  validateName, joinPath, numberValue, sizeExceedsLimit, transferSize,
  type JsonRecord,
} from './model';
import type {
  DownloadState, FileTransferDeps, TransferHost,
} from './transfer-types';

/** 下载通道：交给浏览器原生 HTTP 下载，前端只跟踪请求、进度与取消。 */
export class DownloadTransfer {
  private readonly deps: FileTransferDeps;
  private readonly host: TransferHost;
  private downloadState: DownloadState | null = null;

  constructor(deps: FileTransferDeps, host: TransferHost) {
    this.deps = deps;
    this.host = host;
  }

  hasWork(): boolean {
    return this.downloadState !== null;
  }

  stateCancelling(): boolean | null {
    return this.downloadState ? this.downloadState.cancelling : null;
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
    this.startNativeDownload('file', path, entry.name, null, transferSize(entry.size));
  }

  private downloadFolder(entry: { name: string }): void {
    let rootName: string;
    let remotePath: string;
    try {
      rootName = validateName(entry.name);
      remotePath = joinPath(this.deps.cwd(), rootName);
    } catch {
      this.deps.showError(this.deps.localize({ zh: '文件夹名称无效。', en: 'The folder name is invalid.' }));
      return;
    }
    this.startNativeDownload('folder', remotePath, `${rootName}.zip`, rootName, null);
  }

  private startNativeDownload(
    kind: 'file' | 'folder',
    path: string,
    name: string,
    folderRoot: string | null,
    expectedSize: number | null,
  ): void {
    const requestId = this.deps.createRequest('download', path);
    const url = this.deps.downloadUrl(kind, path, requestId);
    if (!url) {
      this.deps.deletePending(requestId);
      this.deps.showError(this.deps.localize({ zh: '无法生成下载地址。', en: 'Could not create the download address.' }));
      return;
    }
    this.downloadState = {
      generation: this.deps.generation(),
      requestId,
      path,
      name,
      folderRoot,
      expectedSize,
      started: false,
      cancelling: false,
      cancelSent: false,
    };
    this.deps.showProgress('download', name, 0);
    this.deps.openDownload(url);
    this.deps.updateControls();
  }

  abort(): void {
    this.downloadState = null;
  }

  handleDownloadStart(message: JsonRecord): void {
    const state = this.matchDownload(message);
    if (!state || state.started) return;
    state.started = true;
    const size = numberValue(message.size);
    if (size !== null) state.expectedSize = size;
    if (state.cancelling) this.sendDownloadCancel(state);
  }

  handleDownloadProgress(message: JsonRecord): void {
    const state = this.matchDownload(message);
    if (!state || state.cancelling) return;
    const loaded = numberValue(message.loaded) ?? numberValue(message.transferred)
      ?? numberValue(message.sent) ?? numberValue(message.bytes) ?? 0;
    const total = numberValue(message.total) ?? numberValue(message.size) ?? state.expectedSize;
    this.deps.showProgress('download', state.name, total && total > 0 ? Math.min(100, (loaded / total) * 100) : 0);
  }

  handleDownloadDone(message: JsonRecord): void {
    const state = this.matchDownload(message);
    if (!state) return;
    if (state.cancelling) {
      this.completeCancelledDownload(state);
      return;
    }
    const folderRoot = state.folderRoot;
    const name = state.name;
    this.deps.deletePending(state.requestId);
    this.host.abort(true);
    this.deps.setStatus(folderRoot
      ? { zh: `已下载目录 ${folderRoot}（已打包为 ZIP）`, en: `Downloaded folder ${folderRoot} (packaged as ZIP)` }
      : { zh: `已下载 ${name}`, en: `Downloaded ${name}` });
  }

  /** 处理下载相关的服务端错误；返回 false 表示不属于下载请求。 */
  handleServerError(_message: JsonRecord, requestId: string, serverMessage: string): boolean {
    if (requestId !== this.downloadState?.requestId) return false;
    this.host.abort(true);
    this.deps.showError(serverMessage);
    return true;
  }

  handleTransferCancelled(message: JsonRecord): void {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const state = this.downloadState;
    if (!state || state.requestId !== requestId || state.generation !== this.deps.generation()) return;
    this.completeCancelledDownload(state);
  }

  requestCancel(): boolean {
    const state = this.downloadState;
    if (!state) return false;
    if (state.cancelling) return true;
    state.cancelling = true;
    this.deps.setStatus({ zh: '正在取消传输…', en: 'Cancelling transfer…' });
    this.deps.updateProgressLanguage();
    this.sendDownloadCancel(state);
    return true;
  }

  private completeCancelledDownload(state: DownloadState): void {
    if (state !== this.downloadState) return;
    const folderRoot = state.folderRoot;
    this.deps.deletePending(state.requestId);
    this.host.abort(true);
    if (folderRoot) {
      this.deps.setStatus({ zh: `已取消下载目录 ${folderRoot}`, en: `Download of folder ${folderRoot} cancelled` });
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
