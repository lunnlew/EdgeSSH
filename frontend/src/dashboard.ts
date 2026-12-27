import { api, saveHost, removeHost, refreshHostLocation, probeHostStatus, hostCredentials, hostJumpCredentials, meshConfig, createMeshNode, getMeshNodeStatus, deleteMeshNode, type Credentials, type HostInput, type JumpHostInput } from './cloud-api';
import type { CloudHost, CloudHostJump, HostReachabilityState, HostStatusScope } from '../../src/shared/host-contracts';
import type { HostGlobe } from './globe';
import type { FilePage } from './file-page';
import type { Snippets } from './snippets';
import { ForwardPage } from './forward-page';
import { createElement, KeyRound, Bot } from 'lucide';
import { Keychain, fillKeychainSelect } from './keychain';
import { AgentCliPage } from './agent-cli-page';
import { countryFlag } from './flags';
import { systemIcon } from './os-icons';
import { testConnection } from './connection-test';
import { HostPreferences } from './host-preferences';
import { CommandPalette, type CommandPaletteItem } from './command-palette';
import { MAX_SSH_CONFIG_BYTES, parseSshConfig, type SshConfigHost } from './ssh-config';
import { SecurityDialog } from './security-dialog';
import { HostStatusAlertTracker, loadStatusAlertsEnabled, saveStatusAlertsEnabled, statusAlertNotification } from './status-alerts';
import './dashboard.css';

interface DashboardActions {
  files: FilePage;
  snippets: Snippets;
  keychain: Keychain;
  refresh(): Promise<CloudHost[]>;
  connect(host: CloudHost): Promise<void>;
  quickConnect(): void;
  leaveWorkspace(force?: boolean): Promise<boolean>;
}

