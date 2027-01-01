import { isRecord, type JsonRecord } from './model';
import type { FileActionController } from './actions';
import type { FileConnectionController, FileConnectionData } from './connection-controller';
import type { FileDirectoryController } from './directory-controller';
import type { FileEditorSession } from './editor-session';
import type { FileFeedbackController } from './feedback-controller';
import type { FileBrowserController } from './list-controller';
import type { FileRequestTracker } from './request-tracker';
import type { FileTransferController } from './transfer-controller';

export interface FileMessageRouterDeps {
  connection: FileConnectionController;
  requests: FileRequestTracker;
  feedback: FileFeedbackController;
  directory: FileDirectoryController;
  browser: FileBrowserController;
  editorSession: FileEditorSession;
  transfer: FileTransferController;
  actions: FileActionController;
  onReady: (message: JsonRecord) => void;
}

/** SFTP 文本/二进制消息分发与服务端错误归类。 */
export class FileMessageRouter {
  private readonly deps: FileMessageRouterDeps;

  constructor(deps: FileMessageRouterDeps) {
    this.deps = deps;
  }

  async handle(data: FileConnectionData, generation: number): Promise<void> {
    if (generation !== this.deps.connection.generation) return;
    if (typeof data !== 'string') {
      await this.handleBinary(data, generation);
      return;
    }
    let message: JsonRecord;
    try {
      const parsed: unknown = JSON.parse(data);
      if (!isRecord(parsed)) throw new Error('Invalid SFTP response');
      message = parsed;
    } catch {
      this.deps.feedback.showError(this.deps.feedback.localize({ zh: '文件服务返回了无效响应。', en: 'The file service returned an invalid response.' }));
      return;
    }
    const type = typeof message.type === 'string' ? message.type : '';
    if (type === 'pong') return;
    if (type === 'sftp_ready') {
      this.deps.onReady(message);
      return;
    }
    if (type === 'sftp_list_result') {
      this.deps.directory.handleListResult(message);
      return;
    }
    if (type === 'sftp_search_progress') {
      this.deps.browser.handleSearchProgress(message);
      return;
    }
    if (type === 'sftp_search_result') {
      this.deps.browser.handleSearchResult(message);
      return;
    }
    if (type === 'sftp_search_cancelled') {
      this.deps.browser.handleSearchCancelled(message);
      return;
    }
    if (type === 'sftp_readlink_result') {
      this.deps.browser.handleReadlinkResult(message);
      return;
    }
    if (type === 'sftp_read_text_start' && typeof message.requestId === 'string') {
      this.deps.editorSession.startTextRead(message.requestId);
      return;
    }
    if (type === 'sftp_read_text_result') {
      await this.deps.editorSession.handleTextResult(message);
      return;
    }
    if (type === 'sftp_upload_ready') {
      await this.deps.transfer.handleUploadReady(message);
      return;
    }
    if (type === 'sftp_upload_progress') {
      await this.deps.transfer.handleUploadProgress(message);
      return;
    }
    if (type === 'sftp_upload_complete') {
      this.deps.transfer.handleUploadComplete(message);
      return;
    }
    if (type === 'sftp_download_queued') {
      this.deps.transfer.handleDownloadQueued(message);
      return;
    }
    if (type === 'sftp_download_active') {
      this.deps.transfer.handleDownloadActive(message);
      return;
    }
    if (type === 'sftp_download_start') {
      this.deps.transfer.handleDownloadStart(message);
      return;
    }
    if (type === 'sftp_download_progress') {
      this.deps.transfer.handleDownloadProgress(message);
      return;
    }
    if (type === 'sftp_download_done') {
      this.deps.transfer.handleDownloadDone(message);
      return;
    }
    if (type === 'sftp_upload_cancelled' || type === 'sftp_download_cancelled') {
      this.deps.transfer.handleTransferCancelled(message, type === 'sftp_upload_cancelled' ? 'upload' : 'download');
      return;
    }
    if (type === 'sftp_error') {
      this.handleServerError(message);
      return;
    }
    if (type === 'sftp_closed') {
      if (this.deps.transfer.hasActiveTransfers()) {
        this.deps.transfer.abort(true);
        this.deps.feedback.showError(this.deps.feedback.localize({
          zh: '文件服务已关闭，传输未能完成，请重新发起。',
          en: 'The file service closed before the transfer finished; start it again.',
        }));
      }
      this.deps.connection.close(1000, 'SFTP service closed');
      return;
    }
    if (type === 'sftp_extract_progress') {
      this.deps.actions.handleExtractProgress(message);
      return;
    }
    if (type === 'sftp_mkdirp_result') {
      if (!this.deps.transfer.handleFolderMkdirpResult(message)) this.deps.actions.handleMutationResult(message);
      return;
    }
    if (type.endsWith('_result')) this.deps.actions.handleMutationResult(message);
  }

  handleServerError(message: JsonRecord): void {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    this.deps.editorSession.discardTextRead(requestId);
    // === Tree-view fetch error: route to tree channel, never enter right-side error handling ===
    if (requestId.startsWith('tree-')) {
      this.deps.directory.rejectTreeList(message, requestId);
      return;
    }
    if (this.deps.transfer.handlePendingError(requestId, message)) return;
    const pending = requestId ? this.deps.requests.get(requestId) : undefined;
    // 打开编辑器失败不依赖 pending 是否还在（读取请求可能已被取消）。
    if (this.deps.editorSession.handleReadError(requestId, pending?.operation, message)) return;
    // 冲突后「以远端为准」的重新读取失败：保留草稿与暂停状态，只报错。
    if (this.deps.editorSession.handleReloadError(requestId, message)) return;
    if (requestId && (!pending || pending.generation !== this.deps.connection.generation)) return;
    if (requestId) this.deps.requests.delete(requestId);
    if (this.deps.directory.handleListError(requestId, pending) !== 'continue') return;
    this.deps.browser.handleSearchError(requestId);
    const fallback = this.deps.feedback.localize({ zh: '文件操作失败。', en: 'The file operation failed.' });
    const serverMessage = typeof message.message === 'string' && message.message ? message.message : fallback;
    if (this.deps.transfer.handleServerError(message, requestId, serverMessage)) return;
    this.deps.feedback.showError(serverMessage);
  }

  private async handleBinary(data: Exclude<FileConnectionData, string>, generation: number): Promise<void> {
    await this.deps.editorSession.handleBinary(data, generation);
  }
}
