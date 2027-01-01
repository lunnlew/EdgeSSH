import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

import {
  applyHealthSample, buildHostHealthHistory, buildWeeklyPoints, clampRetentionDays, dayKey,
  DEFAULT_HOST_HEALTH_ALERT_CONFIG, emptyHealthBuffer, emptyHostHealthState, histogramPercentile,
  HOST_HEALTH_RANGES, ingestSamplesIntoBuffer, onlineRate, parseHostHealthRange,
  percentile, weekStartKey, type HostHealthAlertConfig, type HostHealthDailyRecord,
  type HostHealthSample,
} from '../src/health/host-health.ts';
import { hostHealthConfigFromEnv, boolEnv, intEnv } from '../src/health/host-health-config.ts';
import {
  cleanupHostHealth, flushHealthBuffer, ingestHealthSamplesDirect, loadHostHealthStates,
  queryHostHealthHistory, readHostHealthMeta, writeHostHealthMeta,
} from '../src/health/host-health-store.ts';
import {
  buildHostHealthNotification, buildHostHealthWebhookPayload, resolveHostHealthWebhookType,
  sendHostHealthWebhook,
} from '../src/health/host-health-webhook.ts';
import { hostHealthRoute } from '../src/health/host-health-route.ts';
import { hostHash } from '../src/observability/log.ts';

// Cron 与 DO 模块经 esbuild 打包，屏蔽真实 cloudflare:sockets；其余模块直接导入以计入覆盖率。
const bundle = await build({
  stdin: {
    contents: `export { runHostHealthCron, selectHostsForSlot } from './src/health/host-health-cron.ts';
      export { HostHealthDO } from './src/health/host-health-do.ts';
      export { encryptHost } from './src/accounts/crypto.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  plugins: [{
    name: 'no-real-sockets',
    setup(build) {
      build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
      build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
        contents: 'export function connect() { throw Error("Real sockets forbidden"); }',
      }));
    },
  }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { runHostHealthCron, selectHostsForSlot, HostHealthDO, encryptHost } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const HOST_A = '11111111-1111-4111-8111-111111111111';
const HOST_B = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = 'owner';
const OTHER_ACCOUNT = 'other';
const encryptionKey = Buffer.alloc(32, 7).toString('base64');

interface FakeDb {
  prepare(sql: string): any;
  batch(statements: any[]): Promise<unknown[]>;
  batchCalls: number;
  sqlite: DatabaseSync;
}

function createDb(): FakeDb {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE IF NOT EXISTS hosts (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, encrypted_payload TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL)`);
  sqlite.exec(readFileSync(new URL('../migrations/0018b_host_health.sql', import.meta.url), 'utf8'));
  const db: FakeDb = {
    batchCalls: 0,
    sqlite,
    prepare(sql: string) {
      let params: any[] = [];
      const query = sqlite.prepare(sql);
      const statement: any = {
        bind(...values: any[]) { params = values; return statement; },
        async first() { return query.get(...params) ?? null; },
        async all() { return { results: query.all(...params) }; },
        async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
      };
      return statement;
    },
    async batch(statements: any[]) {
      db.batchCalls += 1;
      return Promise.all(statements.map((statement) => statement.run()));
    },
  };
  return db;
}

function sample(overrides: Partial<HostHealthSample> = {}): HostHealthSample {
  return {
    hostId: HOST_A, accountId: ACCOUNT, sampledAt: Date.UTC(2026, 0, 5, 12, 0, 0),
    status: 'online', latencyMs: 40, ...overrides,
  };
}

function insertHost(db: FakeDb, id: string, accountId = ACCOUNT, updatedAt = 1_700_000_000_000): void {
  db.sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(id, accountId, '', updatedAt);
}

test('在线率计算：只统计已知在线/离线采样，空样本返回 null', () => {
  assert.equal(onlineRate(9, 1), 90);
  assert.equal(onlineRate(1, 2), 33.33);
  assert.equal(onlineRate(0, 4), 0);
  assert.equal(onlineRate(0, 0), null);
  assert.equal(onlineRate(-1, 0), null);
});

test('分位延迟：精确最近秩分位与直方图近似分位', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(percentile([10, 20, 30, 40], 95), 40);
  assert.equal(percentile([10, 20, 30, 40], 100), 40);
  assert.equal(percentile([40, 10, 30, 20], 0), 10);

  // 桶边界 [25,50,100,200,500,1000,2000,5000,10000] + >10000
  const histogram = [1, 1, 2, 0, 1, 0, 0, 0, 0, 0];
  assert.equal(histogramPercentile(histogram, 50), 100);
  assert.equal(histogramPercentile(histogram, 95), 500);
  assert.equal(histogramPercentile([], 50), null);
  assert.equal(histogramPercentile([0, 0, 0, 0, 0, 0, 0, 0, 0, 3], 50), 10_000);
});

test('单次采样状态机：在线/离线聚合、延迟直方图与在线率', () => {
  const times = [
    Date.UTC(2026, 0, 5, 0, 0, 0),
    Date.UTC(2026, 0, 5, 0, 5, 0),
    Date.UTC(2026, 0, 5, 0, 10, 0),
  ];
  const latencies = [10, 30, 60];
  const buffer = emptyHealthBuffer();
  const alerts = ingestSamplesIntoBuffer(buffer, times.map((sampledAt, index) =>
    sample({ sampledAt, latencyMs: latencies[index] })));
  assert.deepEqual(alerts, []);
  assert.equal(buffer.hosts[HOST_A].status, 'online');
  const record = buffer.daily[`${HOST_A}|2026-01-05`];
  assert.equal(record.samples, 3);
  assert.equal(record.onlineSamples, 3);
  assert.equal(record.latencyCount, 3);
  assert.equal(record.latencySum, 100);
  assert.equal(record.latencyMin, 10);
  assert.equal(record.latencyMax, 60);
  assert.deepEqual(record.latencyHistogram.slice(0, 3), [1, 1, 1]);
  const state = buffer.hosts[HOST_A];
  assert.equal(state.consecutiveOffline, 0);
});

test('unknown 采样不计入在线率，也不重置连续离线计数', () => {
  const t0 = Date.UTC(2026, 0, 5, 0, 0, 0);
  let state = emptyHostHealthState();
  for (let index = 0; index < 2; index++) {
    state = applyHealthSample(state, sample({ sampledAt: t0 + index * 300_000, status: 'offline' })).state;
  }
  const unknown = applyHealthSample(state, sample({ sampledAt: t0 + 600_000, status: 'unknown' }));
  assert.equal(unknown.state.consecutiveOffline, 2);
  assert.equal(unknown.delta.unknownSamples, 1);
  assert.equal(unknown.delta.onlineSamples, 0);
  assert.equal(unknown.state.openEventId, state.openEventId);
  assert.equal(unknown.alerts.length, 0);
});

