import type {
  HostHealthDailyPoint,
  HostHealthEventPoint,
  HostHealthHistory,
  HostHealthRange,
  HostHealthSummary,
  HostHealthWeeklyPoint,
  HostStatusScope,
} from '../shared/host-contracts.ts';

/**
 * 主机健康历史（N-6）纯领域逻辑：
 * - 采样状态机：连续离线计数、离线事件合并/关闭、阈值告警与冷却；
 * - 按天聚合：在线率、平均延迟、固定桶延迟直方图（用于近似 P50/P95）、离线事件与时长；
 * - 按周聚合与范围解析；
 * - 无 D1 / 网络 / DO 依赖，便于单测与 Worker/DO 复用。
 */

export const HOST_HEALTH_RANGES: readonly HostHealthRange[] = ['24h', '7d', '30d', '90d'];
export const DEFAULT_HOST_HEALTH_RANGE: HostHealthRange = '7d';
export const HOST_HEALTH_RANGE_DAYS: Record<HostHealthRange, number> = {
  '24h': 1,
  '7d': 7,
  '30d': 30,
  '90d': 90,
};

export const HOST_HEALTH_RETENTION_DEFAULT_DAYS = 90;
export const HOST_HEALTH_RETENTION_MIN_DAYS = 30;
export const HOST_HEALTH_RETENTION_MAX_DAYS = 90;

/** 延迟直方图桶上界（毫秒）；最后额外一个桶覆盖 > 10000 ms。 */
export const LATENCY_HISTOGRAM_BOUNDS_MS = [25, 50, 100, 200, 500, 1000, 2000, 5000, 10000] as const;
export const LATENCY_HISTOGRAM_BUCKETS = LATENCY_HISTOGRAM_BOUNDS_MS.length + 1;

export type HostHealthStatus = 'online' | 'offline' | 'unknown';

export interface HostHealthSample {
  hostId: string;
  accountId: string;
  sampledAt: number;
  status: HostHealthStatus;
  latencyMs?: number;
  detail?: string;
  scope?: HostStatusScope;
}

export interface HostHealthDailyDelta {
  samples: number;
  onlineSamples: number;
  offlineSamples: number;
  unknownSamples: number;
  latencyCount: number;
  latencySum: number;
  latencyMin: number | null;
  latencyMax: number | null;
  latencyHistogram: number[];
  offlineEvents: number;
  offlineMs: number;
}

export interface HostHealthDailyRecord extends HostHealthDailyDelta {
  hostId: string;
  accountId: string;
  day: string;
  updatedAt: number;
}

export interface HostHealthEventRecord {
  id: string;
  accountId: string;
  hostId: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  samples: number;
  detail?: string;
  scope?: HostStatusScope;
  updatedAt: number;
}

export interface HostHealthRuntimeState {
  status: HostHealthStatus;
  consecutiveOffline: number;
  offlineAlerted: boolean;
  degradedAlerted: boolean;
  lastDegradedAlertAt: number;
  lastCheckedAt: number;
  lastLatencyMs: number | null;
  lastDetail: string | null;
  openEventId: string | null;
  openEventStartedAt: number | null;
  openEventLastAt: number | null;
  openEventSamples: number;
  openEventDetail: string | null;
  openEventScope: HostStatusScope | null;
  recentStatuses: HostHealthStatus[];
}

export interface HostHealthAlertConfig {
  offlineThreshold: number;
  onlineRateThreshold: number;
  rateWindow: number;
  rateMinSamples: number;
  cooldownMs: number;
}

export const DEFAULT_HOST_HEALTH_ALERT_CONFIG: HostHealthAlertConfig = {
  offlineThreshold: 3,
  onlineRateThreshold: 90,
  rateWindow: 12,
  rateMinSamples: 6,
  cooldownMs: 30 * 60_000,
};

export type HostHealthAlertType = 'offline' | 'recovered' | 'degraded' | 'degraded_recovered';

