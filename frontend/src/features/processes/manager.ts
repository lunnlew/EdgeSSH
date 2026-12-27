import type {
  NetworkSample,
  ProcessClientMessage,
  ProcessEntry,
  ProcessKillResultMessage,
  ProcessSnapshotMessage,
  ResourceUsage,
} from '../../../../src/shared/protocol';
import {
  formatBytes, formatPercent, isProcessSnapshot, processTimeSeconds, usageColor,
} from './model';
import { ProcessKillDialog } from './kill-dialog';

// Auto-reconnect for the process monitor after an unexpected drop.
const RECONNECT_MAX_ATTEMPTS = 3;
const RECONNECT_DELAYS: readonly number[] = [1000, 2000, 4000];
export interface ProcessManagerElements {
  panel: HTMLElement;
  tableBody: HTMLTableSectionElement;
  status: HTMLElement;
  empty: HTMLElement;
  error: HTMLElement;
  updated: HTMLElement;
  cpuValue: HTMLElement;
  cpuProgress: HTMLProgressElement;
  cpuLoad: HTMLElement;
  memoryValue: HTMLElement;
  memoryAmount: HTMLElement;
  memoryProgress: HTMLProgressElement;
  swapValue: HTMLElement;
  swapAmount: HTMLElement;
  swapProgress: HTMLProgressElement;
  killDialog: HTMLDialogElement;
  killDialogPid: HTMLElement;
  killDialogCommand: HTMLElement;
  killDialogResult: HTMLElement;
  killConfirmButton: HTMLButtonElement;
  killRejectButton: HTMLButtonElement;
  toastRegion: HTMLElement;
}

