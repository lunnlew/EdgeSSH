export function connectionPanelTemplate(): string {
  return `  <button
    id="panel-scrim"
    class="panel-scrim"
    type="button"
    aria-label="关闭连接面板" data-i18n-aria-label-zh="关闭连接面板" data-i18n-aria-label-en="Close connection panel"
    hidden
  ></button>
  <aside
    id="connection-panel"
    class="connection-panel"
    aria-label="连接管理"
   
    data-i18n-aria-label-zh="连接管理" data-i18n-aria-label-en="Connection management"
  >
    <div class="panel-heading">
      <div>
        <p class="eyebrow" data-i18n-zh="连接管理" data-i18n-en="CONNECTIONS">连接管理</p>
        <h1 data-i18n-zh="SSH 工作台" data-i18n-en="SSH workspace">SSH 工作台</h1>
      </div>
    </div>

    <section class="profiles-section" aria-labelledby="profiles-title">
      <div class="section-title-row">
        <h2 id="profiles-title" data-i18n-zh="云端主机" data-i18n-en="Cloud hosts">云端主机</h2>
        <span id="profile-count" class="count-badge">0</span>
      </div>
      <div id="profile-list" class="profile-list">
        <p class="empty-list" data-i18n-zh="暂无历史记录" data-i18n-en="No connection history yet.">暂无历史记录</p>
      </div>
    </section>

    <form id="connection-form" class="connection-form" autocomplete="off" novalidate>
      <input id="profile-id" type="hidden" />
      <div class="field-grid host-grid">
        <label class="field">
          <span data-i18n-zh="主机" data-i18n-en="Host">主机</span>
          <input id="host" name="host" type="text" maxlength="253" placeholder="ssh.example.com" required spellcheck="false" />
        </label>
        <label class="field port-field">
          <span data-i18n-zh="端口" data-i18n-en="Port">端口</span>
          <input id="port" name="port" type="number" value="22" min="1" max="65535" required inputmode="numeric" />
        </label>
      </div>

      <div class="field-grid single">
        <label class="field">
          <span data-i18n-zh="用户名" data-i18n-en="Username">用户名</span>
          <input id="username" name="username" type="text" value="root" maxlength="128" required autocomplete="username" spellcheck="false" />
        </label>
      </div>

      <fieldset class="auth-fieldset">
        <legend data-i18n-zh="身份认证" data-i18n-en="Authentication">身份认证</legend>
        <div
          class="segmented-control"
          role="radiogroup"
          aria-label="身份认证方式" data-i18n-aria-label-zh="身份认证方式" data-i18n-aria-label-en="Authentication method"
        >
          <label><input type="radio" name="authMethod" value="password" checked /><span data-i18n-zh="密码" data-i18n-en="Password">密码</span></label>
          <label><input type="radio" name="authMethod" value="publickey" /><span data-i18n-zh="私钥" data-i18n-en="Private key">上传私钥</span></label>
          <label><input type="radio" name="authMethod" value="keychain" /><span data-i18n-zh="密钥链" data-i18n-en="Keychain">密钥链</span></label>
        </div>

        <div id="password-field" class="field secret-field">
          <label for="password">
            <span data-i18n-zh="密码" data-i18n-en="Password">密码</span>
            <small data-i18n-zh="连接成功后使用 AES-GCM 加密保存" data-i18n-en="Encrypted with AES-GCM after a successful connection">连接成功后使用 AES-GCM 加密保存</small>
          </label>
          <span class="input-action-wrap">
            <input id="password" name="password" type="password" maxlength="4096" autocomplete="current-password" />
            <button id="reveal-password" class="input-action" type="button" aria-label="显示密码" data-i18n-aria-label-zh="显示密码" data-i18n-aria-label-en="Show password" aria-pressed="false">
              <svg class="reveal-icon reveal-icon-eye" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
              <svg class="reveal-icon reveal-icon-eye-off" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
                <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
                <path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
                <line x1="2" x2="22" y1="2" y2="22" />
              </svg>
            </button>
          </span>
        </div>

        <div id="keychain-field" class="field" hidden>
          <label for="keychain-id" data-i18n-zh="已有密钥" data-i18n-en="Saved key">已有密钥</label>
          <select id="keychain-id"><option value="" data-i18n-zh="选择密钥" data-i18n-en="Select a key">选择密钥</option></select>
          <button id="manage-keychain" class="secondary-button" type="button" data-i18n-zh="管理密钥链" data-i18n-en="Manage keychain">管理密钥链</button>
        </div>
        <div id="key-field" class="key-field" hidden>
          <label class="field">
            <span>
              <span data-i18n-zh="私钥" data-i18n-en="Private key">私钥</span>
              <small data-i18n-zh="OpenSSH / PEM / PKCS#8，含加密" data-i18n-en="OpenSSH / PEM / PKCS#8, encrypted OK">OpenSSH / PEM / PKCS#8，含加密</small>
            </span>
            <textarea id="private-key" name="privateKey" rows="5" maxlength="65536" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea>
          </label>
          <label class="file-picker">
            <input id="key-file" type="file" accept=".pem,.key,.openssh,text/plain" />
            <span data-i18n-zh="选择密钥文件" data-i18n-en="Choose key file">选择密钥文件</span>
            <small id="key-file-name"><span data-i18n-zh="未选择文件" data-i18n-en="No file chosen">未选择文件</span></small>
          </label>
        </div>
        <div id="certificate-field" class="field" hidden>
          <label class="field">
            <span>
              <span data-i18n-zh="SSH 证书（可选）" data-i18n-en="SSH certificate (optional)">SSH 证书（可选）</span>
              <small data-i18n-zh="OpenSSH 用户证书，与私钥配对" data-i18n-en="OpenSSH user certificate paired with the key">OpenSSH 用户证书，与私钥配对</small>
            </span>
            <textarea id="certificate" name="certificate" rows="3" maxlength="65536" spellcheck="false" placeholder="ssh-ed25519-cert-v01@openssh.com AAAA..."></textarea>
          </label>
        </div>
        <div id="key-passphrase-field" class="field" hidden>
          <label class="field">
            <span>
              <span data-i18n-zh="私钥口令" data-i18n-en="Private key passphrase">私钥口令</span>
              <small data-i18n-zh="私钥带口令时才填" data-i18n-en="only if your key is encrypted">私钥带口令时才填</small>
            </span>
            <input id="key-passphrase" type="password" maxlength="1024" autocomplete="off" />
          </label>
        </div>
      </fieldset>

      <details class="advanced-options">
        <summary data-i18n-zh="高级选项" data-i18n-en="Advanced options">高级选项</summary>
        <div class="advanced-body">
          <label class="field">
            <span data-i18n-zh="初始命令" data-i18n-en="Initial command">初始命令</span>
            <input id="initial-command" name="initialCommand" type="text" maxlength="4096" placeholder="tmux attach || tmux" spellcheck="false" />
          </label>
          <div class="field-grid two">
            <label class="field">
              <span data-i18n-zh="终端类型" data-i18n-en="Terminal">终端类型</span>
              <select id="term-type" name="termType">
                <option value="xterm-256color">xterm-256color</option>
                <option value="xterm">xterm</option>
                <option value="screen-256color">screen-256color</option>
              </select>
            </label>
            <label class="field">
              <span data-i18n-zh="字符编码" data-i18n-en="Encoding">字符编码</span>
              <select id="encoding" name="encoding">
                <option value="utf-8">UTF-8</option>
                <option value="gb18030">GB18030</option>
                <option value="big5">Big5</option>
              </select>
            </label>
          </div>
          <label class="field">
            <span>
              <span data-i18n-zh="预期主机指纹" data-i18n-en="Expected host fingerprint">预期主机指纹</span>
              <small>SHA-256</small>
            </span>
            <input
              id="fingerprint"
              name="fingerprint"
              type="text"
              maxlength="128"
              placeholder="首次使用后自动保存"
             
              data-i18n-placeholder-zh="首次使用后自动保存" data-i18n-placeholder-en="Saved after first use"
              spellcheck="false"
            />
          </label>
          <label class="field cli-token-check">
            <input id="record-session" name="recordSession" type="checkbox" />
            <span>
              <span data-i18n-zh="录制会话输出" data-i18n-en="Record session output">录制会话输出</span>
              <small data-i18n-zh="加密存储、自动脱敏、按上限截断，可在「录制回放」中重放" data-i18n-en="Encrypted, redacted, size-bounded; replay under Recordings">加密存储、自动脱敏、按上限截断，可在「录制回放」中重放</small>
            </span>
          </label>
          <label class="field">
            <span>
              <span data-i18n-zh="主机 CA 公钥（可选）" data-i18n-en="Host CA public key (optional)">主机 CA 公钥（可选）</span>
              <small data-i18n-zh="验证 OpenSSH 主机证书，仅支持 Ed25519 / ECDSA / RSA SHA-2" data-i18n-en="Verify OpenSSH host certificates; Ed25519 / ECDSA / RSA SHA-2 only">验证 OpenSSH 主机证书，仅支持 Ed25519 / ECDSA / RSA SHA-2</small>
            </span>
            <textarea
              id="host-ca-key"
              name="hostCaKey"
              rows="2"
              maxlength="8192"
              placeholder="ssh-ed25519 AAAA... / ecdsa-sha2-nistp256 AAAA... / ssh-rsa AAAA..."
              spellcheck="false"
            ></textarea>
          </label>
        </div>
      </details>

      <div id="form-error" class="form-error" role="alert" hidden></div>
      <div class="form-actions">
        <button id="connect-button" class="primary-button" type="submit">
          <span class="button-icon" aria-hidden="true">&gt;_</span>
          <span><span data-i18n-zh="连接" data-i18n-en="Connect">连接</span></span>
        </button>
        <button
          id="share-link"
          class="icon-button bordered"
          type="button"
          aria-label="复制连接链接（不含凭据）"
         
          data-i18n-aria-label-zh="复制连接链接（不含凭据）" data-i18n-aria-label-en="Copy connection link (without credentials)"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></svg>
        </button>
      </div>
    </form>

    <p
      class="privacy-note"
     
      data-i18n-zh="成功连接后，主机资料、密码或私钥会使用 Worker 密钥加密并保存至 D1。浏览器不持久化凭据。" data-i18n-en="Successful connections save host details and credentials encrypted in D1. Credentials are not persisted in the browser."
    >成功连接后，主机资料、密码或私钥会使用 Worker 密钥加密并保存至 D1。浏览器不持久化凭据。</p>
  </aside>`;
}
