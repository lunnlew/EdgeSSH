import type { CloudHost } from '../../../../src/shared/host-contracts';
import { getLanguage, bilingual } from '../../shared/i18n.ts';
import { applyLanguageAttributes } from '../../app/language';
import type { VirtualFileList } from './list';
import type { FileListView } from './list-view';
import type { FileSortKey } from './sort';
import { confirmFileTransferLeave } from './leave-confirmation';
import './page.css';

export type FileConnectionState = 'idle' | 'connecting' | 'connected' | 'disconnecting' | 'error';

export interface FilePageManager {
  setListView(view: FileListView | null): void;
  sortBy(key: FileSortKey): void;
  selectEntry(index: number, modifiers?: { toggle?: boolean; range?: boolean }): void;
  activateIndex(index: number): void;
}

interface FilePageActions {
  connect(host: CloudHost): Promise<void>;
  /** 断开前会先自动保存编辑器内容；失败时 Promise 不会抛错，只是连接保持。 */
  disconnect(): void | Promise<void>;
  openTerminal(): void;
}

const folderIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M3 9h18"/></svg>';

/** 页面只负责主机选择和布局；移动同一个面板，避免为同一 SSH 会话重复附着 SFTP。 */
export class FilePage {
  readonly root = document.createElement('main');
  private readonly dockMarker = document.createComment('shared-file-manager');
  private readonly select: HTMLSelectElement;
  private readonly connectButton: HTMLButtonElement;
  private hosts: CloudHost[] = [];
  private state: FileConnectionState = 'idle';
  private preparing = false;
  private mounted = false;
  private list: VirtualFileList | null = null;
  private listModule?: Promise<typeof import('./list')>;
  private activeTarget: { id?: string; label: string } | null = null;

  constructor(private readonly panel: HTMLElement, private readonly actions: FilePageActions, private readonly manager: FilePageManager) {
    panel.before(this.dockMarker);
    this.root.className = 'files-page';
    this.root.hidden = true;
    this.root.innerHTML = `
      <header class="files-heading">
        <div><p class="home-eyebrow">REMOTE FILES</p><h1 id="files-heading" tabindex="-1"><span data-i18n-zh="文件管理" data-i18n-en="Files">文件管理</span></h1>
          <p><span data-i18n-zh="在服务器之间切换，让每一份文件井然有序。" data-i18n-en="Move between servers and keep every file in order.">在服务器之间切换，让每一份文件井然有序。</span></p></div>
        <button class="home-button" id="files-terminal" type="button"><span data-i18n-zh="打开 SSH 终端 ↗" data-i18n-en="Open SSH terminal ↗">打开 SSH 终端 ↗</span></button>
      </header>
      <section class="files-connection" aria-label="文件管理连接" data-i18n-aria-label-zh="文件管理连接" data-i18n-aria-label-en="Files connection">
        <span class="files-host-icon">${folderIcon}</span>
        <label class="files-host-field" for="files-host"><span><span data-i18n-zh="目标主机" data-i18n-en="Target host">目标主机</span></span>
          <select id="files-host" aria-describedby="files-host-hint"><option value="" data-i18n-zh="请选择主机" data-i18n-en="Select a host">请选择主机</option></select>
        </label>
        <button id="files-connect" class="home-button primary" type="button" disabled><span data-i18n-zh="连接主机" data-i18n-en="Connect host">连接主机</span></button>
        <div class="files-connection-meta"><span id="files-connection-state" class="files-state" data-state="idle" role="status"><span data-i18n-zh="未连接" data-i18n-en="Not connected">未连接</span></span>
          <span id="files-host-hint"><span data-i18n-zh="使用已保存的 SSH 凭据安全连接" data-i18n-en="Connect securely with saved SSH credentials">使用已保存的 SSH 凭据安全连接</span></span></div>
      </section>
      <p id="files-notice" class="files-notice" role="status" hidden></p>
      <section class="files-browser" aria-label="远程文件" data-i18n-aria-label-zh="远程文件" data-i18n-aria-label-en="Remote files">
        <div class="files-browser-heading"><strong>${folderIcon}<span data-i18n-zh="远程目录" data-i18n-en="Remote directory">远程目录</span></strong><span><span data-i18n-zh="SFTP · 加密传输" data-i18n-en="SFTP · encrypted transport">SFTP · 加密传输</span></span></div>
        <div class="files-panel-slot"></div>
      </section>
      <footer class="files-footer"><span><span data-i18n-zh="双击目录进入 · 输入名称筛选当前目录 · 新建文件夹支持 a/b/c 多级路径" data-i18n-en="Double-click a folder to open it · type a name to filter the current folder · new folders support nested paths like a/b/c">双击目录进入 · 输入名称筛选当前目录 · 新建文件夹支持 a/b/c 多级路径</span></span>
        <span><span data-i18n-zh="单文件 ≤ 2 GiB · 目录 ZIP ≤ 64 MiB（更大目录用「后台打包」） · 递归操作需确认" data-i18n-en="Single file ≤ 2 GiB · folder ZIP ≤ 64 MiB (use &quot;Background pack&quot; for larger folders) · recursive actions need confirmation">单文件 ≤ 2 GiB · 目录 ZIP ≤ 64 MiB（更大目录用「后台打包」） · 递归操作需确认</span></span></footer>`;
    this.select = this.get<HTMLSelectElement>('#files-host');
    this.connectButton = this.get<HTMLButtonElement>('#files-connect');
    this.select.addEventListener('change', () => this.renderConnection());
    this.connectButton.addEventListener('click', () => void this.toggleConnection());
    this.get('#files-terminal').addEventListener('click', () => this.actions.openTerminal());
    window.addEventListener('edgessh:language-change', () => { if (!this.root.hidden) this.show(); });
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }

