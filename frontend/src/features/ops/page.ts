import './page.css';
import {
  getOpsStatus, type OpsCertificateSummary, type OpsCronTaskState,
  type OpsHostCertificateItem, type OpsHostCertificateSummary, type OpsHostStatus,
  type OpsOfflineEvent, type OpsScheduledTaskState, type OpsStatusResponse,
  type OpsStorageR2BucketUsage, type OpsStorageSummary,
} from '../../shared/cloud-api';
import { formatHealthDuration, formatHealthRate, formatHealthTime } from '../hosts/health-chart';
import { alertChannelsApi } from '../alert-channels/api';
import { applyLanguageAttributes } from '../../app/language';
import { bilingual } from '../../shared/i18n.ts';
import { opsStatusPageTemplate } from './view';

interface AlertChannelsHandle {
  show(): void;
  clear(): void;
}

interface AlertChannelsModule {
  createAlertChannelsPanel: (root: HTMLElement, api: typeof alertChannelsApi) => AlertChannelsHandle;
}

interface AlertChannelsWindow extends Window {
  __ACP?: AlertChannelsModule;
}

const CRON_TASK_META: Record<OpsCronTaskState['task'], { label: string; hint: string }> = {
  offline: { label: bilingual('主机离线探测', 'Host offline probes'), hint: bilingual('TCP 端口探测离线主机', 'TCP port checks for offline hosts') },
  cert: { label: bilingual('证书临期检查', 'Certificate expiry checks'), hint: bilingual('主机与跳板机证书有效期', 'Host and jump host certificate validity') },
  anomaly: { label: bilingual('登录异常汇总', 'Sign-in anomaly summary'), hint: bilingual('限流窗口与登录事件聚合', 'Rate-limit windows and sign-in event aggregation') },
  cleanup: { label: bilingual('过期记录清理', 'Expired record cleanup'), hint: bilingual('清理过期限流 / 审计 / 状态记录', 'Prunes expired rate-limit, audit and status records') },
};

function rateTone(rate: number | null): string {
  if (rate === null) return 'is-unknown';
  if (rate >= 99) return 'is-good';
  if (rate >= 90) return 'is-warn';
  return 'is-bad';
}

function formatDate(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '—';
  try { return new Date(timestamp).toLocaleString(); } catch { return String(timestamp); }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0%';
  const percent = ratio * 100;
  if (percent >= 10) return `${percent.toFixed(1)}%`;
  return `${percent.toFixed(2)}%`;
}

const STORAGE_BUCKET_META: Record<OpsStorageR2BucketUsage['bucket'], { label: string; hint: string }> = {
  RECORDINGS: { label: bilingual('会话录制', 'Session recordings'), hint: bilingual('RECORDINGS 桶 · 当前账号录制分片', 'RECORDINGS bucket · recording segments for this account') },
  BACKUPS: { label: bilingual('云端备份', 'Cloud backups'), hint: bilingual('BACKUPS 桶 · 当前账号加密快照', 'BACKUPS bucket · encrypted snapshots for this account') },
};

/** 运维状态中心（C-4）：只读汇总页，按需在进入 /ops 路由时加载。 */
export class OpsStatusPage {
  readonly root = document.createElement('section');
  private readonly status: HTMLElement;
  private readonly banner: HTMLElement;
  private readonly healthStats: HTMLElement;
  private readonly hostList: HTMLElement;
  private readonly healthCount: HTMLElement;
  private readonly eventList: HTMLElement;
  private readonly eventsCount: HTMLElement;
  private readonly certStats: HTMLElement;
  private readonly certCount: HTMLElement;
  private readonly certFlagged: HTMLElement;
  private readonly hostCertStats: HTMLElement;
  private readonly hostCertCount: HTMLElement;
  private readonly hostCertList: HTMLElement;
  private readonly cronGrid: HTMLElement;
  private readonly cronCount: HTMLElement;
  private readonly scheduledGrid: HTMLElement;
  private readonly scheduledCount: HTMLElement;
  private readonly storageStats: HTMLElement;
  private readonly storageBuckets: HTMLElement;
  private readonly storageCount: HTMLElement;
  private readonly storageNote: HTMLElement;
  private panel?: AlertChannelsHandle;
  private pm?: Promise<AlertChannelsModule>;
  private panelLoading = false;
  private loadToken = 0;

