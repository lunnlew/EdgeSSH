import type { ProcessClientMessage, ProcessLogSource } from '../../../../src/shared/protocol';
import {
  ProcessLogsSession,
  logEndText,
  logErrorText,
  type ProcessLogsSessionOptions,
} from './logs-model';

export interface ProcessLogsPanelElements {
  dialog: HTMLDialogElement;
  pid: HTMLElement;
  command: HTMLElement;
  source: HTMLSelectElement;
  path: HTMLInputElement;
  lines: HTMLInputElement;
  follow: HTMLInputElement;
  startButton: HTMLButtonElement;
  pauseButton: HTMLButtonElement;
  clearButton: HTMLButtonElement;
  stopButton: HTMLButtonElement;
  closeButton: HTMLButtonElement;
  status: HTMLElement;
  error: HTMLElement;
  output: HTMLElement;
}

export interface ProcessLogsPanelOptions {
  elements: ProcessLogsPanelElements;
  getLanguage: () => 'zh-CN' | 'en';
  canSend: () => boolean;
  send: (message: ProcessClientMessage) => void;
  toast?: (zh: string, en: string, kind?: 'info' | 'error') => void;
}

/** 进程日志抽屉：日志控制、暂停/清空、跟随与错误提示；消息状态由 ProcessLogsSession 管理。 */
export class ProcessLogsPanel {
  private readonly options: ProcessLogsPanelOptions;
  private readonly elements: ProcessLogsPanelElements;
  private readonly session = new ProcessLogsSession();
  private activePid: number | null = null;

  constructor(options: ProcessLogsPanelOptions) {
    this.options = options;
    this.elements = options.elements;
    this.bind();
  }

  open(pid: number, command: string): void {
    this.activePid = pid;
    this.session.reset();
    this.elements.pid.textContent = String(pid);
    this.elements.command.textContent = command || '--';
    this.elements.command.title = command || '--';
    this.elements.source.value = 'auto';
    this.elements.path.value = '';
    this.elements.lines.value = '200';
    this.elements.follow.checked = true;
    const dialog = this.elements.dialog;
    if (typeof dialog.showModal === 'function') {
      if (dialog.open) dialog.close('reopen');
      dialog.showModal();
    }
    this.start();
  }

  close(): void {
    this.stopActive();
    const dialog = this.elements.dialog;
    if (dialog.open) dialog.close('close');
  }

  reset(): void {
    this.stopActive();
    this.session.reset();
    this.activePid = null;
    const dialog = this.elements.dialog;
    if (dialog.open) dialog.close('reset');
    this.render();
  }

  setLanguage(): void {
    this.updateStaticLabels();
    this.render();
  }

  handleMessage(value: Record<string, unknown>): boolean {
    if (!this.session.handleMessage(value)) return false;
    this.render();
    return true;
  }

  private bind(): void {
    const el = this.elements;
    el.startButton.addEventListener('click', () => this.start());
    el.pauseButton.addEventListener('click', () => {
      if (this.session.isPaused()) this.session.resume();
      else this.session.pause();
      this.render();
    });
    el.clearButton.addEventListener('click', () => {
      this.session.clear();
      this.render();
    });
    el.stopButton.addEventListener('click', () => {
      this.stopActive();
      this.render();
    });
    el.closeButton.addEventListener('click', () => this.close());
    el.dialog.addEventListener('close', () => {
      this.stopActive();
      this.render();
    });
  }