test('离线事件合并与关闭：同一次离线只产生一个事件并累计时长', () => {
  const t0 = Date.UTC(2026, 0, 5, 0, 0, 0);
  const config: HostHealthAlertConfig = { ...DEFAULT_HOST_HEALTH_ALERT_CONFIG, offlineThreshold: 99, onlineRateThreshold: 0 };
  const buffer = emptyHealthBuffer();
  const alerts = ingestSamplesIntoBuffer(buffer, [
    sample({ sampledAt: t0, status: 'offline', detail: '连接超时', scope: 'target' }),
    sample({ sampledAt: t0 + 300_000, status: 'offline' }),
    sample({ sampledAt: t0 + 600_000, status: 'offline' }),
  ], config);
  assert.equal(alerts.length, 0);
  const openEventId = buffer.hosts[HOST_A].openEventId!;
  assert.equal(openEventId, `${HOST_A}:${t0}`);
  assert.equal(Object.keys(buffer.events).length, 1);
  const open = buffer.events[openEventId];
  assert.equal(open.endedAt, null);
  assert.equal(open.samples, 3);
  assert.equal(open.durationMs, 600_000);
  assert.equal(open.detail, '连接超时');
  assert.equal(buffer.daily[`${HOST_A}|2026-01-05`].offlineMs, 600_000);
  assert.equal(buffer.daily[`${HOST_A}|2026-01-05`].offlineEvents, 1);

  const closed = ingestSamplesIntoBuffer(buffer, [
    sample({ sampledAt: t0 + 900_000, status: 'online', latencyMs: 25 }),
  ], config);
  assert.equal(closed.length, 0);
  assert.equal(buffer.hosts[HOST_A].openEventId, null);
  const event = buffer.events[openEventId];
  assert.equal(event.endedAt, t0 + 900_000);
  assert.equal(event.durationMs, 900_000);
  assert.equal(event.samples, 3);
  assert.equal(buffer.daily[`${HOST_A}|2026-01-05`].offlineMs, 900_000);
});

test('离线事件跨天：按天聚合分别计入采样与离线时长', () => {
  const t0 = Date.UTC(2026, 0, 5, 23, 55, 0);
  const buffer = emptyHealthBuffer();
  ingestSamplesIntoBuffer(buffer, [
    sample({ sampledAt: t0, status: 'offline' }),
    sample({ sampledAt: t0 + 10 * 60_000, status: 'offline' }),
  ]);
  assert.equal(Object.keys(buffer.events).length, 1);
  assert.equal(buffer.daily['2026-01-05']?.samples, undefined);
  assert.equal(buffer.daily[`${HOST_A}|2026-01-05`].samples, 1);
  assert.equal(buffer.daily[`${HOST_A}|2026-01-05`].offlineMs, 0);
  assert.equal(buffer.daily[`${HOST_A}|2026-01-06`].samples, 1);
  assert.equal(buffer.daily[`${HOST_A}|2026-01-06`].offlineMs, 600_000);
  assert.equal(buffer.hosts[HOST_A].openEventId, `${HOST_A}:${t0}`);
});

test('连续离线阈值告警只触发一次，恢复在线后发出恢复提醒', () => {
  const config: HostHealthAlertConfig = {
    ...DEFAULT_HOST_HEALTH_ALERT_CONFIG, offlineThreshold: 3, onlineRateThreshold: 0,
  };
  const t0 = Date.UTC(2026, 0, 5, 0, 0, 0);
  let state = emptyHostHealthState();
  const alerts: string[] = [];
  for (let index = 0; index < 5; index++) {
    const result = applyHealthSample(state, sample({ sampledAt: t0 + index * 300_000, status: 'offline' }), config);
    state = result.state;
    alerts.push(...result.alerts.map((alert) => alert.type));
  }
  assert.deepEqual(alerts, ['offline']);
  const alert = applyHealthSample(emptyHostHealthState(), sample({ sampledAt: t0, status: 'offline' }), config);
  assert.equal(alert.alerts.length, 0);
  // 手动推进到第 3 次离线
  let s = emptyHostHealthState();
  s = applyHealthSample(s, sample({ sampledAt: t0, status: 'offline' }), config).state;
  s = applyHealthSample(s, sample({ sampledAt: t0 + 300_000, status: 'offline' }), config).state;
  const third = applyHealthSample(s, sample({ sampledAt: t0 + 600_000, status: 'offline' }), config);
  assert.equal(third.alerts[0].type, 'offline');
  assert.equal(third.alerts[0].consecutiveOffline, 3);
  assert.equal(third.alerts[0].threshold, 3);
  const recovered = applyHealthSample(third.state, sample({ sampledAt: t0 + 900_000, status: 'online' }), config);
  assert.equal(recovered.alerts[0].type, 'recovered');
  assert.equal(recovered.state.offlineAlerted, false);
  // 再次离线 3 次可重新触发
  let s2 = recovered.state;
  const secondRun: string[] = [];
  for (let index = 0; index < 3; index++) {
    const result = applyHealthSample(s2, sample({ sampledAt: t0 + 1_200_000 + index * 300_000, status: 'offline' }), config);
    s2 = result.state;
    secondRun.push(...result.alerts.map((item) => item.type));
  }
  assert.deepEqual(secondRun, ['offline']);
});

