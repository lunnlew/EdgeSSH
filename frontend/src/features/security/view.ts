export function securityDialogTemplate(): string {
  return `
      <div class="dialog-heading"><div><p class="home-eyebrow">SECURITY &amp; AUDIT</p><h2 id="security-dialog-title"><span data-i18n-zh="安全与审计" data-i18n-en="Security &amp; audit">安全与审计</span></h2></div><button type="button" class="home-button" id="close-security-dialog" aria-label="关闭" data-i18n-aria-label-zh="关闭" data-i18n-aria-label-en="Close">×</button></div>
      <p class="dialog-intro"><span data-i18n-zh="可选启用 TOTP 二次验证与 Passkey（WebAuthn），保护登录及查看凭据、导出私钥、删除主机或密钥等敏感操作；Passkey 或 TOTP 不可时可用一次性恢复码；下方同时展示账号最近的敏感操作记录。" data-i18n-en="Optionally enable TOTP verification and passkeys (WebAuthn) to protect sign-in and sensitive actions such as viewing credentials, exporting private keys, or deleting hosts or keys; one-time recovery codes work when a passkey or TOTP is unavailable. Recent sensitive actions for the account are listed below.">可选启用 TOTP 二次验证与 Passkey（WebAuthn），保护登录及查看凭据、导出私钥、删除主机或密钥等敏感操作；Passkey 或 TOTP 不可时可用一次性恢复码；下方同时展示账号最近的敏感操作记录。</span></p>
      <section class="security-section" aria-labelledby="security-otp-title">
        <div class="security-section-head"><h3 id="security-otp-title"><span data-i18n-zh="TOTP 二次验证" data-i18n-en="TOTP verification">TOTP 二次验证</span></h3></div>
        <p id="security-otp-status" class="security-status" role="status"><span data-i18n-zh="正在读取二次验证状态…" data-i18n-en="Loading verification status…">正在读取二次验证状态…</span></p>
        <p id="security-otp-message" class="backup-status" role="status" hidden></p>
        <div id="security-otp-disabled" class="security-actions" hidden>
          <button type="button" class="home-button primary" id="security-otp-setup-button"><span data-i18n-zh="设置二次验证" data-i18n-en="Set up verification">设置二次验证</span></button>
        </div>
        <div id="security-otp-setup" hidden>
          <p class="credential-help"><span data-i18n-zh="在身份验证器（Google Authenticator、1Password、Microsoft Authenticator 等）中添加以下 Base32 密钥，或复制 otpauth 链接。密钥只显示一次，请立即保存。" data-i18n-en="Add the following Base32 secret to your authenticator (Google Authenticator, 1Password, Microsoft Authenticator, etc.) or copy the otpauth link. The secret is shown only once; save it now.">在身份验证器（Google Authenticator、1Password、Microsoft Authenticator 等）中添加以下 Base32 密钥，或复制 otpauth 链接。密钥只显示一次，请立即保存。</span></p>
          <span class="security-secret" id="security-otp-secret" aria-label="TOTP 密钥" data-i18n-aria-label-zh="TOTP 密钥" data-i18n-aria-label-en="TOTP secret"></span>
          <span class="security-secret" id="security-otp-uri" aria-label="otpauth 链接" data-i18n-aria-label-zh="otpauth 链接" data-i18n-aria-label-en="otpauth link"></span>
          <div class="host-form-grid">
            <label class="wide"><span data-i18n-zh="身份验证器中的 6 位验证码" data-i18n-en="6-digit code from your authenticator">身份验证器中的 6 位验证码</span><input id="security-otp-enable-code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="6 位数字" data-i18n-placeholder-zh="6 位数字" data-i18n-placeholder-en="6 digits"></label>
          </div>
          <div class="dialog-actions"><button type="button" class="home-button" id="security-otp-setup-cancel"><span data-i18n-zh="取消" data-i18n-en="Cancel">取消</span></button><button type="button" class="home-button primary" id="security-otp-enable-button"><span data-i18n-zh="启用二次验证" data-i18n-en="Enable verification">启用二次验证</span></button></div>
        </div>
        <div id="security-otp-enabled" hidden>
          <div class="host-form-grid">
            <label class="wide"><span data-i18n-zh="当前 6 位验证码（用于关闭二次验证）" data-i18n-en="Current 6-digit code (to disable verification)">当前 6 位验证码（用于关闭二次验证）</span><input id="security-otp-disable-code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="6 位数字" data-i18n-placeholder-zh="6 位数字" data-i18n-placeholder-en="6 digits"></label>
          </div>
          <div class="security-actions"><button type="button" class="home-button" id="security-otp-disable-button"><span data-i18n-zh="关闭二次验证" data-i18n-en="Disable verification">关闭二次验证</span></button></div>
        </div>
        <p class="credential-help"><span data-i18n-zh="验证码连续错误 5 次将锁定 5 分钟。TOTP 密钥由 Worker 加密后保存在 D1；验证状态仅缓存在当前页面内存中，不会增加定时任务或日志写入。" data-i18n-en="5 consecutive wrong codes lock verification for 5 minutes. The TOTP secret is encrypted by the Worker and stored in D1; verification state is cached only in page memory, with no scheduled jobs or extra log writes.">验证码连续错误 5 次将锁定 5 分钟。TOTP 密钥由 Worker 加密后保存在 D1；验证状态仅缓存在当前页面内存中，不会增加定时任务或日志写入。</span></p>
      </section>
      <section class="security-section" aria-labelledby="security-passkey-title">
        <div class="security-section-head"><h3 id="security-passkey-title">Passkey（WebAuthn）</h3></div>
        <p id="security-passkey-status" class="security-status" role="status"><span data-i18n-zh="正在读取 Passkey 状态…" data-i18n-en="Loading passkey status…">正在读取 Passkey 状态…</span></p>
        <p id="security-passkey-message" class="backup-status" role="status" hidden></p>
        <p class="credential-help"><span data-i18n-zh="注册 Passkey 后，登录时需再通过 Passkey、TOTP 或恢复码验证；敏感操作也可用 Passkey 完成二次验证。私钥只保存在你的设备上，服务器仅保存公钥与签名计数器。" data-i18n-en="After registering a passkey, sign-in requires a passkey, TOTP or recovery code; passkeys can also complete verification for sensitive actions. The private key stays on your device; the server stores only the public key and signature counter.">注册 Passkey 后，登录时需再通过 Passkey、TOTP 或恢复码验证；敏感操作也可用 Passkey 完成二次验证。私钥只保存在你的设备上，服务器仅保存公钥与签名计数器。</span></p>
        <div class="host-form-grid">
          <label class="wide"><span data-i18n-zh="Passkey 名称" data-i18n-en="Passkey name">Passkey 名称</span><input id="security-passkey-name" maxlength="80" autocomplete="off" placeholder="例如：MacBook Touch ID" data-i18n-placeholder-zh="例如：MacBook Touch ID" data-i18n-placeholder-en="e.g. MacBook Touch ID"></label>
        </div>
        <div class="security-actions"><button type="button" class="home-button primary" id="security-passkey-register-button"><span data-i18n-zh="注册 Passkey" data-i18n-en="Register passkey">注册 Passkey</span></button></div>
        <div id="security-passkey-list" class="cli-token-list security-passkey-list" role="list"></div>
      </section>
      <section class="security-section" aria-labelledby="security-recovery-title">
        <div class="security-section-head"><h3 id="security-recovery-title"><span data-i18n-zh="恢复码" data-i18n-en="Recovery code">恢复码</span></h3></div>
        <p id="security-recovery-status" class="security-status" role="status"><span data-i18n-zh="正在读取恢复码状态…" data-i18n-en="Loading recovery code status…">正在读取恢复码状态…</span></p>
        <p id="security-recovery-message" class="backup-status" role="status" hidden></p>
        <p class="credential-help"><span data-i18n-zh="Passkey 或 TOTP 不可用时，可使用一次性恢复码登录或完成二次验证；每个恢复码只能使用一次。生成恢复码需要先通过二次验证，新码会作废旧码，明文只显示一次。" data-i18n-en="When a passkey or TOTP is unavailable, use a one-time recovery code to sign in or verify; each code works once. Generating codes requires verification first, new codes invalidate old ones, and the plaintext is shown only once.">Passkey 或 TOTP 不可用时，可使用一次性恢复码登录或完成二次验证；每个恢复码只能使用一次。生成恢复码需要先通过二次验证，新码会作废旧码，明文只显示一次。</span></p>
        <div class="security-actions"><button type="button" class="home-button" id="security-recovery-generate-button"><span data-i18n-zh="生成恢复码" data-i18n-en="Generate recovery codes">生成恢复码</span></button></div>
        <div id="security-recovery-codes-wrap" hidden>
          <div id="security-recovery-codes" class="security-recovery-codes" role="list" aria-label="一次性恢复码" data-i18n-aria-label-zh="一次性恢复码" data-i18n-aria-label-en="One-time recovery code"></div>
          <div class="security-actions"><button type="button" class="home-button" id="security-recovery-copy"><span data-i18n-zh="复制" data-i18n-en="Copy">复制</span></button><button type="button" class="home-button" id="security-recovery-download"><span data-i18n-zh="下载" data-i18n-en="Download">下载</span></button></div>
        </div>
      </section>
      <section class="security-section" aria-labelledby="push-title">
        <div class="security-section-head"><h3 id="push-title"><span data-i18n-zh="Web Push 告警（PWA）" data-i18n-en="Web Push alerts (PWA)">Web Push 告警（PWA）</span></h3><button type="button" class="home-text-button" id="push-refresh"><span data-i18n-zh="刷新 ↻" data-i18n-en="Refresh ↻">刷新 ↻</span></button></div>
        <p id="push-status" class="security-status" role="status"><span data-i18n-zh="正在读取 Web Push 状态…" data-i18n-en="Loading Web Push status…">正在读取 Web Push 状态…</span></p>
        <p id="push-message" class="backup-status" role="status" hidden></p>
        <p id="push-unsupported" class="credential-help" hidden><span data-i18n-zh="当前浏览器不支持 Web Push，或页面不在安全上下文（HTTPS）中。iOS 需 16.4+ 且先「添加到主屏幕」再从安装的应用打开；桌面 Chrome/Firefox 与 Android 安装态可直接订阅。" data-i18n-en="This browser does not support Web Push or the page is not in a secure (HTTPS) context. On iOS, use 16.4+ and add to Home Screen first, then open from the installed app; desktop Chrome/Firefox and installed Android can subscribe directly.">当前浏览器不支持 Web Push，或页面不在安全上下文（HTTPS）中。iOS 需 16.4+ 且先「添加到主屏幕」再从安装的应用打开；桌面 Chrome/Firefox 与 Android 安装态可直接订阅。</span></p>
        <div id="push-actions" class="security-actions" hidden>
          <button type="button" class="home-button primary" id="push-subscribe-button"><span data-i18n-zh="订阅推送通知" data-i18n-en="Subscribe to push notifications">订阅推送通知</span></button>
          <button type="button" class="home-button" id="push-unsubscribe-button" hidden><span data-i18n-zh="取消本机订阅" data-i18n-en="Unsubscribe this device">取消本机订阅</span></button>
        </div>
        <div id="push-list" class="cli-token-list" role="list"></div>
        <p class="credential-help"><span data-i18n-zh="订阅需要浏览器通知权限与用户手势授权；服务端未配置 VAPID 密钥时不会发送任何推送。载荷只含计数与主机哈希，不含主机名、地址或凭据；点击系统通知会聚焦或打开 EdgeSSH。每个账号最多保留 5 个订阅，失效端点（404/410）会自动清理。" data-i18n-en="Subscribing requires browser notification permission and a user gesture; no pushes are sent unless VAPID keys are configured on the server. Payloads contain only counts and host hashes, never hostnames, addresses or credentials; clicking a system notification focuses or opens EdgeSSH. Each account keeps at most 5 subscriptions, and expired endpoints (404/410) are removed automatically.">订阅需要浏览器通知权限与用户手势授权；服务端未配置 VAPID 密钥时不会发送任何推送。载荷只含计数与主机哈希，不含主机名、地址或凭据；点击系统通知会聚焦或打开 EdgeSSH。每个账号最多保留 5 个订阅，失效端点（404/410）会自动清理。</span></p>
      </section>
      <section class="security-section" aria-labelledby="session-revoke-title">
        <div class="security-section-head"><h3 id="session-revoke-title" data-i18n-zh="当前会话" data-i18n-en="Current session">当前会话</h3></div>
        <p id="session-revoke-message" class="backup-status" role="status" hidden></p>
        <div id="session-revoke-github">
          <p class="credential-help" data-i18n-zh="仅吊销当前浏览器会话并清除本机 Cookie，不影响其他设备的登录会话或 CLI 令牌。若怀疑 Cookie 已泄露，请在安全设备上重新登录后使用「退出」作废全部会话。" data-i18n-en="Revokes only this browser session and clears its cookie. Other devices and CLI tokens stay active. If you suspect a cookie was stolen, sign in again on a trusted device and use Sign out to revoke every session.">仅吊销当前浏览器会话并清除本机 Cookie，不影响其他设备的登录会话或 CLI 令牌。若怀疑 Cookie 已泄露，请在安全设备上重新登录后使用「退出」作废全部会话。</p>
          <div class="security-actions">
            <button type="button" class="home-button" id="session-revoke-button" data-i18n-zh="退出此设备" data-i18n-en="Sign out this device" data-i18n-title-zh="吊销当前浏览器的登录会话" data-i18n-title-en="Revoke this browser session" title="吊销当前浏览器的登录会话">退出此设备</button>
          </div>
        </div>
        <div id="session-revoke-access" hidden>
          <p class="credential-help" data-i18n-zh="Cloudflare Access 模式由 Access 网关管理会话，请使用右上角「退出」。仅 GitHub 登录模式支持单独退出当前设备。" data-i18n-en="Cloudflare Access manages sessions in the gateway; use Sign out in the top bar. Signing out only this device is available in GitHub login mode.">Cloudflare Access 模式由 Access 网关管理会话，请使用右上角「退出」。仅 GitHub 登录模式支持单独退出当前设备。</p>
        </div>
      </section>
      <section class="security-section" aria-labelledby="cli-tokens-title">
        <div class="security-section-head"><h3 id="cli-tokens-title"><span data-i18n-zh="CLI 令牌" data-i18n-en="CLI tokens">CLI 令牌</span></h3><button type="button" class="home-text-button" id="cli-token-refresh"><span data-i18n-zh="刷新 ↻" data-i18n-en="Refresh ↻">刷新 ↻</span></button></div>
        <p id="cli-tokens-status" class="security-status" role="status"><span data-i18n-zh="正在加载 CLI 令牌…" data-i18n-en="Loading CLI tokens…">正在加载 CLI 令牌…</span></p>
        <p id="cli-token-message" class="backup-status" role="status" hidden></p>
        <div id="cli-token-access" hidden>
          <p class="credential-help"><span data-i18n-zh="当前站点使用 Cloudflare Access 登录，CLI 通过 cloudflared 获取和刷新 Access 令牌，不需要单独创建或管理 CLI 令牌。" data-i18n-en="This site uses Cloudflare Access sign-in; the CLI obtains and refreshes Access tokens through cloudflared, so no separate CLI tokens are needed.">当前站点使用 Cloudflare Access 登录，CLI 通过 cloudflared 获取和刷新 Access 令牌，不需要单独创建或管理 CLI 令牌。</span></p>
        </div>
        <div id="cli-token-github">
          <p class="credential-help"><span data-i18n-zh="GitHub 登录模式的 CLI 令牌按名称管理，可限制允许的主机与操作并独立设置到期时间。创建后明文只显示一次；服务端仅保存 SHA-256 摘要，撤销立即生效，退出登录也会作废全部令牌。读取主机/跳板机保存的密码、私钥与口令需要显式勾选 credentials（manage 覆盖全部操作；浏览器登录创建的默认令牌自动包含全部操作）。" data-i18n-en="In GitHub sign-in mode, CLI tokens are managed by name, can be limited to specific hosts and actions, and have independent expiry. The plaintext is shown only once on creation; the server stores only a SHA-256 digest, revocation takes effect immediately, and signing out invalidates all tokens. Reading saved host/jump host passwords, private keys and passphrases requires explicitly selecting credentials (manage covers all actions; the default token created by browser sign-in includes all actions).">GitHub 登录模式的 CLI 令牌按名称管理，可限制允许的主机与操作并独立设置到期时间。创建后明文只显示一次；服务端仅保存 SHA-256 摘要，撤销立即生效，退出登录也会作废全部令牌。读取主机/跳板机保存的密码、私钥与口令需要显式勾选 credentials（manage 覆盖全部操作；浏览器登录创建的默认令牌自动包含全部操作）。</span></p>
          <form id="cli-token-form" class="cli-token-form">
            <div class="host-form-grid">
              <label><span data-i18n-zh="令牌名称" data-i18n-en="Token name">令牌名称</span><input id="cli-token-name" maxlength="80" autocomplete="off" placeholder="例如：Agent CI" data-i18n-placeholder-zh="例如：Agent CI" data-i18n-placeholder-en="e.g. Agent CI" required></label>
              <label><span data-i18n-zh="有效期（天，1–365）" data-i18n-en="Expiry (days, 1–365)">有效期（天，1–365）</span><input id="cli-token-days" type="number" min="1" max="365" step="1" value="30" inputmode="numeric" required></label>
            </div>
            <fieldset class="cli-token-fieldset">
              <legend><span data-i18n-zh="允许的操作" data-i18n-en="Allowed actions">允许的操作</span></legend>
              <label class="cli-token-check"><input type="checkbox" data-cli-action="read" checked disabled> <span data-i18n-zh="read：读取主机列表与状态（所有令牌自动包含）" data-i18n-en="read: read host list and status (included in all tokens)">read：读取主机列表与状态（所有令牌自动包含）</span></label>
              <label class="cli-token-check"><input type="checkbox" data-cli-action="connect"> <span data-i18n-zh="connect：打开终端与本地转发" data-i18n-en="connect: open terminal and local forwarding">connect：打开终端与本地转发</span></label>
              <label class="cli-token-check"><input type="checkbox" data-cli-action="exec"> <span data-i18n-zh="exec：执行远程命令与 git-ssh" data-i18n-en="exec: run remote commands and git-ssh">exec：执行远程命令与 git-ssh</span></label>
              <label class="cli-token-check"><input type="checkbox" data-cli-action="sftp"> <span data-i18n-zh="sftp：列举、上传、下载与修改文件" data-i18n-en="sftp: list, upload, download and modify files">sftp：列举、上传、下载与修改文件</span></label>
              <label class="cli-token-check"><input type="checkbox" data-cli-action="credentials"> <span data-i18n-zh="credentials：读取主机密钥/密码（CLI 连接需要，需显式勾选）" data-i18n-en="credentials: read host keys/passwords (needed for CLI connections; must be explicitly selected)">credentials：读取主机密钥/密码（CLI 连接需要，需显式勾选）</span></label>
              <label class="cli-token-check"><input type="checkbox" data-cli-action="manage"> <span data-i18n-zh="manage：管理工作区（TOTP、审计、密钥链、主机与转发配置，仅限全部主机）" data-i18n-en="manage: manage the workspace (TOTP, audit, keychain, hosts and forwarding config; all hosts only)">manage：管理工作区（TOTP、审计、密钥链、主机与转发配置，仅限全部主机）</span></label>
            </fieldset>
            <fieldset class="cli-token-fieldset">
              <legend><span data-i18n-zh="允许的主机" data-i18n-en="Allowed hosts">允许的主机</span></legend>
              <label class="cli-token-check"><input type="radio" name="cli-token-host-scope" value="all" checked> <span data-i18n-zh="全部主机（含以后新增的主机）" data-i18n-en="All hosts (including future hosts)">全部主机（含以后新增的主机）</span></label>
              <label class="cli-token-check"><input type="radio" name="cli-token-host-scope" value="selected"> <span data-i18n-zh="指定主机" data-i18n-en="Specific hosts">指定主机</span></label>
              <div id="cli-token-host-picker" hidden>
                <div id="cli-token-hosts" class="cli-token-hosts" role="group" aria-label="选择允许的主机" data-i18n-aria-label-zh="选择允许的主机" data-i18n-aria-label-en="Select allowed hosts"></div>
                <p class="credential-help" id="cli-token-hosts-empty" hidden><span data-i18n-zh="暂无可选主机。" data-i18n-en="No hosts available.">暂无可选主机。</span></p>
              </div>
            </fieldset>
            <div class="dialog-actions"><button type="submit" class="home-button primary" id="cli-token-create-button"><span data-i18n-zh="创建令牌" data-i18n-en="Create token">创建令牌</span></button></div>
          </form>
          <div id="cli-token-created-wrap" hidden>
            <p class="security-status"><span data-i18n-zh="新令牌（仅显示一次，请立即复制）：" data-i18n-en="New token (shown once, copy it now):">新令牌（仅显示一次，请立即复制）：</span></p>
            <div class="cli-token-created-row"><code class="security-secret" id="cli-token-created"></code><button type="button" class="home-button" id="cli-token-copy"><span data-i18n-zh="复制" data-i18n-en="Copy">复制</span></button></div>
          </div>
          <div id="cli-token-list" class="cli-token-list" role="list"></div>
          <p class="credential-help"><span data-i18n-zh="每个账户最多保留 50 个有效令牌；每次 Worker 请求入口做一次 D1 校验，最后使用时间最多每 60 秒条件更新一次，不会在 WebSocket 每帧查库，也不增加后台任务；创建与撤销令牌会写入敏感操作审计（不记录明文令牌或摘要）。" data-i18n-en="Each account keeps at most 50 valid tokens. Each Worker request does one D1 check, and last-used time is updated at most once every 60 seconds, never per WebSocket frame and with no background jobs. Token creation and revocation are recorded in the sensitive action audit (without the plaintext token or digest).">每个账户最多保留 50 个有效令牌；每次 Worker 请求入口做一次 D1 校验，最后使用时间最多每 60 秒条件更新一次，不会在 WebSocket 每帧查库，也不增加后台任务；创建与撤销令牌会写入敏感操作审计（不记录明文令牌或摘要）。</span></p>
        </div>
      </section>
      <section class="security-section" aria-labelledby="backup-jobs-title">
        <div class="security-section-head"><h3 id="backup-jobs-title" data-i18n-zh="云端加密备份" data-i18n-en="Encrypted cloud backups">云端加密备份</h3><button type="button" class="home-text-button" id="backup-jobs-refresh" data-i18n-zh="刷新 ↻" data-i18n-en="Refresh ↻">刷新 ↻</button></div>
        <p id="backup-jobs-status" class="security-status" role="status"><span data-i18n-zh="正在读取备份配置…" data-i18n-en="Loading backup configuration…">正在读取备份配置…</span></p>
        <p id="backup-jobs-message" class="backup-status" role="status" hidden></p>
        <div id="backup-jobs-disabled" hidden>
          <p class="credential-help"><span data-i18n-zh="当前部署未启用云端备份。启用需同时满足：部署变量 CRON_BACKUP_ENABLED=true，且 Worker 绑定 BACKUPS R2 桶；未启用或未绑定时不会写入任何数据。" data-i18n-en="Cloud backups are not enabled in this deployment. Enable by setting CRON_BACKUP_ENABLED=true and binding a BACKUPS R2 bucket to the Worker; no data is written otherwise.">当前部署未启用云端备份。启用需同时满足：部署变量 CRON_BACKUP_ENABLED=true，且 Worker 绑定 BACKUPS R2 桶；未启用或未绑定时不会写入任何数据。</span></p>
        </div>
        <div id="backup-jobs-active" hidden>
          <div class="security-actions">
            <button type="button" class="home-button primary" id="backup-trigger-button" data-i18n-zh="立即备份" data-i18n-en="Back up now">立即备份</button>
          </div>
          <div id="backup-jobs-list" class="cli-token-list" role="list"></div>
        </div>
        <p class="credential-help"><span data-i18n-zh="快照在服务端收集全部主机与密钥链凭据，用部署密钥（ENCRYPTION_KEY）派生的密钥加密后写入 R2 桶，用于防范 D1 丢失/损坏/误迁移；安全等价于数据库本身，不防部署密钥泄露。下载的数据文件包含明文凭据，可在「备份与恢复」对话框直接导入（无需口令）走既有校验与恢复流程；保留最近 N 份成功快照，旧份连同 R2 对象自动清理。" data-i18n-en="Snapshots collect all host and keychain credentials on the server, encrypt them with a key derived from the deployment key (ENCRYPTION_KEY) and write them to the R2 bucket, guarding against D1 loss, corruption or mistaken migration; security is equivalent to the database itself and does not protect against a leaked deployment key. Downloaded data files contain plaintext credentials and can be imported directly in the Backup &amp; restore dialog (no passphrase) through the existing validation and restore flow; the latest N successful snapshots are kept and older ones and their R2 objects are removed automatically.">快照在服务端收集全部主机与密钥链凭据，用部署密钥（ENCRYPTION_KEY）派生的密钥加密后写入 R2 桶，用于防范 D1 丢失/损坏/误迁移；安全等价于数据库本身，不防部署密钥泄露。下载的数据文件包含明文凭据，可在「备份与恢复」对话框直接导入（无需口令）走既有校验与恢复流程；保留最近 N 份成功快照，旧份连同 R2 对象自动清理。</span></p>
      </section>
      <section class="security-section" aria-labelledby="audit-log-title">
        <div class="security-section-head"><h3 id="audit-log-title" data-i18n-zh="敏感操作审计" data-i18n-en="Sensitive action audit">敏感操作审计</h3><button type="button" class="home-text-button" id="audit-refresh" data-i18n-zh="刷新 ↻" data-i18n-en="Refresh ↻">刷新 ↻</button></div>
        <div class="audit-toolbar" role="group" aria-label="审计筛选与导出" data-i18n-aria-label-zh="审计筛选与导出" data-i18n-aria-label-en="Audit filters and export">
          <label class="audit-field"><span data-i18n-zh="动作" data-i18n-en="Action">动作</span><select id="audit-filter-action" data-i18n-aria-label-zh="按动作筛选" data-i18n-aria-label-en="Filter by action"></select></label>
          <label class="audit-field"><span data-i18n-zh="时间范围" data-i18n-en="Time range">时间范围</span>
            <select id="audit-filter-range" data-i18n-aria-label-zh="按时间范围筛选" data-i18n-aria-label-en="Filter by time range">
              <option value="all" data-i18n-zh="全部时间" data-i18n-en="All time">全部时间</option>
              <option value="today" data-i18n-zh="今天" data-i18n-en="Today">今天</option>
              <option value="7d" data-i18n-zh="最近 7 天" data-i18n-en="Last 7 days">最近 7 天</option>
              <option value="30d" data-i18n-zh="最近 30 天" data-i18n-en="Last 30 days">最近 30 天</option>
              <option value="custom" data-i18n-zh="自定义" data-i18n-en="Custom">自定义</option>
            </select>
          </label>
          <label class="audit-field" id="audit-custom-from-wrap" hidden><span data-i18n-zh="开始日期" data-i18n-en="From date">开始日期</span><input type="date" id="audit-filter-from"></label>
          <label class="audit-field" id="audit-custom-to-wrap" hidden><span data-i18n-zh="结束日期" data-i18n-en="To date">结束日期</span><input type="date" id="audit-filter-to"></label>
          <div class="audit-toolbar-actions">
            <button type="button" class="home-text-button" id="audit-export-csv" data-i18n-zh="导出 CSV" data-i18n-en="Export CSV">导出 CSV</button>
            <button type="button" class="home-text-button" id="audit-export-json" data-i18n-zh="导出 JSON" data-i18n-en="Export JSON">导出 JSON</button>
          </div>
        </div>
        <p id="audit-status" class="security-status" role="status"><span data-i18n-zh="正在加载审计记录…" data-i18n-en="Loading audit entries…">正在加载审计记录…</span></p>
        <div id="audit-list" class="audit-list" role="list"></div>
        <button type="button" class="home-button audit-load-more" id="audit-load-more" hidden data-i18n-zh="加载更多" data-i18n-en="Load more">加载更多</button>
        <p class="credential-help" data-i18n-zh="仅记录操作类型、目标类型/ID、来源类别与时间，不保存密码、私钥、命令、Cookie、令牌或 IP；每个管理员账号默认保留最近 200 条（可通过 AUDIT_LIMIT 配置为 50–1000）。打开本面板、筛选或刷新时才读取。新写入的审计记录会加入每账户 HMAC-SHA256 防篡改哈希链，可用 CLI edgessh audit verify 或 GET /api/audit/verify 校验；升级前未上链的旧记录（seq/hash 为空）无法回填，校验会报告 legacy 行并标记失败/需关注。" data-i18n-en="Records only action, target type/ID, source category, and time — never passwords, private keys, commands, cookies, tokens, or IP addresses. Each account keeps the latest 200 entries by default (configurable 50–1000 via AUDIT_LIMIT). Entries are read only when you open, filter, or refresh this panel. New audit entries join a per-account HMAC-SHA256 tamper-evident hash chain verifiable with edgessh audit verify or GET /api/audit/verify; pre-upgrade legacy entries without seq/hash cannot be backfilled and make verification report legacy rows as failed/attention-needed.">仅记录操作类型、目标类型/ID、来源类别与时间，不保存密码、私钥、命令、Cookie、令牌或 IP；每个管理员账号默认保留最近 200 条（可通过 AUDIT_LIMIT 配置为 50–1000）。打开本面板、筛选或刷新时才读取。新写入的审计记录会加入每账户 HMAC-SHA256 防篡改哈希链，可用 CLI edgessh audit verify 或 GET /api/audit/verify 校验；升级前未上链的旧记录（seq/hash 为空）无法回填，校验会报告 legacy 行并标记失败/需关注。</p>
      </section>`;
}