  constructor() {
    this.root.id = 'ops-page';
    this.root.className = 'ops-page';
    this.root.hidden = true;
    this.root.setAttribute('aria-labelledby', 'ops-heading');
    this.root.innerHTML = opsStatusPageTemplate();
    applyLanguageAttributes();
    window.addEventListener('edgessh:language-change', () => { if (!this.root.hidden) void this.load(); });
    this.status = this.get('#ops-status');
    this.banner = this.get('#ops-disabled-banner');
    this.healthStats = this.get('#ops-health-stats');
    this.hostList = this.get('#ops-host-list');
    this.healthCount = this.get('#ops-health-count');
    this.eventList = this.get('#ops-event-list');
    this.eventsCount = this.get('#ops-events-count');
    this.certStats = this.get('#ops-cert-stats');
    this.certCount = this.get('#ops-cert-count');
    this.certFlagged = this.get('#ops-cert-flagged');
    this.hostCertStats = this.get('#ops-host-cert-stats');
    this.hostCertCount = this.get('#ops-host-cert-count');
    this.hostCertList = this.get('#ops-host-cert-list');
    this.cronGrid = this.get('#ops-cron-tasks');
    this.cronCount = this.get('#ops-cron-count');
    this.scheduledGrid = this.get('#ops-scheduled-tasks');
    this.scheduledCount = this.get('#ops-scheduled-count');
    this.storageStats = this.get('#ops-storage-stats');
    this.storageBuckets = this.get('#ops-storage-buckets');
    this.storageCount = this.get('#ops-storage-count');
    this.storageNote = this.get('#ops-storage-note');
    this.get('#ops-refresh').addEventListener('click', () => { void this.load(); });
    window.addEventListener('auth-required', () => this.clear());
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }

  show(): void {
    this.root.hidden = false;
    this.get<HTMLElement>('h1').focus({ preventScroll: true });
    void this.load();
    void this.showPanel();
  }

  hide(): void {
    this.root.hidden = true;
  }

  clear(): void {
    this.loadToken += 1;
    this.setStatus(bilingual('登录状态已失效，请重新登录。', 'Your session has expired. Please sign in again.'));
    this.banner.hidden = true;
    this.panel?.clear();
  }

  /**
   * 告警渠道面板作为独立 ES 模块按需加载（public/alert-channels-panel.js），不增加 /ops 懒加载 chunk 体积。
   * 通过 <script type="module"> 原生加载 public 脚本，避免 Vite 把动态 import() 改写为 ?import 请求后拒绝服务 public 文件。
   */
  private loadPanel(): Promise<AlertChannelsModule> {
    return (this.pm ??= new Promise<AlertChannelsModule>((resolve, reject) => {
      const script = document.createElement('script');
      script.type = 'module';
      script.src = '/alert-channels-panel.js?v=1';
      script.onload = () => resolve((window as AlertChannelsWindow).__ACP!);
      script.onerror = reject;
      document.head.append(script);
    }));
  }

  private async showPanel(): Promise<void> {
    if (!this.panel) {
      if (this.panelLoading) return;
      this.panelLoading = true;
      try {
        const module = await this.loadPanel();
        if (!this.panel) {
          this.panel = module.createAlertChannelsPanel(this.get('#ops-alert-channels'), alertChannelsApi);
        }
      } catch {
        this.get('#ops-alert-channels').textContent = bilingual('告警渠道面板加载失败。', 'Failed to load the alert channels panel.');
        return;
      } finally {
        this.panelLoading = false;
      }
    }
    this.panel.show();
  }

  private setStatus(message: string): void {
    this.status.textContent = message;
  }

  private async load(): Promise<void> {
    const token = ++this.loadToken;
    this.setStatus(bilingual('正在加载运维状态…', 'Loading operations status…'));
    try {
      const status = await getOpsStatus();
      if (token !== this.loadToken || this.root.hidden) return;
      this.render(status);
      this.setStatus('');
    } catch (error) {
      if (token !== this.loadToken) return;
      this.banner.hidden = true;
      this.setStatus(error instanceof Error && error.message ? error.message : bilingual('运维状态加载失败，请稍后重试。', 'Failed to load operations status. Please try again later.'));
    }
  }

