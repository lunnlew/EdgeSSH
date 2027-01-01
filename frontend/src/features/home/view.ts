import { icon } from '../../shared/icons';
import { bilingual } from '../../shared/i18n.ts';

export const paletteKey = 'workers-webssh.dashboardPalette';
// 各配色对应的视觉色标定义在 dashboard.css 中，保持颜色变量单一来源。
export const palettes = [
  { id: 'mint', label: bilingual('薄荷黑', "Mint dark") },
  { id: 'orange', label: bilingual('炭黑橙', "Charcoal orange") },
  { id: 'blue', label: bilingual('深海蓝', "Deep sea blue") },
  { id: 'white', label: bilingual('浅白橙', "Light orange") },
] as const;
export type PaletteId = (typeof palettes)[number]['id'];

export function dashboardTemplate(): string {
  return `
<header class="home-header">
        <a class="home-brand" href="/" aria-label="EdgeSSH 首页" data-i18n-aria-label-zh="EdgeSSH 首页" data-i18n-aria-label-en="EdgeSSH home"><span class="brand-chevron">›_</span>Edge<span>SSH</span></a>
        <label class="home-search">${icon('search')}<input id="host-search" type="search" placeholder="搜索主机、分组或 IP 地址" data-i18n-placeholder-zh="搜索主机、分组或 IP 地址" data-i18n-placeholder-en="Search hosts, groups or IP addresses" aria-label="搜索主机" data-i18n-aria-label-zh="搜索主机" data-i18n-aria-label-en="Search hosts"><kbd>Ctrl K</kbd></label>
        <button class="home-button primary header-add" data-add><span data-i18n-zh="＋ 新建主机" data-i18n-en="＋ New host">＋ 新建主机</span></button>
        <div class="home-account">
          <button type="button" class="header-pwa" data-pwa-install hidden aria-label="安装应用" data-i18n-aria-label-zh="安装应用" data-i18n-aria-label-en="Install app" title="安装应用" data-i18n-title-zh="安装应用" data-i18n-title-en="Install app">${icon('install')}</button>
          <button type="button" class="header-pwa" data-pwa-update hidden aria-label="新版本可用，点击更新" data-i18n-aria-label-zh="新版本可用，点击更新" data-i18n-aria-label-en="New version available; click to update" title="新版本可用，点击更新" data-i18n-title-zh="新版本可用，点击更新" data-i18n-title-en="New version available; click to update">${icon('refresh')}</button>
          <div class="palette-picker">
            <button id="dashboard-theme" type="button" aria-label="切换首页配色" data-i18n-aria-label-zh="切换首页配色" data-i18n-aria-label-en="Switch dashboard palette" aria-haspopup="menu" aria-expanded="false" aria-controls="dashboard-theme-menu">
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42" /></svg>
            </button>
            <div id="dashboard-theme-menu" class="palette-menu" role="menu" aria-label="选择首页配色" data-i18n-aria-label-zh="选择首页配色" data-i18n-aria-label-en="Choose dashboard palette" hidden>
              ${palettes.map(({ id, label }) => `<button type="button" class="palette-option" role="menuitemradio" aria-checked="false" data-palette="${id}"><span class="palette-swatch" aria-hidden="true"></span><span class="palette-name">${label}</span><svg class="palette-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5 9.5 17 19 7.5" /></svg></button>`).join('')}
            </div>
          </div>
          <span class="account-avatar">A</span><span id="account-label"><span data-i18n-zh="验证身份中" data-i18n-en="Verifying identity">验证身份中</span></span><a id="account-action" href="/auth/login" title="管理员登录" data-i18n-title-zh="管理员登录" data-i18n-title-en="Administrator sign-in"><span data-i18n-zh="登录" data-i18n-en="Sign in">登录</span></a></div>
      </header>
      <div class="home-layout">
        <nav class="home-rail" aria-label="主导航" data-i18n-aria-label-zh="主导航" data-i18n-aria-label-en="Main navigation">
          <button class="rail-item selected" id="rail-overview" aria-current="page">${icon('home')}<span><span data-i18n-zh="总览" data-i18n-en="Overview">总览</span></span></button>
          <button class="rail-item" id="rail-files">${icon('folder')}<span><span data-i18n-zh="文件管理" data-i18n-en="Files">文件管理</span></span></button>
          <button class="rail-item" id="rail-snippets">${icon('snippets')}<span><span data-i18n-zh="代码片段" data-i18n-en="Snippets">代码片段</span></span></button>
          <button class="rail-item" id="rail-keychain"><span><span data-i18n-zh="密钥链" data-i18n-en="Keychain">密钥链</span></span></button>
          <button class="rail-item" id="rail-forward">${icon('forward')}<span><span data-i18n-zh="端口转发" data-i18n-en="Port forwarding">端口转发</span></span></button>
          <button class="rail-item" id="rail-recordings">${icon('play')}<span><span data-i18n-zh="录制回放" data-i18n-en="Recordings">录制回放</span></span></button>
          <button class="rail-item" id="rail-agent-cli"><span>Agent CLI</span></button>
          <button class="rail-item" id="rail-batch"><span><span data-i18n-zh="批量执行" data-i18n-en="Batch execution">批量执行</span></span></button>
          <button class="rail-item" id="rail-scheduled"><span><span data-i18n-zh="定时任务" data-i18n-en="Scheduled tasks">定时任务</span></span></button>
          <button class="rail-item" id="rail-ops"><span><span data-i18n-zh="运维状态" data-i18n-en="Ops status">运维状态</span></span></button>
          <button class="rail-item" id="quick-connect">${icon('terminal')}<span><span data-i18n-zh="快速连接" data-i18n-en="Quick connect">快速连接</span></span></button>
          <span class="rail-security" title="管理员身份认证" data-i18n-title-zh="管理员身份认证" data-i18n-title-en="Administrator authentication">${icon('shield')}<span id="auth-provider-label"><span data-i18n-zh="身份" data-i18n-en="Identity">身份</span><br><span data-i18n-zh="保护" data-i18n-en="Protection">保护</span></span></span>
        </nav>
        <main class="home-content">
          <div id="home-notice" class="home-notice" role="status" hidden></div>
          <div class="home-main-grid">
            <section class="hosts-pane" aria-labelledby="hosts-heading">
              <div class="home-section-heading"><div><p class="home-eyebrow">YOUR INFRASTRUCTURE</p><h1 id="hosts-heading"><span data-i18n-zh="我的主机" data-i18n-en="My hosts">我的主机</span></h1><p><span data-i18n-zh="安全保存，随处连接。" data-i18n-en="Stored securely, connect anywhere.">安全保存，随处连接。</span></p></div><button class="home-button" data-add><span data-i18n-zh="＋ 添加主机" data-i18n-en="＋ Add host">＋ 添加主机</span></button></div>
              <div class="host-filters" id="host-filters" aria-label="按分组筛选" data-i18n-aria-label-zh="按分组筛选" data-i18n-aria-label-en="Filter by group"></div>
              <div class="host-tag-filters" id="host-tag-filters" aria-label="按标签筛选" data-i18n-aria-label-zh="按标签筛选" data-i18n-aria-label-en="Filter by tag" hidden></div>
              <div id="host-bulk-bar" hidden></div>
              <div id="host-list" class="host-list" aria-live="polite"><p class="home-empty"><span data-i18n-zh="正在从云端加载主机…" data-i18n-en="Loading hosts from the cloud…">正在从云端加载主机…</span></p></div>
              <div class="host-list-footer"><span id="host-total"><span data-i18n-zh="0 台主机" data-i18n-en="0 hosts">0 台主机</span></span><div class="host-list-footer-actions"><button class="home-text-button" id="open-security"><span data-i18n-zh="安全 / 审计" data-i18n-en="Security / audit">安全 / 审计</span></button><button class="home-text-button" id="open-backup"><span data-i18n-zh="备份 / 恢复" data-i18n-en="Backup / restore">备份 / 恢复</span></button><button class="home-text-button" id="open-import-hosts"><span data-i18n-zh="导入主机" data-i18n-en="Import hosts">导入主机</span></button><button class="home-text-button" id="export-hosts-csv"><span data-i18n-zh="导出 CSV" data-i18n-en="Export CSV">导出 CSV</span></button><button class="home-text-button" id="export-hosts-ssh"><span data-i18n-zh="导出 SSH config" data-i18n-en="Export SSH config">导出 SSH config</span></button><button class="home-text-button" id="toggle-host-bulk" aria-pressed="false"><span data-i18n-zh="批量操作" data-i18n-en="Bulk actions">批量操作</span></button><button class="home-text-button" id="open-known-hosts"><span data-i18n-zh="known_hosts 导入/导出" data-i18n-en="known_hosts import/export">known_hosts 导入/导出</span></button><button class="home-text-button" id="status-alerts-toggle" aria-pressed="false"><span data-i18n-zh="离线提醒：关" data-i18n-en="Offline alerts: off">离线提醒：关</span></button><button class="home-text-button" id="refresh-hosts"><span data-i18n-zh="刷新列表 ↻" data-i18n-en="Refresh list ↻">刷新列表 ↻</span></button></div></div>
            </section>
            <section class="globe-pane" aria-labelledby="globe-heading">
              <div class="globe-heading"><p class="home-eyebrow">A SMALLER WORLD</p><h2 id="globe-heading"><span data-i18n-zh="散布全球，" data-i18n-en="Around the world,">散布全球，</span><br><span><span data-i18n-zh="就在手边。" data-i18n-en="Right at hand.">就在手边。</span></span></h2><p><span data-i18n-zh="点击国旗，即刻连接。" data-i18n-en="Click a flag to connect instantly.">点击国旗，即刻连接。</span></p></div>
              <div class="host-globe" id="host-globe" aria-label="主机地理分布，可拖动旋转；也可使用主机列表连接" data-i18n-aria-label-zh="主机地理分布，可拖动旋转；也可使用主机列表连接" data-i18n-aria-label-en="Host geographic distribution; drag to rotate or connect from the host list"></div>
              <div class="globe-meta"><span id="region-count"><span data-i18n-zh="0 个地区" data-i18n-en="0 regions">0 个地区</span></span><button id="pause-globe" class="home-text-button" aria-pressed="false"><span data-i18n-zh="暂停旋转" data-i18n-en="Pause rotation">暂停旋转</span></button></div>
              <p class="globe-caption"><span data-i18n-zh="城市级近似定位 · 圆点颜色对应端口探测状态" data-i18n-en="Approximate city-level location · dot color shows port probe status">城市级近似定位 · 圆点颜色对应端口探测状态</span></p>
            </section>
          </div>
          <section class="home-bottom" aria-label="存储与连接信息" data-i18n-aria-label-zh="存储与连接信息" data-i18n-aria-label-en="Storage and connection info">
            <div class="storage-note">${icon('shield')}<div><strong><span data-i18n-zh="凭据留在你的加密保险箱" data-i18n-en="Credentials stay in your encrypted vault">凭据留在你的加密保险箱</span></strong><p><span data-i18n-zh="管理员认证 · D1 加密存储 · 密钥仅在 Worker" data-i18n-en="Administrator auth · encrypted D1 storage · keys only in the Worker">管理员认证 · D1 加密存储 · 密钥仅在 Worker</span></p></div><span class="storage-tag">AES-256-GCM</span></div>
            <button class="quick-card" id="bottom-quick">${icon('terminal')}<span><strong><span data-i18n-zh="临时连接" data-i18n-en="Quick connect">临时连接</span></strong><small><span data-i18n-zh="打开完整 SSH 工作台" data-i18n-en="Open the full SSH workspace">打开完整 SSH 工作台</span></small></span><span>↗</span></button>
          </section>
          <footer class="home-footer"><span>EdgeSSH / Private workspace</span><span><span data-i18n-zh="首次保存时查询公网 IP 位置，失败时仍可连接。" data-i18n-en="Public IP location is looked up on first save; connecting still works if lookup fails.">首次保存时查询公网 IP 位置，失败时仍可连接。</span></span><a href="https://mappojs.com/" target="_blank" rel="noopener noreferrer"><span data-i18n-zh="地图数据与灵感来自 Mappo.js" data-i18n-en="Map data and inspiration from Mappo.js">地图数据与灵感来自 Mappo.js</span></a></footer>
        </main>
      </div>
      `;
}
