import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: `export * from './src/types.ts'; export * from './src/accounts/hosts.ts'; export * from './src/backend/security.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  plugins: [{ name: 'no-real-sockets', setup(build) {
    build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
    build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export function connect() { throw Error("Real sockets forbidden"); }' }));
  } }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { parseConnectMessage, hostsRoute, isInternalTarget } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const jump = {
  host: 'jump.example.com', port: 2222, username: 'ops', authMethod: 'password',
  password: 'jump-secret', expectedFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};
const target = {
  host: '10.0.0.5', port: 2200, username: 'ubuntu', authMethod: 'publickey',
  privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----',
  expectedFingerprint: 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
};

test('isInternalTarget only accepts private literals and internal suffix names', () => {
  for (const host of ['10.0.0.5', '192.168.1.20', '172.16.4.3', '100.96.0.2', '100.64.0.1',
    'fd00::1', 'server.internal', 'nas.local', 'localhost']) {
    assert.equal(isInternalTarget(host), true, host);
  }
  for (const host of ['8.8.8.8', '1.1.1.1', 'example.com', 'jump.example.com']) {
    assert.equal(isInternalTarget(host), false, host);
  }
});

test('parseConnectMessage accepts single-hop jump with custom ports on both sides', () => {
  const config = parseConnectMessage({ type: 'connect', ...target, jump, cols: 120, rows: 40 });
  assert.equal(config.jump?.host, jump.host);
  assert.equal(config.jump?.port, 2222);
  assert.equal(config.jump?.password, 'jump-secret');
  assert.equal(config.host, '10.0.0.5');
  assert.equal(config.port, 2200);
});

test('parseConnectMessage rejects public or Mesh targets behind a jump host', () => {
  for (const host of ['8.8.8.8', 'example.com', '100.96.0.2']) {
    assert.throws(() => parseConnectMessage({ type: 'connect', ...target, host, jump }));
  }
});

test('parseConnectMessage rejects unsupported jump shapes', () => {
  const base = { type: 'connect', ...target };
  assert.throws(() => parseConnectMessage({ ...base, jump: { ...jump, port: 25 } }));
  assert.throws(() => parseConnectMessage({ ...base, port: 25, jump }));
  assert.throws(() => parseConnectMessage({ ...base, jump: { ...jump, jump } }),
    /Nested jump hosts must be private internal targets/);
  assert.throws(() => parseConnectMessage({ ...base, jump: { ...jump, password: undefined } }));
  assert.throws(() => parseConnectMessage({ ...base, jump: { ...jump, expectedFingerprint: 'bad' } }));
  assert.throws(() => parseConnectMessage({ ...base, jump: { ...jump, authMethod: 'publickey' } }));
  assert.throws(() => parseConnectMessage({ ...base, host: '8.8.8.8', jump: { ...jump, jump: { ...jump, host: '10.0.0.6' } } }));
  assert.throws(() => parseConnectMessage({ ...base, jump: { ...jump, host: '10.0.0.6' } }));
});

const innerJump = {
  host: '10.0.0.6', port: 2222, username: 'inner', authMethod: 'password',
  password: 'inner-secret', expectedFingerprint: 'SHA256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
};

test('parseConnectMessage accepts bounded multi-hop jump chains with private inner hops', () => {
  const config = parseConnectMessage({ type: 'connect', ...target, jump: { ...jump, jump: innerJump } });
  assert.equal(config.jump?.host, jump.host);
  assert.equal(config.jump?.jump?.host, '10.0.0.6');
  assert.equal(config.jump?.jump?.password, 'inner-secret');
  assert.equal(config.jump?.jump?.port, 2222);
  assert.equal(config.jump?.jump?.jump, undefined);

  assert.throws(() => parseConnectMessage({
    ...{ type: 'connect', ...target },
    jump: { ...jump, jump: { ...innerJump, host: '100.96.0.2' } },
  }), /Nested jump hosts must be private internal targets/);
  assert.throws(() => parseConnectMessage({
    ...{ type: 'connect', ...target },
    jump: { ...jump, jump: { ...innerJump, host: '10.0.0.5', port: 2200 } },
  }), /loop/);

  let chain: any = innerJump;
  for (let depth = 0; depth < 3; depth++) chain = { ...innerJump, host: `10.0.0.${7 + depth}`, port: 2200 + depth, jump: chain };
  assert.throws(() => parseConnectMessage({ type: 'connect', ...target, jump: { ...jump, jump: chain } }),
    /Too many jump hosts/);
});

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_accounts.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0006_security_audit.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0005_keychain.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0010_host_metadata.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0015_audit_source.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0016_metadata_index.sql', import.meta.url), 'utf8'));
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
  const env = { ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), DB: { prepare } };
  const request = async (method: string, path: string, body?: unknown) => {
    const url = new URL(`https://example.com${path}`);
    return hostsRoute(new Request(url, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }), env, 'owner', url.pathname);
  };
  return { env, request, sqlite };
}