  private render(status: OpsStatusResponse): void {
    this.renderBanner(status);
    this.renderHealthOverview(status);
    this.renderEvents(status.offlineEvents);
    this.renderCertificates(status.certificates);
    this.renderCronTasks(status.cronTasks);
    this.renderStorage(status.storage);
    this.renderScheduledTasks(status.scheduledTasks ?? []);
  }

  private renderBanner(status: OpsStatusResponse): void {
    const parts: string[] = [];
    if (!status.hostHealthEnabled) parts.push(bilingual('主机健康巡检未开启（HOST_HEALTH_ENABLED），在线率与离线事件可能缺失。', 'Host health checks are disabled (HOST_HEALTH_ENABLED); online rates and offline events may be missing.'));
    if (!status.cronEnabled) parts.push(bilingual('定时巡检未开启（CRON_ENABLED），巡检任务状态与证书汇总可能不是最新。', 'Scheduled jobs are disabled (CRON_ENABLED); task states and certificate summaries may be stale.'));
    this.banner.hidden = parts.length === 0;
    this.banner.textContent = parts.length ? `⚠ ${parts.join(' ')}` : '';
  }

  private statCell(label: string, value: string): HTMLElement {
    const cell = document.createElement('div');
    cell.className = 'ops-stat';
    const valueNode = document.createElement('strong');
    valueNode.textContent = value;
    const labelNode = document.createElement('span');
    labelNode.textContent = label;
    cell.append(valueNode, labelNode);
    return cell;
  }

  private renderHealthOverview(status: OpsStatusResponse): void {
    const hosts = status.hosts;
    this.healthCount.textContent = bilingual(`${hosts.length} 台主机`, `${hosts.length} host${hosts.length === 1 ? '' : 's'}`);
    const offlineNow = hosts.filter((host) => host.status === 'offline').length;
    const rated = hosts.map((host) => host.onlineRate).filter((rate): rate is number => rate !== null);
    const average = rated.length
      ? Math.round(rated.reduce((sum, rate) => sum + rate, 0) / rated.length * 10) / 10
      : null;
    const events = hosts.reduce((sum, host) => sum + host.offlineEvents, 0);
    const stats = [
      [bilingual('主机总数', 'Total hosts'), String(hosts.length)],
      [bilingual('当前离线', 'Offline now'), String(offlineNow)],
      [bilingual('7 天平均在线率', '7-day average uptime'), average === null ? '—' : formatHealthRate(average)],
      [bilingual('7 天离线事件', '7-day offline events'), String(events)],
    ];
    this.healthStats.replaceChildren(...stats.map(([label, value]) => this.statCell(label, value)));

    const fragment = document.createDocumentFragment();
    if (hosts.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'ops-empty';
      empty.textContent = bilingual('暂无主机，请先在总览添加主机。', 'No hosts yet. Add a host from the overview first.');
      fragment.append(empty);
    }
    for (const host of hosts) fragment.append(this.renderHostCard(host));
    this.hostList.replaceChildren(fragment);
  }

