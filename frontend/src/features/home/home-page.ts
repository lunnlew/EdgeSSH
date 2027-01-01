import { api } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import { applyLanguageAttributes } from '../../app/language';
import type { CloudHost } from '../../../../src/shared/host-contracts';
import { HostStatusController } from '../hosts/status';
import type { HostGlobe } from './globe';
import type { Keychain } from '../keychain/page';
import { LazyHostEditor, type HostEditorHandle } from '../hosts/editor-loader';
import type { BackupDialog } from '../hosts/backup/dialog';
import type { HostImportWizard } from '../hosts/import/wizard';
import type { KnownHostsDialog } from '../hosts/known-hosts-dialog';
import { HostAlertsController } from '../hosts/alerts';
import { HostListView } from '../hosts/list';
import { PalettePicker } from './palette-picker';
import { HomeCommandMenu } from '../hosts/command-menu';
import { dashboardTemplate } from './view';
import { HostPreferences } from '../../shared/host-preferences';
import type { SecurityDialog } from '../security/dialog';
import type { RouteName, RouteParams } from '../../app/routes';

interface HomePageActions {
  loadKeychain(): Promise<Keychain>;
  navigate(name: RouteName, params?: RouteParams): Promise<boolean>;
  refresh(): Promise<CloudHost[]>;
  quickConnect(): void;
  confirmLeaveFiles(): boolean;
  leaveWorkspace(force?: boolean): Promise<boolean>;
}

export class HomePage {
  readonly root = document.createElement('section');
  private hosts: CloudHost[] = [];
  private globe?: HostGlobe;
  private globeLoading?: Promise<void>;
  private isHome = true;
  private rotation: 'initial' | 'paused' | 'resumed' | 'forced' = 'initial';
  private get paused(): boolean { return this.rotation === 'paused'; }
  private authenticated = false;
  private authProvider = 'github';
  private readonly editor: HostEditorHandle;
  private backup: BackupDialog | null = null;
  private backupLoading: Promise<BackupDialog> | null = null;
  private importWizard: HostImportWizard | null = null;
  private importWizardLoading: Promise<HostImportWizard> | null = null;
  private knownHosts: KnownHostsDialog | null = null;
  private knownHostsLoading: Promise<KnownHostsDialog> | null = null;
  private securityDialog: SecurityDialog | null = null;
  private securityLoading: Promise<SecurityDialog> | null = null;
  private readonly statusController: HostStatusController;
  private readonly alerts: HostAlertsController;
  private readonly list: HostListView;
  private readonly palettePicker: PalettePicker;
  private readonly commandMenu: HomeCommandMenu;
  private readonly preferences = new HostPreferences();