test('在线率低于阈值告警：最小样本、冷却时间与恢复提醒', () => {
  const config: HostHealthAlertConfig = {
    offlineThreshold: 99, onlineRateThreshold: 80, rateWindow: 4, rateMinSamples: 3, cooldownMs: 60_000,
  };
  const t0 = Date.UTC(2026, 0, 5, 0, 0, 0);
  let state = emptyHostHealthState();
  const sequence: Array<'online' | 'offline'> = ['online', 'online', 'offline', 'offline'];
  const sequenceAlerts: string[][] = [];
  sequence.forEach((status, index) => {
    const result = applyHealthSample(state, sample({ sampledAt: t0 + index * 1_000, status }), config);
    state = result.state;
    sequenceAlerts.push(result.alerts.map((alert) => alert.type));
  });
  // 第 3 次采样达到最小样本数且在线率 66.67% < 80%：触发 degraded；第 4 次不重复。
  assert.deepEqual(sequenceAlerts[0], []);
  assert.deepEqual(sequenceAlerts[1], []);
  assert.deepEqual(sequenceAlerts[2], ['degraded']);
  assert.deepEqual(sequenceAlerts[3], []);
  assert.equal(state.degradedAlerted, true);

  // 窗口内恢复为 4 个 online 才达到阈值：触发 degraded_recovered
  let recoveryAlerts: string[] = [];
  for (let index = 0; index < 4; index++) {
    const result = applyHealthSample(state, sample({ sampledAt: t0 + 4_000 + index * 1_000, status: 'online' }), config);
    state = result.state;
    recoveryAlerts = result.alerts.map((alert) => alert.type);
  }
  assert.deepEqual(recoveryAlerts, ['degraded_recovered']);
  assert.equal(state.degradedAlerted, false);

  // 冷却期内（首次告警在 t0+3000，冷却至 t0+63000）再次跌破阈值：不重复告警
  let degradedAlerts: string[] = [];
  for (let index = 0; index < 3; index++) {
    const result = applyHealthSample(state, sample({ sampledAt: t0 + 8_000 + index * 1_000, status: 'offline' }), config);
    state = result.state;
    degradedAlerts = result.alerts.map((alert) => alert.type);
  }
  assert.equal(state.degradedAlerted, false);
  assert.deepEqual(degradedAlerts, []);

  // 冷却期结束后再次采样仍低于阈值：重新告警
  const afterCooldown = applyHealthSample(state, sample({ sampledAt: t0 + 70_000, status: 'offline' }), config);
  assert.deepEqual(afterCooldown.alerts.map((alert) => alert.type), ['degraded']);
  assert.equal(afterCooldown.state.degradedAlerted, true);
});

test('按天/周聚合历史：在线率、平均/P95 延迟、事件时长与范围解析', () => {
  const now = Date.UTC(2026, 0, 12, 0, 0, 0);
  const records: HostHealthDailyRecord[] = [
    {
      hostId: HOST_A, accountId: ACCOUNT, day: '2026-01-04', updatedAt: now,
      samples: 2, onlineSamples: 1, offlineSamples: 1, unknownSamples: 0,
      latencyCount: 1, latencySum: 20, latencyMin: 20, latencyMax: 20,
      latencyHistogram: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0], offlineEvents: 1, offlineMs: 300_000,
    },
    {
      hostId: HOST_A, accountId: ACCOUNT, day: '2026-01-05', updatedAt: now,
      samples: 2, onlineSamples: 2, offlineSamples: 0, unknownSamples: 0,
      latencyCount: 2, latencySum: 180, latencyMin: 60, latencyMax: 120,
      latencyHistogram: [0, 0, 1, 1, 0, 0, 0, 0, 0, 0], offlineEvents: 0, offlineMs: 0,
    },
  ];
  assert.equal(weekStartKey(Date.UTC(2026, 0, 4, 12)), '2025-12-29');
  assert.equal(weekStartKey(Date.UTC(2026, 0, 5, 0)), '2026-01-05');
  const weekly = buildWeeklyPoints(records);
  assert.equal(weekly.length, 2);
  assert.equal(weekly[0].weekStart, '2025-12-29');
  assert.equal(weekly[0].weekEnd, '2026-01-04');
  assert.equal(weekly[0].onlineRate, 50);
  assert.equal(weekly[1].weekStart, '2026-01-05');
  assert.equal(weekly[1].onlineRate, 100);

  const history = buildHostHealthHistory(records, [{
    id: 'evt-1', accountId: ACCOUNT, hostId: HOST_A,
    startedAt: now - 120_000, endedAt: null, durationMs: 0, samples: 2, updatedAt: now,
  }], { hostId: HOST_A, range: '7d', now, retentionDays: 90 });
  assert.equal(history.range, '7d');
  assert.equal(history.summary.samples, 4);
  assert.equal(history.summary.onlineRate, 75);
  assert.equal(history.summary.avgLatencyMs, 66.7);
  assert.equal(history.summary.p50LatencyMs, 100);
  assert.equal(history.summary.p95LatencyMs, 200);
  assert.equal(history.summary.offlineEvents, 1);
  assert.equal(history.summary.offlineDurationMs, 300_000);
  assert.equal(history.summary.ongoingEvents, 1);
  assert.equal(history.daily.length, 2);
  assert.equal(history.daily[0].onlineRate, 50);
  assert.equal(history.daily[1].p95LatencyMs, 200);
  assert.equal(history.events.length, 1);
  assert.equal(history.events[0].ongoing, true);
  assert.equal(history.events[0].durationMs, 120_000);
  assert.equal(history.from, now - 7 * 86_400_000);
  assert.equal(history.to, now);
  assert.equal(history.retentionDays, 90);
});

test('范围与保留期参数解析：默认 7d、大小写不敏感、非法值返回 null', () => {
  assert.deepEqual([...HOST_HEALTH_RANGES], ['24h', '7d', '30d', '90d']);
  assert.equal(parseHostHealthRange(null), '7d');
  assert.equal(parseHostHealthRange(''), '7d');
  assert.equal(parseHostHealthRange('24H'), '24h');
  assert.equal(parseHostHealthRange('90d'), '90d');
  assert.equal(parseHostHealthRange('2d'), null);
  assert.equal(clampRetentionDays(1), 30);
  assert.equal(clampRetentionDays(45.9), 45);
  assert.equal(clampRetentionDays(999), 90);
  assert.equal(clampRetentionDays(Number.NaN), 90);
  assert.equal(dayKey(Date.UTC(2026, 11, 31, 23, 59)), '2026-12-31');
});

