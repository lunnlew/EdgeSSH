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
}

export interface FileFeedbackDeps {
  elements: FileFeedbackElements;
  getLanguage: () => string;
  onError?: (message: string) => void;
  onStatus?: (message: string) => void;
  progressFlags: (operation: 'upload' | 'download') => { cancelling: boolean; endSent: boolean };
  clearNotice: () => void;
  updateControls: () => void;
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
  private statusCopy: LocalizedText = DISCONNECTED;
  private readonly downloadFrames = new Set<HTMLIFrameElement>();

  constructor(deps: FileFeedbackDeps) {
    this.elements = deps.elements;
    this.getLanguage = deps.getLanguage;
    this.onError = deps.onError;
    this.onStatus = deps.onStatus;
    this.progressFlags = deps.progressFlags;
    this.clearNotice = deps.clearNotice;
    this.updateControls = deps.updateControls;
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

  private closeDownloads(): void {
    for (const frame of this.downloadFrames) frame.remove();
    this.downloadFrames.clear();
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

  showProgress(operation: 'upload' | 'download', name: string, percent: number): void {
    this.elements.progress.dataset.operation = operation;
    this.elements.progress.dataset.name = name;
    this.elements.progress.hidden = false;
    this.elements.progressCancel.disabled = false;
    this.elements.progressBar.value = Math.max(0, Math.min(100, percent));
    this.updateProgressLanguage();
  }

  updateProgressLanguage(): void {
    if (this.elements.progress.hidden) return;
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
  }

  /** 让浏览器直接处理 HTTP 下载响应流，不在页面内存中保存文件内容。 */
  openDownload(url: string): void {
    this.closeDownloads();
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.src = url;
    this.downloadFrames.add(frame);
    document.body.append(frame);
  }

  localize(copy: LocalizedText): string {
    return this.isChinese() ? copy.zh : copy.en;
  }

  isChinese(): boolean {
    return this.getLanguage().toLowerCase().startsWith('zh');
  }
}
