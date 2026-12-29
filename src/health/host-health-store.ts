import type { Env } from '../types.ts';
import type { HostHealthRange, HostStatusScope } from '../shared/host-contracts.ts';
import {
  buildHostHealthHistory, dayKey, emptyDailyDelta, emptyHealthBuffer, emptyHostHealthState,
  ingestSamplesIntoBuffer, mergeDailyDelta, parseLatencyHistogram, rangeFromTimestamp,
  type HostHealthAlert, type HostHealthAlertConfig, type HostHealthBuffer, type HostHealthCleanupCounts,
  type HostHealthDailyRecord, type HostHealthEventRecord, type HostHealthRuntimeState,
  type HostHealthSample, type HostHealthStatus,
} from './host-health.ts';

/**
 * 主机健康历史 D1 存储层：
 * - 批量落库（一次 D1 batch 写入当日聚合、离线事件与状态）；
 * - 历史查询：主机归属 + 按天聚合一次 JOIN 索引读，离线事件一次索引读；
 * - 有限保留期清理（每类有界删除 LIMIT 500）。
 */

interface DailyRow {
  host_id: string;
  account_id: string;
  day: string;
  samples: number;
  online_samples: number;
  offline_samples: number;
  unknown_samples: number;
  latency_count: number;
  latency_sum: number;
  latency_min: number | null;
  latency_max: number | null;
  latency_hist: string | null;
  offline_events: number;
  offline_ms: number;
  updated_at: number;
}

interface EventRow {
  id: string;
  account_id: string;
  host_id: string;
  started_at: number;
  ended_at: number | null;
  duration_ms: number;
  samples: number;
  detail: string | null;
  scope: string | null;
  updated_at: number;
}

interface StateRow {
  host_id: string;
  account_id: string;
  status: string;
  consecutive_offline: number;
  offline_alerted: number;
  degraded_alerted: number;
  last_degraded_alert_at: number;
  last_checked_at: number;
  last_latency_ms: number | null;
  last_detail: string | null;
  open_event_id: string | null;
  open_event_started_at: number | null;
  open_event_last_at: number | null;
  open_event_samples: number;
  open_event_detail: string | null;
  open_event_scope: string | null;
  recent_statuses: string | null;
  updated_at: number;
}

export interface HostHealthHistoryRow {
  matched_host_id: string;
  daily_host_id: string | null;
  day: string | null;
  account_id: string | null;
  samples: number | null;
  online_samples: number | null;
  offline_samples: number | null;
  unknown_samples: number | null;
  latency_count: number | null;
  latency_sum: number | null;
  latency_min: number | null;
  latency_max: number | null;
  latency_hist: string | null;
  offline_events: number | null;
  offline_ms: number | null;
  updated_at: number | null;
}

function asNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function parseStatus(value: unknown): HostHealthStatus {
  return value === 'online' || value === 'offline' || value === 'unknown' ? value : 'unknown';
}

function parseScope(value: unknown): HostStatusScope | null {
  return value === 'target' || value === 'gateway' || value === 'mesh' ? value : null;
}

function parseRecentStatuses(value: unknown): HostHealthStatus[] {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return []; }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.map(parseStatus).slice(-100);
}

function dailyRecordFromRow(row: DailyRow): HostHealthDailyRecord {
  return {
    hostId: row.host_id,
    accountId: row.account_id,
    day: row.day,
    updatedAt: asNumber(row.updated_at),
    samples: asNumber(row.samples),
    onlineSamples: asNumber(row.online_samples),
    offlineSamples: asNumber(row.offline_samples),
    unknownSamples: asNumber(row.unknown_samples),
    latencyCount: asNumber(row.latency_count),
    latencySum: asNumber(row.latency_sum),
    latencyMin: asNullableNumber(row.latency_min),
    latencyMax: asNullableNumber(row.latency_max),
    latencyHistogram: parseLatencyHistogram(row.latency_hist),
    offlineEvents: asNumber(row.offline_events),
    offlineMs: asNumber(row.offline_ms),
  };
}

function eventRecordFromRow(row: EventRow): HostHealthEventRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    hostId: row.host_id,
    startedAt: asNumber(row.started_at),
    endedAt: asNullableNumber(row.ended_at),
    durationMs: asNumber(row.duration_ms),
    samples: asNumber(row.samples),
    updatedAt: asNumber(row.updated_at),
    ...(row.detail ? { detail: row.detail } : {}),
    ...(parseScope(row.scope) ? { scope: parseScope(row.scope)! } : {}),
  };
}

