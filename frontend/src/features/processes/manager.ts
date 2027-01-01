import type { NetworkSample, ProcessClientMessage } from '../../../../src/shared/protocol';
import { bilingual } from '../../shared/i18n.ts';
import { isProcessSnapshot } from './model';
import { ProcessKillDialog } from './kill-dialog';
import { ProcessConnection } from './process-connection';
import { ProcessLogsPanel } from './process-logs-panel';
import { ProcessView, type ProcessManagerElements, type ProcessSortKey } from './process-view';

interface ProcessManagerOptions {
  elements: ProcessManagerElements;
  getLanguage: () => 'zh-CN' | 'en';
  onError: (message: string) => void;
  onReconnect?: (zh: string, en: string) => void;
  onToast?: (zh: string, en: string, kind: 'info' | 'error') => void;
  // Fired once per validated snapshot, even when the server didn't return a
  // network sample. The frontend uses the local clock + successive samples to
  // derive the per-interface upload / download rate; the first sample of the
  // selected interface is the baseline (rate shows zero) and the next one
  // starts drawing the sparkline.
  onNetworkSample?: (samples: NetworkSample[] | null, timestamp: number) => void;
}

export class ProcessManager {
  private readonly elements: ProcessManagerElements;
  private readonly getLanguage: () => 'zh-CN' | 'en';
  private readonly onError: (message: string) => void;
  private readonly onReconnect: ((zh: string, en: string) => void) | undefined;
  private readonly onToast: ((zh: string, en: string, kind: 'info' | 'error') => void) | undefined;
  private readonly onNetworkSample: ((samples: NetworkSample[] | null, timestamp: number) => void) | undefined;
  private readonly connection: ProcessConnection;
  private readonly killDialog: ProcessKillDialog;
  private readonly logsPanel: ProcessLogsPanel;
  private readonly view: ProcessView;

