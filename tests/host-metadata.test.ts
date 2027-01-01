import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';
import { createCertificateAuthority, sshCertificateFixture } from './fixtures/ssh-certificates.ts';

const bundle = await build({
  stdin: {
    contents: `export { hostsRoute } from './src/accounts/hosts.ts';
      export { keychainRoute, readKeychainKey } from './src/accounts/keychain.ts';
      export { encryptHost, decryptHost } from './src/accounts/crypto.ts';
      export { apiFailure } from './src/accounts/http.ts';
      export { hostMetadata } from './src/accounts/host-payload.ts';
      export { loadMetadataIndex } from './src/accounts/metadata-index.ts';`,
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
const { hostsRoute, keychainRoute, readKeychainKey, encryptHost, decryptHost, apiFailure, loadMetadataIndex } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const encryptionKey = Buffer.alloc(32, 13).toString('base64');

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_accounts.sql', '0005_keychain.sql', '0006_security_audit.sql', '0010_host_metadata.sql', '0015_audit_source.sql', '0016_metadata_index.sql', '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql']) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  const queries: string[] = [];
  const prepare = (sql: string) => {
    queries.push(sql);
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
  const hostRequest = async (
    method: string, path: string, body?: unknown, options: { env?: Env; accountId?: string; cliToken?: any } = {},
  ) => hostsRoute(new Request(`https://example.com${path}`, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), options.env ?? env, options.accountId ?? 'owner', path, options.cliToken);
  const keyRequest = async (method: string, path: string, body?: unknown, options: { env?: Env; accountId?: string } = {}) =>
    keychainRoute(new Request(`https://example.com${path}`, {
      method, headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), options.env ?? env, options.accountId ?? 'owner', path);
  const insertLegacyHost = async (id: string, payload: Record<string, unknown>, updatedAt = 100) => {
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, 'owner', await encryptHost(payload, encryptionKey, 'owner', id), updatedAt);
  };
  const hostColumns = (id: string) => sqlite.prepare(
    `SELECT id, name, group_name, host, port, username, auth_method, keychain_id, keychain_refs,
      has_certificate, location_checked_at, metadata_json, encrypted_payload FROM hosts WHERE id = ?`,
  ).get(id) as Record<string, any>;
  const keyColumns = (id: string) => sqlite.prepare(
    `SELECT id, name, key_type, public_key, fingerprint, certificate, has_certificate, encrypted_payload FROM keychain WHERE id = ?`,
  ).get(id) as Record<string, any>;
  const indexRow = (accountId = 'owner') => sqlite.prepare(
    'SELECT encrypted_payload, version, updated_at FROM account_metadata_index WHERE account_id = ?',
  ).get(accountId) as Record<string, any> | undefined;
  return { sqlite, env, queries, hostRequest, keyRequest, insertLegacyHost, hostColumns, keyColumns, indexRow };
}

const location = { city: 'Tokyo', country: 'Japan', countryCode: 'JP', latitude: 35.6762, longitude: 139.6503 };

test('主机创建/更新同步写入加密索引，D1 明文列清空，列表只解密索引且不解密主机载荷', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const cert = sshCertificateFixture('ed25519');
  const ca = createCertificateAuthority('ed25519');
  const created = await f.hostRequest('POST', '/api/hosts', {
    name: '生产主机', group: '运维', host: '10.0.0.5', port: 2200, username: 'ops',
    authMethod: 'publickey', privateKey: cert.privateKeyPem, certificate: cert.certificate,
    hostCaKey: ca.publicKey, fingerprint: `SHA256:${'A'.repeat(43)}`,
    initialCommand: 'echo hi', termType: 'xterm-256color', encoding: 'utf-8',
  });
  assert.equal(created.status, 201);
  const host = (await created.json()).host;
  assert.equal(host.certificate, cert.certificate);
  assert.equal(host.hasCredential, true);
  assert.equal(host.password, undefined);
  assert.equal(host.privateKey, undefined);

  // 明文元数据列不再写入（保留列结构但置 NULL）；元数据只存在于加密索引。
  const row = f.hostColumns(host.id);
  assert.equal(row.name, null);
  assert.equal(row.group_name, null);
  assert.equal(row.host, null);
  assert.equal(row.port, null);
  assert.equal(row.username, null);
  assert.equal(row.auth_method, null);
  assert.equal(row.keychain_id, null);
  assert.equal(row.keychain_refs, null);
  assert.equal(row.has_certificate, null);
  assert.equal(row.location_checked_at, null);
  assert.equal(row.metadata_json, null);

  // 索引行存在且是 v2 密文（不含任何明文主机名/地址/凭据）。
  const index = f.indexRow();
  assert.ok(index);
  assert.equal(index.version, 1);
  assert.match(index.encrypted_payload, /^v2\./);
  assert.equal(index.encrypted_payload.includes('生产主机'), false);
  assert.equal(index.encrypted_payload.includes('10.0.0.5'), false);
  assert.equal(index.encrypted_payload.includes('PRIVATE KEY'), false);

  // 索引可以用当前密钥解密，内容为公开元数据白名单。
  const decrypted = await decryptHost(index.encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.equal(decrypted.hosts[host.id].metadata.name, '生产主机');
  assert.equal(decrypted.hosts[host.id].metadata.host, '10.0.0.5');
  assert.equal(decrypted.hosts[host.id].metadata.certificate, cert.certificate);
  assert.equal(decrypted.hosts[host.id].metadata.hostCaKey, ca.publicKey);
  assert.equal(decrypted.hosts[host.id].metadata.hasCredential, true);
  assert.equal('password' in decrypted.hosts[host.id].metadata, false);
  assert.equal('privateKey' in decrypted.hosts[host.id].metadata, false);
  assert.equal('keyPassphrase' in decrypted.hosts[host.id].metadata, false);

  // 索引密文没有密钥无法读取：用另一把密钥解密失败。
  const otherKey = Buffer.alloc(32, 9).toString('base64');
  await assert.rejects(decryptHost(index.encrypted_payload, otherKey, 'owner', 'metadata-index:v1'));

  const updated = await f.hostRequest('PUT', `/api/hosts/${host.id}`, {
    name: '重命名主机', group: '新分组', host: '10.0.0.5', port: 2200, username: 'ops',
    authMethod: 'publickey', privateKey: cert.privateKeyPem, certificate: cert.certificate,
    hostCaKey: ca.publicKey, fingerprint: `SHA256:${'A'.repeat(43)}`,
    initialCommand: 'echo hi', termType: 'xterm-256color', encoding: 'utf-8',
  });
  assert.equal(updated.status, 200);
  assert.equal(f.hostColumns(host.id).name, null);
  const afterUpdate = await decryptHost(f.indexRow().encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.equal(afterUpdate.hosts[host.id].metadata.name, '重命名主机');
  assert.equal(afterUpdate.hosts[host.id].metadata.group, '新分组');

  // 破坏主机密文后列表仍成功，证明列表路径没有解密主机载荷。
  f.sqlite.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', host.id);
  const listed = await f.hostRequest('GET', '/api/hosts');
  assert.equal(listed.status, 200);
  const body = await listed.json() as any;
  assert.equal(body.hosts.length, 1);
  assert.equal(body.hosts[0].id, host.id);
  assert.equal(body.hosts[0].name, '重命名主机');
  assert.equal(body.hosts[0].group, '新分组');
  assert.equal(body.hosts[0].host, '10.0.0.5');
  assert.equal(body.hosts[0].port, 2200);
  assert.equal(body.hosts[0].username, 'ops');
  assert.equal(body.hosts[0].authMethod, 'publickey');
  assert.equal(body.hosts[0].certificate, cert.certificate);
  assert.equal(body.hosts[0].hostCaKey, ca.publicKey);
  assert.equal(body.hosts[0].fingerprint, `SHA256:${'A'.repeat(43)}`);
  assert.equal(body.hosts[0].hasCredential, true);
  assert.equal(body.hosts[0].location, null);
  assert.equal(body.hosts[0].system, null);
  assert.equal(typeof body.hosts[0].updatedAt, 'number');
  assert.equal(JSON.stringify(body).includes('PRIVATE KEY'), false);

  // 列表路径只做一次索引 SELECT，不读取任何明文元数据列。
  f.queries.length = 0;
  const listed2 = await f.hostRequest('GET', '/api/hosts');
  assert.equal(listed2.status, 200);
  const indexSelects = f.queries.filter((sql) => sql.includes('FROM account_metadata_index')).length;
  assert.equal(indexSelects, 1);
  assert.equal(f.queries.some((sql) => sql.includes('metadata_json') && sql.startsWith('SELECT')), false);
  assert.equal(f.queries.some((sql) => sql.includes('keychain_refs') && sql.startsWith('SELECT')), false);
  assert.equal(f.queries.some((sql) => sql.startsWith('SELECT') && sql.includes('FROM hosts') && sql.includes('name,')), false);

  // 破坏索引密文后列表自愈：从仍可解密的行数据重建索引并返回，不依赖已损坏的索引。
  // （先恢复主机密文，使自愈有可解密的来源；此前主机密文损坏只是证明列表不解密它。）
  f.sqlite.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ?')
    .run(await encryptHost({
      name: '重命名主机', group: '新分组', host: '10.0.0.5', port: 2200, username: 'ops',
      authMethod: 'publickey', privateKey: cert.privateKeyPem, certificate: cert.certificate,
      initialCommand: 'echo hi', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: `SHA256:${'A'.repeat(43)}`,
      location: null, locationCheckedAt: Date.now(), sessionPlacement: 'auto', system: null,
    }, encryptionKey, 'owner', host.id), host.id);
  f.sqlite.prepare('UPDATE account_metadata_index SET encrypted_payload = ?').run('v1.invalid.invalid');
  const healed = await f.hostRequest('GET', '/api/hosts');
  assert.equal(healed.status, 200);
  const healedBody = await healed.json() as any;
  assert.equal(healedBody.hosts[0].name, '重命名主机');

  // 系统信息写入同样同步更新索引，列表无需解密即可看到最新值。
  f.sqlite.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ?')
    .run(await encryptHost({
      name: '重命名主机', group: '新分组', host: '10.0.0.5', port: 2200, username: 'ops',
      authMethod: 'publickey', privateKey: cert.privateKeyPem, certificate: cert.certificate,
      initialCommand: 'echo hi', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: `SHA256:${'A'.repeat(43)}`,
      location: null, locationCheckedAt: Date.now(), sessionPlacement: 'auto', system: null,
    }, encryptionKey, 'owner', host.id), host.id);
  f.sqlite.prepare('UPDATE account_metadata_index SET encrypted_payload = ?')
    .run(await encryptHost({ v: 1, hosts: {}, keychain: {} }, encryptionKey, 'owner', 'metadata-index:v1'));
  const system = await f.hostRequest('POST', `/api/hosts/${host.id}/system`, {
    family: 'linux', distribution: 'debian', name: 'Debian', version: '12', architecture: 'x64',
  });
  assert.equal(system.status, 200);
  f.sqlite.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', host.id);
  const listedWithSystem = await (await f.hostRequest('GET', '/api/hosts')).json() as any;
  assert.equal(listedWithSystem.hosts[0].system.name, 'Debian');
});

test('旧行（无索引、无明文列）列表回退解密一次并回填索引，回填后清除明文列', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = '11111111-1111-4111-8111-111111111111';
  const payload = {
    name: '旧主机', group: '旧分组', host: '10.0.0.9', port: 22, username: 'root', authMethod: 'password',
    password: 'legacy-password-secret', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
    fingerprint: '', location, sessionPlacement: 'auto', system: null,
  };
  await f.insertLegacyHost(id, payload);
  const before = f.hostColumns(id);
  assert.equal(before.metadata_json, null);
  assert.equal(before.name, null);
  assert.equal(f.indexRow(), undefined);

  const listed = await f.hostRequest('GET', '/api/hosts');
  assert.equal(listed.status, 200);
  const body = await listed.json() as any;
  assert.equal(body.hosts.length, 1);
  assert.equal(body.hosts[0].id, id);
  assert.equal(body.hosts[0].name, '旧主机');
  assert.equal(body.hosts[0].group, '旧分组');
  assert.equal(body.hosts[0].host, '10.0.0.9');
  assert.equal(body.hosts[0].hasCredential, true);
  assert.equal(JSON.stringify(body).includes('legacy-password-secret'), false);

  // 回填后索引已持久化，明文列仍为 NULL（不再回填明文列）。
  assert.ok(f.indexRow());
  const after = f.hostColumns(id);
  assert.equal(after.name, null);
  assert.equal(after.metadata_json, null);
  const decrypted = await decryptHost(f.indexRow().encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.equal(decrypted.hosts[id].metadata.name, '旧主机');
  assert.equal(decrypted.hosts[id].keychainRefs.length, 0);

  // 回填后即使主机密文损坏，第二次列表仍从索引返回相同结果。
  f.sqlite.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', id);
  const second = await (await f.hostRequest('GET', '/api/hosts')).json() as any;
  assert.equal(second.hosts[0].name, '旧主机');
  assert.equal(second.hosts[0].port, 22);
});

test('索引写入失败是尽力而为：列表仍返回解密出的元数据，不阻断响应', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = '22222222-2222-4222-8222-222222222222';
  const payload = {
    name: '回填失败旧主机', group: '旧分组', host: '10.0.0.4', port: 22, username: 'root', authMethod: 'password',
    password: 'legacy-index-fail-password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
    fingerprint: '', location, sessionPlacement: 'auto', system: null,
  };
  await f.insertLegacyHost(id, payload);
  assert.equal(f.indexRow(), undefined);
  const failingEnv = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        if (sql.startsWith('INSERT OR IGNORE INTO account_metadata_index')) {
          return {
            bind() { return this; },
            async first() { throw new Error('unexpected first'); },
            async all() { throw new Error('unexpected all'); },
            async run() { throw new Error('simulated index write failure'); },
          };
        }
        return f.env.DB.prepare(sql);
      },
    },
  } as unknown as Env;
  const failedBackfill = await f.hostRequest('GET', '/api/hosts', undefined, { env: failingEnv });
  assert.equal(failedBackfill.status, 200);
  const failedBody = await failedBackfill.json() as any;
  assert.deepEqual(failedBody.hosts.map((host: any) => host.name).sort(), ['回填失败旧主机']);
  assert.equal(f.indexRow(), undefined);
});