  private renderHostCard(host: OpsHostStatus): HTMLElement {
    const card = document.createElement('article');
    card.className = 'ops-host-card';
    card.dataset.hostId = host.id;

    const head = document.createElement('div');
    head.className = 'ops-host-head';
    const identity = document.createElement('div');
    identity.className = 'ops-host-identity';
    const name = document.createElement('strong');
    name.textContent = host.name;
    identity.append(name);
    if (host.group) {
      const group = document.createElement('small');
      group.textContent = host.group;
      identity.append(group);
    }
    head.append(identity);
    const status = document.createElement('span');
    status.className = `ops-host-status ${host.status}`;
    status.textContent = host.status === 'online' ? bilingual('在线', 'Online')
      : host.status === 'offline' ? bilingual('离线', 'Offline') : bilingual('未知', 'Unknown');
    status.setAttribute('aria-label', bilingual(`健康状态：${status.textContent}`, `Health status: ${status.textContent}`));
    head.append(status);

    const rate = document.createElement('div');
    rate.className = 'ops-rate';
    const track = document.createElement('div');
    track.className = 'ops-rate-track';
    const fill = document.createElement('span');
    fill.className = `ops-rate-fill ${rateTone(host.onlineRate)}`;
    if (host.onlineRate !== null) fill.style.width = `${Math.min(100, Math.max(0, host.onlineRate))}%`;
    track.append(fill);
    const rateLabel = document.createElement('span');
    rateLabel.className = 'ops-rate-label';
    rateLabel.textContent = host.onlineRate === null ? bilingual('在线率 —', 'Uptime —') : bilingual(`在线率 ${formatHealthRate(host.onlineRate)}`, `Uptime ${formatHealthRate(host.onlineRate)}`);
    rate.append(track, rateLabel);

    const meta = document.createElement('p');
    meta.className = 'ops-host-meta';
    meta.textContent = bilingual(`
      ${host.samples} 次采样 · 离线事件 ${host.offlineEvents} 次 · 离线时长 ${formatHealthDuration(host.offlineDurationMs)} · 最近探测 ${formatHealthTime(host.lastCheckedAt)}
    `, `
      ${host.samples} sample${host.samples === 1 ? '' : 's'} · ${host.offlineEvents} offline event${host.offlineEvents === 1 ? '' : 's'} · offline ${formatHealthDuration(host.offlineDurationMs)} · last probe ${formatHealthTime(host.lastCheckedAt)}
    `);

    card.append(head, rate, meta);
    return card;
  }

  private renderEvents(events: OpsOfflineEvent[]): void {
    this.eventsCount.textContent = bilingual(`最近 7 天 ${events.length} 起`, `${events.length} in the last 7 days`);
    const fragment = document.createDocumentFragment();
    if (events.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'ops-empty';
      empty.textContent = bilingual('最近 7 天没有离线事件。启用健康巡检后，离线事件会在这里汇总。', 'No offline events in the last 7 days. Enable health checks to collect them here.');
      fragment.append(empty);
    }
    for (const event of events) fragment.append(this.renderEventItem(event));
    this.eventList.replaceChildren(fragment);
  }

  private renderEventItem(event: OpsOfflineEvent): HTMLElement {
    const item = document.createElement('li');
    item.className = event.ongoing ? 'is-ongoing' : '';
    item.dataset.eventId = event.id;
    const title = document.createElement('strong');
    title.textContent = event.hostName ?? `${event.hostId.slice(0, 8)}…`;
    item.append(title);
    const time = document.createElement('span');
    time.className = 'ops-event-time';
    time.textContent = bilingual(`${formatHealthTime(event.startedAt)}${event.ongoing ? ' 至今' : ` → ${formatHealthTime(event.endedAt ?? event.startedAt)}`}`, `${formatHealthTime(event.startedAt)}${event.ongoing ? ' – now' : ` → ${formatHealthTime(event.endedAt ?? event.startedAt)}`}`);
    item.append(time);
    const duration = document.createElement('span');
    duration.className = 'ops-event-duration';
    duration.textContent = bilingual(`${event.ongoing ? '进行中 · ' : ''}${formatHealthDuration(event.durationMs)} · ${event.samples} 次采样`, `${event.ongoing ? 'Ongoing · ' : ''}${formatHealthDuration(event.durationMs)} · ${event.samples} sample${event.samples === 1 ? '' : 's'}`);
    item.append(duration);
    if (event.detail) {
      const detail = document.createElement('span');
      detail.className = 'ops-event-detail';
      detail.textContent = event.detail;
      item.append(detail);
    }
    return item;
  }