  /** 后台预取列表模块；虚拟列表 DOM 仍延迟到页面首次显示时再构造。 */
  preload(): void {
    void this.loadListModule().catch(() => {});
  }

  private loadListModule(): Promise<typeof import('./list')> {
    this.listModule ??= import('./list').catch((error: unknown) => {
      this.listModule = undefined;
      throw error;
    });
    return this.listModule;
  }

  show(): void {
    this.mounted = true;
    this.root.hidden = false;
    applyLanguageAttributes(getLanguage(), this.root);
    this.setHosts(this.hosts);
    this.get('.files-panel-slot').append(this.panel);
    this.panel.hidden = false;
    this.panel.setAttribute('role', 'region');
    this.panel.setAttribute('aria-labelledby', 'files-heading');
    this.get('#files-heading').focus();
    void this.mountList();
  }

  private async mountList(): Promise<void> {
    try {
      // 独立页列表按需装配，不增加总览及工作台首次打开的脚本负担。
      const { VirtualFileList } = await this.loadListModule();
      if (!this.mounted || this.list) return;
      const host = document.createElement('div');
      host.className = 'files-list';
      this.panel.querySelector('.file-table-wrap')!.prepend(host);
      this.list = new VirtualFileList(host, {
        select: (index, modifiers) => this.manager.selectEntry(index, modifiers),
        activate: (index) => this.manager.activateIndex(index),
        sort: (key) => this.manager.sortBy(key),
      });
      this.panel.querySelector<HTMLTableElement>('.file-table')!.hidden = true;
      this.manager.setListView(this.list);
    } catch {
      this.manager.setListView(null);
      this.list?.destroy();
      this.list = null;
      this.panel.querySelector<HTMLTableElement>('.file-table')!.hidden = false;
      if (this.mounted) this.setMessage(bilingual('文件列表组件加载失败，请刷新页面重试。当前仍可使用原文件表格。', "Failed to load the file list component. Refresh the page and try again; the original file table is still available."), true);
    }
  }

  hide(): void {
    if (!this.mounted) return;
    this.mounted = false;
    this.list?.destroy();
    this.list = null;
    this.panel.querySelector<HTMLTableElement>('.file-table')!.hidden = false;
    this.manager.setListView(null);
    this.root.hidden = true;
    this.dockMarker.after(this.panel);
    this.panel.setAttribute('role', 'tabpanel');
    this.panel.setAttribute('aria-labelledby', 'file-manager-tab');
    this.panel.hidden = document.getElementById('file-manager-tab')!.getAttribute('aria-selected') !== 'true';
  }

