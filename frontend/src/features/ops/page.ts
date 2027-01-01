import './page.css';
import {
  getOpsStatus, type OpsCertificateSummary, type OpsCronTaskState,
  type OpsHostCertificateItem, type OpsHostCertificateSummary, type OpsHostStatus,
  type OpsOfflineEvent, type OpsScheduledTaskState, type OpsStatusResponse,
  type OpsStorageR2BucketUsage, type OpsStorageSummary,
} from '../../shared/cloud-api';
import { formatHealthDuration, formatHealthRate, formatHealthTime } from '../hosts/health-chart';
import { alertChannelsApi } from '../alert-channels/api';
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
  offline: { label: '主机离线探测', hint: 'TCP 端口探测离线主机' },
  cert: { label: '证书临期检查', hint: '主机与跳板机证书有效期' },
  anomaly: { label: '登录异常汇总', hint: '限流窗口与登录事件聚合' },
  cleanup: { label: '过期记录清理', hint: '清理过期限流 / 审计 / 状态记录' },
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
  RECORDINGS: { label: '会话录制', hint: 'RECORDINGS 桶 · 当前账号录制分片' },
  BACKUPS: { label: '云端备份', hint: 'BACKUPS 桶 · 当前账号加密快照' },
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
    this.setStatus('登录状态已失效，请重新登录。');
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
        this.get('#ops-alert-channels').textContent = '告警渠道面板加载失败。';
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
    this.setStatus('正在加载运维状态…');
    try {
      const status = await getOpsStatus();
      if (token !== this.loadToken || this.root.hidden) return;
      this.render(status);
      this.setStatus('');
    } catch (error) {
      if (token !== this.loadToken) return;
      this.banner.hidden = true;
      this.setStatus(error instanceof Error && error.message ? error.message : '运维状态加载失败，请稍后重试。');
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
    if (!status.hostHealthEnabled) parts.push('主机健康巡检未开启（HOST_HEALTH_ENABLED），在线率与离线事件可能缺失。');
    if (!status.cronEnabled) parts.push('定时巡检未开启（CRON_ENABLED），巡检任务状态与证书汇总可能不是最新。');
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
    this.healthCount.textContent = `${hosts.length} 台主机`;
    const offlineNow = hosts.filter((host) => host.status === 'offline').length;
    const rated = hosts.map((host) => host.onlineRate).filter((rate): rate is number => rate !== null);
    const average = rated.length
      ? Math.round(rated.reduce((sum, rate) => sum + rate, 0) / rated.length * 10) / 10
      : null;
    const events = hosts.reduce((sum, host) => sum + host.offlineEvents, 0);
    const stats = [
      ['主机总数', String(hosts.length)],
      ['当前离线', String(offlineNow)],
      ['7 天平均在线率', average === null ? '—' : formatHealthRate(average)],
      ['7 天离线事件', String(events)],
    ];
    this.healthStats.replaceChildren(...stats.map(([label, value]) => this.statCell(label, value)));

    const fragment = document.createDocumentFragment();
    if (hosts.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'ops-empty';
      empty.textContent = '暂无主机，请先在总览添加主机。';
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
    status.textContent = host.status === 'online' ? '在线'
      : host.status === 'offline' ? '离线' : '未知';
    status.setAttribute('aria-label', `健康状态：${status.textContent}`);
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
    rateLabel.textContent = host.onlineRate === null ? '在线率 —' : `在线率 ${formatHealthRate(host.onlineRate)}`;
    rate.append(track, rateLabel);

    const meta = document.createElement('p');
    meta.className = 'ops-host-meta';
    meta.textContent = `${host.samples} 次采样 · 离线事件 ${host.offlineEvents} 次 · 离线时长 ${formatHealthDuration(host.offlineDurationMs)} · 最近探测 ${formatHealthTime(host.lastCheckedAt)}`;

    card.append(head, rate, meta);
    return card;
  }

  private renderEvents(events: OpsOfflineEvent[]): void {
    this.eventsCount.textContent = `最近 7 天 ${events.length} 起`;
    const fragment = document.createDocumentFragment();
    if (events.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'ops-empty';
      empty.textContent = '最近 7 天没有离线事件。启用健康巡检后，离线事件会在这里汇总。';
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
    time.textContent = `${formatHealthTime(event.startedAt)}${event.ongoing ? ' 至今' : ` → ${formatHealthTime(event.endedAt ?? event.startedAt)}`}`;
    item.append(time);
    const duration = document.createElement('span');
    duration.className = 'ops-event-duration';
    duration.textContent = `${event.ongoing ? '进行中 · ' : ''}${formatHealthDuration(event.durationMs)} · ${event.samples} 次采样`;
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
    this.certCount.textContent = `${certificates.flagged.length} 台主机需关注`;
    const stats: Array<[string, string]> = [
      ['检查主机', String(certificates.checked)],
      ['临期', String(certificates.expiring)],
      ['过期', String(certificates.expired)],
      ['无效', String(certificates.invalid)],
    ];
    this.certStats.replaceChildren(...stats.map(([label, value]) => this.statCell(label, value)));
    this.certFlagged.textContent = certificates.flagged.length
      ? `临期 / 过期证书主机：${certificates.flagged.map((host) => host.name).join('、')}`
      : '没有临期或过期证书。';
    this.renderHostCertificates(certificates.hostCertificates);
  }

  private hostCertStateLabel(state: OpsHostCertificateItem['state']): string {
    switch (state) {
      case 'valid': return '有效';
      case 'expiring': return '临期';
      case 'expired': return '已过期';
      case 'not-yet-valid': return '未生效';
      default: return '无效';
    }
  }

  private renderHostCertificates(hostCertificates: OpsHostCertificateSummary | undefined): void {
    const summary = hostCertificates ?? { checked: 0, expiring: 0, expired: 0, items: [] };
    const items = summary.items ?? [];
    this.hostCertCount.textContent = summary.checked === 0
      ? '尚未观测到主机证书'
      : `${summary.checked} 项观测 · ${summary.expiring + summary.expired} 项需关注`;
    const stats: Array<[string, string]> = [
      ['主机证书检查', String(summary.checked)],
      ['主机证书临期', String(summary.expiring)],
      ['主机证书过期', String(summary.expired)],
    ];
    this.hostCertStats.replaceChildren(...stats.map(([label, value]) => this.statCell(label, value)));
    const fragment = document.createDocumentFragment();
    if (items.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'ops-empty';
      empty.textContent = '尚未采集到主机证书。主机配置 CA 公钥并成功连接后会在这里显示证书到期信息。';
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
    const expiryText = item.validBeforeMs !== undefined ? formatDate(item.validBeforeMs) : '长期有效';
    expiry.textContent = item.state === 'expired'
      ? `已于 ${expiryText} 过期`
      : `到期 ${expiryText}${item.daysRemaining !== undefined ? `（剩余 ${item.daysRemaining} 天）` : ''}`;
    const meta = document.createElement('span');
    meta.className = 'ops-event-duration';
    meta.textContent = `${item.keyType}${item.group ? ` · ${item.group}` : ''} · 观测 ${formatDate(item.observedAt)}`;
    entry.append(name, state, expiry, meta);
    return entry;
  }

  private renderCronTasks(tasks: OpsCronTaskState[]): void {
    this.cronCount.textContent = tasks.some((task) => task.lastStatus === 'failed') ? '存在失败任务' : '4 个巡检任务';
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
    status.textContent = task.lastStatus === 'failed' ? '失败'
      : task.lastStatus === 'ok' ? '正常' : '未运行';
    status.setAttribute('aria-label', `最近状态：${status.textContent}`);
    head.append(status);

    const body = document.createElement('p');
    body.className = 'ops-cron-body';
    const parts = [`最近运行 ${task.lastRunAt === null ? '从未运行' : formatDate(task.lastRunAt)}`];
    const counts = task.counts;
    if (counts?.offline !== undefined) {
      parts.push(`当前离线 ${counts.offline} 台${counts.offlineCheckedAt !== undefined ? `（探测 ${formatHealthTime(counts.offlineCheckedAt)}）` : ''}`);
    }
    if (counts?.certChecked !== undefined) {
      parts.push(`检查 ${counts.certChecked} · 临期 ${counts.certExpiring} · 过期 ${counts.certExpired}`);
    }
    if (counts?.hostCertChecked !== undefined && counts.hostCertChecked > 0) {
      parts.push(`主机证书 临期 ${counts.hostCertExpiring ?? 0} · 过期 ${counts.hostCertExpired ?? 0}`);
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
      this.storageNote.textContent = '当前服务端未返回存储水位数据。';
      return;
    }
    const { d1, r2 } = storage;
    const warning = d1.warning || r2.warning;
    this.storageCount.textContent = `${warning ? '接近配额' : '正常'} · ${storage.cached ? '缓存结果' : '刚刚采集'} · 缓存 ${Math.round(storage.cacheTtlMs / 1000)} 秒`;
    this.storageCount.classList.toggle('is-warn', warning);
    const d1Prefix = d1.truncated ? '≥ ' : '≈ ';
    const r2Prefix = r2.truncated ? '≥ ' : '';
    const stats: Array<[string, string]> = [
      ['D1 估算用量', `${d1Prefix}${formatBytes(d1.estimatedBytes)}`],
      ['D1 配额占比', formatPercent(d1.ratio)],
      ['R2 合计用量', `${r2Prefix}${formatBytes(r2.bytes)}`],
      ['R2 配额占比', formatPercent(r2.ratio)],
      ['R2 对象数', `${r2Prefix}${r2.objects} 个`],
      ['采集时间', formatDate(storage.measuredAt)],
    ];
    const statNodes = stats.map(([label, value]) => this.statCell(label, value));
    if (d1.warning) statNodes[1].classList.add('is-warn');
    if (r2.warning) statNodes[3].classList.add('is-warn');
    this.storageStats.replaceChildren(...statNodes);
    this.storageBuckets.replaceChildren(...r2.buckets.map((bucket) => this.renderStorageBucket(bucket)));
    const notes: string[] = [];
    if (warning) notes.push(`存储用量已达配额的 ${formatPercent(storage.warningRatio)} 以上，建议尽快清理过期录制或旧备份。`);
    notes.push(
      `D1 为当前账号关键表有界行数估算（约 ${d1.rows} 行，按每行保守字节数推算${d1.truncated ? '，已达单表计数上限，显示为下界' : ''}），非物理库大小；`,
      'R2 为当前账号前缀有界分页计数，达到上限时以 ≥ 标注（至少）；',
      `结果在 Worker 实例内缓存 ${Math.round(storage.cacheTtlMs / 1000)} 秒，多实例间不保证强一致。`,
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
      status.textContent = '未绑定';
    } else if (bucket.unavailable) {
      status.className = 'ops-cron-status is-failed';
      status.textContent = '查询失败';
    } else if (bucket.truncated) {
      status.className = 'ops-cron-status is-warn';
      status.textContent = '至少';
    } else {
      status.className = 'ops-cron-status is-ok';
      status.textContent = '正常';
    }
    status.setAttribute('aria-label', `桶状态：${status.textContent}`);
    head.append(status);

    const body = document.createElement('p');
    body.className = 'ops-cron-body';
    if (!bucket.configured) {
      body.textContent = '未绑定 R2 桶，未产生该桶用量。';
    } else if (bucket.unavailable) {
      body.textContent = 'R2 列表查询失败，暂无法统计该桶用量。';
    } else {
      const prefix = bucket.truncated ? '至少 ' : '';
      body.textContent = `${prefix}${bucket.objects} 个对象 · ${prefix}${formatBytes(bucket.bytes)}${bucket.truncated ? '（已达分页上限）' : ''}`;
    }
    card.append(head, body);
    return card;
  }

  private renderScheduledTasks(tasks: OpsScheduledTaskState[]): void {
    const jobTasks = tasks.filter((task) => task.jobId !== null);
    this.scheduledCount.textContent = tasks.length === 0
      ? '暂无定时任务'
      : tasks.some((task) => task.lastStatus === 'failed' || task.lastStatus === 'refused')
        ? `${jobTasks.length} 个任务 · 存在异常`
        : `${jobTasks.length} 个任务`;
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
      hint.textContent = task.jobId === null ? '定时任务派发轮次' : '定时任务';
      title.append(label, hint);
      head.append(title);
      const status = document.createElement('span');
      const tone = task.lastStatus === 'failed' || task.lastStatus === 'refused'
        ? 'is-failed' : task.lastStatus === 'ok' ? 'is-ok' : 'is-idle';
      status.className = `ops-cron-status ${tone}`;
      status.textContent = task.lastStatus === 'failed' ? '失败'
        : task.lastStatus === 'refused' ? '已拒绝'
          : task.lastStatus === 'ok' ? '正常'
            : task.lastStatus === 'skipped' ? '已跳过'
              : task.lastStatus === 'missing' ? '已删除' : '未运行';
      status.setAttribute('aria-label', `最近状态：${status.textContent}`);
      head.append(status);
      const body = document.createElement('p');
      body.className = 'ops-cron-body';
      body.textContent = `最近运行 ${task.lastRunAt === null ? '从未运行' : formatDate(task.lastRunAt)}`;
      card.append(head, body);
      fragment.append(card);
    }
    this.scheduledGrid.replaceChildren(fragment);
  }
}
