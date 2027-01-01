import type { CloudHost } from '../../../../src/shared/host-contracts';
import { bilingual } from '../../shared/i18n.ts';
import { CommandPalette, type CommandPaletteItem } from './command-palette';
import type { HostPreferences } from '../../shared/host-preferences';
import type { RouteName, RouteParams } from '../../app/routes';
import { jumpChainHops } from './jump';
import { icon } from '../../shared/icons';

export interface HomeCommandPaletteDependencies {
  root: HTMLElement;
  hosts(): CloudHost[];
  preferences: HostPreferences;
  authenticated(): boolean;
  connect(host: CloudHost): void;
  navigate(name: RouteName, params?: RouteParams): void;
  openEditor(): void;
  openSecurity(): void;
  openBackup(): void;
  openKnownHosts(): void;
  toggleStatusAlerts(): void;
  quickConnect(): void;
  refreshHosts(): void;
}

/** 首页命令面板：主机构建项、视图快捷操作与打开/关闭入口。 */
export class HomeCommandMenu {
  private readonly palette: CommandPalette;

  constructor(private readonly deps: HomeCommandPaletteDependencies) {
    this.palette = new CommandPalette(deps.root);
  }

  get isOpen(): boolean { return this.palette.isOpen; }

  focusSearch(): void { this.palette.focusSearch(); }

  close(): void { this.palette.close(); }

  open(): void {
    if (!this.deps.authenticated()) return;
    this.palette.setItems(this.items());
    this.palette.open();
  }

