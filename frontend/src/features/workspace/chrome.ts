import {
  EVENT_LABELS, bilingual, localize, messageTranslation, translate,
  type LocalizedMessage,
} from '../../i18n';
import { resolveConnectionPanel } from '../../ui-state';

export type WorkspaceTab = 'files' | 'processes' | 'log';

export interface WorkspaceChromeElements {
  panel: HTMLElement;
  panelToggle: HTMLButtonElement;
  panelScrim: HTMLElement;
  eventMessage: HTMLElement;
  eventLog: HTMLElement;
  toastRegion: HTMLElement;
  terminalCard: HTMLElement;
  fileManagerPanel: HTMLElement;
  fileManagerTab: HTMLButtonElement;
  processManagerPanel: HTMLElement;
  processManagerTab: HTMLButtonElement;
  eventToggle: HTMLButtonElement;
}

export interface WorkspaceChromeDependencies {
  isSessionActive(): boolean;
  invalidateHistoryPasswordLoad(): void;
  fit(send?: boolean): void;
}

/** 工作台外壳：连接面板、终端/文件/进程/日志页签、事件流与提示消息。 */
export class WorkspaceChrome {
  panelOpen = false;
  private activeTab: WorkspaceTab | null = null;
  private currentEventMessage: LocalizedMessage = { zh: 'Worker 运行时待命', en: 'Worker runtime standing by' };

  constructor(
    private readonly elements: WorkspaceChromeElements,
    private readonly deps: WorkspaceChromeDependencies,
  ) {}

toast(message: string, kind: 'info' | 'error' = 'info'): void {
  const item = document.createElement('div');
  item.className = `toast${kind === 'error' ? ' error' : ''}`;
  item.textContent = message;
  this.elements.toastRegion.append(item);
  window.setTimeout(() => item.remove(), 4_500);
}


event(message: string, category = 'session', error = false, alternate?: string): void {
  const eventTranslation = messageTranslation(message, alternate);
  this.currentEventMessage = eventTranslation;
  this.elements.eventMessage.textContent = localize(this.currentEventMessage);
  const line = document.createElement('div');
  line.className = `event-line${error ? ' error' : ''}`;
  line.dataset.category = category;
  const time = document.createElement('time');
  time.textContent = new Date().toLocaleTimeString([], { hour12: false });
  const type = document.createElement('strong');
  type.textContent = EVENT_LABELS[category] ? translate(EVENT_LABELS[category]) : bilingual('SSH 事件', category);
  const copy = document.createElement('span');
  copy.textContent = message;
  copy.dataset.messageZh = eventTranslation.zh;
  copy.dataset.messageEn = eventTranslation.en;
  line.append(time, type, copy);
  this.elements.eventLog.append(line);
  while (this.elements.eventLog.childElementCount > 100) this.elements.eventLog.firstElementChild?.remove();
  this.elements.eventLog.scrollTop = this.elements.eventLog.scrollHeight;
}


  refreshLanguage(): void {
    this.elements.eventMessage.textContent = localize(this.currentEventMessage);
    for (const line of this.elements.eventLog.querySelectorAll<HTMLElement>('.event-line')) {
      const category = line.dataset.category ?? 'session';
      const label = line.querySelector<HTMLElement>('strong');
      const copy = line.querySelector<HTMLElement>('span');
      if (label) label.textContent = EVENT_LABELS[category] ? translate(EVENT_LABELS[category]) : bilingual('SSH 事件', category);
      if (copy?.dataset.messageZh && copy.dataset.messageEn) {
        copy.textContent = bilingual(copy.dataset.messageZh, copy.dataset.messageEn);
      }
    }
  }

setPanelOpen(open: boolean): void {
  const view = resolveConnectionPanel(open);
  this.panelOpen = view.expanded;
  if (!view.expanded && (this.deps.isSessionActive())) {
    this.deps.invalidateHistoryPasswordLoad();
  }
  if (!view.expanded && this.elements.panel.contains(document.activeElement)) this.elements.panelToggle.focus();
  this.elements.panel.classList.toggle('open', view.drawerOpen);
  this.elements.panel.inert = !view.expanded;
  this.elements.panel.setAttribute('aria-hidden', String(!view.expanded));
  this.elements.panelToggle.setAttribute('aria-expanded', String(view.expanded));
  const toggleLabel = view.expanded
    ? bilingual('折叠连接面板', 'Collapse connection panel')
    : bilingual('展开连接面板', 'Expand connection panel');
  this.elements.panelToggle.setAttribute('aria-label', toggleLabel);
  this.elements.panelToggle.title = toggleLabel;
  this.elements.panelScrim.hidden = !view.scrimVisible;
  requestAnimationFrame(() => this.deps.fit(true));
}



setWorkspaceTab(tab: WorkspaceTab | null, focus = false, rovingTab = tab ?? this.activeTab ?? 'files'): void {
  const filesActive = tab === 'files';
  const processesActive = tab === 'processes';
  const logActive = tab === 'log';
  this.activeTab = tab;
  this.elements.terminalCard.classList.toggle('workspace-panel-open', tab !== null);
  this.elements.fileManagerPanel.hidden = !filesActive;
  this.elements.processManagerPanel.hidden = !processesActive;
  this.elements.eventLog.hidden = !logActive;
  this.elements.fileManagerTab.setAttribute('aria-selected', String(filesActive));
  this.elements.processManagerTab.setAttribute('aria-selected', String(processesActive));
  this.elements.eventToggle.setAttribute('aria-selected', String(logActive));
  this.elements.fileManagerTab.setAttribute('aria-expanded', String(filesActive));
  this.elements.processManagerTab.setAttribute('aria-expanded', String(processesActive));
  this.elements.eventToggle.setAttribute('aria-expanded', String(logActive));
  this.elements.fileManagerTab.tabIndex = rovingTab === 'files' ? 0 : -1;
  this.elements.processManagerTab.tabIndex = rovingTab === 'processes' ? 0 : -1;
  this.elements.eventToggle.tabIndex = rovingTab === 'log' ? 0 : -1;
  if (logActive) requestAnimationFrame(() => { this.elements.eventLog.scrollTop = this.elements.eventLog.scrollHeight; });
  if (focus) ({ files: this.elements.fileManagerTab, processes: this.elements.processManagerTab, log: this.elements.eventToggle })[rovingTab].focus();
  requestAnimationFrame(() => this.deps.fit(true));
}

toggleWorkspaceTab(tab: WorkspaceTab): void {
  this.setWorkspaceTab(this.activeTab === tab ? null : tab, false, tab);
}

handleWorkspaceTabKey(event: KeyboardEvent): void {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const tabs: WorkspaceTab[] = ['files', 'processes', 'log'];
  const current = tabs.findIndex((tab) => ({ files: this.elements.fileManagerTab, processes: this.elements.processManagerTab, log: this.elements.eventToggle })[tab] === event.currentTarget);
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? tabs.length - 1
      : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  this.setWorkspaceTab(tabs[next], true);
}

}