test('hostsRoute stores jump credentials encrypted and never exposes them in metadata', async () => {
  const { request } = fixture();
  const payload = {
    name: '内网 NAS', group: '家庭', host: '10.0.0.5', port: 2200, username: 'ubuntu',
    authMethod: 'publickey', privateKey: target.privateKey, fingerprint: target.expectedFingerprint,
    jump: {
      host: 'jump.example.com', port: 2222, username: 'ops', authMethod: 'password',
      password: 'jump-secret', fingerprint: jump.expectedFingerprint,
    },
  };
  const created = await (await request('POST', '/api/hosts', payload)).json();
  assert.equal(created.host.jump.host, 'jump.example.com');
  assert.equal(created.host.jump.port, 2222);
  assert.equal(created.host.jump.hasCredential, true);
  assert.equal(created.host.locationHost, 'jump.example.com');
  assert.equal('password' in created.host.jump, false);
  assert.equal('privateKey' in created.host.jump, false);

  const list = await (await request('GET', '/api/hosts')).json();
  assert.equal(list.hosts.length, 1);
  assert.equal('password' in list.hosts[0].jump, false);
  assert.equal(JSON.stringify(list).includes('jump-secret'), false);

  const credentials = await (await request('POST', `/api/hosts/${created.host.id}/jump-credentials`)).json();
  assert.equal(credentials.password, 'jump-secret');

  await assert.rejects(() => request('POST', '/api/hosts', { ...payload, host: '8.8.8.8' }),
    /使用跳板机时，内网主机必须是私网 IP 或内部域名/);
});

test('hostsRoute 保存会话机房偏好并默认 auto，更新省略时保留旧值', async () => {
  const { request } = fixture();
  const payload = {
    name: '机房偏好', group: '测试', host: '10.0.0.5', port: 2200, username: 'ubuntu',
    authMethod: 'publickey', privateKey: target.privateKey, fingerprint: target.expectedFingerprint,
    jump: {
      host: 'jump.example.com', port: 2222, username: 'ops', authMethod: 'password',
      password: 'jump-secret', fingerprint: jump.expectedFingerprint,
    },
  };
  const created = await request('POST', '/api/hosts', payload);
  assert.equal(created.status, 201);
  const host = (await created.json() as any).host;
  assert.equal(host.sessionPlacement, 'auto');

  const updated = await (await request('PUT', `/api/hosts/${host.id}`, { ...payload, sessionPlacement: 'apac-ne' })).json() as any;
  assert.equal(updated.host.sessionPlacement, 'apac-ne');

  const retained = await (await request('PUT', `/api/hosts/${host.id}`, payload)).json() as any;
  assert.equal(retained.host.sessionPlacement, 'apac-ne');

  const listed = await (await request('GET', '/api/hosts')).json() as any;
  assert.equal(listed.hosts.find((item: any) => item.id === host.id).sessionPlacement, 'apac-ne');
  await assert.rejects(() => request('POST', '/api/hosts', { ...payload, sessionPlacement: 'moon' }), /会话机房设置无效/);
});

