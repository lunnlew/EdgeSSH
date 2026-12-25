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
  assert.throws(() => parseConnectMessage({ ...base, jump: { ...jump, jump } }));
  assert.throws(() => parseConnectMessage({ ...base, jump: { ...jump, password: undefined } }));
  assert.throws(() => parseConnectMessage({ ...base, jump: { ...jump, expectedFingerprint: 'bad' } }));
  assert.throws(() => parseConnectMessage({ ...base, jump: { ...jump, authMethod: 'publickey' } }));
});

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_accounts.sql', import.meta.url), 'utf8'));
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
  const request = async (method: string, path: string, body?: unknown) =>
    hostsRoute(new Request(`https://example.com${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }), env, 'owner', path);
  return { env, request };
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