export interface HostHealthAlert {
  type: HostHealthAlertType;
  hostId: string;
  accountId: string;
  at: number;
  consecutiveOffline?: number;
  onlineRate?: number | null;
  threshold?: number;
}

export interface ApplyHealthSampleResult {
  state: HostHealthRuntimeState;
  day: string;
  delta: HostHealthDailyDelta;
  event: HostHealthEventRecord | null;
  alerts: HostHealthAlert[];
}

export interface HostHealthBuffer {
  daily: Record<string, HostHealthDailyRecord>;
  events: Record<string, HostHealthEventRecord>;
  hosts: Record<string, HostHealthRuntimeState>;
  lastFlushAt: number;
}

export interface HostHealthCleanupCounts {
  daily: number;
  events: number;
  state: number;
}

export interface HostHealthHistoryOptions {
  hostId: string;
  range: HostHealthRange;
  now: number;
  retentionDays: number;
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function emptyLatencyHistogram(): number[] {
  return new Array<number>(LATENCY_HISTOGRAM_BUCKETS).fill(0);
}

export function parseLatencyHistogram(value: unknown): number[] {
  const hist = emptyLatencyHistogram();
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return hist; }
  }
  if (!Array.isArray(parsed)) return hist;
  for (let index = 0; index < Math.min(hist.length, parsed.length); index++) {
    const count = Number(parsed[index]);
    if (Number.isFinite(count) && count > 0) hist[index] = Math.floor(count);
  }
  return hist;
}

export function latencyHistogramIndex(latencyMs: number): number {
  for (let index = 0; index < LATENCY_HISTOGRAM_BOUNDS_MS.length; index++) {
    if (latencyMs <= LATENCY_HISTOGRAM_BOUNDS_MS[index]) return index;
  }
  return LATENCY_HISTOGRAM_BOUNDS_MS.length;
}

export function emptyDailyDelta(): HostHealthDailyDelta {
  return {
    samples: 0,
    onlineSamples: 0,
    offlineSamples: 0,
    unknownSamples: 0,
    latencyCount: 0,
    latencySum: 0,
    latencyMin: null,
    latencyMax: null,
    latencyHistogram: emptyLatencyHistogram(),
    offlineEvents: 0,
    offlineMs: 0,
  };
}

export function mergeDailyDelta(target: HostHealthDailyDelta, delta: HostHealthDailyDelta): void {
  target.samples += delta.samples;
  target.onlineSamples += delta.onlineSamples;
  target.offlineSamples += delta.offlineSamples;
  target.unknownSamples += delta.unknownSamples;
  target.latencyCount += delta.latencyCount;
  target.latencySum += delta.latencySum;
  if (delta.latencyMin !== null) target.latencyMin = target.latencyMin === null ? delta.latencyMin : Math.min(target.latencyMin, delta.latencyMin);
  if (delta.latencyMax !== null) target.latencyMax = target.latencyMax === null ? delta.latencyMax : Math.max(target.latencyMax, delta.latencyMax);
  for (let index = 0; index < LATENCY_HISTOGRAM_BUCKETS; index++) {
    target.latencyHistogram[index] = (target.latencyHistogram[index] ?? 0) + (delta.latencyHistogram[index] ?? 0);
  }
  target.offlineEvents += delta.offlineEvents;
  target.offlineMs += delta.offlineMs;
}

function addLatency(delta: HostHealthDailyDelta, latencyMs: number): void {
  delta.latencyCount += 1;
  delta.latencySum += latencyMs;
  delta.latencyMin = delta.latencyMin === null ? latencyMs : Math.min(delta.latencyMin, latencyMs);
  delta.latencyMax = delta.latencyMax === null ? latencyMs : Math.max(delta.latencyMax, latencyMs);
  const bucket = latencyHistogramIndex(latencyMs);
  delta.latencyHistogram[bucket] = (delta.latencyHistogram[bucket] ?? 0) + 1;
}

