import { bilingual, localized } from '../../shared/i18n.ts';
import type {
  ProcessEntry,
  ProcessSnapshotMessage,
  ResourceUsage,
} from '../../../../src/shared/protocol';
import {
  formatBytes, formatPercent, processTimeSeconds, usageColor,
} from './model';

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
  logsDialog: HTMLDialogElement;
  logsPid: HTMLElement;
  logsCommand: HTMLElement;
  logsSource: HTMLSelectElement;
  logsPath: HTMLInputElement;
  logsLines: HTMLInputElement;
  logsFollow: HTMLInputElement;
  logsStartButton: HTMLButtonElement;
  logsPauseButton: HTMLButtonElement;
  logsClearButton: HTMLButtonElement;
  logsStopButton: HTMLButtonElement;
  logsCloseButton: HTMLButtonElement;
  logsStatus: HTMLElement;
  logsError: HTMLElement;
  logsOutput: HTMLElement;
  toastRegion: HTMLElement;
}

export type ProcessSortKey = 'pid' | 'user' | 'memoryBytes' | 'memoryPercent' | 'cpuPercent' | 'state' | 'time' | 'command';
type SortDirection = 'ascending' | 'descending';

export interface ProcessViewOptions {
  elements: ProcessManagerElements;
  getLanguage: () => 'zh-CN' | 'en';
  isPending(pid: number): boolean;
}

/** 进程表格与资源指标视图：排序、虚拟渲染与进度动画，不管理 WebSocket。 */
export class ProcessView {
  private readonly elements: ProcessManagerElements;
  private readonly getLanguage: () => 'zh-CN' | 'en';
  private readonly isPending: (pid: number) => boolean;
  private snapshot: ProcessSnapshotMessage | null = null;
  private sortKey: ProcessSortKey = 'cpuPercent';
  private sortDirection: SortDirection = 'descending';
  private readonly progressAnimations = new Map<HTMLProgressElement, number>();

  constructor(options: ProcessViewOptions) {
    this.elements = options.elements;
    this.getLanguage = options.getLanguage;
    this.isPending = options.isPending;
  }

  setLanguage(): void {
    this.updateSortHeaders();
    this.render();
  }

  setSnapshot(snapshot: ProcessSnapshotMessage | null): void {
    this.snapshot = snapshot;
    this.render();
  }

  private setStatus(zh: string, en: string): void {
    this.elements.status.textContent = this.getLanguage() === 'zh-CN' ? zh : en;
  }

  changeSort(key: ProcessSortKey): void {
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

  render(): void {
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
      this.setStatus(bilingual('连接 SSH 后即可查看实时进程', "Connect via SSH to view live processes"), 'Connect to SSH to view live processes');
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
          cell.title = bilingual(`${value} — 点击复制 / Click to copy`, `${value} — 点击复制 / Click to copy`);
          cell.setAttribute('aria-label', bilingual(`${value} — 点击复制 / Click to copy`, `${value} — 点击复制 / Click to copy`));
        } else if (index === values.length - 1) {
          cell.title = value;
        }
        row.append(cell);
      });
      const killCell = document.createElement('td');
      killCell.className = 'process-kill-cell';
      const logsButton = document.createElement('button');
      logsButton.className = 'process-logs-button';
      logsButton.type = 'button';
      logsButton.dataset.processLogsPid = String(process.pid);
      const logsLabel = localized('查看日志', 'View logs');
      logsButton.dataset.i18nZh = logsLabel.zh;
      logsButton.dataset.i18nEn = logsLabel.en;
      logsButton.textContent = language === 'zh-CN' ? logsLabel.zh : logsLabel.en;
      logsButton.title = process.command || '--';
      logsButton.setAttribute('aria-label', language === 'zh-CN'
        ? `查看进程 ${process.pid} 的日志`
        : `View logs for process ${process.pid}`);
      const killButton = document.createElement('button');
      killButton.className = 'process-kill-button';
      killButton.type = 'button';
      killButton.dataset.processKillPid = String(process.pid);
      const inFlight = this.isPending(process.pid);
      killButton.disabled = inFlight;
      killButton.dataset.i18nZh = killLabelZh;
      killButton.dataset.i18nEn = killLabelEn;
      killButton.textContent = language === 'zh-CN' ? killLabelZh : killLabelEn;
      killButton.title = process.command || '--';
      killButton.dataset.i18nAriaLabelZh = bilingual(`结束进程 ${process.pid}`, `Terminate process ${process.pid}`);
      killButton.dataset.i18nAriaLabelEn = `Terminate process ${process.pid}`;
      killButton.setAttribute('aria-label', language === 'zh-CN'
        ? `结束进程 ${process.pid}`
        : `Terminate process ${process.pid}`);
      killCell.append(logsButton, killButton);
      row.append(killCell);
      fragment.append(row);
    }
    this.elements.tableBody.replaceChildren(fragment);
    this.elements.empty.hidden = snapshot.processes.length !== 0;
    this.elements.error.hidden = true;
    const updated = new Date(snapshot.timestamp).toLocaleTimeString([], { hour12: false });
    this.elements.updated.textContent = updated;
    this.setStatus(
      bilingual(`共 ${snapshot.processes.length} 个进程 · 更新于 ${updated}`, `${snapshot.processes.length} processes · updated ${updated}`),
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
}
