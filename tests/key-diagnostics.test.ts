import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import { encryptHost } from '../src/accounts/crypto.ts';
import type { Env } from '../src/types.ts';
import { MISSING_SSH_KEYGEN, encryptedKeyFixture, hasSshKeygen } from './fixtures/encrypted-keys.ts';
import { pemKeyFixture } from './fixtures/pem-keys.ts';
import { generateSSHCertificate, sshCertificateFixture } from './fixtures/ssh-certificates.ts';

const bundle = await build({
  stdin: {
    contents: `export * from './src/accounts/keychain.ts';
      export * from './src/accounts/hosts.ts';
      export * from './src/accounts/security.ts';
      export * from './src/accounts/audit.ts';
      export * from './src/accounts/crypto.ts';
      export * from './src/accounts/totp.ts';
      export * from './src/ssh/key-info.ts';
      export * from './src/ssh/auth.ts';
      export * from './src/shared/connection-diagnostics.ts';
      export * from './src/backend/session.ts';
      export * from './src/backend/durable-object.ts';
      export { SSHAuthDefectError, SSHKeyExchangeError } from './src/ssh/client.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  plugins: [{
    name: 'no-real-sockets',
    setup(build) {
      build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
      build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
        contents: `export function connect(...args) { const stub = globalThis.__EDGESSH_TEST_CONNECT__; if (!stub) throw Error("Real sockets forbidden"); return stub(...args); }`,
      }));
    },
  }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  keychainRoute, hostsRoute, diagnoseKeychain, inspectPublicKey, SSHSession, SSHSessionDO,
  SSHAuthDefectError, SSHKeyExchangeError, generateTotpSecret, totpCode, enableOtp, issueStepUpToken,
  ConnectionDiagnosticsTracker, classifyConnectionFailure, connectionStageForError, connectionStageForEvent,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of [
    '0001_accounts.sql', '0005_keychain.sql', '0006_security_audit.sql', '0010_host_metadata.sql',
    '0012_audit_retention.sql', '0015_audit_source.sql', '0016_metadata_index.sql',
    '0017_step_up_uses.sql', '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql',
  ]) sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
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
  const env: any = {
    AUTH_PROVIDER: 'github',
    ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
    DB: { prepare },
  };
  env.SSH_SESSIONS = {
    idFromName(name: string) { return name; },
    get() {
      return {
        async fetch(request: Request): Promise<Response> {
          const object = new SSHSessionDO({ getWebSockets: () => [] }, env);
          return object.fetch(request);
        },
      };
    },
  };
  const keychain = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    keychainRoute(new Request(`https://example.com${path}`, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env as Env, 'owner', path, 'web');
  const hosts = async (method: string, path: string, body?: unknown) =>
    hostsRoute(new Request(`https://example.com${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }), env as Env, 'owner', path);
  return { sqlite, env, keychain, hosts, prepare };
}

function hostInput(overrides: Record<string, unknown> = {}) {
  return {
    name: '主机', group: '个人', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password',
    password: 'm5-test-password-1', initialCommand: '', termType: 'xterm', encoding: 'utf-8',
    fingerprint: '', location: { country: 'Test' }, ...overrides,
  };
}

test('公钥类型与位数解析覆盖 Ed25519、RSA、ECDSA 与畸形输入', () => {
  const ed = pemKeyFixture('ed25519Pkcs8');
  assert.deepEqual(inspectPublicKey(ed.publicKey), { keyType: 'ssh-ed25519', bits: 256 });
  const rsa = pemKeyFixture('rsaPkcs8');
  assert.deepEqual(inspectPublicKey(rsa.publicKey), { keyType: 'ssh-rsa', bits: 2048 });
  const p384 = pemKeyFixture('ecPkcs8P384');
  assert.deepEqual(inspectPublicKey(p384.publicKey), { keyType: 'ecdsa-sha2-nistp384', bits: 384 });
  const p521 = pemKeyFixture('ecPkcs8P521');
  assert.deepEqual(inspectPublicKey(p521.publicKey), { keyType: 'ecdsa-sha2-nistp521', bits: 521 });
  assert.deepEqual(inspectPublicKey('ssh-ed25519 not-base64'), { keyType: 'ssh-ed25519', bits: 256 });
  assert.deepEqual(inspectPublicKey('ssh-rsa AAAA'), { keyType: 'ssh-rsa' });
  assert.deepEqual(inspectPublicKey('   '), { keyType: 'unknown' });
});

test('密钥链一键体检输出类型/位数/指纹、证书有效期与 principal、引用主机，且不泄露秘密', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const created: Record<string, any> = {};
  const create = async (name: string, body: Record<string, unknown>) => {
    const response = await f.keychain('POST', '/api/keychain', { name, ...body });
    assert.equal(response.status, 201);
    const key = (await response.json()).key;
    created[name] = key;
    return key;
  };
  await create('ed25519', { generate: true });
  const rsa = pemKeyFixture('rsaPkcs8');
  await create('rsa', { privateKey: rsa.pem, publicKey: rsa.publicKey });
  const ec = pemKeyFixture('ecPkcs8P384');
  await create('ecdsa', { privateKey: ec.pem, publicKey: ec.publicKey });
  const cert = sshCertificateFixture('ed25519');
  await create('cert', { privateKey: cert.privateKeyPem, certificate: cert.certificate });
  const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
  const expired = generateSSHCertificate('过期证书', 'ed25519', {}, {
    keyId: 'expired-key', principals: ['deploy', 'ops'], validAfter: nowSeconds - 3600n, validBefore: nowSeconds - 60n,
  });
  await create('expired', { privateKey: expired.privateKeyPem, certificate: expired.certificate });
  const encrypted = pemKeyFixture('ed25519Pkcs8Encrypted');
  await create('encrypted', { privateKey: encrypted.pem, passphrase: encrypted.passphrase });

  const targetHost = await f.hosts('POST', '/api/hosts', hostInput({
    name: '生产机', authMethod: 'publickey', keychainId: created.cert.id, password: undefined,
  }));
  assert.equal(targetHost.status, 201);
  const jumpHost = await f.hosts('POST', '/api/hosts', hostInput({
    name: '跳板目标', host: '10.0.0.5', authMethod: 'publickey', keychainId: created.rsa.id, password: undefined,
    jump: { host: '1.1.1.1', port: 2222, username: 'jump', authMethod: 'publickey', keychainId: created.expired.id },
  }));
  assert.equal(jumpHost.status, 201);

  const response = await f.keychain('GET', '/api/keychain/diagnostics');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const result = await response.json();
  assert.equal(typeof result.checkedAt, 'number');
  assert.equal(result.summary.total, 6);
  assert.equal(result.summary.error, 1);
  assert.equal(result.summary.warning, 1);
  assert.equal(result.summary.ok, 4);
  const byId = new Map(result.keys.map((key: any) => [key.id, key]));
  const edKey: any = byId.get(created.ed25519.id);
  assert.equal(edKey.keyType, 'ssh-ed25519');
  assert.equal(edKey.bits, 256);
  assert.equal(edKey.fingerprint, created.ed25519.fingerprint);
  assert.equal(edKey.parse, 'ok');
  assert.equal(edKey.passphrase, 'not-set');
  assert.equal(edKey.status, 'ok');
  assert.deepEqual(edKey.hosts, []);
  const rsaKey: any = byId.get(created.rsa.id);
  assert.equal(rsaKey.keyType, 'ssh-rsa');
  assert.equal(rsaKey.bits, 2048);
  assert.deepEqual(rsaKey.hosts.map((host: any) => host.name), ['跳板目标']);
  const ecKey: any = byId.get(created.ecdsa.id);
  assert.equal(ecKey.keyType, 'ecdsa-sha2-nistp384');
  assert.equal(ecKey.bits, 384);
  const certKey: any = byId.get(created.cert.id);
  assert.equal(certKey.certificate.state, 'expiring');
  assert.deepEqual(certKey.certificate.principals, ['root']);
  assert.equal(certKey.certificate.keyId, 'edgessh-test');
  assert.equal(certKey.status, 'warning');
  assert.equal(certKey.issues[0].code, 'certificate_expiring');
  assert.deepEqual(certKey.hosts.map((host: any) => host.name), ['生产机']);
  const expiredKey: any = byId.get(created.expired.id);
  assert.equal(expiredKey.certificate.state, 'expired');
  assert.deepEqual(expiredKey.certificate.principals, ['deploy', 'ops']);
  assert.equal(expiredKey.status, 'error');
  assert.equal(expiredKey.issues[0].code, 'certificate_expired');
  assert.match(expiredKey.issues[0].message, /过期/);
  assert.deepEqual(expiredKey.hosts.map((host: any) => host.name), ['跳板目标']);
  const encryptedKey: any = byId.get(created.encrypted.id);
  assert.equal(encryptedKey.passphrase, 'valid');
  assert.equal(encryptedKey.parse, 'ok');
  assert.equal(encryptedKey.keyType, 'ssh-ed25519');

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('PRIVATE KEY'), false);
  assert.equal(serialized.includes(encrypted.passphrase), false);
  assert.equal(serialized.includes('BEGIN OPENSSH'), false);
  assert.equal('privateKey' in edKey, false);
  assert.equal(edKey.passphrase, 'not-set');

  const auditRows = f.sqlite.prepare("SELECT action, target_type, target_id, source FROM audit_log WHERE action = 'keychain.diagnostics'").all();
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].target_type, 'keychain');
  assert.equal(auditRows[0].source, 'web');
  const auditDump = JSON.stringify(f.sqlite.prepare('SELECT * FROM audit_log').all());
  assert.equal(auditDump.includes(encrypted.passphrase), false);
  assert.equal(auditDump.includes('PRIVATE KEY'), false);

  // 索引过期时回退解密主机载荷并重建引用关系。
  f.sqlite.prepare('UPDATE hosts SET updated_at = updated_at + 1').run();
  const refreshed = await (await f.keychain('GET', '/api/keychain/diagnostics')).json();
  const refreshedCert = refreshed.keys.find((key: any) => key.id === created.cert.id);
  assert.deepEqual(refreshedCert.hosts.map((host: any) => host.name), ['生产机']);
});

test('体检明确标注解析失败、口令缺失/错误、密文损坏、证书不匹配与指纹不一致', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const insert = async (id: string, payload: Record<string, unknown> | string) => {
    const encrypted = typeof payload === 'string'
      ? payload
      : await encryptHost(payload, f.env.ENCRYPTION_KEY, 'owner', `keychain:${id}`);
    f.sqlite.prepare('INSERT INTO keychain(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, 'owner', encrypted, 100);
    return id;
  };
  const encryptedKey = pemKeyFixture('ed25519Pkcs8Encrypted');
  const plain = pemKeyFixture('ed25519Pkcs8');
  const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
  const cert = generateSSHCertificate('长期有效证书', 'ed25519', {}, {
    keyId: 'long-lived', principals: ['root'], validAfter: nowSeconds - 60n, validBefore: nowSeconds + 40n * 86_400n,
  });
  const otherCert = sshCertificateFixture('ecdsaP256');
  const ids = {
    parse: await insert('11111111-1111-4111-8111-111111111111', {
      name: '解析失败', publicKey: plain.publicKey, fingerprint: plain.fingerprint, privateKey: 'not-a-key',
    }),
    missing: await insert('22222222-2222-4222-8222-222222222222', {
      name: '缺少口令', publicKey: encryptedKey.publicKey, fingerprint: encryptedKey.fingerprint, privateKey: encryptedKey.pem,
    }),
    invalid: await insert('33333333-3333-4333-8333-333333333333', {
      name: '口令错误', publicKey: encryptedKey.publicKey, fingerprint: encryptedKey.fingerprint,
      privateKey: encryptedKey.pem, passphrase: 'definitely-wrong-passphrase',
    }),
    unreadable: await insert('44444444-4444-4444-8444-444444444444', 'not-a-valid-ciphertext'),
    mismatch: await insert('55555555-5555-4555-8555-555555555555', {
      name: '指纹不一致', publicKey: plain.publicKey, fingerprint: 'SHA256:wrong-fingerprint', privateKey: plain.pem,
    }),
    certificate: await insert('66666666-6666-4666-8666-666666666666', {
      name: '证书不匹配', publicKey: plain.publicKey, fingerprint: plain.fingerprint,
      privateKey: plain.pem, certificate: otherCert.certificate,
    }),
    certKey: await insert('77777777-7777-4777-8777-777777777777', {
      name: '证书正常', publicKey: cert.publicKey, fingerprint: cert.fingerprint,
      privateKey: cert.privateKeyPem, certificate: cert.certificate,
    }),
  };
  const result = await diagnoseKeychain(f.env as Env, 'owner');
  const byId = new Map(result.keys.map((key: any) => [key.id, key]));
  const parse: any = byId.get(ids.parse);
  assert.equal(parse.parse, 'failed');
  assert.equal(parse.issues[0].code, 'parse_failed');
  assert.equal(parse.status, 'error');
  const missing: any = byId.get(ids.missing);
  assert.equal(missing.passphrase, 'missing');
  assert.equal(missing.issues[0].code, 'passphrase_missing');
  const invalid: any = byId.get(ids.invalid);
  assert.equal(invalid.passphrase, 'invalid');
  assert.equal(invalid.issues[0].code, 'passphrase_invalid');
  const unreadable: any = byId.get(ids.unreadable);
  assert.equal(unreadable.issues[0].code, 'unreadable');
  assert.equal(unreadable.name, '未知密钥');
  assert.equal(unreadable.fingerprint, '');
  const mismatch: any = byId.get(ids.mismatch);
  assert.equal(mismatch.parse, 'ok');
  assert.equal(mismatch.status, 'warning');
  assert.equal(mismatch.issues[0].code, 'fingerprint_mismatch');
  assert.equal(mismatch.fingerprint, plain.fingerprint);
  const certificate: any = byId.get(ids.certificate);
  assert.equal(certificate.issues[0].code, 'certificate_mismatch');
  const certKey: any = byId.get(ids.certKey);
  assert.equal(certKey.certificate.state, 'valid');
  assert.equal(certKey.status, 'ok');
  assert.deepEqual(certKey.certificate.principals, ['root']);
  assert.equal(result.summary.total, 7);
  assert.equal(result.summary.error, 5);
  assert.equal(result.summary.warning, 1);
  assert.equal(result.summary.ok, 1);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(encryptedKey.pem), false);
  assert.equal(serialized.includes('definitely-wrong-passphrase'), false);
  assert.equal(serialized.includes(plain.pem), false);
});

test('密钥链体检沿用现有 step-up 边界', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const secret = generateTotpSecret();
  const base = Date.now() - 120_000;
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, base), base, 'web');
  await assert.rejects(
    f.keychain('GET', '/api/keychain/diagnostics'),
    (error: any) => error.status === 403 && error.code === 'step_up_required',
  );
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'keychain.diagnostics'").get().count, 0);

  const issueAt = base + 30_000;
  const issued = await issueStepUpToken(f.env, 'owner', await totpCode(secret, issueAt), issueAt, null);
  const allowed = await f.keychain('GET', '/api/keychain/diagnostics', undefined, { 'X-Step-Up-Token': issued.token });
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json()).summary.total, 0);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'keychain.diagnostics'").get().count, 1);
  await assert.rejects(
    f.keychain('GET', '/api/keychain/diagnostics', undefined, { 'X-Step-Up-Token': issued.token }),
    (error: any) => error.status === 403 && error.code === 'step_up_reused',
  );
  await assert.rejects(
    f.keychain('POST', '/api/keychain/diagnostics', {}),
    (error: any) => error.status === 405,
  );
});

test('连接诊断追踪器：成功握手按 TCP→KEX→认证→主机密钥全部通过', () => {
  const tracker = new ConnectionDiagnosticsTracker();
  tracker.onStatus('tcp_connecting', 'Connecting to 8.8.8.8:22');
  tracker.onStatus('tcp_connected', 'TCP connected to 8.8.8.8:22');
  tracker.onStatus('version_exchange', 'Exchanging SSH protocol versions');
  tracker.onStatus('version_ready', 'Version exchange complete; negotiating keys');
  tracker.onStatus('kex_negotiated', 'curve25519-sha256');
  tracker.onStatus('host_key_verified', 'Host key verified (ssh-ed25519)');
  tracker.onHostKey({ fingerprint: 'SHA256:abc', trusted: true });
  tracker.onStatus('authenticating', 'Encrypted transport established; authenticating');
  tracker.onReady();
  const stages = tracker.results();
  assert.deepEqual(stages.map((stage: any) => stage.id), ['tcp', 'kex', 'auth', 'host_key']);
  assert.deepEqual(stages.map((stage: any) => stage.status), ['ok', 'ok', 'ok', 'ok']);
  assert.match(stages[1].detail, /curve25519-sha256/);
  assert.match(stages[3].detail, /SHA256:abc/);
  assert.equal(tracker.failedStage(), undefined);
  assert.equal(tracker.suggestion(), undefined);
});

test('连接诊断追踪器：forward 模式 ready 补齐全部阶段', () => {
  const tracker = new ConnectionDiagnosticsTracker();
  tracker.onStatus('tcp_connecting', 'Connecting');
  tracker.onStatus('tcp_connected', 'TCP connected to 8.8.8.8:22');
  tracker.onStatus('version_ready', 'Version exchange complete');
  tracker.onStatus('kex_negotiated', 'mlkem768x25519-sha256');
  tracker.onHostKey({ fingerprint: 'SHA256:server', verifiedBy: 'certificate', trusted: true });
  tracker.onStatus('authenticating', 'Encrypted transport established; authenticating');
  tracker.onReady();
  const stages = tracker.results();
  assert.deepEqual(stages.map((stage: any) => stage.status), ['ok', 'ok', 'ok', 'ok']);
  assert.match(stages[3].detail, /主机证书验证/);
});

test('连接分层诊断：TCP 失败原因与修复建议可复现', () => {
  const cases: Array<[string, string, string]> = [
    ['connect ECONNREFUSED 8.8.8.8:22', 'connection_refused', '端口'],
    ['getaddrinfo ENOTFOUND missing.example', 'dns_failed', '域名'],
    ['TCP connection timed out', 'tcp_timeout', '防火墙'],
    ['Cloudflare Workers cannot connect to outbound TCP port 25', 'port_blocked', 'SSH 端口'],
    ['Private and reserved SSH targets are disabled', 'target_not_allowed', '跳板机'],
  ];
  for (const [message, reason, suggestionPart] of cases) {
    const tracker = new ConnectionDiagnosticsTracker();
    tracker.onStatus('tcp_connecting', 'Connecting');
    const failed = tracker.onFailure({ message, event: 'connection_failed', errorKind: 'network', stage: 'tcp' });
    assert.equal(failed, 'tcp', message);
    const stages = tracker.results();
    assert.equal(stages[0].status, 'failed');
    assert.equal(stages[0].reason, reason, message);
    assert.ok(stages[0].detail.length > 0);
    assert.match(stages[0].suggestion ?? '', new RegExp(suggestionPart));
    assert.deepEqual(stages.slice(1).map((stage: any) => stage.status), ['skipped', 'skipped', 'skipped']);
  }
  const timeout = new ConnectionDiagnosticsTracker();
  timeout.onStatus('tcp_connecting', 'Connecting');
  timeout.onTimeout('连接测试超时（30 秒）');
  assert.equal(timeout.results()[0].status, 'failed');
  assert.equal(timeout.results()[0].reason, 'tcp_timeout');
  assert.match(timeout.results()[0].detail, /30 秒/);
});

test('连接分层诊断：KEX 失败、认证失败、主机密钥失败与关闭事件分阶段归因', () => {
  const kex = new ConnectionDiagnosticsTracker();
  kex.onStatus('tcp_connected', 'TCP connected');
  kex.onStatus('version_exchange', 'Exchanging versions');
  assert.equal(kex.onFailure({
    message: 'The server does not support SSH 2.0', event: 'read_error', errorKind: 'kex', stage: 'kex',
  }), 'kex');
  assert.deepEqual(kex.results().map((stage: any) => stage.status), ['ok', 'failed', 'skipped', 'skipped']);
  assert.equal(kex.results()[1].reason, 'ssh2_unsupported');
  assert.match(kex.results()[1].suggestion ?? '', /SSH 2\.0/);

  const negotiation = new ConnectionDiagnosticsTracker();
  negotiation.onStatus('tcp_connected', 'TCP connected');
  negotiation.onFailure({ message: 'No common client cipher', errorKind: 'kex', stage: 'kex' });
  assert.equal(negotiation.results()[1].reason, 'kex_negotiation_failed');

  const auth = new ConnectionDiagnosticsTracker();
  auth.onStatus('tcp_connected', 'TCP connected');
  auth.onStatus('kex_negotiated', 'curve25519-sha256');
  auth.onStatus('host_key_verified', 'Host key verified (ssh-ed25519)');
  auth.onStatus('authenticating', 'Authenticating');
  assert.equal(auth.onFailure({
    message: 'SSH authentication failed', event: 'read_error', errorKind: 'auth', stage: 'auth',
  }), 'auth');
  const authStages = auth.results();
  assert.deepEqual(authStages.map((stage: any) => stage.status), ['ok', 'ok', 'failed', 'ok']);
  assert.equal(authStages[2].reason, 'auth_failed');
  assert.match(authStages[2].suggestion ?? '', /用户名/);
  assert.match(authStages[3].detail, /主机密钥已验证/);

  for (const [message, reason] of [
    ['Incorrect private key passphrase', 'passphrase_invalid'],
    ['This private key is encrypted; please provide its passphrase', 'passphrase_missing'],
    ['密钥不存在，请重新选择密钥链。', 'keychain_missing'],
    ['SSH certificate does not match the private key', 'certificate_invalid'],
    ['SSH keyboard-interactive authentication was cancelled or timed out', 'auth_interactive_cancelled'],
    ['SSH authentication requires an unsupported additional factor', 'auth_mfa_unsupported'],
  ] as const) {
    const tracker = new ConnectionDiagnosticsTracker();
    tracker.onFailure({ message, errorKind: 'auth', stage: 'auth' });
    assert.equal(tracker.results()[2].reason, reason, message);
    assert.equal(tracker.results()[2].status, 'failed');
    assert.ok(tracker.results()[2].suggestion);
  }

  const hostKey = new ConnectionDiagnosticsTracker();
  hostKey.onStatus('tcp_connected', 'TCP connected');
  hostKey.onStatus('kex_negotiated', 'curve25519-sha256');
  assert.equal(hostKey.onFailure({
    message: '主机指纹不匹配：请核对服务器指纹与高级设置里的主机指纹。',
    stage: 'host_key', errorKind: 'host_key', errorCode: 'host_key_mismatch',
  }), 'host_key');
  assert.deepEqual(hostKey.results().map((stage: any) => stage.status), ['ok', 'ok', 'skipped', 'failed']);
  assert.equal(hostKey.results()[3].reason, 'host_key_mismatch');
  assert.match(hostKey.results()[3].suggestion ?? '', /指纹/);

  const signature = new ConnectionDiagnosticsTracker();
  signature.onStatus('tcp_connected', 'TCP connected');
  signature.onFailure({ message: 'SSH host key signature verification failed', errorKind: 'host_key', stage: 'host_key' });
  assert.equal(signature.results()[3].reason, 'host_key_signature');
  const hostCert = new ConnectionDiagnosticsTracker();
  hostCert.onStatus('tcp_connected', 'TCP connected');
  hostCert.onFailure({ message: 'Server presented a host certificate but no host CA key is configured', errorKind: 'host_key', stage: 'host_key' });
  assert.equal(hostCert.results()[3].reason, 'host_certificate_failed');

  const closed = new ConnectionDiagnosticsTracker();
  closed.onStatus('tcp_connected', 'TCP connected');
  closed.onStatus('authenticating', 'Authenticating');
  assert.equal(closed.onClosed(1011), 'auth');
  assert.equal(closed.results()[2].reason, 'connection_closed');
  const transport = new ConnectionDiagnosticsTracker();
  transport.onTransportError('WebSocket 连接失败');
  assert.equal(transport.results()[0].reason, 'websocket_failed');
  assert.equal(transport.results()[1].status, 'skipped');
});

test('错误分类与阶段映射覆盖 errorKind/phase/event', () => {
  assert.equal(connectionStageForEvent('tcp_connecting'), 'tcp');
  assert.equal(connectionStageForEvent('host_key_verified'), 'host_key');
  assert.equal(connectionStageForEvent('authenticating'), 'auth');
  assert.equal(connectionStageForEvent('unknown_event'), undefined);
  assert.equal(connectionStageForError('network', 'version'), 'tcp');
  assert.equal(connectionStageForError('policy', 'connect'), 'tcp');
  assert.equal(connectionStageForError('kex', 'kex'), 'kex');
  assert.equal(connectionStageForError('auth', 'auth'), 'auth');
  assert.equal(connectionStageForError('keychain', 'connect'), 'auth');
  assert.equal(connectionStageForError('host_key', 'kex'), 'host_key');
  assert.equal(connectionStageForError('protocol', 'auth'), 'auth');
  assert.equal(connectionStageForError('protocol', 'kex'), 'kex');
  assert.equal(connectionStageForError(undefined, 'host-confirm'), 'host_key');
  assert.equal(connectionStageForError(undefined, 'version'), 'kex');
  assert.equal(connectionStageForError(undefined, undefined, undefined, 'Host key was not accepted'), 'host_key');
  const fallback = classifyConnectionFailure({ message: 'something unusual', stage: 'auth' });
  assert.equal(fallback.stage, 'auth');
  assert.equal(fallback.reason, 'auth_failed');
  assert.match(fallback.detail, /身份认证失败/);
});

function sessionFixture() {
  const messages: any[] = [];
  const closes: number[] = [];
  const ws = { readyState: WebSocket.OPEN, send: (raw: string) => messages.push(JSON.parse(raw)), close: (code: number) => closes.push(code) };
  const socket = { readable: new ReadableStream<Uint8Array>(), writable: new WritableStream<Uint8Array>(), close() {} };
  const config = {
    type: 'connect', host: '192.0.2.10', port: 22, username: 'root', authMethod: 'password',
    password: 'm5-test-password-1', cols: 80, rows: 24, term: 'xterm-256color',
  };
  const session = new SSHSession(ws, socket, config);
  return { session, messages, closes };
}

test('会话失败帧携带分层 stage/errorKind/errorCode 且不包含凭据', () => {
  const auth = sessionFixture();
  auth.session.client.phase = 'auth';
  auth.session.fail(new SSHAuthDefectError('SSH authentication failed'), 'read_error');
  assert.equal(auth.messages.at(-1).type, 'error');
  assert.equal(auth.messages.at(-1).stage, 'auth');
  assert.equal(auth.messages.at(-1).errorKind, 'auth');
  assert.equal(auth.messages.at(-1).errorCode, 'auth_failed');
  assert.equal(auth.messages.at(-1).retryable, false);
  assert.equal(JSON.stringify(auth.messages).includes('m5-test-password-1'), false);

  const hostKey = sessionFixture();
  hostKey.session.client.phase = 'kex';
  hostKey.session.fail(new SSHAuthDefectError('Host key was not accepted'), 'read_error');
  assert.equal(hostKey.messages.at(-1).stage, 'host_key');
  assert.equal(hostKey.messages.at(-1).errorKind, 'host_key');
  assert.equal(hostKey.messages.at(-1).errorCode, 'host_key_rejected');

  const kex = sessionFixture();
  kex.session.client.phase = 'kex';
  kex.session.fail(new SSHKeyExchangeError('Duplicate SSH KEXINIT'), 'read_error');
  assert.equal(kex.messages.at(-1).stage, 'kex');
  assert.equal(kex.messages.at(-1).errorKind, 'kex');
  assert.equal(kex.messages.at(-1).errorCode, 'kex_failed');

  const status = sessionFixture();
  status.session.status('authenticating', 'Encrypted transport established; authenticating');
  assert.equal(status.messages.at(-1).type, 'status');
  assert.equal(status.messages.at(-1).stage, 'auth');
  status.session.status('version_ready', 'Version exchange complete; negotiating keys');
  assert.equal(status.messages.at(-1).stage, 'kex');
});

test('连接流水线发出 TCP 阶段事件，并以前置阶段归因连接错误', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const previousConnect = (globalThis as any).__EDGESSH_TEST_CONNECT__;
  context.after(() => { (globalThis as any).__EDGESSH_TEST_CONNECT__ = previousConnect; });
  const makeState = () => ({
    getWebSockets: () => [],
    storage: { get: async (key: string) => (key === 'account-id' ? 'owner' : undefined) },
    acceptWebSocket: () => undefined,
  });
  const makeWs = () => {
    const messages: any[] = [];
    const ws: any = {
      readyState: WebSocket.OPEN,
      attachment: { role: 'main', phase: 'waiting' },
      messages,
      deserializeAttachment: () => ws.attachment,
      serializeAttachment: (value: unknown) => { ws.attachment = value as Record<string, unknown>; },
      send: (raw: string) => messages.push(JSON.parse(raw)),
      close: () => {},
    };
    return ws;
  };

  // 成功建立 TCP 与 SSH 会话（只发送版本，不完成握手）：应出现 tcp_connected 阶段事件。
  let controller: any;
  (globalThis as any).__EDGESSH_TEST_CONNECT__ = () => ({
    opened: Promise.resolve(),
    readable: new ReadableStream<Uint8Array>({ start(value) { controller = value; } }),
    writable: new WritableStream<Uint8Array>({ write() {} }),
    close: async () => undefined,
  });
  const connected = new SSHSessionDO(makeState(), f.env);
  const ws = makeWs();
  await connected.webSocketMessage(ws, JSON.stringify({
    type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'm5-test-password-1', mode: 'forward',
  }));
  const statuses = ws.messages.filter((message: any) => message.type === 'status');
  assert.equal(statuses.some((message: any) => message.event === 'tcp_connecting' && message.stage === 'tcp'), true);
  assert.equal(statuses.some((message: any) => message.event === 'tcp_connected' && message.stage === 'tcp'), true);
  assert.equal(statuses.some((message: any) => message.event === 'version_exchange' && message.stage === 'kex'), true);
  assert.equal(JSON.stringify(ws.messages).includes('m5-test-password-1'), false);
  try { controller?.close(); } catch { /* already closed */ }
  await connected.webSocketClose(ws, 1000);

  // TCP 拒绝：错误帧带 stage=tcp、errorKind=network。
  (globalThis as any).__EDGESSH_TEST_CONNECT__ = () => ({
    opened: Promise.reject(new Error('connect ECONNREFUSED 8.8.4.4:22')),
    close: async () => undefined,
  });
  const refused = new SSHSessionDO(makeState(), f.env);
  const refusedWs = makeWs();
  await refused.webSocketMessage(refusedWs, JSON.stringify({
    type: 'connect', host: '8.8.4.4', port: 22, username: 'root', authMethod: 'password', password: 'm5-test-password-1',
  }));
  const refusedError = refusedWs.messages.find((message: any) => message.type === 'error');
  assert.equal(refusedError.stage, 'tcp');
  assert.equal(refusedError.errorKind, 'network');
  assert.equal(refusedError.errorCode, 'connect_failed');

  // 密钥链缺失：在建立 TCP 前失败，归因到认证阶段。
  const missingKey = new SSHSessionDO(makeState(), f.env);
  const missingWs = makeWs();
  await missingKey.webSocketMessage(missingWs, JSON.stringify({
    type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'publickey',
    keychainId: '99999999-9999-4999-8999-999999999999',
  }));
  const missingError = missingWs.messages.find((message: any) => message.type === 'error');
  assert.equal(missingError.stage, 'auth');
  assert.equal(missingError.errorKind, 'keychain');
  assert.equal(missingError.retryable, false);
});

test('加密 OpenSSH 私钥体检沿用 DO 校验并识别错误口令', async (context) => {
  if (!hasSshKeygen()) return context.skip(MISSING_SSH_KEYGEN);
  const f = fixture(); context.after(() => f.sqlite.close());
  const encrypted = encryptedKeyFixture('ed25519Ctr');
  const created = await f.keychain('POST', '/api/keychain', {
    name: 'OpenSSH 加密密钥', privateKey: encrypted.pem, passphrase: encrypted.passphrase,
  });
  assert.equal(created.status, 201);
  const saved = (await created.json()).key;
  const result = await (await f.keychain('GET', '/api/keychain/diagnostics')).json();
  assert.equal(result.keys[0].passphrase, 'valid');
  assert.equal(result.keys[0].fingerprint, encrypted.fingerprint);
  const id = '88888888-8888-4888-8888-888888888888';
  f.sqlite.prepare('INSERT INTO keychain(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)').run(
    id, 'owner', await encryptHost({
      name: '错误口令', publicKey: saved.publicKey, fingerprint: saved.fingerprint,
      privateKey: encrypted.pem, passphrase: 'wrong-passphrase',
    }, f.env.ENCRYPTION_KEY, 'owner', `keychain:${id}`), 200,
  );
  const after = await diagnoseKeychain(f.env as Env, 'owner');
  const broken = after.keys.find((key: any) => key.id === id);
  assert.equal(broken.passphrase, 'invalid');
  assert.equal(broken.issues[0].code, 'passphrase_invalid');
});
