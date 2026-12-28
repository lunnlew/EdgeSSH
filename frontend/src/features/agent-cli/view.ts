const docsUrl = 'https://lunnlew.github.io/EdgeSSH/usage/agent-cli';
const text = (zh: string, en: string) => `<span data-i18n-zh="${zh}" data-i18n-en="${en}">${zh}</span>`;
export const providerCopy = {
  github: {
    requirements: ['Node.js 22.12+ · GitHub 浏览器登录（无需 cloudflared）', 'Node.js 22.12+ · GitHub browser sign-in (no cloudflared needed)'] as [string, string],
    notice: ['当前站点使用 GitHub 登录：CLI 在本机打开浏览器完成授权（仅回调回环地址），也支持 --token / EDGESSH_TOKEN。', 'This site uses GitHub sign-in: the CLI opens your browser for loopback-only authorization and also supports --token / EDGESSH_TOKEN.'] as [string, string],
    install: ['安装 Node.js 22.12+，然后安装 CLI（无需 cloudflared）。', 'Install Node.js 22.12+, then install the CLI (no cloudflared needed).'] as [string, string],
    login: ['在本机终端执行，由你在浏览器完成 GitHub 授权。令牌到期后重新登录。', 'Run locally and complete GitHub sign-in in your browser. Sign in again when the token expires.'] as [string, string],
  },
  access: {
    requirements: ['Node.js 22.12+ · cloudflared · Cloudflare Access', 'Node.js 22.12+ · cloudflared · Cloudflare Access'] as [string, string],
    notice: ['', ''] as [string, string],
    install: ['先安装 Node.js 和官方 cloudflared，再安装 CLI。', 'Install Node.js and the official cloudflared client, then install the CLI.'] as [string, string],
    login: ['在本机终端执行，由你在浏览器完成 Access 登录。令牌到期后重新登录。', 'Run locally and complete Access sign-in in your browser. Sign in again when the token expires.'] as [string, string],
  },
};

export function agentCliTemplate(): string {
  return `
      <header class="agent-cli-heading">
        <div><h1 id="agent-cli-heading" tabindex="-1">Agent CLI</h1>
        <p>${text('让本地 Agent 使用你的 SSH 主机与文件。', 'Connect your local agent to your SSH hosts and files.')}</p></div>
        <a class="home-button" href="${docsUrl}" target="_blank" rel="noopener noreferrer" data-docs>${text('完整文档', 'Documentation')}</a>
      </header>
      <p class="agent-cli-requirements" data-provider-requirements></p>
      <p class="home-notice" data-provider-warning hidden></p>
      <div class="agent-cli-steps">
        <section aria-labelledby="agent-cli-install"><h2 id="agent-cli-install">01 ${text('安装', 'Install')}</h2>
          <p><span data-provider-install-text></span><span data-cloudflared-link> <a href="https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/" target="_blank" rel="noopener noreferrer">cloudflared</a></span></p>
          <div class="agent-cli-command"><pre><code data-command="install"></code></pre><button type="button" data-copy="install"></button></div>
        </section>
        <section aria-labelledby="agent-cli-login"><h2 id="agent-cli-login">02 ${text('认证此站点', 'Authenticate this site')}</h2>
          <p data-provider-login-text></p>
          <div class="agent-cli-command"><pre><code data-command="login"></code></pre><button type="button" data-copy="login"></button></div>
        </section>
        <section aria-labelledby="agent-cli-connect"><h2 id="agent-cli-connect">03 ${text('交给 Agent', 'Connect your agent')}</h2>
          <p>${text('将下面内容加入 Agent 的项目指令。主机 ID 从 hosts 输出中获取。', 'Add this to your agent project instructions. Use a host ID from the hosts output.')}</p>
          <div class="agent-cli-command agent-cli-instructions"><pre><code data-command="agent"></code></pre><button type="button" data-copy="agent"></button></div>
        </section>
      </div>
      <section class="agent-cli-reference" aria-labelledby="agent-cli-commands"><h2 id="agent-cli-commands">${text('常用命令', 'Commands')}</h2>
        <div class="agent-cli-command"><pre><code data-command="commands"></code></pre><button type="button" data-copy="commands"></button></div>
        <p>${text('用主机 ID 替换 HOST_ID。exec 的命令作为一个完整参数传入；Agent 使用 --json 读取输出与退出码。', 'Replace HOST_ID with a host ID. Pass exec a single complete command argument; agents use --json for output and exit codes.')}</p>
      </section>
      <footer class="agent-cli-boundaries">
        <p>${text('CLI 与网页拥有相同的远端权限。未知或变化的主机指纹必须先核实；不向 Agent 提供 Access 令牌、CLI 令牌或 SSH 私钥。', 'The CLI has the same remote permissions as the website. Verify unknown or changed host keys; do not give your agent Access tokens, CLI tokens or SSH private keys.')}</p>
        <p>${text('CLI 不内置 AI 或 MCP Server。单文件上传/下载上限 2 GiB，支持中断续传与自动重试，默认拒绝覆盖；目录 ZIP 下载上限 64 MiB。大文件需 CLI 0.23.0 及配套服务端；Git 智能传输可用 CLI 0.24.0+ 的 git-ssh（GIT_SSH_COMMAND/core.sshCommand，单次输入最多 64 MiB、stdout+stderr 输出合计最多 64 MiB、600 秒）；写入与删除前应明确授权范围并备份。', 'No built-in AI or MCP server. Single-file uploads and downloads: 2 GiB, with resume and automatic retries; overwrites are rejected by default. Folder ZIP downloads: 64 MiB. Large transfers require CLI 0.23.0 and an updated server. Git smart transport is available through CLI 0.24.0+ git-ssh (GIT_SSH_COMMAND/core.sshCommand, up to 64 MiB input and 64 MiB combined output per transfer, 600 seconds). Authorize and back up remote changes.')}</p>
      </footer>
      <p class="agent-cli-copy-status" role="status" aria-live="polite"></p>`;
}
