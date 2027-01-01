import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import { encryptHost } from '../src/accounts/crypto.ts';

const bundle = await build({
  stdin: {
    contents: `export { hostsRoute } from './src/accounts/hosts.ts';
      export { computeHostListEtag, ifNoneMatchMatches } from './src/accounts/host-etag.ts';
      export { hostProbeTarget, probeHostTarget } from './src/backend/host-status.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  plugins: [{ name: 'mock-sockets', setup(build) {
    build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
    build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
      contents: `export function connect(hostname, options) {
        if (typeof globalThis.__hostStatusConnect !== 'function') throw new Error('Mock socket connector is not configured');
        return globalThis.__hostStatusConnect(hostname, options);
      }`,
    }));
  } }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { hostsRoute, computeHostListEtag, ifNoneMatchMatches } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const encryptionKey = Buffer.alloc(32, 17).toString('base64');

type SocketGlobal = {
  __hostStatusConnect?: (address: { hostname: string; port: number }, options: Record<string, unknown>) => unknown;
};

function fakeSocket(outcome: 'open' | 'refused') {
  return {
    opened: outcome === 'open'
      ? Promise.resolve({ remoteAddress: '8.8.8.8:22' })
      : Promise.reject(new Error('connect ECONNREFUSED 8.8.8.8:22')),
    closed: Promise.resolve(),
    close() { return Promise.resolve(); },
  };
}

function useSocket(
  context: { after(fn: () => void): void },
  handler: (address: { hostname: string; port: number }) => unknown,
) {
  const previous = (globalThis as unknown as SocketGlobal).__hostStatusConnect;
  context.after(() => {
    if (previous) (globalThis as unknown as SocketGlobal).__hostStatusConnect = previous;
    else delete (globalThis as unknown as SocketGlobal).__hostStatusConnect;
  });
  (globalThis as unknown as SocketGlobal).__hostStatusConnect = (address) => handler(address);
}

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_accounts.sql', '0005_keychain.sql', '0006_security_audit.sql', '0010_host_metadata.sql', '0015_audit_source.sql', '0016_metadata_index.sql', '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql']) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  const prepare = (sql: string) => {
    let params: any[] = [];
    const query = sqlite.prepare(sql);
    const statement: any = {
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const env = { ENCRYPTION_KEY: encryptionKey, DB: { prepare } };
  const route = (
    method: string, path: string, body?: unknown,
    options: { headers?: Record<string, string>; accountId?: string; cliToken?: any } = {},
  ) => {
    const headers = new Headers(options.headers);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    return hostsRoute(new Request(`https://example.com${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    }), env, options.accountId ?? 'owner', new URL(`https://example.com${path}`).pathname, options.cliToken);
  };
  const addHost = async (
    id: string, overrides: Record<string, unknown> = {}, options: { accountId?: string; updatedAt?: number } = {},
  ) => {
    const accountId = options.accountId ?? 'owner';
    const payload = {
      name: '测试主机', group: '个人', host: '8.8.8.8', port: 22, username: 'root',
      authMethod: 'password', password: 'test-password', initialCommand: '',
      termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '', location: null,
      locationCheckedAt: Date.now(), sessionPlacement: 'auto', system: null, ...overrides,
    };
    const encrypted = await encryptHost(payload, encryptionKey, accountId, id);
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, accountId, encrypted, options.updatedAt ?? Date.now());
    return payload;
  };
  const corruptHost = (id: string) => {
    sqlite.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', id);
  };
  return { sqlite, env, route, addHost, corruptHost };
}

