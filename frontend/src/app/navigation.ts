import { api } from '../shared/cloud-api';
import { bilingual } from '../shared/i18n.ts';
import type { HostStore } from '../features/hosts/store';
import type { CloudHost } from '../../../src/shared/host-contracts';
import { hasConnectionLinkParameters } from '../features/workspace/connection-link';
import type { AppShell } from './shell';
import { Router, type NavigationContext } from './router';
import { matchRoute, routePath, type RouteLocation, type RouteName, type RouteParams } from './routes';

export interface AppNavigationDeps {
  shell: AppShell;
  hostStore: HostStore;
  connectHost(host: CloudHost, isActive: () => boolean): Promise<void>;
  beginLinkLoading(): void;
  endLinkLoading(): void;
  confirmLeaveFiles(): boolean;
  leaveWorkspace(force?: boolean): Promise<boolean>;
}

/** 应用导航控制器：把地址栏路由映射到视图、守卫、认证与直达主机连接。 */
export class AppNavigator {
  private readonly router: Router;
  private authenticated = false;
  private activation = 0;

  constructor(private readonly deps: AppNavigationDeps) {
    this.router = new Router({
      home: 'home',
      guard: (to, from, context) => this.beforeNavigate(to, from, context),
      onChange: (to, from) => this.activate(to, from),
    });
  }

  async boot(): Promise<void> {
    window.addEventListener('auth-required', this.onAuthRequired);
    const initial = matchRoute(location.pathname);
    if (initial?.name === 'connect') {
      // 直达路由先展示工作台加载态，不等待首页主机列表、地球或状态探测。
      document.body.dataset.route = 'workspace';
      await this.deps.shell.showWorkspace(false);
      this.deps.beginLinkLoading();
    } else {
      document.body.dataset.route = 'home';
      await this.deps.shell.showHome();
    }

    try {
      const { account, provider } = await api<{ account: { username: string }; provider: string }>('/api/auth/me');
      this.authenticated = true;
      this.deps.shell.setAccount(account, provider);
    } catch (error) {
      this.authenticated = false;
      this.deps.endLinkLoading();
      this.deps.shell.handleSignedOut();
      this.deps.shell.notice(error instanceof Error ? error.message : bilingual('无法验证管理员身份。', 'Could not verify the administrator.'));
    }

    const current = matchRoute(location.pathname);
    // 未知地址、未登录的非首页地址以及无预填参数的 /workspace 都回到主机总览；
    // 连接链接携带安全参数时保留工作台路由，由连接表单读取预填字段。
    const workspaceLink = current?.name === 'workspace' && hasConnectionLinkParameters(location.search);
    if (!current || (!this.authenticated && current.name !== 'home') || (current.name === 'workspace' && !workspaceLink)) {
      history.replaceState(null, '', routePath('home'));
    }
    await this.router.start();
  }

  navigate(name: RouteName, params?: RouteParams): Promise<boolean> {
    return this.router.navigate(name, params);
  }

  private readonly onAuthRequired = (): void => {
    if (!this.authenticated) return;
    this.authenticated = false;
    this.activation++;
    this.deps.endLinkLoading();
    this.deps.shell.handleSignedOut();
    void this.router.navigate('home', undefined, { replace: true, force: true });
  };

  private async beforeNavigate(to: RouteLocation, from: RouteLocation | null, context: NavigationContext): Promise<boolean> {
    if (context.source === 'start') return true;
    if (!this.authenticated) return to.name === 'home';
    if (!from || from.name === to.name) return true;

    const skipsConfirm = (from.name === 'workspace' && to.name === 'files')
      || (from.name === 'files' && to.name === 'workspace');
    if (!skipsConfirm && from.name !== 'home' && !this.deps.confirmLeaveFiles()) return false;
    if (to.name === 'home' && from.name !== 'home') {
      if (!(await this.deps.leaveWorkspace())) return false;
    }
    return true;
  }

  private async activate(to: RouteLocation, from: RouteLocation | null): Promise<void> {
    const generation = ++this.activation;
    document.body.dataset.route = to.name === 'connect' ? 'workspace' : to.name;
    if (from?.name === 'connect' && to.name !== 'connect') this.deps.endLinkLoading();
    switch (to.name) {
      case 'home':
        await this.deps.shell.enterHome();
        return;
      case 'workspace':
        await this.deps.shell.showWorkspace();
        return;
      case 'files':
        await this.deps.shell.showFiles();
        return;
      case 'snippets':
        await this.deps.shell.showSnippets();
        return;
      case 'forward':
        await this.deps.shell.showForwarding();
        return;
      case 'keychain':
        await this.deps.shell.showKeychain();
        return;
      case 'recordings':
        await this.deps.shell.showRecordings();
        return;
      case 'agent-cli':
        await this.deps.shell.showAgentCli();
        return;
      case 'batch':
        await this.deps.shell.showBatch();
        return;
      case 'scheduled':
        await this.deps.shell.showScheduled();
        return;
      case 'ops':
        await this.deps.shell.showOps();
        return;
      case 'connect':
        await this.enterConnect(to.params.hostId ?? '', generation);
        return;
    }
  }

  private async enterConnect(hostId: string, generation: number): Promise<void> {
    await this.deps.shell.showWorkspace(false);
    this.deps.beginLinkLoading();
    let host: CloudHost | null;
    try {
      host = await this.deps.hostStore.lookupHost(hostId);
    } catch (error) {
      if (generation !== this.activation) return;
      await this.recoverFromConnect(error instanceof Error ? error.message : bilingual('读取主机失败。', 'Failed to load hosts.'));
      return;
    }
    if (generation !== this.activation) {
      this.deps.endLinkLoading();
      return;
    }
    if (!host) {
      await this.recoverFromConnect(bilingual('链接中的主机不存在或已删除。', 'The host in this link does not exist or was deleted.'));
      return;
    }
    try {
      await this.deps.connectHost(host, () => generation === this.activation && this.authenticated);
    } catch (error) {
      if (generation !== this.activation) {
        this.deps.endLinkLoading();
        return;
      }
      await this.recoverFromConnect(error instanceof Error ? error.message : bilingual('连接准备失败。', 'Failed to prepare the connection.'));
      return;
    }
    if (generation !== this.activation) {
      this.deps.endLinkLoading();
      return;
    }
    this.deps.endLinkLoading();
    this.deps.shell.recordHostOpen(host.id);
    await this.router.navigate('workspace', undefined, { replace: true, notify: false });
  }

  private async recoverFromConnect(message: string): Promise<void> {
    this.deps.endLinkLoading();
    await this.router.navigate('home', undefined, { replace: true, force: true });
    this.deps.shell.notice(message);
  }
}
