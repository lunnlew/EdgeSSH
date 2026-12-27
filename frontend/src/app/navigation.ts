import { api } from '../cloud-api';
import type { Dashboard } from '../dashboard';
import type { HostStore } from '../features/hosts/store';
import type { CloudHost } from '../../../src/shared/host-contracts';
import { Router, type NavigationContext } from './router';
import { matchRoute, routePath, type RouteLocation, type RouteName, type RouteParams } from './routes';

export interface AppNavigationDeps {
  dashboard: Dashboard;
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
      this.deps.dashboard.showWorkspace(false);
      this.deps.beginLinkLoading();
    } else {
      document.body.dataset.route = 'home';
      this.deps.dashboard.showHome();
    }

    try {
      const { account, provider } = await api<{ account: { username: string }; provider: string }>('/api/auth/me');
      this.authenticated = true;
      this.deps.dashboard.setAccount(account, provider);
    } catch (error) {
      this.authenticated = false;
      this.deps.endLinkLoading();
      this.deps.dashboard.handleSignedOut();
      this.deps.dashboard.notice(error instanceof Error ? error.message : '无法验证管理员身份。');
    }

    const current = matchRoute(location.pathname);
    // 未知地址、未登录的非首页地址以及新页面打开的 /workspace 都回到主机总览。
    if (!current || (!this.authenticated && current.name !== 'home') || current.name === 'workspace') {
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
    this.deps.dashboard.handleSignedOut();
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
        await this.deps.dashboard.enterHome();
        return;
      case 'workspace':
        this.deps.dashboard.showWorkspace();
        return;
      case 'files':
        this.deps.dashboard.showFiles();
        return;
      case 'snippets':
        this.deps.dashboard.showSnippets();
        return;
      case 'forward':
        this.deps.dashboard.showForwarding();
        return;
      case 'keychain':
        this.deps.dashboard.showKeychain();
        return;
      case 'agent-cli':
        this.deps.dashboard.showAgentCli();
        return;
      case 'connect':
        await this.enterConnect(to.params.hostId ?? '', generation);
        return;
    }
  }

  private async enterConnect(hostId: string, generation: number): Promise<void> {
    this.deps.dashboard.showWorkspace(false);
    this.deps.beginLinkLoading();
    let host: CloudHost | null;
    try {
      host = await this.deps.hostStore.lookupHost(hostId);
    } catch (error) {
      if (generation !== this.activation) return;
      await this.recoverFromConnect(error instanceof Error ? error.message : '读取主机失败。');
      return;
    }
    if (generation !== this.activation) {
      this.deps.endLinkLoading();
      return;
    }
    if (!host) {
      await this.recoverFromConnect('链接中的主机不存在或已删除。');
      return;
    }
    try {
      await this.deps.connectHost(host, () => generation === this.activation && this.authenticated);
    } catch (error) {
      if (generation !== this.activation) {
        this.deps.endLinkLoading();
        return;
      }
      await this.recoverFromConnect(error instanceof Error ? error.message : '连接准备失败。');
      return;
    }
    if (generation !== this.activation) {
      this.deps.endLinkLoading();
      return;
    }
    this.deps.endLinkLoading();
    this.deps.dashboard.recordHostOpen(host.id);
    await this.router.navigate('workspace', undefined, { replace: true, notify: false });
  }

  private async recoverFromConnect(message: string): Promise<void> {
    this.deps.endLinkLoading();
    await this.router.navigate('home', undefined, { replace: true, force: true });
    this.deps.dashboard.notice(message);
  }
}
