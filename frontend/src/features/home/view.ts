import { icon } from '../../shared/icons';

export const paletteKey = 'workers-webssh.dashboardPalette';
// 各配色对应的视觉色标定义在 dashboard.css 中，保持颜色变量单一来源。
export const palettes = [
  { id: 'mint', label: '薄荷黑' },
  { id: 'orange', label: '炭黑橙' },
  { id: 'blue', label: '深海蓝' },
  { id: 'white', label: '浅白橙' },
] as const;
export type PaletteId = (typeof palettes)[number]['id'];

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
          <button class="rail-item" id="rail-recordings">${icon('play')}<span>录制回放</span></button>
          <button class="rail-item" id="rail-agent-cli"><span>Agent CLI</span></button>
          <button class="rail-item" id="rail-batch"><span>批量执行</span></button>
          <button class="rail-item" id="rail-scheduled"><span>定时任务</span></button>
          <button class="rail-item" id="rail-ops"><span>运维状态</span></button>
          <button class="rail-item" id="quick-connect">${icon('terminal')}<span>快速连接</span></button>
          <span class="rail-security" title="管理员身份认证">${icon('shield')}<span id="auth-provider-label">身份<br>保护</span></span>
        </nav>
        <main class="home-content">
          <div id="home-notice" class="home-notice" role="status" hidden></div>
          <div class="home-main-grid">
            <section class="hosts-pane" aria-labelledby="hosts-heading">
              <div class="home-section-heading"><div><p class="home-eyebrow">YOUR INFRASTRUCTURE</p><h1 id="hosts-heading">我的主机</h1><p>安全保存，随处连接。</p></div><button class="home-button" data-add>＋ 添加主机</button></div>
              <div class="host-filters" id="host-filters" aria-label="按分组筛选"></div>
              <div class="host-tag-filters" id="host-tag-filters" aria-label="按标签筛选" hidden></div>
              <div id="host-bulk-bar" hidden></div>
              <div id="host-list" class="host-list" aria-live="polite"><p class="home-empty">正在从云端加载主机…</p></div>
              <div class="host-list-footer"><span id="host-total">0 台主机</span><div class="host-list-footer-actions"><button class="home-text-button" id="open-security">安全 / 审计</button><button class="home-text-button" id="open-backup">备份 / 恢复</button><button class="home-text-button" id="open-import-hosts">导入主机</button><button class="home-text-button" id="export-hosts-csv">导出 CSV</button><button class="home-text-button" id="export-hosts-ssh">导出 SSH config</button><button class="home-text-button" id="toggle-host-bulk" aria-pressed="false">批量操作</button><button class="home-text-button" id="open-known-hosts">known_hosts 导入/导出</button><button class="home-text-button" id="status-alerts-toggle" aria-pressed="false">离线提醒：关</button><button class="home-text-button" id="refresh-hosts">刷新列表 ↻</button></div></div>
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
      `;
}
