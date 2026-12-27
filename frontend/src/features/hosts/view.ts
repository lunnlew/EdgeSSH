import { MAX_SSH_CONFIG_BYTES } from '../../ssh-config';

export const paletteKey = 'workers-webssh.dashboardPalette';
// 各配色对应的视觉色标定义在 dashboard.css 中，保持颜色变量单一来源。
export const palettes = [
  { id: 'mint', label: '薄荷黑' },
  { id: 'orange', label: '炭黑橙' },
  { id: 'blue', label: '深海蓝' },
  { id: 'white', label: '浅白橙' },
] as const;
export type PaletteId = (typeof palettes)[number]['id'];

export const icons = {
  home: '<path d="m3 10 9-7 9 7v10H3Z"/><path d="M9 20v-7h6v7"/>',
  server: '<rect x="4" y="3" width="16" height="7" rx="2"/><rect x="4" y="14" width="16" height="7" rx="2"/><path d="M8 6.5h.01M8 17.5h.01M15 6.5h2M15 17.5h2"/>',
  terminal: '<path d="m5 6 6 6-6 6m8 0h6"/>',
  forward: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 8h18M7 14h10m-3-3 3 3-3 3"/>',
  snippets: '<path d="M9 3H7a2 2 0 0 0-2 2v4l-2 3 2 3v4a2 2 0 0 0 2 2h2m6-18h2a2 2 0 0 1 2 2v4l2 3-2 3v4a2 2 0 0 1-2 2h-2"/>',
  folder: '<path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M3 9h18"/>',
  shield: '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6Z"/><path d="m8 12 3 3 5-6"/>',
  search: '<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
  install: '<path d="M12 3v12M8 11l4 4 4-4M5 21h14"/>',
  star: '<path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9Z"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8-8 2 2-2 2 2 2-2 2-2-2-2 2"/>',
  bot: '<rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 4v4M8 13h.01M16 13h.01M9 19v2m6-2v2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9"/><path d="M10 6H5a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5"/>',
};
export function icon(name: keyof typeof icons): string { return `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`; }


