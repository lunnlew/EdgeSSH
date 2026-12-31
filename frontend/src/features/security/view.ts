export function securityDialogTemplate(): string {
  return `
      <div class="dialog-heading"><div><p class="home-eyebrow">SECURITY &amp; AUDIT</p><h2 id="security-dialog-title">安全与审计</h2></div><button type="button" class="home-button" id="close-security-dialog" aria-label="关闭">×</button></div>
      <p class="dialog-intro">可选启用 TOTP 二次验证与 Passkey（WebAuthn），保护登录及查看凭据、导出私钥、删除主机或密钥等敏感操作；Passkey 或 TOTP 不可时可用一次性恢复码；下方同时展示账号最近的敏感操作记录。</p>
      <section class="security-section" aria-labelledby="security-otp-title">
        <div class="security-section-head"><h3 id="security-otp-title">TOTP 二次验证</h3></div>
        <p id="security-otp-status" class="security-status" role="status">正在读取二次验证状态…</p>
        <p id="security-otp-message" class="backup-status" role="status" hidden></p>
        <div id="security-otp-disabled" class="security-actions" hidden>
          <button type="button" class="home-button primary" id="security-otp-setup-button">设置二次验证</button>
        </div>
        <div id="security-otp-setup" hidden>
          <p class="credential-help">在身份验证器（Google Authenticator、1Password、Microsoft Authenticator 等）中添加以下 Base32 密钥，或复制 otpauth 链接。密钥只显示一次，请立即保存。</p>
          <span class="security-secret" id="security-otp-secret" aria-label="TOTP 密钥"></span>
          <span class="security-secret" id="security-otp-uri" aria-label="otpauth 链接"></span>
          <div class="host-form-grid">
            <label class="wide">身份验证器中的 6 位验证码<input id="security-otp-enable-code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="6 位数字"></label>
          </div>
          <div class="dialog-actions"><button type="button" class="home-button" id="security-otp-setup-cancel">取消</button><button type="button" class="home-button primary" id="security-otp-enable-button">启用二次验证</button></div>
        </div>
        <div id="security-otp-enabled" hidden>
          <div class="host-form-grid">
            <label class="wide">当前 6 位验证码（用于关闭二次验证）<input id="security-otp-disable-code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="6 位数字"></label>
          </div>
          <div class="security-actions"><button type="button" class="home-button" id="security-otp-disable-button">关闭二次验证</button></div>
        </div>
        <p class="credential-help">验证码连续错误 5 次将锁定 5 分钟。TOTP 密钥由 Worker 加密后保存在 D1；验证状态仅缓存在当前页面内存中，不会增加定时任务或日志写入。</p>
      </section>
      <section class="security-section" aria-labelledby="security-passkey-title">
        <div class="security-section-head"><h3 id="security-passkey-title">Passkey（WebAuthn）</h3></div>
        <p id="security-passkey-status" class="security-status" role="status">正在读取 Passkey 状态…</p>
        <p id="security-passkey-message" class="backup-status" role="status" hidden></p>
        <p class="credential-help">注册 Passkey 后，登录时需再通过 Passkey、TOTP 或恢复码验证；敏感操作也可用 Passkey 完成二次验证。私钥只保存在你的设备上，服务器仅保存公钥与签名计数器。</p>
        <div class="host-form-grid">
          <label class="wide">Passkey 名称<input id="security-passkey-name" maxlength="80" autocomplete="off" placeholder="例如：MacBook Touch ID"></label>
        </div>
        <div class="security-actions"><button type="button" class="home-button primary" id="security-passkey-register-button">注册 Passkey</button></div>
        <div id="security-passkey-list" class="cli-token-list security-passkey-list" role="list"></div>
      </section>
      <section class="security-section" aria-labelledby="security-recovery-title">
        <div class="security-section-head"><h3 id="security-recovery-title">恢复码</h3></div>
        <p id="security-recovery-status" class="security-status" role="status">正在读取恢复码状态…</p>
        <p id="security-recovery-message" class="backup-status" role="status" hidden></p>
        <p class="credential-help">Passkey 或 TOTP 不可用时，可使用一次性恢复码登录或完成二次验证；每个恢复码只能使用一次。生成恢复码需要先通过二次验证，新码会作废旧码，明文只显示一次。</p>
        <div class="security-actions"><button type="button" class="home-button" id="security-recovery-generate-button">生成恢复码</button></div>
        <div id="security-recovery-codes-wrap" hidden>
          <div id="security-recovery-codes" class="security-recovery-codes" role="list" aria-label="一次性恢复码"></div>
          <div class="security-actions"><button type="button" class="home-button" id="security-recovery-copy">复制</button><button type="button" class="home-button" id="security-recovery-download">下载</button></div>
        </div>
      </section>
      <section class="security-section" aria-labelledby="push-title">
        <div class="security-section-head"><h3 id="push-title">Web Push 告警（PWA）</h3><button type="button" class="home-text-button" id="push-refresh">刷新 ↻</button></div>
        <p id="push-status" class="security-status" role="status">正在读取 Web Push 状态…</p>
        <p id="push-message" class="backup-status" role="status" hidden></p>
        <p id="push-unsupported" class="credential-help" hidden>当前浏览器不支持 Web Push，或页面不在安全上下文（HTTPS）中。iOS 需 16.4+ 且先「添加到主屏幕」再从安装的应用打开；桌面 Chrome/Firefox 与 Android 安装态可直接订阅。</p>
        <div id="push-actions" class="security-actions" hidden>
          <button type="button" class="home-button primary" id="push-subscribe-button">订阅推送通知</button>
          <button type="button" class="home-button" id="push-unsubscribe-button" hidden>取消本机订阅</button>
        </div>
        <div id="push-list" class="cli-token-list" role="list"></div>
        <p class="credential-help">订阅需要浏览器通知权限与用户手势授权；服务端未配置 VAPID 密钥时不会发送任何推送。载荷只含计数与主机哈希，不含主机名、地址或凭据；点击系统通知会聚焦或打开 EdgeSSH。每个账号最多保留 5 个订阅，失效端点（404/410）会自动清理。</p>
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
        <div class="security-section-head"><h3 id="cli-tokens-title">CLI 令牌</h3><button type="button" class="home-text-button" id="cli-token-refresh">刷新 ↻</button></div>
        <p id="cli-tokens-status" class="security-status" role="status">正在加载 CLI 令牌…</p>
        <p id="cli-token-message" class="backup-status" role="status" hidden></p>
        <div id="cli-token-access" hidden>
          <p class="credential-help">当前站点使用 Cloudflare Access 登录，CLI 通过 cloudflared 获取和刷新 Access 令牌，不需要单独创建或管理 CLI 令牌。</p>
        </div>
        <div id="cli-token-github">
          <p class="credential-help">GitHub 登录模式的 CLI 令牌按名称管理，可限制允许的主机与操作并独立设置到期时间。创建后明文只显示一次；服务端仅保存 SHA-256 摘要，撤销立即生效，退出登录也会作废全部令牌。读取主机/跳板机保存的密码、私钥与口令需要显式勾选 credentials（manage 覆盖全部操作；浏览器登录创建的默认令牌自动包含全部操作）。</p>
          <form id="cli-token-form" class="cli-token-form">
            <div class="host-form-grid">
              <label>令牌名称<input id="cli-token-name" maxlength="80" autocomplete="off" placeholder="例如：Agent CI" required></label>
              <label>有效期（天，1–365）<input id="cli-token-days" type="number" min="1" max="365" step="1" value="30" inputmode="numeric" required></label>
            </div>
            <fieldset class="cli-token-fieldset">
              <legend>允许的操作</legend>
              <label class="cli-token-check"><input type="checkbox" data-cli-action="read" checked disabled> read：读取主机列表与状态（所有令牌自动包含）</label>
              <label class="cli-token-check"><input type="checkbox" data-cli-action="connect"> connect：打开终端与本地转发</label>
              <label class="cli-token-check"><input type="checkbox" data-cli-action="exec"> exec：执行远程命令与 git-ssh</label>
              <label class="cli-token-check"><input type="checkbox" data-cli-action="sftp"> sftp：列举、上传、下载与修改文件</label>
              <label class="cli-token-check"><input type="checkbox" data-cli-action="credentials"> credentials：读取主机密钥/密码（CLI 连接需要，需显式勾选）</label>
              <label class="cli-token-check"><input type="checkbox" data-cli-action="manage"> manage：管理工作区（TOTP、审计、密钥链、主机与转发配置，仅限全部主机）</label>
            </fieldset>
            <fieldset class="cli-token-fieldset">
              <legend>允许的主机</legend>
              <label class="cli-token-check"><input type="radio" name="cli-token-host-scope" value="all" checked> 全部主机（含以后新增的主机）</label>
              <label class="cli-token-check"><input type="radio" name="cli-token-host-scope" value="selected"> 指定主机</label>
              <div id="cli-token-host-picker" hidden>
                <div id="cli-token-hosts" class="cli-token-hosts" role="group" aria-label="选择允许的主机"></div>
                <p class="credential-help" id="cli-token-hosts-empty" hidden>暂无可选主机。</p>
              </div>
            </fieldset>
            <div class="dialog-actions"><button type="submit" class="home-button primary" id="cli-token-create-button">创建令牌</button></div>
          </form>
          <div id="cli-token-created-wrap" hidden>
            <p class="security-status">新令牌（仅显示一次，请立即复制）：</p>
            <div class="cli-token-created-row"><code class="security-secret" id="cli-token-created"></code><button type="button" class="home-button" id="cli-token-copy">复制</button></div>
          </div>
          <div id="cli-token-list" class="cli-token-list" role="list"></div>
          <p class="credential-help">每个账户最多保留 50 个有效令牌；每次 Worker 请求入口做一次 D1 校验，最后使用时间最多每 60 秒条件更新一次，不会在 WebSocket 每帧查库，也不增加后台任务；创建与撤销令牌会写入敏感操作审计（不记录明文令牌或摘要）。</p>
        </div>
      </section>
      <section class="security-section" aria-labelledby="backup-jobs-title">
        <div class="security-section-head"><h3 id="backup-jobs-title" data-i18n-zh="云端加密备份" data-i18n-en="Encrypted cloud backups">云端加密备份</h3><button type="button" class="home-text-button" id="backup-jobs-refresh" data-i18n-zh="刷新 ↻" data-i18n-en="Refresh ↻">刷新 ↻</button></div>
        <p id="backup-jobs-status" class="security-status" role="status">正在读取备份配置…</p>
        <p id="backup-jobs-message" class="backup-status" role="status" hidden></p>
        <div id="backup-jobs-disabled" hidden>
          <p class="credential-help">当前部署未启用云端备份。启用需同时满足：部署变量 CRON_BACKUP_ENABLED=true，且 Worker 绑定 BACKUPS R2 桶；未启用或未绑定时不会写入任何数据。</p>
        </div>
        <div id="backup-jobs-active" hidden>
          <div class="security-actions">
            <button type="button" class="home-button primary" id="backup-trigger-button" data-i18n-zh="立即备份" data-i18n-en="Back up now">立即备份</button>
          </div>
          <div id="backup-jobs-list" class="cli-token-list" role="list"></div>
        </div>
        <p class="credential-help">快照在服务端收集全部主机与密钥链凭据，用部署密钥（ENCRYPTION_KEY）派生的密钥加密后写入 R2 桶，用于防范 D1 丢失/损坏/误迁移；安全等价于数据库本身，不防部署密钥泄露。下载的数据文件包含明文凭据，可在「备份与恢复」对话框直接导入（无需口令）走既有校验与恢复流程；保留最近 N 份成功快照，旧份连同 R2 对象自动清理。</p>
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
        <p id="audit-status" class="security-status" role="status">正在加载审计记录…</p>
        <div id="audit-list" class="audit-list" role="list"></div>
        <button type="button" class="home-button audit-load-more" id="audit-load-more" hidden data-i18n-zh="加载更多" data-i18n-en="Load more">加载更多</button>
        <p class="credential-help" data-i18n-zh="仅记录操作类型、目标类型/ID、来源类别与时间，不保存密码、私钥、命令、Cookie、令牌或 IP；每个管理员账号默认保留最近 200 条（可通过 AUDIT_LIMIT 配置为 50–1000）。打开本面板、筛选或刷新时才读取。新写入的审计记录会加入每账户 HMAC-SHA256 防篡改哈希链，可用 CLI edgessh audit verify 或 GET /api/audit/verify 校验；升级前未上链的旧记录（seq/hash 为空）无法回填，校验会报告 legacy 行并标记失败/需关注。" data-i18n-en="Records only action, target type/ID, source category, and time — never passwords, private keys, commands, cookies, tokens, or IP addresses. Each account keeps the latest 200 entries by default (configurable 50–1000 via AUDIT_LIMIT). Entries are read only when you open, filter, or refresh this panel. New audit entries join a per-account HMAC-SHA256 tamper-evident hash chain verifiable with edgessh audit verify or GET /api/audit/verify; pre-upgrade legacy entries without seq/hash cannot be backfilled and make verification report legacy rows as failed/attention-needed.">仅记录操作类型、目标类型/ID、来源类别与时间，不保存密码、私钥、命令、Cookie、令牌或 IP；每个管理员账号默认保留最近 200 条（可通过 AUDIT_LIMIT 配置为 50–1000）。打开本面板、筛选或刷新时才读取。新写入的审计记录会加入每账户 HMAC-SHA256 防篡改哈希链，可用 CLI edgessh audit verify 或 GET /api/audit/verify 校验；升级前未上链的旧记录（seq/hash 为空）无法回填，校验会报告 legacy 行并标记失败/需关注。</p>
      </section>`;
}