export function emptyHostHealthState(): HostHealthRuntimeState {
  return {
    status: 'unknown',
    consecutiveOffline: 0,
    offlineAlerted: false,
    degradedAlerted: false,
    lastDegradedAlertAt: 0,
    lastCheckedAt: 0,
    lastLatencyMs: null,
    lastDetail: null,
    openEventId: null,
    openEventStartedAt: null,
    openEventLastAt: null,
    openEventSamples: 0,
    openEventDetail: null,
    openEventScope: null,
    recentStatuses: [],
  };
}

export function emptyHealthBuffer(): HostHealthBuffer {
  return { daily: {}, events: {}, hosts: {}, lastFlushAt: 0 };
}

export function dayKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

/** 返回 timestamp 所在 ISO 周的周一（UTC）日期键 YYYY-MM-DD。 */
export function weekStartKey(timestamp: number): string {
  const date = new Date(timestamp);
  const offset = (date.getUTCDay() + 6) % 7;
  return dayKey(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - offset));
}

export function addDaysToDayKey(day: string, days: number): string {
  const parsed = Date.parse(`${day}T00:00:00.000Z`);
  return dayKey(parsed + days * 86_400_000);
}

export function parseHostHealthRange(value: string | null | undefined): HostHealthRange | null {
  if (value === null || value === undefined || value.trim() === '') return DEFAULT_HOST_HEALTH_RANGE;
  const normalized = value.trim().toLowerCase();
  return (HOST_HEALTH_RANGES as readonly string[]).includes(normalized) ? normalized as HostHealthRange : null;
}

export function rangeFromTimestamp(now: number, range: HostHealthRange): number {
  return now - HOST_HEALTH_RANGE_DAYS[range] * 86_400_000;
}

export function clampRetentionDays(value: number): number {
  if (!Number.isFinite(value)) return HOST_HEALTH_RETENTION_DEFAULT_DAYS;
  return Math.min(HOST_HEALTH_RETENTION_MAX_DAYS, Math.max(HOST_HEALTH_RETENTION_MIN_DAYS, Math.floor(value)));
}

/** 在线率（百分比，0–100）；仅统计已知在线/离线采样，unknown 不计入分母。 */
export function onlineRate(onlineSamples: number, offlineSamples: number): number | null {
  const known = Math.max(0, onlineSamples) + Math.max(0, offlineSamples);
  if (known <= 0) return null;
  return round2((Math.max(0, onlineSamples) / known) * 100);
}

/** 精确最近秩分位（用于测试/小样本）；返回 null 表示空样本。 */
export function percentile(values: readonly number[], p: number): number | null {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const clamped = Math.min(100, Math.max(0, p));
  const rank = Math.max(1, Math.ceil((clamped / 100) * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)];
}

/** 从延迟直方图计算近似分位（最近秩落在桶内时返回该桶上界）。 */
export function histogramPercentile(histogram: readonly number[], p: number): number | null {
  let total = 0;
  for (const count of histogram) total += Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (total <= 0) return null;
  const clamped = Math.min(100, Math.max(0, p));
  const rank = Math.max(1, Math.ceil((clamped / 100) * total));
  let seen = 0;
  for (let index = 0; index < histogram.length; index++) {
    const count = Number.isFinite(histogram[index]) && histogram[index] > 0 ? Math.floor(histogram[index]) : 0;
    seen += count;
    if (seen >= rank) {
      return index < LATENCY_HISTOGRAM_BOUNDS_MS.length
        ? LATENCY_HISTOGRAM_BOUNDS_MS[index]
        : LATENCY_HISTOGRAM_BOUNDS_MS[LATENCY_HISTOGRAM_BOUNDS_MS.length - 1];
    }
  }
  return LATENCY_HISTOGRAM_BOUNDS_MS[LATENCY_HISTOGRAM_BOUNDS_MS.length - 1];
}

function latencyStats(histogram: readonly number[], latencyCount: number, latencySum: number): {
  avgLatencyMs: number | null; p50LatencyMs: number | null; p95LatencyMs: number | null;
} {
  return {
    avgLatencyMs: latencyCount > 0 ? round1(latencySum / latencyCount) : null,
    p50LatencyMs: histogramPercentile(histogram, 50),
    p95LatencyMs: histogramPercentile(histogram, 95),
  };
}

