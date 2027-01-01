import type { HostHealthHistory, HostHealthRange } from '../../../../src/shared/host-contracts';
import { bilingual } from '../../shared/i18n.ts';
import { getHostHealth } from '../../shared/cloud-api';
import {
  dailyPointsToChartSource, formatHealthDuration, formatHealthLatency, formatHealthRate,
  formatHealthTime, healthChartGeometry, healthRangeLabel, renderHealthChartSvg,
} from './health-chart';

const RANGES: readonly HostHealthRange[] = ['24h', '7d', '30d', '90d'];

/**
 * 主机编辑/详情对话框内的健康历史面板：
 * 展示在线率柱状图、平均/P95 延迟折线、汇总指标与离线事件列表；仅使用轻量 SVG。
 */
export class HostHealthPanel {
  private readonly section: HTMLElement;
  private readonly chart: HTMLElement;
  private readonly summary: HTMLElement;
  private readonly events: HTMLElement;
  private readonly status: HTMLElement;
  private readonly buttons: HTMLButtonElement[];
  private hostId: string | null = null;
  private range: HostHealthRange = '7d';
  private requestId = 0;

  constructor(private readonly root: HTMLElement) {
    this.section = root.querySelector<HTMLElement>('#host-health-section')!;
    this.chart = root.querySelector<HTMLElement>('#host-health-chart')!;
    this.summary = root.querySelector<HTMLElement>('#host-health-summary')!;
    this.events = root.querySelector<HTMLElement>('#host-health-events')!;
    this.status = root.querySelector<HTMLElement>('#host-health-status')!;
    this.buttons = [...root.querySelectorAll<HTMLButtonElement>('[data-health-range]')];
    for (const button of this.buttons) {
      button.addEventListener('click', () => {
        const next = button.dataset.healthRange as HostHealthRange | undefined;
        if (!next || !RANGES.includes(next) || next === this.range) return;
        this.range = next;
        this.updateRangeButtons();
        void this.load();
      });
    }
  }

  reset(): void {
    this.hostId = null;
    this.requestId += 1;
    this.section.hidden = true;
    this.chart.replaceChildren();
    this.summary.replaceChildren();
    this.events.replaceChildren();
    this.setStatus(null);
  }

  open(hostId: string): void {
    this.hostId = hostId;
    this.range = '7d';
    this.section.hidden = false;
    this.updateRangeButtons();
    void this.load();
  }

  private updateRangeButtons(): void {
    for (const button of this.buttons) {
      const active = button.dataset.healthRange === this.range;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  private setStatus(message: string | null): void {
    this.status.hidden = !message;
    this.status.textContent = message ?? '';
  }

  private async load(): Promise<void> {
    const hostId = this.hostId;
    if (!hostId) return;
    const requestId = ++this.requestId;
    this.setStatus(bilingual('正在加载健康历史…', "Loading health history…"));
    try {
      const history = await getHostHealth(hostId, this.range);
      if (requestId !== this.requestId || hostId !== this.hostId) return;
      this.render(history);
      this.setStatus(null);
    } catch (error) {
      if (requestId !== this.requestId || hostId !== this.hostId) return;
      this.chart.replaceChildren();
      this.summary.replaceChildren();
      this.events.replaceChildren();
      this.setStatus(error instanceof Error && error.message ? error.message : bilingual('健康历史加载失败，请稍后重试。', "Failed to load health history. Please try again later."));
    }
  }

  private render(history: HostHealthHistory): void {
    this.renderSummary(history);
    this.renderChart(history);
    this.renderEvents(history);
  }

  private renderSummary(history: HostHealthHistory): void {
    const { summary } = history;
    const items: Array<[string, string]> = [
      [bilingual('在线率', "Uptime"), formatHealthRate(summary.onlineRate)],
      [bilingual('平均延迟', "Average latency"), formatHealthLatency(summary.avgLatencyMs)],
      [bilingual('P95 延迟', "P95 latency"), formatHealthLatency(summary.p95LatencyMs)],
      [bilingual('离线事件', "Offline events"), bilingual(`${summary.offlineEvents} 次`, `${summary.offlineEvents} event${summary.offlineEvents === 1 ? '' : 's'}`)],
      [bilingual('离线时长', "Offline duration"), formatHealthDuration(summary.offlineDurationMs)],
      [bilingual('采样数', "Samples"), String(summary.samples)],
    ];
    const fragment = document.createDocumentFragment();
    for (const [label, value] of items) {
      const cell = document.createElement('div');
      cell.className = 'host-health-stat';
      const valueNode = document.createElement('strong');
      valueNode.textContent = value;
      const labelNode = document.createElement('span');
      labelNode.textContent = label;
      cell.append(valueNode, labelNode);
      fragment.append(cell);
    }
    this.summary.replaceChildren(fragment);
  }

  private renderChart(history: HostHealthHistory): void {
    const geometry = healthChartGeometry(dailyPointsToChartSource(history.daily));
    if (!geometry.hasData) {
      const empty = document.createElement('p');
      empty.className = 'host-health-empty';
      empty.textContent = bilingual(`最近 ${healthRangeLabel(history.range)} 暂无健康采样数据。启用定时采样后，这里会按天展示在线率与延迟趋势。`, `No health samples in the last ${healthRangeLabel(history.range)}. Once scheduled sampling is enabled, daily uptime and latency trends appear here.`);
      this.chart.replaceChildren(empty);
      return;
    }
    this.chart.innerHTML = renderHealthChartSvg(geometry);
  }

  private renderEvents(history: HostHealthHistory): void {
    const fragment = document.createDocumentFragment();
    const heading = document.createElement('h4');
    heading.textContent = bilingual(`离线事件（${history.events.length}）`, `Offline events (${history.events.length})`);
    fragment.append(heading);
    if (!history.events.length) {
      const empty = document.createElement('p');
      empty.className = 'host-health-empty';
      empty.textContent = bilingual('所选范围内没有离线事件。', "No offline events in the selected range.");
      fragment.append(empty);
      this.events.replaceChildren(fragment);
      return;
    }
    const list = document.createElement('ul');
    list.className = 'host-health-event-list';
    for (const event of history.events.slice(0, 20)) {
      const item = document.createElement('li');
      item.className = event.ongoing ? 'is-ongoing' : '';
      const time = document.createElement('span');
      time.className = 'host-health-event-time';
      time.textContent = `${formatHealthTime(event.startedAt)}${event.ongoing ? bilingual(' 至今', ' – now') : ` → ${formatHealthTime(event.endedAt ?? event.startedAt)}`}`;
      const duration = document.createElement('span');
      duration.className = 'host-health-event-duration';
      duration.textContent = bilingual(`${event.ongoing ? '进行中 · ' : ''}${formatHealthDuration(event.durationMs)} · ${event.samples} 次采样`, `${event.ongoing ? 'Ongoing · ' : ''}${formatHealthDuration(event.durationMs)} · ${event.samples} sample(s)`);
      item.append(time, duration);
      if (event.detail) {
        const detail = document.createElement('span');
        detail.className = 'host-health-event-detail';
        detail.textContent = event.detail;
        item.append(detail);
      }
      list.append(item);
    }
    fragment.append(list);
    this.events.replaceChildren(fragment);
  }
}
