import assert from 'node:assert/strict';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';
import { encodeString } from '../src/ssh/utils.ts';
import { generateHostCertificate, type GeneratedHostCertificate } from './fixtures/ssh-certificates.ts';

const bundle = await build({
  stdin: {
    contents: `export { verifyHostCertificate } from './src/ssh/host-certificate-verify.ts';
      export { parseHostCaKey, parseSSHHostCertificateBlob, observeHostCertificate } from './src/ssh/host-certificate.ts';
      export { SSHClient } from './src/ssh/client.ts';
      export { Curve25519KeyExchange } from './src/ssh/kex-curve25519.ts';
      export { encodeString, concat, x25519SecretToSSHMPInt } from './src/ssh/utils.ts';
      export {
        recordHostCertificateObservation, listHostCertificateRecords, listHostCertificateRecordsForCron,
        inspectStoredHostCertificate, HOST_CERTIFICATE_REFRESH_MS,
      } from './src/accounts/host-certificates.ts';
      export { runCertificateTask, runCron, runCleanupTask } from './src/observability/cron.ts';
      export { loadOpsStatus, opsStatusRoute } from './src/ops/ops-status.ts';
      export { hostsRoute } from './src/accounts/hosts.ts';
      export { ConnectionPipeline } from './src/backend/connection-pipeline.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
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
const {
  verifyHostCertificate, parseHostCaKey, parseSSHHostCertificateBlob, SSHClient, Curve25519KeyExchange,
  concat, recordHostCertificateObservation, listHostCertificateRecords, listHostCertificateRecordsForCron,
  inspectStoredHostCertificate, HOST_CERTIFICATE_REFRESH_MS, runCertificateTask, runCron, runCleanupTask,
  loadOpsStatus, opsStatusRoute, hostsRoute, ConnectionPipeline,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const HOST_A = '11111111-1111-4111-8111-111111111111';
const HOST_B = '22222222-2222-4222-8222-222222222222';
const HOST_C = '33333333-3333-4333-8333-333333333333';
const ACCOUNT = 'owner';
const OTHER_ACCOUNT = 'other';
const encryptionKey = Buffer.alloc(32, 23).toString('base64');
const NOW = 1_800_000_000_000;
const NOW_SEC = Math.floor(NOW / 1000);
const DAY_MS = 86_400_000;

function fixture(overrides: Partial<Env> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));
  for (const name of readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(`${migrationsDir}/${name}`, 'utf8'));
  }
  const writes: string[] = [];
  const prepare = (sql: string) => {
    let params: any[] = [];
    const query = sqlite.prepare(sql);
    const statement: any = {
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() {
        const result = query.run(...params);
        const changes = Number(result.changes);
        if (changes > 0 && /^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) writes.push(sql.trim().split(/\s+/)[0].toUpperCase());
        return { meta: { changes } };
      },
    };
    return statement;
  };
  const env = {
    ENCRYPTION_KEY: encryptionKey,
    DB: { prepare, batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())) },
    ...overrides,
  } as unknown as Env;
  return { sqlite, env, writes };
}

function insertHost(sqlite: DatabaseSync, id: string, accountId = ACCOUNT, name = `host-${id.slice(0, 4)}`) {
  const metadata = {
    name, group: 'test', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password',
    initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: 'SHA256:test',
    location: null, sessionPlacement: 'auto', hasCredential: true,
  };
  sqlite.prepare(`INSERT INTO hosts(id, account_id, updated_at, name, group_name, host, port, username, auth_method, metadata_json, encrypted_payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, accountId, 100, metadata.name, metadata.group, metadata.host, metadata.port,
    metadata.username, metadata.authMethod, JSON.stringify(metadata), 'cipher',
  );
}

async function observationFor(cert: GeneratedHostCertificate, nowMs = NOW) {
  return verifyHostCertificate({
    certificate: parseSSHHostCertificateBlob(cert.certificateBlob),
    caKey: parseHostCaKey(cert.caPublicKey),
    hostname: 'host.example.com',
    nowMs,
  });
}

function insertStoredCertificate(
  sqlite: DatabaseSync, hostId: string, accountId: string, expiresAtMs: number, observedAt = NOW,
) {
  const validBefore = BigInt(Math.floor(expiresAtMs / 1000));
  sqlite.prepare(`INSERT INTO host_certificates
      (account_id, host_id, fingerprint, ca_fingerprint, key_type, cert_type, serial,
       valid_after, valid_before, observed_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    accountId, hostId, 'SHA256:hostfingerprint', 'SHA256:cafingerprint', 'ssh-ed25519',
    'ssh-ed25519-cert-v01@openssh.com', '987654321', String(NOW_SEC - 60), String(validBefore),
    observedAt, observedAt,
  );
}

test('主机证书校验返回最小观测摘要：指纹、序列号与 64 位有效期，不含 principal/key ID', async () => {
  const validBefore = BigInt(NOW_SEC + 600);
  const cert = generateHostCertificate({
    validAfter: BigInt(NOW_SEC - 60), validBefore, principals: ['host.example.com', 'secret.internal'],
  });
  const observation = await observationFor(cert);
  assert.equal(observation.fingerprint, cert.fingerprint);
  assert.equal(observation.caFingerprint, `SHA256:${createHash('sha256').update(cert.caBlob).digest('base64').replace(/=+$/, '')}`);
  assert.equal(observation.keyType, 'ssh-ed25519');
  assert.equal(observation.certType, 'ssh-ed25519-cert-v01@openssh.com');
  assert.equal(observation.serial, '987654321');
  assert.equal(observation.validAfter, BigInt(NOW_SEC - 60));
  assert.equal(observation.validBefore, validBefore);
  assert.deepEqual(Object.keys(observation).sort(), [
    'caFingerprint', 'certType', 'fingerprint', 'keyType', 'serial', 'validAfter', 'validBefore',
  ]);
});

test('KEX 主机证书校验通过后触发观测回调；普通主机密钥不触发', async () => {
  const realNowSec = Math.floor(Date.now() / 1000);
  const cert = generateHostCertificate({
    principals: ['host.example.com'], validAfter: BigInt(realNowSec - 60), validBefore: BigInt(realNowSec + 600),
  });
  const observed: any[] = [];
  await runClientKex({
    hostKeyBlob: Buffer.from(cert.certificateBlob),
    hostKeyAlgorithms: ['ssh-ed25519-cert-v01@openssh.com'],
    signHash: (hash) => sign(null, Buffer.from(hash), createPrivateKey(cert.hostPrivateKeyPem)),
    hostCaKey: cert.caPublicKey,
    observeHostCertificate: (observation: any) => observed.push(observation),
  });
  assert.equal(observed.length, 1);
  assert.equal(observed[0].fingerprint, cert.fingerprint);
  assert.equal(observed[0].validBefore, BigInt(realNowSec + 600));

  const plain = generateHostCertificate();
  const plainObserved: any[] = [];
  await runClientKex({
    hostKeyBlob: Buffer.from(plain.hostPublicKeyBlob),
    hostKeyAlgorithms: ['ssh-ed25519'],
    signHash: (hash) => sign(null, Buffer.from(hash), createPrivateKey(plain.hostPrivateKeyPem)),
    hostCaKey: cert.caPublicKey,
    observeHostCertificate: (observation: any) => plainObserved.push(observation),
  });
  assert.equal(plainObserved.length, 0);

  // 观测回调抛错不影响连接建立。
  const throwing: any[] = [];
  await runClientKex({
    hostKeyBlob: Buffer.from(cert.certificateBlob),
    hostKeyAlgorithms: ['ssh-ed25519-cert-v01@openssh.com'],
    signHash: (hash) => sign(null, Buffer.from(hash), createPrivateKey(cert.hostPrivateKeyPem)),
    hostCaKey: cert.caPublicKey,
    observeHostCertificate: (observation: any) => { throwing.push(observation); throw new Error('observer failed'); },
  });
  assert.equal(throwing.length, 1);
});

test('主机证书观测按 TTL 节流落库，证书轮换后立即更新并可按账号/主机范围查询', async () => {
  const { sqlite, env, writes } = fixture();
  insertHost(sqlite, HOST_A);
  const first = generateHostCertificate({
    validAfter: BigInt(NOW_SEC - 60), validBefore: BigInt(NOW_SEC + 600),
  });
  const observation = await observationFor(first);
  const firstWrite = await recordHostCertificateObservation(env, ACCOUNT, HOST_A, observation, NOW);
  assert.deepEqual(firstWrite, { written: true });
  assert.equal(writes.filter((kind) => kind === 'INSERT').length, 1);
  const row = sqlite.prepare('SELECT * FROM host_certificates WHERE account_id = ? AND host_id = ?').get(ACCOUNT, HOST_A) as any;
  assert.deepEqual({ ...row }, {
    account_id: ACCOUNT,
    host_id: HOST_A,
    fingerprint: first.fingerprint,
    ca_fingerprint: observation.caFingerprint,
    key_type: 'ssh-ed25519',
    cert_type: 'ssh-ed25519-cert-v01@openssh.com',
    serial: '987654321',
    valid_after: String(NOW_SEC - 60),
    valid_before: String(NOW_SEC + 600),
    observed_at: NOW,
    updated_at: NOW,
  });

  // 短时间内重复连接（结果未变化）不写 D1。
  const writesBefore = writes.length;
  const repeat = await recordHostCertificateObservation(env, ACCOUNT, HOST_A, observation, NOW + 60_000);
  assert.deepEqual(repeat, { written: false });
  assert.equal(writes.length, writesBefore);

  // 证书轮换：同一主机呈现新的 notAfter/指纹时立即覆盖更新。
  const rotated = generateHostCertificate({
    validAfter: BigInt(NOW_SEC - 60), validBefore: BigInt(NOW_SEC + 3600),
  });
  const rotatedObservation = await observationFor(rotated, NOW);
  const rotatedResult = await recordHostCertificateObservation(env, ACCOUNT, HOST_A, rotatedObservation, NOW + 120_000);
  assert.deepEqual(rotatedResult, { written: true });
  assert.equal((sqlite.prepare('SELECT valid_before FROM host_certificates WHERE host_id = ?').get(HOST_A) as any).valid_before,
    String(NOW_SEC + 3600));

  // 超过 TTL 即使未变化也刷新观测时间（有界低频写入）。
  const writesBeforeTtl = writes.length;
  const afterTtl = await recordHostCertificateObservation(
    env, ACCOUNT, HOST_A, rotatedObservation, NOW + 120_000 + HOST_CERTIFICATE_REFRESH_MS,
  );
  assert.deepEqual(afterTtl, { written: true });
  assert.ok(writes.length > writesBeforeTtl);

  // 非法/空标识不写；跨账号与主机范围过滤只返回匹配行。
  assert.deepEqual(await recordHostCertificateObservation(env, '', HOST_A, rotatedObservation, NOW), { written: false });
  await recordHostCertificateObservation(env, OTHER_ACCOUNT, HOST_A, observation, NOW);
  insertStoredCertificate(sqlite, HOST_B, ACCOUNT, NOW + 2 * DAY_MS);
  const ownRecords = await listHostCertificateRecords(env, ACCOUNT, null);
  assert.deepEqual(ownRecords.map((record: any) => record.hostId).sort(), [HOST_A, HOST_B]);
  assert.deepEqual((await listHostCertificateRecords(env, ACCOUNT, [HOST_B])).map((record: any) => record.hostId), [HOST_B]);
  assert.deepEqual(await listHostCertificateRecords(env, ACCOUNT, []), []);
  assert.equal((await listHostCertificateRecordsForCron(env)).length, 3);
  assert.deepEqual(await listHostCertificateRecordsForCron(env, 0), []);
  assert.equal((await listHostCertificateRecords(env, OTHER_ACCOUNT, null)).every((record: any) => record.accountId === OTHER_ACCOUNT), true);
  assert.equal(inspectStoredHostCertificate({ ...ownRecords[0], validBefore: 'bad' }, NOW, 14 * DAY_MS), undefined);
});

test('删除主机同步清理主机证书，清理任务回收孤儿与跨账号残留', async () => {
  const { sqlite, env } = fixture();
  insertHost(sqlite, HOST_A);
  insertHost(sqlite, HOST_B);
  insertStoredCertificate(sqlite, HOST_A, ACCOUNT, NOW + 5 * DAY_MS);
  insertStoredCertificate(sqlite, HOST_B, ACCOUNT, NOW + 5 * DAY_MS);
  const response = await hostsRoute(new Request(`https://example.com/api/hosts/${HOST_A}`, { method: 'DELETE' }),
    env, ACCOUNT, `/api/hosts/${HOST_A}`);
  assert.equal(response.status, 200);
  const remaining = sqlite.prepare('SELECT host_id FROM host_certificates WHERE account_id = ?').all(ACCOUNT) as any[];
  assert.deepEqual(remaining.map((row) => row.host_id), [HOST_B]);

  // 孤儿行（主机已不存在或账号不匹配）由 cleanup 任务有界回收。
  insertStoredCertificate(sqlite, HOST_C, ACCOUNT, NOW + 5 * DAY_MS);
  insertStoredCertificate(sqlite, HOST_B, OTHER_ACCOUNT, NOW + 5 * DAY_MS);
  const summary = await runCleanupTask(env, NOW);
  assert.equal(summary.orphanHostCertificates, 2);
  assert.deepEqual((sqlite.prepare('SELECT host_id FROM host_certificates').all() as any[]).map((row) => row.host_id), [HOST_B]);
});

test('N-1 cert 任务把临期/过期主机证书纳入告警，沿用窗口、哈希隐私与 Webhook 通知', async () => {
  const { sqlite, env } = fixture({
    CRON_ENABLED: 'true', CRON_CERT_WARNING_DAYS: '14',
    CRON_WEBHOOK_URL: 'https://hooks.example.com/cron', CRON_WEBHOOK_TYPE: 'generic',
  });
  insertHost(sqlite, HOST_A, ACCOUNT, 'secret-host-expiring');
  insertHost(sqlite, HOST_B, ACCOUNT, 'secret-host-expired');
  insertHost(sqlite, HOST_C, OTHER_ACCOUNT, 'other-host-valid');
  insertStoredCertificate(sqlite, HOST_A, ACCOUNT, NOW + 3 * DAY_MS);
  insertStoredCertificate(sqlite, HOST_B, ACCOUNT, NOW - 60_000);
  insertStoredCertificate(sqlite, HOST_C, OTHER_ACCOUNT, NOW + 60 * DAY_MS);

  const summary = await runCertificateTask(env, NOW);
  assert.equal(summary.checked, 3);
  assert.equal(summary.hostCertificates.checked, 3);
  assert.equal(summary.hostCertificates.expiring, 1);
  assert.equal(summary.hostCertificates.expired, 1);
  assert.equal(summary.hostCertificates.hosts.length, 2);
  for (const hash of summary.hostCertificates.hosts) assert.match(hash, /^[a-f0-9]{16}$/);
  assert.equal(summary.hosts.length, 2);
  const serialized = JSON.stringify(summary);
  for (const secret of ['secret-host-expiring', 'secret-host-expired', 'other-host-valid', HOST_A, HOST_B, 'SHA256:hostfingerprint']) {
    assert.equal(serialized.includes(secret), false, secret);
  }

  const requests: any[] = [];
  const fetchImpl = async (url: string, init: any) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return new Response('ok', { status: 200 });
  };
  const run = await runCron(env, {
    now: NOW, fetchImpl, sleep: async () => undefined,
    probe: async () => ({ status: 'online', scope: 'target', host: '8.8.8.8', port: 22, checkedAt: NOW }),
  });
  assert.equal(run.hasAlerts, true);
  assert.equal(run.notified, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.counts.hostCertExpiring, 1);
  assert.equal(requests[0].body.counts.hostCertExpired, 1);
  assert.match(requests[0].body.text, /主机证书：检查 3，临期 1，过期 1/);
  const cronState = sqlite.prepare("SELECT last_summary FROM cron_state WHERE task = 'cert'").get() as any;
  assert.equal(cronState.last_summary.includes('secret-host'), false);
});

