import type {
  NetworkSample,
  ProcessClientMessage,
} from '../../../../src/shared/protocol';
import { isProcessSnapshot } from './model';
import { ProcessKillDialog } from './kill-dialog';
import { ProcessView, type ProcessManagerElements, type ProcessSortKey } from './process-view';

// Auto-reconnect for the process monitor after an unexpected drop.
const RECONNECT_MAX_ATTEMPTS = 3;
const RECONNECT_DELAYS: readonly number[] = [1000, 2000, 4000];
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
  // Whether the process monitor should stay connected for the current SSH session. Set false
  // when the user tears the session down (reset) so an unexpected drop is not mistaken for one.
  private wantConnection = false;
  private url: string | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempts = 0;
  private readonly killDialog: ProcessKillDialog;
  private readonly view: ProcessView;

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
      render: () => this.view.render(),
    });
    this.view = new ProcessView({
      elements: this.elements,
      getLanguage: this.getLanguage,
      isPending: (pid) => this.killDialog.isPending(pid),
    });
    this.elements.panel.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const sortButton = target.closest<HTMLButtonElement>('[data-process-sort]');
      if (sortButton) {
        this.view.changeSort(sortButton.dataset.processSort as ProcessSortKey);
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
    this.killDialog.reset();
    this.view.setSnapshot(null);
  }

  setLanguage(): void {
    this.view.setLanguage();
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
