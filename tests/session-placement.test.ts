import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: `export { regionForHostLocation, sessionPlacementHint } from './src/accounts/session-placement.ts';
      export { issueSessionTicket } from './src/backend/session-ticket.ts';
      export { encryptHost } from './src/accounts/crypto.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { regionForHostLocation, sessionPlacementHint, issueSessionTicket, encryptHost } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const tokyo = { city: 'Tokyo', country: 'Japan', countryCode: 'JP', latitude: 35.6762, longitude: 139.6503 };
const sanFrancisco = { city: 'San Francisco', country: 'United States', countryCode: 'US', latitude: 37.7749, longitude: -122.4194 };

test('主机位置映射到 Cloudflare Durable Object 区域', () => {
  const samples: [Record<string, unknown>, string | undefined][] = [
    [{ city: 'New York', country: 'United States', countryCode: 'US', latitude: 40.71, longitude: -74.01 }, 'enam'],
    [sanFrancisco, 'wnam'],
    [{ city: 'São Paulo', country: 'Brazil', countryCode: 'BR', latitude: -23.55, longitude: -46.63 }, 'sam'],
    [{ city: 'London', country: 'United Kingdom', countryCode: 'GB', latitude: 51.51, longitude: -0.13 }, 'weur'],
    [{ city: 'Warsaw', country: 'Poland', countryCode: 'PL', latitude: 52.23, longitude: 21.01 }, 'eeur'],
    [tokyo, 'apac-ne'],
    [{ city: 'Singapore', country: 'Singapore', countryCode: 'SG', latitude: 1.35, longitude: 103.82 }, 'apac-se'],
    [{ city: 'Mumbai', country: 'India', countryCode: 'IN', latitude: 19.08, longitude: 72.88 }, 'apac'],
    [{ city: 'Sydney', country: 'Australia', countryCode: 'AU', latitude: -33.87, longitude: 151.21 }, 'oc'],
    [{ city: 'Dubai', country: 'United Arab Emirates', countryCode: 'AE', latitude: 25.2, longitude: 55.27 }, 'me'],
    [{ city: 'Johannesburg', country: 'South Africa', countryCode: 'ZA', latitude: -26.2, longitude: 28.05 }, 'afr'],
    [{ city: 'Antarctica', country: 'Antarctica', countryCode: 'AQ', latitude: -80, longitude: 0 }, undefined],
  ];
  for (const [location, expected] of samples) assert.equal(regionForHostLocation(location), expected, String(location.city));
  assert.equal(regionForHostLocation(null), undefined);
  assert.equal(regionForHostLocation({ ...tokyo, latitude: Number.NaN }), undefined);
  assert.equal(sessionPlacementHint('weur', tokyo), 'weur');
  assert.equal(sessionPlacementHint('auto', tokyo), 'apac-ne');
  assert.equal(sessionPlacementHint(undefined, tokyo), 'apac-ne');
});

function fixture(envOverrides: Record<string, unknown> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_accounts.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0006_security_audit.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0015_audit_source.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0020_audit_chain_and_recordings.sql', import.meta.url), 'utf8'));
  const prepare = (sql: string) => {
    let params: any[] = [];
    const query = sqlite.prepare(sql);
    const statement = {
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const secret = Buffer.alloc(32, 11).toString('base64');
  const placements: unknown[] = [];
  const ticketHeaders: Record<string, string>[] = [];
  let sequence = 0;
  const env = {
    ENCRYPTION_KEY: secret,
    DB: { prepare },
    SSH_SESSIONS: {
      newUniqueId() {
        sequence++;
        const value = `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
        return { toString: () => value };
      },
      get(_id: unknown, options?: unknown) {
        placements.push(options);
        return {
          async fetch(request: Request) {
            assert.equal(new URL(request.url).pathname, '/ticket');
            ticketHeaders.push(Object.fromEntries(request.headers.entries()));
            return Response.json({ ticket: `ticket-${sequence}`, expiresAt: Date.now() + 60_000 });
          },
        };
      },
    },
    ...envOverrides,
  };
  const insertHost = async (id: string, payload: Record<string, unknown>, accountId = 'owner') => {
    const encrypted = await encryptHost(payload, secret, accountId, id);
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, accountId, encrypted, Date.now());
  };
  const issue = (body: unknown, raw?: string) => issueSessionTicket(new Request('https://example.com/api/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7' },
    body: raw ?? JSON.stringify(body),
  }), env, 'owner');
  const auditCount = () => Number(sqlite.prepare(
    'SELECT COUNT(*) AS n FROM audit_log WHERE action = ?',
  ).get('session.create')?.n ?? 0);
  return { sqlite, placements, ticketHeaders, insertHost, issue, auditCount };
}