  private renderCertificates(certificates: OpsCertificateSummary): void {
    this.certCount.textContent = bilingual(`${certificates.flagged.length} 台主机需关注`, `${certificates.flagged.length} host${certificates.flagged.length === 1 ? '' : 's'} need attention`);
    const stats: Array<[string, string]> = [
      [bilingual('检查主机', 'Hosts checked'), String(certificates.checked)],
      [bilingual('临期', 'Expiring soon'), String(certificates.expiring)],
      [bilingual('过期', 'Expired'), String(certificates.expired)],
      [bilingual('无效', 'Invalid'), String(certificates.invalid)],
    ];
    this.certStats.replaceChildren(...stats.map(([label, value]) => this.statCell(label, value)));
    this.certFlagged.textContent = certificates.flagged.length
      ? bilingual(`临期 / 过期证书主机：${certificates.flagged.map((host) => host.name).join('、')}`, `Hosts with expiring/expired certificates: ${certificates.flagged.map((host) => host.name).join(', ')}`)
      : bilingual('没有临期或过期证书。', 'No expiring or expired certificates.');
    this.renderHostCertificates(certificates.hostCertificates);
  }

  private hostCertStateLabel(state: OpsHostCertificateItem['state']): string {
    switch (state) {
      case 'valid': return bilingual('有效', 'Valid');
      case 'expiring': return bilingual('临期', 'Expiring soon');
      case 'expired': return bilingual('已过期', 'Expired');
      case 'not-yet-valid': return bilingual('未生效', 'Not yet valid');
      default: return bilingual('无效', 'Invalid');
    }
  }

  private renderHostCertificates(hostCertificates: OpsHostCertificateSummary | undefined): void {
    const summary = hostCertificates ?? { checked: 0, expiring: 0, expired: 0, items: [] };
    const items = summary.items ?? [];
    this.hostCertCount.textContent = summary.checked === 0
      ? bilingual('尚未观测到主机证书', 'No host certificates observed yet')
      : bilingual(`${summary.checked} 项观测 · ${summary.expiring + summary.expired} 项需关注`, `${summary.checked} observed · ${summary.expiring + summary.expired} need attention`);
    const stats: Array<[string, string]> = [
      [bilingual('主机证书检查', 'Host certificates checked'), String(summary.checked)],
      [bilingual('主机证书临期', 'Host certificates expiring'), String(summary.expiring)],
      [bilingual('主机证书过期', 'Host certificates expired'), String(summary.expired)],
    ];
    this.hostCertStats.replaceChildren(...stats.map(([label, value]) => this.statCell(label, value)));
    const fragment = document.createDocumentFragment();
    if (items.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'ops-empty';
      empty.textContent = bilingual('尚未采集到主机证书。主机配置 CA 公钥并成功连接后会在这里显示证书到期信息。', 'No host certificates collected yet. Certificate expiry appears here after a host with a CA key connects successfully.');
      fragment.append(empty);
    }
    for (const item of items) fragment.append(this.renderHostCertificateItem(item));
    this.hostCertList.replaceChildren(fragment);
  }

  private renderHostCertificateItem(item: OpsHostCertificateItem): HTMLElement {
    const entry = document.createElement('li');
    entry.dataset.hostId = item.hostId;
    if (item.state === 'expired') entry.className = 'is-expired';
    else if (item.state === 'expiring' || item.state === 'not-yet-valid') entry.className = 'is-flagged';
    const name = document.createElement('strong');
    name.textContent = item.hostName ?? `${item.hostId.slice(0, 8)}…`;
    const state = document.createElement('span');
    state.className = `ops-cert-state ${item.state}`;
    state.textContent = this.hostCertStateLabel(item.state);
    const expiry = document.createElement('span');
    expiry.className = 'ops-event-time';
    const expiryText = item.validBeforeMs !== undefined ? formatDate(item.validBeforeMs) : bilingual('长期有效', 'Long-lived');
    expiry.textContent = item.state === 'expired'
      ? bilingual(`已于 ${expiryText} 过期`, `Expired on ${expiryText}`)
      : bilingual(`到期 ${expiryText}${item.daysRemaining !== undefined ? `（剩余 ${item.daysRemaining} 天）` : ''}`, `Expires ${expiryText}${item.daysRemaining !== undefined ? ` (${item.daysRemaining} day${item.daysRemaining === 1 ? '' : 's'} left)` : ''}`);
    const meta = document.createElement('span');
    meta.className = 'ops-event-duration';
    meta.textContent = bilingual(`${item.keyType}${item.group ? ` · ${item.group}` : ''} · 观测 ${formatDate(item.observedAt)}`, `${item.keyType}${item.group ? ` · ${item.group}` : ''} · observed ${formatDate(item.observedAt)}`);
    entry.append(name, state, expiry, meta);
    return entry;
  }

