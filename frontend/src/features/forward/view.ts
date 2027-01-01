export function forwardPageTemplate(): string {
  return `
      <header class="home-section-heading"><div><p class="home-eyebrow">PRIVATE WEB PREVIEW</p>
        <h1 tabindex="-1"><span data-i18n-zh="端口转发" data-i18n-en="Port forwarding">端口转发</span></h1><p><span data-i18n-zh="保存常用规则，通过 SSH 打开服务器本机的网站。" data-i18n-en="Save common rules and open local websites on servers over SSH.">保存常用规则，通过 SSH 打开服务器本机的网站。</span></p></div>
        <button class="home-button primary forward-new" type="button" data-new-rule><span data-i18n-zh="＋ 新建规则" data-i18n-en="＋ New rule">＋ 新建规则</span></button></header>
      <div class="forward-toolbar"><div class="forward-switch" role="group" aria-label="转发方式" data-i18n-aria-label-zh="转发方式" data-i18n-aria-label-en="Forwarding mode" data-active-mode="trusted">
        <button type="button" data-mode="trusted" aria-pressed="true"><span data-i18n-zh="标准转发" data-i18n-en="Standard forwarding">标准转发</span></button>
        <button type="button" data-mode="isolated" aria-pressed="false"><span data-i18n-zh="隔离预览" data-i18n-en="Isolated preview">隔离预览</span></button></div>
        <p id="forward-mode-help" class="forward-hint"></p></div>
      <section class="forward-library" aria-label="已保存的转发规则" data-i18n-aria-label-zh="已保存的转发规则" data-i18n-aria-label-en="Saved forwarding rules">
        <div class="forward-list-heading"><h2><span data-i18n-zh="转发规则" data-i18n-en="forwarding rule">转发规则</span></h2><span data-rule-count></span></div>
        <p class="forward-hint" data-rule-message role="status"></p>
        <p class="forward-hint forward-active-tunnel" data-active-tunnel role="status" hidden></p>
        <div class="forward-rules" data-rules></div>
      </section>
      <div class="forward-setup" data-preview-setup hidden><strong><span data-i18n-zh="尚未启用隔离预览" data-i18n-en="Isolated preview is not enabled">尚未启用隔离预览</span></strong>
        <p><span data-i18n-zh="在 GitHub 仓库的 Actions 中运行「部署预览 Worker」工作流。可在 Settings → Secrets and variables → Actions 设置 PREVIEW_DOMAIN；不填则使用默认 workers.dev 地址。预览域名必须与主站跨站。" data-i18n-en="Run the &quot;Deploy preview Worker&quot; workflow in your GitHub repository's Actions. Set PREVIEW_DOMAIN under Settings → Secrets and variables → Actions; otherwise the default workers.dev address is used. The preview domain must be cross-site from the dashboard.">在 GitHub 仓库的 Actions 中运行「部署预览 Worker」工作流。可在 Settings → Secrets and variables → Actions 设置 PREVIEW_DOMAIN；不填则使用默认 workers.dev 地址。预览域名必须与主站跨站。</span></p>
        <p><span data-i18n-zh="部署完成后重新进入此页，再选择「隔离预览」。此模式不会回退到标准转发。" data-i18n-en="After deployment, reopen this page and select &quot;Isolated preview&quot;. This mode never falls back to standard forwarding.">部署完成后重新进入此页，再选择「隔离预览」。此模式不会回退到标准转发。</span></p></div>
      <section class="forward-card" aria-label="转发连接" data-i18n-aria-label-zh="转发连接" data-i18n-aria-label-en="Forward connection" data-connection hidden>
        <div class="forward-connection-heading"><div><span class="home-eyebrow">SELECTED RULE</span><h2 data-selected-name></h2><p data-selected-target></p></div>
          <span class="forward-badge" data-mode-badge></span></div>
        <aside class="forward-warning" data-trust-warning role="note"><strong><span data-i18n-zh="标准转发仅用于可信网站" data-i18n-en="Standard forwarding is for trusted sites only">标准转发仅用于可信网站</span></strong>
          <p><span data-i18n-zh="网站与 EdgeSSH 主站同源。恶意脚本可能借用你的登录态调用主机管理或 SSH 接口；不同路径、新窗口和 HttpOnly 都不能隔离它。不要用此模式打开不可信或疑似被入侵的网站。" data-i18n-en="The site is same-origin with the EdgeSSH dashboard. Malicious scripts could use your session to call host management or SSH APIs; a different path, a new window or HttpOnly cannot isolate it. Do not open untrusted or possibly compromised sites in this mode.">网站与 EdgeSSH 主站同源。恶意脚本可能借用你的登录态调用主机管理或 SSH 接口；不同路径、新窗口和 HttpOnly 都不能隔离它。不要用此模式打开不可信或疑似被入侵的网站。</span></p></aside>
        <form class="forward-form"><label class="forward-trust"><input name="trusted" type="checkbox" required><span data-i18n-zh="我确认该网站及其脚本可信，接受与 SSH 主站同源的风险。" data-i18n-en="I confirm this site and its scripts are trusted and accept the same-origin risk with the SSH dashboard.">我确认该网站及其脚本可信，接受与 SSH 主站同源的风险。</span></label>
          <div class="forward-actions"><button class="home-button primary" type="submit"><span data-i18n-zh="连接并打开网站 ↗" data-i18n-en="Connect &amp; open site ↗">连接并打开网站 ↗</span></button>
            <button class="home-button" type="button" data-stop disabled><span data-i18n-zh="停止转发" data-i18n-en="Stop forwarding">停止转发</span></button></div></form>
        <p class="forward-hint"><span data-i18n-zh="访问目标固定为所选服务器的" data-i18n-en="The target is always the selected server's ">访问目标固定为所选服务器的</span> <code><span data-i18n-zh="http://127.0.0.1:端口" data-i18n-en="http://127.0.0.1:port">http://127.0.0.1:端口</span></code><span data-i18n-zh="，不是你电脑的本机端口。" data-i18n-en=", not a local port on your computer.">，不是你电脑的本机端口。</span></p>
        <p class="forward-hint" data-forward-capabilities data-i18n-zh="支持 HTTP 与同源 WebSocket（ws://）应用：页面内的 WebSocket 连接复用同一转发授权和 Origin 校验，单条消息上限 4 MiB，授权停止时活动连接会被断开。上游仅支持 HTTP（http://127.0.0.1:端口），不支持 HTTPS/TLS 上游；若远端服务只监听 HTTPS，请改为转发其本地 HTTP 端口，或使用 CLI edgessh forward 建立本地隧道。" data-i18n-en="Supports HTTP and same-origin WebSocket (ws://) apps: in-page WebSocket connections reuse this forwarding grant and Origin checks, with a 4 MiB per-message limit; active sockets close when the grant stops. Upstream is HTTP only (http://127.0.0.1:port); HTTPS/TLS upstream is not supported. If the remote service only listens on HTTPS, forward its plain HTTP port or use the CLI edgessh forward for a local tunnel.">支持 HTTP 与同源 WebSocket（ws://）应用：页面内的 WebSocket 连接复用同一转发授权和 Origin 校验，单条消息上限 4 MiB，授权停止时活动连接会被断开。上游仅支持 HTTP（http://127.0.0.1:端口），不支持 HTTPS/TLS 上游；若远端服务只监听 HTTPS，请改为转发其本地 HTTP 端口，或使用 CLI edgessh forward 建立本地隧道。</p>
        <div class="forward-status"><span data-status role="status" aria-live="polite"><span data-i18n-zh="未连接 · 请选择主机和网站端口" data-i18n-en="Not connected · choose a host and site port">未连接 · 请选择主机和网站端口</span></span>
          <button class="home-button" type="button" data-open hidden><span data-i18n-zh="重新打开预览 ↗" data-i18n-en="Reopen preview ↗">重新打开预览 ↗</span></button></div>
        <a data-preview-link target="_blank" rel="noopener noreferrer" hidden><span data-i18n-zh="弹窗被拦截？点击打开网站 ↗" data-i18n-en="Popup blocked? Click to open the site ↗">弹窗被拦截？点击打开网站 ↗</span></a>
      </section>
      <dialog class="host-dialog forward-rule-dialog" aria-labelledby="forward-rule-title">
        <form autocomplete="off"><div class="dialog-heading"><div><p class="home-eyebrow">SAVED FORWARD</p><h2 id="forward-rule-title"><span data-i18n-zh="新建转发规则" data-i18n-en="New forwarding rule">新建转发规则</span></h2></div></div>
          <p class="dialog-intro"><span data-i18n-zh="规则会加密保存在云端。网站仅在你点击连接后打开。" data-i18n-en="Rules are saved encrypted in the cloud. The site opens only after you click Connect.">规则会加密保存在云端。网站仅在你点击连接后打开。</span></p>
          <div class="forward-rule-fields"><label><span data-i18n-zh="规则名称" data-i18n-en="Rule name">规则名称</span><input name="name" maxlength="80" required placeholder="例如：开发服务" data-i18n-placeholder-zh="例如：开发服务" data-i18n-placeholder-en="e.g. dev service"></label>
            <label><span data-i18n-zh="目标主机" data-i18n-en="Target host">目标主机</span><select name="host" required><option value="" data-i18n-zh="请选择主机" data-i18n-en="Select a host">请选择主机</option></select></label>
            <label><span data-i18n-zh="网站端口" data-i18n-en="Site port">网站端口</span><input name="port" type="number" min="1" max="65535" value="8080" required inputmode="numeric"></label></div>
          <p class="forward-hint"><span data-i18n-zh="将转发所选主机的" data-i18n-en="Will forward the selected host's ">将转发所选主机的</span> <code><span data-i18n-zh="127.0.0.1:端口" data-i18n-en="127.0.0.1:port">127.0.0.1:端口</span></code><span data-i18n-zh="。连接方式由顶部滑块决定。" data-i18n-en=". The connection mode is chosen by the toggle at the top.">。连接方式由顶部滑块决定。</span></p>
          <p class="forward-hint" data-i18n-zh="支持 HTTP 页面和页内 WebSocket；上游仅支持 HTTP，不支持 HTTPS/TLS 目标。" data-i18n-en="Supports HTTP pages and in-page WebSockets; upstream is HTTP only, with no HTTPS/TLS target.">支持 HTTP 页面和页内 WebSocket；上游仅支持 HTTP，不支持 HTTPS/TLS 目标。</p>
          <p class="host-form-error" data-rule-error role="alert" hidden></p>
          <div class="dialog-actions"><button class="home-button" type="button" data-cancel-rule><span data-i18n-zh="取消" data-i18n-en="Cancel">取消</span></button><button class="home-button primary" type="submit"><span data-i18n-zh="保存规则" data-i18n-en="Save rule">保存规则</span></button></div>
        </form>
      </dialog>
      <dialog class="host-dialog" aria-labelledby="forward-key-heading">
        <h2 id="forward-key-heading"><span data-i18n-zh="核对 SSH 主机指纹" data-i18n-en="Verify SSH host fingerprint">核对 SSH 主机指纹</span></h2>
        <p data-key-warning></p><p data-key-target></p><pre data-key-fingerprint></pre>
        <p class="forward-hint"><span data-i18n-zh="请通过可信渠道核对。接受只用于本次连接，不会自动覆盖已保存指纹。" data-i18n-en="Verify through a trusted channel. Accepting applies only to this connection and does not overwrite the saved fingerprint.">请通过可信渠道核对。接受只用于本次连接，不会自动覆盖已保存指纹。</span></p>
        <div class="dialog-actions"><button class="home-button" type="button" data-key-reject><span data-i18n-zh="取消连接" data-i18n-en="Cancel connection">取消连接</span></button>
          <button class="home-button primary" type="button" data-key-accept><span data-i18n-zh="信任并连接" data-i18n-en="Trust &amp; connect">信任并连接</span></button></div>
      </dialog>`;
}