test('运维中心证书区展示主机证书到期信息，按账号与 CLI 令牌主机范围隔离且有界', async () => {
  const { sqlite, env } = fixture({ CRON_ENABLED: 'true', CRON_CERT_WARNING_DAYS: '14' });
  insertHost(sqlite, HOST_A, ACCOUNT, 'web-prod');
  insertHost(sqlite, HOST_B, ACCOUNT, 'db-backup');
  insertHost(sqlite, HOST_C, OTHER_ACCOUNT, 'other-secret-host');
  insertStoredCertificate(sqlite, HOST_A, ACCOUNT, NOW + 3 * DAY_MS);
  insertStoredCertificate(sqlite, HOST_B, ACCOUNT, NOW - 60_000);
  insertStoredCertificate(sqlite, HOST_C, OTHER_ACCOUNT, NOW + 2 * DAY_MS);

  const status = await loadOpsStatus(env, ACCOUNT, null, NOW);
  assert.deepEqual(status.certificates.hostCertificates.checked, 2);
  assert.equal(status.certificates.hostCertificates.expiring, 1);
  assert.equal(status.certificates.hostCertificates.expired, 1);
  assert.deepEqual(status.certificates.hostCertificates.items.map((item: any) => item.hostId), [HOST_B, HOST_A]);
  const item = status.certificates.hostCertificates.items.find((entry: any) => entry.hostId === HOST_A);
  assert.equal(item.hostName, 'web-prod');
  assert.equal(item.state, 'expiring');
  assert.equal(item.daysRemaining, 3);
  assert.equal(item.keyType, 'ssh-ed25519');
  assert.equal(item.validBeforeMs, Math.floor((NOW + 3 * DAY_MS) / 1000) * 1000);
  const certTask = status.cronTasks.find((task: any) => task.task === 'cert');
  assert.deepEqual(certTask.counts, {
    certChecked: 2, certExpiring: 0, certExpired: 0,
    hostCertChecked: 2, hostCertExpiring: 1, hostCertExpired: 1,
  });
  assert.equal(JSON.stringify(status).includes('other-secret-host'), false);
  assert.equal(JSON.stringify(status).includes('SHA256:hostfingerprint'), false);
  assert.equal(JSON.stringify(status).includes('SHA256:cafingerprint'), false);

  const other = await loadOpsStatus(env, OTHER_ACCOUNT, null, NOW);
  assert.deepEqual(other.certificates.hostCertificates.items.map((entry: any) => entry.hostId), [HOST_C]);

  const scopedResponse = await opsStatusRoute(new Request('https://ssh.example.com/api/ops/status'), env, ACCOUNT, {
    id: 'token-1', name: 'cli', actions: ['read'], hostIds: [HOST_A], expiresAt: NOW + 60_000, createdAt: NOW,
  } as any);
  const scoped = await scopedResponse.json() as any;
  assert.deepEqual(scoped.certificates.hostCertificates.items.map((entry: any) => entry.hostId), [HOST_A]);
  assert.equal(scoped.certificates.hostCertificates.checked, 1);
  assert.equal(scoped.certificates.hostCertificates.expired, 0);
});