const hostId = '11111111-1111-4111-8111-111111111111';

test('session ticket 使用主机位置作为首次 get 的 locationHint', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostId, { location: tokyo });
  const response = await f.issue({ hostId });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const body = await response.json() as any;
  assert.equal(body.ticket, 'ticket-1');
  assert.equal(body.sessionId, '00000000-0000-4000-8000-000000000001');
  assert.equal(typeof body.expiresAt, 'number');
  assert.deepEqual(f.placements, [{ locationHint: 'apac-ne' }]);
});

test('显式会话机房偏好覆盖定位结果，旧主机缺少偏好时按 auto 推导', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const europeHost = '22222222-2222-4222-8222-222222222222';
  const legacyHost = '33333333-3333-4333-8333-333333333333';
  await f.insertHost(hostId, { sessionPlacement: 'weur', location: tokyo });
  await f.insertHost(europeHost, { sessionPlacement: 'auto', location: tokyo });
  await f.insertHost(legacyHost, { location: sanFrancisco });
  await f.issue({ hostId });
  await f.issue({ hostId: europeHost });
  await f.issue({ hostId: legacyHost });
  assert.deepEqual(f.placements, [
    { locationHint: 'weur' }, { locationHint: 'apac-ne' }, { locationHint: 'wnam' },
  ]);
});

test('未提供 hostId、定位缺失、未知主机或跨账户主机均使用默认放置', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const noLocation = '44444444-4444-4444-8444-444444444444';
  const otherOwner = '55555555-5555-4555-8555-555555555555';
  const unknown = '66666666-6666-4666-8666-666666666666';
  await f.insertHost(noLocation, { location: null });
  await f.insertHost(otherOwner, { location: tokyo }, 'other-owner');
  await f.issue({});
  await f.issue({ hostId: noLocation });
  await f.issue({ hostId: unknown });
  await f.issue({ hostId: otherOwner });
  assert.deepEqual(f.placements, [undefined, undefined, undefined, undefined]);
});

test('session ticket 拒绝未知字段和非法 hostId 且不创建会话', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  assert.equal((await f.issue({ hostId, extra: true })).status, 400);
  assert.equal((await f.issue({ hostId: 'not-a-host-id' })).status, 400);
  assert.equal((await f.issue({ hostId: 42 })).status, 400);
  assert.equal((await f.issue(null, '{bad json')).status, 400);
  assert.deepEqual(f.placements, []);
});

test('session ticket 仅在提供 hostId 时附带可观测性主机标识头', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostId, { location: tokyo });
  assert.equal((await f.issue({ hostId })).status, 200);
  assert.equal((await f.issue({})).status, 200);
  assert.equal(f.ticketHeaders[0]['x-host-id'], hostId);
  assert.equal('x-host-id' in f.ticketHeaders[1], false);
  assert.equal(f.ticketHeaders[1]['x-account-id'], 'owner');
});

test('session.create 审计：缺省逐条记录（保持现有行为）', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostId, { location: tokyo });
  await f.issue({ hostId });
  await f.issue({});
  assert.equal(f.auditCount(), 2);
});

test('session.create 审计：AUDIT_SESSION_CREATE=off 不记录，其余审计动作不受影响', async (context) => {
  const f = fixture({ AUDIT_SESSION_CREATE: 'off' }); context.after(() => f.sqlite.close());
  await f.insertHost(hostId, { location: tokyo });
  await f.issue({ hostId });
  await f.issue({});
  assert.equal(f.auditCount(), 0);
});

test('session.create 审计：AUDIT_SESSION_CREATE=N 时每 N 条记录 1 条', async (context) => {
  const f = fixture({ AUDIT_SESSION_CREATE: '3' }); context.after(() => f.sqlite.close());
  await f.insertHost(hostId, { location: tokyo });
  for (let i = 0; i < 6; i++) await f.issue({});
  assert.equal(f.auditCount(), 2);
});