  constructor(options: ProcessManagerOptions) {
    this.elements = options.elements;
    this.getLanguage = options.getLanguage;
    this.onError = options.onError;
    this.onReconnect = options.onReconnect;
    this.onToast = options.onToast;
    this.onNetworkSample = options.onNetworkSample;
    this.connection = new ProcessConnection({
      onOpen: () => this.send({ type: 'process_start' }),
      onMessage: (serialized) => this.handleMessage(serialized),
      onError: () => this.showError('进程监控连接错误。', 'Process monitor connection error.'),
      onGiveUp: () => this.showError('进程监控已意外停止。', 'Process monitor stopped unexpectedly.'),
      onReconnectNotice: () => this.onReconnect?.('进程监控已意外停止，正在尝试自动重连…', 'Process monitor stopped unexpectedly; attempting to reconnect automatically…'),
      setStatus: (zh, en) => this.setStatus(zh, en),
    });
    this.killDialog = new ProcessKillDialog({
      elements: {
        dialog: this.elements.killDialog,
        pid: this.elements.killDialogPid,
        command: this.elements.killDialogCommand,
        result: this.elements.killDialogResult,
        confirmButton: this.elements.killConfirmButton,
      },
      getLanguage: this.getLanguage,
      canSend: () => this.connection.isOpen(),
      send: (message) => this.send(message),
      toast: (zh, en, kind) => this.bilingualToast(zh, en, kind),
      render: () => this.view.render(),
    });
    this.view = new ProcessView({
      elements: this.elements,
      getLanguage: this.getLanguage,
      isPending: (pid) => this.killDialog.isPending(pid),
    });
    this.logsPanel = new ProcessLogsPanel({
      elements: {
        dialog: this.elements.logsDialog,
        pid: this.elements.logsPid,
        command: this.elements.logsCommand,
        source: this.elements.logsSource,
        path: this.elements.logsPath,
        lines: this.elements.logsLines,
        follow: this.elements.logsFollow,
        startButton: this.elements.logsStartButton,
        pauseButton: this.elements.logsPauseButton,
        clearButton: this.elements.logsClearButton,
        stopButton: this.elements.logsStopButton,
        closeButton: this.elements.logsCloseButton,
        status: this.elements.logsStatus,
        error: this.elements.logsError,
        output: this.elements.logsOutput,
      },
      getLanguage: this.getLanguage,
      canSend: () => this.connection.isOpen(),
      send: (message) => this.send(message),
      toast: (zh, en, kind) => this.bilingualToast(zh, en, kind),
    });
    this.elements.panel.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const sortButton = target.closest<HTMLButtonElement>('[data-process-sort]');
      if (sortButton) {
        this.view.changeSort(sortButton.dataset.processSort as ProcessSortKey);
        return;
      }
      const logsButton = target.closest<HTMLButtonElement>('[data-process-logs-pid]');
      if (logsButton) {
        const pid = Number.parseInt(logsButton.dataset.processLogsPid ?? '', 10);
        if (!Number.isSafeInteger(pid) || pid <= 0) return;
        this.logsPanel.open(pid, logsButton.title || '--');
        return;
      }
      const killButton = target.closest<HTMLButtonElement>('[data-process-kill-pid]');
      if (killButton) {
        const pid = Number.parseInt(killButton.dataset.processKillPid ?? '', 10);
        if (!Number.isSafeInteger(pid) || pid <= 0) return;
        // Reuse the command text already stored on the button's title attribute (set in render()).
        // Avoids depending on the table's column order via children.item(N), which breaks when
        // columns are added or rearranged.
        const command = killButton.title || '--';
        this.killDialog.open(pid, command);
        return;
      }
      const copyCell = target.closest<HTMLTableCellElement>('[data-process-copy-value]');
      if (copyCell && this.elements.tableBody.contains(copyCell)) {
        const value = copyCell.dataset.processCopyValue ?? '';
        if (!value) return;
        void this.copyProcessValue(value, copyCell.dataset.processCopyKind as 'pid' | 'command' | undefined);
        return;
      }
    });
    // Copyable PID/command cells are keyboard-focusable (tabIndex=0); mirror the click-to-copy
    // behavior for Enter/Space so the interaction is operable without a mouse.
    this.elements.panel.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement;
      const copyCell = target.closest<HTMLTableCellElement>('[data-process-copy-value]');
      if (!copyCell || !this.elements.tableBody.contains(copyCell)) return;
      const value = copyCell.dataset.processCopyValue ?? '';
      if (!value) return;
      event.preventDefault();
      void this.copyProcessValue(value, copyCell.dataset.processCopyKind as 'pid' | 'command' | undefined);
    });
    this.view.render();
  }

  attach(url: string): void {
    this.connection.attach(url);
  }

  reset(): void {
    this.connection.reset();
    this.killDialog.reset();
    this.logsPanel.reset();
    this.view.setSnapshot(null);
  }

  setLanguage(): void {
    this.view.setLanguage();
    this.logsPanel.setLanguage();
  }

  private handleMessage(serialized: string): void {
    let message: unknown;
    try { message = JSON.parse(serialized); } catch { return; }
    if (isProcessSnapshot(message)) {
      this.view.setSnapshot(message);
      // Fire after render so the parent can update dependent UI (sparkline
      // canvas, network block visibility) using a fresh, validated sample.
      // The callback is invoked even when network is null so the frontend
      // can decide whether to hide the block on its own.
      this.onNetworkSample?.(message.metrics.network, message.timestamp);
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    const value = message as Record<string, unknown>;
    if (value.type === 'process_ready') {
      this.setStatus(bilingual('正在等待首个 top 快照…', "Waiting for the first top snapshot…"), 'Waiting for the first top snapshot…');
    } else if (value.type === 'process_error' && typeof value.message === 'string') {
      this.showError(value.message, value.message);
    } else if (value.type === 'process_kill_result') {
      this.killDialog.handleResult(value);
    } else if (this.logsPanel.handleMessage(value)) {
      return;
    }
  }

  private bilingualToast(zh: string, en: string, kind: 'info' | 'error' = 'info'): void {
    if (this.onToast) {
      this.onToast(zh, en, kind);
      return;
    }
    // Fallback for environments where the parent didn't inject a toast handler.
    const region = this.elements.toastRegion;
    if (!region) return;
    const item = document.createElement('div');
    item.className = `toast${kind === 'error' ? ' error' : ''}`;
    item.textContent = this.getLanguage() === 'zh-CN' ? zh : en;
    region.append(item);
    window.setTimeout(() => item.remove(), 4_500);
  }

  private copyProcessValue(value: string, kind: 'pid' | 'command' | undefined): void {
    const isPid = kind === 'pid' || /^\d+$/.test(value);
    void navigator.clipboard.writeText(value).then(
      () => {
        const truncated = value.length > 64 ? `${value.slice(0, 64)}…` : value;
        const displayZh = isPid ? `已复制 PID ${value}` : `已复制命令：${truncated}`;
        const displayEn = isPid ? `Copied PID ${value}` : `Copied command: ${truncated}`;
        this.bilingualToast(displayZh, displayEn, 'info');
      },
      () => this.bilingualToast('无法访问剪贴板。', 'Could not access the clipboard.', 'error'),
    );
  }

  private send(message: ProcessClientMessage): void {
    this.connection.send(message);
  }

  private setStatus(zh: string, en: string): void {
    this.elements.status.textContent = this.getLanguage() === 'zh-CN' ? zh : en;
  }

  private showError(zh: string, en: string): void {
    const message = this.getLanguage() === 'zh-CN' ? zh : en;
    this.elements.error.textContent = message;
    this.elements.error.hidden = false;
    this.elements.empty.hidden = true;
    this.setStatus(zh, en);
    this.onError(message);
  }

}

function getElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing process manager element #${id}`);
  return element as T;
}

export function collectProcessManagerElements(): ProcessManagerElements {
  return {
    panel: getElement('process-manager-panel'),
    tableBody: getElement<HTMLTableSectionElement>('process-table-body'),
    status: getElement('process-manager-status'),
    empty: getElement('process-manager-empty'),
    error: getElement('process-manager-error'),
    updated: getElement('process-updated'),
    cpuValue: getElement('resource-cpu-value'),
    cpuProgress: getElement<HTMLProgressElement>('resource-cpu-progress'),
    cpuLoad: getElement('resource-cpu-load'),
    memoryValue: getElement('resource-memory-value'),
    memoryAmount: getElement('resource-memory-amount'),
    memoryProgress: getElement<HTMLProgressElement>('resource-memory-progress'),
    swapValue: getElement('resource-swap-value'),
    swapAmount: getElement('resource-swap-amount'),
    swapProgress: getElement<HTMLProgressElement>('resource-swap-progress'),
    killDialog: getElement<HTMLDialogElement>('process-kill-dialog'),
    killDialogPid: getElement('process-kill-target-pid'),
    killDialogCommand: getElement('process-kill-target-command'),
    killDialogResult: getElement('process-kill-result'),
    killConfirmButton: getElement<HTMLButtonElement>('confirm-process-kill'),
    killRejectButton: getElement<HTMLButtonElement>('reject-process-kill'),
    logsDialog: getElement<HTMLDialogElement>('process-logs-dialog'),
    logsPid: getElement('process-logs-pid'),
    logsCommand: getElement('process-logs-command'),
    logsSource: getElement<HTMLSelectElement>('process-logs-source'),
    logsPath: getElement<HTMLInputElement>('process-logs-path'),
    logsLines: getElement<HTMLInputElement>('process-logs-lines'),
    logsFollow: getElement<HTMLInputElement>('process-logs-follow'),
    logsStartButton: getElement<HTMLButtonElement>('process-logs-start'),
    logsPauseButton: getElement<HTMLButtonElement>('process-logs-pause'),
    logsClearButton: getElement<HTMLButtonElement>('process-logs-clear'),
    logsStopButton: getElement<HTMLButtonElement>('process-logs-stop'),
    logsCloseButton: getElement<HTMLButtonElement>('process-logs-close'),
    logsStatus: getElement('process-logs-status'),
    logsError: getElement('process-logs-error'),
    logsOutput: getElement('process-logs-output'),
    toastRegion: getElement('toast-region'),
  };
}