test('连接流水线观测回调吞掉 D1 写入失败并注册 waitUntil，不影响连接', async () => {
  const { env } = fixture();
  const waits: Promise<unknown>[] = [];
  const state = { waitUntil: (promise: Promise<unknown>) => waits.push(promise), storage: { get: async () => ACCOUNT } };
  const pipeline = new ConnectionPipeline({
    env: { ...env, DB: { prepare: () => { throw new Error('D1 unavailable'); } } },
    state,
    sessions: new Map(),
    jumpSessions: new Map(),
    jumpPrompts: {},
    pendingConnections: new Map(),
    sftpAttachments: {},
    processAttachments: {},
  } as any);
  const observer = (pipeline as any).hostCertificateObserver(
    { env: { ...env, DB: { prepare: () => { throw new Error('D1 unavailable'); } } }, state },
    ACCOUNT, HOST_A,
  );
  assert.equal(typeof observer, 'function');
  const cert = generateHostCertificate({
    validAfter: BigInt(NOW_SEC - 60), validBefore: BigInt(NOW_SEC + 600),
  });
  const observation = await observationFor(cert);
  await assert.doesNotReject(async () => observer(observation));
  assert.equal(waits.length, 1);
  await waits[0];
  assert.equal((pipeline as any).hostCertificateObserver({ env: { ...env, DB: undefined }, state }, ACCOUNT, HOST_A), undefined);
  assert.equal((pipeline as any).hostCertificateObserver({ env, state }, ACCOUNT, undefined), undefined);
});

