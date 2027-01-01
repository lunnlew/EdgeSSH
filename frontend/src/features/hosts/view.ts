import { MAX_SSH_CONFIG_BYTES } from './ssh-config';

export function hostEditorTemplate(): string {
  return `
<dialog id="host-editor-dialog" class="host-dialog" aria-labelledby="host-dialog-title">
        <form id="cloud-host-form" autocomplete="off">
          <input name="hostPublicKey" type="hidden">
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
            <label class="wide">标签<input name="tags" maxlength="700" placeholder="prod,web（逗号分隔，最多 20 个；留空表示清除）" spellcheck="false"><small class="credential-help">逗号分隔，保存时整体替换该主机的标签；单个标签不超过 32 个字符。</small></label>
            <label class="wide">主机地址<input name="host" maxlength="253" placeholder="IP 地址或域名" required spellcheck="false"></label>
            <label>SSH 用户名<input name="username" value="root" maxlength="128" required spellcheck="false"></label>
            <label>端口<input name="port" type="number" min="1" max="65535" value="22" required></label>
            <label class="wide">认证方式<select name="authMethod"><option value="password">密码</option><option value="publickey">上传 / 填写私钥</option><option value="keychain">密钥链</option></select></label>
            <label class="wide" id="cloud-password-field">密码<input name="password" type="password" maxlength="4096" autocomplete="new-password"><small class="credential-help" data-credential-hint>密码会由 Worker 加密后保存。</small></label>
            <label class="wide" id="cloud-key-field" hidden>私钥<textarea name="privateKey" rows="5" maxlength="65536" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" spellcheck="false"></textarea><small class="credential-help" data-credential-hint>OpenSSH、PEM、PKCS#8 私钥；若设了口令，请在下方填写。</small></label>
            <label class="wide" id="cloud-key-file-field" hidden>私钥文件<input name="privateKeyFile" type="file" accept=".pem,.key,.openssh,text/plain"></label>
            <label class="wide" id="cloud-keychain-field" hidden>已有密钥<select name="keychainId"><option value="">选择密钥</option></select></label>
            <label class="wide" id="cloud-certificate-field" hidden>SSH 证书（可选）<textarea name="certificate" rows="3" maxlength="65536" spellcheck="false" placeholder="ssh-ed25519-cert-v01@openssh.com AAAA..."></textarea><small class="credential-help" data-credential-hint>OpenSSH 用户证书（*.pub），需与私钥或密钥链中的私钥配对。</small><small class="credential-help cert-expiry-hint" data-cert-expiry hidden></small></label>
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
                <label class="wide" id="jump-certificate-field" hidden><span class="sr-only">跳板机</span>SSH 证书（可选）<textarea name="jumpCertificate" rows="3" maxlength="65536" spellcheck="false" placeholder="ssh-ed25519-cert-v01@openssh.com AAAA..."></textarea><small class="credential-help cert-expiry-hint" data-cert-expiry hidden></small></label>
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
                <label class="wide" data-hop-field-wrap="certificate" hidden>SSH 证书（可选）<textarea data-hop-field="certificate" rows="2" maxlength="65536" spellcheck="false" placeholder="ssh-ed25519-cert-v01@openssh.com AAAA..."></textarea><small class="credential-help cert-expiry-hint" data-cert-expiry hidden></small></label>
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
            <label class="wide">放置参考主机（可选）
              <select name="locationHostId">
                <option value="">无（按目标、首跳与请求来源自动推导）</option>
              </select>
              <small class="credential-help">仅借用同账户另一台主机的定位或会话机房来推导新会话初始机房，不参与 SSH 连接；引用失效或跨账户时忽略。</small>
            </label>
          </div></details>
          <p class="host-form-disclosure">首次保存会将解析后的公网 IP 发给 IPWho 服务查询城市，不发送密码或私钥。</p>
          <section class="host-health" id="host-health-section" hidden aria-labelledby="host-health-title">
            <div class="host-health-head">
              <div><p class="home-eyebrow">HEALTH HISTORY</p><h3 id="host-health-title">健康历史</h3></div>
              <div class="host-health-ranges" role="group" aria-label="健康历史范围">
                <button type="button" class="home-button" data-health-range="24h" aria-pressed="false">24 小时</button>
                <button type="button" class="home-button" data-health-range="7d" aria-pressed="true">7 天</button>
                <button type="button" class="home-button" data-health-range="30d" aria-pressed="false">30 天</button>
                <button type="button" class="home-button" data-health-range="90d" aria-pressed="false">90 天</button>
              </div>
            </div>
            <div id="host-health-summary" class="host-health-summary"></div>
            <div id="host-health-chart" class="host-health-chart"></div>
            <div class="host-health-legend" aria-hidden="true"><span class="legend-avg">平均延迟</span><span class="legend-p95">P95 延迟</span></div>
            <div id="host-health-events" class="host-health-events"></div>
            <p id="host-health-status" class="host-health-status" role="status" hidden></p>
          </section>
          <p id="host-form-error" class="host-form-error" role="alert" hidden></p>
          <div id="host-connection-stages" class="connection-stages" aria-label="连接诊断结果" hidden></div>
          <div class="dialog-actions"><button class="home-button close-dialog" type="button">取消</button><button class="home-button" id="test-cloud-host" type="button">测试连接</button><button class="home-button primary" id="save-cloud-host" type="submit">加密保存</button></div>
        </form>
      </dialog>
      `;
}