test('环境配置解析：开关、钳制范围与告警阈值默认值', () => {
  assert.equal(boolEnv('true'), true);
  assert.equal(boolEnv('OFF'), false);
  assert.equal(boolEnv(undefined, true), true);
  assert.equal(intEnv('5', 10, 1, 20), 5);
  assert.equal(intEnv('99', 10, 1, 20), 20);
  assert.equal(intEnv('abc', 10, 1, 20), 10);
  const defaults = hostHealthConfigFromEnv({});
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.maxProbes, 8);
  assert.equal(defaults.probeTimeoutMs, 4000);
  assert.equal(defaults.flushIntervalMs, 60 * 60_000);
  assert.equal(defaults.retentionDays, 90);
  assert.deepEqual(defaults.alerts, DEFAULT_HOST_HEALTH_ALERT_CONFIG);
  const custom = hostHealthConfigFromEnv({
    HOST_HEALTH_ENABLED: 'true',
    HOST_HEALTH_MAX_PROBES: '50',
    HOST_HEALTH_PROBE_TIMEOUT_MS: '10',
    HOST_HEALTH_FLUSH_INTERVAL_MINUTES: '5',
    HOST_HEALTH_RETENTION_DAYS: '10',
    HOST_HEALTH_OFFLINE_THRESHOLD: '5',
    HOST_HEALTH_ONLINE_RATE_THRESHOLD: '80',
    HOST_HEALTH_RATE_WINDOW: '20',
    HOST_HEALTH_RATE_MIN_SAMPLES: '99',
    HOST_HEALTH_ALERT_COOLDOWN_MINUTES: '0',
  });
  assert.equal(custom.enabled, true);
  assert.equal(custom.maxProbes, 20);
  assert.equal(custom.probeTimeoutMs, 500);
  assert.equal(custom.flushIntervalMs, 5 * 60_000);
  assert.equal(custom.retentionDays, 30);
  assert.equal(custom.alerts.offlineThreshold, 5);
  assert.equal(custom.alerts.onlineRateThreshold, 80);
  assert.equal(custom.alerts.rateWindow, 20);
  assert.equal(custom.alerts.rateMinSamples, 20);
  assert.equal(custom.alerts.cooldownMs, 0);
});

test('D1 批量落库：多次 flush 合并延迟直方图与状态，不覆盖既有聚合', async () => {
  const db = createDb();
  insertHost(db, HOST_A);
  const env = { DB: db } as unknown as Env;
  const t0 = Date.UTC(2026, 0, 5, 12, 0, 0);
  const first = await ingestHealthSamplesDirect(env, [
    sample({ sampledAt: t0, status: 'online', latencyMs: 30 }),
  ], t0, DEFAULT_HOST_HEALTH_ALERT_CONFIG);
  assert.deepEqual(first, []);
  const second = await ingestHealthSamplesDirect(env, [
    sample({ sampledAt: t0 + 300_000, status: 'online', latencyMs: 60 }),
  ], t0 + 300_000, DEFAULT_HOST_HEALTH_ALERT_CONFIG);
  assert.deepEqual(second, []);
  assert.equal(db.batchCalls, 2);
  const row = db.sqlite.prepare('SELECT * FROM host_health_daily WHERE host_id = ? AND day = ?')
    .get(HOST_A, '2026-01-05') as any;
  assert.equal(row.samples, 2);
  assert.equal(row.online_samples, 2);
  assert.equal(row.latency_count, 2);
  assert.equal(row.latency_sum, 90);
  assert.equal(row.latency_min, 30);
  assert.equal(row.latency_max, 60);
  assert.deepEqual(JSON.parse(row.latency_hist).slice(0, 3), [0, 1, 1]);
  const stateRows = await loadHostHealthStates(env, [HOST_A]);
  assert.equal(stateRows.get(HOST_A)?.lastLatencyMs, 60);
  assert.equal(stateRows.get(HOST_A)?.status, 'online');

  const history = await queryHostHealthHistory(env, ACCOUNT, HOST_A, '7d', t0 + 600_000, 90);
  assert.ok(history);
  assert.equal(history!.daily.length, 1);
  assert.equal(history!.summary.onlineRate, 100);
  assert.equal(history!.summary.avgLatencyMs, 45);
  // 账号隔离：其他账号查询同一主机返回 null
  assert.equal(await queryHostHealthHistory(env, OTHER_ACCOUNT, HOST_A, '7d', t0 + 600_000, 90), null);
  // 不存在主机返回 null
  assert.equal(await queryHostHealthHistory(env, ACCOUNT, HOST_B, '7d', t0 + 600_000, 90), null);
});

test('flushHealthBuffer 空缓冲与事件落库：离线事件合并后可查询', async () => {
  const db = createDb();
  insertHost(db, HOST_A);
  const env = { DB: db } as unknown as Env;
  const empty = emptyHealthBuffer();
  const emptyResult = await flushHealthBuffer(env, empty, 1000);
  assert.deepEqual(emptyResult, { dailyRows: 0, eventRows: 0, stateRows: 0 });
  assert.equal(db.batchCalls, 0);

  const t0 = Date.UTC(2026, 0, 5, 0, 0, 0);
  const buffer = emptyHealthBuffer();
  ingestSamplesIntoBuffer(buffer, [
    sample({ sampledAt: t0, status: 'offline', detail: '连接超时' }),
    sample({ sampledAt: t0 + 300_000, status: 'offline' }),
  ]);
  const result = await flushHealthBuffer(env, buffer, t0 + 300_000);
  assert.equal(result.dailyRows, 1);
  assert.equal(result.eventRows, 1);
  assert.equal(result.stateRows, 1);
  assert.equal(db.batchCalls, 1);
  const history = await queryHostHealthHistory(env, ACCOUNT, HOST_A, '7d', t0 + 600_000, 90);
  assert.ok(history);
  assert.equal(history!.events.length, 1);
  assert.equal(history!.events[0].ongoing, true);
  assert.equal(history!.events[0].durationMs, 600_000);
  assert.equal(history!.events[0].detail, '连接超时');
  assert.equal(history!.daily[0].offlineDurationMs, 300_000);
});