const paletteKey = 'workers-webssh.dashboardPalette';
const MAX_JUMP_HOPS = 4;
const HOST_STATUS_TTL_MS = 60_000;
const HOST_STATUS_BACKGROUND_TTL_MS = 5 * 60_000;
const HOST_STATUS_POLL_MS = 30_000;
const HOST_STATUS_CONCURRENCY = 4;
type HostStatusViewState = 'checking' | HostReachabilityState;
interface HostStatusEntry {
  signature: string;
  state: HostStatusViewState;
  checkedAt?: number;
  latencyMs?: number;
  scope?: HostStatusScope;
  detail?: string;
}
interface HostStatusRequest {
  hostId: string;
  signature: string;
  priority: boolean;
}
function hostStatusSignature(host: CloudHost): string {
  return host.jump
    ? `gateway:${host.jump.host}:${host.jump.port}`
    : `target:${host.host}:${host.port}`;
}
function hostStatusLabel(entry?: HostStatusEntry): string {
  if (!entry || entry.state === 'checking') return '检测中';
  if (entry.state === 'unknown') return '未知';
  const online = entry.state === 'online';
  if (entry.scope === 'gateway') return online ? '入口可达' : '入口离线';
  if (entry.scope === 'mesh') return online ? '节点可达' : '节点离线';
  return online ? '在线' : '离线';
}
function hostStatusDescription(entry?: HostStatusEntry): string {
  if (!entry || entry.state === 'checking') return '正在检测 TCP 端口连通性…';
  const checkedAt = entry.checkedAt
    ? ` · ${new Date(entry.checkedAt).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
    : '';
  if (entry.state === 'unknown') {
    return `无法判断在线状态${entry.detail ? `：${entry.detail}` : ''}${checkedAt}`;
  }
  const target = entry.scope === 'gateway' ? '第一跳公网入口'
    : entry.scope === 'mesh' ? 'Mesh 节点' : '目标主机';
  const latency = entry.latencyMs === undefined ? '' : ` · ${Math.round(entry.latencyMs)} ms`;
  const detail = entry.detail ? ` · ${entry.detail}` : '';
  return `${target} TCP 端口${entry.state === 'online' ? '可连接' : '不可连接'}${latency}${detail}${checkedAt}（仅检测端口，不验证 SSH 登录）`;
}
const STATIC_JUMP_FIELDS: Record<string, string> = {
  host: 'jumpHost', port: 'jumpPort', username: 'jumpUsername', authMethod: 'jumpAuthMethod',
  password: 'jumpPassword', privateKey: 'jumpPrivateKey', keychainId: 'jumpKeychainId',
  keyPassphrase: 'jumpKeyPassphrase', certificate: 'jumpCertificate', fingerprint: 'jumpFingerprint',
  hostCaKey: 'jumpHostCaKey',
};
// 各配色对应的视觉色标定义在 dashboard.css 中，保持颜色变量单一来源。
const palettes = [
  { id: 'mint', label: '薄荷黑' },
  { id: 'orange', label: '炭黑橙' },
  { id: 'blue', label: '深海蓝' },
  { id: 'white', label: '浅白橙' },
] as const;
type PaletteId = (typeof palettes)[number]['id'];
function jumpChainHops(jump?: CloudHostJump): CloudHostJump[] {
  const hops: CloudHostJump[] = [];
  for (let hop = jump; hop; hop = hop.jump) hops.push(hop);
  return hops;
}

const icons = {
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
function icon(name: keyof typeof icons): string { return `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`; }

export class Dashboard {
  readonly root = document.createElement('section');
  private hosts: CloudHost[] = [];
  private group = '';
  private globe?: HostGlobe;
  private editing?: CloudHost;
  private sshImportHosts: SshConfigHost[] = [];
  private sshImportWarnings: string[] = [];
  private busy = false;
  private isHome = true;
  private rotation: 'initial' | 'paused' | 'resumed' | 'forced' = 'initial';
  private get paused(): boolean { return this.rotation === 'paused'; }
  private authenticated = false;
  private returnFocus?: HTMLElement;
  private closePaletteMenu?: () => void;
  private readonly dialog: HTMLDialogElement;
  private readonly backupDialog: HTMLDialogElement;
  private readonly securityDialog: SecurityDialog;
  private readonly statusAlerts = new HostStatusAlertTracker();
  private statusAlertsEnabled = false;
  private backupBusy = false;
  private readonly form: HTMLFormElement;
  private readonly forwarding = new ForwardPage();
  private readonly agentCli = new AgentCliPage();
  private meshAvailable = false;
  private meshNodeId: string | null = null;
  private meshPoll: ReturnType<typeof setInterval> | null = null;
  private readonly hostStatuses = new Map<string, HostStatusEntry>();
  private readonly statusQueue: HostStatusRequest[] = [];
  private readonly statusQueued = new Set<string>();
  private statusActive = 0;
  private statusScrollFrame = 0;
  private readonly preferences = new HostPreferences();
  private readonly palette: CommandPalette;
  private meshIp: string | null = null;
  private meshOriginIp: string | null = null;
  private firstJumpMeta?: CloudHostJump;
  private firstJumpCredentials?: Credentials;
  private readonly savedJumpCredentials = new Map<number, Credentials>();
  private readonly jumpHopMeta = new WeakMap<HTMLElement, CloudHostJump>();
  private readonly jumpHopCredentials = new WeakMap<HTMLElement, Credentials>();
  private readonly jumpHopIndex = new WeakMap<HTMLElement, number>();

  constructor(private readonly actions: DashboardActions) {
    this.root.id = 'dashboard';
    this.root.innerHTML = `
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
      </dialog>`;
    this.palette = new CommandPalette(this.root);
    this.setupPalette();
    document.body.prepend(this.root);
    this.get('.home-layout').append(this.actions.files.root);
    this.get('.home-layout').append(this.actions.snippets.page);
    this.get('.home-layout').append(this.forwarding.root);
    this.get('.home-layout').append(this.actions.keychain.root);
    this.get('.home-layout').append(this.agentCli.root);
    this.get('#rail-keychain').prepend(createElement(KeyRound));
    this.get('#rail-agent-cli').prepend(createElement(Bot));
    this.actions.keychain.addEventListener('change', () => {
      fillKeychainSelect(this.field('keychainId') as HTMLSelectElement, this.actions.keychain.keys);
      fillKeychainSelect(this.field('jumpKeychainId') as HTMLSelectElement, this.actions.keychain.keys);
      for (const select of this.get('#jump-upstream-hops').querySelectorAll<HTMLSelectElement>('select[data-hop-field="keychainId"]')) {
        fillKeychainSelect(select, this.actions.keychain.keys, select.value);
      }
    });
    this.get('#add-jump-hop').addEventListener('click', () => {
      const row = this.appendJumpHop();
      this.updateJumpFieldVisibility();
      row?.querySelector<HTMLInputElement>('[data-hop-field="host"]')?.focus();
    });
    this.dialog = this.get<HTMLDialogElement>('#host-editor-dialog');
    this.backupDialog = this.get<HTMLDialogElement>('#backup-dialog');
    this.form = this.get<HTMLFormElement>('#cloud-host-form');
    this.get('#open-backup').addEventListener('click', () => this.openBackupDialog());
    this.get('#close-backup-dialog').addEventListener('click', () => this.closeBackupDialog());
    this.backupDialog.addEventListener('cancel', (event) => { if (this.backupBusy) event.preventDefault(); });
    this.backupDialog.addEventListener('close', () => this.resetBackupDialog());
    this.get('#backup-export-button').addEventListener('click', () => void this.exportBackup());
    this.get('#backup-import-button').addEventListener('click', () => void this.importBackup());
    this.securityDialog = new SecurityDialog((targetType, targetId) => {
      if (!targetId) return null;
      if (targetType === 'host') return this.hosts.find((host) => host.id === targetId)?.name ?? null;
      if (targetType === 'keychain') return this.actions.keychain.keys.find((key) => key.id === targetId)?.name ?? null;
      return null;
    });
    this.root.append(this.securityDialog.root);
    this.get('#open-security').addEventListener('click', () => this.openSecurityDialog());
    this.get('#status-alerts-toggle').addEventListener('click', () => void this.toggleStatusAlerts());
    const storedAlerts = loadStatusAlertsEnabled();
    this.statusAlertsEnabled = storedAlerts && typeof Notification !== 'undefined' && Notification.permission === 'granted';
    if (storedAlerts && !this.statusAlertsEnabled) saveStatusAlertsEnabled(false);
    this.updateStatusAlertsButton();
    this.get('#account-action').addEventListener('click', async (event) => {
      if (!this.authenticated) return;
      event.preventDefault();
      try {
        const { redirect } = await api<{ redirect: string }>('/api/auth/logout', 'POST');
        location.assign(redirect);
      } catch (error) { this.notice(error instanceof Error ? error.message : '退出失败，请重试。'); }
    });
    window.addEventListener('auth-required', () => this.signedOut());
    this.root.querySelectorAll<HTMLButtonElement>('[data-add]').forEach((button) => button.addEventListener('click', () => this.openEditor()));
    this.root.querySelectorAll('.close-dialog').forEach((button) => button.addEventListener('click', () => this.closeEditor()));
    this.dialog.addEventListener('cancel', (event) => { if (this.busy) event.preventDefault(); });
    this.dialog.addEventListener('close', () => { this.stopMeshPoll(); this.form.reset(); this.editing = undefined; this.returnFocus?.focus(); });
    this.get('#host-search').addEventListener('input', () => this.renderList());
    this.get('#host-list').addEventListener('scroll', () => {
      if (this.statusScrollFrame) return;
      this.statusScrollFrame = requestAnimationFrame(() => {
        this.statusScrollFrame = 0;
        this.refreshHostStatuses();
      });
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.refreshHostStatuses();
    });
    window.setInterval(() => this.refreshHostStatuses(), HOST_STATUS_POLL_MS);
    this.get('#refresh-hosts').addEventListener('click', () => void this.refresh(true));
    this.get('#rail-overview').addEventListener('click', async () => {
      if (!this.actions.files.confirmLeave()) return;
      if (!this.isHome && !(await this.actions.leaveWorkspace())) return;
      this.show();
    });
    this.get('#rail-files').addEventListener('click', () => this.showFiles());
    this.get('#rail-snippets').addEventListener('click', () => this.showSnippets());
    this.get('#rail-keychain').addEventListener('click', () => this.showKeychain());
    this.get('#rail-forward').addEventListener('click', () => this.showForwarding());
    this.get('#rail-agent-cli').addEventListener('click', () => this.showAgentCli());
    for (const id of ['#quick-connect', '#bottom-quick']) this.get(id).addEventListener('click', async () => {
      if (this.busy || !this.actions.files.confirmLeave()) return;
      if (!(await this.actions.leaveWorkspace())) return;
      this.openWorkspace(); this.actions.quickConnect();
    });
    this.field('authMethod').addEventListener('change', () => this.updateCredentialFields());
    this.field('onboardingMode').addEventListener('change', () => { this.updateMeshFields(); this.updateJumpFields(); });
    this.field('jumpAuthMethod').addEventListener('change', () => this.updateJumpCredentialFields());
    this.field('name').addEventListener('input', () => {
      if (this.field('onboardingMode').value === 'mesh' && !this.meshNodeId) {
        this.field('meshNodeName').value = this.field('name').value.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+/, '').slice(0, 60);
      }
    });
    this.get('#create-mesh-node').addEventListener('click', () => void this.createNode());
    this.get('#copy-mesh-command').addEventListener('click', () => void this.copyMeshCommand());
    this.get('#cleanup-mesh-node').addEventListener('click', () => void this.cleanupMeshNode(false));
    void meshConfig().then(({ enabled }) => {
      this.meshAvailable = enabled;
      this.updateModeOptions();
    }).catch(() => { this.meshAvailable = false; this.updateModeOptions(); });
    this.field('privateKeyFile').addEventListener('change', async () => {
      const input = this.field('privateKeyFile') as HTMLInputElement;
      const file = input.files?.[0]; input.setCustomValidity(''); if (!file) return;
      input.setCustomValidity('正在读取私钥文件。');
      try {
        if (file.size > 65536) throw new Error('私钥文件不能超过 64 KiB。');
        const text = await file.text();
        if (this.dialog.open && input.files?.[0] === file) { this.field('privateKey').value = text; input.setCustomValidity(''); }
      } catch (error) {
        if (input.files?.[0] !== file) return;
        input.setCustomValidity('私钥文件读取失败，请重新选择。');
        this.get('#host-form-error').textContent = error instanceof Error ? error.message : '私钥读取失败。'; this.get('#host-form-error').hidden = false;
      }
    });
    this.get('#test-cloud-host').addEventListener('click', () => void this.test());
    this.get<HTMLInputElement>('#ssh-config-file').addEventListener('change', () => void this.readSshConfigFile());
    this.get('#parse-ssh-config').addEventListener('click', () => this.parseSshImport());
    this.get<HTMLSelectElement>('#ssh-config-alias').addEventListener('change', () => this.updateSshImportPreview());
    this.get('#apply-ssh-config').addEventListener('click', () => this.applySshImport());
    this.form.addEventListener('submit', (event) => { event.preventDefault(); void this.save(); });
    const rotationButton = this.get('#pause-globe');
    rotationButton.addEventListener('click', () => {
      // 初始和继续都遵循系统偏好，只有明确选择强制旋转后才忽略减少动画设置。
      this.rotation = this.rotation === 'paused' ? 'resumed'
        : this.rotation === 'resumed' ? 'forced' : 'paused';
      rotationButton.setAttribute('aria-pressed', String(this.paused));
      rotationButton.textContent = this.paused ? '继续旋转'
        : this.rotation === 'resumed' ? '强制旋转' : '暂停旋转';
      this.updateGlobeRotation();
    });
    document.addEventListener('keydown', (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
      if (this.palette.isOpen) {
        event.preventDefault();
        this.palette.focusSearch();
        return;
      }
      if (!this.isHome || !this.authenticated || this.dialog.open || this.busy) return;
      event.preventDefault();
      this.openCommandPalette();
    });
    const back = document.createElement('button');
    back.className = 'icon-button home-back'; back.textContent = '← 主机总览'; back.type = 'button';
    back.addEventListener('click', async () => {
      if (!this.actions.files.confirmLeave()) return;
      if (!(await this.actions.leaveWorkspace())) return;
      this.show(); void this.refresh();
    });
    document.querySelector('#app .topbar-actions')!.prepend(back);
    const files = document.createElement('button');
    files.className = 'icon-button home-back'; files.textContent = '文件管理'; files.type = 'button';
    files.addEventListener('click', () => this.showFiles());
    document.querySelector('#app .topbar-actions')!.prepend(files);
    const forwarding = document.createElement('button');
    forwarding.className = 'icon-button home-back'; forwarding.textContent = '端口转发'; forwarding.type = 'button';
    forwarding.addEventListener('click', () => this.showForwarding());
    document.querySelector('#app .topbar-actions')!.append(forwarding);
    this.show();
  }

  private updateGlobeRotation(): void {
    this.globe?.setActive(this.isHome && !this.paused, this.rotation === 'forced');
  }

  private setupPalette(): void {
    // 首次进入时匹配终端明暗，用户主动选择过首页配色后则各自独立。
    let current: PaletteId = document.documentElement.dataset.theme === 'light' ? 'white' : 'mint';
    try {
      const saved = localStorage.getItem(paletteKey);
      const matched = palettes.find(item => item.id === saved);
      if (matched) current = matched.id;
    } catch { /* 禁用存储时沿用终端明暗。 */ }

    const picker = this.get('.palette-picker');
    const trigger = this.get<HTMLButtonElement>('#dashboard-theme');
    const menu = this.get('#dashboard-theme-menu');
    const options = Array.from(menu.querySelectorAll<HTMLButtonElement>('.palette-option'));

    const apply = (next: PaletteId) => {
      current = next;
      document.body.dataset.dashboardPalette = current;
      for (const option of options) {
        option.setAttribute('aria-checked', String(option.dataset.palette === current));
      }
      this.globe?.refreshColors();
    };
    const close = (restoreFocus = false) => {
      if (menu.hidden) return;
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus) trigger.focus();
    };
    const open = (focusTarget?: HTMLButtonElement) => {
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      if (focusTarget) focusTarget.focus();
    };
    const activeOption = () => options.find(option => option.dataset.palette === current) ?? options[0];

    this.closePaletteMenu = () => close();
    apply(current);

    trigger.addEventListener('click', (event) => {
      if (!menu.hidden) { close(); return; }
      // 键盘触发（detail === 0）时自动聚焦当前配色项，便于继续用方向键切换。
      open(event.detail === 0 ? activeOption() : undefined);
    });
    menu.addEventListener('click', (event) => {
      const option = (event.target as Element).closest<HTMLButtonElement>('.palette-option');
      const next = option?.dataset.palette as PaletteId | undefined;
      if (!next) return;
      apply(next);
      try { localStorage.setItem(paletteKey, next); } catch { /* 无法持久化时仍保留本页配色。 */ }
      close(true);
    });
    // 统一在容器层处理菜单键盘事件，避免触发按钮与容器重复消费同一次按键。
    picker.addEventListener('keydown', (event) => {
      if (menu.hidden) {
        if (event.target === trigger && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          open(event.key === 'ArrowUp' ? options[options.length - 1] : activeOption());
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        close(true);
        return;
      }
      if (event.key === 'Tab') { close(); return; }
      const focusedIndex = options.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const base = focusedIndex >= 0 ? focusedIndex : options.indexOf(activeOption());
        options[(base + delta + options.length) % options.length].focus();
      } else if (focusedIndex >= 0 && event.key === 'Home') {
        event.preventDefault();
        options[0].focus();
      } else if (focusedIndex >= 0 && event.key === 'End') {
        event.preventDefault();
        options[options.length - 1].focus();
      }
    });
    // 点击选择器外部时收起菜单，避免遮挡页面内容。
    document.addEventListener('pointerdown', (event) => {
      if (!menu.hidden && !picker.contains(event.target as Node)) close();
    });
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T { return this.root.querySelector<T>(selector)!; }
  private field(name: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
    return this.form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  }

  async start(): Promise<void> {
    try {
      const { account, provider } = await api<{ account: { username: string }; provider: string }>('/api/auth/me');
      this.authenticated = true;
      this.get('#account-label').textContent = account.username;
      this.get('.account-avatar').textContent = account.username.slice(0, 1).toUpperCase();
      this.get('#auth-provider-label').textContent = provider === 'github' ? 'GitHub' : 'Access';
      this.agentCli.setProvider(provider);
      const action = this.get<HTMLAnchorElement>('#account-action');
      action.textContent = '退出'; action.title = '退出登录'; action.href = '/api/auth/logout';
      await this.refresh();
    } catch (error) {
      this.signedOut();
      this.notice(error instanceof Error ? error.message : '无法验证管理员身份。');
    }
    try {
      const { HostGlobe } = await import('./globe');
      this.globe = new HostGlobe(
        this.get('#host-globe'),
        (host) => void this.connectHost(host),
        (hostId) => {
          const host = this.hosts.find((item) => item.id === hostId);
          return host ? this.hostStatusEntry(host)?.state : undefined;
        },
      );
      this.globe.setHosts(this.hosts);
      this.updateGlobeRotation();
    } catch { this.get('#host-globe').textContent = '地图暂不可用，请从主机列表连接。'; }
    this.consumeDeepLink();
  }

  /** 支持通过 `?hostId=` 在新浏览器标签页打开并连接已保存的主机；链接不含凭据。 */
  private consumeDeepLink(): void {
    const url = new URL(location.href);
    const hostId = url.searchParams.get('hostId');
    if (!hostId || !this.authenticated) return;
    url.searchParams.delete('hostId');
    history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    const host = this.hosts.find((item) => item.id === hostId);
    if (!host) { this.notice('链接中的主机不存在或已删除。'); return; }
    void this.connectHost(host);
  }

  setHosts(hosts: CloudHost[]): void {
    this.hosts = hosts;
    this.actions.files.setHosts(hosts);
    this.forwarding.setHosts(hosts);
    const hostIds = new Set(hosts.map((host) => host.id));
    for (const id of this.hostStatuses.keys()) if (!hostIds.has(id)) this.hostStatuses.delete(id);
    this.statusAlerts.prune(hostIds);
    if (this.group && !hosts.some((host) => host.group === this.group)) this.group = '';
    this.renderFilters(); this.renderList();
    this.globe?.setHosts(hosts);
    this.get('#region-count').textContent = `${new Set(hosts.map((host) => host.location?.countryCode).filter(Boolean)).size} 个国家 / 地区`;
    this.get('#host-total').textContent = `${hosts.length} 台主机 · ${hosts.filter((host) => !host.location).length} 台位置未知`;
  }

  async refresh(forceStatus = false): Promise<void> {
    const button = this.get<HTMLButtonElement>('#refresh-hosts');
    button.disabled = true;
    try {
      const hosts = await this.actions.refresh();
      this.preferences.prune(hosts.map((host) => host.id));
      this.setHosts(hosts);
      this.get('#home-notice').hidden = true;
      if (forceStatus) this.refreshHostStatuses(true);
    }
    catch (error) { this.notice(error instanceof Error ? error.message : '主机加载失败，请重试。'); }
    finally { button.disabled = false; }
  }

  show(): void {
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.isHome = true; this.root.hidden = false;
    this.get('.home-content').hidden = false;
    this.selectNavigation('rail-overview');
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'dashboard';
    this.globe?.refreshColors();
    this.updateGlobeRotation();
    this.refreshHostStatuses();
  }

  openWorkspace(): void {
    if (this.backupDialog.open && !this.backupBusy) this.backupDialog.close();
    if (this.securityDialog.open) this.securityDialog.close();
    this.palette.close();
    this.closePaletteMenu?.();
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.isHome = false; this.root.hidden = true;
    document.getElementById('app')!.hidden = false;
    document.body.dataset.view = 'workspace';
    this.globe?.setActive(false);
    window.dispatchEvent(new Event('resize'));
    this.actions.snippets.load();
  }

  showFiles(): void {
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    this.actions.snippets.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'files';
    this.selectNavigation('rail-files');
    this.globe?.setActive(false);
    this.actions.files.show();
  }

  showSnippets(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.forwarding.hide();
    // 仅切换视图，不结束 SSH；在片段页编辑后可回到同一会话。
    this.actions.files.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'snippets';
    this.selectNavigation('rail-snippets');
    this.globe?.setActive(false);
    this.actions.snippets.show();
  }

  showForwarding(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.agentCli.hide();
    this.actions.keychain.hide();
    this.actions.files.hide();
    this.actions.snippets.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'forward';
    this.selectNavigation('rail-forward');
    this.globe?.setActive(false);
    this.forwarding.show();
  }

  showKeychain(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.agentCli.hide();
    this.actions.files.hide(); this.actions.snippets.hide(); this.forwarding.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'keychain'; this.selectNavigation('rail-keychain');
    this.get('#rail-keychain').scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.globe?.setActive(false); this.actions.keychain.show();
  }

  showAgentCli(): void {
    if (!this.actions.files.confirmLeave()) return;
    this.actions.files.hide(); this.actions.snippets.hide(); this.forwarding.hide(); this.actions.keychain.hide();
    this.isHome = false; this.root.hidden = false;
    this.get('.home-content').hidden = true;
    document.getElementById('app')!.hidden = true;
    document.body.dataset.view = 'agent-cli'; this.selectNavigation('rail-agent-cli');
    this.get('#rail-agent-cli').scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.globe?.setActive(false); this.agentCli.show();
  }

  private selectNavigation(id: string): void {
    this.root.querySelectorAll<HTMLElement>('.rail-item').forEach((button) => {
      button.classList.toggle('selected', button.id === id);
      if (button.id === id) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
  }

  private notice(message: string): void {
    const notice = this.get('#home-notice'); notice.textContent = message; notice.hidden = false;
  }

  private signedOut(): void {
    // Authentication revocation must not be blocked by an unsavable draft.
    this.palette.close();
    void this.actions.leaveWorkspace(true);
    this.actions.snippets.clear();
    this.actions.keychain.clear();
    this.hostStatuses.clear();
    this.statusAlerts.reset();
    if (this.securityDialog.open) this.securityDialog.close();
    this.statusQueue.length = 0;
    this.statusQueued.clear();
    this.authenticated = false;
    this.get('#account-label').textContent = '未登录';
    const action = this.get<HTMLAnchorElement>('#account-action');
    action.href = '/auth/login'; action.textContent = '登录'; action.title = '管理员登录';
    this.setHosts([]);
    this.get('#host-list').textContent = '请点击右上角「登录」验证管理员身份。';
    this.root.querySelectorAll<HTMLButtonElement>('[data-add], #quick-connect, #bottom-quick, #rail-snippets, #rail-keychain').forEach((button) => { button.disabled = true; });
    this.show();
  }

  private renderFilters(): void {
    const root = this.get('#host-filters'); root.replaceChildren();
    for (const group of ['', ...new Set(this.hosts.map((host) => host.group))]) {
      const button = document.createElement('button'); button.type = 'button';
      button.className = this.group === group ? 'active' : '';
      button.setAttribute('aria-pressed', String(this.group === group));
      button.textContent = `${group || '全部主机'}  ${group ? this.hosts.filter((host) => host.group === group).length : this.hosts.length}`;
      button.addEventListener('click', () => { this.group = group; this.renderFilters(); this.renderList(); });
      root.append(button);
    }
  }

  private renderList(): void {
    const query = this.get<HTMLInputElement>('#host-search').value.trim().toLowerCase();
    const hosts = this.hosts.filter((host) => (!this.group || host.group === this.group)
      && [host.name, host.host, host.username, host.group, host.location?.city ?? '',
        ...jumpChainHops(host.jump).map((hop) => `${hop.username}@${hop.host}:${hop.port}`)].join(' ').toLowerCase().includes(query));
    const list = this.get('#host-list'); list.replaceChildren();
    if (!hosts.length) {
      const empty = document.createElement('div'); empty.className = 'home-empty';
      empty.innerHTML = `${icon('server')}<strong></strong><p></p>`;
      empty.querySelector('strong')!.textContent = this.hosts.length ? '没有匹配的主机' : '从你的第一台服务器开始';
      empty.querySelector('p')!.textContent = this.hosts.length ? '试试其他名称、分组或 IP 地址。' : '添加主机后，它会出现在列表与地球上。';
      list.append(empty); return;
    }
    const favoriteHosts = hosts.filter((host) => this.preferences.isFavorite(host.id));
    const sections: { label: string; hosts: CloudHost[] }[] = [];
    if (favoriteHosts.length) sections.push({ label: `★ 收藏 · ${favoriteHosts.length}`, hosts: favoriteHosts });
    for (const group of new Set(hosts.map((host) => host.group))) {
      const groupHosts = hosts.filter((host) => host.group === group && !this.preferences.isFavorite(host.id));
      if (groupHosts.length) sections.push({ label: `${group} · ${groupHosts.length}`, hosts: groupHosts });
    }
    for (const section of sections) {
      const heading = document.createElement('h3'); heading.className = 'host-group-heading';
      heading.textContent = section.label; list.append(heading);
      for (const host of section.hosts) list.append(this.createHostRow(host));
    }
    this.refreshHostStatuses();
  }

  private createHostRow(host: CloudHost): HTMLElement {
    const row = document.createElement('article'); row.className = 'host-row'; row.dataset.hostId = host.id;
    const symbol = document.createElement('span'); symbol.className = 'host-symbol';
    symbol.innerHTML = systemIcon(host.system, icon('server'));
    const systemLabel = host.system
      ? [host.system.name, host.system.version, host.system.architecture].filter(Boolean).join(' · ')
      : '连接主机后自动探测操作系统';
    symbol.title = systemLabel;
    symbol.setAttribute('role', 'img');
    symbol.setAttribute('aria-label', systemLabel);
    const copy = document.createElement('div'); copy.className = 'host-copy';
    const nameLine = document.createElement('div'); nameLine.className = 'host-name-line';
    const favorite = document.createElement('button'); favorite.type = 'button'; favorite.className = 'host-favorite';
    favorite.dataset.favoriteHost = host.id;
    const favorited = this.preferences.isFavorite(host.id);
    favorite.setAttribute('aria-pressed', String(favorited));
    favorite.setAttribute('aria-label', `${favorited ? '取消收藏' : '收藏'} ${host.name}`);
    favorite.title = `${favorited ? '取消收藏' : '收藏'}（仅保存在此浏览器）`;
    favorite.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons.star}</svg>`;
    favorite.addEventListener('click', () => {
      this.preferences.toggleFavorite(host.id);
      this.renderList();
      this.root.querySelector<HTMLElement>(`.host-row[data-host-id="${CSS.escape(host.id)}"] .host-favorite`)?.focus();
    });
    const name = document.createElement('strong'); name.textContent = host.name;
    const status = this.createHostStatusElement(host.id);
    this.applyHostStatus(status, this.hostStatusEntry(host));
    const newTab = document.createElement('a'); newTab.className = 'host-new-tab';
    const tabUrl = new URL(window.location.pathname, window.location.origin);
    tabUrl.searchParams.set('hostId', host.id);
    newTab.href = tabUrl.toString();
    newTab.target = '_blank'; newTab.rel = 'noopener';
    newTab.title = '在新标签页打开（独立 SSH 会话）';
    newTab.setAttribute('aria-label', `在新标签页打开 ${host.name}`);
    newTab.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons.external}</svg>`;
    nameLine.append(favorite, name, status, newTab);
    const hops = jumpChainHops(host.jump);
    if (hops.length) {
      const badge = document.createElement('span'); badge.className = 'host-jump-badge';
      badge.textContent = `经 ${hops.length} 跳`;
      badge.title = `跳板机链：${hops.map((hop) => `${hop.username}@${hop.host}:${hop.port}`).join(' → ')} → ${host.username}@${host.host}:${host.port}`;
      nameLine.append(badge);
    }
    const address = document.createElement('span'); address.textContent = `${host.username}@${host.host}:${host.port}`; address.title = address.textContent;
    copy.append(nameLine, address);
    const location = document.createElement('span'); location.className = 'host-location';
    const locationText = document.createElement('span'); locationText.className = 'host-location-text';
    if (host.location) {
      const place = host.location.city || host.location.region || host.location.country;
      locationText.textContent = place;
      location.title = [place, host.location.region, host.location.ip].filter(Boolean).join(' · ');
      location.append(countryFlag(host.location.countryCode), locationText);
    } else {
      location.classList.add('unknown');
      locationText.textContent = '位置未知';
      location.append(locationText);
    }
    const relocate = document.createElement('button'); relocate.type = 'button'; relocate.className = 'host-location-refresh';
    relocate.innerHTML = icon('refresh'); relocate.title = '重新获取公网 IP 与位置';
    relocate.setAttribute('aria-label', `重新获取 ${host.name} 的公网 IP 与位置`);
    relocate.addEventListener('click', () => void this.refreshLocation(host, relocate));
    location.append(relocate);
    const connect = document.createElement('button'); connect.className = 'home-button connect-host'; connect.textContent = '连接'; connect.type = 'button';
    connect.addEventListener('click', () => void this.connectHost(host));
    const edit = document.createElement('button'); edit.className = 'host-row-action'; edit.textContent = '编辑'; edit.type = 'button'; edit.setAttribute('aria-label', `编辑 ${host.name}`);
    edit.addEventListener('click', () => this.openEditor(host));
    const remove = document.createElement('button'); remove.className = 'host-row-action delete'; remove.textContent = '×'; remove.type = 'button'; remove.setAttribute('aria-label', `删除 ${host.name}`);
    remove.addEventListener('click', async () => {
      if (!confirm(`删除主机「${host.name}」及保存的凭据？此操作不会删除服务器。`)) return;
      remove.disabled = true;
      try {
        await removeHost(host.id);
        this.preferences.prune(this.hosts.filter((item) => item.id !== host.id).map((item) => item.id));
        await this.refresh();
      }
      catch (error) { this.notice(error instanceof Error ? error.message : '删除失败。'); remove.disabled = false; }
    });
    row.append(symbol, copy, location, connect, edit, remove);
    return row;
  }

  private createHostStatusElement(hostId: string): HTMLElement {
    const element = document.createElement('span');
    element.className = 'host-status checking';
    element.dataset.hostStatus = hostId;
    const dot = document.createElement('span');
    dot.className = 'host-status-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'host-status-text';
    element.append(dot, text);
    return element;
  }

  private applyHostStatus(element: HTMLElement, entry?: HostStatusEntry): void {
    const state = entry?.state ?? 'checking';
    element.classList.remove('checking', 'online', 'offline', 'unknown');
    element.classList.add(state);
    const label = hostStatusLabel(entry);
    const text = element.querySelector<HTMLElement>('.host-status-text');
    if (text) text.textContent = label;
    element.title = hostStatusDescription(entry);
    element.setAttribute('aria-label', `在线状态：${label}${entry?.detail ? `，${entry.detail}` : ''}`);
  }

  private updateHostStatusElement(hostId: string): void {
    const host = this.hosts.find((item) => item.id === hostId);
    const entry = host ? this.hostStatusEntry(host) : undefined;
    this.globe?.setStatus(hostId, entry?.state);
    for (const element of this.root.querySelectorAll<HTMLElement>('.host-status[data-host-status]')) {
      if (element.dataset.hostStatus === hostId) this.applyHostStatus(element, entry);
    }
  }

  private hostStatusEntry(host: CloudHost): HostStatusEntry | undefined {
    const entry = this.hostStatuses.get(host.id);
    return entry?.signature === hostStatusSignature(host) ? entry : undefined;
  }

  private refreshHostStatuses(force = false): void {
    if (!this.authenticated || !this.isHome || document.hidden) return;
    const list = this.get('#host-list');
    const bounds = list.getBoundingClientRect();
    const visible = new Set<string>();
    if (bounds.width > 0 && bounds.height > 0) {
      const margin = 80;
      for (const row of list.querySelectorAll<HTMLElement>('.host-row[data-host-id]')) {
        const rect = row.getBoundingClientRect();
        if (rect.bottom < bounds.top - margin || rect.top > bounds.bottom + margin) continue;
        const host = this.hosts.find((item) => item.id === row.dataset.hostId);
        if (!host) continue;
        visible.add(host.id);
        this.requestHostStatus(host, force, HOST_STATUS_TTL_MS, true);
      }
    }
    // 地球标记展示全部主机；非当前可见行以更低优先级和更长 TTL 在后台补全。
    for (const host of this.hosts) {
      if (!visible.has(host.id)) this.requestHostStatus(host, force, HOST_STATUS_BACKGROUND_TTL_MS, false);
    }
  }

  private requestHostStatus(host: CloudHost, force = false, ttl = HOST_STATUS_TTL_MS, priority = false): void {
    if (!this.authenticated) return;
    const signature = hostStatusSignature(host);
    const entry = this.hostStatuses.get(host.id);
    const key = `${host.id}:${signature}`;
    if (!force && entry?.signature === signature) {
      if (entry.state === 'checking') {
        if (priority) this.prioritizeStatusRequest(key);
        return;
      }
      if (entry.checkedAt !== undefined && Date.now() - entry.checkedAt < ttl) return;
    }
    if (this.statusQueued.has(key)) {
      if (priority) this.prioritizeStatusRequest(key);
      return;
    }
    this.statusQueued.add(key);
    this.queueStatusRequest({ hostId: host.id, signature, priority }, priority);
    if (!entry || entry.signature !== signature) {
      this.hostStatuses.set(host.id, { signature, state: 'checking' });
      this.updateHostStatusElement(host.id);
    }
    this.pumpHostStatusQueue();
  }

  private queueStatusRequest(request: HostStatusRequest, priority: boolean): void {
    if (!priority) {
      this.statusQueue.push(request);
      return;
    }
    const firstBackground = this.statusQueue.findIndex((item) => !item.priority);
    if (firstBackground === -1) this.statusQueue.push(request);
    else this.statusQueue.splice(firstBackground, 0, request);
  }

  private prioritizeStatusRequest(key: string): void {
    const index = this.statusQueue.findIndex((item) => `${item.hostId}:${item.signature}` === key);
    if (index === -1) return;
    const [request] = this.statusQueue.splice(index, 1);
    request.priority = true;
    this.queueStatusRequest(request, true);
  }

  private pumpHostStatusQueue(): void {
    while (this.statusActive < HOST_STATUS_CONCURRENCY && this.statusQueue.length) {
      const request = this.statusQueue.shift()!;
      const key = `${request.hostId}:${request.signature}`;
      const host = this.hosts.find((item) => item.id === request.hostId);
      if (!this.authenticated || !host || hostStatusSignature(host) !== request.signature) {
        this.statusQueued.delete(key);
        continue;
      }
      this.statusActive++;
      void probeHostStatus(host.id)
        .then((result) => {
          if (!this.authenticated) return;
          const current = this.hosts.find((item) => item.id === request.hostId);
          if (!current || hostStatusSignature(current) !== request.signature) return;
          this.hostStatuses.set(host.id, {
            signature: request.signature, state: result.status, checkedAt: result.checkedAt,
            latencyMs: result.latencyMs, scope: result.scope, detail: result.detail,
          });
          this.updateHostStatusElement(host.id);
          this.observeHostStatusAlert(current, request.signature, result.status, result.scope, result.detail);
        })
        .catch((error) => {
          if (!this.authenticated) return;
          const current = this.hosts.find((item) => item.id === request.hostId);
          if (!current || hostStatusSignature(current) !== request.signature) return;
          this.hostStatuses.set(host.id, {
            signature: request.signature, state: 'unknown', checkedAt: Date.now(),
            detail: error instanceof Error ? error.message : '在线状态检测暂不可用。',
          });
          this.updateHostStatusElement(host.id);
          this.observeHostStatusAlert(current, request.signature, 'unknown');
        })
        .finally(() => {
          this.statusQueued.delete(key);
          this.statusActive--;
          this.pumpHostStatusQueue();
        });
    }
  }

  private async refreshLocation(host: CloudHost, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    this.notice(`正在重新获取 ${host.name} 的公网 IP 与位置…`);
    try {
      const updated = await refreshHostLocation(host.id);
      this.setHosts(this.hosts.map((item) => item.id === updated.id ? updated : item));
      if (updated.location) {
        const place = updated.location.city || updated.location.region || updated.location.country;
        this.notice(`已定位 ${host.name}：${place}${updated.location.ip ? ` · ${updated.location.ip}` : ''}`);
      } else this.notice(`仍无法获取 ${host.name} 的公网 IP 位置，请检查主机地址或稍后重试。`);
    } catch (error) {
      this.notice(error instanceof Error ? error.message : '重新定位失败，请稍后重试。');
      button.disabled = false;
    }
  }

  private async connectHost(host: CloudHost): Promise<void> {
    if (this.busy) return;
    this.busy = true; this.root.setAttribute('aria-busy', 'true');
    this.notice(`正在读取 ${host.name} 的连接凭据…`);
    try {
      await this.actions.connect(host);
      this.preferences.recordRecent(host.id);
      this.openWorkspace();
      this.get('#home-notice').hidden = true;
    }
    catch (error) { this.notice(error instanceof Error ? error.message : '连接准备失败。'); }
    finally { this.busy = false; this.root.removeAttribute('aria-busy'); }
  }

  private openCommandPalette(): void {
    if (!this.authenticated) return;
    const items: CommandPaletteItem[] = [];
    const byId = new Map(this.hosts.map((host) => [host.id, host]));
    const recents = this.preferences.recentIds
      .map((id) => byId.get(id))
      .filter((host): host is CloudHost => Boolean(host));
    const recentIds = new Set(recents.map((host) => host.id));
    for (const host of recents) items.push(this.commandHostItem(host, '最近连接'));
    const remaining = this.hosts
      .filter((host) => !recentIds.has(host.id))
      .sort((left, right) => Number(this.preferences.isFavorite(right.id)) - Number(this.preferences.isFavorite(left.id))
        || left.name.localeCompare(right.name, 'zh-CN'));
    for (const host of remaining) items.push(this.commandHostItem(host, recents.length ? '全部主机' : '主机'));

    const commands: CommandPaletteItem[] = [
      { id: 'view-files', group: '快捷操作', label: '打开文件管理', description: '浏览、上传下载和在线编辑', icon: icon('folder'), keywords: 'files sftp 文件', run: () => this.showFiles() },
      { id: 'view-snippets', group: '快捷操作', label: '打开代码片段', description: '管理可复用的命令片段', icon: icon('snippets'), keywords: 'snippets 片段', run: () => this.showSnippets() },
      { id: 'view-keychain', group: '快捷操作', label: '打开密钥链', description: '管理云端保存的私钥与证书', icon: icon('key'), keywords: 'keychain key 密钥', run: () => this.showKeychain() },
      { id: 'view-forward', group: '快捷操作', label: '打开端口转发', description: '配置并预览远程 HTTP 服务', icon: icon('forward'), keywords: 'forward proxy 转发', run: () => this.showForwarding() },
      { id: 'view-agent-cli', group: '快捷操作', label: '打开 Agent CLI', description: '查看本机命令行接入方式', icon: icon('bot'), keywords: 'agent cli 命令行', run: () => this.showAgentCli() },
      { id: 'action-add-host', group: '快捷操作', label: '新建主机', description: '添加一台加密保存的 SSH 主机', icon: icon('plus'), keywords: 'add host new 添加', run: () => this.openEditor() },
      { id: 'action-security', group: '快捷操作', label: '安全与审计', description: '设置 TOTP 二次验证并查看敏感操作审计记录', icon: icon('shield'), keywords: 'security audit otp totp 2fa 安全 审计 二次验证', run: () => this.openSecurityDialog() },
      { id: 'action-backup', group: '快捷操作', label: '备份与恢复', description: '在浏览器本地加密导出或恢复主机与密钥链凭据', icon: icon('shield'), keywords: 'backup export import restore 备份 恢复', run: () => this.openBackupDialog() },
      { id: 'action-status-alerts', group: '快捷操作', label: '切换离线提醒', description: '使用浏览器本地通知提示连续离线的已关注主机', icon: icon('shield'), keywords: 'alert notify offline status 离线 提醒 通知', run: () => void this.toggleStatusAlerts() },
      { id: 'action-quick-connect', group: '快捷操作', label: '快速连接', description: '打开完整 SSH 工作台并重新填写目标', icon: icon('terminal'), keywords: 'quick connect ssh 临时', run: () => this.get<HTMLButtonElement>('#quick-connect').click() },
      { id: 'action-refresh-hosts', group: '快捷操作', label: '刷新主机列表', description: '重新加载主机并检测全部端口状态', icon: icon('refresh'), keywords: 'refresh status 刷新 在线', run: () => void this.refresh(true) },
    ];
    items.push(...commands);
    this.palette.setItems(items);
    this.palette.open();
  }

  private commandHostItem(host: CloudHost, group: string): CommandPaletteItem {
    const favorite = this.preferences.isFavorite(host.id);
    return {
      id: `host:${host.id}`,
      group,
      label: host.name,
      description: `${host.username}@${host.host}:${host.port}`,
      hint: favorite ? '★ 收藏' : (host.group || '未分组'),
      icon: icon('server'),
      keywords: [
        host.host, host.username, host.group ?? '', host.location?.city ?? '',
        ...jumpChainHops(host.jump).map((hop) => `${hop.username}@${hop.host}:${hop.port}`),
      ].join(' '),
      run: () => void this.connectHost(host),
    };
  }

  private openEditor(host?: CloudHost): void {
    if (this.busy) return;
    this.resetMeshOnboarding();
    this.returnFocus = document.activeElement as HTMLElement;
    this.editing = host; this.form.reset();
    this.resetSshImport(!host);
    this.field('onboardingMode').value = host?.jump ? 'jump' : 'direct';
    this.updateModeOptions();
    (this.field('privateKeyFile') as HTMLInputElement).setCustomValidity('');
    this.get('#host-dialog-title').textContent = host ? '编辑主机' : '添加主机';
    for (const name of ['name', 'group', 'host', 'port', 'username', 'authMethod', 'fingerprint', 'hostCaKey', 'initialCommand', 'termType', 'encoding'] as const) {
      if (host) this.field(name).value = String(host[name] ?? '');
    }
    this.field('sessionPlacement').value = host?.sessionPlacement ?? 'auto';
    if (host?.keychainId) this.field('authMethod').value = 'keychain';
    fillKeychainSelect(this.field('keychainId') as HTMLSelectElement, this.actions.keychain.keys, host?.keychainId ?? '');
    fillKeychainSelect(this.field('jumpKeychainId') as HTMLSelectElement, this.actions.keychain.keys);
    this.resetJumpHops();
    this.firstJumpMeta = host?.jump;
    this.firstJumpCredentials = undefined;
    this.savedJumpCredentials.clear();
    if (host?.jump) {
      this.field('jumpHost').value = host.jump.host;
      this.field('jumpPort').value = String(host.jump.port);
      this.field('jumpUsername').value = host.jump.username;
      this.field('jumpAuthMethod').value = host.jump.keychainId ? 'keychain' : host.jump.authMethod;
      this.field('jumpFingerprint').value = host.jump.fingerprint ?? '';
      this.field('jumpHostCaKey').value = host.jump.hostCaKey ?? '';
      this.field('jumpCertificate').value = host.jump.certificate ?? '';
      fillKeychainSelect(this.field('jumpKeychainId') as HTMLSelectElement, this.actions.keychain.keys, host.jump.keychainId ?? '');
      let upstreamIndex = 1;
      for (let upstream = host.jump.jump; upstream; upstream = upstream.jump) {
        this.appendJumpHop(upstream, upstreamIndex++);
      }
      void this.loadJumpCredentials(host);
    }
    this.field('certificate').value = host?.certificate ?? '';
    this.root.querySelectorAll('[data-credential-hint]').forEach((node) => { node.textContent = host ? '留空保留已保存的凭据；切换认证方式时需填写新凭据。' : '凭据仅由 Worker 加密后存入 D1。'; });
    const groups = this.get('#host-groups'); groups.replaceChildren();
    for (const group of new Set(this.hosts.map((item) => item.group))) {
      const option = document.createElement('option'); option.value = group; groups.append(option);
    }
    this.get('#host-form-error').hidden = true;
    this.updateCredentialFields(); this.updateMeshFields(); this.updateJumpFields();
    this.dialog.showModal(); this.field('name').focus();
  }

  private openSecurityDialog(): void {
    if (!this.authenticated || this.securityDialog.open || this.dialog.open || this.backupDialog.open) return;
    this.palette.close();
    this.securityDialog.openDialog();
  }

  private observeHostStatusAlert(host: CloudHost, signature: string, state: 'online' | 'offline' | 'unknown', scope?: HostStatusScope, detail?: string): void {
    if (!this.statusAlertsEnabled) return;
    const event = this.statusAlerts.observe({
      hostId: host.id, hostName: host.name, state, signature,
      ...(scope ? { scope } : {}), ...(detail ? { detail } : {}),
    });
    if (!event) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const payload = statusAlertNotification(event);
      const notification = new Notification(payload.title, { body: payload.body, tag: payload.tag });
      notification.onclick = () => { window.focus(); notification.close(); };
    } catch { /* 浏览器限制通知时忽略，不影响状态显示。 */ }
  }

  private updateStatusAlertsButton(): void {
    const button = this.get<HTMLButtonElement>('#status-alerts-toggle');
    button.setAttribute('aria-pressed', String(this.statusAlertsEnabled));
    button.textContent = this.statusAlertsEnabled ? '离线提醒：开' : '离线提醒：关';
    button.title = '浏览器本地通知：连续两次探测离线才提醒，复用首页现有按需检测，不增加后台任务';
  }

  private async toggleStatusAlerts(): Promise<void> {
    if (!this.authenticated) return;
    if (this.statusAlertsEnabled) {
      this.statusAlertsEnabled = false;
      this.statusAlerts.reset();
      saveStatusAlertsEnabled(false);
      this.updateStatusAlertsButton();
      this.notice('已关闭离线提醒。');
      return;
    }
    if (typeof Notification === 'undefined') {
      this.notice('当前浏览器不支持系统通知，无法启用离线提醒。');
      return;
    }
    let permission: NotificationPermission = Notification.permission;
    if (permission === 'default') {
      try { permission = await Notification.requestPermission(); }
      catch { permission = 'denied'; }
    }
    if (!this.authenticated) return;
    if (permission !== 'granted') {
      this.notice(permission === 'denied' ? '浏览器已拒绝通知权限，请在站点设置中允许通知后重试。' : '未授予通知权限，离线提醒未启用。');
      this.updateStatusAlertsButton();
      return;
    }
    this.statusAlerts.reset();
    this.statusAlertsEnabled = true;
    saveStatusAlertsEnabled(true);
    this.updateStatusAlertsButton();
    this.notice('已开启离线提醒：连续两次探测离线后通过浏览器通知提示，恢复时也会提示。');
  }

  private openBackupDialog(): void {
    if (!this.authenticated || this.backupBusy || this.backupDialog.open || this.securityDialog.open) return;
    this.resetBackupDialog();
    this.backupDialog.showModal();
    this.get<HTMLInputElement>('#backup-export-passphrase').focus();
  }

  private closeBackupDialog(): void {
    if (this.backupBusy) return;
    this.backupDialog.close();
  }

  private resetBackupDialog(): void {
    for (const id of ['backup-export-passphrase', 'backup-export-confirm', 'backup-import-passphrase']) {
      const input = this.get<HTMLInputElement>(`#${id}`);
      input.value = '';
    }
    const file = this.get<HTMLInputElement>('#backup-import-file');
    file.value = '';
    this.get<HTMLInputElement>('#backup-import-dry-run').checked = false;
    this.setBackupStatus('backup-export-status', '');
    this.setBackupStatus('backup-import-status', '');
  }

  private setBackupStatus(id: 'backup-export-status' | 'backup-import-status', message: string, tone?: 'success' | 'error'): void {
    const node = this.get(`#${id}`);
    node.textContent = message;
    node.classList.toggle('is-success', tone === 'success');
    node.classList.toggle('is-error', tone === 'error');
    node.hidden = !message;
  }

  private setBackupControlsDisabled(disabled: boolean): void {
    this.backupBusy = disabled;
    this.get<HTMLButtonElement>('#backup-export-button').disabled = disabled;
    this.get<HTMLButtonElement>('#backup-import-button').disabled = disabled;
    this.get<HTMLButtonElement>('#close-backup-dialog').disabled = disabled;
    this.get<HTMLInputElement>('#backup-export-passphrase').disabled = disabled;
    this.get<HTMLInputElement>('#backup-export-confirm').disabled = disabled;
    this.get<HTMLInputElement>('#backup-import-passphrase').disabled = disabled;
    this.get<HTMLInputElement>('#backup-import-file').disabled = disabled;
    this.get<HTMLInputElement>('#backup-import-dry-run').disabled = disabled;
  }

  private async exportBackup(): Promise<void> {
    if (this.backupBusy) return;
    const passphrase = this.get<HTMLInputElement>('#backup-export-passphrase').value;
    const confirmation = this.get<HTMLInputElement>('#backup-export-confirm').value;
    if (passphrase !== confirmation) {
      this.setBackupStatus('backup-export-status', '两次输入的口令不一致。', 'error');
      return;
    }
    this.setBackupControlsDisabled(true);
    this.setBackupStatus('backup-export-status', '正在准备导出…');
    try {
      const { createBrowserBackup } = await import('./backup-client');
      const result = await createBrowserBackup(passphrase, (message) => this.setBackupStatus('backup-export-status', message));
      const blob = new Blob([result.text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `edgessh-backup-${result.createdAt.replace(/[:.]/g, '-')}.json`;
      anchor.rel = 'noopener';
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.setBackupStatus('backup-export-status', `已导出 ${result.hosts} 台主机、${result.keychain} 个密钥链密钥；加密文件已下载。`, 'success');
    } catch (error) {
      this.setBackupStatus('backup-export-status', error instanceof Error ? error.message : '导出失败。', 'error');
    } finally {
      this.get<HTMLInputElement>('#backup-export-passphrase').value = '';
      this.get<HTMLInputElement>('#backup-export-confirm').value = '';
      this.setBackupControlsDisabled(false);
    }
  }

  private async importBackup(): Promise<void> {
    if (this.backupBusy) return;
    const fileInput = this.get<HTMLInputElement>('#backup-import-file');
    const file = fileInput.files?.[0];
    if (!file) {
      this.setBackupStatus('backup-import-status', '请选择要恢复的备份文件。', 'error');
      return;
    }
    if (file.size > 32 * 1024 * 1024) {
      this.setBackupStatus('backup-import-status', '备份文件超过 32 MiB 上限。', 'error');
      return;
    }
    const passphrase = this.get<HTMLInputElement>('#backup-import-passphrase').value;
    const dryRun = this.get<HTMLInputElement>('#backup-import-dry-run').checked;
    this.setBackupControlsDisabled(true);
    this.setBackupStatus('backup-import-status', '正在读取备份文件…');
    try {
      let text: string;
      try { text = await file.text(); }
      catch { throw new Error('读取备份文件失败。'); }
      const { restoreBrowserBackup } = await import('./backup-client');
      const result = await restoreBrowserBackup(text, passphrase, {
        dryRun, onProgress: (message) => this.setBackupStatus('backup-import-status', message),
      });
      if (result.dryRun) {
        this.setBackupStatus('backup-import-status',
          `校验通过：备份包含 ${result.hosts} 台主机、${result.keychain} 个密钥链密钥（未写入）。`, 'success');
      } else {
        await this.refresh();
        fileInput.value = '';
        this.setBackupStatus('backup-import-status',
          `已恢复 ${result.restoredHosts} 台主机、${result.restoredKeychain} 个密钥链密钥。`, 'success');
      }
    } catch (error) {
      this.setBackupStatus('backup-import-status', error instanceof Error ? error.message : '恢复失败。', 'error');
    } finally {
      this.get<HTMLInputElement>('#backup-import-passphrase').value = '';
      this.setBackupControlsDisabled(false);
    }
  }

  private resetSshImport(visible: boolean): void {
    const details = this.get<HTMLDetailsElement>('#ssh-config-import');
    details.hidden = !visible;
    details.open = false;
    this.get<HTMLInputElement>('#ssh-config-file').value = '';
    this.get<HTMLTextAreaElement>('#ssh-config-text').value = '';
    this.sshImportHosts = [];
    this.sshImportWarnings = [];
    this.get<HTMLSelectElement>('#ssh-config-alias').replaceChildren();
    this.get('#ssh-config-alias-field').hidden = true;
    this.get('#ssh-config-summary').hidden = true;
    this.get('#ssh-config-summary').textContent = '';
    this.get('#ssh-config-apply-row').hidden = true;
    this.showSshImportStatus('');
  }

  private showSshImportStatus(message: string, ok = false): void {
    const node = this.get('#ssh-config-status');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = !message;
  }

  private async readSshConfigFile(): Promise<void> {
    const input = this.get<HTMLInputElement>('#ssh-config-file');
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > MAX_SSH_CONFIG_BYTES) {
      input.value = '';
      this.showSshImportStatus(`配置文件超过 ${MAX_SSH_CONFIG_BYTES / 1024} KiB，未读取。`);
      return;
    }
    try {
      const text = await file.text();
      if (!this.dialog.open || input.files?.[0] !== file) return;
      this.get<HTMLTextAreaElement>('#ssh-config-text').value = text;
      this.parseSshImport();
    } catch {
      if (input.files?.[0] !== file) return;
      input.value = '';
      this.showSshImportStatus('读取配置文件失败，请改为粘贴配置文本。');
    }
  }

  private parseSshImport(): void {
    const parsed = parseSshConfig(this.get<HTMLTextAreaElement>('#ssh-config-text').value);
    this.sshImportHosts = parsed.hosts;
    this.sshImportWarnings = parsed.warnings;
    const select = this.get<HTMLSelectElement>('#ssh-config-alias');
    select.replaceChildren();
    for (const [index, entry] of parsed.hosts.entries()) {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = `${entry.alias} · ${entry.username ? `${entry.username}@` : ''}${entry.host}:${entry.port}`;
      select.append(option);
    }
    if (!parsed.hosts.length) {
      this.get('#ssh-config-alias-field').hidden = true;
      this.get('#ssh-config-summary').hidden = true;
      this.get('#ssh-config-apply-row').hidden = true;
      this.showSshImportStatus(parsed.warnings.length ? parsed.warnings.join(' ') : '未找到可导入的 Host 条目。');
      return;
    }
    this.updateSshImportPreview();
    this.showSshImportStatus(`已解析 ${parsed.hosts.length} 个主机（仅本地预览，尚未保存）。`, true);
  }

  private updateSshImportPreview(): void {
    const select = this.get<HTMLSelectElement>('#ssh-config-alias');
    const entry = this.sshImportHosts[Number(select.value)];
    const summary = this.get('#ssh-config-summary');
    if (!entry) {
      this.get('#ssh-config-alias-field').hidden = true;
      summary.hidden = true;
      this.get('#ssh-config-apply-row').hidden = true;
      return;
    }
    const lines = [`目标：${entry.username ? `${entry.username}@` : ''}${entry.host}:${entry.port}${entry.username ? '' : '（未指定用户）'}`];
    if (entry.jumps.length) {
      lines.push(`跳板机链：${entry.jumps.map((hop) => `${hop.username ? `${hop.username}@` : ''}${hop.host}:${hop.port}`).join(' → ')}`);
    }
    if (entry.identityFile) lines.push(`IdentityFile：${entry.identityFile}（仅提示，需手动上传或填写私钥）`);
    for (const note of [...this.sshImportWarnings, ...entry.warnings]) lines.push(`提示：${note}`);
    summary.textContent = lines.join('\n');
    summary.hidden = false;
    this.get('#ssh-config-alias-field').hidden = false;
    this.get('#ssh-config-apply-row').hidden = false;
  }

  private applySshImport(): void {
    if (this.editing) return;
    const select = this.get<HTMLSelectElement>('#ssh-config-alias');
    const entry = this.sshImportHosts[Number(select.value)];
    if (!entry) return;
    this.resetMeshOnboarding();
    this.resetJumpHops();
    this.firstJumpMeta = undefined;
    this.firstJumpCredentials = undefined;
    this.savedJumpCredentials.clear();
    this.field('name').value = entry.alias.slice(0, 80);
    this.field('host').value = entry.host;
    this.field('port').value = String(entry.port);
    if (entry.username) this.field('username').value = entry.username.slice(0, 128);
    this.field('authMethod').value = entry.identityFile ? 'publickey' : 'password';
    for (const name of ['password', 'privateKey', 'keyPassphrase', 'certificate'] as const) this.field(name).value = '';
    (this.get('#ssh-config-file').closest('details') as HTMLDetailsElement).open = false;
    if (entry.jumps.length) {
      this.field('onboardingMode').value = 'jump';
      const first = entry.jumps[0];
      this.field('jumpHost').value = first.host;
      this.field('jumpPort').value = String(first.port);
      if (first.username) this.field('jumpUsername').value = first.username.slice(0, 128);
      this.field('jumpAuthMethod').value = 'publickey';
      for (const name of ['jumpPassword', 'jumpPrivateKey', 'jumpKeyPassphrase', 'jumpCertificate'] as const) this.field(name).value = '';
      for (const hop of entry.jumps.slice(1)) {
        const row = this.appendJumpHop();
        if (!row) break;
        this.setHopField(row, 'host', hop.host);
        this.setHopField(row, 'port', String(hop.port));
        if (hop.username) this.setHopField(row, 'username', hop.username.slice(0, 128));
      }
    } else {
      this.field('onboardingMode').value = 'direct';
    }
    this.updateCredentialFields();
    this.updateMeshFields();
    this.updateJumpFields();
    this.showFormResult(`已填入 ${entry.alias} 的连接元数据；请补充认证凭据后测试或保存。`, true);
    (this.field(entry.identityFile ? 'privateKey' : 'password') as HTMLElement).focus();
  }

  private resetJumpHops(): void {
    this.get('#jump-upstream-hops').replaceChildren();
  }

  private hopField(row: HTMLElement, name: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
    return row.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[data-hop-field="${name}"]`)!;
  }

  private setHopField(row: HTMLElement, name: string, value: string): void {
    this.hopField(row, name).value = value;
  }

  private updateJumpHopFields(row: HTMLElement): void {
    const method = this.hopField(row, 'authMethod').value;
    for (const wrap of row.querySelectorAll<HTMLElement>('[data-hop-field-wrap]')) {
      const name = wrap.dataset.hopFieldWrap;
      wrap.hidden = name === 'password' ? method !== 'password'
        : name === 'privateKey' ? method !== 'publickey'
          : name === 'keychainId' ? method !== 'keychain'
            : method === 'password';
    }
    const meta = this.jumpHopMeta.get(row);
    const selected = method === 'keychain' ? 'publickey' : method;
    const reuse = Boolean(this.editing && meta && meta.authMethod === selected);
    (this.hopField(row, 'password') as HTMLInputElement).required = method === 'password' && !reuse;
    (this.hopField(row, 'privateKey') as HTMLTextAreaElement).required = method === 'publickey' && !(reuse && !meta?.keychainId);
    (this.hopField(row, 'keychainId') as HTMLSelectElement).required = method === 'keychain';
  }

  private appendJumpHop(meta?: CloudHostJump, originalIndex?: number): HTMLElement | undefined {
    const list = this.get('#jump-upstream-hops');
    if (list.querySelectorAll('[data-jump-hop]').length >= MAX_JUMP_HOPS - 1) return undefined;
    const template = this.get<HTMLTemplateElement>('#jump-hop-template');
    const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    list.append(row);
    if (meta) {
      this.jumpHopMeta.set(row, meta);
      if (originalIndex !== undefined) this.jumpHopIndex.set(row, originalIndex);
      this.setHopField(row, 'host', meta.host);
      this.setHopField(row, 'port', String(meta.port));
      this.setHopField(row, 'username', meta.username);
      this.setHopField(row, 'authMethod', meta.keychainId ? 'keychain' : meta.authMethod);
      this.setHopField(row, 'fingerprint', meta.fingerprint ?? '');
      this.setHopField(row, 'hostCaKey', meta.hostCaKey ?? '');
      this.setHopField(row, 'certificate', meta.certificate ?? '');
      fillKeychainSelect(this.hopField(row, 'keychainId') as HTMLSelectElement, this.actions.keychain.keys, meta.keychainId ?? '');
    } else {
      fillKeychainSelect(this.hopField(row, 'keychainId') as HTMLSelectElement, this.actions.keychain.keys);
    }
    const method = this.hopField(row, 'authMethod') as HTMLSelectElement;
    method.addEventListener('change', () => {
      this.updateJumpHopFields(row);
      if (method.value === 'keychain') void this.actions.keychain.load();
    });
    row.querySelector('[data-remove-jump-hop]')?.addEventListener('click', () => {
      row.remove();
      this.updateJumpFieldVisibility();
    });
    this.updateJumpHopFields(row);
    return row;
  }

  private renderJumpRoute(hopCount: number): void {
    const route = this.get('#jump-chain-route');
    const labels = ['Worker', ...Array.from({ length: hopCount }, (_, index) => index === 0 ? '#1 公网' : `#${index + 1} 内网`), '内网目标'];
    route.replaceChildren();
    labels.forEach((label, index) => {
      const step = document.createElement('li');
      step.className = 'jump-route-step';
      const item = document.createElement('span');
      item.className = 'jump-route-node';
      if (index === 0) item.classList.add('is-worker');
      else if (index === labels.length - 1) item.classList.add('is-target');
      else if (index === 1) item.classList.add('is-public');
      item.textContent = label;
      step.append(item);
      if (index < labels.length - 1) {
        const arrow = document.createElement('span');
        arrow.className = 'jump-route-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '→';
        step.append(arrow);
      }
      route.append(step);
    });
  }

  private updateJumpFieldVisibility(): void {
    const jump = this.field('onboardingMode').value === 'jump';
    const rows = [...this.get('#jump-upstream-hops').querySelectorAll<HTMLElement>('[data-jump-hop]')];
    rows.forEach((row, index) => {
      const label = row.querySelector('[data-hop-label]');
      if (label) label.textContent = `#${index + 2}`;
      for (const control of row.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')) {
        control.disabled = !jump;
      }
    });
    this.renderJumpRoute(rows.length + 1);
    const addButton = this.get<HTMLButtonElement>('#add-jump-hop');
    addButton.hidden = !jump || rows.length >= MAX_JUMP_HOPS - 1;
    addButton.disabled = rows.length >= MAX_JUMP_HOPS - 1;
    this.get('#jump-upstream-hops').hidden = !jump || rows.length === 0;
  }

  private async loadJumpCredentials(host: CloudHost): Promise<void> {
    if (this.editing?.id !== host.id) return;
    const hops = jumpChainHops(host.jump);
    try {
      const loaded = await Promise.all(hops.map((_, index) => hostJumpCredentials(host.id, index)));
      if (this.editing?.id !== host.id) return;
      loaded.forEach((saved, index) => this.savedJumpCredentials.set(index, saved));
      const first = loaded[0];
      if (first) {
        this.firstJumpCredentials = first;
        this.field('jumpPassword').value = first.password ?? '';
        this.field('jumpPrivateKey').value = first.privateKey ?? '';
        this.field('jumpKeyPassphrase').value = first.keyPassphrase ?? '';
        this.field('jumpCertificate').value = first.certificate ?? '';
        if (first.keychainId) this.field('jumpKeychainId').value = first.keychainId;
      }
      const rows = [...this.get('#jump-upstream-hops').querySelectorAll<HTMLElement>('[data-jump-hop]')];
      rows.forEach((row, rowIndex) => {
        const originalIndex = this.jumpHopIndex.get(row) ?? rowIndex + 1;
        const saved = loaded[originalIndex];
        if (!saved) return;
        this.jumpHopCredentials.set(row, saved);
        this.setHopField(row, 'password', saved.password ?? '');
        this.setHopField(row, 'privateKey', saved.privateKey ?? '');
        this.setHopField(row, 'keyPassphrase', saved.keyPassphrase ?? '');
        this.setHopField(row, 'certificate', saved.certificate ?? '');
        if (saved.keychainId) this.setHopField(row, 'keychainId', saved.keychainId);
      });
    } catch { /* 凭据取回失败时保持表单为空，由用户重新填写 */ }
  }

  private closeEditor(): void {
    if (this.busy) return;
    void this.cleanupMeshNode(true);
    this.dialog.close();
  }
  private stopMeshPoll(): void {
    if (this.meshPoll) { clearInterval(this.meshPoll); this.meshPoll = null; }
  }
  private resetMeshOnboarding(): void {
    this.stopMeshPoll();
    this.meshNodeId = null;
    this.meshIp = null;
    this.meshOriginIp = null;
    this.get<HTMLTextAreaElement>('#mesh-command').value = '';
    this.get('#mesh-command-field').hidden = true;
    this.get('#copy-mesh-command').hidden = true;
    this.get('#cleanup-mesh-node').hidden = true;
    this.get('#create-mesh-node').hidden = false;
    const status = this.get('#mesh-status');
    status.hidden = true;
    status.textContent = '';
    status.classList.remove('is-success');
  }
  private showMeshStatus(message: string, ok = false): void {
    const node = this.get('#mesh-status');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = false;
  }
  private updateModeOptions(): void {
    const select = this.field('onboardingMode') as HTMLSelectElement;
    const meshOption = select.querySelector<HTMLOptionElement>('option[value="mesh"]');
    const meshAllowed = this.meshAvailable && !this.editing;
    if (meshOption) {
      meshOption.hidden = !meshAllowed;
      meshOption.disabled = !meshAllowed;
    }
    if (!meshAllowed && select.value === 'mesh') select.value = 'direct';
    this.get('#cloud-mode-field').hidden = false;
  }

  private updateMeshFields(): void {
    const mesh = this.meshAvailable && this.field('onboardingMode').value === 'mesh' && !this.editing;
    this.get('#mesh-onboarding').hidden = !mesh;
    this.field('meshNodeName').required = mesh;
    const hostField = this.field('host').closest('label');
    if (hostField) hostField.hidden = mesh;
    this.field('host').required = !mesh;
    if (mesh && !this.meshNodeId) this.field('meshNodeName').value = this.field('name').value.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+/, '').slice(0, 60);
    if (!mesh) this.stopMeshPoll();
  }
  private async copyMeshCommand(): Promise<void> {
    const text = this.get<HTMLTextAreaElement>('#mesh-command').value;
    try { await navigator.clipboard.writeText(text); this.showMeshStatus('命令已复制，请在目标服务器执行。'); }
    catch { this.showMeshStatus('复制失败，请手动选中命令复制。'); }
  }
  private async createNode(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    const name = this.field('meshNodeName').value.trim();
    if (!name) { this.showMeshStatus('请先填写 Mesh 节点标识。'); return; }
    this.busy = true;
    const button = this.get<HTMLButtonElement>('#create-mesh-node');
    button.disabled = true; button.textContent = '创建中…';
    try {
      const { id, command } = await createMeshNode(name);
      this.meshNodeId = id; this.meshIp = null;
      this.stopMeshPoll();
      this.get<HTMLTextAreaElement>('#mesh-command').value = command;
      this.get('#mesh-command-field').hidden = false;
      this.get('#copy-mesh-command').hidden = false;
      this.get('#cleanup-mesh-node').hidden = false;
      button.hidden = true;
      this.showMeshStatus('节点已创建，等待在目标服务器执行安装命令…');
      this.meshPoll = setInterval(() => void this.pollMeshNode(), 4000);
      void this.pollMeshNode();
    } catch (error) {
      this.showMeshStatus(error instanceof Error ? error.message : '创建 Mesh 节点失败。');
    } finally {
      this.busy = false; button.disabled = false; button.textContent = '创建 Mesh 节点并生成命令';
    }
  }
  private async pollMeshNode(): Promise<void> {
    const id = this.meshNodeId;
    if (!id) return;
    try {
      const { status, meshIp, originIp } = await getMeshNodeStatus(id);
      if (status === 'down' || status === 'inactive') {
        this.get('#mesh-status').hidden = false;
        this.get('#mesh-status').textContent = '节点尚未连接，等待执行安装命令…';
        return;
      }
      if (meshIp) {
        this.meshIp = meshIp;
        this.meshOriginIp = originIp;
        this.stopMeshPoll();
        this.field('host').value = meshIp;
        this.showMeshStatus(`节点已上线，Mesh IP：${meshIp}${originIp ? `，出口 IP：${originIp}（用于位置解析）` : ''}。请填写 SSH 凭据并测试连接后保存。`, true);
      } else {
        this.showMeshStatus(`节点状态：${status}，正在获取 Mesh IP…`);
      }
    } catch (error) {
      this.showMeshStatus(error instanceof Error ? error.message : '查询节点状态失败。');
    }
  }
  private async cleanupMeshNode(silent = false): Promise<void> {
    this.stopMeshPoll();
    const id = this.meshNodeId;
    this.meshNodeId = null; this.meshIp = null;
    if (!id) return;
    const button = this.get<HTMLButtonElement>('#cleanup-mesh-node');
    if (!silent) { button.disabled = true; button.textContent = '清理中…'; }
    try {
      await deleteMeshNode(id);
      this.resetMeshOnboarding();
      if (!silent) this.showMeshStatus('Mesh 节点已清理。');
    } catch (error) {
      if (!silent) this.showMeshStatus(error instanceof Error ? error.message : '清理 Mesh 节点失败，请到 Cloudflare 面板手动删除。');
    } finally {
      if (!silent) { button.disabled = false; button.textContent = '清理节点'; }
    }
  }
  private updateCredentialFields(): void {
    const method = this.field('authMethod').value;
    this.get('#cloud-password-field').hidden = method !== 'password';
    this.get('#cloud-key-field').hidden = method !== 'publickey';
    this.get('#cloud-key-file-field').hidden = method !== 'publickey';
    this.field('privateKeyFile').disabled = method !== 'publickey';
    this.get('#cloud-keychain-field').hidden = method !== 'keychain';
    // 「上传私钥」与「密钥链」两种公钥方式都要能填口令和可选证书
    this.get('#cloud-key-passphrase-field').hidden = method !== 'publickey' && method !== 'keychain';
    this.get('#cloud-certificate-field').hidden = method !== 'publickey' && method !== 'keychain';
    this.field('keychainId').required = method === 'keychain';
    if (method === 'keychain') void this.actions.keychain.load();
  }

  private updateJumpFields(): void {
    const jump = this.field('onboardingMode').value === 'jump';
    this.dialog.classList.toggle('is-jump-mode', jump);
    this.get('#jump-onboarding').hidden = !jump;
    for (const name of ['jumpHost', 'jumpPort', 'jumpUsername'] as const) this.field(name).required = jump;
    this.updateJumpCredentialFields();
    this.updateJumpFieldVisibility();
    if (jump) void this.actions.keychain.load();
  }

  private updateJumpCredentialFields(): void {
    const jump = this.field('onboardingMode').value === 'jump';
    const method = this.field('jumpAuthMethod').value;
    this.get('#jump-password-field').hidden = method !== 'password';
    this.get('#jump-key-field').hidden = method !== 'publickey';
    this.get('#jump-keychain-field').hidden = method !== 'keychain';
    this.get('#jump-key-passphrase-field').hidden = method === 'password';
    this.get('#jump-certificate-field').hidden = method === 'password';
    const selected = method === 'keychain' ? 'publickey' : method;
    const reuse = Boolean(this.editing && this.firstJumpMeta && this.firstJumpMeta.authMethod === selected);
    this.field('jumpPassword').required = jump && method === 'password' && !reuse;
    this.field('jumpPrivateKey').required = jump && method === 'publickey' && !(reuse && !this.firstJumpMeta?.keychainId);
    this.field('jumpKeychainId').required = jump && method === 'keychain';
    if (jump && method === 'keychain') void this.actions.keychain.load();
  }

  private async buildJumpInput(): Promise<JumpHostInput | undefined> {
    if (this.field('onboardingMode').value !== 'jump') return undefined;
    const rows = [...this.get('#jump-upstream-hops').querySelectorAll<HTMLElement>('[data-jump-hop]')];
    const descriptors = [
      { row: null as HTMLElement | null, meta: this.firstJumpMeta, saved: this.firstJumpCredentials, originalIndex: 0 },
      ...rows.map((row) => ({
        row, meta: this.jumpHopMeta.get(row), saved: this.jumpHopCredentials.get(row), originalIndex: this.jumpHopIndex.get(row),
      })),
    ];
    let built: JumpHostInput | undefined;
    for (let index = descriptors.length - 1; index >= 0; index--) {
      const { row, meta, originalIndex } = descriptors[index];
      let saved = descriptors[index].saved;
      const value = (name: string) => row ? this.hopField(row, name).value : this.field(STATIC_JUMP_FIELDS[name]).value;
      const selection = value('authMethod');
      const authMethod: 'password' | 'publickey' = selection === 'password' ? 'password' : 'publickey';
      let password = selection === 'password' ? value('password') : '';
      let privateKey = selection === 'publickey' ? value('privateKey').trim() : '';
      const keychainId = selection === 'keychain' ? value('keychainId') : '';
      let keyPassphrase = selection === 'publickey' || selection === 'keychain' ? value('keyPassphrase') : '';
      const keepCredential = Boolean(this.editing && meta && meta.authMethod === authMethod && (selection === 'password'
        ? !password
        : selection === 'keychain' ? keychainId === meta.keychainId : !privateKey && !meta.keychainId));
      if (this.editing && keepCredential) {
        const hopIndex = originalIndex ?? index;
        if (!saved) {
          saved = await hostJumpCredentials(this.editing.id, hopIndex);
          this.savedJumpCredentials.set(hopIndex, saved);
          if (row) this.jumpHopCredentials.set(row, saved);
          else this.firstJumpCredentials = saved;
        }
        if (selection === 'password') password = saved.password ?? '';
        else {
          if (selection === 'publickey') privateKey = saved.privateKey ?? '';
          keyPassphrase = keyPassphrase || saved.keyPassphrase || '';
        }
      }
      built = {
        host: value('host').trim(), port: Number(value('port')), username: value('username').trim(),
        authMethod,
        ...(authMethod === 'password' ? { password } : keychainId ? { keychainId } : { privateKey }),
        ...(authMethod !== 'password' ? { certificate: value('certificate').trim() } : {}),
        ...(authMethod === 'publickey' && keyPassphrase ? { keyPassphrase } : {}),
        fingerprint: value('fingerprint').trim(),
        hostCaKey: value('hostCaKey').trim() || undefined,
        ...(built ? { jump: built } : {}),
      };
    }
    return built;
  }

  private showFormResult(message: string, ok: boolean): void {
    const node = this.get('#host-form-error');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = false;
  }

  private async test(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    if (this.field('onboardingMode').value === 'mesh' && !this.meshIp) {
      this.showMeshStatus('请先创建 Mesh 节点并等待其上线。'); return;
    }
    const value = (name: string) => this.field(name).value;
    const selection = value('authMethod');
    const method: 'password' | 'publickey' = selection === 'password' ? 'password' : 'publickey';
    let password = method === 'password' ? value('password') : '';
    let privateKey = selection === 'publickey' ? value('privateKey').trim() : '';
    const keychainId = selection === 'keychain' ? value('keychainId') : '';
    let keyPassphrase = method === 'publickey' ? value('keyPassphrase') : '';
    const certificate = method === 'publickey' ? value('certificate').trim() : '';

    this.busy = true;
    const testButton = this.get<HTMLButtonElement>('#test-cloud-host');
    const saveButton = this.get<HTMLButtonElement>('#save-cloud-host');
    testButton.disabled = true; saveButton.disabled = true;
    testButton.textContent = '测试中…';
    this.get('#host-form-error').hidden = true;
    try {
      // 编辑既有主机时凭据可以留空以沿用原凭据，这里取回已保存凭据做真实探测，
      // 保证测试与后续保存使用同一份凭据。
      const keepCredential = this.editing?.authMethod === method && (selection === 'password'
        ? !password
        : selection === 'keychain' ? keychainId === this.editing.keychainId : !privateKey && !this.editing.keychainId);
      if (this.editing && keepCredential) {
        const saved = await hostCredentials(this.editing.id);
        if (selection === 'password') password = saved.password ?? '';
        else {
          if (selection === 'publickey') privateKey = saved.privateKey ?? '';
          keyPassphrase = keyPassphrase || saved.keyPassphrase || '';
        }
      }
      const jump = await this.buildJumpInput();
      const hostCaKey = value('hostCaKey').trim();
      const result = await testConnection({
        host: value('host').trim(), port: Number(value('port')), username: value('username').trim(),
        authMethod: method, fingerprint: value('fingerprint').trim(),
        ...(hostCaKey ? { hostCaKey } : {}),
        ...(method === 'password' ? { password } : keychainId ? { keychainId } : { privateKey }),
        ...(method === 'publickey' && certificate ? { certificate } : {}),
        ...(method === 'publickey' && keyPassphrase ? { keyPassphrase } : {}),
        ...(jump ? { jump } : {}),
      });
      const detail = result.ok && result.fingerprint ? `（服务器指纹 ${result.fingerprint}）` : '';
      this.showFormResult(`${result.message}${detail}`, result.ok);
    } catch (error) {
      this.showFormResult(error instanceof Error ? error.message : '测试失败。', false);
    } finally {
      this.busy = false;
      testButton.disabled = false; saveButton.disabled = false;
      testButton.textContent = '测试连接';
    }
  }

  private async save(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    if (this.field('onboardingMode').value === 'mesh' && !this.meshIp) {
      this.showMeshStatus('请先创建 Mesh 节点并等待其上线。'); return;
    }
    this.busy = true;
    const button = this.get<HTMLButtonElement>('#save-cloud-host'); button.disabled = true; button.textContent = '加密保存中…';
    const value = (name: string) => this.field(name).value;
    const jump = await this.buildJumpInput();
    const input: HostInput = {
      name: value('name'), group: value('group'), host: value('host').trim(), port: Number(value('port')),
      username: value('username').trim(), authMethod: value('authMethod') === 'password' ? 'password' : 'publickey',
      fingerprint: value('fingerprint').trim(), hostCaKey: value('hostCaKey').trim(),
      initialCommand: value('initialCommand'), termType: value('termType'), encoding: value('encoding'),
      sessionPlacement: value('sessionPlacement') as HostInput['sessionPlacement'],
      ...(this.meshOriginIp ? { locationHost: this.meshOriginIp } : {}),
      ...(jump ? { jump } : {}),
    };
    if (value('authMethod') === 'keychain') input.keychainId = value('keychainId');
    else {
      const credential = input.authMethod === 'password' ? 'password' : 'privateKey';
      if (value(credential) || !this.editing || this.editing.authMethod !== input.authMethod || this.editing.keychainId) input[credential] = value(credential);
    }
    // 私钥口令留空表示沿用旧值；但若本次换了新私钥，留空就是「新私钥无口令」。
    if (input.authMethod === 'publickey') {
      const passphrase = value('keyPassphrase');
      if (passphrase || input.privateKey !== undefined) input.keyPassphrase = passphrase;
      // 证书字段在编辑时已回填，始终显式提交，空值表示清除。
      input.certificate = value('certificate').trim();
    }
    try {
      await saveHost(input, this.editing?.id);
      this.resetMeshOnboarding();
      this.dialog.close(); await this.refresh();
    } catch (error) {
      this.get('#host-form-error').textContent = error instanceof Error ? error.message : '保存失败。';
      this.get('#host-form-error').hidden = false;
    } finally { this.busy = false; button.disabled = false; button.textContent = '加密保存'; }
  }
}
