import assert from 'node:assert/strict';
import { setLanguage } from '../frontend/src/shared/i18n.ts';
import { test } from 'node:test';
import {
  dailyPointsToChartSource, formatHealthDuration, formatHealthLatency, formatHealthRate,
  formatHealthTime, healthChartGeometry, healthEventTypeLabel, healthRangeLabel,
  renderHealthChartSvg, summarizeHealthSummary,
} from '../frontend/src/features/hosts/health-chart.ts';

setLanguage('zh-CN');

test('健康图表几何：在线率柱与平均/P95 延迟折线坐标', () => {
  const geometry = healthChartGeometry([
    { day: '2026-01-01', onlineRate: 100, avgLatencyMs: 20, p95LatencyMs: 80 },
    { day: '2026-01-02', onlineRate: 50, avgLatencyMs: 50, p95LatencyMs: 200 },
    { day: '2026-01-03', onlineRate: null, avgLatencyMs: null, p95LatencyMs: null },
  ]);
  assert.equal(geometry.hasData, true);
  assert.equal(geometry.bars.length, 3);
  assert.equal(geometry.bars[0].height, geometry.rateBottom - geometry.rateTop);
  assert.equal(geometry.bars[1].height, (geometry.rateBottom - geometry.rateTop) / 2);
  assert.equal(geometry.bars[2].value, null);
  assert.equal(geometry.bars[2].height, 0);
  assert.ok(geometry.bars[0].x < geometry.bars[1].x);
  assert.equal(geometry.avgPoints.length, 2);
  assert.equal(geometry.p95Points.length, 2);
  assert.equal(geometry.latencyMaxMs, 200);
  assert.equal(geometry.avgPoints[0].y, geometry.latencyBottom - (20 / 200) * (geometry.latencyBottom - geometry.latencyTop));
  assert.equal(geometry.p95Points[1].y, geometry.latencyTop);
  assert.deepEqual(geometry.latencyGrid.map((line) => line.value), [0, 100, 200]);

  const empty = healthChartGeometry([]);
  assert.equal(empty.hasData, false);
  assert.equal(empty.bars.length, 0);
  assert.equal(empty.latencyMaxMs, 100);
  assert.equal(renderHealthChartSvg(empty), '');
});

test('健康图表 SVG：生成轻量柱状/折线且不包含 NaN', () => {
  const geometry = healthChartGeometry([
    { day: '2026-01-01', onlineRate: 99.5, avgLatencyMs: 25, p95LatencyMs: 90 },
    { day: '2026-01-02', onlineRate: 80, avgLatencyMs: 120, p95LatencyMs: 400 },
    { day: '2026-01-03', onlineRate: 100, avgLatencyMs: 30, p95LatencyMs: 95 },
  ]);
  const svg = renderHealthChartSvg(geometry);
  assert.match(svg, /^<svg /);
  assert.match(svg, /class="health-chart-bar health-rate-good"/);
  assert.match(svg, /class="health-chart-bar health-rate-bad"/);
  assert.match(svg, /health-line-avg/);
  assert.match(svg, /health-line-p95/);
  assert.equal(svg.includes('NaN'), false);
  assert.equal(svg.includes('undefined'), false);
  assert.equal((svg.match(/<rect /g) ?? []).length, 3);
  assert.equal((svg.match(/<polyline /g) ?? []).length, 2);
});

test('健康图表格式化：在线率、延迟、时长、时间与范围标签', () => {
  assert.equal(formatHealthRate(99.25), '99.3%');
  assert.equal(formatHealthRate(100), '100%');
  assert.equal(formatHealthRate(null), '—');
  assert.equal(formatHealthLatency(42.6), '43 ms');
  assert.equal(formatHealthLatency(1500), '1.5 s');
  assert.equal(formatHealthLatency(12_000), '12 s');
  assert.equal(formatHealthLatency(null), '—');
  assert.equal(formatHealthDuration(0), '—');
  assert.equal(formatHealthDuration(45_000), '45 秒');
  assert.equal(formatHealthDuration(125_000), '2 分 5 秒');
  assert.equal(formatHealthDuration(3_900_000), '1 小时 5 分');
  assert.equal(formatHealthTime(0), '—');
  assert.match(formatHealthTime(Date.UTC(2026, 0, 2, 3, 4)), /^\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(healthRangeLabel('24h'), '24 小时');
  assert.equal(healthRangeLabel('7d'), '7 天');
  assert.equal(healthRangeLabel('30d'), '30 天');
  assert.equal(healthRangeLabel('90d'), '90 天');
  assert.equal(healthEventTypeLabel('offline'), '连续离线');
  assert.equal(healthEventTypeLabel('recovered'), '恢复在线');
  assert.equal(healthEventTypeLabel('degraded'), '在线率过低');
  assert.equal(healthEventTypeLabel('degraded_recovered'), '在线率恢复');
  const summary = summarizeHealthSummary({
    samples: 10, onlineSamples: 9, offlineSamples: 1, unknownSamples: 0, onlineRate: 90,
    avgLatencyMs: 42, p50LatencyMs: 30, p95LatencyMs: 120, offlineEvents: 1, offlineDurationMs: 60_000, ongoingEvents: 0,
  });
  assert.match(summary, /在线率 90%/);
  assert.match(summary, /平均延迟 42 ms/);
  assert.match(summary, /P95 120 ms/);
  assert.match(summary, /离线 1 次/);
  const source = dailyPointsToChartSource([{
    day: '2026-01-01', samples: 1, onlineSamples: 1, offlineSamples: 0, unknownSamples: 0, onlineRate: 100,
    avgLatencyMs: 10, p50LatencyMs: 10, p95LatencyMs: 10, offlineEvents: 0, offlineDurationMs: 0,
  }]);
  assert.deepEqual(source, [{ day: '2026-01-01', onlineRate: 100, avgLatencyMs: 10, p95LatencyMs: 10 }]);
});
