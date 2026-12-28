import type { CloudHost } from '../../../../src/shared/host-contracts';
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
    for (const host of recents) items.push(this.hostItem(host, '最近连接'));
    const remaining = hosts
      .filter((host) => !recentIds.has(host.id))
      .sort((left, right) => Number(this.deps.preferences.isFavorite(right.id)) - Number(this.deps.preferences.isFavorite(left.id))
        || left.name.localeCompare(right.name, 'zh-CN'));
    for (const host of remaining) items.push(this.hostItem(host, recents.length ? '全部主机' : '主机'));

    items.push(
      { id: 'view-files', group: '快捷操作', label: '打开文件管理', description: '浏览、上传下载和在线编辑', icon: icon('folder'), keywords: 'files sftp 文件', run: () => this.deps.navigate('files') },
      { id: 'view-snippets', group: '快捷操作', label: '打开代码片段', description: '管理可复用的命令片段', icon: icon('snippets'), keywords: 'snippets 片段', run: () => this.deps.navigate('snippets') },
      { id: 'view-keychain', group: '快捷操作', label: '打开密钥链', description: '管理云端保存的私钥与证书', icon: icon('key'), keywords: 'keychain key 密钥', run: () => this.deps.navigate('keychain') },
      { id: 'view-forward', group: '快捷操作', label: '打开端口转发', description: '配置并预览远程 HTTP 服务', icon: icon('forward'), keywords: 'forward proxy 转发', run: () => this.deps.navigate('forward') },
      { id: 'view-agent-cli', group: '快捷操作', label: '打开 Agent CLI', description: '查看本机命令行接入方式', icon: icon('bot'), keywords: 'agent cli 命令行', run: () => this.deps.navigate('agent-cli') },
      { id: 'action-add-host', group: '快捷操作', label: '新建主机', description: '添加一台加密保存的 SSH 主机', icon: icon('plus'), keywords: 'add host new 添加', run: () => this.deps.openEditor() },
      { id: 'action-security', group: '快捷操作', label: '安全与审计', description: '设置 TOTP 二次验证并查看敏感操作审计记录', icon: icon('shield'), keywords: 'security audit otp totp 2fa 安全 审计 二次验证', run: () => this.deps.openSecurity() },
      { id: 'action-backup', group: '快捷操作', label: '备份与恢复', description: '在浏览器本地加密导出或恢复主机与密钥链凭据', icon: icon('shield'), keywords: 'backup export import restore 备份 恢复', run: () => this.deps.openBackup() },
      { id: 'action-known-hosts', group: '快捷操作', label: 'known_hosts 导入与导出', description: '本地解析 known_hosts 并填充主机指纹/CA 公钥，或导出已保存信任信息', icon: icon('shield'), keywords: 'known_hosts fingerprint host key ca import export 指纹 公钥 导入 导出', run: () => this.deps.openKnownHosts() },
      { id: 'action-status-alerts', group: '快捷操作', label: '切换离线提醒', description: '使用浏览器本地通知提示连续离线的已关注主机', icon: icon('shield'), keywords: 'alert notify offline status 离线 提醒 通知', run: () => this.deps.toggleStatusAlerts() },
      { id: 'action-quick-connect', group: '快捷操作', label: '快速连接', description: '打开完整 SSH 工作台并重新填写目标', icon: icon('terminal'), keywords: 'quick connect ssh 临时', run: () => this.deps.quickConnect() },
      { id: 'action-refresh-hosts', group: '快捷操作', label: '刷新主机列表', description: '重新加载主机并检测全部端口状态', icon: icon('refresh'), keywords: 'refresh status 刷新 在线', run: () => this.deps.refreshHosts() },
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
      hint: favorite ? '★ 收藏' : (host.group || '未分组'),
      icon: icon('server'),
      keywords: [
        host.host, host.username, host.group ?? '', host.location?.city ?? '',
        ...jumpChainHops(host.jump).map((hop) => `${hop.username}@${hop.host}:${hop.port}`),
      ].join(' '),
      run: () => this.deps.connect(host),
    };
  }
}