  private items(): CommandPaletteItem[] {
    const items: CommandPaletteItem[] = [];
    const hosts = this.deps.hosts();
    const byId = new Map(hosts.map((host) => [host.id, host]));
    const recents = this.deps.preferences.recentIds
      .map((id) => byId.get(id))
      .filter((host): host is CloudHost => Boolean(host));
    const recentIds = new Set(recents.map((host) => host.id));
    for (const host of recents) items.push(this.hostItem(host, bilingual('最近连接', "Recent connections")));
    const remaining = hosts
      .filter((host) => !recentIds.has(host.id))
      .sort((left, right) => Number(this.deps.preferences.isFavorite(right.id)) - Number(this.deps.preferences.isFavorite(left.id))
        || left.name.localeCompare(right.name, 'zh-CN'));
    for (const host of remaining) items.push(this.hostItem(host, recents.length ? bilingual('全部主机', "All hosts") : bilingual('主机', "Hosts")));

    items.push(
      { id: 'view-files', group: bilingual('快捷操作', "Quick actions"), label: bilingual('打开文件管理', "Open Files"), description: bilingual('浏览、上传下载和在线编辑', "Browse, transfer and edit files online"), icon: icon('folder'), keywords: bilingual('files sftp 文件', "files sftp 文件"), run: () => this.deps.navigate('files') },
      { id: 'view-snippets', group: bilingual('快捷操作', "Quick actions"), label: bilingual('打开代码片段', "Open Snippets"), description: bilingual('管理可复用的命令片段', "Manage reusable command snippets"), icon: icon('snippets'), keywords: bilingual('snippets 片段', "snippets snippets 片段"), run: () => this.deps.navigate('snippets') },
      { id: 'view-keychain', group: bilingual('快捷操作', "Quick actions"), label: bilingual('打开密钥链', "Open Keychain"), description: bilingual('管理云端保存的私钥与证书', "Manage cloud-stored private keys and certificates"), icon: icon('key'), keywords: bilingual('keychain key 密钥', "keychain key key 密钥"), run: () => this.deps.navigate('keychain') },
      { id: 'view-forward', group: bilingual('快捷操作', "Quick actions"), label: bilingual('打开端口转发', "Open Port forwarding"), description: bilingual('配置并预览远程 HTTP 服务', "Configure and preview remote HTTP services"), icon: icon('forward'), keywords: bilingual('forward proxy 转发', "forward proxy 转发"), run: () => this.deps.navigate('forward') },
      { id: 'view-agent-cli', group: bilingual('快捷操作', "Quick actions"), label: bilingual('打开 Agent CLI', "Open Agent CLI"), description: bilingual('查看本机命令行接入方式', "View local CLI access options"), icon: icon('bot'), keywords: bilingual('agent cli 命令行', "agent cli 命令行"), run: () => this.deps.navigate('agent-cli') },
      { id: 'action-add-host', group: bilingual('快捷操作', "Quick actions"), label: bilingual('新建主机', "Add host"), description: bilingual('添加一台加密保存的 SSH 主机', "Add an encrypted SSH host"), icon: icon('plus'), keywords: bilingual('add host new 添加', "add host new 添加"), run: () => this.deps.openEditor() },
      { id: 'action-security', group: bilingual('快捷操作', "Quick actions"), label: bilingual('安全与审计', "Security & audit"), description: bilingual('设置 TOTP 二次验证并查看敏感操作审计记录', "Set up TOTP verification and view sensitive action audit entries"), icon: icon('shield'), keywords: bilingual('security audit otp totp 2fa 安全 审计 二次验证', "security audit otp totp 2fa 安全 审计 二次验证"), run: () => this.deps.openSecurity() },
      { id: 'action-backup', group: bilingual('快捷操作', "Quick actions"), label: bilingual('备份与恢复', "Backup & restore"), description: bilingual('在浏览器本地加密导出或恢复主机与密钥链凭据', "Encrypt and export or restore host and keychain credentials locally in your browser"), icon: icon('shield'), keywords: bilingual('backup export import restore 备份 恢复', "backup export import restore 备份 恢复"), run: () => this.deps.openBackup() },
      { id: 'action-known-hosts', group: bilingual('快捷操作', "Quick actions"), label: bilingual('known_hosts 导入与导出', "known_hosts import & export"), description: bilingual('本地解析 known_hosts 并填充主机指纹/CA 公钥，或导出已保存信任信息', "Parse known_hosts locally to fill host fingerprints/CA keys, or export saved trust data"), icon: icon('shield'), keywords: bilingual('known_hosts fingerprint host key ca import export 指纹 公钥 导入 导出', "known_hosts fingerprint host key ca import export 指纹 公钥 导入 导出"), run: () => this.deps.openKnownHosts() },
      { id: 'action-status-alerts', group: bilingual('快捷操作', "Quick actions"), label: bilingual('切换离线提醒', "Toggle offline alerts"), description: bilingual('使用浏览器本地通知提示连续离线的已关注主机', "Use local browser notifications for watched hosts that stay offline"), icon: icon('shield'), keywords: bilingual('alert notify offline status 离线 提醒 通知', "alert notify offline status 离线 提醒 通知"), run: () => this.deps.toggleStatusAlerts() },
      { id: 'action-quick-connect', group: bilingual('快捷操作', "Quick actions"), label: bilingual('快速连接', "Quick connect"), description: bilingual('打开完整 SSH 工作台并重新填写目标', "Open the full SSH workspace with a fresh target"), icon: icon('terminal'), keywords: bilingual('quick connect ssh 临时', "quick connect ssh 临时"), run: () => this.deps.quickConnect() },
      { id: 'action-refresh-hosts', group: bilingual('快捷操作', "Quick actions"), label: bilingual('刷新主机列表', "Refresh hosts"), description: bilingual('重新加载主机并检测全部端口状态', "Reload hosts and probe all port statuses"), icon: icon('refresh'), keywords: bilingual('refresh status 刷新 在线', "refresh status 刷新 在线"), run: () => this.deps.refreshHosts() },
    );
    return items;
  }

  private hostItem(host: CloudHost, group: string): CommandPaletteItem {
    const favorite = this.deps.preferences.isFavorite(host.id);
    return {
      id: `host:${host.id}`,
      group,
      label: host.name,
      description: `${host.username}@${host.host}:${host.port}`,
      hint: favorite ? bilingual('★ 收藏', "★ Favorite") : (host.group || bilingual('未分组', "Ungrouped")),
      icon: icon('server'),
      keywords: [
        host.host, host.username, host.group ?? '', host.location?.city ?? '',
        ...jumpChainHops(host.jump).map((hop) => `${hop.username}@${hop.host}:${hop.port}`),
      ].join(' '),
      run: () => this.deps.connect(host),
    };
  }
}