  setHosts(hosts: CloudHost[]): void {
    const selected = this.select.value;
    this.hosts = hosts;
    this.select.replaceChildren(new Option(hosts.length
      ? bilingual('请选择主机', "Select a host")
      : bilingual('暂无主机，请先在总览添加', "No hosts yet. Add one from the overview first"), ''));
    for (const host of hosts) {
      this.select.add(new Option(`${host.name} · ${host.username}@${host.host}:${host.port}`, host.id));
    }
    this.select.value = hosts.some((host) => host.id === selected) ? selected : '';
    this.selectActiveTarget();
    this.renderConnection();
  }

  setConnection(state: FileConnectionState, hostId?: string, target = ''): void {
    this.state = state;
    this.activeTarget = state === 'connecting' || state === 'connected' ? { id: hostId, label: target } : null;
    this.selectActiveTarget();
    this.renderConnection();
  }

  private selectActiveTarget(): void {
    this.select.querySelector('[data-current-session]')?.remove();
    if (!this.activeTarget) return;
    if (this.hosts.some((host) => host.id === this.activeTarget!.id)) {
      this.select.value = this.activeTarget.id!;
    } else {
      // 临时连接也能进入文件页，但不能把旧的下拉选项误标成当前服务器。
      const option = new Option(bilingual(`当前会话 · ${this.activeTarget.label}`, `Current session · ${this.activeTarget.label}`), '');
      option.dataset.currentSession = 'true';
      this.select.add(option);
      option.selected = true;
    }
  }

  setMessage(message: string, error = false): void {
    const notice = this.get('#files-notice');
    notice.textContent = message;
    notice.classList.toggle('error', error);
    notice.hidden = !message;
  }

  private renderConnection(): void {
    const active = this.state === 'connecting' || this.state === 'connected';
    const busy = this.preparing || this.state === 'disconnecting';
    this.select.disabled = active || busy || !this.hosts.length;
    this.connectButton.disabled = busy || (!active && !this.select.value);
    this.get<HTMLButtonElement>('#files-terminal').disabled = this.preparing;
    this.connectButton.classList.toggle('primary', !active);
    this.connectButton.textContent = this.preparing ? bilingual('读取凭据中…', "Loading credentials…")
      : this.state === 'connecting' ? bilingual('取消连接', "Cancel connection")
        : this.state === 'connected' ? bilingual('断开连接', "Disconnect")
          : this.state === 'disconnecting' ? bilingual('正在断开…', "Disconnecting…") : bilingual('连接主机', "Connect host");
    const labels: Record<FileConnectionState, string> = {
      idle: bilingual('未连接', "Not connected"), connecting: bilingual('正在连接', "Connecting"), connected: bilingual('SSH 已连接', "SSH connected"), disconnecting: bilingual('正在断开', "Disconnecting"), error: bilingual('连接失败', "Connection failed"),
    };
    const badge = this.get('#files-connection-state');
    badge.textContent = labels[this.state];
    badge.dataset.state = this.state;
    this.get('#files-host-hint').textContent = active
      ? bilingual('与终端共用会话 · 切换主机前请先断开', "Shares the session with the terminal · disconnect before switching hosts")
      : bilingual('使用已保存的 SSH 凭据安全连接', "Connect securely with saved SSH credentials");
  }

  private async toggleConnection(): Promise<void> {
    if (this.state === 'connecting' || this.state === 'connected') {
      if (!this.confirmLeave()) return;
      await this.actions.disconnect();
      return;
    }
    const host = this.hosts.find((item) => item.id === this.select.value);
    if (!host || this.preparing || this.state === 'disconnecting') return;
    this.preparing = true;
    this.renderConnection();
    this.setMessage(bilingual(`正在读取 ${host.name} 的连接凭据…`, `Loading connection credentials for ${host.name}…`));
    try { await this.actions.connect(host); }
    catch (error) { this.setMessage(error instanceof Error ? error.message : bilingual('连接准备失败，请重试。', "Failed to prepare the connection. Please try again."), true); }
    finally { this.preparing = false; this.renderConnection(); }
  }

  confirmLeave(): boolean {
    return confirmFileTransferLeave(this.panel);
  }
}