  private renderCronTasks(tasks: OpsCronTaskState[]): void {
    this.cronCount.textContent = tasks.some((task) => task.lastStatus === 'failed') ? bilingual('存在失败任务', 'Tasks failing') : bilingual('4 个巡检任务', '4 scheduled checks');
    const fragment = document.createDocumentFragment();
    for (const task of tasks) fragment.append(this.renderCronTask(task));
    this.cronGrid.replaceChildren(fragment);
  }

  private renderCronTask(task: OpsCronTaskState): HTMLElement {
    const meta = CRON_TASK_META[task.task];
    const card = document.createElement('article');
    card.className = 'ops-cron-card';
    card.dataset.task = task.task;

    const head = document.createElement('div');
    head.className = 'ops-cron-head';
    const title = document.createElement('div');
    title.className = 'ops-cron-title';
    const label = document.createElement('strong');
    label.textContent = meta.label;
    const hint = document.createElement('small');
    hint.textContent = meta.hint;
    title.append(label, hint);
    head.append(title);
    const status = document.createElement('span');
    status.className = `ops-cron-status ${task.lastStatus === 'failed' ? 'is-failed' : task.lastStatus === 'ok' ? 'is-ok' : 'is-idle'}`;
    status.textContent = task.lastStatus === 'failed' ? bilingual('失败', 'Failed')
      : task.lastStatus === 'ok' ? bilingual('正常', 'OK') : bilingual('未运行', 'Not run');
    status.setAttribute('aria-label', bilingual(`最近状态：${status.textContent}`, `Last status: ${status.textContent}`));
    head.append(status);

    const body = document.createElement('p');
    body.className = 'ops-cron-body';
    const parts = [bilingual(`最近运行 ${task.lastRunAt === null ? '从未运行' : formatDate(task.lastRunAt)}`, `Last run ${task.lastRunAt === null ? 'never' : formatDate(task.lastRunAt)}`)];
    const counts = task.counts;
    if (counts?.offline !== undefined) {
      parts.push(bilingual(`当前离线 ${counts.offline} 台${counts.offlineCheckedAt !== undefined ? `（探测 ${formatHealthTime(counts.offlineCheckedAt)}）` : ''}`, `${counts.offline} offline now${counts.offlineCheckedAt !== undefined ? ` (probed ${formatHealthTime(counts.offlineCheckedAt)})` : ''}`));
    }
    if (counts?.certChecked !== undefined) {
      parts.push(bilingual(`检查 ${counts.certChecked} · 临期 ${counts.certExpiring} · 过期 ${counts.certExpired}`, `checked ${counts.certChecked} · expiring ${counts.certExpiring} · expired ${counts.certExpired}`));
    }
    if (counts?.hostCertChecked !== undefined && counts.hostCertChecked > 0) {
      parts.push(bilingual(`主机证书 临期 ${counts.hostCertExpiring ?? 0} · 过期 ${counts.hostCertExpired ?? 0}`, `host certs expiring ${counts.hostCertExpiring ?? 0} · expired ${counts.hostCertExpired ?? 0}`));
    }
    body.textContent = parts.join(' · ');

    card.append(head, body);
    return card;
  }

