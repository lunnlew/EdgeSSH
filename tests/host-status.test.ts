import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import { encryptHost } from '../src/accounts/crypto.ts';

const bundle = await build({
  stdin: {
    contents: `export * from './src/types.ts'; export * from './src/accounts/hosts.ts'; export * from './src/backend/host-status.ts';`,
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
const { hostsRoute, hostProbeTarget, probeHostTarget } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

type ConnectCall = { hostname: string; port: number; options: Record<string, unknown> };
const socketGlobal = globalThis as unknown as {
  __hostStatusConnect?: (address: { hostname: string; port: number }, options: Record<string, unknown>) => unknown;
};

function fakeSocket(mode: 'open' | 'refused' | 'timeout' = 'open') {
  let closeCount = 0;
  const socket = {
    opened: mode === 'open' ? Promise.resolve({ remoteAddress: '8.8.8.8:22' })
      : mode === 'refused' ? Promise.reject(new Error('connect ECONNREFUSED 8.8.8.8:22'))
        : new Promise(() => undefined),
    closed: Promise.resolve(),
    close() { closeCount += 1; return Promise.resolve(); },
  };
  return { socket, closed: () => closeCount };
}

function useSockets(context: { after(fn: () => void): void }, calls: ConnectCall[], mode: 'open' | 'refused' | 'timeout' = 'open') {
  const previous = socketGlobal.__hostStatusConnect;
  context.after(() => {
    if (previous) socketGlobal.__hostStatusConnect = previous;
    else delete socketGlobal.__hostStatusConnect;
  });
  const fake = fakeSocket(mode);
  socketGlobal.__hostStatusConnect = (address, options) => {
    calls.push({ hostname: address.hostname, port: address.port, options });
    return fake.socket;
  };
  return fake;
}

test('hostProbeTarget selects target, Mesh node and first jump gateway', () => {
  assert.deepEqual(hostProbeTarget({ host: '8.8.8.8', port: 2222 }), { scope: 'target', host: '8.8.8.8', port: 2222 });
  assert.deepEqual(hostProbeTarget({ host: '100.96.0.9', port: 2200 }), { scope: 'mesh', host: '100.96.0.9', port: 2200 });
  assert.deepEqual(hostProbeTarget({
    host: '10.0.0.5', port: 2200,
    jump: { host: '8.8.4.4', port: 2022 },
  }), { scope: 'gateway', host: '8.8.4.4', port: 2022 });
});

test('direct TCP probe reports online, closes socket and validates public address', async (context) => {
  const calls: ConnectCall[] = [];
  const fake = useSockets(context, calls);
  const result = await probeHostTarget({}, { scope: 'target', host: '8.8.8.8', port: 2222 }, 500);
  assert.equal(result.status, 'online');
  assert.equal(result.scope, 'target');
  assert.equal(result.host, '8.8.8.8');
  assert.equal(result.port, 2222);
  assert.equal(typeof result.checkedAt, 'number');
  assert.equal(typeof result.latencyMs, 'number');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    hostname: '8.8.8.8', port: 2222,
    options: { secureTransport: 'off', allowHalfOpen: false },
  });
  assert.equal(fake.closed(), 1);
});

test('direct TCP probe reports timeout and closes the pending socket', async (context) => {
  const calls: ConnectCall[] = [];
  const fake = useSockets(context, calls, 'timeout');
  const timedOut = await probeHostTarget({}, { scope: 'target', host: '8.8.8.8', port: 22 }, 50);
  assert.equal(timedOut.status, 'offline');
  assert.equal(timedOut.detail, '连接超时');
  assert.equal(fake.closed(), 1);
});

test('direct TCP probe reports refused connections', async (context) => {
  const calls: ConnectCall[] = [];
  const fake = useSockets(context, calls, 'refused');
  const refused = await probeHostTarget({}, { scope: 'target', host: '8.8.4.4', port: 22 }, 500);
  assert.equal(refused.status, 'offline');
  assert.equal(refused.detail, '连接被拒绝');
  assert.equal(fake.closed(), 1);
});

test('private direct targets are unknown and never dialed', async (context) => {
  const calls: ConnectCall[] = [];
  useSockets(context, calls);
  const result = await probeHostTarget({}, { scope: 'target', host: '10.0.0.5', port: 22 }, 500);
  assert.equal(result.status, 'unknown');
  assert.equal(calls.length, 0);
});

test('Mesh probe uses the VPC binding and reports unknown without it', async () => {
  const calls: string[] = [];
  const fake = fakeSocket('open');
  const result = await probeHostTarget({
    MESH: { connect: async (address: string) => { calls.push(address); return fake.socket; } },
  } as never, { scope: 'mesh', host: '100.96.0.9', port: 2200 }, 500);
  assert.equal(result.status, 'online');
  assert.equal(result.scope, 'mesh');
  assert.deepEqual(calls, ['100.96.0.9:2200']);
  assert.equal(fake.closed(), 1);

  const unavailable = await probeHostTarget({}, { scope: 'mesh', host: '100.96.0.9', port: 2200 }, 500);
  assert.equal(unavailable.status, 'unknown');
  assert.equal(unavailable.detail, 'Mesh 网络未配置');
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
  const encryptionKey = Buffer.alloc(32, 7).toString('base64');
  const env = { ENCRYPTION_KEY: encryptionKey, DB: { prepare } };
  const route = async (method: string, path: string) => {
    const url = new URL(`https://example.com${path}`);
    return hostsRoute(new Request(url, { method }), env, 'owner', url.pathname);
  };
  const addHost = async (id: string, overrides: Record<string, unknown> = {}, accountId = 'owner') => {
    const payload = {
      name: '测试主机', group: '个人', host: '8.8.8.8', port: 22, username: 'root',
      authMethod: 'password', password: '{{SECRET_route_status}}', initialCommand: '',
      termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '', location: null,
      sessionPlacement: 'auto', system: null, ...overrides,
    };
    const encrypted = await encryptHost(payload, encryptionKey, accountId, id);
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, accountId, encrypted, Date.now());
  };
  return { route, addHost, env };
}

test('hostsRoute returns a single host metadata for deep links without credentials or probes', async () => {
  const { route, addHost } = fixture();
  const id = '44444444-4444-4444-8444-444444444444';
  const otherId = ['55555555', '5555', '4555', '8555', '555555555555'].join('-');
  await addHost(id, { name: '直达主机', fingerprint: `SHA256:${'A'.repeat(43)}` });
  await addHost(otherId, {}, 'someone-else');

  const response = await route('GET', `/api/hosts/${id}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const result = await response.json() as any;
  assert.equal(result.host.id, id);
  assert.equal(result.host.name, '直达主机');
  assert.equal(result.host.host, '8.8.8.8');
  assert.equal(result.host.port, 22);
  assert.equal(result.host.username, 'root');
  assert.equal(result.host.hasCredential, true);
  assert.equal(result.host.password, undefined);
  assert.equal(result.host.privateKey, undefined);
  assert.equal(result.hosts, undefined);
  await assert.rejects(route('GET', `/api/hosts/${otherId}`), (error: any) => error.status === 404);
  await assert.rejects(route('POST', `/api/hosts/${id}`), (error: any) => error.status === 405);
});

test('hostsRoute exposes authenticated status probe for a stored host', async (context) => {
  const calls: ConnectCall[] = [];
  const fake = useSockets(context, calls);
  const { route, addHost } = fixture();
  const id = '11111111-1111-4111-8111-111111111111';
  await addHost(id);

  const response = await route('GET', `/api/hosts/${id}/status`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const result = await response.json() as any;
  assert.equal(result.status, 'online');
  assert.equal(result.scope, 'target');
  assert.equal(result.host, '8.8.8.8');
  assert.equal(result.port, 22);
  assert.equal(calls[0].hostname, '8.8.8.8');
  assert.equal(fake.closed(), 1);
  await assert.rejects(route('POST', `/api/hosts/${id}/status`), (error: any) => error.status === 405);
});

test('hostsRoute status probe for ProxyJump only dials the first public gateway', async (context) => {
  const calls: ConnectCall[] = [];
  useSockets(context, calls);
  const { route, addHost } = fixture();
  const id = '22222222-2222-4222-8222-222222222222';
  await addHost(id, {
    host: '10.0.0.5', port: 2200,
    jump: { host: '8.8.4.4', port: 2022, username: 'ops', authMethod: 'password', password: '{{SECRET_jump_status}}', fingerprint: '' },
  });

  const result = await (await route('GET', `/api/hosts/${id}/status`)).json() as any;
  assert.equal(result.status, 'online');
  assert.equal(result.scope, 'gateway');
  assert.equal(result.host, '8.8.4.4');
  assert.equal(result.port, 2022);
  assert.match(result.detail, /内网目标未验证/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].hostname, '8.8.4.4');
  assert.equal(calls[0].port, 2022);
});

test('hostsRoute status probe keeps account isolation', async (context) => {
  const calls: ConnectCall[] = [];
  useSockets(context, calls);
  const { route, addHost } = fixture();
  const id = '33333333-3333-4333-8333-333333333333';
  await addHost(id, {}, 'someone-else');
  await assert.rejects(route('GET', `/api/hosts/${id}/status`), (error: any) => error.status === 404);
  assert.equal(calls.length, 0);
});
