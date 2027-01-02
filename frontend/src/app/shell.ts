import type { CloudHost } from '../../../src/shared/host-contracts';
import type { HomePage } from '../features/home/home-page';
import type { FilePage } from '../features/files/page';
import type { Snippets } from '../features/snippets/page';
import type { Keychain } from '../features/keychain/page';
import type { ForwardPage } from '../features/forward/page';
import type { AgentCliPage } from '../features/agent-cli/page';
import type { RecordingsPage } from '../features/recordings/page';
import type { BatchConsolePage } from '../features/batch/page';
import type { ScheduledJobsPage } from '../features/scheduled/page';
import type { OpsStatusPage } from '../features/ops/page';
import type { RouteName, RouteParams } from './routes';
import { bilingual } from '../shared/i18n.ts';

export interface AppShellPages {
  home: HomePage;
  files: FilePage;
  snippets: Snippets;
  forwarding: ForwardPage;
  keychain: Keychain;
  recordings: RecordingsPage;
  agentCli: AgentCliPage;
  batch: BatchConsolePage;
  scheduled: ScheduledJobsPage;
  ops: OpsStatusPage;
}

export type AppShellPageName = keyof AppShellPages;
export type AppShellPageLoaders = { [Name in AppShellPageName]: () => Promise<AppShellPages[Name]> };

export interface AppShellActions {
  navigate(name: RouteName, params?: RouteParams): Promise<boolean>;
  leaveWorkspace(force?: boolean): Promise<boolean>;
  ensureWorkspace(): Promise<void>;
  notify(message: string): void;
}

function authProviderLabel(provider: string): string {
  return provider === 'github' ? 'GitHub' : provider === 'oidc' ? 'OIDC' : 'Access';
}

// 批量控制台、定时任务与运维状态中心仅按需动态 import，不加入首页空闲预加载列表，以控制首屏代码体积。
const MANAGEMENT_PAGES: AppShellPageName[] = ['files', 'snippets', 'keychain', 'forwarding', 'recordings', 'agentCli', 'batch', 'scheduled', 'ops'];
const PREFETCH_PAGES = MANAGEMENT_PAGES.filter((name) => name !== 'batch' && name !== 'scheduled' && name !== 'ops');
const PREFETCH_TIMEOUT_MS = 1500;

/** 路由视图外壳：按路由懒加载页面、空闲时后台预加载管理页、挂载总览内嵌页面并处理登录失效。 */
export class AppShell {
  private readonly loaded: Partial<AppShellPages> = {};
  private readonly loading = new Map<AppShellPageName, Promise<AppShellPages[AppShellPageName]>>();
  private readonly mounted = new Set<AppShellPageName>();
  private hosts: CloudHost[] | null = null;
  private account: { account: { username: string }; provider: string } | null = null;
  private signedOut = false;
  private pendingNotice?: string;
  private homeChromeReady = false;
  private viewToken = 0;
  private prefetchGeneration = 0;
  private prefetchActive = false;
  private cancelPrefetch?: () => void;

  constructor(
    private readonly loaders: AppShellPageLoaders,
    private readonly actions: AppShellActions,
  ) {
    const topbar = document.querySelector('#app .topbar-actions')!;
    const back = document.createElement('button');
    back.className = 'icon-button home-back'; back.type = 'button';
    back.addEventListener('click', () => { void actions.navigate('home'); });
    topbar.prepend(back);
    const files = document.createElement('button');
    files.className = 'icon-button home-back'; files.type = 'button';
    files.addEventListener('click', () => { void actions.navigate('files'); });
    topbar.prepend(files);
    const forwarding = document.createElement('button');
    forwarding.className = 'icon-button home-back'; forwarding.type = 'button';
    forwarding.addEventListener('click', () => { void actions.navigate('forward'); });
    topbar.append(forwarding);
    // 顶栏快捷入口由脚本动态创建，语言切换时需同步刷新文案（与 data-i18n 静态节点一致）。
    const applyTopbarLanguage = (): void => {
      back.textContent = bilingual('← 主机总览', '← Hosts');
      files.textContent = bilingual('文件管理', 'Files');
      forwarding.textContent = bilingual('端口转发', 'Forwarding');
    };
    applyTopbarLanguage();
    window.addEventListener('edgessh:language-change', applyTopbarLanguage);
  }

  private load<K extends AppShellPageName>(name: K, background = false): Promise<AppShellPages[K]> {
    const ready = this.loaded[name];
    if (ready) return Promise.resolve(ready as AppShellPages[K]);
    let pending = this.loading.get(name);
    if (!pending) {
      pending = this.loaders[name]().then((page) => {
        (this.loaded as Record<string, unknown>)[name] = page;
        this.loading.delete(name);
        this.onPageLoaded(name);
        return page;
      }, (error: unknown) => {
        this.loading.delete(name);
        throw error;
      });
      this.loading.set(name, pending);
    }
    if (background) return pending as Promise<AppShellPages[K]>;
    return pending.catch((error: unknown) => {
      this.actions.notify(error instanceof Error
        ? bilingual(`页面加载失败：${error.message}`, `Failed to load page: ${error.message}`)
        : bilingual('页面加载失败，请刷新页面重试。', 'Failed to load the page. Refresh the page and try again.'));
      throw error;
    }) as Promise<AppShellPages[K]>;
  }

