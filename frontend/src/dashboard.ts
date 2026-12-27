import { api, removeHost, refreshHostLocation } from './cloud-api';
import type { CloudHost, CloudHostJump, HostStatusScope } from '../../src/shared/host-contracts';
import { HostStatusController, HOST_STATUS_POLL_MS, hostStatusDescription, hostStatusLabel, type HostStatusEntry } from './features/hosts/status';
import type { HostGlobe } from './globe';
import type { FilePage } from './file-page';
import type { Snippets } from './snippets';
import { ForwardPage } from './forward-page';
import { createElement, KeyRound, Bot } from 'lucide';
import { Keychain } from './keychain';
import { HostEditor } from './features/hosts/editor';
import { BackupDialog } from './features/hosts/backup-dialog';
import { jumpChainHops } from './features/hosts/jump';
import { dashboardTemplate, icon, icons, paletteKey, palettes, type PaletteId } from './features/hosts/view';
import { AgentCliPage } from './agent-cli-page';
import { countryFlag } from './flags';
import { systemIcon } from './os-icons';
import { HostPreferences } from './host-preferences';
import { CommandPalette, type CommandPaletteItem } from './command-palette';
import { SecurityDialog } from './security-dialog';
import { HostStatusAlertTracker, loadStatusAlertsEnabled, saveStatusAlertsEnabled, statusAlertNotification } from './status-alerts';
import { routePath, type RouteName, type RouteParams } from './app/routes';
import './dashboard.css';

interface DashboardActions {
  files: FilePage;
  snippets: Snippets;
  keychain: Keychain;
  navigate(name: RouteName, params?: RouteParams): Promise<boolean>;
  refresh(): Promise<CloudHost[]>;
  quickConnect(): void;
  leaveWorkspace(force?: boolean): Promise<boolean>;
}

export class Dashboard {
  readonly root = document.createElement('section');
  private hosts: CloudHost[] = [];
  private group = '';
  private globe?: HostGlobe;
  private globeLoading?: Promise<void>;
  private isHome = true;
  private rotation: 'initial' | 'paused' | 'resumed' | 'forced' = 'initial';
  private get paused(): boolean { return this.rotation === 'paused'; }
  private authenticated = false;
  private closePaletteMenu?: () => void;
  private readonly editor: HostEditor;
  private readonly backup: BackupDialog;
  private readonly securityDialog: SecurityDialog;
  private readonly statusController: HostStatusController;
  private readonly statusAlerts = new HostStatusAlertTracker();
  private statusAlertsEnabled = false;
  private readonly forwarding = new ForwardPage();
  private readonly agentCli = new AgentCliPage();
  private readonly preferences = new HostPreferences();
  private readonly palette: CommandPalette;

