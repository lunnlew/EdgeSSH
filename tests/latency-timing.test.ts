import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiTiming, attachServerTiming, formatServerTiming, withD1Timing } from '../src/observability/timing.ts';
import { ConnectionTimingTracker } from '../src/shared/connection-timing.ts';

const SERVER_TIMING_PATTERN = /^auth;dur=\d+(\.\d+)?, d1;dur=\d+(\.\d+)?, handler;dur=\d+(\.\d+)?, total;dur=\d+(\.\d+)?$/;

test('Server-Timing 头格式合法且保留原响应状态与头', async () => {
  const value = formatServerTiming({ authMs: 1.24, d1Ms: 0, handlerMs: 2.06, totalMs: 3.3 });
  assert.match(value, SERVER_TIMING_PATTERN);
  assert.equal(value, 'auth;dur=1.2, d1;dur=0, handler;dur=2.1, total;dur=3.3');

  const original = new Response(JSON.stringify({ ok: true }), {
    status: 201,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
  const wrapped = attachServerTiming(original, { authMs: 2, d1Ms: 5, handlerMs: 7, totalMs: 14 });
  assert.equal(wrapped.status, 201);
  assert.equal(wrapped.headers.get('Content-Type'), 'application/json');
  assert.equal(wrapped.headers.get('Cache-Control'), 'no-store');
  assert.match(wrapped.headers.get('Server-Timing') ?? '', SERVER_TIMING_PATTERN);
  assert.deepEqual(await wrapped.json(), { ok: true });
  // 仅输出固定阶段名与数值，不返回值中的潜在敏感内容。
  assert.doesNotMatch(wrapped.headers.get('Server-Timing') ?? '', /example|secret|host/i);
});

test('API 请求计时区分认证与 handler 阶段', () => {
  const timing = new ApiTiming();
  timing.addD1(4);
  timing.markAuthDone();
  const metrics = timing.snapshot();
  assert.ok(metrics.authMs >= 0);
  assert.equal(metrics.d1Ms, 4);
  assert.ok(metrics.handlerMs >= 0);
  assert.ok(metrics.totalMs >= metrics.authMs);
});

test('withD1Timing 不改变查询语义且累计等待 D1 的时间', async () => {
  const calls = { prepare: 0, bind: 0, first: 0, all: 0, run: 0, batch: 0 };
  const statement = {
    bind(..._values: unknown[]) { calls.bind++; return statement; },
    async first() { calls.first++; await new Promise((resolve) => setTimeout(resolve, 10)); return { id: 1 }; },
    async all() { calls.all++; return { results: [{ id: 2 }] }; },
    async run() { calls.run++; return { meta: { changes: 1 } }; },
  };
  const rawStatements: unknown[] = [];
  const DB = {
    prepare() { calls.prepare++; return statement; },
    async batch(statements: unknown[]) { calls.batch++; rawStatements.push(...statements); return [{ success: true }]; },
  };
  const timing = new ApiTiming();
  const env = withD1Timing({ DB, APP_ORIGIN: 'https://ssh.example.com' } as never, timing);
  const wrapped = env as unknown as { DB: typeof DB; APP_ORIGIN: string };
  assert.equal(wrapped.APP_ORIGIN, 'https://ssh.example.com');
  assert.deepEqual(await wrapped.DB.prepare('SELECT 1').bind('x').first(), { id: 1 });
  assert.deepEqual(await wrapped.DB.prepare('SELECT 2').all(), { results: [{ id: 2 }] });
  assert.deepEqual(await wrapped.DB.prepare('UPDATE 1').run(), { meta: { changes: 1 } });
  const preparedA = wrapped.DB.prepare('A');
  const preparedB = wrapped.DB.prepare('B');
  assert.deepEqual(await wrapped.DB.batch([preparedA, preparedB]), [{ success: true }]);
  assert.equal(rawStatements.length, 2);
  assert.equal(rawStatements[0], statement, 'batch 必须收到未包裹的原始 statement');
  assert.equal(rawStatements[1], statement);
  assert.deepEqual(calls, { prepare: 5, bind: 1, first: 1, all: 1, run: 1, batch: 1 });
  const metrics = timing.snapshot();
  assert.ok(metrics.d1Ms >= 5, `expected measured D1 wait, got ${metrics.d1Ms}`);
});

test('连接阶段计时累加各阶段并输出数值快照', () => {
  const tracker = new ConnectionTimingTracker(0);
  tracker.add('dns', 12.4);
  tracker.add('tcp', 30.6);
  tracker.add('kex', 40);
  tracker.add('auth', 20);
  tracker.add('channel', 10);
  tracker.add('dns', -5);
  const snapshot = tracker.snapshot(120);
  assert.deepEqual(snapshot, {
    dnsMs: 12, tcpMs: 31, kexMs: 40, authMs: 20, channelMs: 10, totalMs: 120,
  });
  for (const value of Object.values(snapshot)) assert.equal(typeof value, 'number');
});
