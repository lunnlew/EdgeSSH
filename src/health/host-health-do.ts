import type { Env } from '../types.ts';
import {
  dayKey, dailyKey, emptyHealthBuffer, ingestSamplesIntoBuffer,
  type HostHealthAlert, type HostHealthAlertConfig, type HostHealthBuffer,
  type HostHealthDailyRecord, type HostHealthEventRecord, type HostHealthRuntimeState,
  type HostHealthSample,
} from './host-health.ts';
import { flushHealthBuffer, loadHostHealthStates } from './host-health-store.ts';

/**
 * 主机健康聚合 Durable Object：
 * - Cron 每 5 分钟把少量采样送入本 DO；DO 在内存/DO 存储中累计按天聚合与离线事件；
 * - 达到落库间隔（默认 60 分钟）或缓冲上限时，用一次 D1 batch 写入按天聚合、事件与状态；
 * - 历史查询不经过 DO，直接读 D1 索引；每请求路径不产生 D1 写。
 */

interface StoredHostState {
  accountId: string;
  state: HostHealthRuntimeState;
}

interface DoMeta {
  lastFlushAt: number;
  pending: number;
}

export interface HostHealthIngestRequest {
  samples: HostHealthSample[];
  alerts: HostHealthAlertConfig;
  flushIntervalMs: number;
  now?: number;
}

export interface HostHealthIngestResponse {
  ingested: number;
  alerts: HostHealthAlert[];
  flushed: boolean;
  dailyRows?: number;
  eventRows?: number;
  stateRows?: number;
}

const STATE_PREFIX = 'state:';
const DAILY_PREFIX = 'daily:';
const EVENT_PREFIX = 'event:';
const META_KEY = 'meta';
const MAX_SAMPLES_PER_REQUEST = 200;
/** 未到时间间隔但待落库键超过该值时提前落库，避免 DO 存储无界增长。 */
const MAX_PENDING_KEYS = 400;

function stateKey(hostId: string): string {
  return `${STATE_PREFIX}${hostId}`;
}

function dailyStorageKey(hostId: string, day: string): string {
  return `${DAILY_PREFIX}${hostId}|${day}`;
}

function eventStorageKey(eventId: string): string {
  return `${EVENT_PREFIX}${eventId}`;
}

function isSample(value: unknown): value is HostHealthSample {
  if (!value || typeof value !== 'object') return false;
  const raw = value as Partial<HostHealthSample>;
  return typeof raw.hostId === 'string' && raw.hostId.length > 0
    && typeof raw.accountId === 'string' && raw.accountId.length > 0
    && typeof raw.sampledAt === 'number' && Number.isFinite(raw.sampledAt)
    && (raw.status === 'online' || raw.status === 'offline' || raw.status === 'unknown');
}

