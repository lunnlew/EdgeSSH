export function forwardPageTemplate(): string {
  return `
      <header class="home-section-heading"><div><p class="home-eyebrow">PRIVATE WEB PREVIEW</p>
        <h1 tabindex="-1">端口转发</h1><p>保存常用规则，通过 SSH 打开服务器本机的网站。</p></div>
        <button class="home-button primary forward-new" type="button" data-new-rule>＋ 新建规则</button></header>
      <div class="forward-toolbar"><div class="forward-switch" role="group" aria-label="转发方式" data-active-mode="trusted">
        <button type="button" data-mode="trusted" aria-pressed="true">标准转发</button>
        <button type="button" data-mode="isolated" aria-pressed="false">隔离预览</button></div>
        <p id="forward-mode-help" class="forward-hint"></p></div>
      <section class="forward-library" aria-label="已保存的转发规则">
        <div class="forward-list-heading"><h2>转发规则</h2><span data-rule-count></span></div>
        <p class="forward-hint" data-rule-message role="status"></p>
        <p class="forward-hint forward-active-tunnel" data-active-tunnel role="status" hidden></p>
        <div class="forward-rules" data-rules></div>
      </section>
      <div class="forward-setup" data-preview-setup hidden><strong>尚未启用隔离预览</strong>
        <p>在 GitHub 仓库的 Actions 中运行「部署预览 Worker」工作流。可在 Settings → Secrets and variables → Actions 设置 PREVIEW_DOMAIN；不填则使用默认 workers.dev 地址。预览域名必须与主站跨站。</p>
        <p>部署完成后重新进入此页，再选择「隔离预览」。此模式不会回退到标准转发。</p></div>
      <section class="forward-card" aria-label="转发连接" data-connection hidden>
        <div class="forward-connection-heading"><div><span class="home-eyebrow">SELECTED RULE</span><h2 data-selected-name></h2><p data-selected-target></p></div>
          <span class="forward-badge" data-mode-badge></span></div>
        <aside class="forward-warning" data-trust-warning role="note"><strong>标准转发仅用于可信网站</strong>
          <p>网站与 EdgeSSH 主站同源。恶意脚本可能借用你的登录态调用主机管理或 SSH 接口；不同路径、新窗口和 HttpOnly 都不能隔离它。不要用此模式打开不可信或疑似被入侵的网站。</p></aside>
        <form class="forward-form"><label class="forward-trust"><input name="trusted" type="checkbox" required>我确认该网站及其脚本可信，接受与 SSH 主站同源的风险。</label>
          <div class="forward-actions"><button class="home-button primary" type="submit">连接并打开网站 ↗</button>
            <button class="home-button" type="button" data-stop disabled>停止转发</button></div></form>
        <p class="forward-hint">访问目标固定为所选服务器的 <code>http://127.0.0.1:端口</code>，不是你电脑的本机端口。</p>
        <p class="forward-hint" data-forward-capabilities data-i18n-zh="支持 HTTP 与同源 WebSocket（ws://）应用：页面内的 WebSocket 连接复用同一转发授权和 Origin 校验，单条消息上限 4 MiB，授权停止时活动连接会被断开。上游仅支持 HTTP（http://127.0.0.1:端口），不支持 HTTPS/TLS 上游；若远端服务只监听 HTTPS，请改为转发其本地 HTTP 端口，或使用 CLI edgessh forward 建立本地隧道。" data-i18n-en="Supports HTTP and same-origin WebSocket (ws://) apps: in-page WebSocket connections reuse this forwarding grant and Origin checks, with a 4 MiB per-message limit; active sockets close when the grant stops. Upstream is HTTP only (http://127.0.0.1:port); HTTPS/TLS upstream is not supported. If the remote service only listens on HTTPS, forward its plain HTTP port or use the CLI edgessh forward for a local tunnel.">支持 HTTP 与同源 WebSocket（ws://）应用：页面内的 WebSocket 连接复用同一转发授权和 Origin 校验，单条消息上限 4 MiB，授权停止时活动连接会被断开。上游仅支持 HTTP（http://127.0.0.1:端口），不支持 HTTPS/TLS 上游；若远端服务只监听 HTTPS，请改为转发其本地 HTTP 端口，或使用 CLI edgessh forward 建立本地隧道。</p>
        <div class="forward-status"><span data-status role="status" aria-live="polite">未连接 · 请选择主机和网站端口</span>
          <button class="home-button" type="button" data-open hidden>重新打开预览 ↗</button></div>
        <a data-preview-link target="_blank" rel="noopener noreferrer" hidden>弹窗被拦截？点击打开网站 ↗</a>
      </section>
      <dialog class="host-dialog forward-rule-dialog" aria-labelledby="forward-rule-title">
        <form autocomplete="off"><div class="dialog-heading"><div><p class="home-eyebrow">SAVED FORWARD</p><h2 id="forward-rule-title">新建转发规则</h2></div></div>
          <p class="dialog-intro">规则会加密保存在云端。网站仅在你点击连接后打开。</p>
          <div class="forward-rule-fields"><label>规则名称<input name="name" maxlength="80" required placeholder="例如：开发服务"></label>
            <label>目标主机<select name="host" required><option value="">请选择主机</option></select></label>
            <label>网站端口<input name="port" type="number" min="1" max="65535" value="8080" required inputmode="numeric"></label></div>
          <p class="forward-hint">将转发所选主机的 <code>127.0.0.1:端口</code>。连接方式由顶部滑块决定。</p>
          <p class="forward-hint" data-i18n-zh="支持 HTTP 页面和页内 WebSocket；上游仅支持 HTTP，不支持 HTTPS/TLS 目标。" data-i18n-en="Supports HTTP pages and in-page WebSockets; upstream is HTTP only, with no HTTPS/TLS target.">支持 HTTP 页面和页内 WebSocket；上游仅支持 HTTP，不支持 HTTPS/TLS 目标。</p>
          <p class="host-form-error" data-rule-error role="alert" hidden></p>
          <div class="dialog-actions"><button class="home-button" type="button" data-cancel-rule>取消</button><button class="home-button primary" type="submit">保存规则</button></div>
        </form>
      </dialog>
      <dialog class="host-dialog" aria-labelledby="forward-key-heading">
        <h2 id="forward-key-heading">核对 SSH 主机指纹</h2>
        <p data-key-warning></p><p data-key-target></p><pre data-key-fingerprint></pre>
        <p class="forward-hint">请通过可信渠道核对。接受只用于本次连接，不会自动覆盖已保存指纹。</p>
        <div class="dialog-actions"><button class="home-button" type="button" data-key-reject>取消连接</button>
          <button class="home-button primary" type="button" data-key-accept>信任并连接</button></div>
      </dialog>`;
}
