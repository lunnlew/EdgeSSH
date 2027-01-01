import { MAX_SSH_CONFIG_BYTES } from './ssh-config';

import { bilingual } from '../../shared/i18n.ts';

export function hostEditorTemplate(): string {
  return `
<dialog id="host-editor-dialog" class="host-dialog" aria-labelledby="host-dialog-title">
        <form id="cloud-host-form" autocomplete="off">
          <input name="hostPublicKey" type="hidden">
          <div class="dialog-heading"><div><p class="home-eyebrow">ENCRYPTED HOST</p><h2 id="host-dialog-title"><span data-i18n-zh="添加主机" data-i18n-en="Add host">添加主机</span></h2></div><button type="button" class="home-button close-dialog" aria-label="关闭" data-i18n-aria-label-zh="关闭" data-i18n-aria-label-en="Close">×</button></div>
          <p class="dialog-intro"><span data-i18n-zh="保存到你的云端主机库，不会写入浏览器本地存储。" data-i18n-en="Saved to your cloud host library, not to browser local storage.">保存到你的云端主机库，不会写入浏览器本地存储。</span></p>
          <details class="host-ssh-import" id="ssh-config-import">
            <summary><span data-i18n-zh="从本机 SSH 配置导入" data-i18n-en="Import from local SSH config">从本机 SSH 配置导入</span></summary>
            <p class="credential-help"><span data-i18n-zh="粘贴 ~/.ssh/config 文本或选择本地文件。解析仅在浏览器内完成，配置文件不会上传；浏览器也无法读取 IdentityFile 指向的私钥，请在保存前手动填写凭据。" data-i18n-en="Paste ~/.ssh/config text or choose a local file. Parsing happens in the browser and the config is never uploaded; browsers cannot read the private key referenced by IdentityFile, so enter credentials manually before saving.">粘贴 ~/.ssh/config 文本或选择本地文件。解析仅在浏览器内完成，配置文件不会上传；浏览器也无法读取 IdentityFile 指向的私钥，请在保存前手动填写凭据。</span></p>
            <div class="host-form-grid">
              <label class="wide"><span data-i18n-zh="选择本地配置文件" data-i18n-en="Choose local config file">选择本地配置文件</span><input id="ssh-config-file" type="file" accept=".config,text/plain"></label>
              <label class="wide"><span data-i18n-zh="或粘贴配置文本" data-i18n-en="Or paste configuration text">或粘贴配置文本</span><textarea id="ssh-config-text" rows="5" maxlength="${MAX_SSH_CONFIG_BYTES}" spellcheck="false" placeholder="Host web&#10;  HostName 203.0.113.10&#10;  User deploy&#10;  Port 22"></textarea></label>
              <div class="wide host-ssh-import-actions"><button type="button" class="home-button" id="parse-ssh-config"><span data-i18n-zh="解析配置" data-i18n-en="Parse config">解析配置</span></button></div>
              <label class="wide" id="ssh-config-alias-field" hidden><span data-i18n-zh="选择主机" data-i18n-en="Select host">选择主机</span><select id="ssh-config-alias"></select></label>
              <p class="wide host-ssh-import-summary" id="ssh-config-summary" hidden></p>
              <p class="wide host-ssh-import-status" id="ssh-config-status" role="status" hidden></p>
              <div class="wide host-ssh-import-actions" id="ssh-config-apply-row" hidden><button type="button" class="home-button primary" id="apply-ssh-config"><span data-i18n-zh="填入表单" data-i18n-en="Fill form">填入表单</span></button></div>
            </div>
          </details>
          <div class="host-form-grid">
            <label class="wide" id="cloud-mode-field"><span data-i18n-zh="连接方式" data-i18n-en="Connection mode">连接方式</span><select name="onboardingMode"><option value="direct" data-i18n-zh="常规 SSH 主机" data-i18n-en="Regular SSH host">常规 SSH 主机</option><option value="mesh" data-i18n-zh="Mesh 节点（自动入网）" data-i18n-en="Mesh node (auto-join)">Mesh 节点（自动入网）</option><option value="jump" data-i18n-zh="公网跳板机 → 内网主机" data-i18n-en="Public jump host → internal host">公网跳板机 → 内网主机</option></select></label>
            <label><span data-i18n-zh="名称" data-i18n-en="Name">名称</span><input name="name" maxlength="80" placeholder="例如：Tokyo VPS" data-i18n-placeholder-zh="例如：Tokyo VPS" data-i18n-placeholder-en="e.g. Tokyo VPS" required></label>
            <label><span data-i18n-zh="分组" data-i18n-en="Group">分组</span><input name="group" maxlength="40" value="${bilingual('个人', 'Personal')}" list="host-groups"><datalist id="host-groups"></datalist></label>
            <label class="wide"><span data-i18n-zh="主机地址" data-i18n-en="Host address">主机地址</span><input name="host" maxlength="253" placeholder="IP 地址或域名" data-i18n-placeholder-zh="IP 地址或域名" data-i18n-placeholder-en="IP address or domain" required spellcheck="false"></label>
            <label><span data-i18n-zh="SSH 用户名" data-i18n-en="SSH username">SSH 用户名</span><input name="username" value="root" maxlength="128" required spellcheck="false"></label>
            <label><span data-i18n-zh="端口" data-i18n-en="Port">端口</span><input name="port" type="number" min="1" max="65535" value="22" required></label>
            <label class="wide"><span data-i18n-zh="认证方式" data-i18n-en="Authentication">认证方式</span><select name="authMethod"><option value="password" data-i18n-zh="密码" data-i18n-en="Password">密码</option><option value="publickey" data-i18n-zh="上传 / 填写私钥" data-i18n-en="Upload / paste private key">上传 / 填写私钥</option><option value="keychain" data-i18n-zh="密钥链" data-i18n-en="Keychain">密钥链</option></select></label>
            <label class="wide" id="cloud-password-field"><span data-i18n-zh="密码" data-i18n-en="Password">密码</span><input name="password" type="password" maxlength="4096" autocomplete="new-password"><small class="credential-help" data-credential-hint><span data-i18n-zh="密码会由 Worker 加密后保存。" data-i18n-en="Passwords are encrypted by the Worker before storage.">密码会由 Worker 加密后保存。</span></small></label>
            <label class="wide" id="cloud-key-field" hidden><span data-i18n-zh="私钥" data-i18n-en="Private key">私钥</span><textarea name="privateKey" rows="5" maxlength="65536" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" spellcheck="false"></textarea><small class="credential-help" data-credential-hint><span data-i18n-zh="OpenSSH、PEM、PKCS#8 私钥；若设了口令，请在下方填写。" data-i18n-en="OpenSSH, PEM or PKCS#8 private key; enter its passphrase below if set.">OpenSSH、PEM、PKCS#8 私钥；若设了口令，请在下方填写。</span></small></label>
            <label class="wide" id="cloud-key-file-field" hidden><span data-i18n-zh="私钥文件" data-i18n-en="Private key file">私钥文件</span><input name="privateKeyFile" type="file" accept=".pem,.key,.openssh,text/plain"></label>
            <label class="wide" id="cloud-keychain-field" hidden><span data-i18n-zh="已有密钥" data-i18n-en="Existing key">已有密钥</span><select name="keychainId"><option value="" data-i18n-zh="选择密钥" data-i18n-en="Select a key">选择密钥</option></select></label>
            <label class="wide" id="cloud-certificate-field" hidden><span data-i18n-zh="SSH 证书（可选）" data-i18n-en="SSH certificate (optional)">SSH 证书（可选）</span><textarea name="certificate" rows="3" maxlength="65536" spellcheck="false" placeholder="ssh-ed25519-cert-v01@openssh.com AAAA..."></textarea><small class="credential-help" data-credential-hint><span data-i18n-zh="OpenSSH 用户证书（*.pub），需与私钥或密钥链中的私钥配对。" data-i18n-en="OpenSSH user certificate (*.pub), paired with the private key or a keychain key.">OpenSSH 用户证书（*.pub），需与私钥或密钥链中的私钥配对。</span></small><small class="credential-help cert-expiry-hint" data-cert-expiry hidden></small></label>
            <label class="wide" id="cloud-key-passphrase-field" hidden><span data-i18n-zh="私钥口令" data-i18n-en="Key passphrase">私钥口令</span><input name="keyPassphrase" type="password" maxlength="1024" autocomplete="off"><small class="credential-help" data-credential-hint><span data-i18n-zh="私钥带口令时填写，与凭据一起加密保存；未加密则留空。" data-i18n-en="Enter if the private key has a passphrase; it is stored encrypted with the credentials. Leave blank if unencrypted.">私钥带口令时填写，与凭据一起加密保存；未加密则留空。</span></small></label>
            <label class="wide"><span data-i18n-zh="标签" data-i18n-en="Tags">标签</span><input name="tags" maxlength="700" placeholder="prod,web（逗号分隔，最多 20 个；留空表示清除）" data-i18n-placeholder-zh="prod,web（逗号分隔，最多 20 个；留空表示清除）" data-i18n-placeholder-en="prod,web (comma-separated, up to 20; leave empty to clear)" spellcheck="false"><small class="credential-help"><span data-i18n-zh="逗号分隔，保存时整体替换该主机的标签；单个标签不超过 32 个字符。" data-i18n-en="Comma-separated; replaces the host tags on save; each tag is at most 32 characters.">逗号分隔，保存时整体替换该主机的标签；单个标签不超过 32 个字符。</span></small></label>
          </div>
          <div id="mesh-onboarding" hidden>
            <div class="host-form-grid">
              <label class="wide"><span data-i18n-zh="Mesh 节点标识" data-i18n-en="Mesh node ID">Mesh 节点标识</span><input name="meshNodeName" maxlength="60" placeholder="例如：home-server" data-i18n-placeholder-zh="例如：home-server" data-i18n-placeholder-en="e.g. home-server" spellcheck="false"></label>
            </div>
            <div class="dialog-actions"><button class="home-button" id="create-mesh-node" type="button"><span data-i18n-zh="创建 Mesh 节点并生成命令" data-i18n-en="Create Mesh node and generate command">创建 Mesh 节点并生成命令</span></button><button class="home-button" id="copy-mesh-command" type="button" hidden><span data-i18n-zh="复制命令" data-i18n-en="Copy command">复制命令</span></button><button class="home-button" id="cleanup-mesh-node" type="button" hidden><span data-i18n-zh="清理节点" data-i18n-en="Clean up node">清理节点</span></button></div>
            <div class="host-form-grid"><label class="wide" id="mesh-command-field" hidden><span data-i18n-zh="在目标 Linux 服务器执行以下命令" data-i18n-en="Run the following command on the target Linux server">在目标 Linux 服务器执行以下命令</span><textarea id="mesh-command" rows="5" readonly spellcheck="false"></textarea><small class="credential-help"><span data-i18n-zh="目标机需 Debian 12/13 或 Ubuntu 22.04+（≥3 vCPU）；执行完成后界面会自动等待节点上线。" data-i18n-en="The target needs Debian 12/13 or Ubuntu 22.04+ (≥3 vCPU); after execution the UI waits for the node to come online.">目标机需 Debian 12/13 或 Ubuntu 22.04+（≥3 vCPU）；执行完成后界面会自动等待节点上线。</span></small></label></div>
            <p id="mesh-status" class="host-form-disclosure" hidden></p>
          </div>
          <div id="jump-onboarding" hidden>
            <div class="jump-chain-head">
              <div>
                <strong><span data-i18n-zh="跳板机链" data-i18n-en="Jump chain">跳板机链</span></strong>
                <small><span data-i18n-zh="Worker 只直连第 1 跳公网跳板机，后续跳转与内网目标通过 direct-tcpip 通道逐跳建立；每一跳都会校验主机指纹。" data-i18n-en="The Worker only connects directly to the first public jump host; later hops and the internal target are reached hop by hop through direct-tcpip channels, and each hop verifies its host fingerprint.">Worker 只直连第 1 跳公网跳板机，后续跳转与内网目标通过 direct-tcpip 通道逐跳建立；每一跳都会校验主机指纹。</span></small>
              </div>
              <span class="jump-chain-limit"><span data-i18n-zh="最多 4 跳" data-i18n-en="Up to 4 hops">最多 4 跳</span></span>
            </div>
            <ol class="jump-chain-route" id="jump-chain-route" aria-label="连接顺序" data-i18n-aria-label-zh="连接顺序" data-i18n-aria-label-en="Connection order"></ol>
            <p class="jump-target-note"><span data-i18n-zh="内网目标请填写私网 IP（如 10.0.0.5）或 .internal / .local 域名，端口可自行指定。" data-i18n-en="For internal targets, enter a private IP (e.g. 10.0.0.5) or a .internal / .local domain; the port is up to you.">内网目标请填写私网 IP（如 10.0.0.5）或 .internal / .local 域名，端口可自行指定。</span></p>
            <section class="jump-hop-card jump-hop-public" aria-labelledby="jump-hop-public-title">
              <div class="jump-hop-head">
                <span class="jump-hop-badge" aria-hidden="true">#1</span>
                <div class="jump-hop-title">
                  <strong id="jump-hop-public-title"><span data-i18n-zh="公网跳板机" data-i18n-en="Public jump host">公网跳板机</span></strong>
                  <small><span data-i18n-zh="Worker 直接连接的第一跳，必须是公网 IP 或域名" data-i18n-en="The first hop the Worker connects to directly; must be a public IP or domain">Worker 直接连接的第一跳，必须是公网 IP 或域名</span></small>
                </div>
                <span class="jump-hop-tag"><span data-i18n-zh="公网" data-i18n-en="Public">公网</span></span>
              </div>
              <div class="host-form-grid">
                <label class="wide"><span class="sr-only"><span data-i18n-zh="跳板机" data-i18n-en="Jump host">跳板机</span></span><span data-i18n-zh="地址" data-i18n-en="Address">地址</span><input name="jumpHost" maxlength="253" placeholder="公网 IP 或域名" data-i18n-placeholder-zh="公网 IP 或域名" data-i18n-placeholder-en="Public IP or domain" spellcheck="false"></label>
                <label><span class="sr-only"><span data-i18n-zh="跳板机" data-i18n-en="Jump host">跳板机</span></span><span data-i18n-zh="端口" data-i18n-en="Port">端口</span><input name="jumpPort" type="number" min="1" max="65535" value="22"></label>
                <label><span class="sr-only"><span data-i18n-zh="跳板机" data-i18n-en="Jump host">跳板机</span></span><span data-i18n-zh="用户名" data-i18n-en="Username">用户名</span><input name="jumpUsername" maxlength="128" value="root" spellcheck="false"></label>
                <label class="wide"><span class="sr-only"><span data-i18n-zh="跳板机" data-i18n-en="Jump host">跳板机</span></span><span data-i18n-zh="认证方式" data-i18n-en="Authentication">认证方式</span><select name="jumpAuthMethod"><option value="publickey" data-i18n-zh="上传 / 填写私钥" data-i18n-en="Upload / paste private key">上传 / 填写私钥</option><option value="password" data-i18n-zh="密码" data-i18n-en="Password">密码</option><option value="keychain" data-i18n-zh="密钥链" data-i18n-en="Keychain">密钥链</option></select></label>
                <label class="wide" id="jump-password-field" hidden><span class="sr-only"><span data-i18n-zh="跳板机" data-i18n-en="Jump host">跳板机</span></span><span data-i18n-zh="密码" data-i18n-en="Password">密码</span><input name="jumpPassword" type="password" maxlength="4096" autocomplete="new-password"></label>
                <label class="wide" id="jump-key-field" hidden><span class="sr-only"><span data-i18n-zh="跳板机" data-i18n-en="Jump host">跳板机</span></span><span data-i18n-zh="私钥" data-i18n-en="Private key">私钥</span><textarea name="jumpPrivateKey" rows="4" maxlength="65536" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" spellcheck="false"></textarea></label>
                <label class="wide" id="jump-keychain-field" hidden><span class="sr-only"><span data-i18n-zh="跳板机" data-i18n-en="Jump host">跳板机</span></span><span data-i18n-zh="密钥" data-i18n-en="Keychain">密钥</span><select name="jumpKeychainId"><option value="" data-i18n-zh="选择密钥" data-i18n-en="Select a key">选择密钥</option></select></label>
                <label class="wide" id="jump-certificate-field" hidden><span class="sr-only"><span data-i18n-zh="跳板机" data-i18n-en="Jump host">跳板机</span></span><span data-i18n-zh="SSH 证书（可选）" data-i18n-en="SSH certificate (optional)">SSH 证书（可选）</span><textarea name="jumpCertificate" rows="3" maxlength="65536" spellcheck="false" placeholder="ssh-ed25519-cert-v01@openssh.com AAAA..."></textarea><small class="credential-help cert-expiry-hint" data-cert-expiry hidden></small></label>
                <label class="wide" id="jump-key-passphrase-field" hidden><span class="sr-only"><span data-i18n-zh="跳板机" data-i18n-en="Jump host">跳板机</span></span><span data-i18n-zh="私钥口令" data-i18n-en="Key passphrase">私钥口令</span><input name="jumpKeyPassphrase" type="password" maxlength="1024" autocomplete="off"></label>
                <label class="wide"><span class="sr-only"><span data-i18n-zh="跳板机" data-i18n-en="Jump host">跳板机</span></span><span data-i18n-zh="主机指纹" data-i18n-en="Host fingerprint">主机指纹</span><input name="jumpFingerprint" placeholder="SHA256:…，首次连接时确认" data-i18n-placeholder-zh="SHA256:…，首次连接时确认" data-i18n-placeholder-en="SHA256:…, confirmed on first connection" maxlength="128"></label>
                <label class="wide"><span class="sr-only"><span data-i18n-zh="跳板机" data-i18n-en="Jump host">跳板机</span></span><span data-i18n-zh="主机 CA 公钥（可选）" data-i18n-en="Host CA key (optional)">主机 CA 公钥（可选）</span><textarea name="jumpHostCaKey" rows="2" maxlength="8192" spellcheck="false" placeholder="ssh-ed25519 AAAA... / ecdsa-sha2-nistp256 AAAA... / ssh-rsa AAAA..."></textarea><small class="credential-help"><span data-i18n-zh="配置后优先验证 OpenSSH 跳板机主机证书；仅支持 Ed25519、ECDSA 与 RSA SHA-2。" data-i18n-en="When configured, verifies OpenSSH jump host certificates first; only Ed25519, ECDSA and RSA SHA-2 are supported.">配置后优先验证 OpenSSH 跳板机主机证书；仅支持 Ed25519、ECDSA 与 RSA SHA-2。</span></small></label>
              </div>
            </section>
            <div id="jump-upstream-hops" class="jump-hop-list"></div>
            <div class="jump-hop-add"><button id="add-jump-hop" class="home-button" type="button"><span data-i18n-zh="＋ 添加下一跳" data-i18n-en="＋ Add hop">＋ 添加下一跳</span></button></div>
          </div>
          <template id="jump-hop-template">
            <section class="jump-hop" data-jump-hop aria-label="上游跳板机" data-i18n-aria-label-zh="上游跳板机" data-i18n-aria-label-en="Upstream jump host">
              <div class="jump-hop-head">
                <span class="jump-hop-badge" data-hop-label></span>
                <div class="jump-hop-title">
                  <strong><span data-i18n-zh="上游跳板机" data-i18n-en="Upstream jump host">上游跳板机</span></strong>
                  <small><span data-i18n-zh="私网地址或内部域名，由上一跳通过 direct-tcpip 连接" data-i18n-en="Private address or internal domain, reached from the previous hop via direct-tcpip">私网地址或内部域名，由上一跳通过 direct-tcpip 连接</span></small>
                </div>
                <button type="button" class="jump-hop-remove" data-remove-jump-hop><span data-i18n-zh="移除" data-i18n-en="Remove">移除</span></button>
              </div>
              <div class="host-form-grid">
                <label class="wide"><span data-i18n-zh="地址（私网）" data-i18n-en="Address (private network)">地址（私网）</span><input data-hop-field="host" maxlength="253" placeholder="10.0.0.6 或 jump.internal" data-i18n-placeholder-zh="10.0.0.6 或 jump.internal" data-i18n-placeholder-en="10.0.0.6 or jump.internal" required spellcheck="false"></label>
                <label><span data-i18n-zh="端口" data-i18n-en="Port">端口</span><input data-hop-field="port" type="number" min="1" max="65535" value="22" required></label>
                <label><span data-i18n-zh="用户名" data-i18n-en="Username">用户名</span><input data-hop-field="username" maxlength="128" value="root" required spellcheck="false"></label>
                <label class="wide"><span data-i18n-zh="认证方式" data-i18n-en="Authentication">认证方式</span><select data-hop-field="authMethod"><option value="publickey" data-i18n-zh="上传 / 填写私钥" data-i18n-en="Upload / paste private key">上传 / 填写私钥</option><option value="password" data-i18n-zh="密码" data-i18n-en="Password">密码</option><option value="keychain" data-i18n-zh="密钥链" data-i18n-en="Keychain">密钥链</option></select></label>
                <label class="wide" data-hop-field-wrap="password" hidden><span data-i18n-zh="密码" data-i18n-en="Password">密码</span><input data-hop-field="password" type="password" maxlength="4096" autocomplete="new-password"></label>
                <label class="wide" data-hop-field-wrap="privateKey" hidden><span data-i18n-zh="私钥" data-i18n-en="Private key">私钥</span><textarea data-hop-field="privateKey" rows="3" maxlength="65536" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" spellcheck="false"></textarea></label>
                <label class="wide" data-hop-field-wrap="keychainId" hidden><span data-i18n-zh="密钥" data-i18n-en="Keychain">密钥</span><select data-hop-field="keychainId"><option value="" data-i18n-zh="选择密钥" data-i18n-en="Select a key">选择密钥</option></select></label>
                <label class="wide" data-hop-field-wrap="certificate" hidden><span data-i18n-zh="SSH 证书（可选）" data-i18n-en="SSH certificate (optional)">SSH 证书（可选）</span><textarea data-hop-field="certificate" rows="2" maxlength="65536" spellcheck="false" placeholder="ssh-ed25519-cert-v01@openssh.com AAAA..."></textarea><small class="credential-help cert-expiry-hint" data-cert-expiry hidden></small></label>
                <label class="wide" data-hop-field-wrap="keyPassphrase" hidden><span data-i18n-zh="私钥口令" data-i18n-en="Key passphrase">私钥口令</span><input data-hop-field="keyPassphrase" type="password" maxlength="1024" autocomplete="off"></label>
                <label class="wide"><span data-i18n-zh="主机指纹" data-i18n-en="Host fingerprint">主机指纹</span><input data-hop-field="fingerprint" placeholder="SHA256:…，首次连接时确认" data-i18n-placeholder-zh="SHA256:…，首次连接时确认" data-i18n-placeholder-en="SHA256:…, confirmed on first connection" maxlength="128"></label>
                <label class="wide"><span data-i18n-zh="主机 CA 公钥（可选）" data-i18n-en="Host CA key (optional)">主机 CA 公钥（可选）</span><textarea data-hop-field="hostCaKey" rows="2" maxlength="8192" spellcheck="false" placeholder="ssh-ed25519 AAAA... / ecdsa-sha2-nistp256 AAAA... / ssh-rsa AAAA..."></textarea></label>
              </div>
            </section>
          </template>
          <details class="host-advanced"><summary><span data-i18n-zh="高级设置" data-i18n-en="Advanced settings">高级设置</span></summary><div class="host-form-grid">
            <label class="wide"><span data-i18n-zh="主机指纹" data-i18n-en="Host fingerprint">主机指纹</span><input name="fingerprint" placeholder="SHA256:…，首次连接时确认" data-i18n-placeholder-zh="SHA256:…，首次连接时确认" data-i18n-placeholder-en="SHA256:…, confirmed on first connection" maxlength="128"></label>
            <label class="wide"><span data-i18n-zh="主机 CA 公钥（可选）" data-i18n-en="Host CA key (optional)">主机 CA 公钥（可选）</span><textarea name="hostCaKey" rows="2" maxlength="8192" spellcheck="false" placeholder="ssh-ed25519 AAAA... / ecdsa-sha2-nistp256 AAAA... / ssh-rsa AAAA..."></textarea><small class="credential-help"><span data-i18n-zh="配置后优先验证 OpenSSH 主机证书；仅支持 Ed25519、ECDSA 与 RSA SHA-2。" data-i18n-en="When configured, verifies OpenSSH host certificates first; only Ed25519, ECDSA and RSA SHA-2 are supported.">配置后优先验证 OpenSSH 主机证书；仅支持 Ed25519、ECDSA 与 RSA SHA-2。</span></small></label>
            <label class="wide"><span data-i18n-zh="初始命令" data-i18n-en="Initial command">初始命令</span><input name="initialCommand" maxlength="4096" placeholder="可选" data-i18n-placeholder-zh="可选" data-i18n-placeholder-en="Optional"></label>
            <label><span data-i18n-zh="终端类型" data-i18n-en="Terminal type">终端类型</span><input name="termType" value="xterm-256color" maxlength="64" required></label>
            <label><span data-i18n-zh="编码" data-i18n-en="Encoding">编码</span><select name="encoding"><option value="utf-8">UTF-8</option><option value="gb18030">GB18030</option><option value="big5">Big5</option></select></label>
            <label class="wide"><span data-i18n-zh="会话机房" data-i18n-en="Session region">会话机房</span>
              <select name="sessionPlacement">
                <option value="auto" data-i18n-zh="自动（按主机位置）" data-i18n-en="Automatic (by host location)">自动（按主机位置）</option>
                <option value="apac-ne" data-i18n-zh="亚太东北（apac-ne）" data-i18n-en="Asia Pacific Northeast (apac-ne)">亚太东北（apac-ne）</option>
                <option value="apac-se" data-i18n-zh="亚太东南（apac-se）" data-i18n-en="Asia Pacific Southeast (apac-se)">亚太东南（apac-se）</option>
                <option value="apac" data-i18n-zh="亚太（apac）" data-i18n-en="Asia Pacific (apac)">亚太（apac）</option>
                <option value="oc" data-i18n-zh="大洋洲（oc）" data-i18n-en="Oceania (oc)">大洋洲（oc）</option>
                <option value="weur" data-i18n-zh="西欧（weur）" data-i18n-en="Western Europe (weur)">西欧（weur）</option>
                <option value="eeur" data-i18n-zh="东欧（eeur）" data-i18n-en="Eastern Europe (eeur)">东欧（eeur）</option>
                <option value="me" data-i18n-zh="中东（me）" data-i18n-en="Middle East (me)">中东（me）</option>
                <option value="afr" data-i18n-zh="非洲（afr）" data-i18n-en="Africa (afr)">非洲（afr）</option>
                <option value="wnam" data-i18n-zh="北美西部（wnam）" data-i18n-en="North America West (wnam)">北美西部（wnam）</option>
                <option value="enam" data-i18n-zh="北美东部（enam）" data-i18n-en="North America East (enam)">北美东部（enam）</option>
                <option value="sam" data-i18n-zh="南美（sam）" data-i18n-en="South America (sam)">南美（sam）</option>
              </select>
              <small class="credential-help"><span data-i18n-zh="仅影响新会话的 Durable Object 初始机房；Cloudflare 按可用性和距离尽力放置，不保证固定机房。" data-i18n-en="Affects only the initial Durable Object region for new sessions; Cloudflare places it by availability and distance on a best-effort basis, with no fixed region guarantee.">仅影响新会话的 Durable Object 初始机房；Cloudflare 按可用性和距离尽力放置，不保证固定机房。</span></small>
            </label>
            <label class="wide"><span data-i18n-zh="放置参考主机（可选）" data-i18n-en="Placement reference host (optional)">放置参考主机（可选）</span>
              <select name="locationHostId">
                <option value="" data-i18n-zh="无（按目标、首跳与请求来源自动推导）" data-i18n-en="None (derived automatically from the target, first hop and request origin)">无（按目标、首跳与请求来源自动推导）</option>
              </select>
              <small class="credential-help"><span data-i18n-zh="仅借用同账户另一台主机的定位或会话机房来推导新会话初始机房，不参与 SSH 连接；引用失效或跨账户时忽略。" data-i18n-en="Only borrows another host's location or session region in the same account to derive the initial session region; it is not used for SSH connections and is ignored if stale or cross-account.">仅借用同账户另一台主机的定位或会话机房来推导新会话初始机房，不参与 SSH 连接；引用失效或跨账户时忽略。</span></small>
            </label>
          </div></details>
          <p class="host-form-disclosure"><span data-i18n-zh="首次保存会将解析后的公网 IP 发给 IPWho 服务查询城市，不发送密码或私钥。" data-i18n-en="On first save, the resolved public IP is sent to IPWho to look up the city; passwords and private keys are never sent.">首次保存会将解析后的公网 IP 发给 IPWho 服务查询城市，不发送密码或私钥。</span></p>
          <section class="host-health" id="host-health-section" hidden aria-labelledby="host-health-title">
            <div class="host-health-head">
              <div><p class="home-eyebrow">HEALTH HISTORY</p><h3 id="host-health-title"><span data-i18n-zh="健康历史" data-i18n-en="Health history">健康历史</span></h3></div>
              <div class="host-health-ranges" role="group" aria-label="健康历史范围" data-i18n-aria-label-zh="健康历史范围" data-i18n-aria-label-en="Health history range">
                <button type="button" class="home-button" data-health-range="24h" aria-pressed="false"><span data-i18n-zh="24 小时" data-i18n-en="24 hours">24 小时</span></button>
                <button type="button" class="home-button" data-health-range="7d" aria-pressed="true"><span data-i18n-zh="7 天" data-i18n-en="7 days">7 天</span></button>
                <button type="button" class="home-button" data-health-range="30d" aria-pressed="false"><span data-i18n-zh="30 天" data-i18n-en="30 days">30 天</span></button>
                <button type="button" class="home-button" data-health-range="90d" aria-pressed="false"><span data-i18n-zh="90 天" data-i18n-en="90 days">90 天</span></button>
              </div>
            </div>
            <div id="host-health-summary" class="host-health-summary"></div>
            <div id="host-health-chart" class="host-health-chart"></div>
            <div class="host-health-legend" aria-hidden="true"><span class="legend-avg"><span data-i18n-zh="平均延迟" data-i18n-en="Average latency">平均延迟</span></span><span class="legend-p95"><span data-i18n-zh="P95 延迟" data-i18n-en="P95 latency">P95 延迟</span></span></div>
            <div id="host-health-events" class="host-health-events"></div>
            <p id="host-health-status" class="host-health-status" role="status" hidden></p>
          </section>
          <p id="host-form-error" class="host-form-error" role="alert" hidden></p>
          <div id="host-connection-stages" class="connection-stages" aria-label="连接诊断结果" data-i18n-aria-label-zh="连接诊断结果" data-i18n-aria-label-en="Connection diagnostics" hidden></div>
          <div class="dialog-actions"><button class="home-button close-dialog" type="button"><span data-i18n-zh="取消" data-i18n-en="Cancel">取消</span></button><button class="home-button" id="test-cloud-host" type="button"><span data-i18n-zh="测试连接" data-i18n-en="Test connection">测试连接</span></button><button class="home-button primary" id="save-cloud-host" type="submit"><span data-i18n-zh="加密保存" data-i18n-en="Save encrypted">加密保存</span></button></div>
        </form>
      </dialog>
      `;
}
