import { removeHost, refreshHostLocation } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import type { CloudHost } from '../../../../src/shared/host-contracts';
import type { HostPreferences } from '../../shared/host-preferences';
import type { HostEditor } from './editor';
import { hostStatusDescription, hostStatusLabel, type HostStatusEntry } from './status';
import { icon, icons } from '../../shared/icons';
import { jumpChainHops } from './jump';
import { routePath } from '../../app/routes';
import { countryFlag } from '../../shared/country-flag';
import { applySystemIconColors, hasSystemIcons, loadSystemIcons, systemIcon } from './os-icons';
import { inspectCertificate } from './certificate-expiry';
import { certificateExpiryBadge } from './certificate-expiry-labels';
import type { HostBulkPanel } from './bulk/panel';

export interface HostListDependencies {
  root: HTMLElement;
  hosts(): CloudHost[];
  preferences: HostPreferences;
  editor: Pick<HostEditor, 'open'>;
  entryFor(host: CloudHost): HostStatusEntry | undefined;
  refreshStatus(): void;
  setHosts(hosts: CloudHost[]): void;
  refresh(): Promise<void>;
  notice(message: string): void;
  connect(host: CloudHost): void;
}

/** 首页主机列表：分组筛选、标签筛选（多标签 AND/OR）、收藏、行操作、批量操作与在线状态 DOM 展示。 */
export class HostListView {
  private group = '';
  private readonly tags = new Set<string>();
  private tagMode: 'or' | 'and' = 'or';
  private systemIconsLoading = false;
  private systemIconsUnavailable = false;
  /** 批量操作（Q3）：选中态复用批量执行页的 Set 语义，逐台 checkbox 切换；面板按需加载。 */
  private selectionMode = false;
  private readonly selected = new Set<string>();
  private bulkPanel: HostBulkPanel | null = null;

  constructor(private readonly deps: HostListDependencies) {}

  render(): void {
    if (this.group && !this.deps.hosts().some((host) => host.group === this.group)) this.group = '';
    for (const tag of [...this.tags]) {
      if (!this.deps.hosts().some((host) => host.tags?.includes(tag))) this.tags.delete(tag);
    }
    for (const id of [...this.selected]) {
      if (!this.deps.hosts().some((host) => host.id === id)) this.selected.delete(id);
    }
    this.renderFilters();
    this.renderList();
    this.bulkPanel?.renderCount();
  }

  updateStatusElement(hostId: string): void {
    const host = this.deps.hosts().find((item) => item.id === hostId);
    const entry = host ? this.deps.entryFor(host) : undefined;
    for (const element of this.deps.root.querySelectorAll<HTMLElement>('.host-status[data-host-status]')) {
      if (element.dataset.hostStatus === hostId) this.applyHostStatus(element, entry);
    }
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.deps.root.querySelector<T>(selector)!;
  }

  private renderFilters(): void {
    const hosts = this.deps.hosts();
    const root = this.get('#host-filters');
    root.replaceChildren();
    for (const group of ['', ...new Set(hosts.map((host) => host.group))]) {
      const button = document.createElement('button'); button.type = 'button';
      button.className = this.group === group ? 'active' : '';
      button.setAttribute('aria-pressed', String(this.group === group));
      button.textContent = `${group || bilingual('全部主机', "All hosts")}  ${group ? hosts.filter((host) => host.group === group).length : hosts.length}`;
      button.addEventListener('click', () => { this.group = group; this.renderFilters(); this.renderList(); });
      root.append(button);
    }
    this.renderTagFilters();
  }