test('保留期清理：删除过期按天聚合、事件与状态，保留近期数据', async () => {
  const db = createDb();
  const now = Date.UTC(2026, 3, 1, 0, 0, 0);
  const recentDay = dayKey(now - 86_400_000);
  insertHost(db, HOST_A);
  insertHost(db, HOST_B);
  const insertDaily = (hostId: string, day: string) => db.sqlite.prepare(
    `INSERT INTO host_health_daily(host_id, account_id, day, samples, updated_at) VALUES (?, ?, ?, 1, ?)`,
  ).run(hostId, ACCOUNT, day, now);
  insertDaily(HOST_A, '2025-12-01');
  insertDaily(HOST_A, recentDay);
  const insertEvent = (id: string, startedAt: number, endedAt: number | null) => db.sqlite.prepare(
    `INSERT INTO host_health_events(id, account_id, host_id, started_at, ended_at, duration_ms, samples, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, 1, ?)`,
  ).run(id, ACCOUNT, HOST_A, startedAt, endedAt, now);
  insertEvent('old-ended', now - 120 * 86_400_000, now - 120 * 86_400_000 + 60_000);
  insertEvent('old-ongoing', now - 120 * 86_400_000, null);
  insertEvent('recent', now - 86_400_000, now - 86_400_000 + 60_000);
  const insertState = (hostId: string, checkedAt: number) => db.sqlite.prepare(
    `INSERT INTO host_health_state(host_id, account_id, status, last_checked_at, updated_at)
     VALUES (?, ?, 'online', ?, ?)`,
  ).run(hostId, ACCOUNT, checkedAt, now);
  insertState(HOST_A, now - 120 * 86_400_000);
  insertState(HOST_B, now - 60_000);
  db.sqlite.prepare(
    `INSERT INTO host_health_state(host_id, account_id, status, last_checked_at, updated_at)
     VALUES ('orphan-host', ?, 'online', ?, ?)`,
  ).run(ACCOUNT, now - 60_000, now);

  const counts = await cleanupHostHealth({ DB: db } as unknown as Env, now, 90);
  assert.deepEqual(counts, { daily: 1, events: 2, state: 2 });
  const dailyRows = db.sqlite.prepare('SELECT day FROM host_health_daily').all() as any[];
  assert.deepEqual(dailyRows.map((row) => row.day), [recentDay]);
  const eventIds = (db.sqlite.prepare('SELECT id FROM host_health_events ORDER BY id').all() as any[]).map((row) => row.id);
  assert.deepEqual(eventIds, ['recent']);
  const stateIds = (db.sqlite.prepare('SELECT host_id FROM host_health_state').all() as any[]).map((row) => row.host_id);
  assert.deepEqual(stateIds, [HOST_B]);
  // 保留期参数被钳制到 30–90 天
  const clamped = await cleanupHostHealth({ DB: db } as unknown as Env, now, 1);
  assert.deepEqual(clamped, { daily: 0, events: 0, state: 0 });
});

test('D1 meta 读写用于清理节流', async () => {
  const db = createDb();
  const env = { DB: db } as unknown as Env;
  assert.equal(await readHostHealthMeta(env, 'last_cleanup_at'), null);
  await writeHostHealthMeta(env, 'last_cleanup_at', '123', 456);
  assert.equal(await readHostHealthMeta(env, 'last_cleanup_at'), '123');
  await writeHostHealthMeta(env, 'last_cleanup_at', '789', 999);
  assert.equal(await readHostHealthMeta(env, 'last_cleanup_at'), '789');
});

test('健康历史端点授权：账号归属、CLI 令牌动作与主机范围、方法与 range 校验', async () => {
  const db = createDb();
  insertHost(db, HOST_A);
  insertHost(db, HOST_B, OTHER_ACCOUNT);
  const env = { DB: db } as unknown as Env;
  const now = Date.now();
  db.sqlite.prepare(
    `INSERT INTO host_health_daily(host_id, account_id, day, samples, online_samples, offline_samples,
       latency_count, latency_sum, latency_min, latency_max, latency_hist, updated_at)
     VALUES (?, ?, ?, 1, 1, 0, 1, 42, 42, 42, '[0,0,1,0,0,0,0,0,0,0]', ?)`,
  ).run(HOST_A, ACCOUNT, dayKey(now), now);
  const readToken = {
    id: 'token-1', name: 'cli', actions: ['read'] as const, hostIds: null, expiresAt: now + 60_000, createdAt: now,
  };
  const route = (path: string, init?: RequestInit, cliToken?: any, accountId = ACCOUNT) =>
    hostHealthRoute(new Request(`https://ssh.example.com${path}`, init), env, accountId, path.split('?')[0], cliToken);

  const ok = await route(`/api/host-health/${HOST_A}?range=24h`);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Cache-Control'), 'no-store');
  const body = await ok.json() as any;
  assert.equal(body.hostId, HOST_A);
  assert.equal(body.range, '24h');
  assert.equal(body.daily.length, 1);
  assert.equal(body.summary.avgLatencyMs, 42);

  const defaultRange = await route(`/api/host-health/${HOST_A}`);
  assert.equal((await defaultRange.json() as any).range, '7d');

  const tokenOk = await route(`/api/host-health/${HOST_A}`, undefined, { ...readToken, actions: ['read'] });
  assert.equal(tokenOk.status, 200);

  await assert.rejects(
    route(`/api/host-health/${HOST_A}`, undefined, { ...readToken, actions: ['connect'] }),
    (error: any) => error.status === 403,
  );
  await assert.rejects(
    route(`/api/host-health/${HOST_A}`, undefined, { ...readToken, hostIds: [HOST_B] }),
    (error: any) => error.status === 404,
  );
  await assert.rejects(
    route(`/api/host-health/${HOST_A}?range=2d`),
    (error: any) => error.status === 400,
  );
  await assert.rejects(
    route(`/api/host-health/${HOST_A}`, { method: 'POST' }),
    (error: any) => error.status === 405,
  );
  await assert.rejects(
    route(`/api/host-health/${HOST_B}`),
    (error: any) => error.status === 404,
  );
  await assert.rejects(
    route(`/api/host-health/${HOST_A}`, undefined, undefined, OTHER_ACCOUNT),
    (error: any) => error.status === 404,
  );
  const otherAccount = await route(`/api/host-health/${HOST_B}`, undefined, undefined, OTHER_ACCOUNT);
  assert.equal(otherAccount.status, 200);
  assert.equal((await otherAccount.json() as any).hostId, HOST_B);
  await assert.rejects(
    hostHealthRoute(new Request('https://ssh.example.com/api/host-health/bad'), env, ACCOUNT, '/api/host-health/bad'),
    (error: any) => error.status === 404,
  );
});

