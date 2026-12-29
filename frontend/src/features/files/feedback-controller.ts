import type { DownloadProgressView } from './download-queue';
import type { LocalizedText } from './model';

export interface FileFeedbackElements {
  status: HTMLElement;
  loading: HTMLElement;
  empty: HTMLElement;
  error: HTMLElement;
  progress: HTMLElement;
  progressLabel: HTMLElement;
  progressBar: HTMLProgressElement;
  progressCancel: HTMLButtonElement;
  downloadQueue: HTMLElement;
}

export interface FileFeedbackDeps {
  elements: FileFeedbackElements;
  getLanguage: () => string;
  onError?: (message: string) => void;
  onStatus?: (message: string) => void;
  progressFlags: (operation: 'upload' | 'download') => { cancelling: boolean; endSent: boolean };
  clearNotice: () => void;
  updateControls: () => void;
  cancelDownloadTask: (requestId: string) => void;
}

export const DISCONNECTED: LocalizedText = {
  zh: '连接 SSH 后即可管理文件',
  en: 'Connect to SSH to manage files',
};

export const DISCONNECTED_CHANNEL: LocalizedText = {
  zh: '文件管理连接已断开',
  en: 'File management connection lost',
};

/** 文件管理器的状态文案、错误提示、传输进度与下载保存。 */
export class FileFeedbackController {
  private readonly elements: FileFeedbackElements;
  private readonly getLanguage: () => string;
  private readonly onError?: (message: string) => void;
  private readonly onStatus?: (message: string) => void;
  private readonly progressFlags: FileFeedbackDeps['progressFlags'];
  private readonly clearNotice: () => void;
  private readonly updateControls: () => void;
  private readonly cancelDownloadTask: (requestId: string) => void;
  private statusCopy: LocalizedText = DISCONNECTED;
  private readonly downloadFrames = new Map<string, HTMLIFrameElement>();

  constructor(deps: FileFeedbackDeps) {
    this.elements = deps.elements;
    this.getLanguage = deps.getLanguage;
    this.onError = deps.onError;
    this.onStatus = deps.onStatus;
    this.progressFlags = deps.progressFlags;
    this.clearNotice = deps.clearNotice;
    this.updateControls = deps.updateControls;
    this.cancelDownloadTask = deps.cancelDownloadTask;
  }

  setStatus(copy: LocalizedText): void {
    this.updateStatusText(copy);
    this.onStatus?.(this.localize(copy));
  }

  updateStatusText(copy: LocalizedText): void {
    this.statusCopy = copy;
    this.elements.status.dataset.i18nZh = copy.zh;
    this.elements.status.dataset.i18nEn = copy.en;
    this.elements.status.textContent = this.localize(copy);
  }

  updateLanguage(): void {
    this.updateStatusText(this.statusCopy);
    this.updateProgressLanguage();
  }

  closeDownloads(): void {
    for (const frame of this.downloadFrames.values()) frame.remove();
    this.downloadFrames.clear();
  }

  closeDownload(requestId: string): void {
    const frame = this.downloadFrames.get(requestId);
    if (!frame) return;
    this.downloadFrames.delete(requestId);
    frame.remove();
  }

  showDisconnected(channelLost = false, detail?: LocalizedText): void {
    this.closeDownloads();
    this.hideProgress();
    if (channelLost) this.setStatus(detail ?? DISCONNECTED_CHANNEL);
    else this.updateStatusText(DISCONNECTED);
  }

  showError(message: string): void {
    this.clearNotice();
    this.elements.loading.hidden = true;
    this.elements.empty.hidden = true;
    this.elements.error.textContent = message;
    this.elements.error.hidden = false;
    this.updateStatusText({ zh: message, en: message });
    this.onError?.(message);
    this.updateControls();
  }

  showProgress(operation: 'upload' | 'download' | 'search', name: string, percent: number): void {
    this.elements.progress.dataset.operation = operation;
    this.elements.progress.dataset.name = name;
    this.elements.progress.hidden = false;
    this.elements.progressCancel.disabled = false;
    this.elements.progressBar.value = Math.max(0, Math.min(100, percent));
    this.updateProgressLanguage();
  }