  /** 标签筛选条：所有标签芯片 + 多标签匹配模式（任一 OR / 全部 AND）。 */
  private renderTagFilters(): void {
    const container = this.get('#host-tag-filters');
    container.replaceChildren();
    const allTags = [...new Set(this.deps.hosts().flatMap((host) => host.tags ?? []))].sort();
    if (allTags.length === 0) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    const mode = document.createElement('div');
    mode.className = 'host-tag-mode';
    mode.setAttribute('role', 'group');
    mode.setAttribute('aria-label', bilingual('标签匹配模式', "Tag match mode"));
    for (const [value, label, title] of [['or', bilingual('任一', "Any"), bilingual('匹配任一选中标签', "Match any selected tag")], ['and', bilingual('全部', "All"), bilingual('匹配全部选中标签', "Match all selected tags")]] as const) {
      const button = document.createElement('button'); button.type = 'button';
      button.className = this.tagMode === value ? 'active' : '';
      button.setAttribute('aria-pressed', String(this.tagMode === value));
      button.textContent = label;
      button.title = title;
      button.addEventListener('click', () => {
        this.tagMode = value;
        this.renderTagFilters();
        this.renderList();
      });
      mode.append(button);
    }
    container.append(mode);
    for (const tag of allTags) {
      const button = document.createElement('button'); button.type = 'button';
      button.className = `host-tag-chip ${this.tags.has(tag) ? 'active' : ''}`;
      button.dataset.hostTag = tag;
      button.setAttribute('aria-pressed', String(this.tags.has(tag)));
      button.textContent = tag;
      button.addEventListener('click', () => {
        if (this.tags.has(tag)) this.tags.delete(tag);
        else this.tags.add(tag);
        this.renderTagFilters();
        this.renderList();
      });
      container.append(button);
    }
  }

  private matchesTags(host: CloudHost): boolean {
    if (this.tags.size === 0) return true;
    const hostTags = host.tags ?? [];
    return this.tagMode === 'or'
      ? [...this.tags].some((tag) => hostTags.includes(tag))
      : [...this.tags].every((tag) => hostTags.includes(tag));
  }

  /** 当前筛选视图（分组 + 标签 + 搜索）内的主机；批量「全选当前筛选」复用同一过滤逻辑。 */
  private filteredHosts(): CloudHost[] {
    const hosts = this.deps.hosts();
    const query = this.get<HTMLInputElement>('#host-search').value.trim().toLowerCase();
    return hosts.filter((host) => (!this.group || host.group === this.group)
      && this.matchesTags(host)
      && [host.name, host.host, host.username, host.group, host.location?.city ?? '',
        ...jumpChainHops(host.jump).map((hop) => `${hop.username}@${hop.host}:${hop.port}`)].join(' ').toLowerCase().includes(query));
  }

  renderList(): void {
    const filtered = this.filteredHosts();
    const list = this.get('#host-list'); list.replaceChildren();
    if (this.selectionMode) list.classList.add('selection-mode');
    else list.classList.remove('selection-mode');
    if (!filtered.length) {
      const total = this.deps.hosts().length;
      const empty = document.createElement('div'); empty.className = 'home-empty';
      empty.innerHTML = `${icon('server')}<strong></strong><p></p>`;
      empty.querySelector('strong')!.textContent = total
        ? bilingual('没有匹配的主机', "No matching hosts")
        : bilingual('从你的第一台服务器开始', "Start with your first server");
      empty.querySelector('p')!.textContent = total
        ? bilingual('试试其他名称、分组、标签或 IP 地址。', "Try another name, group, tag or IP address.")
        : bilingual('添加主机后，它会出现在列表与地球上。', "Once you add a host, it appears in the list and on the globe.");
      list.append(empty); return;
    }
    const favoriteHosts = filtered.filter((host) => this.deps.preferences.isFavorite(host.id));
    const sections: { label: string; hosts: CloudHost[] }[] = [];
    if (favoriteHosts.length) sections.push({ label: bilingual(`★ 收藏 · ${favoriteHosts.length}`, `★ Favorites · ${favoriteHosts.length}`), hosts: favoriteHosts });
    for (const group of new Set(filtered.map((host) => host.group))) {
      const groupHosts = filtered.filter((host) => host.group === group && !this.deps.preferences.isFavorite(host.id));
      if (groupHosts.length) sections.push({ label: `${group} · ${groupHosts.length}`, hosts: groupHosts });
    }
    for (const section of sections) {
      const heading = document.createElement('h3'); heading.className = 'host-group-heading';
      heading.textContent = section.label; list.append(heading);
      for (const host of section.hosts) list.append(this.createHostRow(host));
    }
    this.deps.refreshStatus();
    if (!hasSystemIcons() && !this.systemIconsLoading && !this.systemIconsUnavailable && filtered.some((host) => host.system)) {
      this.systemIconsLoading = true;
      void loadSystemIcons()
        .then(() => this.refreshSystemIcons())
        .catch(() => { this.systemIconsUnavailable = true; })
        .finally(() => { this.systemIconsLoading = false; });
    }
  }

