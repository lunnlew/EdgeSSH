import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

const bundle = await build({
  stdin: {
    contents: `export { hostsRoute } from './src/accounts/hosts.ts';
      export { encryptHost, decryptHost } from './src/accounts/crypto.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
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
const { hostsRoute, encryptHost, decryptHost } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const encryptionKey = Buffer.alloc(32, 13).toString('base64');
const hostId = '55555555-5555-4555-8555-555555555555';

function jsonResponse(url: string, value: unknown, status = 200, contentType = 'application/json'): Response {
  const response = new Response(JSON.stringify(value), { status, headers: { 'Content-Type': contentType } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

interface BackgroundContext {
  waitUntil(promise: Promise<unknown>): void;
  readonly pending: Promise<unknown>[];
}

function backgroundContext(): BackgroundContext {
  const pending: Promise<unknown>[] = [];
  return { pending, waitUntil(promise) { pending.push(Promise.resolve(promise)); } };
}

async function fixture() {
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
  const env = { ENCRYPTION_KEY: encryptionKey, DB: { prepare } } as unknown as Env;
  const hostRequest = (
    method: string, path: string, ctx?: BackgroundContext,
  ) => hostsRoute(new Request(`https://example.com${path}`, { method }), env, 'owner', path, undefined, ctx);
  const payload = {
    name: '公网主机', group: '测试', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password',
    password: 'demo-password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
    fingerprint: '', location: null, locationCheckedAt: 0, sessionPlacement: 'auto', system: null,
  };
  const metadata = {
    name: payload.name, group: payload.group, host: payload.host, port: payload.port, username: payload.username,
    authMethod: payload.authMethod, initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
    fingerprint: '', location: null, sessionPlacement: 'auto', system: null, hasCredential: true,
  };
  // 已有公开元数据列、但位置为空且检查时间过期的正常主机行：列表可直接返回，回填走后台。
  sqlite.prepare(`INSERT INTO hosts(id, account_id, encrypted_payload, updated_at, name, group_name, host, port,
    username, auth_method, keychain_id, keychain_refs, has_certificate, location_checked_at, metadata_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(hostId, 'owner', await encryptHost(payload, encryptionKey, 'owner', hostId), 100,
      metadata.name, metadata.group, metadata.host, metadata.port, metadata.username, metadata.authMethod,
      null, '[]', 0, 0, JSON.stringify(metadata));
  const row = (id = hostId) => sqlite.prepare(
    `SELECT encrypted_payload, location_checked_at, metadata_json FROM hosts WHERE id = ?`,
  ).get(id) as Record<string, any>;
  return { sqlite, env, hostRequest, row };
}

test('列表在外部定位挂起时立即返回，后台 waitUntil 完成回填并写入位置缓存', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });

  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let fetchStarted!: () => void;
  const started = new Promise<void>((resolve) => { fetchStarted = resolve; });
  globalThis.fetch = async (input) => {
    fetchStarted();
    await gate;
    return jsonResponse(String(input), {
      success: true, city: 'Mountain View', region: 'California', country: 'United States',
      country_code: 'us', latitude: 37.386, longitude: -122.0838,
    });
  };

  const ctx = backgroundContext();
  const response = await Promise.race([
    f.hostRequest('GET', '/api/hosts', ctx),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('列表请求被外部定位阻塞')), 1000)),
  ]);
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.hosts.length, 1);
  assert.equal(body.hosts[0].id, hostId);
  assert.equal(body.hosts[0].location, null);
  assert.equal(ctx.pending.length, 1);

  // 后台任务已发起外部定位但尚未完成，此时索引中仍是旧位置。
  await Promise.race([
    started,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('后台定位未启动')), 1000)),
  ]);
  const indexBefore = await decryptHost(
    f.sqlite.prepare('SELECT encrypted_payload FROM account_metadata_index WHERE account_id = ?').get('owner').encrypted_payload,
    encryptionKey, 'owner', 'metadata-index:v1',
  );
  assert.equal(indexBefore.hosts[hostId].metadata.location, null);

  release();
  await Promise.all(ctx.pending);

  const after = f.row();
  const indexAfter = await decryptHost(
    f.sqlite.prepare('SELECT encrypted_payload FROM account_metadata_index WHERE account_id = ?').get('owner').encrypted_payload,
    encryptionKey, 'owner', 'metadata-index:v1',
  );
  assert.deepEqual(indexAfter.hosts[hostId].metadata.location, {
    ip: '8.8.8.8', city: 'Mountain View', region: 'California', country: 'United States',
    countryCode: 'US', latitude: 37.386, longitude: -122.0838,
  });
  assert.ok(indexAfter.hosts[hostId].locationCheckedAt > 0);
  const stored = await decryptHost(after.encrypted_payload, encryptionKey, 'owner', hostId);
  assert.equal(stored.location.city, 'Mountain View');
  assert.ok(stored.locationCheckedAt > 0);

  // 下一次列表即可看到已回填的位置。
  globalThis.fetch = async () => { throw new Error('位置未过期时不应再次查询'); };
  const listedAgain = await (await f.hostRequest('GET', '/api/hosts', backgroundContext())).json() as any;
  assert.equal(listedAgain.hosts[0].location.city, 'Mountain View');
});

test('外部定位全部失败时后台任务吞掉错误，列表仍成功且记录新的检查时间', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => { throw new Error('network down'); };

  const ctx = backgroundContext();
  const response = await f.hostRequest('GET', '/api/hosts', ctx);
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.hosts[0].location, null);
  assert.equal(ctx.pending.length, 1);
  await Promise.all(ctx.pending);

  const after = f.row();
  const indexAfter = await decryptHost(
    f.sqlite.prepare('SELECT encrypted_payload FROM account_metadata_index WHERE account_id = ?').get('owner').encrypted_payload,
    encryptionKey, 'owner', 'metadata-index:v1',
  );
  assert.equal(indexAfter.hosts[hostId].metadata.location, null);
  assert.ok(indexAfter.hosts[hostId].locationCheckedAt > 0);
  const stored = await decryptHost(after.encrypted_payload, encryptionKey, 'owner', hostId);
  assert.equal(stored.location, null);
  assert.ok(stored.locationCheckedAt > 0);
});

test('未提供 ExecutionContext 时退回同步回填，保持直接调用路由的原有语义', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input) => jsonResponse(String(input), {
    success: true, city: 'Osaka', region: 'Osaka', country: 'Japan',
    country_code: 'jp', latitude: 34.6937, longitude: 135.5023,
  });

  const response = await f.hostRequest('GET', '/api/hosts');
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.hosts[0].location.city, 'Osaka');
  const indexAfter = await decryptHost(
    f.sqlite.prepare('SELECT encrypted_payload FROM account_metadata_index WHERE account_id = ?').get('owner').encrypted_payload,
    encryptionKey, 'owner', 'metadata-index:v1',
  );
  assert.equal(indexAfter.hosts[hostId].metadata.location.countryCode, 'JP');
});