/**
 * 应用一次采样：更新连续离线计数、合并/关闭离线事件、计算阈值告警。
 * 状态与输入均不修改原对象（返回新对象）。
 */
export function applyHealthSample(
  previous: HostHealthRuntimeState,
  sample: HostHealthSample,
  config: HostHealthAlertConfig = DEFAULT_HOST_HEALTH_ALERT_CONFIG,
): ApplyHealthSampleResult {
  const state: HostHealthRuntimeState = { ...previous, recentStatuses: [...previous.recentStatuses] };
  const delta = emptyDailyDelta();
  const alerts: HostHealthAlert[] = [];
  const day = dayKey(sample.sampledAt);
  const latency = typeof sample.latencyMs === 'number' && Number.isFinite(sample.latencyMs) && sample.latencyMs >= 0
    ? sample.latencyMs : undefined;
  let event: HostHealthEventRecord | null = null;
  delta.samples += 1;

  if (sample.status === 'online') {
    delta.onlineSamples += 1;
    if (latency !== undefined) addLatency(delta, latency);
    state.consecutiveOffline = 0;
    if (state.openEventId && state.openEventStartedAt !== null) {
      const endedAt = Math.max(state.openEventStartedAt, sample.sampledAt);
      if (state.openEventLastAt !== null) delta.offlineMs += Math.max(0, sample.sampledAt - state.openEventLastAt);
      event = {
        id: state.openEventId,
        accountId: sample.accountId,
        hostId: sample.hostId,
        startedAt: state.openEventStartedAt,
        endedAt,
        durationMs: endedAt - state.openEventStartedAt,
        samples: state.openEventSamples,
        ...(state.openEventDetail ? { detail: state.openEventDetail } : {}),
        ...(state.openEventScope ? { scope: state.openEventScope } : {}),
        updatedAt: sample.sampledAt,
      };
      state.openEventId = null;
      state.openEventStartedAt = null;
      state.openEventLastAt = null;
      state.openEventSamples = 0;
      state.openEventDetail = null;
      state.openEventScope = null;
    }
    if (state.offlineAlerted) {
      state.offlineAlerted = false;
      alerts.push({
        type: 'recovered', hostId: sample.hostId, accountId: sample.accountId, at: sample.sampledAt,
        consecutiveOffline: 0,
      });
    }
  } else if (sample.status === 'offline') {
    delta.offlineSamples += 1;
    state.consecutiveOffline += 1;
    if (!state.openEventId || state.openEventStartedAt === null) {
      const eventId = `${sample.hostId}:${sample.sampledAt}`;
      state.openEventId = eventId;
      state.openEventStartedAt = sample.sampledAt;
      state.openEventLastAt = sample.sampledAt;
      state.openEventSamples = 1;
      state.openEventDetail = sample.detail ?? null;
      state.openEventScope = sample.scope ?? null;
      delta.offlineEvents += 1;
      event = {
        id: eventId, accountId: sample.accountId, hostId: sample.hostId,
        startedAt: sample.sampledAt, endedAt: null, durationMs: 0, samples: 1,
        ...(sample.detail ? { detail: sample.detail } : {}),
        ...(sample.scope ? { scope: sample.scope } : {}),
        updatedAt: sample.sampledAt,
      };
    } else {
      const elapsed = state.openEventLastAt === null ? 0 : Math.max(0, sample.sampledAt - state.openEventLastAt);
      delta.offlineMs += elapsed;
      state.openEventLastAt = sample.sampledAt;
      state.openEventSamples += 1;
      if (!state.openEventDetail && sample.detail) state.openEventDetail = sample.detail;
      if (!state.openEventScope && sample.scope) state.openEventScope = sample.scope;
      event = {
        id: state.openEventId, accountId: sample.accountId, hostId: sample.hostId,
        startedAt: state.openEventStartedAt, endedAt: null,
        durationMs: Math.max(0, sample.sampledAt - state.openEventStartedAt),
        samples: state.openEventSamples,
        ...(state.openEventDetail ? { detail: state.openEventDetail } : {}),
        ...(state.openEventScope ? { scope: state.openEventScope } : {}),
        updatedAt: sample.sampledAt,
      };
    }
    if (!state.offlineAlerted && state.consecutiveOffline >= config.offlineThreshold) {
      state.offlineAlerted = true;
      alerts.push({
        type: 'offline', hostId: sample.hostId, accountId: sample.accountId, at: sample.sampledAt,
        consecutiveOffline: state.consecutiveOffline, threshold: config.offlineThreshold,
      });
    }
  } else {
    delta.unknownSamples += 1;
  }

  state.recentStatuses.push(sample.status);
  if (state.recentStatuses.length > config.rateWindow) {
    state.recentStatuses.splice(0, state.recentStatuses.length - config.rateWindow);
  }
  if (sample.status !== 'unknown') {
    const known = state.recentStatuses.filter((status) => status !== 'unknown');
    const onlineCount = known.filter((status) => status === 'online').length;
    const rate = known.length ? (onlineCount / known.length) * 100 : null;
    const degraded = rate !== null && known.length >= config.rateMinSamples && rate < config.onlineRateThreshold;
    if (degraded) {
      if (!state.degradedAlerted && sample.sampledAt - state.lastDegradedAlertAt >= config.cooldownMs) {
        state.degradedAlerted = true;
        state.lastDegradedAlertAt = sample.sampledAt;
        alerts.push({
          type: 'degraded', hostId: sample.hostId, accountId: sample.accountId, at: sample.sampledAt,
          onlineRate: round2(rate), threshold: config.onlineRateThreshold,
        });
      }
    } else if (state.degradedAlerted && rate !== null && rate >= config.onlineRateThreshold) {
      state.degradedAlerted = false;
      alerts.push({
        type: 'degraded_recovered', hostId: sample.hostId, accountId: sample.accountId, at: sample.sampledAt,
        onlineRate: round2(rate), threshold: config.onlineRateThreshold,
      });
    }
  }

  state.status = sample.status;
  state.lastCheckedAt = Math.max(state.lastCheckedAt, sample.sampledAt);
  state.lastLatencyMs = latency ?? null;
  state.lastDetail = sample.detail ?? null;
  return { state, day, delta, event, alerts };
}

