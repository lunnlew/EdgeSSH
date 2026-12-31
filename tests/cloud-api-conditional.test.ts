import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: `export * from './frontend/src/shared/cloud-api.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  plugins: [{
    name: 'stub-css',
    setup(builder) {
      builder.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' }));
    },
  }],
  define: { 'import.meta.env.DEV': 'false' },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const cloudApi = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

interface FetchCall {
  path: string;
  init: RequestInit;
}

function installFetch(handler: (path: string, init: RequestInit) => Response | Promise<Response>, context: { after(fn: () => void): void }) {
  const calls: FetchCall[] = [];
  const previous = globalThis.fetch;
  context.after(() => { globalThis.fetch = previous; });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ path, init: init ?? {} });
    return await handler(path, init ?? {});
  }) as typeof fetch;
  return calls;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function notModifiedResponse(etag: string): Response {
  return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } });
}

function host(id: string) {
  return {
    id, name: id, group: 'g', host: '8.8.8.8', port: 22, username: 'root',
    authMethod: 'password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
    fingerprint: '', location: null, sessionPlacement: 'auto', system: null, hasCredential: true, updatedAt: 1,
  };
}

function statusResult(hostId: string) {
  return { status: 'online', scope: 'target', host: '8.8.8.8', port: 22, checkedAt: 123, latencyMs: 12 };
}

test('listHosts 使用 ETag 条件请求并在 304 时复用旧数据', async (context) => {
  cloudApi.resetHostListCacheForTests();
  let version = 1;
  const calls = installFetch((_path, init) => {
    const headers = new Headers(init.headers);
    const ifNoneMatch = headers.get('If-None-Match');
    if (ifNoneMatch === `"v${version}"`) return notModifiedResponse(`"v${version}"`);
    if (ifNoneMatch) return jsonResponse({ hosts: [host(`a${version}`)] }, 200, { ETag: `"v${version}"` });
    return jsonResponse({ hosts: [host(`a${version}`)] }, 200, { ETag: `"v${version}"` });
  }, context);

  const first = await cloudApi.listHosts();
  assert.deepEqual(first.map((item: any) => item.id), ['a1']);
  assert.equal(new Headers(calls[0].init.headers).get('If-None-Match'), null);
  assert.equal(calls[0].path, '/api/hosts');

  const second = await cloudApi.listHosts();
  assert.equal(second, first, '304 复用同一缓存数组，不重建列表');
  assert.equal(new Headers(calls[1].init.headers).get('If-None-Match'), '"v1"');

  version = 2;
  const third = await cloudApi.listHosts();
  assert.deepEqual(third.map((item: any) => item.id), ['a2']);
  assert.notEqual(third, first);
  assert.equal(new Headers(calls[2].init.headers).get('If-None-Match'), '"v1"');
  await cloudApi.listHosts();
  assert.equal(new Headers(calls[3].init.headers).get('If-None-Match'), '"v2"');
});

test('listHosts 缓存丢失时收到 304 会退化为一次无条件拉取', async (context) => {
  cloudApi.resetHostListCacheForTests();
  let count = 0;
  const calls = installFetch((_path, init) => {
    count++;
    const ifNoneMatch = new Headers(init.headers).get('If-None-Match');
    if (!ifNoneMatch && count === 1) return notModifiedResponse('"stale"');
    return jsonResponse({ hosts: [host('fresh')] }, 200, { ETag: '"fresh"' });
  }, context);
  const hosts = await cloudApi.listHosts();
  assert.deepEqual(hosts.map((item: any) => item.id), ['fresh']);
  assert.equal(calls.length, 2);
  assert.equal(new Headers(calls[1].init.headers).get('If-None-Match'), null);
});

test('apiRequest 支持自定义请求头并识别 304，api 保持原有数据类型', async (context) => {
  cloudApi.resetHostListCacheForTests();
  const calls = installFetch((path, init) => {
    if (path === '/api/custom') {
      assert.equal(new Headers(init.headers).get('If-None-Match'), '"x"');
      assert.equal(new Headers(init.headers).get('Content-Type'), 'application/json');
      return notModifiedResponse('"x"');
    }
    return jsonResponse({ ok: true });
  }, context);
  const result = await cloudApi.apiRequest('/api/custom', 'POST', { value: 1 }, {
    headers: { 'If-None-Match': '"x"' },
  });
  assert.equal(result.notModified, true);
  assert.equal(result.data, null);
  assert.equal(result.etag, '"x"');
  assert.equal(calls[0].path, '/api/custom');
  assert.equal(calls[0].init.method, 'POST');

  const data = await cloudApi.api<{ ok: boolean }>('/api/other');
  assert.deepEqual(data, { ok: true });
});

test('probeHostStatusBatch 去重、聚合结果并过滤非法项', async (context) => {
  cloudApi.resetHostListCacheForTests();
  const calls = installFetch((path, init) => {
    assert.equal(path, '/api/hosts/status');
    assert.equal(init.method, 'POST');
    const body = JSON.parse(String(init.body)) as { ids: string[] };
    const results: Record<string, unknown> = {};
    for (const id of body.ids) {
      results[id] = statusResult(id);
    }
    if (body.ids.includes('bad-shape')) results['bad-shape'] = { status: 'bogus' };
    return jsonResponse({ results });
  }, context);

  const ids = Array.from({ length: 50 }, (_, index) => `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`);
  ids.push(ids[0]); // 重复 ID 只发送一次
  const results = await cloudApi.probeHostStatusBatch(ids);
  assert.equal(calls.length, 1);
  const body = JSON.parse(String(calls[0].init.body)) as { ids: string[] };
  assert.equal(body.ids.length, 50);
  assert.equal(Object.keys(results).length, 50);
  assert.equal(results[ids[0]].status, 'online');
  assert.equal(results[ids[49]].status, 'online');

  const invalid = await cloudApi.probeHostStatusBatch(['bad-shape']);
  assert.deepEqual(invalid, {});
  // 空列表不发请求。
  const before = calls.length;
  assert.deepEqual(await cloudApi.probeHostStatusBatch([]), {});
  assert.equal(calls.length, before);

  installFetch(() => jsonResponse({ nope: true }), context);
  await assert.rejects(cloudApi.probeHostStatusBatch([ids[0]]), (error: any) => error.status === 502);
});

test('probeHostStatusBatch 透传 404/405 供调用方回退单主机探测', async (context) => {
  cloudApi.resetHostListCacheForTests();
  installFetch(() => jsonResponse({ error: '接口不存在。' }, 404), context);
  await assert.rejects(
    cloudApi.probeHostStatusBatch(['22222222-2222-4222-8222-000000000001']),
    (error: any) => error.status === 404,
  );
});