test('CLI 令牌 hostIds 过滤仍按账户与范围只返回允许主机的元数据', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const create = async (name: string, host: string) => (await (await f.hostRequest('POST', '/api/hosts', {
    name, group: '测试', host, port: 22, username: 'root', authMethod: 'password', password: `${name}-password`,
  })).json()).host;
  const allowed = await create('允许主机', '10.0.0.5');
  const denied = await create('拒绝主机', '10.0.0.6');
  f.sqlite.prepare('UPDATE hosts SET encrypted_payload = ?').run('v1.invalid.invalid');
  const token = {
    id: 't1', name: 'limited', actions: ['read'], hostIds: [allowed.id], expiresAt: Date.now() + 60_000, createdAt: Date.now(),
  };
  const response = await f.hostRequest('GET', '/api/hosts', undefined, { cliToken: token });
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.deepEqual(body.hosts.map((host: any) => host.id), [allowed.id]);
  assert.equal(body.hosts[0].name, '允许主机');
  assert.equal(JSON.stringify(body).includes(denied.id), false);
  await assert.rejects(
    f.hostRequest('GET', `/api/hosts/${denied.id}`, undefined, { cliToken: token }),
    (error: any) => error.status === 404,
  );
});

test('密钥链列表只解密索引，旧行回填后仍只读公开元数据', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const generated = await (await f.keyRequest('POST', '/api/keychain', { name: '生产密钥', generate: true })).json();
  const cert = sshCertificateFixture('ed25519');
  const certKey = await (await f.keyRequest('POST', '/api/keychain', {
    name: '证书密钥', privateKey: cert.privateKeyPem, certificate: cert.certificate,
  })).json();
  const keyId = generated.key.id;
  const certKeyId = certKey.key.id;

  // 密钥链明文元数据列已清空，元数据在加密索引。
  const row = f.keyColumns(keyId);
  assert.equal(row.name, null);
  assert.equal(row.public_key, null);
  assert.equal(row.fingerprint, null);
  assert.equal(row.encrypted_payload.includes('BEGIN'), false);
  const index = await decryptHost(f.indexRow().encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.equal(index.keychain[keyId].metadata.name, '生产密钥');
  assert.equal(index.keychain[keyId].metadata.publicKey, generated.key.publicKey);
  assert.equal(index.keychain[keyId].metadata.fingerprint, generated.key.fingerprint);
  assert.equal('certificate' in index.keychain[keyId].metadata, false);
  assert.equal(index.keychain[certKeyId].metadata.certificate, cert.certificate);

  // 破坏密钥链密文后列表仍成功且返回公开元数据，证明没有解密私钥/口令密文。
  f.sqlite.prepare('UPDATE keychain SET encrypted_payload = ?').run('v1.invalid.invalid');
  const listed = await f.keyRequest('GET', '/api/keychain');
  assert.equal(listed.status, 200);
  const keys = (await listed.json() as any).keys as any[];
  const byId = new Map(keys.map((key) => [key.id, key]));
  assert.equal(byId.get(keyId).name, '生产密钥');
  assert.equal(byId.get(keyId).publicKey, generated.key.publicKey);
  assert.equal(byId.get(keyId).fingerprint, generated.key.fingerprint);
  assert.equal('certificate' in byId.get(keyId), false);
  assert.equal(byId.get(certKeyId).certificate, cert.certificate);
  assert.equal('privateKey' in byId.get(keyId), false);
  assert.equal('passphrase' in byId.get(keyId), false);

  // 旧密钥行（无索引条目）回退解密一次并同步索引，之后即使密文损坏也不再解密。
  const legacyId = '33333333-3333-4333-8333-333333333333';
  const legacy = {
    name: '旧密钥', publicKey: 'ssh-ed25519 AAAALegacyKey', privateKey: 'legacy-private-key-secret',
    fingerprint: 'SHA256:legacy', passphrase: 'legacy-passphrase-secret',
  };
  f.sqlite.prepare('INSERT INTO keychain(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(legacyId, 'owner', await encryptHost(legacy, encryptionKey, 'owner', `keychain:${legacyId}`), 10);
  const listedLegacy = await (await f.keyRequest('GET', '/api/keychain')).json() as any;
  const legacyKey = listedLegacy.keys.find((key: any) => key.id === legacyId);
  assert.equal(legacyKey.name, '旧密钥');
  assert.equal(legacyKey.publicKey, legacy.publicKey);
  assert.equal(legacyKey.fingerprint, legacy.fingerprint);
  assert.equal(JSON.stringify(listedLegacy).includes('legacy-private-key-secret'), false);
  assert.equal(JSON.stringify(listedLegacy).includes('legacy-passphrase-secret'), false);
  const updatedIndex = await decryptHost(f.indexRow().encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.equal(updatedIndex.keychain[legacyId].metadata.name, '旧密钥');
  assert.equal(updatedIndex.keychain[legacyId].metadata.publicKey, legacy.publicKey);
  assert.equal('certificate' in updatedIndex.keychain[legacyId].metadata, false);
  f.sqlite.prepare('UPDATE keychain SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', legacyId);
  const listedAgain = await (await f.keyRequest('GET', '/api/keychain')).json() as any;
  assert.equal(listedAgain.keys.find((key: any) => key.id === legacyId).name, '旧密钥');
});

test('密钥链删除引用扫描只读索引不解密密钥链私钥，覆盖目标与跳板机引用及旧主机行', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const createKey = async (name: string) =>
    (await (await f.keyRequest('POST', '/api/keychain', { name, generate: true })).json()).key;

  // 1) 顶层主机引用：破坏密钥链密文后删除仍返回 409，证明扫描未读取密钥链密文。
  const keyA = await createKey('引用密钥 A');
  const hostA = (await (await f.hostRequest('POST', '/api/hosts', {
    name: '引用主机 A', group: '测试', host: '10.0.0.5', port: 22, username: 'root',
    authMethod: 'publickey', keychainId: keyA.id,
  })).json()).host;
  const storedIndex = await decryptHost(f.indexRow().encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.deepEqual(storedIndex.hosts[hostA.id].keychainRefs, [keyA.id]);
  assert.equal(storedIndex.hosts[hostA.id].metadata.keychainId, keyA.id);
  f.sqlite.prepare('UPDATE keychain SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', keyA.id);
  await assert.rejects(f.keyRequest('DELETE', `/api/keychain/${keyA.id}`), /仍被主机/);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM keychain WHERE id = ?').get(keyA.id).count, 1);

  // 解除引用后删除成功（同样不解密已损坏的密钥链密文）。
  await f.hostRequest('PUT', `/api/hosts/${hostA.id}`, {
    name: '引用主机 A', group: '测试', host: '10.0.0.5', port: 22, username: 'root',
    authMethod: 'password', password: 'new-password',
  });
  const afterRemoval = await decryptHost(f.indexRow().encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.deepEqual(afterRemoval.hosts[hostA.id].keychainRefs, []);
  const deleted = await f.keyRequest('DELETE', `/api/keychain/${keyA.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM keychain WHERE id = ?').get(keyA.id).count, 0);
  const afterKeyDelete = await decryptHost(f.indexRow().encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.equal(keyA.id in afterKeyDelete.keychain, false);

  // 2) 跳板机引用：索引同时记录跳板机链的密钥引用。
  const keyB = await createKey('引用密钥 B');
  const legacyHostId = '44444444-4444-4444-8444-444444444444';
  await f.insertLegacyHost(legacyHostId, {
    name: '跳板主机', group: '测试', host: '10.0.0.6', port: 22, username: 'root',
    authMethod: 'password', password: 'host-secret', initialCommand: '', termType: 'xterm-256color',
    encoding: 'utf-8', fingerprint: '', location, sessionPlacement: 'auto', system: null,
  }, 10);
  await f.hostRequest('PUT', `/api/hosts/${legacyHostId}`, {
    name: '跳板主机', group: '测试', host: '10.0.0.6', port: 22, username: 'root',
    authMethod: 'password', password: 'host-secret', initialCommand: '', termType: 'xterm-256color',
    encoding: 'utf-8', fingerprint: '',
    jump: { host: 'jump.example.com', port: 22, username: 'jump', authMethod: 'publickey', keychainId: keyB.id },
  });
  const jumpIndex = await decryptHost(f.indexRow().encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.deepEqual(jumpIndex.hosts[legacyHostId].keychainRefs, [keyB.id]);
  f.sqlite.prepare('UPDATE keychain SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', keyB.id);
  await assert.rejects(f.keyRequest('DELETE', `/api/keychain/${keyB.id}`), /仍被主机/);

  // 3) 旧主机行（索引缺失、明文列为 NULL）回退解密主机载荷后仍能阻止删除。
  const keyC = await createKey('引用密钥 C');
  const legacyRefHostId = '55555555-5555-4555-8555-555555555555';
  await f.insertLegacyHost(legacyRefHostId, {
    name: '旧引用主机', group: '测试', host: '10.0.0.7', port: 22, username: 'root',
    authMethod: 'publickey', keychainId: keyC.id, initialCommand: '', termType: 'xterm-256color',
    encoding: 'utf-8', fingerprint: '', location, sessionPlacement: 'auto', system: null,
  }, 20);
  assert.equal(f.hostColumns(legacyRefHostId).keychain_refs, null);
  f.sqlite.prepare('UPDATE keychain SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', keyC.id);
  await assert.rejects(f.keyRequest('DELETE', `/api/keychain/${keyC.id}`), /仍被主机/);
  const legacyIndex = await decryptHost(f.indexRow().encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.deepEqual(legacyIndex.hosts[legacyRefHostId].keychainRefs, [keyC.id]);
});

test('凭据读取、密钥链导出与连接信任校验仍按原语义解密', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const key = (await (await f.keyRequest('POST', '/api/keychain', { name: '导出密钥', generate: true })).json()).key;
  const host = (await (await f.hostRequest('POST', '/api/hosts', {
    name: '凭据主机', group: '测试', host: '10.0.0.8', port: 22, username: 'root',
    authMethod: 'password', password: 'credential-secret',
  })).json()).host;
  const credentials = await f.hostRequest('POST', `/api/hosts/${host.id}/credentials`);
  assert.deepEqual(await credentials.json(), { password: 'credential-secret' });
  const exported = await f.keyRequest('POST', `/api/keychain/${key.id}/private-key`);
  const exportedBody = await exported.json() as any;
  assert.match(exportedBody.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
  assert.equal((await readKeychainKey(f.env, 'owner', key.id)).privateKey, exportedBody.privateKey);
  await assert.rejects(
    f.keyRequest('POST', `/api/keychain/${key.id}/private-key`, undefined, { accountId: 'other' }),
    (error: any) => error.status === 404,
  );
});

test('迁移 0001..0010 可按顺序执行并创建公开元数据列，0016 创建加密索引表', () => {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of [
    '0001_accounts.sql', '0002_workspace_state.sql', '0003_snippets.sql', '0004_forward_rules.sql',
    '0005_keychain.sql', '0006_security_audit.sql', '0007_access_admin.sql', '0008_cli_auth_codes.sql',
    '0009_cli_tokens.sql', '0010_host_metadata.sql', '0015_audit_source.sql', '0016_metadata_index.sql',
    '0020_audit_chain_and_recordings.sql', '0033_workspace_state_oidc.sql',
  ]) sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  const hostColumns = (sqlite.prepare('PRAGMA table_info(hosts)').all() as Array<{ name: string }>).map((column) => column.name);
  for (const column of ['name', 'group_name', 'host', 'port', 'username', 'auth_method', 'keychain_id', 'keychain_refs', 'has_certificate', 'location_checked_at', 'metadata_json']) {
    assert.ok(hostColumns.includes(column), `hosts.${column}`);
  }
  const keyColumns = (sqlite.prepare('PRAGMA table_info(keychain)').all() as Array<{ name: string }>).map((column) => column.name);
  for (const column of ['name', 'key_type', 'public_key', 'fingerprint', 'certificate', 'has_certificate']) {
    assert.ok(keyColumns.includes(column), `keychain.${column}`);
  }
  assert.equal(hostColumns.includes('password'), false);
  assert.equal(hostColumns.includes('private_key'), false);
  assert.equal(keyColumns.includes('private_key'), false);
  const indexColumns = (sqlite.prepare('PRAGMA table_info(account_metadata_index)').all() as Array<{ name: string }>).map((column) => column.name);
  for (const column of ['account_id', 'encrypted_payload', 'version', 'updated_at']) {
    assert.ok(indexColumns.includes(column), `account_metadata_index.${column}`);
  }
  sqlite.close();
});

test('POST /api/hosts/:id/host-key 仅更新信任元数据、保留凭据并校验公钥与指纹一致', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const cert = sshCertificateFixture('ed25519');
  const hostPublicKey = cert.publicKey;
  const fingerprint = `SHA256:${createHash('sha256').update(cert.publicKeyBlob).digest('base64').replace(/=+$/, '')}`;
  const ca = createCertificateAuthority('ed25519');
  const created = await f.hostRequest('POST', '/api/hosts', {
    name: '信任主机', group: '测试', host: '10.0.0.7', port: 2222, username: 'ops',
    authMethod: 'password', password: 'trust-host-password',
  });
  assert.equal(created.status, 201);
  const host = (await created.json()).host;

  await assert.rejects(
    f.hostRequest('POST', `/api/hosts/${host.id}/host-key`, { fingerprint: 'md5:abc' }),
    (error: any) => error.status === 400,
  );
  await assert.rejects(
    f.hostRequest('POST', `/api/hosts/${host.id}/host-key`, { hostPublicKey: 'not a key' }),
    (error: any) => error.status === 400,
  );
  await assert.rejects(
    f.hostRequest('POST', `/api/hosts/${host.id}/host-key`, {}),
    (error: any) => error.status === 400,
  );
  await assert.rejects(
    f.hostRequest('POST', `/api/hosts/${host.id}/host-key`, { fingerprint: `SHA256:${'A'.repeat(43)}`, hostPublicKey }),
    (error: any) => error.status === 400 && /不匹配/.test(error.message),
  );

  const filled = await f.hostRequest('POST', `/api/hosts/${host.id}/host-key`, {
    fingerprint, hostPublicKey, hostCaKey: ca.publicKey,
  });
  assert.equal(filled.status, 200);
  const filledHost = (await filled.json() as any).host;
  assert.equal(filledHost.fingerprint, fingerprint);
  assert.equal(filledHost.hostPublicKey, hostPublicKey);
  assert.equal(filledHost.hostCaKey, ca.publicKey);
  assert.equal(filledHost.name, '信任主机');
  assert.equal(filledHost.port, 2222);
  assert.equal(filledHost.hasCredential, true);

  // 明文列保持清空；信任元数据同步进加密索引。
  const row = f.hostColumns(host.id);
  assert.equal(row.metadata_json, null);
  const stored = await decryptHost(f.indexRow().encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.equal(stored.hosts[host.id].metadata.hostPublicKey, hostPublicKey);
  assert.equal(stored.hosts[host.id].metadata.fingerprint, fingerprint);
  assert.equal(stored.hosts[host.id].metadata.hostCaKey, ca.publicKey);
  const payload = await decryptHost(row.encrypted_payload, encryptionKey, 'owner', host.id) as any;
  assert.equal(payload.password, 'trust-host-password');
  assert.equal(payload.hostPublicKey, hostPublicKey);
  assert.equal(payload.name, '信任主机');
  assert.equal(payload.port, 2222);

  const listed = await (await f.hostRequest('GET', '/api/hosts')).json() as any;
  assert.equal(listed.hosts[0].hostPublicKey, hostPublicKey);
  assert.equal(listed.hosts[0].fingerprint, fingerprint);
  assert.equal(JSON.stringify(listed).includes('trust-host-password'), false);

  const clearedCa = await f.hostRequest('POST', `/api/hosts/${host.id}/host-key`, { hostCaKey: '' });
  assert.equal(clearedCa.status, 200);
  const clearedCaHost = (await clearedCa.json() as any).host;
  assert.equal(clearedCaHost.hostCaKey, undefined);
  assert.equal(clearedCaHost.fingerprint, fingerprint);
  assert.equal(clearedCaHost.hostPublicKey, hostPublicKey);

  const clearedKey = await f.hostRequest('POST', `/api/hosts/${host.id}/host-key`, { hostPublicKey: '' });
  assert.equal(clearedKey.status, 200);
  const clearedKeyHost = (await clearedKey.json() as any).host;
  assert.equal(clearedKeyHost.hostPublicKey, undefined);
  assert.equal(clearedKeyHost.fingerprint, fingerprint);
  const finalPayload = await decryptHost(f.hostColumns(host.id).encrypted_payload, encryptionKey, 'owner', host.id) as any;
  assert.equal(finalPayload.password, 'trust-host-password');
  assert.equal(finalPayload.hostCaKey, undefined);
  assert.equal(finalPayload.hostPublicKey, undefined);

  await assert.rejects(
    f.hostRequest('POST', '/api/hosts/11111111-1111-4111-8111-111111111111/host-key', { fingerprint }),
    (error: any) => error.status === 404,
  );
});

test('乐观并发冲突重试：索引写入与并发版本变化后重读重算', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const created = await f.hostRequest('POST', '/api/hosts', {
    name: '并发主机', group: '测试', host: '10.0.0.5', port: 22, username: 'root',
    authMethod: 'password', password: 'race-secret',
  });
  const host = (await created.json()).host;
  assert.equal(f.indexRow().version, 1);

  // 模拟写入前并发版本被改动：更新索引时 WHERE version = 1 不再命中，重读后成功写入。
  let conflicts = 0;
  const racingEnv = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        const statement = f.env.DB.prepare(sql);
        let target = statement;
        const wrapped = {
          bind(...values: any[]) { target = statement.bind(...values); return wrapped; },
          async first() { return target.first(); },
          async all() { return target.all(); },
          async run() {
            if (sql.startsWith('UPDATE account_metadata_index SET encrypted_payload') && conflicts++ === 0) {
              // 模拟另一写入已把 version 从 1 提升到 2。
              f.sqlite.prepare('UPDATE account_metadata_index SET version = 2, updated_at = ?').run(Date.now());
            }
            return target.run();
          },
        };
        return wrapped;
      },
    },
  } as unknown as Env;
  const updated = await f.hostRequest('PUT', `/api/hosts/${host.id}`, {
    name: '并发主机-更新', group: '测试', host: '10.0.0.5', port: 22, username: 'root',
    authMethod: 'password', password: 'race-secret',
  }, { env: racingEnv });
  assert.equal(updated.status, 200);
  assert.ok(f.indexRow().version >= 2);
  const index = await decryptHost(f.indexRow().encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.equal(index.hosts[host.id].metadata.name, '并发主机-更新');
});

test('密钥轮换后索引仍可读：旧写密钥密文由 ENCRYPTION_KEYS 解密', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const oldKey = Buffer.alloc(32, 11).toString('base64');
  const newKey = Buffer.alloc(32, 12).toString('base64');
  const created = await f.hostRequest('POST', '/api/hosts', {
    name: '轮换主机', group: '测试', host: '10.0.0.9', port: 22, username: 'root',
    authMethod: 'password', password: 'rotate-secret',
  }, { env: { ...f.env, ENCRYPTION_KEY: oldKey } as Env });
  assert.equal(created.status, 201);
  const host = (await created.json()).host;
  const stored = f.indexRow();
  assert.match(stored.encrypted_payload, /^v2\./);
  assert.equal(stored.encrypted_payload.includes('轮换主机'), false);

  // 旧写密钥（old）无法直接解密索引；轮换配置（new:new,old:old）可解密。
  const rotatingEnv = { ...f.env, ENCRYPTION_KEYS: `new:${newKey},old:${oldKey}` } as unknown as Env;
  const state = await loadMetadataIndex(rotatingEnv, 'owner');
  assert.equal(state.version, 1);
  assert.equal(state.index.hosts[host.id].metadata.name, '轮换主机');
  const newOnly = { ...f.env, ENCRYPTION_KEYS: `new:${newKey}` } as unknown as Env;
  await assert.rejects(loadMetadataIndex(newOnly, 'owner'));

  // 列表用轮换配置仍可读取。
  const listed = await f.hostRequest('GET', '/api/hosts', undefined, { env: rotatingEnv });
  assert.equal(listed.status, 200);
  const body = await listed.json() as any;
  assert.equal(body.hosts[0].name, '轮换主机');
});

test('v1 旧格式主机密文：旧行无索引时回退解密一次并回填索引', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = '66666666-6666-4666-8666-666666666666';
  const payload = {
    name: 'v1 旧主机', group: '旧分组', host: '10.0.0.3', port: 22, username: 'root', authMethod: 'password',
    password: 'v1-password-value', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
    fingerprint: '', sessionPlacement: 'auto', system: null,
  };
  // 手工构造 v1 密文（AAD edgessh:v1:<accountId>:<id>）。
  const encoder = new TextEncoder();
  const keyBytes = Uint8Array.from(Buffer.from(encryptionKey, 'base64'));
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv, additionalData: encoder.encode(`edgessh:v1:owner:${id}`),
  }, key, encoder.encode(JSON.stringify(payload)));
  const base64Bytes = (bytes: Uint8Array) => {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  };
  f.sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(id, 'owner', `v1.${base64Bytes(iv)}.${base64Bytes(new Uint8Array(ciphertext))}`, 100);

  const listed = await f.hostRequest('GET', '/api/hosts');
  assert.equal(listed.status, 200);
  const body = await listed.json() as any;
  assert.equal(body.hosts[0].name, 'v1 旧主机');
  assert.equal(JSON.stringify(body).includes('v1-password-value'), false);
  const index = await decryptHost(f.indexRow().encrypted_payload, encryptionKey, 'owner', 'metadata-index:v1');
  assert.equal(index.hosts[id].metadata.name, 'v1 旧主机');
  assert.equal(index.hosts[id].metadata.host, '10.0.0.3');
});
