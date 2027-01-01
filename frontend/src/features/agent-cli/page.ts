import { Copy, ExternalLink, createElement } from 'lucide';
import './page.css';
import { bilingual } from '../../shared/i18n.ts';
import { agentCliTemplate, providerCopy } from './view';

export class AgentCliPage {
  readonly root = document.createElement('section');

  constructor() {
    this.root.className = 'agent-cli-page';
    this.root.hidden = true;
    this.root.setAttribute('aria-labelledby', 'agent-cli-heading');
    this.root.innerHTML = agentCliTemplate();

    const commands: Record<string, string> = {
      install: 'npm install --global @karoy/edgessh',
      login: `edgessh login --url ${location.origin}\nedgessh status\nedgessh hosts`,
      agent: `Use EdgeSSH CLI for this workspace: ${location.origin}\n` +
        'List hosts with edgessh hosts. Run commands with edgessh exec HOST_ID --json -- \'command\'.\n' +
        'Only use hosts and actions allowed by your CLI token.\n' +
        'Use edgessh ls/get/put for files; for native OpenSSH clients use sftp -S edgessh-sftp HOST_ID or scp -S edgessh-sftp (SFTP subsystem only, 600-second limit, no retries; set EDGESSH_HOST when the destination is not the host name). Keep output small and check exit codes.\n' +
        'Ask the user to sign in when authentication expires. Never read or display Access tokens, CLI tokens or SSH private keys.\n' +
        'Ask the user to verify unknown/changed host keys; do not use --accept-new on your own.\n' +
        'Only modify authorized paths. Back up before overwriting, verify changes, and clean up test files. Do not automatically retry remote commands.',
      commands: 'edgessh hosts\nedgessh exec HOST_ID --json -- \'uname -a; df -h\'\n' +
        'edgessh ls HOST_ID /var/log\nedgessh get HOST_ID /var/log/app.log ./app.log\n' +
        'edgessh put HOST_ID ./config.json /tmp/config.json\n' +
        'edgessh forward HOST_ID --local 8080:127.0.0.1:80\n' +
        'sftp -S edgessh-sftp HOST_ID\n' +
        'EDGESSH_HOST=HOST_ID scp -S edgessh-sftp ./file.txt user@host.example.com:/tmp/file.txt',
    };
    for (const [name, command] of Object.entries(commands)) {
      this.root.querySelector(`[data-command="${name}"]`)!.textContent = command;
    }
    this.root.querySelector('[data-docs]')!.append(createElement(ExternalLink));
    const copyLabels: Record<string, [string, string]> = {
      install: ['复制安装命令', 'Copy installation command'], login: ['复制认证命令', 'Copy sign-in commands'],
      agent: ['复制 Agent 指令', 'Copy agent instructions'], commands: ['复制常用命令', 'Copy commands'],
    };
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('[data-copy]')) {
      const [zh, en] = copyLabels[button.dataset.copy!];
      button.className = 'agent-cli-copy';
      button.dataset.i18nTitleZh = zh; button.dataset.i18nTitleEn = en;
      button.dataset.i18nAriaLabelZh = zh; button.dataset.i18nAriaLabelEn = en;
      button.append(createElement(Copy));
      button.addEventListener('click', async () => {
        const status = this.root.querySelector<HTMLElement>('[role="status"]')!;
        const english = document.documentElement.lang === 'en';
        try {
          await navigator.clipboard.writeText(commands[button.dataset.copy!]);
          status.textContent = bilingual('已复制。', 'Copied.');
        } catch {
          status.textContent = bilingual('剪贴板不可用，请选中文本手动复制。', 'Clipboard unavailable. Select and copy the text.');
        }
      });
    }
    this.setProvider('access');
    // 页面晚于全局语言初始化创建，首次挂载也要沿用用户已选语言。
    const english = document.documentElement.lang === 'en';
    for (const node of this.root.querySelectorAll<HTMLElement>('[data-i18n-zh]')) node.textContent = english ? node.dataset.i18nEn! : node.dataset.i18nZh!;
    for (const button of this.root.querySelectorAll<HTMLElement>('[data-copy]')) {
      button.title = english ? button.dataset.i18nTitleEn! : button.dataset.i18nTitleZh!;
      button.setAttribute('aria-label', button.title);
    }
  }

  private setBilingual(selector: string, translation: [string, string]): void {
    const node = this.root.querySelector<HTMLElement>(selector)!;
    node.dataset.i18nZh = translation[0];
    node.dataset.i18nEn = translation[1];
    node.textContent = document.documentElement.lang === 'en' ? translation[1] : translation[0];
  }

  setProvider(provider: string): void {
    const webLogin = provider === 'github' || provider === 'oidc';
    const copy = provider === 'oidc' ? providerCopy.oidc : provider === 'github' ? providerCopy.github : providerCopy.access;
    this.setBilingual('[data-provider-requirements]', copy.requirements);
    this.setBilingual('[data-provider-warning]', copy.notice);
    this.root.querySelector<HTMLElement>('[data-provider-warning]')!.hidden = !webLogin;
    this.setBilingual('[data-provider-install-text]', copy.install);
    this.root.querySelector<HTMLElement>('[data-cloudflared-link]')!.hidden = webLogin;
    this.setBilingual('[data-provider-login-text]', copy.login);
  }

  show(): void {
    this.root.hidden = false;
    this.root.querySelector<HTMLElement>('h1')!.focus({ preventScroll: true });
  }

  hide(): void { this.root.hidden = true; }
}
