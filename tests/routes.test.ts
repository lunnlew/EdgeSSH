import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchRoute, routePath, sameRoute } from '../frontend/src/app/routes.ts';

test('前端路径路由匹配与生成一一对应', () => {
  const cases = [
    ['/', 'home', {}],
    ['/connect/alpha', 'connect', { hostId: 'alpha' }],
    ['/workspace', 'workspace', {}],
    ['/files', 'files', {}],
    ['/snippets', 'snippets', {}],
    ['/forward', 'forward', {}],
    ['/keychain', 'keychain', {}],
    ['/agent-cli', 'agent-cli', {}],
  ] as const;
  for (const [path, name, params] of cases) {
    const matched = matchRoute(path);
    assert.deepEqual(matched, { name, params });
    assert.equal(routePath(name, params), path);
    if (path !== '/') assert.equal(matchRoute(`${path}/`)?.name, name);
  }
});

test('主机直达路径编码参数并拒绝未知或残缺地址', () => {
  const hostId = '11111111-2222-4333-8444-555555555555';
  assert.equal(routePath('connect', { hostId }), `/connect/${hostId}`);
  assert.equal(matchRoute(`/connect/${encodeURIComponent('a b')}`)?.params.hostId, 'a b');
  assert.equal(routePath('connect'), '/');
  for (const path of ['/unknown', '/connect', '/connect/', '/files/extra', '/connect/%E0%A4%A', '/workspace?x=1', '//']) {
    assert.equal(matchRoute(path), null, path);
  }
  assert.equal(sameRoute({ name: 'connect', params: { hostId: 'alpha' } }, { name: 'connect', params: { hostId: 'alpha' } }), true);
  assert.equal(sameRoute({ name: 'connect', params: { hostId: 'alpha' } }, { name: 'connect', params: { hostId: 'beta' } }), false);
  assert.equal(sameRoute({ name: 'files', params: {} }, { name: 'snippets', params: {} }), false);
});