  constructor(private readonly actions: HomePageActions) {
    this.root.id = 'dashboard';
    this.root.innerHTML = dashboardTemplate();
    document.body.prepend(this.root);
    applyLanguageAttributes();
    window.addEventListener('edgessh:language-change', () => {
      if (this.root.hidden) return;
      this.list.render();
      this.globe?.refreshColors();
    });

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
    this.editor = new LazyHostEditor({
      root: this.root,
      keychain: () => this.actions.loadKeychain(),
      hosts: () => this.hosts,
      refresh: () => this.refresh(),
    }, (message) => this.notice(message));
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
      openSecurity: () => { void this.openSecurityDialog(); },
      openBackup: () => { void this.openBackup(); },
      openKnownHosts: () => { void this.openKnownHosts(); },
      toggleStatusAlerts: () => { void this.alerts.toggle(); },
      quickConnect: () => { void this.quickConnect(); },
      refreshHosts: () => { void this.refresh(true); },
    });

    this.get('#open-security').addEventListener('click', () => { void this.openSecurityDialog(); });
    this.get('#open-backup').addEventListener('click', () => { void this.openBackup(); });
    this.get('#open-import-hosts').addEventListener('click', () => { void this.openImportWizard(); });
    this.get('#open-known-hosts').addEventListener('click', () => { void this.openKnownHosts(); });
    this.get('#toggle-host-bulk').addEventListener('click', () => { void this.list.toggleSelectionMode(); });
    this.get('#export-hosts-csv').addEventListener('click', () => { void this.exportHosts('csv'); });
    this.get('#export-hosts-ssh').addEventListener('click', () => { void this.exportHosts('ssh-config'); });
    this.get('#account-action').addEventListener('click', async (event) => {
      if (!this.authenticated) return;
      event.preventDefault();
      try {
        const { redirect } = await api<{ redirect: string }>('/api/auth/logout', 'POST');
        location.assign(redirect);
      } catch (error) { this.notice(error instanceof Error ? error.message : bilingual('退出失败，请重试。', "Sign-out failed. Please try again.")); }
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-add]').forEach((button) => button.addEventListener('click', () => this.editor.open()));
    this.get('#host-search').addEventListener('input', () => this.list.renderList());
    this.get('#host-list').addEventListener('scroll', () => this.statusController.scheduleRefresh());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.statusController.pause();
      else void this.statusController.refresh(true);
    });
    this.get('#refresh-hosts').addEventListener('click', () => void this.refresh(true));
    this.get('#rail-overview').addEventListener('click', () => { void this.actions.navigate('home'); });
    this.get('#rail-files').addEventListener('click', () => { void this.actions.navigate('files'); });
    this.get('#rail-snippets').addEventListener('click', () => { void this.actions.navigate('snippets'); });
    this.get('#rail-keychain').addEventListener('click', () => { void this.actions.navigate('keychain'); });
    this.get('#rail-forward').addEventListener('click', () => { void this.actions.navigate('forward'); });
    this.get('#rail-recordings').addEventListener('click', () => { void this.actions.navigate('recordings'); });
    this.get('#rail-agent-cli').addEventListener('click', () => { void this.actions.navigate('agent-cli'); });
    this.get('#rail-batch').addEventListener('click', () => { void this.actions.navigate('batch'); });
    this.get('#rail-scheduled').addEventListener('click', () => { void this.actions.navigate('scheduled'); });
    this.get('#rail-ops').addEventListener('click', () => { void this.actions.navigate('ops'); });
    for (const id of ['#quick-connect', '#bottom-quick']) this.get(id).addEventListener('click', () => { void this.quickConnect(); });
    const rotationButton = this.get('#pause-globe');
    rotationButton.addEventListener('click', () => {
      // 初始和继续都遵循系统偏好，只有明确选择强制旋转后才忽略减少动画设置。
      this.rotation = this.rotation === 'paused' ? 'resumed'
        : this.rotation === 'resumed' ? 'forced' : 'paused';
      rotationButton.setAttribute('aria-pressed', String(this.paused));
      rotationButton.textContent = this.paused ? bilingual('继续旋转', "Resume rotation")
        : this.rotation === 'resumed' ? bilingual('强制旋转', "Force rotation") : bilingual('暂停旋转', "Pause rotation");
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
  }

  get layout(): HTMLElement { return this.get('.home-layout'); }
  get content(): HTMLElement { return this.get('.home-content'); }

  private updateGlobeRotation(): void {
    this.globe?.setActive(this.isHome && !this.paused, this.rotation === 'forced');
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T { return this.root.querySelector<T>(selector)!; }

  setAccount(account: { username: string }, provider: string): void {
    this.authenticated = true;
    this.authProvider = provider;
    this.get('#account-label').textContent = account.username;
    this.get('.account-avatar').textContent = account.username.slice(0, 1).toUpperCase();
    this.get('#auth-provider-label').textContent = provider === 'github' ? 'GitHub' : 'Access';
    const action = this.get<HTMLAnchorElement>('#account-action');
    action.textContent = bilingual('退出', "Sign out"); action.title = bilingual('退出登录', "Sign out"); action.href = '/api/auth/logout';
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
      } catch { this.get('#host-globe').textContent = bilingual('地图暂不可用，请从主机列表连接。', "The map is unavailable; connect from the host list."); }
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
    const hostIds = new Set(hosts.map((host) => host.id));
    this.statusController.prune(hostIds);
    this.alerts.prune(hostIds);
    this.list.render();
    this.globe?.setHosts(hosts);
    this.get('#region-count').textContent = bilingual(`${new Set(hosts.map((host) => host.location?.countryCode).filter(Boolean)).size} 个国家 / 地区`, `${new Set(hosts.map((host) => host.location?.countryCode).filter(Boolean)).size} countries / regions`);
    this.get('#host-total').textContent = bilingual(`${hosts.length} 台主机 · ${hosts.filter((host) => !host.location).length} 台位置未知`, `${hosts.length} hosts · ${hosts.filter((host) => !host.location).length} with unknown location`);
  }

  async refresh(forceStatus = false): Promise<void> {
    const button = this.get<HTMLButtonElement>('#refresh-hosts');
    button.disabled = true;
    try {
      const hosts = await this.actions.refresh();
      this.preferences.prune(hosts.map((host) => host.id));
      this.setHosts(hosts);
      this.get('#home-notice').hidden = true;
      if (forceStatus) void this.statusController.refresh(true);
    }
    catch (error) { this.notice(error instanceof Error ? error.message : bilingual('主机加载失败，请重试。', "Failed to load hosts. Please try again.")); }
    finally { button.disabled = false; }
  }

  showHome(): void {
    this.isHome = true; this.root.hidden = false;
    this.content.hidden = false;
    this.selectNavigation('rail-overview');
    this.globe?.refreshColors();
    this.updateGlobeRotation();
    if (this.authenticated && !this.globe) void this.mountGlobe();
    void this.statusController.refresh();
  }

  deactivateHome(): void {
    this.isHome = false;
    this.statusController.pause();
    this.globe?.setActive(false);
  }

  prepareWorkspace(): void {
    if (this.backup?.isOpen && !this.backup.isBusy) this.backup.close();
    if (this.importWizard?.isOpen && !this.importWizard.isBusy) this.importWizard.close();
    if (this.knownHosts?.isOpen && !this.knownHosts.isBusy) this.knownHosts.close();
    if (this.securityDialog?.open) this.securityDialog.close();
    this.commandMenu.close();
    this.palettePicker.close();
  }

  private async quickConnect(): Promise<void> {
    if (this.editor.isBusy) return;
    if (!this.actions.confirmLeaveFiles()) return;
    if (!(await this.actions.leaveWorkspace())) return;
    if (!(await this.actions.navigate('workspace'))) return;
    this.actions.quickConnect();
  }

  selectNavigation(id: string): void {
    this.root.querySelectorAll<HTMLElement>('.rail-item').forEach((button) => {
      button.classList.toggle('selected', button.id === id);
      if (button.id === id) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
  }

  handleSignedOut(): void {
    this.commandMenu.close();
    this.statusController.clear();
    this.alerts.reset();
    if (this.securityDialog?.open) this.securityDialog.close();
    if (this.knownHosts?.isOpen && !this.knownHosts.isBusy) this.knownHosts.close();
    if (this.importWizard?.isOpen && !this.importWizard.isBusy) this.importWizard.close();
    this.authenticated = false;
    this.authProvider = 'github';
    this.get('#account-label').textContent = bilingual('未登录', "Not signed in");
    const action = this.get<HTMLAnchorElement>('#account-action');
    action.href = '/auth/login'; action.textContent = bilingual('登录', "Sign in"); action.title = bilingual('管理员登录', "Administrator sign-in");
    this.setHosts([]);
    this.get('#host-list').textContent = bilingual('请点击右上角「登录」验证管理员身份。', "Click \"Sign in\" in the top right to verify your administrator identity.");
    this.root.querySelectorAll<HTMLButtonElement>('[data-add], #quick-connect, #bottom-quick, #rail-snippets, #rail-keychain, #rail-batch, #rail-scheduled, #rail-ops, #open-import-hosts, #toggle-host-bulk, #export-hosts-csv, #export-hosts-ssh').forEach((button) => { button.disabled = true; });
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

  private async openBackup(): Promise<void> {
    if (!this.authenticated || this.backup?.isBusy || this.backup?.isOpen || this.securityDialog?.open) return;
    this.commandMenu.close();
    let backup = this.backup;
    if (!backup) {
      if (this.backupLoading) return;
      const loading = this.loadBackupDialog();
      this.backupLoading = loading;
      try {
        backup = await loading;
      } catch {
        this.notice(bilingual('备份对话框加载失败，请刷新页面重试。', "Failed to load the backup dialog. Refresh the page and try again."));
        return;
      } finally {
        if (this.backupLoading === loading) this.backupLoading = null;
      }
    }
    if (!this.authenticated || backup.isOpen || backup.isBusy || this.securityDialog?.open) return;
    backup.open();
  }

  private async loadBackupDialog(): Promise<BackupDialog> {
    const [{ BackupDialog }, { backupDialogTemplate }] = await Promise.all([
      import('../hosts/backup/dialog'),
      import('../hosts/backup/view'),
    ]);
    if (!this.root.querySelector('#backup-dialog')) this.root.insertAdjacentHTML('beforeend', backupDialogTemplate());
    const backup = new BackupDialog(this.root, { refresh: () => this.refresh() });
    this.backup = backup;
    return backup;
  }

  /** 导出主机库（CSV / SSH config）：按需加载导出模块，均不含任何凭据。 */
  private async exportHosts(format: 'csv' | 'ssh-config'): Promise<void> {
    if (!this.authenticated || this.editor.isBusy) return;
    const button = this.get<HTMLButtonElement>(format === 'csv' ? '#export-hosts-csv' : '#export-hosts-ssh');
    button.disabled = true;
    try {
      const { downloadHostsExport } = await import('../hosts/bulk/panel');
      await downloadHostsExport(format);
      this.notice(format === 'csv'
        ? bilingual('已导出主机清单 CSV（仅元数据，不含任何凭据）。', "Host inventory CSV exported (metadata only, no credentials).")
        : bilingual('已导出 SSH config（仅连接元数据，不含凭据与 IdentityFile）。', "SSH config exported (connection metadata only, no credentials or IdentityFile)."));
    } catch (error) {
      this.notice(error instanceof Error ? error.message : bilingual('导出主机清单失败，请重试。', "Failed to export the host inventory. Please try again."));
    } finally {
      button.disabled = false;
    }
  }

  private async openImportWizard(): Promise<void> {
    if (!this.authenticated || this.importWizard?.isBusy || this.importWizard?.isOpen || this.securityDialog?.open
      || this.backup?.isOpen || this.knownHosts?.isOpen) return;
    this.commandMenu.close();
    let wizard = this.importWizard;
    if (!wizard) {
      if (this.importWizardLoading) return;
      this.importWizardLoading = this.loadImportWizard();
      try {
        wizard = await this.importWizardLoading;
      } catch {
        this.notice(bilingual('导入向导加载失败，请刷新页面重试。', "Failed to load the import wizard. Refresh the page and try again."));
        return;
      } finally {
        this.importWizardLoading = null;
      }
    }
    if (!this.authenticated || wizard.isOpen || wizard.isBusy || this.securityDialog?.open || this.backup?.isOpen || this.knownHosts?.isOpen) return;
    wizard.open();
  }

  private async loadImportWizard(): Promise<HostImportWizard> {
    const [{ HostImportWizard }, { hostImportDialogTemplate }] = await Promise.all([
      import('../hosts/import/wizard'),
      import('../hosts/import/view'),
    ]);
    if (!this.root.querySelector('#host-import-dialog')) this.root.insertAdjacentHTML('beforeend', hostImportDialogTemplate());
    const wizard = new HostImportWizard(this.root, {
      hosts: () => this.hosts,
      refresh: () => this.refresh(),
    });
    this.importWizard = wizard;
    return wizard;
  }

  private async openKnownHosts(): Promise<void> {
    if (!this.authenticated || this.knownHosts?.isBusy || this.knownHosts?.isOpen || this.securityDialog?.open || this.backup?.isOpen) return;
    this.commandMenu.close();
    let dialog = this.knownHosts;
    if (!dialog) {
      if (this.knownHostsLoading) return;
      const loading = this.loadKnownHostsDialog();
      this.knownHostsLoading = loading;
      try {
        dialog = await loading;
      } catch {
        this.notice(bilingual('known_hosts 对话框加载失败，请刷新页面重试。', "Failed to load the known_hosts dialog. Refresh the page and try again."));
        return;
      } finally {
        if (this.knownHostsLoading === loading) this.knownHostsLoading = null;
      }
    }
    if (!this.authenticated || dialog.isOpen || dialog.isBusy || this.securityDialog?.open || this.backup?.isOpen) return;
    dialog.open();
  }

  private async loadKnownHostsDialog(): Promise<KnownHostsDialog> {
    const { KnownHostsDialog, knownHostsDialogTemplate } = await import('../hosts/known-hosts-dialog');
    if (!this.root.querySelector('#known-hosts-dialog')) this.root.insertAdjacentHTML('beforeend', knownHostsDialogTemplate());
    const dialog = new KnownHostsDialog(this.root, {
      hosts: () => this.hosts,
      visibleHostIds: () => [...this.root.querySelectorAll<HTMLElement>('#host-list .host-row[data-host-id]')]
        .map((row) => row.dataset.hostId ?? '').filter(Boolean),
      refresh: () => this.refresh(),
    });
    this.knownHosts = dialog;
    return dialog;
  }

  private async openSecurityDialog(): Promise<void> {
    if (!this.authenticated || this.securityDialog?.open || this.editor.isOpen || this.backup?.isOpen) return;
    this.commandMenu.close();
    if (!this.securityDialog) {
      if (this.securityLoading) return;
      const loading = this.loadSecurityDialog();
      this.securityLoading = loading;
      try {
        const dialog = await loading;
        if (!this.authenticated || dialog.open || this.editor.isOpen || this.backup?.isOpen) return;
        dialog.openDialog();
      } catch {
        this.notice(bilingual('安全中心加载失败，请刷新页面重试。', "Failed to load Security & audit. Refresh the page and try again."));
      } finally {
        if (this.securityLoading === loading) this.securityLoading = null;
      }
      return;
    }
    this.securityDialog.openDialog();
  }

  private async loadSecurityDialog(): Promise<SecurityDialog> {
    const [{ SecurityDialog }, keychain] = await Promise.all([
      import('../security/dialog'),
      this.actions.loadKeychain(),
    ]);
    const dialog = new SecurityDialog((targetType, targetId) => {
      if (!targetId) return null;
      if (targetType === 'host') return this.hosts.find((host) => host.id === targetId)?.name ?? null;
      if (targetType === 'keychain') return keychain.keys.find((key) => key.id === targetId)?.name ?? null;
      return null;
    }, {
      provider: () => this.authProvider,
      hosts: () => this.hosts.map((host) => ({ id: host.id, name: host.name })),
    });
    this.root.append(dialog.root);
    applyLanguageAttributes();
    this.securityDialog = dialog;
    return dialog;
  }
}
