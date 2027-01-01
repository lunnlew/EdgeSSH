import { bilingual } from '../../shared/i18n.ts';
import type {
  HostHealthDailyPoint, HostHealthRange, HostHealthSummary,
} from '../../../../src/shared/host-contracts';

/**
 * 主机健康历史图表的纯几何/格式化辅助（无 DOM 依赖，便于单测）。
 * 采用轻量 SVG：在线率柱状图 + 平均/P95 延迟折线图，避免引入图表库。
 */

export interface HealthChartSourcePoint {
  day: string;
  onlineRate: number | null;
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
}

export interface OnlineRateBar {
  x: number;
  y: number;
  width: number;
  height: number;
  value: number | null;
  day: string;
}

export interface LatencySeriesPoint {
  x: number;
  y: number;
  value: number;
  day: string;
}

export interface LatencyGridLine {
  y: number;
  value: number;
}

export interface HealthChartGeometry {
  width: number;
  height: number;
  plotLeft: number;
  plotRight: number;
  rateTop: number;
  rateBottom: number;
  latencyTop: number;
  latencyBottom: number;
  bars: OnlineRateBar[];
  avgPoints: LatencySeriesPoint[];
  p95Points: LatencySeriesPoint[];
  latencyMaxMs: number;
  latencyGrid: LatencyGridLine[];
  hasData: boolean;
}