function hostId(n: number): string {
  return `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;
}

function readToken(actions: string[], hostIds: string[] | null = null) {
  return { id: 'tok-test', name: 'test', actions, hostIds, expiresAt: Date.now() + 60_000, createdAt: Date.now() };
}

test('host ETag helper is stable across order and isolated by account', async () => {
  const hosts = [
    { id: 'b', updatedAt: 2, name: 'B' },
    { id: 'a', updatedAt: 1, name: 'A' },
  ];
  const reversed = [...hosts].reverse();
  const first = await computeHostListEtag('owner', hosts);
  assert.match(first, /^"[0-9a-f]{64}"$/);
  assert.equal(await computeHostListEtag('owner', reversed), first);
  assert.notEqual(await computeHostListEtag('someone-else', hosts), first);
  assert.notEqual(await computeHostListEtag('owner', [{ ...hosts[0], name: 'changed' }]), first);
});

test('If-None-Match 解析：弱标签、多值与通配符匹配并拒绝畸形输入', () => {
  const etag = '"abc123"';
  assert.equal(ifNoneMatchMatches(etag, etag), true);
  assert.equal(ifNoneMatchMatches(`W/${etag}`, etag), true);
  assert.equal(ifNoneMatchMatches(`"other", ${etag}`, etag), true);
  assert.equal(ifNoneMatchMatches(`"other",W/${etag},"third"`, etag), true);
  assert.equal(ifNoneMatchMatches('*', etag), true);
  assert.equal(ifNoneMatchMatches(' * ', etag), true);
  assert.equal(ifNoneMatchMatches('"other"', etag), false);
  assert.equal(ifNoneMatchMatches('', etag), false);
  assert.equal(ifNoneMatchMatches(null, etag), false);
  assert.equal(ifNoneMatchMatches('abc123', etag), false);
  assert.equal(ifNoneMatchMatches('"a,b", "abc123"', etag), true);
  assert.equal(ifNoneMatchMatches('*, "abc123"', etag), true);
  assert.equal(ifNoneMatchMatches('*garbage', etag), false);
});

test('GET /api/hosts returns stable ETag, 304 for matching conditionals and fresh 200 after changes', async () => {
  const f = fixture();
  const id = hostId(1);
  await f.addHost(id, { name: '主机一' });

  const first = await f.route('GET', '/api/hosts');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('Cache-Control'), 'private, no-cache');
  const etag = first.headers.get('ETag');
  assert.match(etag, /^"[0-9a-f]{64}"$/);
  const body = await first.json() as any;
  assert.equal(body.hosts.length, 1);
  assert.equal(body.hosts[0].id, id);

  const repeat = await f.route('GET', '/api/hosts');
  assert.equal(repeat.headers.get('ETag'), etag);

  for (const header of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
    const conditional = await f.route('GET', '/api/hosts', undefined, { headers: { 'If-None-Match': header } });
    assert.equal(conditional.status, 304, header);
    assert.equal(conditional.headers.get('ETag'), etag);
    assert.equal(conditional.headers.get('Cache-Control'), 'private, no-cache');
    assert.equal(await conditional.text(), '');
  }

  const mismatch = await f.route('GET', '/api/hosts', undefined, { headers: { 'If-None-Match': '"nope"' } });
  assert.equal(mismatch.status, 200);
  assert.equal(mismatch.headers.get('ETag'), etag);
  assert.equal((await mismatch.json() as any).hosts.length, 1);

  // 新增主机：ETag 变化，旧条件不再命中。
  const secondId = hostId(2);
  await f.addHost(secondId, { name: '主机二' });
  const afterAdd = await f.route('GET', '/api/hosts', undefined, { headers: { 'If-None-Match': etag } });
  assert.equal(afterAdd.status, 200);
  const afterAddEtag = afterAdd.headers.get('ETag');
  assert.ok(afterAddEtag && afterAddEtag !== etag);
  assert.equal((await afterAdd.json() as any).hosts.length, 2);

  // 修改主机（即使 updated_at 与旧值同毫秒，响应内容变化也必变）。
  const updated = await f.route('PUT', `/api/hosts/${id}`, {
    name: '主机一改名', group: '个人', host: '8.8.8.8', port: 22, username: 'root',
    authMethod: 'password', password: 'test-password', initialCommand: '',
    termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
  });
  assert.equal(updated.status, 200);
  const afterUpdate = await f.route('GET', '/api/hosts', undefined, { headers: { 'If-None-Match': afterAddEtag! } });
  assert.equal(afterUpdate.status, 200);
  const afterUpdateEtag = afterUpdate.headers.get('ETag');
  assert.ok(afterUpdateEtag && afterUpdateEtag !== afterAddEtag);

  // 批量修改：ETag 变化。
  const bulk = await f.route('PATCH', '/api/hosts/bulk', { ids: [id], tags: ['prod'] });
  assert.equal(bulk.status, 200);
  const afterBulk = await f.route('GET', '/api/hosts', undefined, { headers: { 'If-None-Match': afterUpdateEtag! } });
  assert.equal(afterBulk.status, 200);
  const afterBulkEtag = afterBulk.headers.get('ETag');
  assert.ok(afterBulkEtag && afterBulkEtag !== afterUpdateEtag);

  // CSV 导入：ETag 变化。
  const imported = await f.route('POST', '/api/hosts/import', {
    csv: 'name,host,port,username\n导入主机,8.8.4.4,22,ops\n',
  });
  assert.equal(imported.status, 200);
  const afterImport = await f.route('GET', '/api/hosts', undefined, { headers: { 'If-None-Match': afterBulkEtag! } });
  assert.equal(afterImport.status, 200);
  const afterImportEtag = afterImport.headers.get('ETag');
  assert.ok(afterImportEtag && afterImportEtag !== afterBulkEtag);

  // 删除主机：ETag 变化（删除前需要关闭 MFA 校验，无 MFA 记录时直接通过）。
  const deleted = await f.route('DELETE', `/api/hosts/${secondId}`);
  assert.equal(deleted.status, 200);
  const afterDelete = await f.route('GET', '/api/hosts', undefined, { headers: { 'If-None-Match': afterImportEtag! } });
  assert.equal(afterDelete.status, 200);
  const afterDeleteEtag = afterDelete.headers.get('ETag');
  assert.ok(afterDeleteEtag && afterDeleteEtag !== afterImportEtag);
  f.sqlite.close();
});

test('GET /api/hosts ETag never matches across accounts', async () => {
  const f = fixture();
  const id = hostId(10);
  await f.addHost(id, { name: '账户 A 的主机' }, { accountId: 'owner' });
  const ownerList = await f.route('GET', '/api/hosts');
  const ownerEtag = ownerList.headers.get('ETag')!;
  assert.equal(ownerList.status, 200);

  // 另一账户即使没有主机也不命中账户 A 的 ETag。
  const otherEmpty = await f.route('GET', '/api/hosts', undefined, {
    accountId: 'someone-else', headers: { 'If-None-Match': ownerEtag },
  });
  assert.equal(otherEmpty.status, 200);
  assert.notEqual(otherEmpty.headers.get('ETag'), ownerEtag);
  assert.equal((await otherEmpty.json() as any).hosts.length, 0);

  const otherId = hostId(11);
  await f.addHost(otherId, { name: '账户 B 的主机' }, { accountId: 'someone-else' });
  const otherList = await f.route('GET', '/api/hosts', undefined, { accountId: 'someone-else' });
  const otherEtag = otherList.headers.get('ETag')!;
  // 账户 B 自己的条件请求命中 304；账户 A 的 ETag 在账户 B 下不命中。
  const otherConditional = await f.route('GET', '/api/hosts', undefined, {
    accountId: 'someone-else', headers: { 'If-None-Match': otherEtag },
  });
  assert.equal(otherConditional.status, 304);
  const cross = await f.route('GET', '/api/hosts', undefined, {
    accountId: 'owner', headers: { 'If-None-Match': otherEtag },
  });
  assert.equal(cross.status, 200);
  assert.equal((await cross.json() as any).hosts.length, 1);
  f.sqlite.close();
});

test('POST /api/hosts/status validates input, authenticates CLI read action and returns empty results for empty ids', async (context) => {
  const f = fixture();
  useSocket(context, () => fakeSocket('open'));

  await assert.rejects(f.route('GET', '/api/hosts/status'), (error: any) => error.status === 405);
  await assert.rejects(
    f.route('POST', '/api/hosts/status', { ids: [] }, { cliToken: readToken(['connect']) }),
    (error: any) => error.status === 403,
  );
  const empty = await f.route('POST', '/api/hosts/status', { ids: [] }, { cliToken: readToken(['read']) });
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await empty.json(), { results: {} });

  await assert.rejects(f.route('POST', '/api/hosts/status', { ids: 'not-array' }), (error: any) => error.status === 400);
  await assert.rejects(f.route('POST', '/api/hosts/status', { ids: ['not-a-uuid'] }), (error: any) => error.status === 400);
  await assert.rejects(f.route('POST', '/api/hosts/status', { ids: [], extra: true }), (error: any) => error.status === 400);
  const tooMany = Array.from({ length: 51 }, (_, index) => hostId(index + 100));
  await assert.rejects(f.route('POST', '/api/hosts/status', { ids: tooMany }), (error: any) => error.status === 400);
  // 50 个合法但不存在的 ID 允许通过校验，结果为省略（不泄露存在性）。
  const fifty = await f.route('POST', '/api/hosts/status', {
    ids: Array.from({ length: 50 }, (_, index) => hostId(index + 200)),
  });
  assert.equal(fifty.status, 200);
  assert.deepEqual(await fifty.json(), { results: {} });
  f.sqlite.close();
});

test('POST /api/hosts/status deduplicates ids, isolates accounts and CLI token host scope, and keeps partial failures independent', async (context) => {
  const f = fixture();
  const onlineId = hostId(20);
  const offlineId = hostId(21);
  const privateId = hostId(22);
  const corruptId = hostId(23);
  const otherAccountId = hostId(24);
  await f.addHost(onlineId, { host: '8.8.8.8', port: 22 });
  await f.addHost(offlineId, { host: '8.8.4.4', port: 2222 });
  await f.addHost(privateId, { host: '10.0.0.5', port: 22 });
  await f.addHost(corruptId, { host: '1.1.1.1', port: 22 });
  f.corruptHost(corruptId);
  await f.addHost(otherAccountId, { host: '9.9.9.9', port: 22 }, { accountId: 'someone-else' });

  const dialed: Array<{ hostname: string; port: number }> = [];
  useSocket(context, (address) => {
    dialed.push(address);
    return fakeSocket(address.hostname === '8.8.4.4' ? 'refused' : 'open');
  });

  const response = await f.route('POST', '/api/hosts/status', {
    ids: [onlineId, onlineId.toUpperCase(), offlineId, privateId, corruptId, otherAccountId, hostId(99)],
  }, { cliToken: readToken(['read']) });
  assert.equal(response.status, 200);
  const { results } = await response.json() as any;
  assert.equal(Object.keys(results).length, 3);
  assert.equal(results[onlineId].status, 'online');
  assert.equal(results[onlineId].host, '8.8.8.8');
  assert.equal(results[offlineId].status, 'offline');
  assert.equal(results[privateId].status, 'unknown');
  assert.equal(results[corruptId], undefined);
  assert.equal(results[otherAccountId], undefined);
  assert.equal(results[hostId(99)], undefined);
  // 去重后每台在线/拒绝主机各拨号一次，私网与损坏主机不拨号。
  assert.equal(dialed.filter((item) => item.hostname === '8.8.8.8').length, 1);
  assert.equal(dialed.filter((item) => item.hostname === '8.8.4.4').length, 1);
  assert.equal(dialed.some((item) => item.hostname === '10.0.0.5' || item.hostname === '1.1.1.1' || item.hostname === '9.9.9.9'), false);

  // CLI 令牌主机范围过滤：范围外 ID 与不存在 ID 一样被省略（不返回 403 泄露存在性）。
  const scopedToken = readToken(['read'], [onlineId]);
  const scoped = await f.route('POST', '/api/hosts/status', { ids: [onlineId, offlineId] }, { cliToken: scopedToken });
  assert.equal(scoped.status, 200);
  const scopedResults = (await scoped.json() as any).results;
  assert.deepEqual(Object.keys(scopedResults), [onlineId]);
  assert.equal(scopedResults[onlineId].status, 'online');
  f.sqlite.close();
});

test('POST /api/hosts/status bounds probe concurrency and rejects non-read CLI tokens', async (context) => {
  const f = fixture();
  const ids: string[] = [];
  for (let index = 0; index < 12; index++) {
    const id = hostId(300 + index);
    ids.push(id);
    await f.addHost(id, { host: `8.8.${index}.8`, port: 22 });
  }
  await assert.rejects(
    f.route('POST', '/api/hosts/status', { ids: [ids[0]] }, { cliToken: readToken(['connect']) }),
    (error: any) => error.status === 403,
  );

  const pending: Array<() => void> = [];
  let active = 0;
  let maxActive = 0;
  useSocket(context, () => {
    active++;
    maxActive = Math.max(maxActive, active);
    const opened = new Promise((resolve) => {
      pending.push(() => {
        active--;
        resolve({ remoteAddress: '8.8.8.8:22' });
      });
    });
    return { opened, closed: Promise.resolve(), close() { return Promise.resolve(); } };
  });

  const request = f.route('POST', '/api/hosts/status', { ids });
  // 等待批量探测把并发槽位填满：12 台主机应只有 8 个在途探测。
  for (let attempt = 0; attempt < 200 && pending.length < 8; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(pending.length, 8);
  assert.equal(maxActive, 8);
  // 持续释放已建立的 socket，直到全部 12 台完成。
  const drain = setInterval(() => {
    while (pending.length > 0) pending.shift()!();
  }, 1);
  const response = await request;
  clearInterval(drain);
  assert.equal(response.status, 200);
  const { results } = await response.json() as any;
  assert.equal(Object.keys(results).length, 12);
  assert.ok(Object.values(results).every((item: any) => item.status === 'online'));
  assert.equal(maxActive <= 8, true);
  f.sqlite.close();
});
