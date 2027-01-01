/**
 * C1/C5：云端快照一键恢复测试。
 *
 * 使用真实 D1 迁移（node:sqlite）+ 事务性 batch 替身，覆盖：
 * - 快照→改删数据→恢复→数据还原；审计保留并新增链式 backup.restore（details 含快照 ID 与各表计数）；
 * - 其他账户与快照外的表（cli_tokens / workspace_security / workspace_state / 会话吊销 / WebAuthn / push /
 *   backup_jobs 等）不受影响；
 * - dryRun 不写库且统计正确；缺 confirm 400；跨账户/不存在 404；
 * - 篡改/截断/错误密钥/未来版本/非法数据拒绝且无 D1 写入；
 * - MFA step-up（含 dryRun 与 preview 语义）、S10 限流规则（与 host-status-batch 共存）、
 *   ENCRYPTION_KEYS 轮换后旧快照仍可恢复；
 * - 主机 tags/hostPublicKey/locationHostId 完整性，悬挂放置引用丢弃，旧明文元数据列与派生缓存清理；
 * - once 调度过期降级为禁用；应用失败写失败审计（details 含错误摘要）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { pemKeyFixture } from './fixtures/pem-keys.ts';

const serverBundle = await build({
  stdin: {
    contents: `export * from './src/backups/snapshot.ts';
      export * from './src/backups/route.ts';
      export { encryptHost, decryptHost, encryptBytes } from './src/accounts/crypto.ts';
      export { recordAudit } from './src/accounts/audit.ts';
      export { verifyAuditChain, resetAuditChainFallbackForTests } from './src/accounts/audit-chain.ts';
      export { enableOtp, issueStepUpToken } from './src/accounts/security.ts';
      export { generateTotpSecret, totpCode } from './src/accounts/totp.ts';
      export { ensureMetadataIndex } from './src/accounts/metadata-index.ts';
      export * from './src/rate-limit.ts';
      export { apiFailure } from './src/accounts/http.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  plugins: [{
    name: 'no-real-sockets',
    setup(build2) {
      build2.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
      build2.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
        contents: 'export function connect() { throw Error("Real sockets forbidden"); }',
      }));
    },
  }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const server = await import(`data:text/javascript;base64,${Buffer.from(serverBundle.outputFiles[0].text).toString('base64')}`) as any;
const {
  backupsRoute, readBackupSnapshot, collectSnapshotData, encryptSnapshot, decryptHost, encryptHost, encryptBytes,
  recordAudit, verifyAuditChain, resetAuditChainFallbackForTests,
  enableOtp, issueStepUpToken, generateTotpSecret, totpCode, ensureMetadataIndex,
  RATE_LIMIT_RULES, protectedRateLimit, consumeRateLimit, createRateLimitState, resetRateLimitForTests, rateLimitKey,
  apiFailure,
} = server;

const MIGRATIONS = readdirSync(new URL('../migrations', import.meta.url))
  .filter((name) => name.endsWith('.sql')).sort();
const KEY = Buffer.alloc(32, 23).toString('base64');
const OWNER = 'owner';
const OTHER = 'other';
const NOW = 1_800_000_000_000;
const ORIGIN = 'https://ssh.example.com';

const pem = pemKeyFixture('rsaPkcs8');

const ids = {
  key: '33333333-3333-4333-8333-333333333333',
  hostA: '11111111-1111-4111-8111-111111111111',
  hostB: '22222222-2222-4222-8222-222222222222',
  hostOther: '99999999-9999-4999-8999-999999999999',
  snippetRunbook: '44444444-4444-4444-8444-444444444444',
  snippetCommand: '55555555-5555-4555-8555-555555555555',
  rule: '66666666-6666-4666-8666-666666666666',
  job: '77777777-7777-4777-8777-777777777777',
  jobOnce: '88888888-8888-4888-8888-888888888888',
};

function fixture(overrides: Record<string, unknown> = {}) {
  resetAuditChainFallbackForTests();
  resetRateLimitForTests();
  const sqlite = new DatabaseSync(':memory:');
  for (const name of MIGRATIONS) {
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
  const objects = new Map<string, string>();
  const bucket = {
    async put(key: string, body: string) { objects.set(key, body); return { key }; },
    async get(key: string) {
      const body = objects.get(key);
      return body === undefined ? null : { async text() { return body; } };
    },
    async delete(keys: string | string[]) {
      for (const key of (Array.isArray(keys) ? keys : [keys])) objects.delete(key);
    },
  };
  const batch = async (statements: any[]) => {
    sqlite.exec('BEGIN');
    try {
      const results: unknown[] = [];
      for (const statement of statements) results.push(await statement.run());
      sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      try { sqlite.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  };
  const env = {
    ENCRYPTION_KEY: KEY,
    DB: { prepare, batch },
    BACKUPS: bucket,
    CRON_BACKUP_ENABLED: 'true',
    ...overrides,
  } as any;
  return { sqlite, env, bucket, objects, prepare };
}

async function putEncrypted(
  sqlite: DatabaseSync, table: string, id: string, payload: unknown, context: string,
  accountId = OWNER, key = KEY,
): Promise<void> {
  const encrypted = await encryptHost(payload, key, accountId, context);
  sqlite.prepare(`INSERT INTO ${table}(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)`)
    .run(id, accountId, encrypted, NOW);
}

function hostPayload(overrides: Record<string, unknown> = {}) {
  return {
    name: '生产 Web', group: '生产', host: '192.0.2.10', port: 22, username: 'deploy',
    authMethod: 'publickey', keychainId: ids.key, initialCommand: 'uptime', termType: 'xterm-256color',
    encoding: 'utf-8', fingerprint: 'SHA256:host-a', location: null, sessionPlacement: 'apac',
    hostPublicKey: pem.publicKey, tags: ['prod', 'web'],
    ...overrides,
  };
}

function jobPayload(overrides: Record<string, unknown> = {}) {
  return {
    runbookId: ids.snippetRunbook, params: { path: '/var/log' }, ...overrides,
  };
}

const runbookYaml = 'name: disk-check\nsteps:\n  - id: main\n    command: df -h\n';

/** 预置 owner 工作区：2 主机、1 密钥、2 片段、1 转发规则、1 定时任务。 */
async function seedOwner(sqlite: DatabaseSync, key = KEY): Promise<void> {
  await putEncrypted(sqlite, 'keychain', ids.key, {
    name: '部署密钥', privateKey: pem.pem, publicKey: pem.publicKey, fingerprint: pem.fingerprint,
  }, `keychain:${ids.key}`, OWNER, key);
  await putEncrypted(sqlite, 'hosts', ids.hostA, hostPayload({ locationHostId: ids.hostB }), ids.hostA, OWNER, key);
  await putEncrypted(sqlite, 'hosts', ids.hostB, hostPayload({
    name: '生产 DB', host: '192.0.2.20', port: 2222, username: 'dba', authMethod: 'password',
    password: 'db-secret', keychainId: undefined, fingerprint: '', sessionPlacement: 'auto',
    locationHostId: ids.hostA,
  }), ids.hostB, OWNER, key);
  await putEncrypted(sqlite, 'snippets', ids.snippetRunbook, {
    name: '磁盘巡检', command: '', runbook: runbookYaml,
  }, `snippet:${ids.snippetRunbook}`, OWNER, key);
  await putEncrypted(sqlite, 'snippets', ids.snippetCommand, {
    name: '当前时间', command: 'date',
  }, `snippet:${ids.snippetCommand}`, OWNER, key);
  await putEncrypted(sqlite, 'forward_rules', ids.rule, {
    name: '生产面板', hostId: ids.hostA, port: 8080, mode: 'trusted',
  }, `forward-rule:${ids.rule}`, OWNER, key);
  sqlite.prepare(
    `INSERT INTO scheduled_jobs(id, account_id, name, command_name, schedule_type, interval_minutes, cron_expr, run_at,
       enabled, host_ids, encrypted_payload, concurrency, timeout_ms, task_timeout_ms, max_output_bytes,
       dangerous_confirmed, retry_count, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    ids.job, OWNER, '夜间巡检', '磁盘巡检', 'interval', 15, null, null, 1,
    JSON.stringify([ids.hostA, ids.hostB]),
    await encryptHost(jobPayload(), key, OWNER, `scheduled:${ids.job}`),
    2, 5000, 2000, 4096, 0, NOW + 900_000, NOW, NOW,
  );
}

/** 预置 other 账户数据（用于隔离验证）。 */
async function seedOther(sqlite: DatabaseSync, key = KEY): Promise<void> {
  await putEncrypted(sqlite, 'hosts', ids.hostOther, hostPayload({
    name: '其他账户主机', host: '198.51.100.8', keychainId: undefined, sessionPlacement: 'auto',
  }), ids.hostOther, OTHER, key);
  await putEncrypted(sqlite, 'snippets', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
    name: '其他账户片段', command: 'echo other',
  }, 'snippet:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', OTHER, key);
}

function captureAccount(sqlite: DatabaseSync, accountId = OWNER) {
  const tables = ['hosts', 'keychain', 'snippets', 'forward_rules', 'scheduled_jobs', 'alert_channels'] as const;
  const result: Record<string, unknown[]> = {};
  for (const table of tables) {
    result[table] = sqlite.prepare(`SELECT * FROM ${table} WHERE account_id = ? ORDER BY id`).all(accountId);
  }
  return result;
}

function captureNonSnapshot(sqlite: DatabaseSync) {
  return {
    audit: sqlite.prepare('SELECT * FROM audit_log ORDER BY rowid').all(),
    cliTokens: sqlite.prepare('SELECT * FROM cli_tokens ORDER BY id').all(),
    cronState: sqlite.prepare('SELECT * FROM cron_state ORDER BY task').all(),
    security: sqlite.prepare('SELECT * FROM workspace_security ORDER BY account_id').all(),
    workspace: sqlite.prepare('SELECT * FROM workspace_state ORDER BY id').all(),
    revokedSessions: sqlite.prepare('SELECT * FROM revoked_sessions ORDER BY jti').all(),
    webauthn: sqlite.prepare('SELECT * FROM webauthn_credentials ORDER BY id').all(),
    push: sqlite.prepare('SELECT * FROM push_subscriptions ORDER BY id').all(),
    recoveryCodes: sqlite.prepare('SELECT * FROM recovery_codes ORDER BY id').all(),
    stepUpUses: sqlite.prepare('SELECT * FROM step_up_uses ORDER BY jti').all(),
    auditArchives: sqlite.prepare('SELECT * FROM audit_archives ORDER BY id').all(),
  };
}

async function callRoute(
  env: any, accountId: string, method: string, pathname: string, body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const requestHeaders = new Headers(headers);
  let requestBody: string | undefined;
  if (body !== undefined) {
    requestHeaders.set('Content-Type', 'application/json');
    requestBody = JSON.stringify(body);
  }
  const request = new Request(`${ORIGIN}${pathname}`, { method, headers: requestHeaders, body: requestBody });
  try {
    return await backupsRoute(request, env, accountId, pathname);
  } catch (error) {
    return apiFailure(error);
  }
}

async function createSnapshot(f: ReturnType<typeof fixture>, accountId = OWNER): Promise<{ jobId: string; data: any }> {
  const response = await callRoute(f.env, accountId, 'POST', '/api/backups');
  assert.equal(response.status, 201, '手动创建快照应成功');
  const body = await response.json() as any;
  const { data } = await readBackupSnapshot(f.env, accountId, body.backup.id);
  return { jobId: body.backup.id, data };
}

/** 生成一个带 backup_jobs 元数据的原始快照对象（用于注入非法/未来版本数据）。 */
async function createRawSnapshot(
  f: ReturnType<typeof fixture>, accountId: string, body: string,
): Promise<string> {
  const jobId = crypto.randomUUID();
  const objectKey = `backups/${accountId}/${jobId}.json`;
  await f.bucket.put(objectKey, body);
  f.sqlite.prepare(
    `INSERT INTO backup_jobs(id, account_id, object_key, trigger_type, status, size_bytes, host_count, keychain_count, error, created_at)
     VALUES (?, ?, ?, 'manual', 'ok', ?, 0, 0, NULL, ?)`,
  ).run(jobId, accountId, objectKey, body.length, NOW);
  return jobId;
}

function recordFromSnapshot(data: any) {
  const sortByName = (items: any[]) => [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    hosts: data.hosts,
    keychain: data.keychain,
    snippets: data.snippets ?? [],
    forwardRules: sortByName(data.forwardRules ?? []),
    scheduledJobs: sortByName(data.scheduledJobs ?? []),
  };
}

test('一键恢复：还原快照覆盖表，保留审计链与快照外表，其他账户不受影响', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedOwner(f.sqlite);
  await seedOther(f.sqlite);
  // 快照外表：CLI 令牌、cron 状态、安全设置（workspace_security 由 MFA 测试单独覆盖）。
  f.sqlite.prepare(
    `INSERT INTO cli_tokens(token_hash, id, account_id, username, name, actions, host_ids, auth_revision, expires_at, created_at)
     VALUES ('hash-1', 'token-1', ?, 'administrator', 'restore bot', '["read","manage"]', NULL, 1, ?, ?)`,
  ).run(OWNER, NOW + 86_400_000, NOW);
  f.sqlite.prepare("INSERT INTO cron_state(task, last_run_at, last_status) VALUES ('scheduled:keep', ?, 'ok')").run(NOW);
  // 快照外数据：会话吊销、WebAuthn、push、恢复码、step-up 使用记录、审计归档清单。
  f.sqlite.prepare("INSERT INTO revoked_sessions(jti, account_id, expires_at, revoked_at) VALUES ('jti-keep', ?, ?, ?)").run(OWNER, NOW + 1000, NOW);
  f.sqlite.prepare(
    `INSERT INTO webauthn_credentials(id, account_id, public_key, alg, counter, name, transports, created_at)
     VALUES ('cred-1', ?, 'pk', -7, 0, 'Passkey', 'internal', ?)`,
  ).run(OWNER, NOW);
  f.sqlite.prepare(
    `INSERT INTO push_subscriptions(id, account_id, endpoint, p256dh, auth, created_at, last_seen_at)
     VALUES ('push-1', ?, 'https://push.example.com/1', 'p256dh', 'auth', ?, ?)`,
  ).run(OWNER, NOW, NOW);
  f.sqlite.prepare(
    `INSERT INTO recovery_codes(id, account_id, code_hash, created_at, used_at) VALUES ('rc-1', ?, 'hash-rc', ?, NULL)`,
  ).run(OWNER, NOW);
  f.sqlite.prepare("INSERT INTO step_up_uses(jti, account_id, expires_at) VALUES ('step-jti-1', ?, ?)").run(OWNER, NOW + 1000);
  f.sqlite.prepare(
    `INSERT INTO audit_archives(id, account_id, object_key, bucket, format_version, from_seq, to_seq,
       prev_hash, first_hash, last_hash, row_count, size_bytes, kid, created_at, pruned_at)
     VALUES ('archive-1', ?, 'audit/owner/archive-1.json', 'BACKUPS', 1, 100, 100, 'prev', 'first', 'last', 1, 10, 'k1', ?, ?)`,
  ).run(OWNER, NOW, NOW);
  // 旧明文元数据列（0010）：模拟恢复前已回填的旧值，恢复后必须清空并从恢复载荷重建索引。
  f.sqlite.prepare(
    `UPDATE hosts SET name = '恢复前旧名', group_name = '旧分组', host = '198.51.100.1', port = 22,
       username = 'old', auth_method = 'password', keychain_id = 'stale-key', keychain_refs = '["stale-key"]',
       has_certificate = 0, location_checked_at = ?, metadata_json = '{"name":"恢复前旧名","host":"198.51.100.1"}'
     WHERE id = ? AND account_id = ?`,
  ).run(NOW, ids.hostA, OWNER);
  f.sqlite.prepare(
    `UPDATE keychain SET name = '恢复前旧密钥', key_type = 'ssh-rsa', public_key = 'ssh-rsa stale',
       fingerprint = 'SHA256:stale', certificate = NULL, has_certificate = 0 WHERE id = ? AND account_id = ?`,
  ).run(ids.key, OWNER);
  // 证书到期观测（派生）：owner 与 other 各一条。
  const insertCert = (accountId: string, hostId: string, fingerprint: string) => f.sqlite.prepare(
    `INSERT INTO host_certificates(account_id, host_id, fingerprint, ca_fingerprint, key_type, cert_type, serial,
       valid_after, valid_before, observed_at, updated_at)
     VALUES (?, ?, ?, 'ca', 'ssh-ed25519', 'user', '1', '1', '2', ?, ?)`,
  ).run(accountId, hostId, fingerprint, NOW, NOW);
  insertCert(OWNER, ids.hostA, 'fp-a');
  insertCert(OTHER, ids.hostOther, 'fp-other');
  await recordAudit(f.env, OWNER, 'host.create', 'host', 'seed-audit');
  const otherBefore = captureAccount(f.sqlite, OTHER);
  const otherCertBefore = f.sqlite.prepare('SELECT * FROM host_certificates WHERE account_id = ? ORDER BY host_id').all(OTHER);

  const { jobId, data: originalData } = await createSnapshot(f);
  assert.equal(originalData.hosts.length, 2);
  assert.equal(originalData.keychain.length, 1);
  assert.equal(originalData.snippets?.length, 2);
  assert.equal(originalData.forwardRules?.length, 1);
  assert.equal(originalData.scheduledJobs?.length, 1);

  // 改删 owner 数据：更新 hostA、删除 hostB、新增 hostC、删除片段/规则/任务各一。
  const updatedHostA = await encryptHost(hostPayload({ name: '被篡改的主机', host: '203.0.113.9' }), KEY, OWNER, ids.hostA);
  f.sqlite.prepare('UPDATE hosts SET encrypted_payload = ?, updated_at = ? WHERE id = ?').run(updatedHostA, NOW + 100, ids.hostA);
  f.sqlite.prepare('DELETE FROM hosts WHERE id = ?').run(ids.hostB);
  const hostC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  await putEncrypted(f.sqlite, 'hosts', hostC, hostPayload({ name: '新增主机', host: '203.0.113.10' }), hostC);
  // hostC 的当前状态/健康缓存（派生）：恢复删除 hostC 后必须一并清理，避免按已不存在主机悬挂。
  f.sqlite.prepare(
    "INSERT INTO cron_host_status(host_id, account_id, status, consecutive_failures, last_checked_at) VALUES (?, ?, 'offline', 2, ?)",
  ).run(hostC, OWNER, NOW);
  f.sqlite.prepare(
    'INSERT INTO host_health_state(host_id, account_id, status, updated_at) VALUES (?, ?, ?, ?)',
  ).run(hostC, OWNER, 'offline', NOW);
  f.sqlite.prepare('DELETE FROM snippets WHERE id = ?').run(ids.snippetCommand);
  f.sqlite.prepare('DELETE FROM forward_rules WHERE id = ?').run(ids.rule);
  f.sqlite.prepare('DELETE FROM scheduled_jobs WHERE id = ?').run(ids.job);
  // 让元数据索引反映被改后的状态，验证恢复后会清除并重建。
  f.sqlite.prepare('DELETE FROM account_metadata_index WHERE account_id = ?').run(OWNER);
  const staleIndex = await ensureMetadataIndex(f.env, OWNER);
  assert.deepEqual(Object.keys(staleIndex.hosts).sort(), [ids.hostA, hostC].sort());

  const beforeDryRun = captureAccount(f.sqlite);
  const nonSnapshotBefore = captureNonSnapshot(f.sqlite);
  const backupJobsBefore = f.sqlite.prepare('SELECT * FROM backup_jobs ORDER BY id').all();

  // dryRun：返回每表增量摘要且不写库。
  const dryResponse = await callRoute(f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true, dryRun: true });
  assert.equal(dryResponse.status, 200);
  const dry = await dryResponse.json() as any;
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.applied, []);
  assert.deepEqual(dry.tables.hosts, { current: 2, snapshot: 2, toAdd: 1, toUpdate: 1, toDelete: 1 });
  assert.deepEqual(dry.tables.keychain, { current: 1, snapshot: 1, toAdd: 0, toUpdate: 1, toDelete: 0 });
  assert.deepEqual(dry.tables.snippets, { current: 1, snapshot: 2, toAdd: 1, toUpdate: 1, toDelete: 0 });
  assert.deepEqual(dry.tables.forwardRules, { current: 0, snapshot: 1, toAdd: 1, toUpdate: 0, toDelete: 0 });
  assert.deepEqual(dry.tables.scheduledJobs, { current: 0, snapshot: 1, toAdd: 1, toUpdate: 0, toDelete: 0 });
  assert.deepEqual(dry.tables.alertChannels, { current: 0, snapshot: 0, toAdd: 0, toUpdate: 0, toDelete: 0 });
  assert.deepEqual(captureAccount(f.sqlite), beforeDryRun, 'dryRun 不应写库');
  assert.deepEqual(captureNonSnapshot(f.sqlite), nonSnapshotBefore, 'dryRun 不应写审计或快照外表');

  // GET preview-restore 等价只读摘要。
  const previewResponse = await callRoute(f.env, OWNER, 'GET', `/api/backups/${jobId}/preview-restore`);
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json() as any;
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.tables, dry.tables);
  assert.deepEqual(captureAccount(f.sqlite), beforeDryRun, 'preview 不应写库');

  // 真正恢复。
  const restoreResponse = await callRoute(f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true });
  assert.equal(restoreResponse.status, 200);
  const restored = await restoreResponse.json() as any;
  assert.equal(restored.ok, true);
  assert.equal(restored.dryRun, false);
  assert.equal(restored.snapshotId, jobId);
  assert.deepEqual(restored.tables, dry.tables);
  assert.deepEqual([...restored.applied].sort(), ['alertChannels', 'forwardRules', 'hosts', 'keychain', 'scheduledJobs', 'snippets']);

  // 数据还原为快照状态（经服务端重新收集逐字段比对）。
  const after = await collectSnapshotData(f.env, OWNER, NOW + 1_000);
  assert.deepEqual(recordFromSnapshot(after), recordFromSnapshot(originalData));
  assert.equal(after.hosts.find((host) => host.id === ids.hostA)?.name, '生产 Web');
  assert.equal(after.hosts.some((host) => host.id === hostC), false);
  assert.ok(after.forwardRules?.some((rule) => rule.hostId === ids.hostA && rule.port === 8080));
  assert.ok(after.scheduledJobs?.some((job) => job.runbookId === ids.snippetRunbook && job.hostIds.includes(ids.hostB)));

  // 密钥链公钥/指纹已重算并重新加密。
  const keyRow = f.sqlite.prepare('SELECT encrypted_payload FROM keychain WHERE id = ? AND account_id = ?').get(ids.key, OWNER) as any;
  const keyPayload = await decryptHost<any>(keyRow.encrypted_payload, f.env, OWNER, `keychain:${ids.key}`);
  assert.equal(keyPayload.privateKey, pem.pem);
  assert.equal(keyPayload.publicKey, pem.publicKey);
  assert.equal(keyPayload.fingerprint, pem.fingerprint);

  // 元数据索引已清除并可按恢复后的行重建；旧明文列已清空，不展示恢复前残留值。
  const staleHostRow = f.sqlite.prepare('SELECT name, host, metadata_json FROM hosts WHERE id = ? AND account_id = ?').get(ids.hostA, OWNER) as any;
  assert.deepEqual({ ...staleHostRow }, { name: null, host: null, metadata_json: null });
  const staleKeyRow = f.sqlite.prepare('SELECT name, public_key, fingerprint FROM keychain WHERE id = ? AND account_id = ?').get(ids.key, OWNER) as any;
  assert.deepEqual({ ...staleKeyRow }, { name: null, public_key: null, fingerprint: null });
  const index = await ensureMetadataIndex(f.env, OWNER);
  assert.deepEqual(Object.keys(index.hosts).sort(), [ids.hostA, ids.hostB].sort());
  assert.deepEqual(Object.keys(index.keychain).sort(), [ids.key]);
  assert.equal(index.hosts[ids.hostA].metadata.name, '生产 Web');
  assert.equal(index.hosts[ids.hostA].metadata.locationHostId, ids.hostB);
  assert.deepEqual(index.hosts[ids.hostA].metadata.tags, ['prod', 'web']);
  assert.equal(index.hosts[ids.hostA].metadata.hostPublicKey, pem.publicKey);
  assert.equal(index.keychain[ids.key].metadata.name, '部署密钥');

  // 派生缓存清理：owner 的证书观测整体清空、被删 hostC 的状态/健康缓存清理；other 不受影响。
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS total FROM host_certificates WHERE account_id = ?').get(OWNER) as any).total, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS total FROM cron_host_status WHERE host_id = ?').get(hostC) as any).total, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS total FROM host_health_state WHERE host_id = ?').get(hostC) as any).total, 0);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM host_certificates WHERE account_id = ? ORDER BY host_id').all(OTHER), otherCertBefore);

  // 其他账户数据不受影响。
  assert.deepEqual(captureAccount(f.sqlite, OTHER), otherBefore, '其他账户数据不应被修改');

  // 快照外表未被清空/改写，审计保留旧行并新增一条链式 backup.restore（details 含快照 ID 与各表计数）。
  const backupJobsAfter = f.sqlite.prepare('SELECT * FROM backup_jobs ORDER BY id').all();
  assert.deepEqual(backupJobsAfter, backupJobsBefore, '恢复不应改写备份任务记录');
  const nonSnapshotAfter = captureNonSnapshot(f.sqlite);
  assert.deepEqual(nonSnapshotAfter.cliTokens, nonSnapshotBefore.cliTokens);
  assert.deepEqual(nonSnapshotAfter.cronState, nonSnapshotBefore.cronState);
  assert.deepEqual(nonSnapshotAfter.security, nonSnapshotBefore.security);
  assert.deepEqual(nonSnapshotAfter.workspace, nonSnapshotBefore.workspace);
  assert.deepEqual(nonSnapshotAfter.revokedSessions, nonSnapshotBefore.revokedSessions);
  assert.deepEqual(nonSnapshotAfter.webauthn, nonSnapshotBefore.webauthn);
  assert.deepEqual(nonSnapshotAfter.push, nonSnapshotBefore.push);
  assert.deepEqual(nonSnapshotAfter.recoveryCodes, nonSnapshotBefore.recoveryCodes);
  assert.deepEqual(nonSnapshotAfter.stepUpUses, nonSnapshotBefore.stepUpUses);
  assert.deepEqual(nonSnapshotAfter.auditArchives, nonSnapshotBefore.auditArchives);
  assert.equal(nonSnapshotAfter.audit.length, nonSnapshotBefore.audit.length + 1);
  assert.deepEqual(nonSnapshotAfter.audit.slice(0, nonSnapshotBefore.audit.length), nonSnapshotBefore.audit, '既有审计行不应被修改或删除');
  const lastAudit = nonSnapshotAfter.audit[nonSnapshotAfter.audit.length - 1] as any;
  assert.equal(lastAudit.action, 'backup.restore');
  assert.equal(lastAudit.target_type, 'backup');
  assert.equal(lastAudit.target_id, jobId);
  assert.equal(lastAudit.prev_hash, (nonSnapshotBefore.audit[nonSnapshotBefore.audit.length - 1] as any).hash, '新审计应接续既有哈希链');
  const auditDetails = JSON.parse(lastAudit.details);
  assert.equal(auditDetails.ok, true);
  assert.equal(auditDetails.snapshotId, jobId);
  assert.deepEqual(auditDetails.tables, dry.tables);
  const chain = await verifyAuditChain(f.env, OWNER);
  assert.equal(chain.valid, true, JSON.stringify(chain.tampered));
});

test('旧格式快照（无自动化三段、主机无 id）：仅恢复主机与密钥链，其余表保持现状', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedOwner(f.sqlite);
  const beforeAutomation = captureAccount(f.sqlite);
  const legacyData = {
    format: 'edgessh-backup-data', version: 1, exportedAt: new Date(NOW).toISOString(),
    hosts: [{
      name: '旧主机', group: '生产', host: '10.0.0.9', port: 22, username: 'ops', authMethod: 'password',
      password: 'legacy-password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
    }],
    keychain: [],
  };
  const legacyJobId = await createRawSnapshot(f, OWNER, await encryptSnapshot(f.env, OWNER, legacyData as any));
  const dry = await (await callRoute(f.env, OWNER, 'POST', `/api/backups/${legacyJobId}/restore`, { confirm: true, dryRun: true })).json() as any;
  assert.equal(dry.tables.snippets.toAdd, 0);
  assert.equal(dry.tables.snippets.toDelete, 0);
  assert.equal(dry.tables.forwardRules.toAdd, 0);
  assert.equal(dry.tables.forwardRules.toDelete, 0);
  assert.equal(dry.tables.scheduledJobs.toAdd, 0);
  assert.equal(dry.tables.scheduledJobs.toDelete, 0);
  assert.equal(dry.tables.alertChannels.toAdd, 0);
  assert.equal(dry.tables.alertChannels.toDelete, 0);
  assert.deepEqual(dry.applied, []);

  const restored = await callRoute(f.env, OWNER, 'POST', `/api/backups/${legacyJobId}/restore`, { confirm: true });
  assert.equal(restored.status, 200);
  const result = await restored.json() as any;
  assert.deepEqual([...result.applied].sort(), ['hosts', 'keychain']);
  const after = await collectSnapshotData(f.env, OWNER, NOW + 1_000);
  assert.equal(after.hosts.length, 1);
  assert.equal(after.hosts[0].name, '旧主机');
  assert.equal(after.keychain.length, 0);
  // 快照未覆盖的自动化三段保持现状不变。
  const afterTables = captureAccount(f.sqlite);
  assert.deepEqual(afterTables.snippets, beforeAutomation.snippets);
  assert.deepEqual(afterTables.forward_rules, beforeAutomation.forward_rules);
  assert.deepEqual(afterTables.scheduled_jobs, beforeAutomation.scheduled_jobs);
  assert.deepEqual(afterTables.alert_channels, beforeAutomation.alert_channels);
});

test('confirm 缺失 400、未知字段 400、不支持方法 405', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedOwner(f.sqlite);
  const { jobId } = await createSnapshot(f);
  const before = captureAccount(f.sqlite);
  const auditBefore = captureNonSnapshot(f.sqlite).audit;

  for (const body of [{}, { dryRun: true }, { confirm: false }]) {
    const response = await callRoute(f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, body);
    assert.equal(response.status, 400);
    const data = await response.json() as any;
    assert.equal(data.code, 'backup_restore_confirmation_required');
    assert.match(data.error, /破坏性|confirm/i);
  }
  const unknownField = await callRoute(f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true, surprise: 1 });
  assert.equal(unknownField.status, 400);
  assert.match((await unknownField.json() as any).error, /不支持的字段/);
  const wrongMethod = await callRoute(f.env, OWNER, 'DELETE', `/api/backups/${jobId}/restore`);
  assert.equal(wrongMethod.status, 405);
  const wrongPreviewMethod = await callRoute(f.env, OWNER, 'POST', `/api/backups/${jobId}/preview-restore`, {});
  assert.equal(wrongPreviewMethod.status, 405);
  const tooLarge = await callRoute(f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, {
    confirm: true, padding: 'x'.repeat(5000),
  });
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(captureAccount(f.sqlite), before);
  assert.deepEqual(captureNonSnapshot(f.sqlite).audit, auditBefore);
});

test('篡改/截断/错误密钥/未来版本/非法数据/不存在/跨账户均拒绝且不写 D1', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedOwner(f.sqlite);
  await seedOther(f.sqlite);
  const { jobId } = await createSnapshot(f);
  const objectKey = `backups/${OWNER}/${jobId}.json`;
  const originalBody = f.objects.get(objectKey)!;
  // 先为 other 账户创建一份快照（会写 other 的审计与 backup_jobs），再捕获基线。
  const otherSnapshotResponse = await callRoute(f.env, OTHER, 'POST', '/api/backups');
  assert.equal(otherSnapshotResponse.status, 201);
  const otherJobId = (await otherSnapshotResponse.json() as any).backup.id;
  const before = captureAccount(f.sqlite);
  const nonSnapshotBefore = captureNonSnapshot(f.sqlite);
  const expectRejected = async (env: any, id: string, pattern: RegExp, status?: number) => {
    const response = await callRoute(env, OWNER, 'POST', `/api/backups/${id}/restore`, { confirm: true });
    assert.equal(response.ok, false, `应拒绝：${pattern}`);
    if (status !== undefined) assert.equal(response.status, status);
    const data = await response.json() as any;
    assert.match(String(data.error), pattern);
  };

  // 篡改密文（GCM 认证失败）。
  const wrapper = JSON.parse(originalBody);
  const tampered = { ...wrapper, payload: `${wrapper.payload.slice(0, -8)}AAAAAAAA` };
  f.objects.set(objectKey, JSON.stringify(tampered));
  await expectRejected(f.env, jobId, /密文无法解密|损坏/);
  // 截断密文。
  const truncated = { ...wrapper, payload: wrapper.payload.slice(0, Math.floor(wrapper.payload.length / 2)) };
  f.objects.set(objectKey, JSON.stringify(truncated));
  await expectRejected(f.env, jobId, /密文无法解密|损坏/);
  // 截断明文（有效密文但内层 JSON 不完整）。
  const halfPlaintext = await encryptBytes222(new TextEncoder().encode('{"format":"edgessh-backup-data","version":1,"hosts":['), f.env, OWNER);
  f.objects.set(objectKey, JSON.stringify({ ...wrapper, payload: halfPlaintext }));
  await expectRejected(f.env, jobId, /明文不是有效的 JSON/);
  // 未来版本（外层）。
  f.objects.set(objectKey, JSON.stringify({ ...wrapper, version: 2 }));
  await expectRejected(f.env, jobId, /版本|不支持/);
  // 未来版本（内层数据）。
  const futureData = await encryptBytes222(
    new TextEncoder().encode(JSON.stringify({ format: 'edgessh-backup-data', version: 2, exportedAt: new Date(NOW).toISOString(), hosts: [], keychain: [] })),
    f.env, OWNER,
  );
  f.objects.set(objectKey, JSON.stringify({ ...wrapper, payload: futureData }));
  await expectRejected(f.env, jobId, /版本|数据格式无效/);
  // 错误密钥。
  f.objects.set(objectKey, originalBody);
  const wrongKeyEnv = { ...f.env, ENCRYPTION_KEY: Buffer.alloc(32, 99).toString('base64') };
  await expectRejected(wrongKeyEnv, jobId, /密文无法解密|密钥/);
  // 不存在与跨账户（快照归属 other 账户时 owner 读取应与不存在一致 404）。
  await expectRejected(f.env, '00000000-0000-4000-8000-000000000000', /不存在/, 404);
  await expectRejected(f.env, otherJobId, /不存在/, 404);
  for (const id of ['00000000-0000-4000-8000-000000000000', otherJobId]) {
    const preview = await callRoute(f.env, OWNER, 'GET', `/api/backups/${id}/preview-restore`);
    assert.equal(preview.status, 404);
  }
  // 结构与校验：主机条目缺少必填字段。
  const invalidJobId = await createRawSnapshot(f, OWNER, JSON.stringify({
    ...wrapper,
    payload: await encryptBytes222(new TextEncoder().encode(JSON.stringify({
      format: 'edgessh-backup-data', version: 1, exportedAt: new Date(NOW).toISOString(),
      hosts: [{ id: 'bad-host' }], keychain: [],
    })), f.env, OWNER),
  }));
  await expectRejected(f.env, invalidJobId, /数据无效/);
  // 结构校验：非法主机公钥 / 标签 / locationHostId 同样整体拒绝且不写 D1。
  for (const hostOverrides of [
    { hostPublicKey: 'not-a-key' },
    { tags: ['x'.repeat(33)] },
    { tags: 'not-array' },
    { locationHostId: 'not-a-uuid' },
  ]) {
    const rawJob = await createRawSnapshot(f, OWNER, JSON.stringify({
      ...wrapper,
      payload: await encryptBytes222(new TextEncoder().encode(JSON.stringify({
        format: 'edgessh-backup-data', version: 1, exportedAt: new Date(NOW).toISOString(),
        hosts: [{ ...hostPayload(hostOverrides), id: ids.hostA }], keychain: [],
      })), f.env, OWNER),
    }));
    await expectRejected(f.env, rawJob, /数据无效/);
  }

  assert.deepEqual(captureAccount(f.sqlite), before, '校验失败不应写任何数据表');
  assert.deepEqual(captureNonSnapshot(f.sqlite), nonSnapshotBefore, '校验失败不应写审计或快照外表');
});

// 工具：用快照密文上下文加密任意字节（AAD 与 decryptSnapshotEnvelope 一致）。
async function encryptBytes222(bytes: Uint8Array, env: any, accountId: string): Promise<string> {
  return encryptBytes(bytes, env, accountId, 'backup:snapshot:v1');
}

test('MFA 启用时恢复要求 step-up，缺少/重复使用被拒，通过后恢复成功并保留安全设置', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedOwner(f.sqlite);
  const { jobId } = await createSnapshot(f);
  f.sqlite.prepare('DELETE FROM snippets WHERE id = ?').run(ids.snippetCommand);

  const now = Date.now();
  const secret = generateTotpSecret();
  await enableOtp(f.env, OWNER, secret, await totpCode(secret, now), now);
  const dataBefore = captureAccount(f.sqlite);

  const denied = await callRoute(f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json() as any).code, 'step_up_required');
  assert.deepEqual(captureAccount(f.sqlite), dataBefore, '未通过 step-up 不应写入');

  const constrained = await callRoute(f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, {
    confirm: true, dryRun: true,
  });
  assert.equal(constrained.status, 403);
  assert.equal((await constrained.json() as any).code, 'step_up_required');
  // 只读预览不要求 step-up（仅返回计数，不暴露凭据）。
  const preview = await callRoute(f.env, OWNER, 'GET', `/api/backups/${jobId}/preview-restore`);
  assert.equal(preview.status, 200);
  assert.equal((await preview.json() as any).dryRun, true);
  assert.deepEqual(captureAccount(f.sqlite), dataBefore, '未通过 step-up 不应写入');

  const issueAt = now + 30_000;
  const token = (await issueStepUpToken(f.env, OWNER, await totpCode(secret, issueAt), issueAt)).token;
  // 签发 step-up 令牌会更新 workspace_security 的 lastUsedStep/失败计数；以此为基线验证恢复不改写安全设置。
  const securityBefore = captureNonSnapshot(f.sqlite).security;
  const allowed = await callRoute(
    f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true }, { 'X-Step-Up-Token': token },
  );
  assert.equal(allowed.status, 200);
  const reused = await callRoute(
    f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true }, { 'X-Step-Up-Token': token },
  );
  assert.equal(reused.status, 403);
  assert.deepEqual(captureNonSnapshot(f.sqlite).security, securityBefore, '恢复不应改写 MFA/安全设置');
  const after = await collectSnapshotData(f.env, OWNER, NOW + 1_000);
  assert.equal(after.snippets?.length, 2);
  assert.equal(after.snippets?.some((snippet) => snippet.id === ids.snippetCommand), true);
});

test('S10 限流：恢复路由映射到账号 + IP 维度的 backup-restore 规则并命中上限，与 host-status-batch 规则共存', async (context) => {
  const id = '11111111-1111-4111-8111-111111111111';
  assert.deepEqual(protectedRateLimit('POST', `/api/backups/${id}/restore`),
    { rule: RATE_LIMIT_RULES.backupRestore, dimensions: ['ip', 'account'] });
  assert.deepEqual(protectedRateLimit('GET', `/api/backups/${id}/preview-restore`),
    { rule: RATE_LIMIT_RULES.backupRestore, dimensions: ['ip', 'account'] });
  assert.equal(protectedRateLimit('POST', `/api/backups/${id}/download`), null);
  assert.equal(protectedRateLimit('GET', `/api/backups/${id}/restore`), null);
  assert.equal(RATE_LIMIT_RULES.backupRestore.limit, 10);
  assert.equal(RATE_LIMIT_RULES.backupRestore.name, 'backup-restore');
  // S20 批量状态探测使用独立规则与命名空间，两条规则同时存在且互不覆盖。
  assert.equal(RATE_LIMIT_RULES.hostStatusBatch.name, 'host-status-batch');
  assert.equal(RATE_LIMIT_RULES.hostStatusBatch.limit, 60);
  assert.deepEqual(protectedRateLimit('POST', '/api/hosts/status'),
    { rule: RATE_LIMIT_RULES.hostStatusBatch, dimensions: ['ip', 'account'] });

  const f = fixture();
  context.after(() => f.sqlite.close());
  const state = createRateLimitState();
  const base = 1_800_000_000_000;
  for (let i = 0; i < RATE_LIMIT_RULES.backupRestore.limit; i++) {
    const decision = await consumeRateLimit(f.env, RATE_LIMIT_RULES.backupRestore, 'account', OWNER, base + i, state);
    assert.equal(decision.allowed, true, `第 ${i + 1} 次应放行`);
  }
  const limited = await consumeRateLimit(f.env, RATE_LIMIT_RULES.backupRestore, 'account', OWNER, base + 100, state);
  assert.equal(limited.allowed, false);
  assert.ok(limited.retryAfter > 0);
  // backup-restore 已耗尽额度时，host-status-batch 仍按自己的桶放行（独立命名空间）。
  const batchDecision = await consumeRateLimit(f.env, RATE_LIMIT_RULES.hostStatusBatch, 'account', OWNER, base + 100, state);
  assert.equal(batchDecision.allowed, true);
  // 反向：host-status-batch 达到上限不影响恢复规则。
  for (let i = 1; i < RATE_LIMIT_RULES.hostStatusBatch.limit; i++) {
    const decision = await consumeRateLimit(f.env, RATE_LIMIT_RULES.hostStatusBatch, 'account', OWNER, base + 100 + i, state);
    assert.equal(decision.allowed, true, `批量状态第 ${i + 1} 次应放行`);
  }
  const batchLimited = await consumeRateLimit(f.env, RATE_LIMIT_RULES.hostStatusBatch, 'account', OWNER, base + 1000, state);
  assert.equal(batchLimited.allowed, false);
  assert.equal(rateLimitKey(RATE_LIMIT_RULES.backupRestore, 'account', OWNER),
    `backup-restore:account:${OWNER}`);
  assert.equal(rateLimitKey(RATE_LIMIT_RULES.hostStatusBatch, 'account', OWNER),
    `host-status-batch:account:${OWNER}`);
});

test('ENCRYPTION_KEYS 轮换后旧快照仍可恢复，且恢复数据用新的写密钥重新加密', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedOwner(f.sqlite, KEY);
  const { jobId } = await createSnapshot(f);
  f.sqlite.prepare('DELETE FROM hosts WHERE id = ?').run(ids.hostB);
  f.sqlite.prepare('DELETE FROM snippets WHERE id = ?').run(ids.snippetCommand);

  const newKey = Buffer.alloc(32, 77).toString('base64');
  const rotatingEnv = { ...f.env, ENCRYPTION_KEY: '', ENCRYPTION_KEYS: `new:${newKey},old:${KEY}` };
  const restored = await callRoute(rotatingEnv, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true });
  assert.equal(restored.status, 200);

  // 恢复后的行密文使用新的写密钥（v2.new.*），仅保留新密钥也能解密。
  const newOnlyEnv = { ...f.env, ENCRYPTION_KEY: '', ENCRYPTION_KEYS: `new:${newKey}` };
  const hostRow = f.sqlite.prepare('SELECT encrypted_payload FROM hosts WHERE id = ? AND account_id = ?').get(ids.hostA, OWNER) as any;
  assert.match(String(hostRow.encrypted_payload), /^v2\.new\./);
  const payload = await decryptHost<any>(hostRow.encrypted_payload, newOnlyEnv, OWNER, ids.hostA);
  assert.equal(payload.name, '生产 Web');
  const after = await collectSnapshotData(newOnlyEnv, OWNER, NOW + 1_000);
  assert.equal(after.hosts.length, 2);
  assert.equal(after.keychain.length, 1);
  assert.equal(after.snippets?.length, 2);
  assert.equal(after.forwardRules?.length, 1);
  assert.equal(after.scheduledJobs?.length, 1);
});

test('once 调度已过执行时刻时恢复为禁用，不产生立即触发排程', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedOwner(f.sqlite);
  const pastRunAt = Date.now() - 60_000;
  f.sqlite.prepare(
    `INSERT INTO scheduled_jobs(id, account_id, name, command_name, schedule_type, interval_minutes, cron_expr, run_at,
       enabled, host_ids, encrypted_payload, concurrency, timeout_ms, task_timeout_ms, max_output_bytes,
       dangerous_confirmed, retry_count, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'once', NULL, NULL, ?, 1, ?, ?, 1, 5000, 2000, 4096, 0, 0, ?, ?, ?)`,
  ).run(
    ids.jobOnce, OWNER, '一次性任务', 'uptime', pastRunAt, JSON.stringify([ids.hostA]),
    await encryptHost({ command: 'uptime', params: {} }, KEY, OWNER, `scheduled:${ids.jobOnce}`),
    pastRunAt, NOW, NOW,
  );
  const { jobId } = await createSnapshot(f);
  assert.equal((await readBackupSnapshot(f.env, OWNER, jobId)).data.scheduledJobs?.length, 2);
  f.sqlite.prepare('DELETE FROM scheduled_jobs WHERE account_id = ?').run(OWNER);
  const restored = await callRoute(f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true });
  assert.equal(restored.status, 200);
  const rows = f.sqlite.prepare('SELECT name, schedule_type, run_at, enabled, next_run_at FROM scheduled_jobs WHERE account_id = ? ORDER BY name').all(OWNER) as any[];
  const onceRow = rows.find((row) => row.name === '一次性任务');
  assert.ok(onceRow, '一次性任务应被恢复');
  assert.equal(onceRow.schedule_type, 'once');
  assert.equal(onceRow.run_at, pastRunAt);
  assert.equal(onceRow.enabled, 0, '已过执行时刻的 once 任务应恢复为禁用');
  assert.equal(onceRow.next_run_at, null);
  const intervalRow = rows.find((row) => row.name === '夜间巡检');
  assert.equal(intervalRow.enabled, 1);
  assert.ok(Number(intervalRow.next_run_at) > Date.now());
});

test('恢复写入失败：明确报错并记录失败审计，既有数据在原子回滚下保持不变', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedOwner(f.sqlite);
  const { jobId } = await createSnapshot(f);
  f.sqlite.prepare('DELETE FROM hosts WHERE id = ?').run(ids.hostB);
  const dataBefore = captureAccount(f.sqlite);
  const auditBefore = captureNonSnapshot(f.sqlite).audit;

  // 让第一张表（keychain）的 batch 直接失败：原子事务回滚，不留下部分写入。
  let batchCalls = 0;
  const failingEnv = {
    ...f.env,
    DB: {
      prepare: f.env.DB.prepare,
      batch: async () => {
        batchCalls += 1;
        throw new Error('simulated batch failure');
      },
    },
  };
  const response = await callRoute(failingEnv, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true });
  assert.equal(response.status, 500);
  assert.equal(batchCalls, 1);
  assert.deepEqual(captureAccount(f.sqlite), dataBefore, '写入失败后数据表应保持不变');
  const auditAfter = captureNonSnapshot(f.sqlite).audit;
  assert.equal(auditAfter.length, auditBefore.length + 1);
  const lastAudit = auditAfter[auditAfter.length - 1] as any;
  assert.equal(lastAudit.action, 'backup.restore');
  assert.equal(lastAudit.target_id, jobId);
  const failDetails = JSON.parse(lastAudit.details);
  assert.equal(failDetails.ok, false);
  assert.equal(failDetails.snapshotId, jobId);
  assert.match(failDetails.error, /simulated batch failure/);
  assert.equal(failDetails.tables.hosts.snapshot, 2);
  const chain = await verifyAuditChain(f.env, OWNER);
  assert.equal(chain.valid, true, JSON.stringify(chain.tampered));
});

test('C5 主机字段完整性：tags/hostPublicKey/locationHostId 保留，悬挂/自引用放置引用恢复时丢弃', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedOwner(f.sqlite);
  // hostA 的放置参考指向快照外主机（悬挂）；hostB 自引用；两者均不应在恢复后保留。
  const danglingId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const updateHost = async (id: string, payload: unknown) => {
    const encrypted = await encryptHost(payload, KEY, OWNER, id);
    f.sqlite.prepare('UPDATE hosts SET encrypted_payload = ?, updated_at = ? WHERE id = ? AND account_id = ?')
      .run(encrypted, NOW, id, OWNER);
  };
  await updateHost(ids.hostA, hostPayload({
    name: '生产 Web', locationHostId: danglingId, tags: ['prod', 'web'], hostPublicKey: pem.publicKey,
  }));
  await updateHost(ids.hostB, hostPayload({
    name: '生产 DB', host: '192.0.2.20', keychainId: undefined, password: 'p', authMethod: 'password',
    locationHostId: ids.hostB, tags: ['db'], hostPublicKey: pem.publicKey,
  }));
  const { jobId } = await createSnapshot(f);
  f.sqlite.prepare('DELETE FROM hosts WHERE id = ?').run(ids.hostB);
  const restored = await callRoute(f.env, OWNER, 'POST', `/api/backups/${jobId}/restore`, { confirm: true });
  assert.equal(restored.status, 200);
  const after = await collectSnapshotData(f.env, OWNER, NOW + 1_000);
  const hostA = after.hosts.find((host) => host.id === ids.hostA)!;
  const hostB = after.hosts.find((host) => host.id === ids.hostB)!;
  assert.equal(hostA.locationHostId, undefined, '悬挂的 locationHostId 不应恢复');
  assert.equal(hostB.locationHostId, undefined, '自引用 locationHostId 不应恢复');
  assert.deepEqual(hostA.tags, ['prod', 'web']);
  assert.deepEqual(hostB.tags, ['db']);
  assert.equal(hostA.hostPublicKey, pem.publicKey);
  assert.equal(hostB.hostPublicKey, pem.publicKey);
});

test('权限边界：CLI 只读令牌被 manage 门禁拒绝且不写库', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  await seedOwner(f.sqlite);
  const { jobId } = await createSnapshot(f);
  const before = captureAccount(f.sqlite);
  const auditBefore = captureNonSnapshot(f.sqlite).audit;
  const readOnlyToken = { id: 't1', name: 'reader', actions: ['read'], hostIds: null, expiresAt: NOW + 1000, createdAt: NOW };
  const request = new Request(`${ORIGIN}/api/backups/${jobId}/restore`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }),
  });
  await assert.rejects(
    () => backupsRoute(request, f.env, OWNER, `/api/backups/${jobId}/restore`, readOnlyToken as any),
    (error: any) => error.status === 403,
  );
  assert.deepEqual(captureAccount(f.sqlite), before);
  assert.deepEqual(captureNonSnapshot(f.sqlite).audit, auditBefore);
});
