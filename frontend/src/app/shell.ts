import { createElement, KeyRound, Bot } from 'lucide';
import type { CloudHost } from '../../../src/shared/host-contracts';
import type { HomePage } from '../features/home/home-page';
import type { FilePage } from '../features/files/page';
import type { Snippets } from '../snippets';
import type { Keychain } from '../keychain';
import type { ForwardPage } from '../forward-page';
import { AgentCliPage } from '../agent-cli-page';
import type { RouteName, RouteParams } from './routes';

export interface AppShellPages {
  home: HomePage;
  files: FilePage;
  snippets: Snippets;
  forwarding: ForwardPage;
  keychain: Keychain;
  agentCli: AgentCliPage;
}

export interface AppShellActions {
  navigate(name: RouteName, params?: RouteParams): Promise<boolean>;
  leaveWorkspace(force?: boolean): Promise<boolean>;
}

/** 路由视图外壳：挂载总览内嵌页面、切换首页/管理页/工作台可见性并处理登录失效。 */
export class AppShell {
  constructor(
    private readonly pages: AppShellPages,
    private readonly actions: AppShellActions,
  ) {
    pages.home.layout.append(pages.files.root, pages.snippets.page, pages.forwarding.root, pages.keychain.root, pages.agentCli.root);
    pages.home.root.querySelector('#rail-keychain')!.prepend(createElement(KeyRound));
    pages.home.root.querySelector('#rail-agent-cli')!.prepend(createElement(Bot));

    const topbar = document.querySelector('#app .topbar-actions')!;
    const back = document.createElement('button');
    back.className = 'icon-button home-back'; back.textContent = '← 主机总览'; back.type = 'button';
    back.addEventListener('click', () => { void actions.navigate('home'); });
    topbar.prepend(back);
    const files = document.createElement('button');
    files.className = 'icon-button home-back'; files.textContent = '文件管理'; files.type = 'button';
    files.addEventListener('click', () => { void actions.navigate('files'); });
    topbar.prepend(files);
    const forwarding = document.createElement('button');
    forwarding.className = 'icon-button home-back'; forwarding.textContent = '端口转发'; forwarding.type = 'button';
    forwarding.addEventListener('click', () => { void actions.navigate('forward'); });
    topbar.append(forwarding);
  }

  setAccount(account: { username: string }, provider: string): void {
    this.pages.home.setAccount(account, provider);
    this.pages.agentCli.setProvider(provider);
  }

  async enterHome(options: { refresh?: boolean } = {}): Promise<void> {
    this.hidePages();
    document.getElementById('app')!.hidden = true;
    await this.pages.home.enterHome(options);
  }

  showHome(): void {
    this.hidePages();
    document.getElementById('app')!.hidden = true;
    this.pages.home.showHome();
  }

  showWorkspace(loadSnippets = true): void {
    this.pages.home.prepareWorkspace();
    this.hidePages();
    this.pages.home.deactivateHome();
    this.pages.home.root.hidden = true;
    document.getElementById('app')!.hidden = false;
    window.dispatchEvent(new Event('resize'));
    if (loadSnippets) this.pages.snippets.load();
  }

  showFiles(): void {
    this.pages.agentCli.hide();
    this.pages.keychain.hide();
    this.pages.forwarding.hide();
    this.pages.snippets.hide();
    this.pages.home.deactivateHome();
    this.pages.home.root.hidden = false;
    this.pages.home.content.hidden = true;
    document.getElementById('app')!.hidden = true;
    this.pages.home.selectNavigation('rail-files');
    this.pages.files.show();
  }

  showSnippets(): void {
    this.pages.agentCli.hide();
    this.pages.keychain.hide();
    this.pages.forwarding.hide();
    // 仅切换视图，不结束 SSH；在片段页编辑后可回到同一会话。
    this.pages.files.hide();
    this.pages.home.deactivateHome();
    this.pages.home.root.hidden = false;
    this.pages.home.content.hidden = true;
    document.getElementById('app')!.hidden = true;
    this.pages.home.selectNavigation('rail-snippets');
    this.pages.snippets.show();
  }

  showForwarding(): void {
    this.pages.agentCli.hide();
    this.pages.keychain.hide();
    this.pages.files.hide();
    this.pages.snippets.hide();
    this.pages.home.deactivateHome();
    this.pages.home.root.hidden = false;
    this.pages.home.content.hidden = true;
    document.getElementById('app')!.hidden = true;
    this.pages.home.selectNavigation('rail-forward');
    this.pages.forwarding.show();
  }

  showKeychain(): void {
    this.pages.agentCli.hide();
    this.pages.files.hide();
    this.pages.snippets.hide();
    this.pages.forwarding.hide();
    this.pages.home.deactivateHome();
    this.pages.home.root.hidden = false;
    this.pages.home.content.hidden = true;
    document.getElementById('app')!.hidden = true;
    this.pages.home.selectNavigation('rail-keychain');
    this.pages.home.root.querySelector('#rail-keychain')!.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.pages.keychain.show();
  }

  showAgentCli(): void {
    this.pages.files.hide();
    this.pages.snippets.hide();
    this.pages.forwarding.hide();
    this.pages.keychain.hide();
    this.pages.home.deactivateHome();
    this.pages.home.root.hidden = false;
    this.pages.home.content.hidden = true;
    document.getElementById('app')!.hidden = true;
    this.pages.home.selectNavigation('rail-agent-cli');
    this.pages.home.root.querySelector('#rail-agent-cli')!.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.pages.agentCli.show();
  }

  handleSignedOut(): void {
    // Authentication revocation must not be blocked by an unsavable draft.
    void this.actions.leaveWorkspace(true);
    this.pages.snippets.clear();
    this.pages.keychain.clear();
    this.pages.home.handleSignedOut();
    this.showHome();
  }

  setHosts(hosts: CloudHost[]): void {
    this.pages.files.setHosts(hosts);
    this.pages.forwarding.setHosts(hosts);
    this.pages.home.setHosts(hosts);
  }

  recordHostOpen(hostId: string): void {
    this.pages.home.recordHostOpen(hostId);
  }

  notice(message: string): void {
    this.pages.home.notice(message);
  }

  private hidePages(): void {
    this.pages.agentCli.hide();
    this.pages.keychain.hide();
    this.pages.forwarding.hide();
    this.pages.files.hide();
    this.pages.snippets.hide();
  }
}