  private renderStorage(storage: OpsStorageSummary | undefined): void {
    if (!storage) {
      this.storageCount.textContent = '—';
      this.storageCount.classList.remove('is-warn');
      this.storageStats.replaceChildren();
      this.storageBuckets.replaceChildren();
      this.storageNote.textContent = bilingual('当前服务端未返回存储水位数据。', 'The server did not return storage usage data.');
      return;
    }
    const { d1, r2 } = storage;
    const warning = d1.warning || r2.warning;
    this.storageCount.textContent = bilingual(`${warning ? '接近配额' : '正常'} · ${storage.cached ? '缓存结果' : '刚刚采集'} · 缓存 ${Math.round(storage.cacheTtlMs / 1000)} 秒`, `${warning ? 'Approaching quota' : 'OK'} · ${storage.cached ? 'cached' : 'just measured'} · cache ${Math.round(storage.cacheTtlMs / 1000)}s`);
    this.storageCount.classList.toggle('is-warn', warning);
    const d1Prefix = d1.truncated ? '≥ ' : '≈ ';
    const r2Prefix = r2.truncated ? '≥ ' : '';
    const stats: Array<[string, string]> = [
      [bilingual('D1 估算用量', 'D1 estimated usage'), `${d1Prefix}${formatBytes(d1.estimatedBytes)}`],
      [bilingual('D1 配额占比', 'D1 quota share'), formatPercent(d1.ratio)],
      [bilingual('R2 合计用量', 'R2 total usage'), `${r2Prefix}${formatBytes(r2.bytes)}`],
      [bilingual('R2 配额占比', 'R2 quota share'), formatPercent(r2.ratio)],
      [bilingual('R2 对象数', 'R2 objects'), `${r2Prefix}${bilingual(`${r2.objects} 个`, `${r2.objects}`)}`],
      [bilingual('采集时间', 'Measured at'), formatDate(storage.measuredAt)],
    ];
    const statNodes = stats.map(([label, value]) => this.statCell(label, value));
    if (d1.warning) statNodes[1].classList.add('is-warn');
    if (r2.warning) statNodes[3].classList.add('is-warn');
    this.storageStats.replaceChildren(...statNodes);
    this.storageBuckets.replaceChildren(...r2.buckets.map((bucket) => this.renderStorageBucket(bucket)));
    const notes: string[] = [];
    if (warning) notes.push(bilingual(`存储用量已达配额的 ${formatPercent(storage.warningRatio)} 以上，建议尽快清理过期录制或旧备份。`, `Storage usage is at or above ${formatPercent(storage.warningRatio)} of quota; clean up expired recordings or old backups soon.`));
    notes.push(
      bilingual(`D1 为当前账号关键表有界行数估算（约 ${d1.rows} 行，按每行保守字节数推算${d1.truncated ? '，已达单表计数上限，显示为下界' : ''}），非物理库大小；`, `D1 is a bounded row-count estimate for this account's key tables (about ${d1.rows} rows, using conservative per-row bytes${d1.truncated ? '; the per-table cap was reached so this is a lower bound' : ''}), not the physical database size; `),
      bilingual('R2 为当前账号前缀有界分页计数，达到上限时以 ≥ 标注（至少）；', 'R2 is a bounded paginated count under this account prefix, marked with ≥ (at least) when the cap is reached; '),
      bilingual(`结果在 Worker 实例内缓存 ${Math.round(storage.cacheTtlMs / 1000)} 秒，多实例间不保证强一致。`, `Results are cached in a Worker instance for ${Math.round(storage.cacheTtlMs / 1000)}s and may not be strongly consistent across instances.`),
    );
    this.storageNote.textContent = notes.join('');
  }