test('Webhook 通知只包含 hostHash 与计数，不泄露主机 ID、账号、地址或凭据', () => {
  const alerts = [
    {
      type: 'offline' as const, hostId: HOST_A, accountId: ACCOUNT, at: 1000,
      consecutiveOffline: 3, threshold: 3,
    },
    {
      type: 'degraded' as const, hostId: HOST_A, accountId: ACCOUNT, at: 2000,
      onlineRate: 50, threshold: 90,
    },
    {
      type: 'recovered' as const, hostId: HOST_B, accountId: ACCOUNT, at: 3000, consecutiveOffline: 0,
    },
  ];
  const notification = buildHostHealthNotification(alerts, 4000);
  assert.equal(notification.alerts.length, 3);
  assert.equal(notification.alerts[0].hostHash, hostHash(`${ACCOUNT}:${HOST_A}`));
  assert.equal(notification.counts.offline, 1);
  assert.equal(notification.counts.degraded, 1);
  assert.equal(notification.counts.recovered, 1);
  const serialized = JSON.stringify(notification);
  assert.equal(serialized.includes(HOST_A), false);
  assert.equal(serialized.includes(ACCOUNT), false);
  assert.equal(serialized.includes('192.0.2'), false);
  assert.match(notification.text, /连续离线 3 次/);
  assert.match(notification.text, /在线率 50%/);

  const generic = buildHostHealthWebhookPayload('generic', notification);
  assert.equal(generic.source, 'edgessh');
  assert.equal(generic.event, 'host_health.alert');
  assert.deepEqual(buildHostHealthWebhookPayload('feishu', notification),
    { msg_type: 'text', content: { text: notification.text } });
  assert.deepEqual(buildHostHealthWebhookPayload('slack', notification), { text: notification.text });
  assert.equal(buildHostHealthWebhookPayload('discord', notification).content, notification.text);
  assert.deepEqual(buildHostHealthWebhookPayload('telegram', notification, 'chat-1'),
    { chat_id: 'chat-1', text: notification.text });
});