export function dailyKey(hostId: string, day: string): string {
  return `${hostId}|${day}`;
}

/** 将一批采样合并进 DO/批量落库缓冲；已有主机状态可由调用方预先加载传入。 */
export function ingestSamplesIntoBuffer(
  buffer: HostHealthBuffer,
  samples: readonly HostHealthSample[],
  config: HostHealthAlertConfig = DEFAULT_HOST_HEALTH_ALERT_CONFIG,
  existingStates: ReadonlyMap<string, HostHealthRuntimeState> = new Map(),
): HostHealthAlert[] {
  const alerts: HostHealthAlert[] = [];
  for (const sample of samples) {
    const previous = buffer.hosts[sample.hostId] ?? existingStates.get(sample.hostId) ?? emptyHostHealthState();
    const result = applyHealthSample(previous, sample, config);
    buffer.hosts[sample.hostId] = result.state;
    const key = dailyKey(sample.hostId, result.day);
    const record = buffer.daily[key] ?? {
      hostId: sample.hostId,
      accountId: sample.accountId,
      day: result.day,
      updatedAt: sample.sampledAt,
      ...emptyDailyDelta(),
    };
    mergeDailyDelta(record, result.delta);
    record.updatedAt = Math.max(record.updatedAt, sample.sampledAt);
    buffer.daily[key] = record;
    if (result.event) buffer.events[result.event.id] = result.event;
    alerts.push(...result.alerts);
  }
  return alerts;
}

