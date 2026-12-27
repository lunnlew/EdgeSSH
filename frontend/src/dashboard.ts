import { api } from './cloud-api';
import type { CloudHost } from '../../src/shared/host-contracts';
import { HostStatusController, HOST_STATUS_POLL_MS } from './features/hosts/status';
import type { HostGlobe } from './globe';
import type { FilePage } from './file-page';
import type { Snippets } from './snippets';
import { ForwardPage } from './forward-page';
import { createElement, KeyRound, Bot } from 'lucide';
import { Keychain } from './keychain';
import { HostEditor } from './features/hosts/editor';
import { BackupDialog } from './features/hosts/backup-dialog';
import { HostAlertsController } from './features/hosts/alerts';
import { HostListView } from './features/hosts/list';
import { PalettePicker } from './features/hosts/palette-picker';
import { HomeCommandMenu } from './features/hosts/command-menu';
import { dashboardTemplate } from './features/hosts/view';
import { AgentCliPage } from './agent-cli-page';
import { HostPreferences } from './host-preferences';
import { SecurityDialog } from './security-dialog';
import type { RouteName, RouteParams } from './app/routes';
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
  private globe?: HostGlobe;
  private globeLoading?: Promise<void>;
  private isHome = true;
  private rotation: 'initial' | 'paused' | 'resumed' | 'forced' = 'initial';
  private get paused(): boolean { return this.rotation === 'paused'; }
  private authenticated = false;
  private readonly editor: HostEditor;
  private readonly backup: BackupDialog;
  private readonly securityDialog: SecurityDialog;
  private readonly statusController: HostStatusController;
  private readonly alerts: HostAlertsController;
  private readonly list: HostListView;
  private readonly palettePicker: PalettePicker;
  private readonly commandMenu: HomeCommandMenu;
  private readonly forwarding = new ForwardPage();
  private readonly agentCli = new AgentCliPage();
  private readonly preferences = new HostPreferences();

  constructor(private readonly actions: DashboardActions) {
    this.root.id = 'dashboard';
    this.root.innerHTML = dashboardTemplate();
    document.body.prepend(this.root);
    this.get('.home-layout').append(this.actions.files.root);
    this.get('.home-layout').append(this.actions.snippets.page);
    this.get('.home-layout').append(this.forwarding.root);
    this.get('.home-layout').append(this.actions.keychain.root);
    this.get('.home-layout').append(this.agentCli.root);
    this.get('#rail-keychain').prepend(createElement(KeyRound));
    this.get('#rail-agent-cli').prepend(createElement(Bot));

    this.alerts = new HostAlertsController({
      root: this.root,
      authenticated: () => this.authenticated,
      notice: (message) => this.notice(message),
    });
    this.statusController = new HostStatusController({
      root: this.root,
      hosts: () => this.hosts,
      authenticated: () => this.authenticated,
      isHome: () => this.isHome,
      onEntry: (hostId) => this.updateHostStatusElement(hostId),
      onAlert: (host, signature, state, scope, detail) => this.alerts.observe(host, signature, state, scope, detail),
    });
    this.palettePicker = new PalettePicker(this.root, () => this.globe?.refreshColors());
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
    this.list = new HostListView({
      root: this.root,
      hosts: () => this.hosts,
      preferences: this.preferences,
      editor: this.editor,
      entryFor: (host) => this.statusController.entryFor(host),
      refreshStatus: () => this.statusController.refresh(),
      setHosts: (hosts) => this.setHosts(hosts),
      refresh: () => this.refresh(),
      notice: (message) => this.notice(message),
      connect: (host) => this.connectHost(host),
    });
    this.commandMenu = new HomeCommandMenu({
      root: this.root,
      hosts: () => this.hosts,
      preferences: this.preferences,
      authenticated: () => this.authenticated,
      connect: (host) => this.connectHost(host),
      navigate: (name, params) => { void this.actions.navigate(name, params); },
      openEditor: () => this.editor.open(),
      openSecurity: () => this.openSecurityDialog(),
      openBackup: () => this.openBackup(),
      toggleStatusAlerts: () => { void this.alerts.toggle(); },
      quickConnect: () => { void this.quickConnect(); },
      refreshHosts: () => { void this.refresh(true); },
    });

    this.get('#open-security').addEventListener('click', () => this.openSecurityDialog());
    this.get('#account-action').addEventListener('click', async (event) => {
      if (!this.authenticated) return;
      event.preventDefault();
      try {
        const { redirect } = await api<{ redirect: string }>('/api/auth/logout', 'POST');
        location.assign(redirect);
      } catch (error) { this.notice(error instanceof Error ? error.message : '退出失败，请重试。'); }
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-add]').forEach((button) => button.addEventListener('click', () => this.editor.open()));
    this.get('#host-search').addEventListener('input', () => this.list.renderList());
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
      if (this.commandMenu.isOpen) {
        event.preventDefault();
        this.commandMenu.focusSearch();
        return;
      }
      if (!this.isHome || !this.authenticated || this.editor.isOpen || this.editor.isBusy) return;
      event.preventDefault();
      this.commandMenu.open();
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
    this.alerts.prune(hostIds);
    this.list.render();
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
    this.commandMenu.close();
    this.palettePicker.close();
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
    this.commandMenu.close();
    void this.actions.leaveWorkspace(true);
    this.actions.snippets.clear();
    this.actions.keychain.clear();
    this.statusController.clear();
    this.alerts.reset();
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

  private updateHostStatusElement(hostId: string): void {
    const host = this.hosts.find((item) => item.id === hostId);
    const entry = host ? this.statusController.entryFor(host) : undefined;
    this.globe?.setStatus(hostId, entry?.state);
    this.list.updateStatusElement(hostId);
  }

  private connectHost(host: CloudHost): void {
    if (this.editor.isBusy) return;
    void this.actions.navigate('connect', { hostId: host.id });
  }

  private openBackup(): void {
    if (!this.authenticated || this.backup.isBusy || this.backup.isOpen || this.securityDialog.open) return;
    this.commandMenu.close();
    this.backup.open();
  }

  private openSecurityDialog(): void {
    if (!this.authenticated || this.securityDialog.open || this.editor.isOpen || this.backup.isOpen) return;
    this.commandMenu.close();
    this.securityDialog.openDialog();
  }
}