  private start(): void {
    const pid = this.activePid;
    if (pid === null) return;
    if (!this.options.canSend()) {
      this.toast('进程监控尚未就绪，无法发送日志请求。', 'The process monitor is not ready yet; cannot request logs.', 'error');
      return;
    }
    const source = this.elements.source.value as ProcessLogSource;
    const path = this.elements.path.value.trim();
    const lines = Number.parseInt(this.elements.lines.value, 10);
    if (source === 'file' && !path) {
      this.showError('path_not_allowed');
      return;
    }
    const options: ProcessLogsSessionOptions = {
      lines: Number.isFinite(lines) ? lines : 200,
      follow: this.elements.follow.checked,
      source,
      ...(path ? { path } : {}),
    };
    // 重新开始时先停止仍在进行的旧请求。
    const previous = this.session.stop();
    if (previous) this.options.send(previous);
    const message = this.session.begin(pid, options);
    try {
      this.options.send(message);
    } catch (error) {
      this.session.reset();
      const detail = error instanceof Error ? error.message : String(error);
      this.toast(`无法发送日志请求：${detail}`, `Could not send the log request: ${detail}`, 'error');
    }
    this.render();
  }

  private stopActive(): void {
    const message = this.session.stop();
    if (message) this.options.send(message);
  }

  private showError(code: string): void {
    this.session.reset();
    const el = this.elements.error;
    el.textContent = logErrorText(code, this.options.getLanguage());
    el.hidden = false;
    this.elements.status.textContent = '';
    this.elements.output.textContent = '';
    this.renderControls();
  }

  private render(): void {
    const language = this.options.getLanguage();
    const snapshot = this.session.snapshot();
    const el = this.elements;
    el.output.textContent = snapshot.text;
    if (snapshot.follow && !snapshot.paused) el.output.scrollTop = el.output.scrollHeight;
    el.error.hidden = snapshot.status !== 'error';
    if (snapshot.status === 'error') {
      el.error.textContent = logErrorText(snapshot.errorCode ?? 'internal', language);
    } else {
      el.error.textContent = '';
    }
    if (snapshot.status === 'starting') {
      el.status.textContent = language === 'zh-CN' ? '正在打开日志流…' : 'Opening log stream…';
    } else if (snapshot.status === 'streaming') {
      const target = snapshot.target ? ` · ${snapshot.target}` : '';
      const paused = snapshot.paused ? (language === 'zh-CN' ? ' · 已暂停' : ' · Paused') : '';
      const truncated = snapshot.truncated ? (language === 'zh-CN' ? ' · 已截断' : ' · Truncated') : '';
      el.status.textContent = language === 'zh-CN'
        ? `正在读取日志${target}${paused}${truncated}`
        : `Reading logs${target}${paused}${truncated}`;
    } else if (snapshot.status === 'ended') {
      const end = snapshot.endReason ? logEndText(snapshot.endReason, language) : '';
      const truncated = snapshot.truncated ? (language === 'zh-CN' ? ' · 已截断' : ' · Truncated') : '';
      el.status.textContent = `${end}${truncated}`;
    } else if (snapshot.status === 'idle') {
      el.status.textContent = language === 'zh-CN' ? '选择日志来源后开始读取。' : 'Choose a log source and start reading.';
    }
    this.renderControls();
  }

  private renderControls(): void {
    const language = this.options.getLanguage();
    const snapshot = this.session.snapshot();
    const el = this.elements;
    const active = snapshot.status === 'starting' || snapshot.status === 'streaming';
    el.pauseButton.disabled = !active;
    el.stopButton.disabled = !active;
    el.pauseButton.textContent = snapshot.paused
      ? (language === 'zh-CN' ? '继续' : 'Resume')
      : (language === 'zh-CN' ? '暂停' : 'Pause');
    el.startButton.textContent = language === 'zh-CN' ? '开始读取' : 'Start';
    el.clearButton.textContent = language === 'zh-CN' ? '清空' : 'Clear';
    el.stopButton.textContent = language === 'zh-CN' ? '停止' : 'Stop';
    el.closeButton.textContent = language === 'zh-CN' ? '关闭' : 'Close';
  }

  private updateStaticLabels(): void {
    // 静态标签由全局 data-i18n 机制处理；这里只刷新动态按钮与状态。
    this.renderControls();
  }

  private toast(zh: string, en: string, kind: 'info' | 'error'): void {
    this.options.toast?.(zh, en, kind);
  }
}