  constructor(private readonly actions: DashboardActions) {
    this.root.id = 'dashboard';
    this.statusController = new HostStatusController({
      root: this.root,
      hosts: () => this.hosts,
      authenticated: () => this.authenticated,
      isHome: () => this.isHome,
      onEntry: (hostId) => this.updateHostStatusElement(hostId),
      onAlert: (host, signature, state, scope, detail) => this.observeHostStatusAlert(host, signature, state, scope, detail),
    });
    this.root.innerHTML = dashboardTemplate();
    this.palette = new CommandPalette(this.root);
    this.setupPalette();
    document.body.prepend(this.root);
    this.get('.home-layout').append(this.actions.files.root);
    this.get('.home-layout').append(this.actions.snippets.page);
    this.get('.home-layout').append(this.forwarding.root);
    this.get('.home-layout').append(this.actions.keychain.root);
    this.get('.home-layout').append(this.agentCli.root);
    this.get('#rail-keychain').prepend(createElement(KeyRound));
    this.get('#rail-agent-cli').prepend(createElement(Bot));
    this.editor = new HostEditor({
      root: this.root,
      keychain: this.actions.keychain,
      hosts: () => this.hosts,
      refresh: () => this.refresh(),
    });
    this.backup = new BackupDialog(this.root, { refresh: () => this.refresh() });
    this.securityDialog = new SecurityDialog((targetType, targetId) => {
      if (!targetId) return null;
      if (targetType === 'host') return this.hosts.find((host) => host.id === targetId)?.name ?? null;
      if (targetType === 'keychain') return this.actions.keychain.keys.find((key) => key.id === targetId)?.name ?? null;
      return null;
    });
    this.root.append(this.securityDialog.root);
    this.get('#open-security').addEventListener('click', () => this.openSecurityDialog());
    this.get('#status-alerts-toggle').addEventListener('click', () => void this.toggleStatusAlerts());
    const storedAlerts = loadStatusAlertsEnabled();
    this.statusAlertsEnabled = storedAlerts && typeof Notification !== 'undefined' && Notification.permission === 'granted';
    if (storedAlerts && !this.statusAlertsEnabled) saveStatusAlertsEnabled(false);
    this.updateStatusAlertsButton();
    this.get('#account-action').addEventListener('click', async (event) => {
      if (!this.authenticated) return;
      event.preventDefault();
      try {
        const { redirect } = await api<{ redirect: string }>('/api/auth/logout', 'POST');
        location.assign(redirect);
      } catch (error) { this.notice(error instanceof Error ? error.message : '退出失败，请重试。'); }
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-add]').forEach((button) => button.addEventListener('click', () => this.editor.open()));
    this.get('#host-search').addEventListener('input', () => this.renderList());
    this.get('#host-list').addEventListener('scroll', () => this.statusController.scheduleRefresh());
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.statusController.refresh();
    });
    window.setInterval(() => this.statusController.refresh(), HOST_STATUS_POLL_MS);
    this.get('#refresh-hosts').addEventListener('click', () => void this.refresh(true));
    this.get('#rail-overview').addEventListener('click', () => { void this.actions.navigate('home'); });
    this.get('#rail-files').addEventListener('click', () => { void this.actions.navigate('files'); });
    this.get('#rail-snippets').addEventListener('click', () => { void this.actions.navigate('snippets'); });
    this.get('#rail-keychain').addEventListener('click', () => { void this.actions.navigate('keychain'); });
    this.get('#rail-forward').addEventListener('click', () => { void this.actions.navigate('forward'); });
    this.get('#rail-agent-cli').addEventListener('click', () => { void this.actions.navigate('agent-cli'); });
    for (const id of ['#quick-connect', '#bottom-quick']) this.get(id).addEventListener('click', () => { void this.quickConnect(); });
    const rotationButton = this.get('#pause-globe');
    rotationButton.addEventListener('click', () => {
      // 初始和继续都遵循系统偏好，只有明确选择强制旋转后才忽略减少动画设置。
      this.rotation = this.rotation === 'paused' ? 'resumed'
        : this.rotation === 'resumed' ? 'forced' : 'paused';
      rotationButton.setAttribute('aria-pressed', String(this.paused));
      rotationButton.textContent = this.paused ? '继续旋转'
        : this.rotation === 'resumed' ? '强制旋转' : '暂停旋转';
      this.updateGlobeRotation();
    });
    document.addEventListener('keydown', (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
      if (this.palette.isOpen) {
        event.preventDefault();
        this.palette.focusSearch();
        return;
      }
      if (!this.isHome || !this.authenticated || this.editor.isOpen || this.editor.isBusy) return;
      event.preventDefault();
      this.openCommandPalette();
    });
    const back = document.createElement('button');
    back.className = 'icon-button home-back'; back.textContent = '← 主机总览'; back.type = 'button';
    back.addEventListener('click', () => { void this.actions.navigate('home'); });
    document.querySelector('#app .topbar-actions')!.prepend(back);
    const files = document.createElement('button');
    files.className = 'icon-button home-back'; files.textContent = '文件管理'; files.type = 'button';
    files.addEventListener('click', () => { void this.actions.navigate('files'); });
    document.querySelector('#app .topbar-actions')!.prepend(files);
    const forwarding = document.createElement('button');
    forwarding.className = 'icon-button home-back'; forwarding.textContent = '端口转发'; forwarding.type = 'button';
    forwarding.addEventListener('click', () => { void this.actions.navigate('forward'); });
    document.querySelector('#app .topbar-actions')!.append(forwarding);
  }

  private updateGlobeRotation(): void {
    this.globe?.setActive(this.isHome && !this.paused, this.rotation === 'forced');
  }

  private setupPalette(): void {
    // 首次进入时匹配终端明暗，用户主动选择过首页配色后则各自独立。
    let current: PaletteId = document.documentElement.dataset.theme === 'light' ? 'white' : 'mint';
    try {
      const saved = localStorage.getItem(paletteKey);
      const matched = palettes.find(item => item.id === saved);
      if (matched) current = matched.id;
    } catch { /* 禁用存储时沿用终端明暗。 */ }

    const picker = this.get('.palette-picker');
    const trigger = this.get<HTMLButtonElement>('#dashboard-theme');
    const menu = this.get('#dashboard-theme-menu');
    const options = Array.from(menu.querySelectorAll<HTMLButtonElement>('.palette-option'));

    const apply = (next: PaletteId) => {
      current = next;
      document.body.dataset.dashboardPalette = current;
      for (const option of options) {
        option.setAttribute('aria-checked', String(option.dataset.palette === current));
      }
      this.globe?.refreshColors();
    };
    const close = (restoreFocus = false) => {
      if (menu.hidden) return;
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus) trigger.focus();
    };
    const open = (focusTarget?: HTMLButtonElement) => {
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      if (focusTarget) focusTarget.focus();
    };
    const activeOption = () => options.find(option => option.dataset.palette === current) ?? options[0];

    this.closePaletteMenu = () => close();
    apply(current);

    trigger.addEventListener('click', (event) => {
      if (!menu.hidden) { close(); return; }
      // 键盘触发（detail === 0）时自动聚焦当前配色项，便于继续用方向键切换。
      open(event.detail === 0 ? activeOption() : undefined);
    });
    menu.addEventListener('click', (event) => {
      const option = (event.target as Element).closest<HTMLButtonElement>('.palette-option');
      const next = option?.dataset.palette as PaletteId | undefined;
      if (!next) return;
      apply(next);
      try { localStorage.setItem(paletteKey, next); } catch { /* 无法持久化时仍保留本页配色。 */ }
      close(true);
    });
    // 统一在容器层处理菜单键盘事件，避免触发按钮与容器重复消费同一次按键。
    picker.addEventListener('keydown', (event) => {
      if (menu.hidden) {
        if (event.target === trigger && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          open(event.key === 'ArrowUp' ? options[options.length - 1] : activeOption());
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        close(true);
        return;
      }
      if (event.key === 'Tab') { close(); return; }
      const focusedIndex = options.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const base = focusedIndex >= 0 ? focusedIndex : options.indexOf(activeOption());
        options[(base + delta + options.length) % options.length].focus();
      } else if (focusedIndex >= 0 && event.key === 'Home') {
        event.preventDefault();
        options[0].focus();
      } else if (focusedIndex >= 0 && event.key === 'End') {
        event.preventDefault();
        options[options.length - 1].focus();
      }
    });
    // 点击选择器外部时收起菜单，避免遮挡页面内容。
    document.addEventListener('pointerdown', (event) => {
      if (!menu.hidden && !picker.contains(event.target as Node)) close();
    });
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T { return this.root.querySelector<T>(selector)!; }

  setAccount(account: { username: string }, provider: string): void {
    this.authenticated = true;
    this.get('#account-label').textContent = account.username;
    this.get('.account-avatar').textContent = account.username.slice(0, 1).toUpperCase();
    this.get('#auth-provider-label').textContent = provider === 'github' ? 'GitHub' : 'Access';
    this.agentCli.setProvider(provider);
    const action = this.get<HTMLAnchorElement>('#account-action');
    action.textContent = '退出'; action.title = '退出登录'; action.href = '/api/auth/logout';
  }

  async enterHome(options: { refresh?: boolean } = {}): Promise<void> {
    this.showHome();
    if (this.authenticated && options.refresh !== false) await this.refresh();
    await this.mountGlobe();
  }

  private mountGlobe(): Promise<void> {
    if (this.globeLoading) return this.globeLoading;
    this.globeLoading = (async () => {
      try {
        const { HostGlobe } = await import('./globe');
        this.globe = new HostGlobe(
          this.get('#host-globe'),
          (host) => this.connectHost(host),
          (hostId) => {
            const host = this.hosts.find((item) => item.id === hostId);
            return host ? this.statusController.entryFor(host)?.state : undefined;
          },
        );
        this.globe.setHosts(this.hosts);
        this.updateGlobeRotation();
      } catch { this.get('#host-globe').textContent = '地图暂不可用，请从主机列表连接。'; }
    })();
    return this.globeLoading;
  }

  recordHostOpen(hostId: string): void {
    this.preferences.recordRecent(hostId);
  }

  notice(message: string): void {
    const notice = this.get('#home-notice'); notice.textContent = message; notice.hidden = false;
  }

  setHosts(hosts: CloudHost[]): void {
    this.hosts = hosts;
    this.actions.files.setHosts(hosts);
    this.forwarding.setHosts(hosts);
    const hostIds = new Set(hosts.map((host) => host.id));
    this.statusController.prune(hostIds);
    this.statusAlerts.prune(hostIds);
    if (this.group && !hosts.some((host) => host.group === this.group)) this.group = '';
    this.renderFilters(); this.renderList();
    this.globe?.setHosts(hosts);
    this.get('#region-count').textContent = `${new Set(hosts.map((host) => host.location?.countryCode).filter(Boolean)).size} 个国家 / 地区`;
    this.get('#host-total').textContent = `${hosts.length} 台主机 · ${hosts.filter((host) => !host.location).length} 台位置未知`;
  }

  async refresh(forceStatus = false): Promise<void> {
    const button = this.get<HTMLButtonElement>('#refresh-hosts');
    button.disabled = true;
    try {
      const hosts = await this.actions.refresh();
      this.preferences.prune(hosts.map((host) => host.id));
      this.setHosts(hosts);
      this.get('#home-notice').hidden = true;
      if (forceStatus) this.statusController.refresh(true);
    }
    catch (error) { this.notice(error instanceof Error ? error.message : '主机加载失败，请重试。'); }
    finally { button.disabled = false; }
  }

  showHome(): void {
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.isHome = true; this.root.hidden = false;
    this.get('.home-content').hidden = false;
    this.selectNavigation('rail-overview');
    document.getElementById('app')!.hidden = true;
    this.globe?.refreshColors();
    this.updateGlobeRotation();
    if (this.authenticated && !this.globe) void this.mountGlobe();
    this.statusController.refresh();
  }

  showWorkspace(loadSnippets = true): void {
    if (this.backup.isOpen && !this.backup.isBusy) this.backup.close();
    if (this.securityDialog.open) this.securityDialog.close();
    this.palette.close();
    this.closePaletteMenu?.();
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.isHome = false; this.root.hidden = true;
    document.getElementById('app')!.hidden = false;
    this.globe?.setActive(false);
    window.dispatchEvent(new Event('resize'));
    if (loadSnippets) this.actions.snippets.load();
  }

  showFiles(): void {
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.actions.snippets.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    this.selectNavigation('rail-files');
    this.globe?.setActive(false);
    this.actions.files.show();
  }

  showSnippets(): void {
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    // 仅切换视图，不结束 SSH；在片段页编辑后可回到同一会话。
    this.actions.files.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    this.selectNavigation('rail-snippets');
    this.globe?.setActive(false);
    this.actions.snippets.show();
  }

  showForwarding(): void {
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    this.selectNavigation('rail-forward');
    this.globe?.setActive(false);
    this.forwarding.show();
  }

  showKeychain(): void {
    this.agentCli.hide();
    this.actions.files.hide(); this.actions.snippets.hide(); this.forwarding.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true; this.selectNavigation('rail-keychain');
    this.get('#rail-keychain').scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.globe?.setActive(false); this.actions.keychain.show();
  }

  showAgentCli(): void {
    this.actions.files.hide(); this.actions.snippets.hide(); this.forwarding.hide(); this.actions.keychain.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true; this.selectNavigation('rail-agent-cli');
    this.get('#rail-agent-cli').scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.globe?.setActive(false); this.agentCli.show();
  }

  private async quickConnect(): Promise<void> {
    if (this.editor.isBusy) return;
    if (!this.actions.files.confirmLeave()) return;
    if (!(await this.actions.leaveWorkspace())) return;
    if (!(await this.actions.navigate('workspace'))) return;
    this.actions.quickConnect();
  }

  private selectNavigation(id: string): void {
    this.root.querySelectorAll<HTMLElement>('.rail-item').forEach((button) => {
      button.classList.toggle('selected', button.id === id);
      if (button.id === id) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
  }

  handleSignedOut(): void {
    // Authentication revocation must not be blocked by an unsavable draft.
    this.palette.close();
    void this.actions.leaveWorkspace(true);
    this.actions.snippets.clear();
    this.actions.keychain.clear();
    this.statusController.clear();
    this.statusAlerts.reset();
    if (this.securityDialog.open) this.securityDialog.close();
    this.authenticated = false;
    this.get('#account-label').textContent = '未登录';
    const action = this.get<HTMLAnchorElement>('#account-action');
    action.href = '/auth/login'; action.textContent = '登录'; action.title = '管理员登录';
    this.setHosts([]);
    this.get('#host-list').textContent = '请点击右上角「登录」验证管理员身份。';
    this.root.querySelectorAll<HTMLButtonElement>('[data-add], #quick-connect, #bottom-quick, #rail-snippets, #rail-keychain').forEach((button) => { button.disabled = true; });
    this.showHome();
  }

  private renderFilters(): void {
    const root = this.get('#host-filters'); root.replaceChildren();
    for (const group of ['', ...new Set(this.hosts.map((host) => host.group))]) {
      const button = document.createElement('button'); button.type = 'button';
      button.className = this.group === group ? 'active' : '';
      button.setAttribute('aria-pressed', String(this.group === group));
      button.textContent = `${group || '全部主机'}  ${group ? this.hosts.filter((host) => host.group === group).length : this.hosts.length}`;
      button.addEventListener('click', () => { this.group = group; this.renderFilters(); this.renderList(); });
      root.append(button);
    }
  }

  private renderList(): void {
    const query = this.get<HTMLInputElement>('#host-search').value.trim().toLowerCase();
    const hosts = this.hosts.filter((host) => (!this.group || host.group === this.group)
      && [host.name, host.host, host.username, host.group, host.location?.city ?? '',
        ...jumpChainHops(host.jump).map((hop) => `${hop.username}@${hop.host}:${hop.port}`)].join(' ').toLowerCase().includes(query));
    const list = this.get('#host-list'); list.replaceChildren();
    if (!hosts.length) {
      const empty = document.createElement('div'); empty.className = 'home-empty';
      empty.innerHTML = `${icon('server')}<strong></strong><p></p>`;
      empty.querySelector('strong')!.textContent = this.hosts.length ? '没有匹配的主机' : '从你的第一台服务器开始';
      empty.querySelector('p')!.textContent = this.hosts.length ? '试试其他名称、分组或 IP 地址。' : '添加主机后，它会出现在列表与地球上。';
      list.append(empty); return;
    }
    const favoriteHosts = hosts.filter((host) => this.preferences.isFavorite(host.id));
    const sections: { label: string; hosts: CloudHost[] }[] = [];
    if (favoriteHosts.length) sections.push({ label: `★ 收藏 · ${favoriteHosts.length}`, hosts: favoriteHosts });
    for (const group of new Set(hosts.map((host) => host.group))) {
      const groupHosts = hosts.filter((host) => host.group === group && !this.preferences.isFavorite(host.id));
      if (groupHosts.length) sections.push({ label: `${group} · ${groupHosts.length}`, hosts: groupHosts });
    }
    for (const section of sections) {
      const heading = document.createElement('h3'); heading.className = 'host-group-heading';
      heading.textContent = section.label; list.append(heading);
      for (const host of section.hosts) list.append(this.createHostRow(host));
    }
    this.statusController.refresh();
  }

  private createHostRow(host: CloudHost): HTMLElement {
    const row = document.createElement('article'); row.className = 'host-row'; row.dataset.hostId = host.id;
    const symbol = document.createElement('span'); symbol.className = 'host-symbol';
    symbol.innerHTML = systemIcon(host.system, icon('server'));
    const systemLabel = host.system
      ? [host.system.name, host.system.version, host.system.architecture].filter(Boolean).join(' · ')
      : '连接主机后自动探测操作系统';
    symbol.title = systemLabel;
    symbol.setAttribute('role', 'img');
    symbol.setAttribute('aria-label', systemLabel);
    const copy = document.createElement('div'); copy.className = 'host-copy';
    const nameLine = document.createElement('div'); nameLine.className = 'host-name-line';
    const favorite = document.createElement('button'); favorite.type = 'button'; favorite.className = 'host-favorite';
    favorite.dataset.favoriteHost = host.id;
    const favorited = this.preferences.isFavorite(host.id);
    favorite.setAttribute('aria-pressed', String(favorited));
    favorite.setAttribute('aria-label', `${favorited ? '取消收藏' : '收藏'} ${host.name}`);
    favorite.title = `${favorited ? '取消收藏' : '收藏'}（仅保存在此浏览器）`;
    favorite.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons.star}</svg>`;
    favorite.addEventListener('click', () => {
      this.preferences.toggleFavorite(host.id);
      this.renderList();
      this.root.querySelector<HTMLElement>(`.host-row[data-host-id="${CSS.escape(host.id)}"] .host-favorite`)?.focus();
    });
    const name = document.createElement('strong'); name.textContent = host.name;
    const status = this.createHostStatusElement(host.id);
    this.applyHostStatus(status, this.statusController.entryFor(host));
    const newTab = document.createElement('a'); newTab.className = 'host-new-tab';
    newTab.href = new URL(routePath('connect', { hostId: host.id }), window.location.origin).toString();
    newTab.target = '_blank'; newTab.rel = 'noopener';
    newTab.title = '在新标签页打开（独立 SSH 会话）';
    newTab.setAttribute('aria-label', `在新标签页打开 ${host.name}`);
    newTab.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons.external}</svg>`;
    nameLine.append(favorite, name, status, newTab);
    const hops = jumpChainHops(host.jump);
    if (hops.length) {
      const badge = document.createElement('span'); badge.className = 'host-jump-badge';
      badge.textContent = `经 ${hops.length} 跳`;
      badge.title = `跳板机链：${hops.map((hop) => `${hop.username}@${hop.host}:${hop.port}`).join(' → ')} → ${host.username}@${host.host}:${host.port}`;
      nameLine.append(badge);
    }
    const address = document.createElement('span'); address.textContent = `${host.username}@${host.host}:${host.port}`; address.title = address.textContent;
    copy.append(nameLine, address);
    const location = document.createElement('span'); location.className = 'host-location';
    const locationText = document.createElement('span'); locationText.className = 'host-location-text';
    if (host.location) {
      const place = host.location.city || host.location.region || host.location.country;
      locationText.textContent = place;
      location.title = [place, host.location.region, host.location.ip].filter(Boolean).join(' · ');
      location.append(countryFlag(host.location.countryCode), locationText);
    } else {
      location.classList.add('unknown');
      locationText.textContent = '位置未知';
      location.append(locationText);
    }
    const relocate = document.createElement('button'); relocate.type = 'button'; relocate.className = 'host-location-refresh';
    relocate.innerHTML = icon('refresh'); relocate.title = '重新获取公网 IP 与位置';
    relocate.setAttribute('aria-label', `重新获取 ${host.name} 的公网 IP 与位置`);
    relocate.addEventListener('click', () => void this.refreshLocation(host, relocate));
    location.append(relocate);
    const connect = document.createElement('button'); connect.className = 'home-button connect-host'; connect.textContent = '连接'; connect.type = 'button';
    connect.addEventListener('click', () => void this.connectHost(host));
    const edit = document.createElement('button'); edit.className = 'host-row-action'; edit.textContent = '编辑'; edit.type = 'button'; edit.setAttribute('aria-label', `编辑 ${host.name}`);
    edit.addEventListener('click', () => this.editor.open(host));
    const remove = document.createElement('button'); remove.className = 'host-row-action delete'; remove.textContent = '×'; remove.type = 'button'; remove.setAttribute('aria-label', `删除 ${host.name}`);
    remove.addEventListener('click', async () => {
      if (!confirm(`删除主机「${host.name}」及保存的凭据？此操作不会删除服务器。`)) return;
      remove.disabled = true;
      try {
        await removeHost(host.id);
        this.preferences.prune(this.hosts.filter((item) => item.id !== host.id).map((item) => item.id));
        await this.refresh();
      }
      catch (error) { this.notice(error instanceof Error ? error.message : '删除失败。'); remove.disabled = false; }
    });
    row.append(symbol, copy, location, connect, edit, remove);
    return row;
  }

  private createHostStatusElement(hostId: string): HTMLElement {
    const element = document.createElement('span');
    element.className = 'host-status checking';
    element.dataset.hostStatus = hostId;
    const dot = document.createElement('span');
    dot.className = 'host-status-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'host-status-text';
    element.append(dot, text);
    return element;
  }

  private applyHostStatus(element: HTMLElement, entry?: HostStatusEntry): void {
    const state = entry?.state ?? 'checking';
    element.classList.remove('checking', 'online', 'offline', 'unknown');
    element.classList.add(state);
    const label = hostStatusLabel(entry);
    const text = element.querySelector<HTMLElement>('.host-status-text');
    if (text) text.textContent = label;
    element.title = hostStatusDescription(entry);
    element.setAttribute('aria-label', `在线状态：${label}${entry?.detail ? `，${entry.detail}` : ''}`);
  }

  private updateHostStatusElement(hostId: string): void {
    const host = this.hosts.find((item) => item.id === hostId);
    const entry = host ? this.statusController.entryFor(host) : undefined;
    this.globe?.setStatus(hostId, entry?.state);
    for (const element of this.root.querySelectorAll<HTMLElement>('.host-status[data-host-status]')) {
      if (element.dataset.hostStatus === hostId) this.applyHostStatus(element, entry);
    }
  }

  private async refreshLocation(host: CloudHost, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    this.notice(`正在重新获取 ${host.name} 的公网 IP 与位置…`);
    try {
      const updated = await refreshHostLocation(host.id);
      this.setHosts(this.hosts.map((item) => item.id === updated.id ? updated : item));
      if (updated.location) {
        const place = updated.location.city || updated.location.region || updated.location.country;
        this.notice(`已定位 ${host.name}：${place}${updated.location.ip ? ` · ${updated.location.ip}` : ''}`);
      } else this.notice(`仍无法获取 ${host.name} 的公网 IP 位置，请检查主机地址或稍后重试。`);
    } catch (error) {
      this.notice(error instanceof Error ? error.message : '重新定位失败，请稍后重试。');
      button.disabled = false;
    }
  }

  private connectHost(host: CloudHost): void {
    if (this.editor.isBusy) return;
    void this.actions.navigate('connect', { hostId: host.id });
  }

  private openCommandPalette(): void {
    if (!this.authenticated) return;
    const items: CommandPaletteItem[] = [];
    const byId = new Map(this.hosts.map((host) => [host.id, host]));
    const recents = this.preferences.recentIds
      .map((id) => byId.get(id))
      .filter((host): host is CloudHost => Boolean(host));
    const recentIds = new Set(recents.map((host) => host.id));
    for (const host of recents) items.push(this.commandHostItem(host, '最近连接'));
    const remaining = this.hosts
      .filter((host) => !recentIds.has(host.id))
      .sort((left, right) => Number(this.preferences.isFavorite(right.id)) - Number(this.preferences.isFavorite(left.id))
        || left.name.localeCompare(right.name, 'zh-CN'));
    for (const host of remaining) items.push(this.commandHostItem(host, recents.length ? '全部主机' : '主机'));

    const commands: CommandPaletteItem[] = [
      { id: 'view-files', group: '快捷操作', label: '打开文件管理', description: '浏览、上传下载和在线编辑', icon: icon('folder'), keywords: 'files sftp 文件', run: () => { void this.actions.navigate('files'); } },
      { id: 'view-snippets', group: '快捷操作', label: '打开代码片段', description: '管理可复用的命令片段', icon: icon('snippets'), keywords: 'snippets 片段', run: () => { void this.actions.navigate('snippets'); } },
      { id: 'view-keychain', group: '快捷操作', label: '打开密钥链', description: '管理云端保存的私钥与证书', icon: icon('key'), keywords: 'keychain key 密钥', run: () => { void this.actions.navigate('keychain'); } },
      { id: 'view-forward', group: '快捷操作', label: '打开端口转发', description: '配置并预览远程 HTTP 服务', icon: icon('forward'), keywords: 'forward proxy 转发', run: () => { void this.actions.navigate('forward'); } },
      { id: 'view-agent-cli', group: '快捷操作', label: '打开 Agent CLI', description: '查看本机命令行接入方式', icon: icon('bot'), keywords: 'agent cli 命令行', run: () => { void this.actions.navigate('agent-cli'); } },
      { id: 'action-add-host', group: '快捷操作', label: '新建主机', description: '添加一台加密保存的 SSH 主机', icon: icon('plus'), keywords: 'add host new 添加', run: () => this.editor.open() },
      { id: 'action-security', group: '快捷操作', label: '安全与审计', description: '设置 TOTP 二次验证并查看敏感操作审计记录', icon: icon('shield'), keywords: 'security audit otp totp 2fa 安全 审计 二次验证', run: () => this.openSecurityDialog() },
      { id: 'action-backup', group: '快捷操作', label: '备份与恢复', description: '在浏览器本地加密导出或恢复主机与密钥链凭据', icon: icon('shield'), keywords: 'backup export import restore 备份 恢复', run: () => this.openBackup() },
      { id: 'action-status-alerts', group: '快捷操作', label: '切换离线提醒', description: '使用浏览器本地通知提示连续离线的已关注主机', icon: icon('shield'), keywords: 'alert notify offline status 离线 提醒 通知', run: () => void this.toggleStatusAlerts() },
      { id: 'action-quick-connect', group: '快捷操作', label: '快速连接', description: '打开完整 SSH 工作台并重新填写目标', icon: icon('terminal'), keywords: 'quick connect ssh 临时', run: () => this.get<HTMLButtonElement>('#quick-connect').click() },
      { id: 'action-refresh-hosts', group: '快捷操作', label: '刷新主机列表', description: '重新加载主机并检测全部端口状态', icon: icon('refresh'), keywords: 'refresh status 刷新 在线', run: () => void this.refresh(true) },
    ];
    items.push(...commands);
    this.palette.setItems(items);
    this.palette.open();
  }

  private commandHostItem(host: CloudHost, group: string): CommandPaletteItem {
    const favorite = this.preferences.isFavorite(host.id);
    return {
      id: `host:${host.id}`,
      group,
      label: host.name,
      description: `${host.username}@${host.host}:${host.port}`,
      hint: favorite ? '★ 收藏' : (host.group || '未分组'),
      icon: icon('server'),
      keywords: [
        host.host, host.username, host.group ?? '', host.location?.city ?? '',
        ...jumpChainHops(host.jump).map((hop) => `${hop.username}@${hop.host}:${hop.port}`),
      ].join(' '),
      run: () => this.connectHost(host),
    };
  }

  private openBackup(): void {
    if (!this.authenticated || this.backup.isBusy || this.backup.isOpen || this.securityDialog.open) return;
    this.palette.close();
    this.backup.open();
  }

  private openSecurityDialog(): void {
    if (!this.authenticated || this.securityDialog.open || this.editor.isOpen || this.backup.isOpen) return;
    this.palette.close();
    this.securityDialog.openDialog();
  }

  private observeHostStatusAlert(host: CloudHost, signature: string, state: 'online' | 'offline' | 'unknown', scope?: HostStatusScope, detail?: string): void {
    if (!this.statusAlertsEnabled) return;
    const event = this.statusAlerts.observe({
      hostId: host.id, hostName: host.name, state, signature,
      ...(scope ? { scope } : {}), ...(detail ? { detail } : {}),
    });
    if (!event) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const payload = statusAlertNotification(event);
      const notification = new Notification(payload.title, { body: payload.body, tag: payload.tag });
      notification.onclick = () => { window.focus(); notification.close(); };
    } catch { /* 浏览器限制通知时忽略，不影响状态显示。 */ }
  }

  private updateStatusAlertsButton(): void {
    const button = this.get<HTMLButtonElement>('#status-alerts-toggle');
    button.setAttribute('aria-pressed', String(this.statusAlertsEnabled));
    button.textContent = this.statusAlertsEnabled ? '离线提醒：开' : '离线提醒：关';
    button.title = '浏览器本地通知：连续两次探测离线才提醒，复用首页现有按需检测，不增加后台任务';
  }

  private async toggleStatusAlerts(): Promise<void> {
    if (!this.authenticated) return;
    if (this.statusAlertsEnabled) {
      this.statusAlertsEnabled = false;
      this.statusAlerts.reset();
      saveStatusAlertsEnabled(false);
      this.updateStatusAlertsButton();
      this.notice('已关闭离线提醒。');
      return;
    }
    if (typeof Notification === 'undefined') {
      this.notice('当前浏览器不支持系统通知，无法启用离线提醒。');
      return;
    }
    let permission: NotificationPermission = Notification.permission;
    if (permission === 'default') {
      try { permission = await Notification.requestPermission(); }
      catch { permission = 'denied'; }
    }
    if (!this.authenticated) return;
    if (permission !== 'granted') {
      this.notice(permission === 'denied' ? '浏览器已拒绝通知权限，请在站点设置中允许通知后重试。' : '未授予通知权限，离线提醒未启用。');
      this.updateStatusAlertsButton();
      return;
    }
    this.statusAlerts.reset();
    this.statusAlertsEnabled = true;
    saveStatusAlertsEnabled(true);
    this.updateStatusAlertsButton();
    this.notice('已开启离线提醒：连续两次探测离线后通过浏览器通知提示，恢复时也会提示。');
  }


}