function packet(payload: Uint8Array) {
  return { length: payload.length + 5, paddingLength: 4, payload, mac: new Uint8Array() };
}

function serverKexInit(hostKeyAlgorithms: string[]): Uint8Array {
  const lists = [
    'curve25519-sha256', hostKeyAlgorithms.join(','), 'aes128-ctr', 'aes128-ctr',
    'hmac-sha2-256', 'hmac-sha2-256', 'none', 'none', '', '',
  ];
  return concat(new Uint8Array([20]), new Uint8Array(16), ...lists.map((list) => encodeString(list)),
    new Uint8Array([0]), new Uint8Array(4));
}

async function runClientKex(options: {
  hostKeyBlob: Buffer;
  hostKeyAlgorithms: string[];
  signHash: (hash: Uint8Array) => Buffer;
  hostCaKey?: string;
  observeHostCertificate?: (observation: any) => void;
}) {
  const output: Uint8Array[] = [];
  const socket = {
    readable: new ReadableStream<Uint8Array>(),
    writable: new WritableStream<Uint8Array>({ write(chunk) { output.push(chunk); } }),
    close() {},
  };
  const config = {
    type: 'connect' as const, host: 'host.example.com', port: 22, username: 'root',
    authMethod: 'password' as const, password: 'x', cols: 80, rows: 24, term: 'xterm-256color',
    ...(options.hostCaKey ? { hostCaKey: options.hostCaKey } : {}),
  };
  const host = {
    status() {},
    notifyHostKey() {},
    async confirmHostKey() { return true; },
    async promptKeyboardInteractive() { return null; },
    async requestAgentSignature() { return ''; },
    authenticated() {},
    async channelMessage() {},
    keepaliveReply() {},
    remoteClosed() {},
    observeHostCertificate: options.observeHostCertificate,
  };
  const client = new SSHClient(socket, config, host);
  await client.sendVersion();
  await client.consume(new TextEncoder().encode('SSH-2.0-TestServer\r\n'));
  await client.handlePacket(packet(serverKexInit(options.hostKeyAlgorithms)));
  const serverKeys = await (crypto.subtle as any).generateKey({ name: 'X25519' }, true, ['deriveBits']);
  const serverPublic = new Uint8Array(await (crypto.subtle as any).exportKey('raw', serverKeys.publicKey));
  const sharedSecret = await Curve25519KeyExchange.computeSharedSecret(serverKeys.privateKey, client.clientPublic);
  const hash = await Curve25519KeyExchange.computeExchangeHash(
    client.transport.getLocalVersion(), client.transport.getRemoteVersion(),
    client.localKex, client.remoteKex, new Uint8Array(options.hostKeyBlob),
    client.clientPublic, serverPublic, sharedSecret,
  );
  const signature = options.signHash(hash);
  const signatureBlob = Buffer.concat([
    sshString('ssh-ed25519'), sshString(signature),
  ]);
  const reply = concat(
    new Uint8Array([31]),
    encodeString(new Uint8Array(options.hostKeyBlob)),
    encodeString(serverPublic),
    encodeString(new Uint8Array(signatureBlob)),
  );
  await client.handlePacket(packet(reply));
  assert.ok(output.length > 0);
}

function sshString(value: string | Uint8Array): Uint8Array {
  return encodeString(value);
}