  /** 首页就绪后利用空闲时间依次装配管理页，让主导航点击不再等待模块下载与构造。 */
  private schedulePagePrefetch(): void {
    if (!this.account || this.signedOut || this.prefetchActive || this.cancelPrefetch) return;
    const generation = this.prefetchGeneration;
    const start = (): void => {
      this.cancelPrefetch = undefined;
      if (generation !== this.prefetchGeneration || !this.account || this.signedOut) return;
      this.prefetchActive = true;
      void this.prefetchPages(generation);
    };
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(start, { timeout: PREFETCH_TIMEOUT_MS });
      this.cancelPrefetch = () => window.cancelIdleCallback(id);
    } else {
      const id = window.setTimeout(start, 0);
      this.cancelPrefetch = () => window.clearTimeout(id);
    }
  }

  private async prefetchPages(generation: number): Promise<void> {
    try {
      for (const name of PREFETCH_PAGES) {
        if (generation !== this.prefetchGeneration || !this.account || this.signedOut) return;
        await this.load(name, true).catch(() => {});
      }
    } finally {
      if (generation === this.prefetchGeneration) this.prefetchActive = false;
    }
  }

  private onPageLoaded(name: AppShellPageName): void {
    if (name === 'home') {
      const home = this.loaded.home!;
      if (!this.homeChromeReady) {
        this.homeChromeReady = true;
        void import('./rail-icons').then(({ mountRailIcons }) => { mountRailIcons(home.root); });
      }
      if (this.signedOut) home.handleSignedOut();
      else if (this.account) {
        home.setAccount(this.account.account, this.account.provider);
        this.syncAuthProviderLabel(home.root, this.account.provider);
      }
      if (this.hosts) home.setHosts(this.hosts);
      if (this.pendingNotice !== undefined) {
        const message = this.pendingNotice;
        this.pendingNotice = undefined;
        home.notice(message);
      }
      this.mountLoadedPages();
      return;
    }
    if (name === 'files' && this.hosts) this.loaded.files!.setHosts(this.hosts);
    if (name === 'forwarding' && this.hosts) this.loaded.forwarding!.setHosts(this.hosts);
    if (name === 'batch' && this.hosts) this.loaded.batch!.setHosts(this.hosts);
    if (name === 'scheduled' && this.hosts) this.loaded.scheduled!.setHosts(this.hosts);
    if (name === 'agentCli' && this.account) this.loaded.agentCli!.setProvider(this.account.provider);
    this.mountPage(name);
  }

  private mountPage(name: AppShellPageName): void {
    const home = this.loaded.home;
    if (!home || name === 'home' || this.mounted.has(name)) return;
    const node = name === 'files' ? this.loaded.files?.root
      : name === 'snippets' ? this.loaded.snippets?.page
        : name === 'forwarding' ? this.loaded.forwarding?.root
          : name === 'keychain' ? this.loaded.keychain?.root
            : name === 'recordings' ? this.loaded.recordings?.root
              : name === 'batch' ? this.loaded.batch?.root
                : name === 'scheduled' ? this.loaded.scheduled?.root
                  : name === 'ops' ? this.loaded.ops?.root
                    : this.loaded.agentCli?.root;
    if (!node) return;
    home.layout.append(node);
    this.mounted.add(name);
  }

  private mountLoadedPages(): void {
    for (const name of MANAGEMENT_PAGES) this.mountPage(name);
  }

  setAccount(account: { username: string }, provider: string): void {
    this.signedOut = false;
    this.account = { account, provider };
    const home = this.loaded.home;
    if (home) {
      home.setAccount(account, provider);
      this.syncAuthProviderLabel(home.root, provider);
    }
    this.loaded.agentCli?.setProvider(provider);
  }

  private syncAuthProviderLabel(root: ParentNode, provider: string): void {
    const label = root.querySelector('#auth-provider-label');
    if (label) label.textContent = authProviderLabel(provider);
  }

  async enterHome(options: { refresh?: boolean } = {}): Promise<void> {
    const token = ++this.viewToken;
    const home = await this.load('home');
    if (token !== this.viewToken) return;
    this.hidePages();
    document.getElementById('app')!.hidden = true;
    await home.enterHome(options);
    if (token === this.viewToken) this.schedulePagePrefetch();
  }

  async showHome(): Promise<void> {
    const token = ++this.viewToken;
    const home = await this.load('home');
    if (token !== this.viewToken) return;
    this.hidePages();
    document.getElementById('app')!.hidden = true;
    home.showHome();
  }

  async showWorkspace(loadSnippets = true): Promise<void> {
    const token = ++this.viewToken;
    await this.actions.ensureWorkspace();
    if (token !== this.viewToken) return;
    const home = this.loaded.home;
    home?.prepareWorkspace();
    this.hidePages();
    home?.deactivateHome();
    if (home) home.root.hidden = true;
    document.getElementById('app')!.hidden = false;
    window.dispatchEvent(new Event('resize'));
    // 代码片段模块按需加载：浮窗在模块到达后挂到终端，不阻塞工作台与直连流程。
    void this.load('snippets').then((snippets) => {
      if (token === this.viewToken && loadSnippets) snippets.load();
    }, () => {});
  }

  async showFiles(): Promise<void> {
    const token = ++this.viewToken;
    const [home, files] = await Promise.all([this.load('home'), this.load('files')]);
    if (token !== this.viewToken) return;
    this.showManagement(home, 'rail-files');
    files.show();
  }

  async showSnippets(): Promise<void> {
    const token = ++this.viewToken;
    const [home, snippets] = await Promise.all([this.load('home'), this.load('snippets')]);
    if (token !== this.viewToken) return;
    // 仅切换视图，不结束 SSH；在片段页编辑后可回到同一会话。
    this.showManagement(home, 'rail-snippets');
    snippets.show();
  }

  async showForwarding(): Promise<void> {
    const token = ++this.viewToken;
    const [home, forwarding] = await Promise.all([this.load('home'), this.load('forwarding')]);
    if (token !== this.viewToken) return;
    this.showManagement(home, 'rail-forward');
    forwarding.show();
  }

  async showKeychain(): Promise<void> {
    const token = ++this.viewToken;
    const [home, keychain] = await Promise.all([this.load('home'), this.load('keychain')]);
    if (token !== this.viewToken) return;
    this.showManagement(home, 'rail-keychain');
    home.root.querySelector('#rail-keychain')!.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    keychain.show();
  }

  async showRecordings(): Promise<void> {
    const token = ++this.viewToken;
    const [home, recordings] = await Promise.all([this.load('home'), this.load('recordings')]);
    if (token !== this.viewToken) return;
    this.showManagement(home, 'rail-recordings');
    home.root.querySelector('#rail-recordings')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    recordings.show();
  }

  async showBatch(): Promise<void> {
    const token = ++this.viewToken;
    const [home, batch] = await Promise.all([this.load('home'), this.load('batch')]);
    if (token !== this.viewToken) return;
    this.showManagement(home, 'rail-batch');
    batch.show();
  }

  async showScheduled(): Promise<void> {
    const token = ++this.viewToken;
    const [home, scheduled] = await Promise.all([this.load('home'), this.load('scheduled')]);
    if (token !== this.viewToken) return;
    this.showManagement(home, 'rail-scheduled');
    scheduled.show();
  }

  async showOps(): Promise<void> {
    const token = ++this.viewToken;
    const [home, ops] = await Promise.all([this.load('home'), this.load('ops')]);
    if (token !== this.viewToken) return;
    this.showManagement(home, 'rail-ops');
    ops.show();
  }

  async showAgentCli(): Promise<void> {
    const token = ++this.viewToken;
    const [home, agentCli] = await Promise.all([this.load('home'), this.load('agentCli')]);
    if (token !== this.viewToken) return;
    this.showManagement(home, 'rail-agent-cli');
    home.root.querySelector('#rail-agent-cli')!.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    agentCli.show();
  }

  handleSignedOut(): void {
    // Authentication revocation must not be blocked by an unsavable draft.
    void this.actions.leaveWorkspace(true);
    this.prefetchGeneration++;
    this.cancelPrefetch?.();
    this.cancelPrefetch = undefined;
    this.prefetchActive = false;
    this.signedOut = true;
    this.account = null;
    this.hosts = null;
    this.loaded.snippets?.clear();
    this.loaded.keychain?.clear();
    this.loaded.home?.handleSignedOut();
    void this.showHome().catch(() => {});
  }

  setHosts(hosts: CloudHost[]): void {
    this.hosts = hosts;
    this.loaded.files?.setHosts(hosts);
    this.loaded.forwarding?.setHosts(hosts);
    this.loaded.batch?.setHosts(hosts);
    this.loaded.scheduled?.setHosts(hosts);
    this.loaded.home?.setHosts(hosts);
  }

  recordHostOpen(hostId: string): void {
    if (this.loaded.home) this.loaded.home.recordHostOpen(hostId);
    // 直达路由可能尚未加载首页；最近连接偏好直接落盘，首页稍后创建时会从存储读取。
    else void import('../shared/host-preferences').then(({ HostPreferences }) => new HostPreferences().recordRecent(hostId));
  }

  notice(message: string): void {
    if (this.loaded.home) this.loaded.home.notice(message);
    else this.pendingNotice = message;
  }

  private showManagement(home: HomePage, navigationId: string): void {
    this.hidePages();
    home.deactivateHome();
    home.root.hidden = false;
    home.content.hidden = true;
    document.getElementById('app')!.hidden = true;
    home.selectNavigation(navigationId);
  }

  private hidePages(): void {
    this.loaded.agentCli?.hide();
    this.loaded.recordings?.hide();
    this.loaded.keychain?.hide();
    this.loaded.forwarding?.hide();
    this.loaded.files?.hide();
    this.loaded.snippets?.hide();
    this.loaded.ops?.hide();
    this.loaded.scheduled?.hide();
  }
}
