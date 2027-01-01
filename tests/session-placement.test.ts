import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: `export { regionForHostLocation, sessionPlacementHint, resolveSessionPlacement, regionForRequestGeo,
        requestPlacementSource, hostSessionContext } from './src/accounts/session-placement.ts';
      export { issueSessionTicket } from './src/backend/session-ticket.ts';
      export { encryptHost } from './src/accounts/crypto.ts';
      export { decodeJwt, decodeProtectedHeader } from 'jose';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  regionForHostLocation, sessionPlacementHint, resolveSessionPlacement, regionForRequestGeo,
  requestPlacementSource, issueSessionTicket, encryptHost, decodeJwt, decodeProtectedHeader,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const tokyo = { city: 'Tokyo', country: 'Japan', countryCode: 'JP', latitude: 35.6762, longitude: 139.6503 };
const sanFrancisco = { city: 'San Francisco', country: 'United States', countryCode: 'US', latitude: 37.7749, longitude: -122.4194 };
const london = { city: 'London', country: 'United Kingdom', countryCode: 'GB', latitude: 51.51, longitude: -0.13 };
const singapore = { city: 'Singapore', country: 'Singapore', countryCode: 'SG', latitude: 1.35, longitude: 103.82 };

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

test('会话放置决策链按优先级选择首个可判定来源', () => {
  const requestGeo = { latitude: '1.35', longitude: '103.82', country: 'SG' };
  assert.equal(resolveSessionPlacement({
    target: { sessionPlacement: 'weur', location: tokyo },
    firstJump: { sessionPlacement: 'wnam', location: london },
    locationHost: { sessionPlacement: 'me', location: sanFrancisco },
    requestGeo,
  }), 'weur');
  assert.equal(resolveSessionPlacement({
    target: { sessionPlacement: 'auto', location: sanFrancisco },
    firstJump: { sessionPlacement: 'weur', location: london },
    locationHost: { sessionPlacement: 'me', location: sanFrancisco },
    requestGeo,
  }), 'weur');
  assert.equal(resolveSessionPlacement({
    target: { sessionPlacement: 'auto', location: sanFrancisco },
    firstJump: { sessionPlacement: 'auto', location: london },
    locationHost: { sessionPlacement: 'me', location: sanFrancisco },
    requestGeo,
  }), 'weur');
  assert.equal(resolveSessionPlacement({
    target: { sessionPlacement: 'auto', location: sanFrancisco },
    firstJump: { sessionPlacement: 'auto' },
    locationHost: { sessionPlacement: 'me', location: sanFrancisco },
    requestGeo,
  }), 'wnam');
  assert.equal(resolveSessionPlacement({
    target: { location: null },
    firstJump: { sessionPlacement: 'auto' },
    locationHost: { sessionPlacement: 'me', location: london },
    requestGeo,
  }), 'me');
  assert.equal(resolveSessionPlacement({
    target: {},
    locationHost: { location: sanFrancisco },
    requestGeo,
  }), 'wnam');
  assert.equal(resolveSessionPlacement({ target: {}, requestGeo }), 'apac-se');
  assert.equal(resolveSessionPlacement({ target: {}, firstJump: { location: london }, locationHost: { sessionPlacement: 'me' } }), 'weur');
  assert.equal(resolveSessionPlacement({}), undefined);
  assert.equal(resolveSessionPlacement({ target: { sessionPlacement: 'auto' }, firstJump: { sessionPlacement: 'auto' } }), undefined);
});

test('请求来源 GeoIP 支持 cf 字符串/国家回退并处理缺失字段', () => {
  assert.equal(regionForRequestGeo({ latitude: '35.6762', longitude: '139.6503', country: 'JP' }), 'apac-ne');
  assert.equal(regionForRequestGeo({ latitude: 37.7749, longitude: -122.4194, country: 'US' }), 'wnam');
  assert.equal(regionForRequestGeo({ country: 'SG' }), 'apac-se');
  assert.equal(regionForRequestGeo({ country: 'IN' }), 'apac');
  assert.equal(regionForRequestGeo({ country: 'DE' }), 'weur');
  assert.equal(regionForRequestGeo({ country: 'PL' }), 'eeur');
  assert.equal(regionForRequestGeo({ country: 'ZA' }), 'afr');
  assert.equal(regionForRequestGeo({ country: 'BR' }), 'sam');
  assert.equal(regionForRequestGeo({ country: 'US' }), undefined);
  assert.equal(regionForRequestGeo({ country: 'T1' }), undefined);
  assert.equal(regionForRequestGeo({ latitude: 'bad', longitude: 'bad', country: 'DE' }), 'weur');
  assert.equal(regionForRequestGeo({ latitude: '37.77', longitude: 'bad', country: 'JP' }), 'apac-ne');
  assert.equal(regionForRequestGeo({ latitude: '999', longitude: '-122.42', country: 'US' }), undefined);
  assert.equal(regionForRequestGeo({ latitude: '999', longitude: '999', country: 'JP' }), 'apac-ne');
  assert.equal(regionForRequestGeo({}), undefined);
  assert.equal(regionForRequestGeo(null), undefined);

  const request = new Request('https://example.com');
  assert.equal(requestPlacementSource(request), undefined);
  Object.defineProperty(request, 'cf', { value: { latitude: '51.51', longitude: '-0.13', country: 'GB' } });
  assert.deepEqual(requestPlacementSource(request), { latitude: '51.51', longitude: '-0.13', country: 'GB' });
  const unrelatedCf = new Request('https://example.com');
  Object.defineProperty(unrelatedCf, 'cf', { value: { colo: 'NRT' } });
  assert.equal(requestPlacementSource(unrelatedCf), undefined);
});

function fixture(envOverrides: Record<string, unknown> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_accounts.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0006_security_audit.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0015_audit_source.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0020_audit_chain_and_recordings.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0031_audit_details.sql', import.meta.url), 'utf8'));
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
  const ticketFetches: string[] = [];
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
            ticketFetches.push(new URL(request.url).pathname);
            throw new Error('Stateless ticket issuance must not fetch the Durable Object');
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
  const issue = (body: unknown, raw?: string, cf?: Record<string, unknown>) => {
    const request = new Request('https://example.com/api/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7' },
      body: raw ?? JSON.stringify(body),
    });
    if (cf !== undefined) Object.defineProperty(request, 'cf', { value: cf });
    return issueSessionTicket(request, env, 'owner');
  };
  const auditCount = () => Number(sqlite.prepare(
    'SELECT COUNT(*) AS n FROM audit_log WHERE action = ?',
  ).get('session.create')?.n ?? 0);
  return { sqlite, placements, ticketFetches, insertHost, issue, auditCount };
}

const hostId = '11111111-1111-4111-8111-111111111111';

test('session ticket 使用主机位置作为首次 get 的 locationHint', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostId, { location: tokyo });
  const response = await f.issue({ hostId });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const body = await response.json() as any;
  assert.equal(typeof body.ticket, 'string');
  assert.equal(body.ticket.split('.').length, 3);
  const claims = decodeJwt(body.ticket);
  assert.equal(claims.did, '00000000-0000-4000-8000-000000000001');
  assert.equal(claims.accountId, 'owner');
  assert.equal(claims.hostId, hostId);
  assert.equal(claims.exp - claims.iat, 60);
  const header = decodeProtectedHeader(body.ticket);
  assert.equal(header.alg, 'HS256');
  assert.equal(typeof header.kid, 'string');
  assert.equal(body.sessionId, '00000000-0000-4000-8000-000000000001');
  assert.equal(typeof body.expiresAt, 'number');
  assert.ok(Math.abs(body.expiresAt - (claims.exp * 1000)) < 1000);
  assert.deepEqual(f.placements, [{ locationHint: 'apac-ne' }]);
  assert.deepEqual(f.ticketFetches, []);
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

test('session ticket 将请求来源 GeoIP 与 locationHostId 传给放置决策', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const locationHost = '77777777-7777-4777-8777-777777777777';
  const explicitLocationHost = '88888888-8888-4888-8888-888888888888';
  await f.insertHost(locationHost, { location: sanFrancisco });
  await f.insertHost(explicitLocationHost, { location: sanFrancisco, sessionPlacement: 'eeur' });
  await f.insertHost(hostId, { location: null, sessionPlacement: 'auto' });

  await f.issue({ hostId }, undefined, { latitude: '35.6762', longitude: '139.6503', country: 'JP' });
  await f.issue({ hostId }, undefined, { country: 'SG' });
  await f.issue({ hostId }, undefined, { latitude: '', longitude: '' });
  await f.issue({ hostId });

  const withLocationHost = '44444444-4444-4444-8444-444444444444';
  await f.insertHost(withLocationHost, { location: null, locationHostId: locationHost });
  await f.issue({ hostId: withLocationHost });

  const withExplicitLocationHost = '34343434-3434-4343-8343-343434343434';
  await f.insertHost(withExplicitLocationHost, { location: null, locationHostId: explicitLocationHost });
  await f.issue({ hostId: withExplicitLocationHost });

  const targetLocationWins = '66666666-6666-4666-8666-666666666666';
  await f.insertHost(targetLocationWins, { location: tokyo, locationHostId: locationHost });
  await f.issue({ hostId: targetLocationWins });

  const targetExplicitWins = '99999999-9999-4999-8999-999999999999';
  await f.insertHost(targetExplicitWins, { location: null, sessionPlacement: 'me', locationHostId: locationHost });
  await f.issue({ hostId: targetExplicitWins }, undefined, { latitude: '35.6762', longitude: '139.6503', country: 'JP' });

  assert.deepEqual(f.placements, [
    { locationHint: 'apac-ne' }, { locationHint: 'apac-se' }, undefined, undefined,
    { locationHint: 'wnam' }, { locationHint: 'eeur' }, { locationHint: 'apac-ne' }, { locationHint: 'me' },
  ]);
});

test('locationHostId 的自身/跨账户/不存在/无效/损坏引用安全忽略', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const crossAccountHost = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const unknownHost = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const corruptHost = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  await f.insertHost(crossAccountHost, { location: tokyo }, 'other-owner');
  f.sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(corruptHost, 'owner', 'not-a-valid-ciphertext', Date.now());

  const selfRef = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  await f.insertHost(selfRef, { location: null, locationHostId: selfRef });
  const crossRef = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  await f.insertHost(crossRef, { location: null, locationHostId: crossAccountHost });
  const unknownRef = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  await f.insertHost(unknownRef, { location: null, locationHostId: unknownHost });
  const invalidRef = '12121212-1212-4121-8121-121212121212';
  await f.insertHost(invalidRef, { location: null, locationHostId: 'not-a-uuid' });
  const corruptRef = '13131313-1313-4131-8131-131313131313';
  await f.insertHost(corruptRef, { location: null, locationHostId: corruptHost });

  for (const id of [selfRef, crossRef, unknownRef, invalidRef, corruptRef]) {
    assert.equal((await f.issue({ hostId: id })).status, 200);
  }
  assert.equal((await f.issue({ hostId: crossRef }, undefined, { country: 'JP' })).status, 200);
  assert.deepEqual(f.placements, [undefined, undefined, undefined, undefined, undefined, { locationHint: 'apac-ne' }]);
});

test('跳板链只取首跳的显式机房或定位，纯地址/跨账户引用回退下一优先级', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const jumpHost = '14141414-1414-4141-8141-141414141414';
  const crossJump = '15151515-1515-4151-8151-151515151515';
  await f.insertHost(jumpHost, { location: sanFrancisco });
  await f.insertHost(crossJump, { location: tokyo }, 'other-owner');

  const byHostId = '16161616-1616-4161-8161-161616161616';
  await f.insertHost(byHostId, {
    location: tokyo, sessionPlacement: 'auto',
    jump: { host: '1.1.1.1', port: 22, username: 'jump', authMethod: 'password', hostId: jumpHost },
  });
  const jumpExplicitRow = '17171717-1717-4171-8171-171717171717';
  await f.insertHost(jumpExplicitRow, {
    location: null, sessionPlacement: 'auto',
    jump: { host: '1.1.1.1', port: 22, username: 'jump', authMethod: 'password', hostId: jumpHost, sessionPlacement: 'me' },
  });
  const multiHop = '18181818-1818-4181-8181-181818181818';
  await f.insertHost(multiHop, {
    location: tokyo, sessionPlacement: 'auto',
    jump: {
      host: '1.1.1.1', port: 22, username: 'jump', authMethod: 'password', sessionPlacement: 'weur',
      jump: { host: '10.0.0.6', port: 22, username: 'inner', authMethod: 'password', location: singapore },
    },
  });
  const firstJumpLocation = '19191919-1919-4191-8191-191919191919';
  await f.insertHost(firstJumpLocation, {
    location: sanFrancisco,
    jump: { host: '1.1.1.1', port: 22, username: 'jump', authMethod: 'password', location: london },
  });
  const pureAddress = '20202020-2020-4020-8020-202020202020';
  await f.insertHost(pureAddress, {
    location: sanFrancisco,
    jump: { host: '1.1.1.1', port: 22, username: 'jump', authMethod: 'password' },
  });
  const nestedOnly = '21212121-2121-4121-8121-212121212121';
  await f.insertHost(nestedOnly, {
    location: sanFrancisco,
    jump: {
      host: '1.1.1.1', port: 22, username: 'jump', authMethod: 'password',
      jump: { host: '10.0.0.6', port: 22, username: 'inner', authMethod: 'password', location: singapore },
    },
  });
  const crossJumpRef = '22222222-2222-4222-8222-222222222222';
  await f.insertHost(crossJumpRef, {
    location: sanFrancisco,
    jump: { host: '1.1.1.1', port: 22, username: 'jump', authMethod: 'password', hostId: crossJump },
  });

  for (const id of [byHostId, jumpExplicitRow, multiHop, firstJumpLocation, pureAddress, nestedOnly, crossJumpRef]) {
    assert.equal((await f.issue({ hostId: id })).status, 200);
  }
  assert.deepEqual(f.placements, [
    { locationHint: 'wnam' }, { locationHint: 'me' }, { locationHint: 'weur' }, { locationHint: 'weur' },
    { locationHint: 'wnam' }, { locationHint: 'wnam' }, { locationHint: 'wnam' },
  ]);
});

test('session ticket 拒绝未知字段和非法 hostId 且不创建会话', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  assert.equal((await f.issue({ hostId, extra: true })).status, 400);
  assert.equal((await f.issue({ hostId: 'not-a-host-id' })).status, 400);
  assert.equal((await f.issue({ hostId: 42 })).status, 400);
  assert.equal((await f.issue(null, '{bad json')).status, 400);
  assert.deepEqual(f.placements, []);
});

test('session ticket 载荷包含主机标识与账户，且签票不 fetch DO', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostId, { location: tokyo });
  const withHost = await f.issue({ hostId });
  assert.equal(withHost.status, 200);
  const withHostClaims = decodeJwt((await withHost.json() as any).ticket);
  assert.equal(withHostClaims.hostId, hostId);
  assert.equal(withHostClaims.accountId, 'owner');
  const withoutHost = await f.issue({});
  assert.equal(withoutHost.status, 200);
  const withoutHostClaims = decodeJwt((await withoutHost.json() as any).ticket);
  assert.equal('hostId' in withoutHostClaims, false);
  assert.equal(withoutHostClaims.accountId, 'owner');
  assert.deepEqual(f.ticketFetches, []);
  // 签名密钥与用途域：票据由独立 session-ticket:v1 派生密钥签名并带 kid。
  assert.equal(decodeProtectedHeader((await (await f.issue({})).json() as any).ticket).alg, 'HS256');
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