const CHART_WIDTH = 480;
const PLOT_LEFT = 12;
const PLOT_RIGHT = 468;
const RATE_TOP = 14;
const RATE_BOTTOM = 74;
const LATENCY_TOP = 104;
const LATENCY_BOTTOM = 176;
const CHART_HEIGHT = 190;

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function healthChartGeometry(points: readonly HealthChartSourcePoint[]): HealthChartGeometry {
  const width = CHART_WIDTH;
  const plotLeft = PLOT_LEFT;
  const plotRight = PLOT_RIGHT;
  const plotWidth = plotRight - plotLeft;
  const rateHeight = RATE_BOTTOM - RATE_TOP;
  const latencyHeight = LATENCY_BOTTOM - LATENCY_TOP;
  const count = points.length;
  const slot = count > 0 ? plotWidth / count : plotWidth;
  const barWidth = count > 0 ? Math.max(2, Math.min(28, slot * 0.68)) : 0;
  const bars: OnlineRateBar[] = [];
  const avgPoints: LatencySeriesPoint[] = [];
  const p95Points: LatencySeriesPoint[] = [];
  let latencyMax = 0;
  for (const point of points) {
    const avg = finiteOrNull(point.avgLatencyMs);
    const p95 = finiteOrNull(point.p95LatencyMs);
    if (avg !== null) latencyMax = Math.max(latencyMax, avg);
    if (p95 !== null) latencyMax = Math.max(latencyMax, p95);
  }
  const latencyMaxMs = Math.max(100, Math.ceil((latencyMax || 100) / 100) * 100);
  for (let index = 0; index < count; index++) {
    const point = points[index];
    const centerX = plotLeft + slot * (index + 0.5);
    const rate = finiteOrNull(point.onlineRate);
    const clampedRate = rate === null ? null : Math.min(100, Math.max(0, rate));
    const barHeight = clampedRate === null ? 0 : (clampedRate / 100) * rateHeight;
    bars.push({
      x: round2(centerX - barWidth / 2),
      y: round2(RATE_BOTTOM - barHeight),
      width: round2(barWidth),
      height: round2(barHeight),
      value: clampedRate,
      day: point.day,
    });
    const avg = finiteOrNull(point.avgLatencyMs);
    if (avg !== null) {
      avgPoints.push({
        x: round2(centerX),
        y: round2(LATENCY_BOTTOM - (Math.min(avg, latencyMaxMs) / latencyMaxMs) * latencyHeight),
        value: avg,
        day: point.day,
      });
    }
    const p95 = finiteOrNull(point.p95LatencyMs);
    if (p95 !== null) {
      p95Points.push({
        x: round2(centerX),
        y: round2(LATENCY_BOTTOM - (Math.min(p95, latencyMaxMs) / latencyMaxMs) * latencyHeight),
        value: p95,
        day: point.day,
      });
    }
  }
  const latencyGrid: LatencyGridLine[] = [0, 0.5, 1].map((ratio) => ({
    y: round2(LATENCY_BOTTOM - ratio * latencyHeight),
    value: Math.round(latencyMaxMs * ratio),
  }));
  return {
    width,
    height: CHART_HEIGHT,
    plotLeft,
    plotRight,
    rateTop: RATE_TOP,
    rateBottom: RATE_BOTTOM,
    latencyTop: LATENCY_TOP,
    latencyBottom: LATENCY_BOTTOM,
    bars,
    avgPoints,
    p95Points,
    latencyMaxMs,
    latencyGrid,
    hasData: count > 0,
  };
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function polylinePoints(points: readonly LatencySeriesPoint[]): string {
  return points.map((point) => `${point.x},${point.y}`).join(' ');
}

function barTone(value: number | null): string {
  if (value === null) return 'health-rate-unknown';
  if (value >= 99) return 'health-rate-good';
  if (value >= 90) return 'health-rate-warn';
  return 'health-rate-bad';
}

/** 生成轻量 SVG 字符串；仅包含数值与日期键，所有文本均转义。 */
export function renderHealthChartSvg(geometry: HealthChartGeometry): string {
  if (!geometry.hasData) return '';
  const grid = geometry.latencyGrid.map((line) =>
    `<line x1="${geometry.plotLeft}" y1="${line.y}" x2="${geometry.plotRight}" y2="${line.y}" class="health-chart-grid"/>`
  ).join('');
  const bars = geometry.bars.map((bar) => {
    const title = bar.value === null
      ? bilingual(`${bar.day} 无已知采样`, `${bar.day} no known samples`)
      : bilingual(`${bar.day} 在线率 ${formatHealthRate(bar.value)}`, `${bar.day} uptime ${formatHealthRate(bar.value)}`);
    return `<rect x="${bar.x}" y="${bar.y}" width="${bar.width}" height="${bar.height}" rx="1.5" class="health-chart-bar ${barTone(bar.value)}"><title>${escapeAttribute(title)}</title></rect>`;
  }).join('');
  const avgLine = geometry.avgPoints.length
    ? `<polyline points="${polylinePoints(geometry.avgPoints)}" class="health-chart-line health-line-avg"/>`
    : '';
  const p95Line = geometry.p95Points.length
    ? `<polyline points="${polylinePoints(geometry.p95Points)}" class="health-chart-line health-line-p95"/>`
    : '';
  const avgDots = geometry.avgPoints.map((point) =>
    `<circle cx="${point.x}" cy="${point.y}" r="2.4" class="health-chart-dot health-dot-avg"><title>${escapeAttribute(bilingual(`${point.day} 平均 ${formatHealthLatency(point.value)}`, `${point.day} average ${formatHealthLatency(point.value)}`))}</title></circle>`
  ).join('');
  const p95Dots = geometry.p95Points.map((point) =>
    `<circle cx="${point.x}" cy="${point.y}" r="2" class="health-chart-dot health-dot-p95"><title>${escapeAttribute(`${point.day} P95 ${formatHealthLatency(point.value)}`)}</title></circle>`
  ).join('');
  const topLabel = bilingual(`<text x="${geometry.plotLeft}" y="${geometry.rateTop - 3}" class="health-chart-axis">在线率 100%</text>`, `<text x="${geometry.plotLeft}" y="${geometry.rateTop - 3}" class="health-chart-axis">Uptime 100%</text>`);
  const maxLabel = bilingual(`<text x="${geometry.plotRight}" y="${geometry.latencyTop - 4}" text-anchor="end" class="health-chart-axis">延迟上限 ${formatHealthLatency(geometry.latencyMaxMs)}</text>`, `<text x="${geometry.plotRight}" y="${geometry.latencyTop - 4}" text-anchor="end" class="health-chart-axis">Latency cap ${formatHealthLatency(geometry.latencyMaxMs)}</text>`);
  return bilingual(`<svg viewBox="0 0 ${geometry.width} ${geometry.height}" role="img" aria-label="主机在线率与延迟趋势" preserveAspectRatio="none">${topLabel}${maxLabel}${grid}${bars}${p95Line}${avgLine}${p95Dots}${avgDots}</svg>`, `<svg viewBox="0 0 ${geometry.width} ${geometry.height}" role="img" aria-label="Host uptime and latency trends" preserveAspectRatio="none">${topLabel}${maxLabel}${grid}${bars}${p95Line}${avgLine}${p95Dots}${avgDots}</svg>`);
}

export function formatHealthRate(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

export function formatHealthLatency(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)} s`;
  return `${Math.round(value)} ms`;
}

export function formatHealthDuration(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
  const seconds = Math.round(value / 1000);
  if (seconds < 60) return bilingual(`${Math.max(1, seconds)} 秒`, `${Math.max(1, seconds)}s`);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return bilingual(`${minutes} 分 ${seconds % 60} 秒`, `${minutes}m ${seconds % 60}s`);
  const hours = Math.floor(minutes / 60);
  return bilingual(`${hours} 小时 ${minutes % 60} 分`, `${hours}h ${minutes % 60}m`);
}

export function formatHealthTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '—';
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function healthRangeLabel(range: HostHealthRange): string {
  switch (range) {
    case '24h': return bilingual('24 小时', "24 hours");
    case '7d': return bilingual('7 天', "7 days");
    case '30d': return bilingual('30 天', "30 days");
    case '90d': return bilingual('90 天', "90 days");
  }
}

export function healthEventTypeLabel(type: 'offline' | 'recovered' | 'degraded' | 'degraded_recovered'): string {
  switch (type) {
    case 'offline': return bilingual('连续离线', "Consecutive offline");
    case 'recovered': return bilingual('恢复在线', "Back online");
    case 'degraded': return bilingual('在线率过低', "Low uptime");
    case 'degraded_recovered': return bilingual('在线率恢复', "Uptime recovered");
  }
}

export function summarizeHealthSummary(summary: HostHealthSummary): string {
  const parts = [
    bilingual(`在线率 ${formatHealthRate(summary.onlineRate)}`, `Uptime ${formatHealthRate(summary.onlineRate)}`),
    bilingual(`平均延迟 ${formatHealthLatency(summary.avgLatencyMs)}`, `Avg latency ${formatHealthLatency(summary.avgLatencyMs)}`),
    `P95 ${formatHealthLatency(summary.p95LatencyMs)}`,
    bilingual(`离线 ${summary.offlineEvents} 次 / ${formatHealthDuration(summary.offlineDurationMs)}`, `${summary.offlineEvents} offline event(s) / ${formatHealthDuration(summary.offlineDurationMs)}`),
  ];
  return parts.join(' · ');
}

export function dailyPointsToChartSource(points: readonly HostHealthDailyPoint[]): HealthChartSourcePoint[] {
  return points.map((point) => ({
    day: point.day,
    onlineRate: point.onlineRate,
    avgLatencyMs: point.avgLatencyMs,
    p95LatencyMs: point.p95LatencyMs,
  }));
}