function dailyPointFromRecord(record: HostHealthDailyRecord): HostHealthDailyPoint {
  const stats = latencyStats(record.latencyHistogram, record.latencyCount, record.latencySum);
  return {
    day: record.day,
    samples: record.samples,
    onlineSamples: record.onlineSamples,
    offlineSamples: record.offlineSamples,
    unknownSamples: record.unknownSamples,
    onlineRate: onlineRate(record.onlineSamples, record.offlineSamples),
    avgLatencyMs: stats.avgLatencyMs,
    p50LatencyMs: stats.p50LatencyMs,
    p95LatencyMs: stats.p95LatencyMs,
    offlineEvents: record.offlineEvents,
    offlineDurationMs: record.offlineMs,
  };
}

function aggregateDailyRecords(records: readonly HostHealthDailyRecord[]): HostHealthDailyDelta {
  const total = emptyDailyDelta();
  for (const record of records) mergeDailyDelta(total, record);
  return total;
}

function pointFromDelta(delta: HostHealthDailyDelta): Omit<HostHealthDailyPoint, 'day'> {
  const stats = latencyStats(delta.latencyHistogram, delta.latencyCount, delta.latencySum);
  return {
    samples: delta.samples,
    onlineSamples: delta.onlineSamples,
    offlineSamples: delta.offlineSamples,
    unknownSamples: delta.unknownSamples,
    onlineRate: onlineRate(delta.onlineSamples, delta.offlineSamples),
    avgLatencyMs: stats.avgLatencyMs,
    p50LatencyMs: stats.p50LatencyMs,
    p95LatencyMs: stats.p95LatencyMs,
    offlineEvents: delta.offlineEvents,
    offlineDurationMs: delta.offlineMs,
  };
}

export function buildWeeklyPoints(records: readonly HostHealthDailyRecord[]): HostHealthWeeklyPoint[] {
  const groups = new Map<string, HostHealthDailyRecord[]>();
  for (const record of records) {
    const weekStart = weekStartKey(Date.parse(`${record.day}T00:00:00.000Z`));
    const group = groups.get(weekStart) ?? [];
    group.push(record);
    groups.set(weekStart, group);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([weekStart, group]) => ({
      weekStart,
      weekEnd: addDaysToDayKey(weekStart, 6),
      ...pointFromDelta(aggregateDailyRecords(group)),
    }));
}

function eventPoint(record: HostHealthEventRecord, now: number): HostHealthEventPoint {
  const ongoing = record.endedAt === null;
  const durationMs = ongoing
    ? Math.max(0, now - record.startedAt)
    : Math.max(0, record.endedAt! - record.startedAt);
  return {
    id: record.id,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    durationMs,
    ongoing,
    samples: record.samples,
    ...(record.detail ? { detail: record.detail } : {}),
    ...(record.scope ? { scope: record.scope } : {}),
  };
}

export function buildHostHealthHistory(
  records: readonly HostHealthDailyRecord[],
  events: readonly HostHealthEventRecord[],
  options: HostHealthHistoryOptions,
): HostHealthHistory {
  const sorted = [...records].sort((left, right) => left.day.localeCompare(right.day));
  const total = aggregateDailyRecords(sorted);
  const daily = sorted.map(dailyPointFromRecord);
  const weekly = buildWeeklyPoints(sorted);
  const from = rangeFromTimestamp(options.now, options.range);
  const visibleEvents = events
    .filter((event) => event.startedAt >= from || event.endedAt === null || event.endedAt >= from)
    .map((event) => eventPoint(event, options.now))
    .sort((left, right) => right.startedAt - left.startedAt);
  const summary: HostHealthSummary = {
    ...pointFromDelta(total),
    ongoingEvents: visibleEvents.filter((event) => event.ongoing).length,
  };
  return {
    hostId: options.hostId,
    range: options.range,
    from,
    to: options.now,
    retentionDays: options.retentionDays,
    summary,
    daily,
    weekly,
    events: visibleEvents,
  };
}