  private renderStorageBucket(bucket: OpsStorageR2BucketUsage): HTMLElement {
    const meta = STORAGE_BUCKET_META[bucket.bucket];
    const card = document.createElement('article');
    card.className = 'ops-storage-card';
    card.dataset.bucket = bucket.bucket;
    if (bucket.truncated) card.classList.add('is-truncated');

    const head = document.createElement('div');
    head.className = 'ops-cron-head';
    const title = document.createElement('div');
    title.className = 'ops-cron-title';
    const label = document.createElement('strong');
    label.textContent = meta.label;
    const hint = document.createElement('small');
    hint.textContent = `${bucket.bucket} · ${meta.hint}`;
    title.append(label, hint);
    head.append(title);
    const status = document.createElement('span');
    if (!bucket.configured) {
      status.className = 'ops-cron-status is-idle';
      status.textContent = bilingual('未绑定', 'Not bound');
    } else if (bucket.unavailable) {
      status.className = 'ops-cron-status is-failed';
      status.textContent = bilingual('查询失败', 'Query failed');
    } else if (bucket.truncated) {
      status.className = 'ops-cron-status is-warn';
      status.textContent = bilingual('至少', 'At least');
    } else {
      status.className = 'ops-cron-status is-ok';
      status.textContent = bilingual('正常', 'OK');
    }
    status.setAttribute('aria-label', bilingual(`桶状态：${status.textContent}`, `Bucket status: ${status.textContent}`));
    head.append(status);

    const body = document.createElement('p');
    body.className = 'ops-cron-body';
    if (!bucket.configured) {
      body.textContent = bilingual('未绑定 R2 桶，未产生该桶用量。', 'No R2 bucket is bound, so it has no usage.');
    } else if (bucket.unavailable) {
      body.textContent = bilingual('R2 列表查询失败，暂无法统计该桶用量。', 'R2 listing failed, so usage for this bucket is unavailable.');
    } else {
      const prefix = bucket.truncated ? bilingual('至少 ', 'at least ') : '';
      body.textContent = bilingual(`${prefix}${bucket.objects} 个对象 · ${prefix}${formatBytes(bucket.bytes)}${bucket.truncated ? '（已达分页上限）' : ''}`, `${prefix}${bucket.objects} object${bucket.objects === 1 ? '' : 's'} · ${prefix}${formatBytes(bucket.bytes)}${bucket.truncated ? ' (page cap reached)' : ''}`);
    }
    card.append(head, body);
    return card;
  }

  private renderScheduledTasks(tasks: OpsScheduledTaskState[]): void {
    const jobTasks = tasks.filter((task) => task.jobId !== null);
    this.scheduledCount.textContent = tasks.length === 0
      ? bilingual('暂无定时任务', 'No scheduled tasks')
      : tasks.some((task) => task.lastStatus === 'failed' || task.lastStatus === 'refused')
        ? bilingual(`${jobTasks.length} 个任务 · 存在异常`, `${jobTasks.length} task${jobTasks.length === 1 ? '' : 's'} · issues found`)
        : bilingual(`${jobTasks.length} 个任务`, `${jobTasks.length} task${jobTasks.length === 1 ? '' : 's'}`);
    const fragment = document.createDocumentFragment();
    for (const task of tasks) {
      const card = document.createElement('article');
      card.className = 'ops-cron-card';
      card.dataset.task = task.task;
      const head = document.createElement('div');
      head.className = 'ops-cron-head';
      const title = document.createElement('div');
      title.className = 'ops-cron-title';
      const label = document.createElement('strong');
      label.textContent = task.name;
      const hint = document.createElement('small');
      hint.textContent = task.jobId === null ? bilingual('定时任务派发轮次', 'Scheduled task dispatch') : bilingual('定时任务', 'Scheduled task');
      title.append(label, hint);
      head.append(title);
      const status = document.createElement('span');
      const tone = task.lastStatus === 'failed' || task.lastStatus === 'refused'
        ? 'is-failed' : task.lastStatus === 'ok' ? 'is-ok' : 'is-idle';
      status.className = `ops-cron-status ${tone}`;
      status.textContent = task.lastStatus === 'failed' ? bilingual('失败', 'Failed')
        : task.lastStatus === 'refused' ? bilingual('已拒绝', 'Refused')
          : task.lastStatus === 'ok' ? bilingual('正常', 'OK')
            : task.lastStatus === 'skipped' ? bilingual('已跳过', 'Skipped')
              : task.lastStatus === 'missing' ? bilingual('已删除', 'Deleted') : bilingual('未运行', 'Not run');
      status.setAttribute('aria-label', bilingual(`最近状态：${status.textContent}`, `Last status: ${status.textContent}`));
      head.append(status);
      const body = document.createElement('p');
      body.className = 'ops-cron-body';
      body.textContent = bilingual(`最近运行 ${task.lastRunAt === null ? '从未运行' : formatDate(task.lastRunAt)}`, `Last run ${task.lastRunAt === null ? 'never' : formatDate(task.lastRunAt)}`);
      card.append(head, body);
      fragment.append(card);
    }
    this.scheduledGrid.replaceChildren(fragment);
  }
}