  updateProgressLanguage(): void {
    if (this.elements.progress.hidden) return;
    if (this.elements.progress.dataset.operation === 'search') {
      this.elements.progressLabel.textContent = this.elements.progress.dataset.name ?? '';
      this.elements.progressCancel.disabled = false;
      this.elements.progressCancel.textContent = this.localize({ zh: '取消', en: 'Cancel' });
      return;
    }
    const operation = this.elements.progress.dataset.operation === 'upload' ? 'upload' : 'download';
    const { cancelling, endSent } = this.progressFlags(operation);
    const name = this.elements.progress.dataset.name ?? '';
    const verb = operation === 'upload'
      ? this.localize({ zh: '上传', en: 'Uploading' })
      : this.localize({ zh: '下载', en: 'Downloading' });
    this.elements.progressLabel.textContent = cancelling
      ? this.localize({ zh: `正在取消 ${name}…`, en: `Cancelling ${name}…` })
      : `${verb} ${name} ${Math.round(this.elements.progressBar.value)}%`;
    this.elements.progressCancel.disabled = Boolean(cancelling || endSent);
    this.elements.progressCancel.textContent = cancelling
      ? this.localize({ zh: '取消中…', en: 'Cancelling…' })
      : this.localize({ zh: '取消', en: 'Cancel' });
  }

  hideProgress(): void {
    this.elements.progress.hidden = true;
    this.elements.progressBar.value = 0;
    this.elements.progressLabel.textContent = '';
    this.elements.progressCancel.disabled = false;
    this.elements.progressCancel.textContent = this.localize({ zh: '取消', en: 'Cancel' });
    delete this.elements.progress.dataset.operation;
    delete this.elements.progress.dataset.name;
    this.elements.downloadQueue.hidden = true;
    this.elements.downloadQueue.replaceChildren();
  }

  /** 下载队列与聚合进度：进度条显示当前任务，队列面板列出每个任务的排队/取消状态。 */
  renderDownloadProgress(view: DownloadProgressView | null): void {
    if (!view) {
      this.hideProgress();
      return;
    }
    this.elements.progress.dataset.operation = 'download';
    this.elements.progress.dataset.name = view.name;
    this.elements.progress.hidden = false;
    this.elements.progressBar.value = Math.max(0, Math.min(100, view.percent));
    this.elements.progressLabel.textContent = this.localize(view.label);
    this.elements.progressCancel.disabled = !view.cancelEnabled;
    this.elements.progressCancel.textContent = view.cancelling
      ? this.localize({ zh: '取消中…', en: 'Cancelling…' })
      : this.localize({ zh: '取消', en: 'Cancel' });
    this.renderDownloadQueue(view);
  }

  private renderDownloadQueue(view: DownloadProgressView): void {
    const container = this.elements.downloadQueue;
    if (!view.showQueue) {
      container.hidden = true;
      container.replaceChildren();
      return;
    }
    container.hidden = false;
    const fragment = document.createDocumentFragment();
    for (const row of view.rows) {
      const item = document.createElement('div');
      item.className = 'file-download-queue-row';
      item.dataset.requestId = row.requestId;
      item.setAttribute('role', 'listitem');
      const name = document.createElement('span');
      name.className = 'file-download-queue-name';
      name.textContent = row.name;
      name.title = row.name;
      const status = document.createElement('span');
      status.className = 'file-download-queue-status';
      status.textContent = this.localize(row.status);
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'file-download-queue-cancel';
      cancel.textContent = row.cancelling
        ? this.localize({ zh: '取消中…', en: 'Cancelling…' })
        : this.localize({ zh: '取消', en: 'Cancel' });
      cancel.disabled = !row.canCancel;
      cancel.setAttribute('aria-label', this.localize({
        zh: `取消下载 ${row.name}`,
        en: `Cancel download ${row.name}`,
      }));
      cancel.addEventListener('click', () => this.cancelDownloadTask(row.requestId));
      item.append(name, status, cancel);
      fragment.append(item);
    }
    container.replaceChildren(fragment);
  }

  /** 让浏览器直接处理 HTTP 下载响应流，不在页面内存中保存文件内容；队列允许多个隐藏 iframe 并存。 */
  openDownload(url: string, requestId: string): void {
    const existing = this.downloadFrames.get(requestId);
    if (existing) existing.remove();
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.src = url;
    this.downloadFrames.set(requestId, frame);
    document.body.append(frame);
  }

  localize(copy: LocalizedText): string {
    return this.isChinese() ? copy.zh : copy.en;
  }

  isChinese(): boolean {
    return this.getLanguage().toLowerCase().startsWith('zh');
  }
}
