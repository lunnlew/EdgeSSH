export function securityDialogTemplate(): string {
  return `
      <div class="dialog-heading"><div><p class="home-eyebrow">SECURITY &amp; AUDIT</p><h2 id="security-dialog-title">安全与审计</h2></div><button type="button" class="home-button" id="close-security-dialog" aria-label="关闭">×</button></div>
      <p class="dialog-intro">可选启用 TOTP 二次验证，保护查看凭据、导出私钥、删除主机或密钥等敏感操作；下方同时展示账号最近的敏感操作记录。</p>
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
      <section class="security-section" aria-labelledby="audit-log-title">
        <div class="security-section-head"><h3 id="audit-log-title">敏感操作审计</h3><button type="button" class="home-text-button" id="audit-refresh">刷新 ↻</button></div>
        <p id="audit-status" class="security-status" role="status">正在加载审计记录…</p>
        <div id="audit-list" class="audit-list" role="list"></div>
        <p class="credential-help">仅记录操作类型、目标类型/ID 与时间，不保存密码、私钥、命令或 IP；每个管理员账号最多保留最近 200 条。打开本面板或刷新时才读取。</p>
      </section>`;
}