type ProcessSortKey = 'pid' | 'user' | 'memoryBytes' | 'memoryPercent' | 'cpuPercent' | 'state' | 'time' | 'command';
type SortDirection = 'ascending' | 'descending';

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
  private socket: WebSocket | null = null;
  private generation = 0;
  private snapshot: ProcessSnapshotMessage | null = null;
  private sortKey: ProcessSortKey = 'cpuPercent';
  private sortDirection: SortDirection = 'descending';
  private readonly progressAnimations = new Map<HTMLProgressElement, number>();
  // Whether the process monitor should stay connected for the current SSH session. Set false
  // when the user tears the session down (reset) so an unexpected drop is not mistaken for one.
  private wantConnection = false;
  private url: string | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempts = 0;
  private readonly killDialog: ProcessKillDialog;

  constructor(options: ProcessManagerOptions) {
    this.elements = options.elements;
    this.getLanguage = options.getLanguage;
    this.onError = options.onError;
    this.onReconnect = options.onReconnect;
    this.onToast = options.onToast;
    this.onNetworkSample = options.onNetworkSample;
    this.killDialog = new ProcessKillDialog({
      elements: {
        dialog: this.elements.killDialog,
        pid: this.elements.killDialogPid,
        command: this.elements.killDialogCommand,
        result: this.elements.killDialogResult,
        confirmButton: this.elements.killConfirmButton,
      },
      getLanguage: this.getLanguage,
      canSend: () => this.socket?.readyState === WebSocket.OPEN,
      send: (message) => this.send(message),
      toast: (zh, en, kind) => this.bilingualToast(zh, en, kind),
      render: () => this.render(),
    });
    this.elements.panel.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const sortButton = target.closest<HTMLButtonElement>('[data-process-sort]');
      if (sortButton) {
        this.changeSort(sortButton.dataset.processSort as ProcessSortKey);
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
    this.render();
  }

  attach(url: string): void {
    this.wantConnection = true;
    this.url = url;
    this.reconnectAttempts = 0;
    this.resetSocket();
    const target = new URL(url, window.location.href);
    if (target.origin !== window.location.origin || target.pathname !== '/api/processes') {
      throw new Error('Process WebSocket must use the current origin');
    }
    target.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const generation = ++this.generation;
    const socket = new WebSocket(target);
    this.socket = socket;
    this.setStatus('正在启动进程监控…', 'Starting process monitor…');
    socket.addEventListener('open', () => {
      if (!this.isCurrent(socket, generation)) return;
      if (this.reconnectAttempts > 0) {
        console.log(
          `[WS-Reconnect] ${new Date().toISOString()} | Process | reconnect_success | attempt=${this.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS}`,
        );
      }
      this.reconnectAttempts = 0;
      this.send({ type: 'process_start' });
    });
    socket.addEventListener('message', (event) => {
      if (!this.isCurrent(socket, generation) || typeof event.data !== 'string') return;
      this.handleMessage(event.data);
    });
    socket.addEventListener('error', () => {
      if (!this.isCurrent(socket, generation)) return;
      this.showError('进程监控连接错误。', 'Process monitor connection error.');
    });
    socket.addEventListener('close', (event) => {
      if (!this.isCurrent(socket, generation)) return;
      console.log(
        `[WS-Reconnect] ${new Date().toISOString()} | Process | disconnect | code=${event.code} | reason="${event.reason}"`,
      );
      this.socket = null;
      if (event.code !== 1000 && event.code !== 1005) {
        // Unexpected drop. Auto-reconnect unless the user intentionally tore the session down.
        if (this.wantConnection) {
          this.scheduleReconnect();
        } else {
          this.showError('进程监控已意外停止。', 'Process monitor stopped unexpectedly.');
        }
      }
    });
  }

  reset(): void {
    this.wantConnection = false;
    this.clearReconnectTimer();
    this.resetSocket();
    this.snapshot = null;
    this.killDialog.reset();
    this.render();
  }

  setLanguage(): void {
    this.updateSortHeaders();
    this.render();
  }

  private changeSort(key: ProcessSortKey): void {
    if (this.sortKey === key) {
      this.sortDirection = this.sortDirection === 'ascending' ? 'descending' : 'ascending';
    } else {
      this.sortKey = key;
      this.sortDirection = key === 'user' || key === 'state' || key === 'command' ? 'ascending' : 'descending';
    }
    this.updateSortHeaders();
    this.render();
  }

  private updateSortHeaders(): void {
    for (const button of this.elements.panel.querySelectorAll<HTMLButtonElement>('[data-process-sort]')) {
      const key = button.dataset.processSort as ProcessSortKey;
      const header = button.closest<HTMLTableCellElement>('th');
      const active = key === this.sortKey;
      header?.setAttribute('aria-sort', active ? this.sortDirection : 'none');
      const label = button.dataset[this.getLanguage() === 'zh-CN' ? 'i18nZh' : 'i18nEn'] ?? button.textContent ?? '';
      button.setAttribute('aria-label', active
        ? this.getLanguage() === 'zh-CN'
          ? `${label}，当前${this.sortDirection === 'ascending' ? '升序' : '降序'}，点击切换排序`
          : `${label}, currently ${this.sortDirection}; activate to reverse`
        : this.getLanguage() === 'zh-CN'
          ? `按 ${label} 排序`
          : `Sort by ${label}`);
    }
  }

  private sortedProcesses(processes: ProcessEntry[]): ProcessEntry[] {
    const key = this.sortKey;
    const direction = this.sortDirection === 'ascending' ? 1 : -1;
    const value = (process: ProcessEntry): string | number | null => {
      if (key === 'time') return processTimeSeconds(process.time);
      return process[key];
    };
    return processes.map((process, index) => ({ process, index })).sort((left, right) => {
      const a = value(left.process);
      const b = value(right.process);
      if (a === null && b === null) return left.index - right.index;
      if (a === null) return 1;
      if (b === null) return -1;
      const compared = typeof a === 'number' && typeof b === 'number'
        ? a - b
        : String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
      return compared === 0 ? left.index - right.index : compared * direction;
    }).map(({ process }) => process);
  }

  private handleMessage(serialized: string): void {
    let message: unknown;
    try { message = JSON.parse(serialized); } catch { return; }
    if (isProcessSnapshot(message)) {
      this.snapshot = message;
      this.render();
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
      this.setStatus('正在等待首个 top 快照…', 'Waiting for the first top snapshot…');
    } else if (value.type === 'process_error' && typeof value.message === 'string') {
      this.showError(value.message, value.message);
    } else if (value.type === 'process_kill_result') {
      this.killDialog.handleResult(value);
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
        const display = isPid ? `已复制 PID ${value}` : `已复制命令：${truncated}`;
        const displayEn = isPid ? `Copied PID ${value}` : `Copied command: ${truncated}`;
        this.bilingualToast(display, displayEn, 'info');
      },
      () => this.bilingualToast('无法访问剪贴板。', 'Could not access the clipboard.', 'error'),
    );
  }

  private render(): void {
    const snapshot = this.snapshot;
    if (!snapshot) {
      this.elements.tableBody.replaceChildren();
      this.elements.empty.hidden = true;
      this.elements.error.hidden = true;
      this.elements.updated.textContent = '--';
      this.resetMetric(this.elements.cpuValue, this.elements.cpuProgress);
      this.elements.cpuLoad.textContent = '-- / -- / --';
      this.resetUsage(this.elements.memoryValue, this.elements.memoryAmount, this.elements.memoryProgress);
      this.resetUsage(this.elements.swapValue, this.elements.swapAmount, this.elements.swapProgress);
      this.setStatus('连接 SSH 后即可查看实时进程', 'Connect to SSH to view live processes');
      return;
    }

    const fragment = document.createDocumentFragment();
    const language = this.getLanguage();
    const killLabelZh = '结束进程';
    const killLabelEn = 'Terminate process';
    for (const process of this.sortedProcesses(snapshot.processes)) {
      const row = document.createElement('tr');
      const values = [
        String(process.pid),
        process.user || '--',
        formatBytes(process.memoryBytes),
        formatPercent(process.memoryPercent),
        formatPercent(process.cpuPercent),
        process.state || '--',
        process.time || '--',
        process.command || '--',
      ];
      values.forEach((value, index) => {
        const cell = document.createElement('td');
        cell.textContent = value;
        const isCopyable = index === 0 || index === 7;
        if (isCopyable) {
          cell.className = 'process-copyable';
          cell.tabIndex = 0;
          cell.dataset.processCopyValue = value;
          cell.dataset.processCopyKind = index === 0 ? 'pid' : 'command';
          cell.title = `${value} — 点击复制 / Click to copy`;
          cell.setAttribute('aria-label', `${value} — 点击复制 / Click to copy`);
        } else if (index === values.length - 1) {
          cell.title = value;
        }
        row.append(cell);
      });
      const killCell = document.createElement('td');
      killCell.className = 'process-kill-cell';
      const killButton = document.createElement('button');
      killButton.className = 'process-kill-button';
      killButton.type = 'button';
      killButton.dataset.processKillPid = String(process.pid);
      const inFlight = this.killDialog.isPending(process.pid);
      killButton.disabled = inFlight;
      killButton.dataset.i18nZh = killLabelZh;
      killButton.dataset.i18nEn = killLabelEn;
      killButton.textContent = language === 'zh-CN' ? killLabelZh : killLabelEn;
      killButton.title = process.command || '--';
      killButton.dataset.i18nAriaLabelZh = `结束进程 ${process.pid}`;
      killButton.dataset.i18nAriaLabelEn = `Terminate process ${process.pid}`;
      killButton.setAttribute('aria-label', language === 'zh-CN'
        ? `结束进程 ${process.pid}`
        : `Terminate process ${process.pid}`);
      killCell.append(killButton);
      row.append(killCell);
      fragment.append(row);
    }
    this.elements.tableBody.replaceChildren(fragment);
    this.elements.empty.hidden = snapshot.processes.length !== 0;
    this.elements.error.hidden = true;
    const updated = new Date(snapshot.timestamp).toLocaleTimeString([], { hour12: false });
    this.elements.updated.textContent = updated;
    this.setStatus(
      `共 ${snapshot.processes.length} 个进程 · 更新于 ${updated}`,
      `${snapshot.processes.length} processes · Updated ${updated}`,
    );
    this.setMetric(this.elements.cpuValue, this.elements.cpuProgress, snapshot.metrics.cpuPercent);
    this.elements.cpuLoad.textContent = snapshot.metrics.loadAverage?.map((value) => value.toFixed(2)).join(' / ') ?? '-- / -- / --';
    this.setUsage(this.elements.memoryValue, this.elements.memoryAmount, this.elements.memoryProgress, snapshot.metrics.memory);
    this.setUsage(this.elements.swapValue, this.elements.swapAmount, this.elements.swapProgress, snapshot.metrics.swap);
  }

  private setMetric(valueElement: HTMLElement, progress: HTMLProgressElement, value: number | null): void {
    valueElement.textContent = formatPercent(value);
    if (value === null) {
      this.resetProgress(progress);
      valueElement.style.removeProperty('--usage-color');
      progress.style.removeProperty('--usage-color');
      return;
    }
    this.animateProgress(progress, Math.min(100, value));
    const color = usageColor(value);
    valueElement.style.setProperty('--usage-color', color);
    progress.style.setProperty('--usage-color', color);
  }

  private resetMetric(valueElement: HTMLElement, progress: HTMLProgressElement): void {
    valueElement.textContent = '--';
    this.resetProgress(progress);
    valueElement.style.removeProperty('--usage-color');
    progress.style.removeProperty('--usage-color');
  }

  private resetProgress(progress: HTMLProgressElement): void {
    const animation = this.progressAnimations.get(progress);
    if (animation !== undefined) cancelAnimationFrame(animation);
    this.progressAnimations.delete(progress);
    progress.value = 0;
  }

  private animateProgress(progress: HTMLProgressElement, target: number): void {
    const previousAnimation = this.progressAnimations.get(progress);
    if (previousAnimation !== undefined) cancelAnimationFrame(previousAnimation);
    const startValue = progress.value;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || Math.abs(target - startValue) < 0.1) {
      progress.value = target;
      this.progressAnimations.delete(progress);
      return;
    }
    const startedAt = performance.now();
    const duration = 520;
    const step = (now: number): void => {
      const elapsed = Math.min(1, (now - startedAt) / duration);
      const eased = 1 - ((1 - elapsed) ** 3);
      progress.value = startValue + ((target - startValue) * eased);
      if (elapsed < 1) {
        this.progressAnimations.set(progress, requestAnimationFrame(step));
      } else {
        this.progressAnimations.delete(progress);
      }
    };
    this.progressAnimations.set(progress, requestAnimationFrame(step));
  }

  private resetUsage(valueElement: HTMLElement, amountElement: HTMLElement, progress: HTMLProgressElement): void {
    this.resetMetric(valueElement, progress);
    amountElement.textContent = '--/--';
  }

  private setUsage(valueElement: HTMLElement, amountElement: HTMLElement, progress: HTMLProgressElement, usage: ResourceUsage | null): void {
    if (!usage) {
      this.resetUsage(valueElement, amountElement, progress);
      return;
    }
    this.setMetric(valueElement, progress, usage.percent);
    amountElement.textContent = `${formatBytes(usage.usedBytes)}/${formatBytes(usage.totalBytes)}`;
  }

  private send(message: ProcessClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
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

  private resetSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.generation++;
    if (!socket) return;
    const stop: ProcessClientMessage = { type: 'process_stop' };
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(stop));
    if (socket.readyState < WebSocket.CLOSING) socket.close(1000, 'Process monitor reset');
  }

  private scheduleReconnect(): void {
    if (!this.wantConnection || !this.url || this.reconnectTimer !== null) return;
    this.reconnectAttempts++;
    if (this.reconnectAttempts > RECONNECT_MAX_ATTEMPTS) {
      console.log(
        `[WS-Reconnect] ${new Date().toISOString()} | Process | give_up | attempt=${this.reconnectAttempts - 1}/${RECONNECT_MAX_ATTEMPTS}`,
      );
      this.reconnectAttempts = 0;
      this.showError('进程监控已意外停止。', 'Process monitor stopped unexpectedly.');
      return;
    }
    const delayIndex = this.reconnectAttempts - 1;
    const delay = delayIndex < RECONNECT_DELAYS.length
      ? RECONNECT_DELAYS[delayIndex]
      : RECONNECT_DELAYS[RECONNECT_DELAYS.length - 1];
    console.log(
      `[WS-Reconnect] ${new Date().toISOString()} | Process | reconnect_attempt | attempt=${this.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS}`,
    );
    if (this.reconnectAttempts === 1 && this.onReconnect) {
      this.onReconnect('进程监控已意外停止，正在尝试自动重连…', 'Process monitor stopped unexpectedly; attempting to reconnect automatically…');
    }
    this.setStatus('进程监控连接已断开，正在重连…', 'Process monitor disconnected; reconnecting…');
    const attempts = this.reconnectAttempts;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.wantConnection || !this.url) return;
      try {
        this.attach(this.url);
      } catch {
        console.log(
          `[WS-Reconnect] ${new Date().toISOString()} | Process | reconnect_failed | attempt=${attempts}/${RECONNECT_MAX_ATTEMPTS}`,
        );
        // attach() zeroed the counter; restore so the retry chain continues
        // where it left off instead of restarting from attempt 1.
        if (this.wantConnection) {
          this.reconnectAttempts = attempts;
        }
        this.scheduleReconnect();
        return;
      }
      // Successful attach() zeros reconnectAttempts; restore so the open
      // handler can log reconnect_success and the back-off chain continues
      // if close fires before open confirms.
      if (this.wantConnection) {
        this.reconnectAttempts = attempts;
      }
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private isCurrent(socket: WebSocket, generation: number): boolean {
    return this.socket === socket && this.generation === generation;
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
    toastRegion: getElement('toast-region'),
  };
}