test('Webhook 发送：仅 HTTPS、类型推断、缺失配置跳过与失败重试', async () => {
  const alerts = [{
    type: 'offline' as const, hostId: HOST_A, accountId: ACCOUNT, at: 1000, consecutiveOffline: 3, threshold: 3,
  }];
  const noAlerts = await sendHostHealthWebhook({}, [], 1000);
  assert.equal(noAlerts.skipped, 'no_alerts');
  const noConfig = await sendHostHealthWebhook({}, alerts, 1000);
  assert.equal(noConfig.skipped, 'not_configured');
  const insecure = await sendHostHealthWebhook({ HOST_HEALTH_WEBHOOK_URL: 'http://hooks.example.com/x' }, alerts, 1000);
  assert.equal(insecure.skipped, 'insecure_url');
  const invalid = await sendHostHealthWebhook({ HOST_HEALTH_WEBHOOK_URL: 'not a url' }, alerts, 1000);
  assert.equal(invalid.skipped, 'invalid_url');
  assert.equal(resolveHostHealthWebhookType({ HOST_HEALTH_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/x' }), 'feishu');
  assert.equal(resolveHostHealthWebhookType({ HOST_HEALTH_WEBHOOK_URL: 'https://open.larksuite.com/open-apis/bot/v2/hook/x' }), 'feishu');
  assert.equal(resolveHostHealthWebhookType({ HOST_HEALTH_WEBHOOK_URL: 'https://larksuite.com/hook' }), 'feishu');
  assert.equal(resolveHostHealthWebhookType({ HOST_HEALTH_WEBHOOK_URL: 'https://hooks.slack.com/services/x' }), 'slack');
  assert.equal(resolveHostHealthWebhookType({ HOST_HEALTH_WEBHOOK_URL: 'https://discord.com/api/webhooks/x' }), 'discord');
  assert.equal(resolveHostHealthWebhookType({ HOST_HEALTH_WEBHOOK_URL: 'https://discordapp.com/api/webhooks/x' }), 'discord');
  assert.equal(resolveHostHealthWebhookType({ HOST_HEALTH_WEBHOOK_URL: 'https://ptb.discord.com/api/webhooks/x' }), 'discord');
  assert.equal(resolveHostHealthWebhookType({ HOST_HEALTH_WEBHOOK_URL: 'https://api.telegram.org/botx/sendMessage' }), 'telegram');
  assert.equal(resolveHostHealthWebhookType({ HOST_HEALTH_WEBHOOK_URL: 'https://example.com/hook' }), 'generic');
  // 严格主机名匹配：查询串、路径、任意前后缀伪装的主机不得被识别为第三方平台。
  for (const spoofed of [
    'https://evil.com/?x=larksuite.com',
    'https://evil.com/?x=discordapp.com',
    'https://evil.com/?x=feishu.cn',
    'https://evilfeishu.cn/hook',
    'https://evillarksuite.com/hook',
    'https://evilslack.com/services/x',
    'https://evildiscord.com/api/webhooks/x',
    'https://evildiscordapp.com/api/webhooks/x',
    'https://larksuite.com.evil.com/hook',
    'https://discordapp.com.evil.com/api/webhooks/x',
    'https://hooks.slack.com.evil.com/services/x',
  ]) {
    assert.equal(resolveHostHealthWebhookType({ HOST_HEALTH_WEBHOOK_URL: spoofed }), 'generic', spoofed);
  }
  assert.equal(resolveHostHealthWebhookType({ HOST_HEALTH_WEBHOOK_URL: 'https://example.com/hook', HOST_HEALTH_WEBHOOK_TYPE: 'slack' }), 'slack');
  assert.equal(resolveHostHealthWebhookType({ HOST_HEALTH_WEBHOOK_TYPE: 'bogus', CRON_WEBHOOK_URL: 'https://hooks.slack.com/x' }), 'slack');

  const telegram = await sendHostHealthWebhook({
    HOST_HEALTH_WEBHOOK_URL: 'https://api.telegram.org/botx/sendMessage', HOST_HEALTH_WEBHOOK_TYPE: 'telegram',
  }, alerts, 1000);
  assert.equal(telegram.skipped, 'missing_chat_id');

  let calls = 0;
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const result = await sendHostHealthWebhook({
    HOST_HEALTH_WEBHOOK_URL: 'https://hooks.example.com/health',
    HOST_HEALTH_WEBHOOK_TYPE: 'generic',
    HOST_HEALTH_WEBHOOK_TOKEN: 'secret-token',
    HOST_HEALTH_WEBHOOK_RETRIES: '2',
  }, alerts, 1000, {
    fetchImpl: (async (url: any, init: any) => {
      calls += 1;
      requests.push({ url: String(url), init });
      return new Response('', { status: calls === 1 ? 500 : 200 });
    }) as typeof fetch,
    sleep: async () => undefined,
  });
  assert.equal(result.sent, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.type, 'generic');
  assert.equal(calls, 2);
  assert.equal(requests[0].url, 'https://hooks.example.com/health');
  assert.equal((requests[0].init.headers as Record<string, string>).Authorization, 'Bearer secret-token');
  const body = JSON.parse(String(requests[0].init.body));
  assert.equal(body.event, 'host_health.alert');
  assert.equal(JSON.stringify(body).includes(HOST_A), false);

  // 回退到 N-1 CRON_WEBHOOK_URL
  let fallbackCalled = false;
  const fallback = await sendHostHealthWebhook({
    CRON_WEBHOOK_URL: 'https://hooks.example.com/cron', CRON_WEBHOOK_RETRIES: '0',
  }, alerts, 1000, {
    fetchImpl: (async () => { fallbackCalled = true; return new Response(null, { status: 204 }); }) as typeof fetch,
  });
  assert.equal(fallback.sent, true);
  assert.equal(fallbackCalled, true);

  // 重试耗尽返回失败状态
  const failed = await sendHostHealthWebhook({
    HOST_HEALTH_WEBHOOK_URL: 'https://hooks.example.com/health', HOST_HEALTH_WEBHOOK_RETRIES: '1',
  }, alerts, 1000, {
    fetchImpl: (async () => new Response('', { status: 503 })) as typeof fetch,
    sleep: async () => undefined,
  });
  assert.equal(failed.sent, false);
  assert.equal(failed.status, 503);
  assert.equal(failed.attempts, 2);
});

function createDoState() {
  const store = new Map<string, any>();
  const clone = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const storage = {
    async get(keys: any) {
      if (typeof keys === 'string') return clone(store.get(keys));
      const result = new Map<string, any>();
      for (const key of keys as string[]) if (store.has(key)) result.set(key, clone(store.get(key)));
      return result;
    },
    async put(entries: any, value?: any) {
      if (typeof entries === 'string') {
        store.set(entries, clone(value));
        return;
      }
      for (const [key, entry] of Object.entries(entries)) store.set(key, clone(entry));
    },
    async delete(keys: any) {
      if (typeof keys === 'string') {
        store.delete(keys);
        return;
      }
      for (const key of keys as string[]) store.delete(key);
    },
    async list(options?: { prefix?: string }) {
      const prefix = options?.prefix ?? '';
      const result = new Map<string, any>();
      for (const [key, value] of store) if (key.startsWith(prefix)) result.set(key, clone(value));
      return result;
    },
  };
  return { storage, store };
}

test('HostHealthDO：采样在 DO 缓冲聚合，到间隔后一次批量落 D1，重启后从 D1 恢复状态', async () => {
  const db = createDb();
  insertHost(db, HOST_A);
  const env = { DB: db } as unknown as Env;
  const doState = createDoState();
  const instance = new HostHealthDO(doState, env);
  const alertConfig = { ...DEFAULT_HOST_HEALTH_ALERT_CONFIG, offlineThreshold: 2, rateWindow: 2, rateMinSamples: 2 };
  const ingest = (samples: HostHealthSample[], now: number) => instance.fetch(new Request('https://host-health.internal/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ samples, alerts: alertConfig, flushIntervalMs: 3_600_000, now }),
  }));

  const t0 = 1_000_000;
  const first = await ingest([sample({ sampledAt: t0, status: 'offline' })], t0);
  assert.equal(first.status, 200);
  const firstBody = await first.json() as any;
  assert.equal(firstBody.ingested, 1);
  assert.equal(firstBody.flushed, false);
  assert.deepEqual(firstBody.alerts, []);
  assert.equal(db.batchCalls, 0);
  assert.equal([...doState.store.keys()].some((key) => key.startsWith('daily:')), true);

  const second = await ingest([sample({ sampledAt: t0 + 300_000, status: 'offline' })], t0 + 300_000);
  const secondBody = await second.json() as any;
  assert.equal(secondBody.flushed, false);
  assert.equal(secondBody.alerts.some((alert: any) => alert.type === 'offline'), true);
  assert.equal(db.batchCalls, 0);

  // 第三次采样为 unknown：只用于触发按间隔落库，不关闭离线事件、不清除 offlineAlerted。
  const third = await ingest([sample({ sampledAt: t0 + 3_700_000, status: 'unknown' })], t0 + 3_700_000);
  const thirdBody = await third.json() as any;
  assert.equal(thirdBody.flushed, true);
  assert.equal(db.batchCalls, 1);
  assert.equal(thirdBody.alerts.length, 0);
  assert.equal([...doState.store.keys()].some((key) => key.startsWith('daily:')), false);
  assert.equal([...doState.store.keys()].some((key) => key.startsWith('event:')), false);
  const row = db.sqlite.prepare('SELECT * FROM host_health_daily WHERE host_id = ?').get(HOST_A) as any;
  assert.equal(row.samples, 3);
  assert.equal(row.offline_samples, 2);
  assert.equal(row.unknown_samples, 1);
  assert.equal(row.offline_events, 1);
  assert.equal(row.offline_ms, 300_000);

  // 模拟 DO 存储丢失：新实例从 D1 状态恢复（offlineAlerted=true），上线后触发 recovered。
  const fresh = new HostHealthDO(createDoState(), env);
  const recovered = await fresh.fetch(new Request('https://host-health.internal/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      samples: [sample({ sampledAt: t0 + 3_800_000, status: 'online', latencyMs: 20 })],
      alerts: alertConfig, flushIntervalMs: 3_600_000, now: t0 + 3_800_000,
    }),
  }));
  const recoveredBody = await recovered.json() as any;
  assert.equal(recoveredBody.alerts.some((alert: any) => alert.type === 'recovered'), true);

  // 非法请求与空采样
  const empty = await instance.fetch(new Request('https://host-health.internal/ingest', {
    method: 'POST', body: JSON.stringify({ samples: [], alerts: alertConfig, flushIntervalMs: 3_600_000, now: t0 }),
  }));
  assert.equal((await empty.json() as any).ingested, 0);
  const missing = await instance.fetch(new Request('https://host-health.internal/other'));
  assert.equal(missing.status, 404);
  const flushed = await instance.fetch(new Request('https://host-health.internal/flush', { method: 'POST' }));
  assert.equal(flushed.status, 200);
});

test('Cron 主机选择：按 5 分钟时间槽轮转且不重复，覆盖全部主机', () => {
  const hosts = Array.from({ length: 5 }, (_, index) => ({ id: `h${index}` }));
  const t0 = 5 * 60_000 * 10;
  const first = selectHostsForSlot(hosts, t0, 2);
  assert.equal(first.length, 2);
  assert.equal(new Set(first.map((host) => host.id)).size, 2);
  const seen = new Set<string>();
  for (let slot = 0; slot < 5; slot++) {
    const selected = selectHostsForSlot(hosts, t0 + slot * 5 * 60_000, 2);
    for (const host of selected) seen.add(host.id);
  }
  assert.equal(seen.size, 5);
  assert.deepEqual(selectHostsForSlot([], t0, 2), []);
  assert.deepEqual(selectHostsForSlot(hosts, t0, 0), []);
  assert.equal(selectHostsForSlot(hosts, t0, 99).length, 5);
});