  private refreshSystemIcons(): void {
    if (!hasSystemIcons()) return;
    const hosts = new Map(this.deps.hosts().map((host) => [host.id, host]));
    for (const row of this.deps.root.querySelectorAll<HTMLElement>('.host-row[data-host-id]')) {
      const host = hosts.get(row.dataset.hostId ?? '');
      const symbol = row.querySelector<HTMLElement>('.host-symbol');
      if (host?.system && symbol) {
        symbol.innerHTML = systemIcon(host.system, icon('server'));
        applySystemIconColors(symbol);
      }
    }
  }

  private createHostRow(host: CloudHost): HTMLElement {
    const row = document.createElement('article'); row.className = 'host-row'; row.dataset.hostId = host.id;
    if (this.selectionMode) {
      const select = document.createElement('input'); select.type = 'checkbox';
      select.className = 'host-select';
      select.dataset.hostSelect = host.id;
      select.checked = this.selected.has(host.id);
      select.setAttribute('aria-label', bilingual(`选择 ${host.name}`, `Select ${host.name}`));
      row.classList.toggle('selected', select.checked);
      select.addEventListener('change', () => {
        if (select.checked) this.selected.add(host.id);
        else this.selected.delete(host.id);
        row.classList.toggle('selected', select.checked);
        this.bulkPanel?.renderCount();
      });
      row.append(select);
    }
    const symbol = document.createElement('span'); symbol.className = 'host-symbol';
    symbol.innerHTML = systemIcon(host.system, icon('server'));
    applySystemIconColors(symbol);
    const systemLabel = host.system
      ? [host.system.name, host.system.version, host.system.architecture].filter(Boolean).join(' · ')
      : bilingual('连接主机后自动探测操作系统', "Detect the OS automatically after connecting");
    symbol.title = systemLabel;
    symbol.setAttribute('role', 'img');
    symbol.setAttribute('aria-label', systemLabel);
    const copy = document.createElement('div'); copy.className = 'host-copy';
    const nameLine = document.createElement('div'); nameLine.className = 'host-name-line';
    const favorite = document.createElement('button'); favorite.type = 'button'; favorite.className = 'host-favorite';
    favorite.dataset.favoriteHost = host.id;
    const favorited = this.deps.preferences.isFavorite(host.id);
    favorite.setAttribute('aria-pressed', String(favorited));
    favorite.setAttribute('aria-label', bilingual(`${favorited ? '取消收藏' : '收藏'} ${host.name}`, `${favorited ? 'Remove favorite' : 'Favorite'} ${host.name}`));
    favorite.title = bilingual(`${favorited ? '取消收藏' : '收藏'}（仅保存在此浏览器）`, `${favorited ? 'Remove favorite' : 'Favorite'} (saved in this browser only)`);
    favorite.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons.star}</svg>`;
    favorite.addEventListener('click', () => {
      this.deps.preferences.toggleFavorite(host.id);
      this.renderList();
      this.deps.root.querySelector<HTMLElement>(`.host-row[data-host-id="${CSS.escape(host.id)}"] .host-favorite`)?.focus();
    });
    const name = document.createElement('strong'); name.textContent = host.name;
    const status = this.createHostStatusElement(host.id);
    this.applyHostStatus(status, this.deps.entryFor(host));
    const newTab = document.createElement('a'); newTab.className = 'host-new-tab';
    newTab.href = new URL(routePath('connect', { hostId: host.id }), window.location.origin).toString();
    newTab.target = '_blank'; newTab.rel = 'noopener';
    newTab.title = bilingual('在新标签页打开（独立 SSH 会话）', "Open in a new tab (separate SSH session)");
    newTab.setAttribute('aria-label', bilingual(`在新标签页打开 ${host.name}`, `Open ${host.name} in a new tab`));
    newTab.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons.external}</svg>`;
    nameLine.append(favorite, name, status, newTab);
    const hops = jumpChainHops(host.jump);
    if (hops.length) {
      const badge = document.createElement('span'); badge.className = 'host-jump-badge';
      badge.textContent = bilingual(`经 ${hops.length} 跳`, `via ${hops.length} hop(s)`);
      badge.title = bilingual(`跳板机链：${hops.map((hop) => `${hop.username}@${hop.host}:${hop.port}`).join(' → ')} → ${host.username}@${host.host}:${host.port}`, `Jump chain: ${hops.map((hop) => `${hop.username}@${hop.host}:${hop.port}`).join(' → ')} → ${host.username}@${host.host}:${host.port}`);
      nameLine.append(badge);
    }
    const certBadge = host.certificate ? certificateExpiryBadge(inspectCertificate(host.certificate)) : undefined;
    if (certBadge) {
      const badge = document.createElement('span');
      badge.className = `host-cert-badge ${certBadge.tone}`;
      badge.textContent = certBadge.label;
      badge.title = certBadge.title;
      badge.setAttribute('aria-label', certBadge.title);
      nameLine.append(badge);
    }
    const address = document.createElement('span'); address.textContent = `${host.username}@${host.host}:${host.port}`; address.title = address.textContent;
    copy.append(nameLine, address);
    if (host.tags?.length) {
      const tagRow = document.createElement('div'); tagRow.className = 'host-tag-row';
      for (const tag of host.tags) {
        const badge = document.createElement('span'); badge.className = 'host-tag-badge';
        badge.textContent = tag;
        tagRow.append(badge);
      }
      copy.append(tagRow);
    }
    const location = document.createElement('span'); location.className = 'host-location';
    const locationText = document.createElement('span'); locationText.className = 'host-location-text';
    if (host.location) {
      const place = host.location.city || host.location.region || host.location.country;
      locationText.textContent = place;
      location.title = [place, host.location.region, host.location.ip].filter(Boolean).join(' · ');
      location.append(countryFlag(host.location.countryCode), locationText);
    } else {
      location.classList.add('unknown');
      locationText.textContent = bilingual('位置未知', "Unknown location");
      location.append(locationText);
    }
    const relocate = document.createElement('button'); relocate.type = 'button'; relocate.className = 'host-location-refresh';
    relocate.innerHTML = icon('refresh'); relocate.title = bilingual('重新获取公网 IP 与位置', "Refresh public IP and location");
    relocate.setAttribute('aria-label', bilingual(`重新获取 ${host.name} 的公网 IP 与位置`, `Refresh public IP and location for ${host.name}`));
    relocate.addEventListener('click', () => void this.refreshLocation(host, relocate));
    location.append(relocate);
    const connect = document.createElement('button'); connect.className = 'home-button connect-host'; connect.textContent = bilingual('连接', "Connect"); connect.type = 'button';
    connect.addEventListener('click', () => this.deps.connect(host));
    const edit = document.createElement('button'); edit.className = 'host-row-action'; edit.textContent = bilingual('编辑', "Edit"); edit.type = 'button'; edit.setAttribute('aria-label', bilingual(`编辑 ${host.name}`, `Edit ${host.name}`));
    edit.addEventListener('click', () => this.deps.editor.open(host));
    const remove = document.createElement('button'); remove.className = 'host-row-action delete'; remove.textContent = '×'; remove.type = 'button'; remove.setAttribute('aria-label', bilingual(`删除 ${host.name}`, `Delete ${host.name}`));
    remove.addEventListener('click', async () => {
      if (!confirm(bilingual(`删除主机「${host.name}」及保存的凭据？此操作不会删除服务器。`, `Delete host "${host.name}" and its saved credentials? This does not delete the server.`))) return;
      remove.disabled = true;
      try {
        await removeHost(host.id);
        this.deps.preferences.prune(this.deps.hosts().filter((item) => item.id !== host.id).map((item) => item.id));
        await this.deps.refresh();
      }
      catch (error) { this.deps.notice(error instanceof Error ? error.message : bilingual('删除失败。', "Delete failed.")); remove.disabled = false; }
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
    element.setAttribute('aria-label', bilingual(`在线状态：${label}${entry?.detail ? `，${entry.detail}` : ''}`, `Status: ${label}${entry?.detail ? `, ${entry.detail}` : ''}`));
  }

  private async refreshLocation(host: CloudHost, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    this.deps.notice(bilingual(`正在重新获取 ${host.name} 的公网 IP 与位置…`, `Refreshing public IP and location for ${host.name}…`));
    try {
      const updated = await refreshHostLocation(host.id);
      this.deps.setHosts(this.deps.hosts().map((item) => item.id === updated.id ? updated : item));
      if (updated.location) {
        const place = updated.location.city || updated.location.region || updated.location.country;
        this.deps.notice(bilingual(`已定位 ${host.name}：${place}${updated.location.ip ? ` · ${updated.location.ip}` : ''}`, `Located ${host.name}: ${place}${updated.location.ip ? ` · ${updated.location.ip}` : ''}`));
      } else this.deps.notice(bilingual(`仍无法获取 ${host.name} 的公网 IP 与位置，请检查主机地址或稍后重试。`, `Still unable to resolve the public IP and location for ${host.name}. Check the host address or try again later.`));
    } catch (error) {
      this.deps.notice(error instanceof Error ? error.message : bilingual('重新定位失败，请稍后重试。', "Failed to refresh the location. Please try again later."));
      button.disabled = false;
    }
  }

  /** 批量模式开关（Q3）：面板按需加载，不占首屏体积；关闭时清空选中态。 */
  async toggleSelectionMode(): Promise<void> {
    if (this.selectionMode) {
      this.exitSelectionMode();
      return;
    }
    this.selectionMode = true;
    this.setBulkToggleState();
    if (!this.bulkPanel) {
      const { HostBulkPanel } = await import('./bulk/panel');
      if (!this.selectionMode) return; // 加载期间用户已退出批量模式
      this.bulkPanel = new HostBulkPanel(this.deps.root, {
        root: this.deps.root,
        hosts: () => this.deps.hosts(),
        selected: () => [...this.selected],
        setSelected: (ids) => {
          this.selected.clear();
          for (const id of ids) this.selected.add(id);
        },
        visibleHostIds: () => this.filteredHosts().map((host) => host.id),
        refresh: () => this.deps.refresh(),
        notice: (message) => this.deps.notice(message),
        onSelectionChange: () => this.renderList(),
        exit: () => this.exitSelectionMode(),
      });
    }
    this.bulkPanel.mount();
    this.renderList();
  }

  private exitSelectionMode(): void {
    this.selectionMode = false;
    this.selected.clear();
    this.bulkPanel?.unmount();
    this.setBulkToggleState();
    this.renderList();
  }

  private setBulkToggleState(): void {
    const button = this.deps.root.querySelector<HTMLButtonElement>('#toggle-host-bulk');
    if (!button) return;
    button.setAttribute('aria-pressed', String(this.selectionMode));
    button.classList.toggle('active', this.selectionMode);
    button.textContent = this.selectionMode ? bilingual('退出批量', "Exit bulk mode") : bilingual('批量操作', "Bulk actions");
  }
}
