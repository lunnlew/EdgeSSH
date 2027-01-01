const docsUrl = 'https://lunnlew.github.io/EdgeSSH/usage/agent-cli';
const text = (zh: string, en: string) => `<span data-i18n-zh="${zh}" data-i18n-en="${en}">${zh}</span>`;
export const providerCopy = {
  github: {
    requirements: ['Node.js 22.12+ · GitHub 浏览器登录（无需 cloudflared）', 'Node.js 22.12+ · GitHub browser sign-in (no cloudflared needed)'] as [string, string],
    notice: ['当前站点使用 GitHub 登录：CLI 在本机打开浏览器完成授权（仅回调回环地址），也支持 --token / EDGESSH_TOKEN 使用「安全与审计 → CLI 令牌」中创建的指定范围令牌。', 'This site uses GitHub sign-in: the CLI opens your browser for loopback-only authorization and also supports --token / EDGESSH_TOKEN with scoped tokens created under Security & audit → CLI tokens.'] as [string, string],
    install: ['安装 Node.js 22.12+，然后安装 CLI（无需 cloudflared）。', 'Install Node.js 22.12+, then install the CLI (no cloudflared needed).'] as [string, string],
    login: ['在本机终端执行，由你在浏览器完成 GitHub 授权并创建默认 CLI 令牌（可用 --name 命名）。也可在网页「安全与审计 → CLI 令牌」创建按主机、操作和有效期限制的令牌，再通过 --token 或 EDGESSH_TOKEN 使用；撤销、到期或退出登录后需更新令牌或重新登录。', 'Run locally and complete GitHub sign-in in your browser, which creates a default CLI token (optionally named with --name). You can also create tokens limited by host, action and expiry under Security & audit → CLI tokens and use them via --token or EDGESSH_TOKEN; refresh or sign in again after revocation, expiry or logout.'] as [string, string],
  },
  oidc: {
    requirements: ['Node.js 22.12+ · OIDC 浏览器登录（无需 cloudflared）', 'Node.js 22.12+ · OIDC browser sign-in (no cloudflared needed)'] as [string, string],
    notice: ['当前站点使用 OIDC 登录：CLI 在本机打开浏览器完成授权（仅回调回环地址），也支持 --token / EDGESSH_TOKEN 使用「安全与审计 → CLI 令牌」中创建的指定范围令牌。', 'This site uses OIDC sign-in: the CLI opens your browser for loopback-only authorization and also supports --token / EDGESSH_TOKEN with scoped tokens created under Security & audit → CLI tokens.'] as [string, string],
    install: ['安装 Node.js 22.12+，然后安装 CLI（无需 cloudflared）。', 'Install Node.js 22.12+, then install the CLI (no cloudflared needed).'] as [string, string],
    login: ['在本机终端执行，由你在浏览器完成 OIDC 授权并创建默认 CLI 令牌（可用 --name 命名）。也可在网页「安全与审计 → CLI 令牌」创建按主机、操作和有效期限制的令牌，再通过 --token 或 EDGESSH_TOKEN 使用；撤销、到期或退出登录后需更新令牌或重新登录。', 'Run locally and complete OIDC sign-in in your browser, which creates a default CLI token (optionally named with --name). You can also create tokens limited by host, action and expiry under Security & audit → CLI tokens and use them via --token or EDGESSH_TOKEN; refresh or sign in again after revocation, expiry or logout.'] as [string, string],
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
        <p>${text('CLI 的权限由所用令牌决定：浏览器登录创建的默认令牌可访问全部主机与操作；网页「安全与审计 → CLI 令牌」可创建限定主机、操作和有效期的令牌并随时撤销。未知或变化的主机指纹必须先核实；不向 Agent 提供 Access 令牌、CLI 令牌或 SSH 私钥。', 'CLI permissions come from its token: the default token created by browser sign-in reaches all hosts and actions; Security & audit → CLI tokens can create tokens limited by host, action and expiry and revoke them at any time. Verify unknown or changed host keys; do not give your agent Access tokens, CLI tokens or SSH private keys.')}</p>
        <p>${text('CLI 不内置 AI 或 MCP Server。单文件上传/下载上限 2 GiB，支持中断续传与自动重试，默认拒绝覆盖；目录 ZIP 下载上限 64 MiB。大文件需 CLI 0.23.0 及配套服务端；Git 智能传输可用 CLI 0.24.0+ 的 git-ssh（GIT_SSH_COMMAND/core.sshCommand，单次输入最多 64 MiB、stdout+stderr 输出合计最多 64 MiB、600 秒）；命名、按主机/操作授权和可撤销的 CLI 令牌需 CLI 0.25.0 及配套服务端；本地回环 TCP/SOCKS5 转发可用 CLI 0.26.0+ 的 forward（仅回环监听、SOCKS5 仅 CONNECT、最多 24 并发通道、每方向 256 KiB 流控、默认/最长 600 秒，不支持 UDP 或远程 -R）；原生 sftp/scp -S 适配可用 CLI 0.27.0+ 的 edgessh-sftp（复用现有 sftp 会话透传原始 SFTP 子系统，仅支持 SFTP 子系统、600 秒硬时限、不重试/不续传，不支持旧式 scp 协议或 -i）；写入与删除前应明确授权范围并备份。', 'No built-in AI or MCP server. Single-file uploads and downloads: 2 GiB, with resume and automatic retries; overwrites are rejected by default. Folder ZIP downloads: 64 MiB. Large transfers require CLI 0.23.0 and an updated server. Git smart transport is available through CLI 0.24.0+ git-ssh (GIT_SSH_COMMAND/core.sshCommand, up to 64 MiB input and 64 MiB combined output per transfer, 600 seconds). Named, host/action-scoped, revocable CLI tokens require CLI 0.25.0 and an updated server. Loopback-only local TCP/SOCKS5 forwarding is available through CLI 0.26.0+ forward (loopback listeners, SOCKS5 CONNECT only, up to 24 concurrent channels, 256 KiB flow-control windows per direction, 600 seconds default/max timeout, no UDP or remote -R). A native sftp/scp -S adapter is available through CLI 0.27.0+ edgessh-sftp (reuses the existing sftp session to relay the raw SFTP subsystem, SFTP subsystem only, 600-second hard limit, no retries or resume, no legacy scp protocol or -i). Authorize and back up remote changes.')}</p>
      </footer>
      <p class="agent-cli-copy-status" role="status" aria-live="polite"></p>`;
}