test('Cron 巡检端到端：复用探测、DO 聚合、阈值 Webhook 与每日清理', async () => {
  const db = createDb();
  const payload = (host: string, port: number) => ({
    name: host, group: '测试', host, port, username: 'ops', authMethod: 'publickey',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
    initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
    sessionPlacement: 'auto',
  });
  for (const [id, host] of [[HOST_A, '192.0.2.10'], [HOST_B, '198.51.100.24']] as const) {
    db.sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, ACCOUNT, await encryptHost(payload(host, 22), encryptionKey, ACCOUNT, id), Date.now());
  }
  const doState = createDoState();
  const env: any = {
    DB: db,
    ENCRYPTION_KEY: encryptionKey,
    HOST_HEALTH_ENABLED: 'true',
    HOST_HEALTH_MAX_PROBES: '2',
    HOST_HEALTH_OFFLINE_THRESHOLD: '2',
    HOST_HEALTH_WEBHOOK_URL: 'https://hooks.example.com/health',
    HOST_HEALTH_WEBHOOK_TYPE: 'generic',
    HOST_HEALTH_WEBHOOK_RETRIES: '0',
  };
  const instance = new HostHealthDO(doState, env);
  env.HOST_HEALTH = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: (request: Request) => instance.fetch(request) }),
  };
  const now = Date.UTC(2026, 0, 5, 12, 0, 0);
  const probed: string[] = [];
  const probe = async (target: { host: string; port: number }) => {
    probed.push(`${target.host}:${target.port}`);
    return { status: 'offline' as const, scope: 'target' as const, host: target.host, port: target.port, checkedAt: now, detail: '连接超时' };
  };
  const webhookCalls: Array<{ url: string; body: string }> = [];
  const fetchImpl = (async (url: any, init: any) => {
    webhookCalls.push({ url: String(url), body: String(init.body) });
    return new Response('', { status: 200 });
  }) as typeof fetch;

  const first = await runHostHealthCron(env, { now, probe, fetchImpl, sleep: async () => undefined });
  assert.equal(first.enabled, true);
  assert.equal(first.selected, 2);
  assert.equal(first.probed, 2);
  assert.equal(first.alerts.length, 0);
  assert.equal(webhookCalls.length, 0);
  assert.deepEqual(probed.sort(), ['192.0.2.10:22', '198.51.100.24:22']);
  assert.ok(first.cleanup);
  assert.equal(await readHostHealthMeta(env, 'last_cleanup_at'), String(now));

  const second = await runHostHealthCron(env, { now: now + 5 * 60_000, probe, fetchImpl, sleep: async () => undefined });
  assert.equal(second.alerts.length, 2);
  assert.equal(second.alerts.every((alert) => alert.type === 'offline'), true);
  assert.equal(second.webhook?.sent, true);
  assert.equal(webhookCalls.length, 1);
  const webhookBody = JSON.parse(webhookCalls[0].body);
  assert.equal(webhookBody.event, 'host_health.alert');
  assert.equal(webhookBody.alerts.length, 2);
  assert.equal(webhookCalls[0].body.includes('192.0.2.10'), false);
  assert.equal(webhookCalls[0].body.includes('198.51.100.24'), false);
  assert.equal(webhookCalls[0].body.includes(HOST_A), false);
  assert.equal(webhookCalls[0].body.includes(ACCOUNT), false);
  assert.equal(second.cleanup, undefined);

  // 再过一个落库间隔：DO 批量写 D1
  const third = await runHostHealthCron(env, { now: now + 70 * 60_000, probe, fetchImpl, sleep: async () => undefined });
  assert.equal(third.flushed, true);
  assert.ok(db.batchCalls >= 1);
  const row = db.sqlite.prepare('SELECT * FROM host_health_daily WHERE host_id = ?').get(HOST_A) as any;
  assert.ok(row.samples >= 2);
  assert.ok(row.offline_samples >= 2);
});

test('Cron 开关关闭时不访问 D1、不探测、不发送通知', async () => {
  let prepared = 0;
  const env: any = {
    DB: { prepare() { prepared += 1; throw new Error('should not query'); } },
    HOST_HEALTH_ENABLED: 'false',
  };
  let probeCalled = false;
  const result = await runHostHealthCron(env, {
    now: Date.now(),
    probe: async () => { probeCalled = true; throw new Error('should not probe'); },
  });
  assert.equal(result.enabled, false);
  assert.equal(prepared, 0);
  assert.equal(probeCalled, false);
  assert.deepEqual(result.alerts, []);
});

test('Cron 探测失败与 DO 失败隔离：不阻断其他主机并回退直接落库', async () => {
  const db = createDb();
  const payload = {
    name: 'A', group: '测试', host: '192.0.2.10', port: 22, username: 'ops', authMethod: 'publickey',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
    initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '', sessionPlacement: 'auto',
  };
  db.sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(HOST_A, ACCOUNT, await encryptHost(payload, encryptionKey, ACCOUNT, HOST_A), Date.now());
  const env: any = {
    DB: db,
    ENCRYPTION_KEY: encryptionKey,
    HOST_HEALTH_ENABLED: 'true',
    HOST_HEALTH_MAX_PROBES: '1',
    HOST_HEALTH_WEBHOOK_RETRIES: '0',
    HOST_HEALTH: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response('', { status: 500 }) }),
    },
  };
  const now = Date.UTC(2026, 0, 5, 12, 0, 0);
  const result = await runHostHealthCron(env, {
    now,
    probe: async (target: any) => ({
      status: 'online', scope: 'target', host: target.host, port: target.port, checkedAt: now, latencyMs: 18,
    }),
    sleep: async () => undefined,
  });
  assert.equal(result.probed, 1);
  assert.equal(result.flushed, true);
  assert.ok(result.errors >= 1);
  const row = db.sqlite.prepare('SELECT * FROM host_health_daily WHERE host_id = ?').get(HOST_A) as any;
  assert.equal(row.samples, 1);
  assert.equal(row.online_samples, 1);

  const failedProbe = await runHostHealthCron(env, {
    now,
    probe: async () => { throw new Error('probe failed'); },
    sleep: async () => undefined,
  });
  assert.equal(failedProbe.probed, 0);
  assert.ok(failedProbe.errors >= 1);
});
