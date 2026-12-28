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
      export { hostMetadata } from './src/accounts/host-payload.ts';`,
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
const { hostsRoute, keychainRoute, readKeychainKey, encryptHost, decryptHost, apiFailure } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const encryptionKey = Buffer.alloc(32, 13).toString('base64');
const invalidKey = 'not-a-valid-32-byte-base64-secret';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_accounts.sql', '0005_keychain.sql', '0006_security_audit.sql', '0010_host_metadata.sql', '0015_audit_source.sql']) {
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
  return { sqlite, env, queries, hostRequest, keyRequest, insertLegacyHost, hostColumns, keyColumns };
}

const location = { city: 'Tokyo', country: 'Japan', countryCode: 'JP', latitude: 35.6762, longitude: 139.6503 };

test('主机创建/更新同步写入公开元数据列，列表只读元数据且不解密密文', async (context) => {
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

  const row = f.hostColumns(host.id);
  assert.equal(row.name, '生产主机');
  assert.equal(row.group_name, '运维');
  assert.equal(row.host, '10.0.0.5');
  assert.equal(row.port, 2200);
  assert.equal(row.username, 'ops');
  assert.equal(row.auth_method, 'publickey');
  assert.equal(row.keychain_id, null);
  assert.deepEqual(JSON.parse(row.keychain_refs), []);
  assert.equal(row.has_certificate, 1);
  assert.equal(typeof row.location_checked_at, 'number');
  const stored = JSON.parse(row.metadata_json);
  assert.equal(stored.name, '生产主机');
  assert.equal(stored.certificate, cert.certificate);
  assert.equal(stored.hostCaKey, ca.publicKey);
  assert.equal(stored.hasCredential, true);
  // 明文元数据列绝不包含私钥材料或任何凭据字段。
  assert.equal(row.metadata_json.includes('PRIVATE KEY'), false);
  assert.equal('password' in stored, false);
  assert.equal('privateKey' in stored, false);
  assert.equal('keyPassphrase' in stored, false);

  const updated = await f.hostRequest('PUT', `/api/hosts/${host.id}`, {
    name: '重命名主机', group: '新分组', host: '10.0.0.5', port: 2200, username: 'ops',
    authMethod: 'publickey', privateKey: cert.privateKeyPem, certificate: cert.certificate,
    hostCaKey: ca.publicKey, fingerprint: `SHA256:${'A'.repeat(43)}`,
    initialCommand: 'echo hi', termType: 'xterm-256color', encoding: 'utf-8',
  });
  assert.equal(updated.status, 200);
  assert.equal(f.hostColumns(host.id).name, '重命名主机');
  assert.equal(f.hostColumns(host.id).group_name, '新分组');

  // 破坏密文（并使用无效密钥）后列表仍成功，证明列表路径没有解密主机载荷。
  f.sqlite.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', host.id);
  const listed = await f.hostRequest('GET', '/api/hosts', undefined, { env: { ...f.env, ENCRYPTION_KEY: invalidKey } as Env });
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

  // 系统信息写入同样同步更新元数据列，列表无需解密即可看到最新值。
  f.sqlite.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ?')
    .run(await encryptHost({
      name: '重命名主机', group: '新分组', host: '10.0.0.5', port: 2200, username: 'ops',
      authMethod: 'publickey', privateKey: cert.privateKeyPem, certificate: cert.certificate,
      initialCommand: 'echo hi', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: `SHA256:${'A'.repeat(43)}`,
      location: null, locationCheckedAt: Date.now(), sessionPlacement: 'auto', system: null,
    }, encryptionKey, 'owner', host.id), host.id);
  const system = await f.hostRequest('POST', `/api/hosts/${host.id}/system`, {
    family: 'linux', distribution: 'debian', name: 'Debian', version: '12', architecture: 'x64',
  });
  assert.equal(system.status, 200);
  f.sqlite.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', host.id);
  const listedWithSystem = await (await f.hostRequest('GET', '/api/hosts', undefined, {
    env: { ...f.env, ENCRYPTION_KEY: invalidKey } as Env,
  })).json() as any;
  assert.equal(listedWithSystem.hosts[0].system.name, 'Debian');
});

test('旧行缺少元数据列时列表回退解密一次并尽力回填；回填失败不影响响应', async (context) => {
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

  const after = f.hostColumns(id);
  assert.equal(after.name, '旧主机');
  assert.equal(after.group_name, '旧分组');
  assert.equal(after.host, '10.0.0.9');
  assert.equal(after.port, 22);
  assert.equal(after.username, 'root');
  assert.equal(after.auth_method, 'password');
  assert.deepEqual(JSON.parse(after.keychain_refs), []);
  assert.equal(after.metadata_json.includes('legacy-password-secret'), false);
  assert.equal(JSON.parse(after.metadata_json).name, '旧主机');

  // 回填后即使密文损坏，第二次列表仍从元数据列返回相同结果。
  f.sqlite.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', id);
  const second = await (await f.hostRequest('GET', '/api/hosts', undefined, {
    env: { ...f.env, ENCRYPTION_KEY: invalidKey } as Env,
  })).json() as any;
  assert.equal(second.hosts[0].name, '旧主机');
  assert.equal(second.hosts[0].port, 22);

  // 回填写回失败是尽力而为，不阻断列表响应。
  const otherId = '22222222-2222-4222-8222-222222222222';
  await f.insertLegacyHost(otherId, { ...payload, name: '回填失败旧主机' }, 50);
  const failingEnv = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        if (sql.startsWith('UPDATE hosts SET name = ?')) {
          return {
            bind() { return this; },
            async first() { throw new Error('unexpected first'); },
            async all() { throw new Error('unexpected all'); },
            async run() { throw new Error('simulated backfill failure'); },
          };
        }
        return f.env.DB.prepare(sql);
      },
    },
  } as unknown as Env;
  const failedBackfill = await f.hostRequest('GET', '/api/hosts', undefined, { env: failingEnv });
  assert.equal(failedBackfill.status, 200);
  const failedBody = await failedBackfill.json() as any;
  assert.deepEqual(failedBody.hosts.map((host: any) => host.name).sort(), ['旧主机', '回填失败旧主机'].sort());
  assert.equal(f.hostColumns(otherId).metadata_json, null);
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
  const response = await f.hostRequest('GET', '/api/hosts', undefined, {
    env: { ...f.env, ENCRYPTION_KEY: invalidKey } as Env, cliToken: token,
  });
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

test('密钥链列表不解密私钥/口令密文，旧行回填后也只读公开元数据', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const generated = await (await f.keyRequest('POST', '/api/keychain', { name: '生产密钥', generate: true })).json();
  const cert = sshCertificateFixture('ed25519');
  const certKey = await (await f.keyRequest('POST', '/api/keychain', {
    name: '证书密钥', privateKey: cert.privateKeyPem, certificate: cert.certificate,
  })).json();
  const keyId = generated.key.id;
  const certKeyId = certKey.key.id;

  const row = f.keyColumns(keyId);
  assert.equal(row.name, '生产密钥');
  assert.equal(row.key_type, generated.key.publicKey.split(' ')[0]);
  assert.equal(row.public_key, generated.key.publicKey);
  assert.equal(row.fingerprint, generated.key.fingerprint);
  assert.equal(row.certificate, null);
  assert.equal(row.has_certificate, 0);
  assert.equal(row.encrypted_payload.includes('BEGIN'), false);
  const certRow = f.keyColumns(certKeyId);
  assert.equal(certRow.certificate, cert.certificate);
  assert.equal(certRow.has_certificate, 1);

  // 破坏密文并使用无效密钥：列表仍成功且返回公开元数据，证明没有解密私钥/口令密文。
  f.sqlite.prepare('UPDATE keychain SET encrypted_payload = ?').run('v1.invalid.invalid');
  const listed = await f.keyRequest('GET', '/api/keychain', undefined, {
    env: { ...f.env, ENCRYPTION_KEY: invalidKey } as Env,
  });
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

  // 旧密钥行缺少元数据列：列表回退解密一次并回填，之后即使密文损坏也不再解密。
  const legacyId = '33333333-3333-4333-8333-333333333333';
  const legacy = {
    name: '旧密钥', publicKey: 'ssh-ed25519 AAAALegacyKey', privateKey: 'legacy-private-key-secret',
    fingerprint: 'SHA256:legacy', passphrase: 'legacy-passphrase-secret',
  };
  f.sqlite.prepare('INSERT INTO keychain(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(legacyId, 'owner', await encryptHost(legacy, encryptionKey, 'owner', `keychain:${legacyId}`), 10);
  assert.equal(f.keyColumns(legacyId).public_key, null);
  const listedLegacy = await (await f.keyRequest('GET', '/api/keychain')).json() as any;
  const legacyKey = listedLegacy.keys.find((key: any) => key.id === legacyId);
  assert.equal(legacyKey.name, '旧密钥');
  assert.equal(legacyKey.publicKey, legacy.publicKey);
  assert.equal(legacyKey.fingerprint, legacy.fingerprint);
  assert.equal(JSON.stringify(listedLegacy).includes('legacy-private-key-secret'), false);
  assert.equal(JSON.stringify(listedLegacy).includes('legacy-passphrase-secret'), false);
  const backfilled = f.keyColumns(legacyId);
  assert.equal(backfilled.name, '旧密钥');
  assert.equal(backfilled.key_type, 'ssh-ed25519');
  assert.equal(backfilled.public_key, legacy.publicKey);
  assert.equal(backfilled.fingerprint, legacy.fingerprint);
  assert.equal(backfilled.certificate, null);
  assert.equal(backfilled.has_certificate, 0);
  assert.equal(String(backfilled.public_key).includes('legacy-private-key-secret'), false);
  f.sqlite.prepare('UPDATE keychain SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', legacyId);
  const listedAgain = await (await f.keyRequest('GET', '/api/keychain', undefined, {
    env: { ...f.env, ENCRYPTION_KEY: invalidKey } as Env,
  })).json() as any;
  assert.equal(listedAgain.keys.find((key: any) => key.id === legacyId).name, '旧密钥');
});

test('密钥链删除引用扫描不解密密钥链私钥，覆盖目标与跳板机引用及旧主机行', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const createKey = async (name: string) =>
    (await (await f.keyRequest('POST', '/api/keychain', { name, generate: true })).json()).key;

  // 1) 顶层主机引用：破坏密钥链密文后删除仍返回 409，证明扫描未读取密钥链密文。
  const keyA = await createKey('引用密钥 A');
  const hostA = (await (await f.hostRequest('POST', '/api/hosts', {
    name: '引用主机 A', group: '测试', host: '10.0.0.5', port: 22, username: 'root',
    authMethod: 'publickey', keychainId: keyA.id,
  })).json()).host;
  const stored = f.hostColumns(hostA.id);
  assert.equal(stored.keychain_id, keyA.id);
  assert.deepEqual(JSON.parse(stored.keychain_refs), [keyA.id]);
  f.sqlite.prepare('UPDATE keychain SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', keyA.id);
  await assert.rejects(f.keyRequest('DELETE', `/api/keychain/${keyA.id}`), /仍被主机/);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM keychain WHERE id = ?').get(keyA.id).count, 1);

  // 解除引用后删除成功（同样不解密已损坏的密钥链密文）。
  await f.hostRequest('PUT', `/api/hosts/${hostA.id}`, {
    name: '引用主机 A', group: '测试', host: '10.0.0.5', port: 22, username: 'root',
    authMethod: 'password', password: 'new-password',
  });
  assert.deepEqual(JSON.parse(f.hostColumns(hostA.id).keychain_refs), []);
  const deleted = await f.keyRequest('DELETE', `/api/keychain/${keyA.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM keychain WHERE id = ?').get(keyA.id).count, 0);

  // 2) 跳板机引用：keychain_refs 同时记录跳板机链的密钥引用。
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
  assert.deepEqual(JSON.parse(f.hostColumns(legacyHostId).keychain_refs), [keyB.id]);
  f.sqlite.prepare('UPDATE keychain SET encrypted_payload = ? WHERE id = ?').run('v1.invalid.invalid', keyB.id);
  await assert.rejects(f.keyRequest('DELETE', `/api/keychain/${keyB.id}`), /仍被主机/);

  // 3) 旧主机行（keychain_refs 为 NULL）回退解密主机载荷后仍能阻止删除。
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
  assert.deepEqual(JSON.parse(f.hostColumns(legacyRefHostId).keychain_refs), [keyC.id]);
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

test('迁移 0001..0010 可按顺序执行并创建公开元数据列', () => {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of [
    '0001_accounts.sql', '0002_workspace_state.sql', '0003_snippets.sql', '0004_forward_rules.sql',
    '0005_keychain.sql', '0006_security_audit.sql', '0007_access_admin.sql', '0008_cli_auth_codes.sql',
    '0009_cli_tokens.sql', '0010_host_metadata.sql', '0015_audit_source.sql',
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

  const row = f.hostColumns(host.id);
  const stored = JSON.parse(row.metadata_json);
  assert.equal(stored.hostPublicKey, hostPublicKey);
  assert.equal(stored.fingerprint, fingerprint);
  assert.equal(stored.hostCaKey, ca.publicKey);
  assert.equal(row.metadata_json.includes('trust-host-password'), false);
  const payload = await decryptHost(row.encrypted_payload, encryptionKey, 'owner', host.id) as any;
  assert.equal(payload.password, 'trust-host-password');
  assert.equal(payload.hostPublicKey, hostPublicKey);
  assert.equal(payload.name, '信任主机');
  assert.equal(payload.port, 2222);

  const listed = await (await f.hostRequest('GET', '/api/hosts', undefined, {
    env: { ...f.env, ENCRYPTION_KEY: invalidKey } as Env,
  })).json() as any;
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