export class HostHealthDO implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/ingest') {
      return this.serialize(async () => {
        try {
          const body = await request.json() as HostHealthIngestRequest;
          const result = await this.ingest(body);
          return Response.json(result);
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : 'ingest_failed' },
            { status: 500 },
          );
        }
      });
    }
    if (request.method === 'POST' && url.pathname === '/flush') {
      return this.serialize(async () => {
        try {
          const result = await this.flush(Date.now());
          return Response.json(result);
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : 'flush_failed' },
            { status: 500 },
          );
        }
      });
    }
    return Response.json({ error: 'not_found' }, { status: 404 });
  }

  private async ingest(body: HostHealthIngestRequest): Promise<HostHealthIngestResponse> {
    const samples = Array.isArray(body?.samples) ? body.samples.filter(isSample) : [];
    if (samples.length > MAX_SAMPLES_PER_REQUEST) {
      throw new Error('too_many_samples');
    }
    const now = typeof body?.now === 'number' && Number.isFinite(body.now) ? body.now : Date.now();
    const alertsConfig: HostHealthAlertConfig = body?.alerts ?? {
      offlineThreshold: 3, onlineRateThreshold: 90, rateWindow: 12, rateMinSamples: 6, cooldownMs: 30 * 60_000,
    };
    const flushIntervalMs = typeof body?.flushIntervalMs === 'number' && Number.isFinite(body.flushIntervalMs)
      ? Math.max(60_000, body.flushIntervalMs)
      : 60 * 60_000;
    if (!samples.length) {
      return { ingested: 0, alerts: [], flushed: false };
    }

    const hostIds = [...new Set(samples.map((sample) => sample.hostId))];
    const stateKeys = hostIds.map(stateKey);
    const dailyKeys = [...new Set(samples.map((sample) => dailyStorageKey(sample.hostId, dayKey(sample.sampledAt))))];
    const loaded = await this.state.storage.get<StoredHostState | HostHealthDailyRecord | DoMeta>([
      META_KEY,
      ...stateKeys,
      ...dailyKeys,
    ]);
    const meta = (loaded.get(META_KEY) as DoMeta | undefined) ?? { lastFlushAt: 0, pending: 0 };

    const buffer: HostHealthBuffer = emptyHealthBuffer();
    const accountIds = new Map<string, string>();
    const existingStates = new Map<string, HostHealthRuntimeState>();
    const missingHostIds: string[] = [];
    for (const hostId of hostIds) {
      const stored = loaded.get(stateKey(hostId)) as StoredHostState | undefined;
      if (stored && stored.state) {
        buffer.hosts[hostId] = stored.state;
        if (stored.accountId) accountIds.set(hostId, stored.accountId);
      } else {
        missingHostIds.push(hostId);
      }
    }
    if (missingHostIds.length) {
      const fromD1 = await loadHostHealthStates(this.env, missingHostIds);
      for (const hostId of missingHostIds) {
        const state = fromD1.get(hostId);
        if (state) {
          buffer.hosts[hostId] = state;
          existingStates.set(hostId, state);
        }
      }
    }
    for (const sample of samples) {
      if (!accountIds.has(sample.hostId)) accountIds.set(sample.hostId, sample.accountId);
    }
    for (const key of dailyKeys) {
      const record = loaded.get(key) as HostHealthDailyRecord | undefined;
      if (record) buffer.daily[key.slice(DAILY_PREFIX.length)] = record;
    }

    const alerts = ingestSamplesIntoBuffer(buffer, samples, alertsConfig, existingStates);

    const put: Record<string, unknown> = {};
    for (const hostId of hostIds) {
      const state = buffer.hosts[hostId];
      if (!state) continue;
      put[stateKey(hostId)] = { accountId: accountIds.get(hostId) ?? '', state } satisfies StoredHostState;
    }
    for (const sample of samples) {
      const key = dailyKey(sample.hostId, dayKey(sample.sampledAt));
      const record = buffer.daily[key];
      if (record) put[dailyStorageKey(sample.hostId, record.day)] = record;
    }
    for (const event of Object.values(buffer.events)) {
      put[eventStorageKey(event.id)] = event;
    }
    await this.state.storage.put(put);

    const touchedKeys = new Set<string>([...dailyKeys, ...Object.values(buffer.events).map((event) => eventStorageKey(event.id))]);
    const pending = meta.pending + touchedKeys.size;
    let flushed = false;
    let flushResult: { dailyRows: number; eventRows: number; stateRows: number } | undefined;
    if (now - meta.lastFlushAt >= flushIntervalMs || pending >= MAX_PENDING_KEYS) {
      flushResult = await this.flush(now);
      flushed = true;
    } else {
      await this.state.storage.put(META_KEY, { lastFlushAt: meta.lastFlushAt, pending } satisfies DoMeta);
    }
    return {
      ingested: samples.length,
      alerts,
      flushed,
      ...(flushResult ?? {}),
    };
  }

  private async flush(now: number): Promise<{ dailyRows: number; eventRows: number; stateRows: number }> {
    const dailyEntries = await this.state.storage.list<HostHealthDailyRecord>({ prefix: DAILY_PREFIX });
    const eventEntries = await this.state.storage.list<HostHealthEventRecord>({ prefix: EVENT_PREFIX });
    const stateEntries = await this.state.storage.list<StoredHostState>({ prefix: STATE_PREFIX });
    const buffer: HostHealthBuffer = emptyHealthBuffer();
    for (const [key, record] of dailyEntries) buffer.daily[key.slice(DAILY_PREFIX.length)] = record;
    for (const [key, event] of eventEntries) buffer.events[key.slice(EVENT_PREFIX.length)] = event;
    const accountIds = new Map<string, string>();
    for (const [key, stored] of stateEntries) {
      const hostId = key.slice(STATE_PREFIX.length);
      if (!stored?.state) continue;
      buffer.hosts[hostId] = stored.state;
      if (stored.accountId) accountIds.set(hostId, stored.accountId);
    }
    const result = await flushHealthBuffer(this.env, buffer, now, accountIds);
    const keysToDelete = [...dailyEntries.keys(), ...eventEntries.keys()];
    if (keysToDelete.length) await this.state.storage.delete(keysToDelete);
    await this.state.storage.put(META_KEY, { lastFlushAt: now, pending: 0 } satisfies DoMeta);
    return result;
  }
}