export function dashboardTemplate(): string {
  return `
      <header class="home-header">
        <a class="home-brand" href="/" aria-label="EdgeSSH 首页"><span class="brand-chevron">›_</span>Edge<span>SSH</span></a>
        <label class="home-search">${icon('search')}<input id="host-search" type="search" placeholder="搜索主机、分组或 IP 地址" aria-label="搜索主机"><kbd>Ctrl K</kbd></label>
        <button class="home-button primary header-add" data-add>＋ 新建主机</button>
        <div class="home-account">
          <button type="button" class="header-pwa" data-pwa-install hidden aria-label="安装应用" title="安装应用">${icon('install')}</button>
          <button type="button" class="header-pwa" data-pwa-update hidden aria-label="新版本可用，点击更新" title="新版本可用，点击更新">${icon('refresh')}</button>
          <div class="palette-picker">
            <button id="dashboard-theme" type="button" aria-label="切换首页配色" aria-haspopup="menu" aria-expanded="false" aria-controls="dashboard-theme-menu">
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42" /></svg>
            </button>
            <div id="dashboard-theme-menu" class="palette-menu" role="menu" aria-label="选择首页配色" hidden>
              ${palettes.map(({ id, label }) => `<button type="button" class="palette-option" role="menuitemradio" aria-checked="false" data-palette="${id}"><span class="palette-swatch" aria-hidden="true"></span><span class="palette-name">${label}</span><svg class="palette-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5 9.5 17 19 7.5" /></svg></button>`).join('')}
            </div>
          </div>
          <span class="account-avatar">A</span><span id="account-label">验证身份中</span><a id="account-action" href="/auth/login" title="管理员登录">登录</a></div>
      </header>
      <div class="home-layout">
        <nav class="home-rail" aria-label="主导航">
          <button class="rail-item selected" id="rail-overview" aria-current="page">${icon('home')}<span>总览</span></button>
          <button class="rail-item" id="rail-files">${icon('folder')}<span>文件管理</span></button>
          <button class="rail-item" id="rail-snippets">${icon('snippets')}<span>代码片段</span></button>
          <button class="rail-item" id="rail-keychain"><span>密钥链</span></button>
          <button class="rail-item" id="rail-forward">${icon('forward')}<span>端口转发</span></button>
          <button class="rail-item" id="rail-agent-cli"><span>Agent CLI</span></button>
          <button class="rail-item" id="quick-connect">${icon('terminal')}<span>快速连接</span></button>
          <span class="rail-security" title="管理员身份认证">${icon('shield')}<span id="auth-provider-label">身份<br>保护</span></span>
        </nav>
        <main class="home-content">
          <div id="home-notice" class="home-notice" role="status" hidden></div>
          <div class="home-main-grid">
            <section class="hosts-pane" aria-labelledby="hosts-heading">
              <div class="home-section-heading"><div><p class="home-eyebrow">YOUR INFRASTRUCTURE</p><h1 id="hosts-heading">我的主机</h1><p>安全保存，随处连接。</p></div><button class="home-button" data-add>＋ 添加主机</button></div>
              <div class="host-filters" id="host-filters" aria-label="按分组筛选"></div>
              <div id="host-list" class="host-list" aria-live="polite"><p class="home-empty">正在从云端加载主机…</p></div>
              <div class="host-list-footer"><span id="host-total">0 台主机</span><div class="host-list-footer-actions"><button class="home-text-button" id="open-security">安全 / 审计</button><button class="home-text-button" id="open-backup">备份 / 恢复</button><button class="home-text-button" id="status-alerts-toggle" aria-pressed="false">离线提醒：关</button><button class="home-text-button" id="refresh-hosts">刷新列表 ↻</button></div></div>
            </section>
            <section class="globe-pane" aria-labelledby="globe-heading">
              <div class="globe-heading"><p class="home-eyebrow">A SMALLER WORLD</p><h2 id="globe-heading">散布全球，<br><span>就在手边。</span></h2><p>点击国旗，即刻连接。</p></div>
              <div class="host-globe" id="host-globe" aria-label="主机地理分布，可拖动旋转；也可使用主机列表连接"></div>
              <div class="globe-meta"><span id="region-count">0 个地区</span><button id="pause-globe" class="home-text-button" aria-pressed="false">暂停旋转</button></div>
              <p class="globe-caption">城市级近似定位 · 圆点颜色对应端口探测状态</p>
            </section>
          </div>
          <section class="home-bottom" aria-label="存储与连接信息">
            <div class="storage-note">${icon('shield')}<div><strong>凭据留在你的加密保险箱</strong><p>管理员认证 · D1 加密存储 · 密钥仅在 Worker</p></div><span class="storage-tag">AES-256-GCM</span></div>
            <button class="quick-card" id="bottom-quick">${icon('terminal')}<span><strong>临时连接</strong><small>打开完整 SSH 工作台</small></span><span>↗</span></button>
          </section>
          <footer class="home-footer"><span>EdgeSSH / Private workspace</span><span>首次保存时查询公网 IP 位置，失败时仍可连接。</span><a href="https://mappojs.com/" target="_blank" rel="noopener noreferrer">地图数据与灵感来自 Mappo.js</a></footer>
        </main>
      </div>
      <dialog id="host-editor-dialog" class="host-dialog" aria-labelledby="host-dialog-title">
        <form id="cloud-host-form" autocomplete="off">
          <div class="dialog-heading"><div><p class="home-eyebrow">ENCRYPTED HOST</p><h2 id="host-dialog-title">添加主机</h2></div><button type="button" class="home-button close-dialog" aria-label="关闭">×</button></div>
          <p class="dialog-intro">保存到你的云端主机库，不会写入浏览器本地存储。</p>
          <details class="host-ssh-import" id="ssh-config-import">
            <summary>从本机 SSH 配置导入</summary>
            <p class="credential-help">粘贴 ~/.ssh/config 文本或选择本地文件。解析仅在浏览器内完成，配置文件不会上传；浏览器也无法读取 IdentityFile 指向的私钥，请在保存前手动填写凭据。</p>
            <div class="host-form-grid">
              <label class="wide">选择本地配置文件<input id="ssh-config-file" type="file" accept=".config,text/plain"></label>
              <label class="wide">或粘贴配置文本<textarea id="ssh-config-text" rows="5" maxlength="${MAX_SSH_CONFIG_BYTES}" spellcheck="false" placeholder="Host web&#10;  HostName 203.0.113.10&#10;  User deploy&#10;  Port 22"></textarea></label>
              <div class="wide host-ssh-import-actions"><button type="button" class="home-button" id="parse-ssh-config">解析配置</button></div>
              <label class="wide" id="ssh-config-alias-field" hidden>选择主机<select id="ssh-config-alias"></select></label>
              <p class="wide host-ssh-import-summary" id="ssh-config-summary" hidden></p>
              <p class="wide host-ssh-import-status" id="ssh-config-status" role="status" hidden></p>
              <div class="wide host-ssh-import-actions" id="ssh-config-apply-row" hidden><button type="button" class="home-button primary" id="apply-ssh-config">填入表单</button></div>
            </div>
          </details>
          <div class="host-form-grid">
            <label class="wide" id="cloud-mode-field">连接方式<select name="onboardingMode"><option value="direct">常规 SSH 主机</option><option value="mesh">Mesh 节点（自动入网）</option><option value="jump">公网跳板机 → 内网主机</option></select></label>
            <label>名称<input name="name" maxlength="80" placeholder="例如：Tokyo VPS" required></label>
            <label>分组<input name="group" maxlength="40" value="个人" list="host-groups"><datalist id="host-groups"></datalist></label>
            <label class="wide">主机地址<input name="host" maxlength="253" placeholder="IP 地址或域名" required spellcheck="false"></label>
            <label>SSH 用户名<input name="username" value="root" maxlength="128" required spellcheck="false"></label>
            <label>端口<input name="port" type="number" min="1" max="65535" value="22" required></label>
            <label class="wide">认证方式<select name="authMethod"><option value="password">密码</option><option value="publickey">上传 / 填写私钥</option><option value="keychain">密钥链</option></select></label>
            <label class="wide" id="cloud-password-field">密码<input name="password" type="password" maxlength="4096" autocomplete="new-password"><small class="credential-help" data-credential-hint>密码会由 Worker 加密后保存。</small></label>
            <label class="wide" id="cloud-key-field" hidden>私钥<textarea name="privateKey" rows="5" maxlength="65536" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" spellcheck="false"></textarea><small class="credential-help" data-credential-hint>OpenSSH、PEM、PKCS#8 私钥；若设了口令，请在下方填写。</small></label>
            <label class="wide" id="cloud-key-file-field" hidden>私钥文件<input name="privateKeyFile" type="file" accept=".pem,.key,.openssh,text/plain"></label>
            <label class="wide" id="cloud-keychain-field" hidden>已有密钥<select name="keychainId"><option value="">选择密钥</option></select></label>
            <label class="wide" id="cloud-certificate-field" hidden>SSH 证书（可选）<textarea name="certificate" rows="3" maxlength="65536" spellcheck="false" placeholder="ssh-ed25519-cert-v01@openssh.com AAAA..."></textarea><small class="credential-help" data-credential-hint>OpenSSH 用户证书（*.pub），需与私钥或密钥链中的私钥配对。</small></label>
            <label class="wide" id="cloud-key-passphrase-field" hidden>私钥口令<input name="keyPassphrase" type="password" maxlength="1024" autocomplete="off"><small class="credential-help" data-credential-hint>私钥带口令时填写，与凭据一起加密保存；未加密则留空。</small></label>
          </div>
          <div id="mesh-onboarding" hidden>
            <div class="host-form-grid">
              <label class="wide">Mesh 节点标识<input name="meshNodeName" maxlength="60" placeholder="例如：home-server" spellcheck="false"></label>
            </div>
            <div class="dialog-actions"><button class="home-button" id="create-mesh-node" type="button">创建 Mesh 节点并生成命令</button><button class="home-button" id="copy-mesh-command" type="button" hidden>复制命令</button><button class="home-button" id="cleanup-mesh-node" type="button" hidden>清理节点</button></div>
            <div class="host-form-grid"><label class="wide" id="mesh-command-field" hidden>在目标 Linux 服务器执行以下命令<textarea id="mesh-command" rows="5" readonly spellcheck="false"></textarea><small class="credential-help">目标机需 Debian 12/13 或 Ubuntu 22.04+（≥3 vCPU）；执行完成后界面会自动等待节点上线。</small></label></div>
            <p id="mesh-status" class="host-form-disclosure" hidden></p>
          </div>
          <div id="jump-onboarding" hidden>
            <div class="jump-chain-head">
              <div>
                <strong>跳板机链</strong>
                <small>Worker 只直连第 1 跳公网跳板机，后续跳转与内网目标通过 direct-tcpip 通道逐跳建立；每一跳都会校验主机指纹。</small>
              </div>
              <span class="jump-chain-limit">最多 4 跳</span>
            </div>
            <ol class="jump-chain-route" id="jump-chain-route" aria-label="连接顺序"></ol>
            <p class="jump-target-note">内网目标请填写私网 IP（如 10.0.0.5）或 .internal / .local 域名，端口可自行指定。</p>
            <section class="jump-hop-card jump-hop-public" aria-labelledby="jump-hop-public-title">
              <div class="jump-hop-head">
                <span class="jump-hop-badge" aria-hidden="true">#1</span>
                <div class="jump-hop-title">
                  <strong id="jump-hop-public-title">公网跳板机</strong>
                  <small>Worker 直接连接的第一跳，必须是公网 IP 或域名</small>
                </div>
                <span class="jump-hop-tag">公网</span>
              </div>
              <div class="host-form-grid">
                <label class="wide"><span class="sr-only">跳板机</span>地址<input name="jumpHost" maxlength="253" placeholder="公网 IP 或域名" spellcheck="false"></label>
                <label><span class="sr-only">跳板机</span>端口<input name="jumpPort" type="number" min="1" max="65535" value="22"></label>
                <label><span class="sr-only">跳板机</span>用户名<input name="jumpUsername" maxlength="128" value="root" spellcheck="false"></label>
                <label class="wide"><span class="sr-only">跳板机</span>认证方式<select name="jumpAuthMethod"><option value="publickey">上传 / 填写私钥</option><option value="password">密码</option><option value="keychain">密钥链</option></select></label>
                <label class="wide" id="jump-password-field" hidden><span class="sr-only">跳板机</span>密码<input name="jumpPassword" type="password" maxlength="4096" autocomplete="new-password"></label>
                <label class="wide" id="jump-key-field" hidden><span class="sr-only">跳板机</span>私钥<textarea name="jumpPrivateKey" rows="4" maxlength="65536" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" spellcheck="false"></textarea></label>
                <label class="wide" id="jump-keychain-field" hidden><span class="sr-only">跳板机</span>密钥<select name="jumpKeychainId"><option value="">选择密钥</option></select></label>
                <label class="wide" id="jump-certificate-field" hidden><span class="sr-only">跳板机</span>SSH 证书（可选）<textarea name="jumpCertificate" rows="3" maxlength="65536" spellcheck="false" placeholder="ssh-ed25519-cert-v01@openssh.com AAAA..."></textarea></label>
                <label class="wide" id="jump-key-passphrase-field" hidden><span class="sr-only">跳板机</span>私钥口令<input name="jumpKeyPassphrase" type="password" maxlength="1024" autocomplete="off"></label>
                <label class="wide"><span class="sr-only">跳板机</span>主机指纹<input name="jumpFingerprint" placeholder="SHA256:…，首次连接时确认" maxlength="128"></label>
                <label class="wide"><span class="sr-only">跳板机</span>主机 CA 公钥（可选）<textarea name="jumpHostCaKey" rows="2" maxlength="8192" spellcheck="false" placeholder="ssh-ed25519 AAAA... / ecdsa-sha2-nistp256 AAAA... / ssh-rsa AAAA..."></textarea><small class="credential-help">配置后优先验证 OpenSSH 跳板机主机证书；仅支持 Ed25519、ECDSA 与 RSA SHA-2。</small></label>
              </div>
            </section>
            <div id="jump-upstream-hops" class="jump-hop-list"></div>
            <div class="jump-hop-add"><button id="add-jump-hop" class="home-button" type="button">＋ 添加下一跳</button></div>
          </div>
          <template id="jump-hop-template">
            <section class="jump-hop" data-jump-hop aria-label="上游跳板机">
              <div class="jump-hop-head">
                <span class="jump-hop-badge" data-hop-label></span>
                <div class="jump-hop-title">
                  <strong>上游跳板机</strong>
                  <small>私网地址或内部域名，由上一跳通过 direct-tcpip 连接</small>
                </div>
                <button type="button" class="jump-hop-remove" data-remove-jump-hop>移除</button>
              </div>
              <div class="host-form-grid">
                <label class="wide">地址（私网）<input data-hop-field="host" maxlength="253" placeholder="10.0.0.6 或 jump.internal" required spellcheck="false"></label>
                <label>端口<input data-hop-field="port" type="number" min="1" max="65535" value="22" required></label>
                <label>用户名<input data-hop-field="username" maxlength="128" value="root" required spellcheck="false"></label>
                <label class="wide">认证方式<select data-hop-field="authMethod"><option value="publickey">上传 / 填写私钥</option><option value="password">密码</option><option value="keychain">密钥链</option></select></label>
                <label class="wide" data-hop-field-wrap="password" hidden>密码<input data-hop-field="password" type="password" maxlength="4096" autocomplete="new-password"></label>
                <label class="wide" data-hop-field-wrap="privateKey" hidden>私钥<textarea data-hop-field="privateKey" rows="3" maxlength="65536" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" spellcheck="false"></textarea></label>
                <label class="wide" data-hop-field-wrap="keychainId" hidden>密钥<select data-hop-field="keychainId"><option value="">选择密钥</option></select></label>
                <label class="wide" data-hop-field-wrap="certificate" hidden>SSH 证书（可选）<textarea data-hop-field="certificate" rows="2" maxlength="65536" spellcheck="false" placeholder="ssh-ed25519-cert-v01@openssh.com AAAA..."></textarea></label>
                <label class="wide" data-hop-field-wrap="keyPassphrase" hidden>私钥口令<input data-hop-field="keyPassphrase" type="password" maxlength="1024" autocomplete="off"></label>
                <label class="wide">主机指纹<input data-hop-field="fingerprint" placeholder="SHA256:…，首次连接时确认" maxlength="128"></label>
                <label class="wide">主机 CA 公钥（可选）<textarea data-hop-field="hostCaKey" rows="2" maxlength="8192" spellcheck="false" placeholder="ssh-ed25519 AAAA... / ecdsa-sha2-nistp256 AAAA... / ssh-rsa AAAA..."></textarea></label>
              </div>
            </section>
          </template>
          <details class="host-advanced"><summary>高级设置</summary><div class="host-form-grid">
            <label class="wide">主机指纹<input name="fingerprint" placeholder="SHA256:…，首次连接时确认" maxlength="128"></label>
            <label class="wide">主机 CA 公钥（可选）<textarea name="hostCaKey" rows="2" maxlength="8192" spellcheck="false" placeholder="ssh-ed25519 AAAA... / ecdsa-sha2-nistp256 AAAA... / ssh-rsa AAAA..."></textarea><small class="credential-help">配置后优先验证 OpenSSH 主机证书；仅支持 Ed25519、ECDSA 与 RSA SHA-2。</small></label>
            <label class="wide">初始命令<input name="initialCommand" maxlength="4096" placeholder="可选"></label>
            <label>终端类型<input name="termType" value="xterm-256color" maxlength="64" required></label>
            <label>编码<select name="encoding"><option value="utf-8">UTF-8</option><option value="gb18030">GB18030</option><option value="big5">Big5</option></select></label>
            <label class="wide">会话机房
              <select name="sessionPlacement">
                <option value="auto">自动（按主机位置）</option>
                <option value="apac-ne">亚太东北（apac-ne）</option>
                <option value="apac-se">亚太东南（apac-se）</option>
                <option value="apac">亚太（apac）</option>
                <option value="oc">大洋洲（oc）</option>
                <option value="weur">西欧（weur）</option>
                <option value="eeur">东欧（eeur）</option>
                <option value="me">中东（me）</option>
                <option value="afr">非洲（afr）</option>
                <option value="wnam">北美西部（wnam）</option>
                <option value="enam">北美东部（enam）</option>
                <option value="sam">南美（sam）</option>
              </select>
              <small class="credential-help">仅影响新会话的 Durable Object 初始机房；Cloudflare 按可用性和距离尽力放置，不保证固定机房。</small>
            </label>
          </div></details>
          <p class="host-form-disclosure">首次保存会将解析后的公网 IP 发给 IPWho 服务查询城市，不发送密码或私钥。</p>
          <p id="host-form-error" class="host-form-error" role="alert" hidden></p>
          <div class="dialog-actions"><button class="home-button close-dialog" type="button">取消</button><button class="home-button" id="test-cloud-host" type="button">测试连接</button><button class="home-button primary" id="save-cloud-host" type="submit">加密保存</button></div>
        </form>
      </dialog>
      <dialog id="backup-dialog" class="host-dialog backup-dialog" aria-labelledby="backup-dialog-title">
        <div class="dialog-heading"><div><p class="home-eyebrow">ENCRYPTED BACKUP</p><h2 id="backup-dialog-title">备份与恢复</h2></div><button type="button" class="home-button" id="close-backup-dialog" aria-label="关闭">×</button></div>
        <p class="dialog-intro">使用口令在浏览器本地加密全部主机与密钥链凭据，与 CLI <code>edgessh export/import</code> 格式兼容。文件包含敏感凭据，请与口令分开保管。</p>
        <section class="backup-section" aria-labelledby="backup-export-title">
          <h3 id="backup-export-title">导出加密备份</h3>
          <div class="host-form-grid">
            <label>备份口令<input id="backup-export-passphrase" type="password" autocomplete="new-password" maxlength="1024" placeholder="至少 12 字节（UTF-8）"></label>
            <label>确认口令<input id="backup-export-confirm" type="password" autocomplete="new-password" maxlength="1024" placeholder="再次输入"></label>
          </div>
          <div class="dialog-actions"><button type="button" class="home-button primary" id="backup-export-button">导出并下载</button></div>
          <p id="backup-export-status" class="backup-status" role="status" hidden></p>
        </section>
        <section class="backup-section" aria-labelledby="backup-import-title">
          <h3 id="backup-import-title">从备份恢复</h3>
          <div class="host-form-grid">
            <label class="wide">备份文件<input id="backup-import-file" type="file" accept=".json,application/json"></label>
            <label class="wide">备份口令<input id="backup-import-passphrase" type="password" autocomplete="off" maxlength="1024"></label>
          </div>
          <label class="backup-check"><input id="backup-import-dry-run" type="checkbox"> 仅校验文件与口令，不写入主机或密钥链</label>
          <div class="dialog-actions"><button type="button" class="home-button" id="backup-import-button">校验 / 恢复</button></div>
          <p id="backup-import-status" class="backup-status" role="status" hidden></p>
        </section>
        <p class="credential-help backup-disclosure">导出会顺序调用现有 API 读取每台主机和密钥链凭据；恢复会创建新的密钥链密钥与主机（不覆盖已有记录），不是事务，中途失败可能留下已创建的部分数据。所有加解密均在浏览器内完成，不增加后台任务或新数据表。</p>
      </dialog>`;;
}