test('hostsRoute 接受并校验 locationHostId：同账户、UUID、不能指向自身，省略保留，空值清除', async () => {
  const { request, sqlite } = fixture();
  const base = {
    name: '参考目标', group: '测试', host: '10.0.0.5', port: 22, username: 'root', authMethod: 'password',
    password: 'host-secret', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
  };
  const otherAccountHost = '99999999-9999-4999-8999-999999999999';
  sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(otherAccountHost, 'other-owner', 'unused', Date.now());

  const createdA = await request('POST', '/api/hosts', base);
  assert.equal(createdA.status, 201);
  const hostA = (await createdA.json() as any).host;
  assert.equal('locationHostId' in hostA, false);

  const createdB = await request('POST', '/api/hosts', { ...base, name: '参考来源', host: '10.0.0.6', locationHostId: hostA.id });
  assert.equal(createdB.status, 201);
  const hostB = (await createdB.json() as any).host;
  assert.equal(hostB.locationHostId, hostA.id);

  const listed = await (await request('GET', '/api/hosts')).json() as any;
  assert.equal(listed.hosts.find((item: any) => item.id === hostB.id).locationHostId, hostA.id);

  await assert.rejects(() => request('POST', '/api/hosts', { ...base, locationHostId: 'not-a-uuid' }), /放置参考主机 ID 格式无效/);
  await assert.rejects(() => request('POST', '/api/hosts', { ...base, locationHostId: 42 }), /放置参考主机 ID 格式无效/);
  await assert.rejects(
    () => request('PUT', `/api/hosts/${hostB.id}`, { ...base, name: '参考来源', host: '10.0.0.6', locationHostId: hostB.id }),
    /放置参考主机不能指向当前主机自身/,
  );
  await assert.rejects(
    () => request('PUT', `/api/hosts/${hostB.id}`, { ...base, name: '参考来源', host: '10.0.0.6', locationHostId: otherAccountHost }),
    /放置参考主机不存在或不属于当前账户/,
  );
  await assert.rejects(
    () => request('PUT', `/api/hosts/${hostB.id}`, { ...base, name: '参考来源', host: '10.0.0.6', locationHostId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
    /放置参考主机不存在或不属于当前账户/,
  );

  const retained = await (await request('PUT', `/api/hosts/${hostB.id}`, { ...base, name: '参考来源', host: '10.0.0.6' })).json() as any;
  assert.equal(retained.host.locationHostId, hostA.id);

  const cleared = await (await request('PUT', `/api/hosts/${hostB.id}`, { ...base, name: '参考来源', host: '10.0.0.6', locationHostId: '' })).json() as any;
  assert.equal('locationHostId' in cleared.host, false);

  // 被引用主机删除后，保留悬空引用且后续省略该字段的更新不被阻断。
  await request('PUT', `/api/hosts/${hostB.id}`, { ...base, name: '参考来源', host: '10.0.0.6', locationHostId: hostA.id });
  assert.equal((await request('DELETE', `/api/hosts/${hostA.id}`)).status, 200);
  const dangling = await (await request('PUT', `/api/hosts/${hostB.id}`, { ...base, name: '参考来源', host: '10.0.0.6' })).json() as any;
  assert.equal(dangling.host.locationHostId, hostA.id);
});

test('hostsRoute stores and resolves multi-hop jump credentials per hop', async () => {
  const { request } = fixture();
  const payload = {
    name: '深层内网', group: '家庭', host: '10.0.0.5', port: 2200, username: 'ubuntu',
    authMethod: 'publickey', privateKey: target.privateKey, fingerprint: target.expectedFingerprint,
    jump: {
      host: 'jump.example.com', port: 2222, username: 'ops', authMethod: 'password',
      password: 'outer-secret', fingerprint: jump.expectedFingerprint,
      jump: {
        host: '10.0.0.6', port: 2223, username: 'inner', authMethod: 'password',
        password: 'inner-secret', fingerprint: innerJump.expectedFingerprint,
      },
    },
  };
  const created = await request('POST', '/api/hosts', payload);
  assert.equal(created.status, 201);
  const { host } = await created.json() as any;
  assert.equal(host.jump.host, 'jump.example.com');
  assert.equal(host.jump.jump.host, '10.0.0.6');
  assert.equal(host.jump.jump.hasCredential, true);
  assert.equal('password' in host.jump, false);
  assert.equal('password' in host.jump.jump, false);
  assert.equal(JSON.stringify(host).includes('secret'), false);

  const list = await (await request('GET', '/api/hosts')).json() as any;
  assert.equal(list.hosts[0].jump.jump.host, '10.0.0.6');
  assert.equal(JSON.stringify(list).includes('secret'), false);

  assert.equal((await (await request('POST', `/api/hosts/${host.id}/jump-credentials`)).json()).password, 'outer-secret');
  assert.equal((await (await request('POST', `/api/hosts/${host.id}/jump-credentials?hop=1`)).json()).password, 'inner-secret');
  assert.deepEqual(await (await request('POST', `/api/hosts/${host.id}/jump-credentials?hop=9`)).json(), {});

  await assert.rejects(() => request('POST', '/api/hosts', {
    ...payload, jump: { ...payload.jump, jump: { ...payload.jump.jump, host: '8.8.8.8' } },
  }), /上游跳板机必须是私网 IP 或内部域名/);
  await assert.rejects(() => request('POST', '/api/hosts', {
    ...payload, jump: { ...payload.jump, host: '10.0.0.7' },
  }), /第一跳跳板机必须是公网主机/);
});