function stateFromRow(row: StateRow): HostHealthRuntimeState {
  return {
    status: parseStatus(row.status),
    consecutiveOffline: asNumber(row.consecutive_offline),
    offlineAlerted: Boolean(asNumber(row.offline_alerted)),
    degradedAlerted: Boolean(asNumber(row.degraded_alerted)),
    lastDegradedAlertAt: asNumber(row.last_degraded_alert_at),
    lastCheckedAt: asNumber(row.last_checked_at),
    lastLatencyMs: asNullableNumber(row.last_latency_ms),
    lastDetail: asString(row.last_detail),
    openEventId: asString(row.open_event_id),
    openEventStartedAt: asNullableNumber(row.open_event_started_at),
    openEventLastAt: asNullableNumber(row.open_event_last_at),
    openEventSamples: asNumber(row.open_event_samples),
    openEventDetail: asString(row.open_event_detail),
    openEventScope: parseScope(row.open_event_scope),
    recentStatuses: parseRecentStatuses(row.recent_statuses),
  };
}

async function runStatements(env: Pick<Env, 'DB'>, statements: D1PreparedStatement[]): Promise<void> {
  if (!statements.length) return;
  const batch = (env.DB as { batch?: (items: D1PreparedStatement[]) => Promise<unknown> }).batch;
  if (typeof batch === 'function') {
    await batch.call(env.DB, statements);
    return;
  }
  for (const statement of statements) await statement.run();
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

export async function loadHostHealthStates(
  env: Pick<Env, 'DB'>, hostIds: readonly string[],
): Promise<Map<string, HostHealthRuntimeState>> {
  const states = new Map<string, HostHealthRuntimeState>();
  const unique = [...new Set(hostIds.filter(Boolean))];
  for (const chunk of chunks(unique, 90)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = (await env.DB.prepare(
      `SELECT host_id, account_id, status, consecutive_offline, offline_alerted, degraded_alerted,
         last_degraded_alert_at, last_checked_at, last_latency_ms, last_detail,
         open_event_id, open_event_started_at, open_event_last_at, open_event_samples,
         open_event_detail, open_event_scope, recent_statuses, updated_at
       FROM host_health_state WHERE host_id IN (${placeholders})`,
    ).bind(...chunk).all<StateRow>()).results;
    for (const row of rows) states.set(row.host_id, stateFromRow(row));
  }
  return states;
}

async function loadExistingDailyRecords(
  env: Pick<Env, 'DB'>, records: readonly HostHealthDailyRecord[],
): Promise<Map<string, HostHealthDailyRecord>> {
  const existing = new Map<string, HostHealthDailyRecord>();
  for (const chunk of chunks(records, 30)) {
    const conditions = chunk.map(() => '(host_id = ? AND day = ?)').join(' OR ');
    const binds = chunk.flatMap((record) => [record.hostId, record.day]);
    const rows = (await env.DB.prepare(
      `SELECT host_id, account_id, day, samples, online_samples, offline_samples, unknown_samples,
         latency_count, latency_sum, latency_min, latency_max, latency_hist,
         offline_events, offline_ms, updated_at
       FROM host_health_daily WHERE ${conditions}`,
    ).bind(...binds).all<DailyRow>()).results;
    for (const row of rows) existing.set(`${row.host_id}|${row.day}`, dailyRecordFromRow(row));
  }
  return existing;
}

/**
 * 将缓冲中的按天聚合、离线事件与主机状态一次性批量写入 D1。
 * 落库成功后清空缓冲的 daily/events 并推进 lastFlushAt；主机运行状态保留供后续采样合并。
 */
export async function flushHealthBuffer(
  env: Pick<Env, 'DB'>, buffer: HostHealthBuffer, now: number,
  accountIds?: ReadonlyMap<string, string>,
): Promise<{ dailyRows: number; eventRows: number; stateRows: number }> {
  const dailyRecords = Object.values(buffer.daily);
  const eventRecords = Object.values(buffer.events);
  const stateEntries = Object.entries(buffer.hosts);
  if (!dailyRecords.length && !eventRecords.length && !stateEntries.length) {
    buffer.lastFlushAt = now;
    return { dailyRows: 0, eventRows: 0, stateRows: 0 };
  }
  const existingRecords = await loadExistingDailyRecords(env, dailyRecords);
  const statements: D1PreparedStatement[] = [];
  for (const record of dailyRecords) {
    const existing = existingRecords.get(`${record.hostId}|${record.day}`);
    const merged: HostHealthDailyRecord = existing
      ? {
        ...existing,
        latencyHistogram: [...existing.latencyHistogram],
        hostId: record.hostId,
        accountId: record.accountId,
        day: record.day,
      }
      : record;
    if (existing) mergeDailyDelta(merged, record);
    statements.push(env.DB.prepare(
      `INSERT INTO host_health_daily
         (host_id, account_id, day, samples, online_samples, offline_samples, unknown_samples,
          latency_count, latency_sum, latency_min, latency_max, latency_hist,
          offline_events, offline_ms, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(host_id, day) DO UPDATE SET
         account_id = excluded.account_id,
         samples = excluded.samples,
         online_samples = excluded.online_samples,
         offline_samples = excluded.offline_samples,
         unknown_samples = excluded.unknown_samples,
         latency_count = excluded.latency_count,
         latency_sum = excluded.latency_sum,
         latency_min = excluded.latency_min,
         latency_max = excluded.latency_max,
         latency_hist = excluded.latency_hist,
         offline_events = excluded.offline_events,
         offline_ms = excluded.offline_ms,
         updated_at = excluded.updated_at`,
    ).bind(
      merged.hostId, merged.accountId, merged.day, merged.samples, merged.onlineSamples,
      merged.offlineSamples, merged.unknownSamples, merged.latencyCount, merged.latencySum,
      merged.latencyMin, merged.latencyMax, JSON.stringify(merged.latencyHistogram),
      merged.offlineEvents, merged.offlineMs, now,
    ));
  }
  for (const event of eventRecords) {
    statements.push(env.DB.prepare(
      `INSERT INTO host_health_events
         (id, account_id, host_id, started_at, ended_at, duration_ms, samples, detail, scope, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         ended_at = excluded.ended_at,
         duration_ms = excluded.duration_ms,
         samples = excluded.samples,
         detail = excluded.detail,
         scope = excluded.scope,
         updated_at = excluded.updated_at`,
    ).bind(
      event.id, event.accountId, event.hostId, event.startedAt, event.endedAt, event.durationMs,
      event.samples, event.detail ?? null, event.scope ?? null, now,
    ));
  }
  for (const [hostId, state] of stateEntries) {
    const accountId = accountIds?.get(hostId)
      ?? dailyRecords.find((record) => record.hostId === hostId)?.accountId
      ?? eventRecords.find((event) => event.hostId === hostId)?.accountId
      ?? (state as HostHealthRuntimeState & { accountId?: string }).accountId
      ?? '';
    if (!accountId) continue;
    statements.push(env.DB.prepare(
      `INSERT INTO host_health_state
         (host_id, account_id, status, consecutive_offline, offline_alerted, degraded_alerted,
          last_degraded_alert_at, last_checked_at, last_latency_ms, last_detail,
          open_event_id, open_event_started_at, open_event_last_at, open_event_samples,
          open_event_detail, open_event_scope, recent_statuses, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(host_id) DO UPDATE SET
         account_id = excluded.account_id,
         status = excluded.status,
         consecutive_offline = excluded.consecutive_offline,
         offline_alerted = excluded.offline_alerted,
         degraded_alerted = excluded.degraded_alerted,
         last_degraded_alert_at = excluded.last_degraded_alert_at,
         last_checked_at = excluded.last_checked_at,
         last_latency_ms = excluded.last_latency_ms,
         last_detail = excluded.last_detail,
         open_event_id = excluded.open_event_id,
         open_event_started_at = excluded.open_event_started_at,
         open_event_last_at = excluded.open_event_last_at,
         open_event_samples = excluded.open_event_samples,
         open_event_detail = excluded.open_event_detail,
         open_event_scope = excluded.open_event_scope,
         recent_statuses = excluded.recent_statuses,
         updated_at = excluded.updated_at`,
    ).bind(
      hostId, accountId, state.status, state.consecutiveOffline, state.offlineAlerted ? 1 : 0,
      state.degradedAlerted ? 1 : 0, state.lastDegradedAlertAt, state.lastCheckedAt,
      state.lastLatencyMs, state.lastDetail, state.openEventId, state.openEventStartedAt,
      state.openEventLastAt, state.openEventSamples, state.openEventDetail,
      state.openEventScope, JSON.stringify(state.recentStatuses), now,
    ));
  }
  await runStatements(env, statements);
  buffer.daily = {};
  buffer.events = {};
  buffer.lastFlushAt = now;
  return { dailyRows: dailyRecords.length, eventRows: eventRecords.length, stateRows: stateEntries.length };
}

/** 无 DO 绑定（测试或兼容回退）时的直接聚合：一次读取状态、一次批量落库。 */
export async function ingestHealthSamplesDirect(
  env: Pick<Env, 'DB'>, samples: readonly HostHealthSample[], now: number,
  config: HostHealthAlertConfig,
): Promise<HostHealthAlert[]> {
  if (!samples.length) return [];
  const existingStates = await loadHostHealthStates(env, samples.map((sample) => sample.hostId));
  const buffer = emptyHealthBuffer();
  const alerts = ingestSamplesIntoBuffer(buffer, samples, config, existingStates);
  await flushHealthBuffer(env, buffer, now);
  return alerts;
}

function dailyRecordFromHistoryRow(row: HostHealthHistoryRow): HostHealthDailyRecord | null {
  if (!row.daily_host_id || !row.day) return null;
  const record: HostHealthDailyRecord = {
    hostId: row.daily_host_id,
    accountId: row.account_id ?? '',
    day: row.day,
    updatedAt: asNumber(row.updated_at),
    ...emptyDailyDelta(),
  };
  record.samples = asNumber(row.samples);
  record.onlineSamples = asNumber(row.online_samples);
  record.offlineSamples = asNumber(row.offline_samples);
  record.unknownSamples = asNumber(row.unknown_samples);
  record.latencyCount = asNumber(row.latency_count);
  record.latencySum = asNumber(row.latency_sum);
  record.latencyMin = asNullableNumber(row.latency_min);
  record.latencyMax = asNullableNumber(row.latency_max);
  record.latencyHistogram = parseLatencyHistogram(row.latency_hist);
  record.offlineEvents = asNumber(row.offline_events);
  record.offlineMs = asNumber(row.offline_ms);
  return record;
}

/**
 * 历史查询：一条 JOIN 索引读同时确认主机归属并取回范围内的按天聚合；
 * 再一条索引读取回重叠的离线事件。主机不属于当前账号时返回 null。
 */
export async function queryHostHealthHistory(
  env: Pick<Env, 'DB'>, accountId: string, hostId: string, range: HostHealthRange,
  now: number, retentionDays: number,
): Promise<ReturnType<typeof buildHostHealthHistory> | null> {
  const from = rangeFromTimestamp(now, range);
  const fromDay = dayKey(from);
  const joined = (await env.DB.prepare(
    `SELECT h.id AS matched_host_id, d.host_id AS daily_host_id, d.day AS day, d.account_id AS account_id,
       d.samples AS samples, d.online_samples AS online_samples, d.offline_samples AS offline_samples,
       d.unknown_samples AS unknown_samples, d.latency_count AS latency_count, d.latency_sum AS latency_sum,
       d.latency_min AS latency_min, d.latency_max AS latency_max, d.latency_hist AS latency_hist,
       d.offline_events AS offline_events, d.offline_ms AS offline_ms, d.updated_at AS updated_at
     FROM hosts h
     LEFT JOIN host_health_daily d
       ON d.host_id = h.id AND d.account_id = h.account_id AND d.day >= ?
     WHERE h.id = ? AND h.account_id = ?
     ORDER BY d.day ASC
     LIMIT 400`,
  ).bind(fromDay, hostId, accountId).all<HostHealthHistoryRow>()).results;
  if (!joined.length) return null;
  const dailyRecords = joined
    .map(dailyRecordFromHistoryRow)
    .filter((record): record is HostHealthDailyRecord => record !== null);
  const eventRows = (await env.DB.prepare(
    `SELECT id, account_id, host_id, started_at, ended_at, duration_ms, samples, detail, scope, updated_at
     FROM host_health_events
     WHERE account_id = ? AND host_id = ? AND (started_at >= ? OR ended_at IS NULL OR ended_at >= ?)
     ORDER BY started_at DESC
     LIMIT 500`,
  ).bind(accountId, hostId, from, from).all<EventRow>()).results;
  const events = eventRows.map(eventRecordFromRow);
  return buildHostHealthHistory(dailyRecords, events, { hostId, range, now, retentionDays });
}

/** 有限保留期清理：按天聚合、已结束/超期事件与过期或孤立主机状态各最多删除 500 行。 */
export async function cleanupHostHealth(
  env: Pick<Env, 'DB'>, now: number, retentionDays: number,
): Promise<HostHealthCleanupCounts> {
  const days = Math.min(90, Math.max(30, Math.floor(Number.isFinite(retentionDays) ? retentionDays : 90)));
  const cutoffMs = now - days * 86_400_000;
  const cutoffDay = dayKey(cutoffMs);
  const deletes: Array<[keyof HostHealthCleanupCounts, string, Array<number | string>]> = [
    ['daily', 'DELETE FROM host_health_daily WHERE rowid IN (SELECT rowid FROM host_health_daily WHERE day < ? LIMIT 500)', [cutoffDay]],
    ['events', `DELETE FROM host_health_events WHERE id IN (
       SELECT id FROM host_health_events
       WHERE (ended_at IS NOT NULL AND ended_at < ?) OR (ended_at IS NULL AND started_at < ?)
       LIMIT 500)`, [cutoffMs, cutoffMs]],
    ['state', `DELETE FROM host_health_state WHERE host_id IN (
       SELECT host_id FROM host_health_state
       WHERE last_checked_at < ? OR host_id NOT IN (SELECT id FROM hosts)
       LIMIT 500)`, [cutoffMs]],
  ];
  const counts: HostHealthCleanupCounts = { daily: 0, events: 0, state: 0 };
  for (const [key, sql, binds] of deletes) {
    const statement = env.DB.prepare(sql);
    const result = await (binds.length ? statement.bind(...binds) : statement).run();
    counts[key] = Number(result?.meta?.changes ?? 0) || 0;
  }
  return counts;
}

export async function readHostHealthMeta(env: Pick<Env, 'DB'>, key: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT value FROM host_health_meta WHERE key = ?')
    .bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function writeHostHealthMeta(env: Pick<Env, 'DB'>, key: string, value: string, now: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO host_health_meta(key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(key, value, now).run();
}

export function runtimeStateFromUnknown(value: unknown): HostHealthRuntimeState | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<StateRow>;
  if (typeof raw.host_id !== 'string' && typeof (value as { status?: unknown }).status !== 'string') return null;
  return {
    ...emptyHostHealthState(),
    status: parseStatus(raw.status),
    consecutiveOffline: asNumber(raw.consecutive_offline),
    offlineAlerted: Boolean(asNumber(raw.offline_alerted)),
    degradedAlerted: Boolean(asNumber(raw.degraded_alerted)),
    lastDegradedAlertAt: asNumber(raw.last_degraded_alert_at),
    lastCheckedAt: asNumber(raw.last_checked_at),
    lastLatencyMs: asNullableNumber(raw.last_latency_ms),
    lastDetail: asString(raw.last_detail),
    openEventId: asString(raw.open_event_id),
    openEventStartedAt: asNullableNumber(raw.open_event_started_at),
    openEventLastAt: asNullableNumber(raw.open_event_last_at),
    openEventSamples: asNumber(raw.open_event_samples),
    openEventDetail: asString(raw.open_event_detail),
    openEventScope: parseScope(raw.open_event_scope),
    recentStatuses: parseRecentStatuses(raw.recent_statuses),
  };
}

export function dailyRecordFromUnknown(value: unknown): HostHealthDailyRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<DailyRow> & Partial<HostHealthDailyRecord>;
  if (typeof raw.hostId !== 'string' || typeof raw.day !== 'string' || typeof raw.accountId !== 'string') return null;
  return {
    hostId: raw.hostId,
    accountId: raw.accountId,
    day: raw.day,
    updatedAt: asNumber(raw.updatedAt),
    samples: asNumber(raw.samples),
    onlineSamples: asNumber(raw.onlineSamples),
    offlineSamples: asNumber(raw.offlineSamples),
    unknownSamples: asNumber(raw.unknownSamples),
    latencyCount: asNumber(raw.latencyCount),
    latencySum: asNumber(raw.latencySum),
    latencyMin: asNullableNumber(raw.latencyMin),
    latencyMax: asNullableNumber(raw.latencyMax),
    latencyHistogram: parseLatencyHistogram(raw.latencyHistogram),
    offlineEvents: asNumber(raw.offlineEvents),
    offlineMs: asNumber(raw.offlineMs),
  };
}

export function eventRecordFromUnknown(value: unknown): HostHealthEventRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<HostHealthEventRecord>;
  if (typeof raw.id !== 'string' || typeof raw.hostId !== 'string' || typeof raw.accountId !== 'string'
    || typeof raw.startedAt !== 'number') return null;
  return {
    id: raw.id,
    accountId: raw.accountId,
    hostId: raw.hostId,
    startedAt: raw.startedAt,
    endedAt: asNullableNumber(raw.endedAt),
    durationMs: asNumber(raw.durationMs),
    samples: asNumber(raw.samples),
    updatedAt: asNumber(raw.updatedAt),
    ...(typeof raw.detail === 'string' && raw.detail ? { detail: raw.detail } : {}),
    ...(parseScope(raw.scope) ? { scope: parseScope(raw.scope)! } : {}),
  };
}

export { mergeDailyDelta };
