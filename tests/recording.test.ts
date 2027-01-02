import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

import {
  RECORDING_DEFAULT_D1_MAX_BYTES, RECORDING_DEFAULT_MAX_BYTES, RECORDING_DEFAULT_QUOTA_BYTES,
  RECORDING_DEFAULT_RETENTION_DAYS, RECORDING_HARD_MAX_BYTES, RECORDING_HARD_QUOTA_BYTES,
  RECORDING_MAX_RETENTION_DAYS, SessionRecorder, getRecording, listRecordings, purgeExpiredRecordings,
  recordingEnabled, recordingLimits, recordingRoute, redactRecordingText,
} from '../src/accounts/recording.ts';
import { decryptBytes, encryptBytes } from '../src/accounts/crypto.ts';
import { createCliToken, type CliTokenContext } from '../src/accounts/cli-tokens.ts';
import { apiFailure } from '../src/accounts/http.ts';
import { parseConnectMessage } from '../src/types.ts';
import {
  ASCICAST_CONTENT_TYPE, asciicastEventLine, asciicastEventType, asciicastHeader, asciicastTimeSeconds,
  recordingExportFilename,
} from '../src/accounts/recording-asciicast.ts';

const bundle = await build({
  stdin: {
    contents: `export { default as worker } from './src/worker.ts'; export { SSHSession } from './src/backend/session.ts';
      export { enableOtp, issueStepUpToken } from './src/accounts/security.ts';
      export { generateTotpSecret, totpCode } from './src/accounts/totp.ts';`,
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
const { worker, SSHSession, enableOtp, issueStepUpToken, generateTotpSecret, totpCode } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
) as any;

const origin = 'https://ssh.example.com';
const encryptionKey = Buffer.alloc(32, 31).toString('base64');
const hostA = '11111111-1111-4111-8111-111111111111';
const hostB = '22222222-2222-4222-8222-222222222222';
const encoder = new TextEncoder();

class FakeR2 {
  readonly objects = new Map<string, string>();
  deletes: Array<string | string[]> = [];
  async put(key: string, value: string) { this.objects.set(key, value); }
  async get(key: string) {
    const value = this.objects.get(key);
    return value === undefined ? null : { text: async () => value };
  }
  async delete(keys: string | string[]) {
    this.deletes.push(keys);
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
}

function fixture(overrides: Partial<Env> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of [
    '0001_accounts.sql', '0002_workspace_state.sql', '0005_keychain.sql', '0006_security_audit.sql',
    '0007_access_admin.sql', '0008_cli_auth_codes.sql', '0009_cli_tokens.sql', '0010_host_metadata.sql',
    '0011_rate_limits.sql', '0012_audit_retention.sql', '0013_cli_token_last_used.sql',
    '0014_revoked_sessions.sql', '0015_audit_source.sql', '0016_metadata_index.sql',
    '0017_step_up_uses.sql', '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql',
    '0033_workspace_state_oidc.sql',
  ]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  sqlite.prepare(`UPDATE workspace_state SET account_id = 'owner', auth_provider = 'github',
    auth_revision = 1, access_not_before = 0, access_admin_email = 'admin@example.com', github_admin_id = '123'
    WHERE id = 1`).run();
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
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-client-secret', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: { prepare, batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())) },
    ...overrides,
  } as unknown as Env;
  const callRoute = async (
    accountId: string, path: string, token?: CliTokenContext, method = 'GET', headers: Record<string, string> = {},
  ) => {
    try {
      return await recordingRoute(new Request(`${origin}${path}`, { method, headers }), env, accountId, path, token);
    } catch (error) {
      return apiFailure(error);
    }
  };
  return { sqlite, env, callRoute };
}

function insertRecordingRow(
  sqlite: DatabaseSync,
  row: { id: string; accountId?: string; hostId?: string | null; storage?: string; sizeBytes?: number; startedAt?: number; expiresAt: number },
) {
  const startedAt = row.startedAt ?? 1000;
  sqlite.prepare(`INSERT INTO recordings(id, account_id, host_id, session_id, mode, storage, status, size_bytes,
    chunk_count, started_at, ended_at, expires_at, redacted_count, truncated)
    VALUES (?, ?, ?, ?, 'terminal', ?, 'complete', ?, 0, ?, ?, ?, 0, 0)`).run(
    row.id, row.accountId ?? 'owner', row.hostId ?? hostA, 's1', row.storage ?? 'd1',
    row.sizeBytes ?? 0, startedAt, startedAt, row.expiresAt,
  );
}

test('输出脱敏覆盖口令、Authorization、私钥、URL 凭据与常见 token，普通文本不变', () => {
  const secrets = [
    'password=hunter2',
    'Authorization: Bearer abcdefghijklmnop',
    'postgres://admin:s3cret@db.example.com/app',
    'edgessh_cli_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd',
    'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue123',
  ];
  const privateKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret-key-body\n-----END OPENSSH PRIVATE KEY-----';
  for (const secret of secrets) {
    const result = redactRecordingText(`output: ${secret} end`);
    assert.ok(result.count >= 1, secret);
    assert.equal(result.text.includes(secret.split(/[:=\s]/).at(-1)!), false, secret);
    assert.equal(result.text.includes(secret), false, secret);
  }
  const keyResult = redactRecordingText(`before\n${privateKey}\nafter`);
  assert.equal(keyResult.count, 1);
  assert.equal(keyResult.text.includes('secret-key-body'), false);
  assert.equal(keyResult.text, 'before\n[REDACTED_PRIVATE_KEY]\nafter');

  const plain = 'total 4\ndrwxr-xr-x 2 root root 4096 Jan 1 00:00 .';
  assert.deepEqual(redactRecordingText(plain), { text: plain, count: 0 });
  assert.deepEqual(redactRecordingText(''), { text: '', count: 0 });
});

test('录制开关与限制：默认开启、off/0/false 关闭，配置值钳制到硬上限', () => {
  assert.equal(recordingEnabled({}), true);
  assert.equal(recordingEnabled({ RECORDING_ENABLED: 'on' }), true);
  for (const value of ['off', 'OFF', ' 0 ', 'false']) {
    assert.equal(recordingEnabled({ RECORDING_ENABLED: value }), false, value);
  }
  const defaults = recordingLimits({} as Env);
  assert.equal(defaults.maxBytes, RECORDING_DEFAULT_MAX_BYTES);
  assert.equal(defaults.quotaBytes, RECORDING_DEFAULT_QUOTA_BYTES);
  assert.equal(defaults.retentionDays, RECORDING_DEFAULT_RETENTION_DAYS);

  const custom = recordingLimits({
    RECORDING_MAX_BYTES: '4096', RECORDING_QUOTA_BYTES: '8192', RECORDING_RETENTION_DAYS: '3',
  } as Env);
  assert.deepEqual(custom, { maxBytes: 4096, quotaBytes: 8192, retentionDays: 3 });

  const clamped = recordingLimits({
    RECORDING_MAX_BYTES: String(RECORDING_HARD_MAX_BYTES * 10),
    RECORDING_QUOTA_BYTES: String(RECORDING_HARD_QUOTA_BYTES * 10),
    RECORDING_RETENTION_DAYS: String(RECORDING_MAX_RETENTION_DAYS * 10),
  } as Env);
  assert.equal(clamped.maxBytes, RECORDING_HARD_MAX_BYTES);
  assert.equal(clamped.quotaBytes, RECORDING_HARD_QUOTA_BYTES);
  assert.equal(clamped.retentionDays, RECORDING_MAX_RETENTION_DAYS);
  const invalid = recordingLimits({ RECORDING_MAX_BYTES: 'abc', RECORDING_RETENTION_DAYS: '0' } as Env);
  assert.equal(invalid.maxBytes, RECORDING_DEFAULT_MAX_BYTES);
  assert.equal(invalid.retentionDays, 1);
});

test('connect 消息仅允许终端/exec 显式开启录制，非布尔与其它模式被拒绝', () => {
  const base = {
    type: 'connect', host: 'example.com', port: 22, username: 'root', authMethod: 'password', password: 'test',
  };
  assert.equal(parseConnectMessage({ ...base, record: true }).record, true);
  assert.equal(parseConnectMessage({ ...base, mode: 'exec', command: 'true', record: true }).record, true);
  assert.equal(parseConnectMessage({ ...base, record: false }).record, undefined);
  for (const extra of [
    { record: 'yes' },
    { record: 1 },
    { record: true, mode: 'forward' },
    { record: true, mode: 'sftp' },
  ]) {
    assert.throws(() => parseConnectMessage({ ...base, ...extra }));
  }
});

test('AES-256-GCM 分片加密绑定账户与上下文，错误账户/分片无法解密', async () => {
  const data = encoder.encode('secret payload');
  const encrypted = await encryptBytes(data, encryptionKey, 'owner', 'recording:r1:0');
  assert.match(encrypted, /^v2\.[0-9a-f]{16}\./);
  assert.equal(encrypted.includes('secret payload'), false);
  const decrypted = await decryptBytes(encrypted, encryptionKey, 'owner', 'recording:r1:0');
  assert.equal(new TextDecoder().decode(decrypted), 'secret payload');
  await assert.rejects(() => decryptBytes(encrypted, encryptionKey, 'other', 'recording:r1:0'));
  await assert.rejects(() => decryptBytes(encrypted, encryptionKey, 'owner', 'recording:r1:1'));
});

test('SessionRecorder 统一写入 D1 加密分片，脱敏输出并仅 finalize 写元数据', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  let clock = 10_000;
  const recorder = new SessionRecorder({
    env: f.env, accountId: 'owner', hostId: hostA, sessionId: 'session-1', mode: 'terminal',
    now: () => clock,
  });
  assert.equal(recorder.storage, 'd1');
  recorder.record('terminal', encoder.encode('hello '));
  clock += 500;
  recorder.record('terminal', encoder.encode('password=hunter2\n'));
  clock += 500;
  recorder.record('stderr', encoder.encode('warn Bearer abcdefghijklmnop\n'));
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM recordings').get()!.count, 0);
  const metadata = await recorder.finalize();
  assert.equal(metadata.storage, 'd1');
  assert.equal(metadata.status, 'complete');
  assert.equal(metadata.truncated, false);
  assert.equal(metadata.hostId, hostA);
  assert.equal(metadata.sessionId, 'session-1');
  assert.equal(metadata.mode, 'terminal');
  assert.equal(metadata.redactedCount, 2);
  assert.equal(metadata.chunkCount, 1);
  assert.equal(metadata.expiresAt, clock + RECORDING_DEFAULT_RETENTION_DAYS * 86_400_000);
  const stored = (f.sqlite.prepare('SELECT payload FROM recording_chunks WHERE recording_id = ?').get(recorder.id) as any).payload as string;
  assert.match(stored, /^v2\./);
  assert.equal(stored.includes('hunter2'), false);
  assert.equal(stored.includes('hello'), false);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM recording_chunks').get()!.count, 1);

  const detail = await getRecording(f.env, 'owner', recorder.id, clock);
  assert.ok(detail);
  assert.deepEqual(detail.events.map((event) => event.s), ['t', 't', 'e']);
  assert.deepEqual(detail.events.map((event) => event.t), [0, 500, 1000]);
  const joined = detail.events.map((event) => event.d).join('');
  assert.match(joined, /hello password=\[REDACTED\]/);
  assert.match(joined, /Bearer \[REDACTED\]/);
  assert.equal(joined.includes('hunter2'), false);
  assert.equal(joined.includes('abcdefghijklmnop'), false);
  assert.equal(detail.recording.redactedCount, 2);

  assert.equal(await getRecording(f.env, 'other', recorder.id, clock), null);
  const listed = await listRecordings(f.env, 'owner', clock);
  assert.deepEqual(listed.map((item) => item.id), [recorder.id]);
  assert.deepEqual((await listRecordings(f.env, 'other', clock)), []);
});

test('大输出按 4KiB 事件拆分并增量生成多个加密分片，跨分片 UTF-8 正确还原', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const recorder = new SessionRecorder({
    env: f.env, accountId: 'owner', hostId: hostA, mode: 'exec', now: () => 5000,
  });
  const big = 'a'.repeat(20_000);
  recorder.record('stdout', encoder.encode(big));
  const world = encoder.encode('世界');
  recorder.record('stderr', world.slice(0, 2));
  recorder.record('stderr', world.slice(2));
  const metadata = await recorder.finalize();
  assert.equal(metadata.sizeBytes, 20_000 + world.length);
  assert.ok(metadata.chunkCount >= 3, `chunkCount=${metadata.chunkCount}`);
  assert.equal(metadata.status, 'complete');
  const chunks = f.sqlite.prepare('SELECT payload FROM recording_chunks WHERE recording_id = ? ORDER BY chunk_index').all(recorder.id) as Array<{ payload: string }>;
  assert.equal(chunks.length, metadata.chunkCount);
  for (const chunk of chunks) {
    assert.equal(chunk.payload.includes('aaaa'), false);
    assert.match(chunk.payload, /^v2\./);
  }
  const detail = await getRecording(f.env, 'owner', recorder.id, 5000);
  assert.ok(detail);
  const stdout = detail.events.filter((event) => event.s === 'o').map((event) => event.d).join('');
  const stderr = detail.events.filter((event) => event.s === 'e').map((event) => event.d).join('');
  assert.equal(stdout, big);
  assert.equal(stderr, '世界');
});

test('录制统一走 D1 分片并受更小的 D1 上限约束', async (context) => {
  const f = fixture({ RECORDING_MAX_BYTES: '4096', RECORDING_D1_MAX_BYTES: '64' });
  context.after(() => f.sqlite.close());
  const recorder = new SessionRecorder({
    env: f.env, accountId: 'owner', hostId: hostA, mode: 'terminal', now: () => 1000,
  });
  assert.equal(recorder.storage, 'd1');
  recorder.record('terminal', encoder.encode('x'.repeat(200)));
  const metadata = await recorder.finalize();
  assert.equal(metadata.storage, 'd1');
  assert.equal(metadata.status, 'truncated');
  assert.equal(metadata.truncated, true);
  assert.equal(metadata.sizeBytes, 64);
  assert.equal(metadata.chunkCount, 1);
  const chunk = f.sqlite.prepare('SELECT payload FROM recording_chunks WHERE recording_id = ?').get(recorder.id) as any;
  assert.match(chunk.payload, /^v2\./);
  assert.equal(chunk.payload.includes('xxxx'), false);
  const detail = await getRecording(f.env, 'owner', recorder.id, 1000);
  assert.equal(detail!.events.map((event) => event.d).join(''), 'x'.repeat(64));
  assert.equal(detail!.truncated, true);

  const defaultCap = new SessionRecorder({ env: f.env, accountId: 'owner', mode: 'terminal' });
  assert.equal(defaultCap.storage, 'd1');
  const smallEnv = fixture();
  context.after(() => smallEnv.sqlite.close());
  const defaultEnv = { ...smallEnv.env, RECORDING_MAX_BYTES: String(RECORDING_DEFAULT_MAX_BYTES * 4) } as Env;
  const capped = new SessionRecorder({ env: defaultEnv, accountId: 'owner', mode: 'terminal' });
  capped.record('terminal', encoder.encode('y'.repeat(RECORDING_DEFAULT_D1_MAX_BYTES + 100)));
  const cappedMeta = await capped.finalize();
  assert.equal(cappedMeta.sizeBytes, RECORDING_DEFAULT_D1_MAX_BYTES);
  assert.equal(cappedMeta.status, 'truncated');
});

test('每会话上限截断输出；账户配额超限时丢弃后续分片并标记 truncated', async (context) => {
  const f = fixture({ RECORDING_MAX_BYTES: '100' });
  context.after(() => f.sqlite.close());
  const recorder = new SessionRecorder({ env: f.env, accountId: 'owner', mode: 'terminal', now: () => 1000 });
  recorder.record('terminal', encoder.encode('z'.repeat(300)));
  const metadata = await recorder.finalize();
  assert.equal(metadata.status, 'truncated');
  assert.equal(metadata.truncated, true);
  assert.equal(metadata.sizeBytes, 100);
  const detail = await getRecording(f.env, 'owner', recorder.id, 1000);
  assert.equal(detail!.events.map((event) => event.d).join('').length, 100);

  const q = fixture({ RECORDING_QUOTA_BYTES: '150' });
  context.after(() => q.sqlite.close());
  insertRecordingRow(q.sqlite, { id: 'existing', sizeBytes: 100, expiresAt: 999_999 });
  const limited = new SessionRecorder({ env: q.env, accountId: 'owner', mode: 'terminal', now: () => 1000 });
  limited.record('terminal', encoder.encode('a'.repeat(40)));
  await limited.flush();
  limited.record('terminal', encoder.encode('b'.repeat(20)));
  const limitedMeta = await limited.finalize();
  assert.equal(limitedMeta.status, 'truncated');
  assert.equal(limitedMeta.truncated, true);
  assert.equal(limitedMeta.sizeBytes, 40);
  assert.equal(limitedMeta.chunkCount, 1);
  const limitedDetail = await getRecording(q.env, 'owner', limited.id, 1000);
  assert.equal(limitedDetail!.events.map((event) => event.d).join(''), 'a'.repeat(40));

  const zero = fixture({ RECORDING_QUOTA_BYTES: '0' });
  context.after(() => zero.sqlite.close());
  const zeroRecorder = new SessionRecorder({ env: zero.env, accountId: 'owner', mode: 'terminal', now: () => 1000 });
  zeroRecorder.record('terminal', encoder.encode('blocked'));
  const zeroMeta = await zeroRecorder.finalize();
  assert.equal(zeroMeta.status, 'truncated');
  assert.equal(zeroMeta.sizeBytes, 0);
  assert.equal(zeroMeta.chunkCount, 0);
  assert.equal((zero.sqlite.prepare('SELECT COUNT(*) AS count FROM recording_chunks').get() as any).count, 0);
});

test('保留期清理：到期后列表隐藏并删除 D1 分片与元数据，读取过期返回 null', async (context) => {
  const f = fixture({ RECORDING_RETENTION_DAYS: '1' });
  context.after(() => f.sqlite.close());
  const recorder = new SessionRecorder({ env: f.env, accountId: 'owner', mode: 'terminal', now: () => 1000 });
  recorder.record('terminal', encoder.encode('expire me'));
  const metadata = await recorder.finalize();
  assert.equal(metadata.expiresAt, 1000 + 86_400_000);
  assert.equal(await purgeExpiredRecordings(f.env, 1000, 'owner'), 0);
  assert.equal((await listRecordings(f.env, 'owner', 1000)).length, 1);

  const afterExpiry = metadata.expiresAt;
  const detail = await getRecording(f.env, 'owner', recorder.id, afterExpiry);
  assert.equal(detail, null);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM recordings').get()!.count, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM recording_chunks').get()!.count, 0);

  // D1 分片按账号过滤清理，不影响其它账号。
  const d1 = fixture();
  context.after(() => d1.sqlite.close());
  const d1Recorder = new SessionRecorder({ env: d1.env, accountId: 'owner', mode: 'terminal', now: () => 1000 });
  d1Recorder.record('terminal', encoder.encode('d1 expire'));
  const d1Meta = await d1Recorder.finalize();
  insertRecordingRow(d1.sqlite, { id: 'other', accountId: 'other', expiresAt: 1500 });
  assert.equal(await purgeExpiredRecordings(d1.env, d1Meta.expiresAt, 'owner'), 1);
  assert.equal(d1.sqlite.prepare('SELECT COUNT(*) AS count FROM recording_chunks WHERE recording_id = ?').get(d1Recorder.id)!.count, 0);
  assert.equal(d1.sqlite.prepare('SELECT COUNT(*) AS count FROM recordings WHERE id = ?').get('other')!.count, 1);
  assert.equal(await purgeExpiredRecordings(d1.env, 2000, 'owner'), 0);
});

test('旧 R2 录制记录不再列出或可读，过期后清理元数据且不访问 R2', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  insertRecordingRow(f.sqlite, { id: 'legacy-r2', storage: 'r2', expiresAt: now + 60_000 });
  insertRecordingRow(f.sqlite, { id: 'legacy-expired', storage: 'r2', expiresAt: now - 1 });
  assert.equal((await listRecordings(f.env, 'owner', now)).length, 0);
  assert.equal(await getRecording(f.env, 'owner', 'legacy-r2', now), null);
  assert.equal((await f.callRoute('owner', '/api/recording/legacy-r2')).status, 404);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM recordings').get()!.count, 1);
  assert.equal(await purgeExpiredRecordings(f.env, now, 'owner'), 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM recordings').get()!.count, 1);
});

test('回放端点授权：账号隔离、CLI read 权限与主机范围过滤', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  const make = async (accountId: string, hostId: string | undefined, text: string) => {
    const recorder = new SessionRecorder({
      env: f.env, accountId, ...(hostId ? { hostId } : {}), mode: 'terminal', now: () => now,
    });
    recorder.record('terminal', encoder.encode(text));
    return recorder.finalize();
  };
  const recA = await make('owner', hostA, 'host-a-output');
  const recB = await make('owner', hostB, 'host-b-output');
  const recOther = await make('other', hostA, 'other-output');
  const recNoHost = await make('owner', undefined, 'direct-output');

  const sessionList = await f.callRoute('owner', '/api/recordings');
  assert.equal(sessionList.status, 200);
  const sessionBody = await sessionList.json() as any;
  assert.deepEqual(new Set(sessionBody.recordings.map((item: any) => item.id)), new Set([recA.id, recB.id, recNoHost.id]));
  const sessionDetail = await f.callRoute('owner', `/api/recording/${recA.id}`);
  assert.equal(sessionDetail.status, 200);
  assert.equal((await sessionDetail.json() as any).events[0].d, 'host-a-output');

  // 跨账号既不能列出也不能读取。
  const otherList = await f.callRoute('other', '/api/recordings');
  const otherBody = await otherList.json() as any;
  assert.deepEqual(otherBody.recordings.map((item: any) => item.id), [recOther.id]);
  assert.equal((await f.callRoute('owner', `/api/recording/${recOther.id}`)).status, 404);
  assert.equal((await f.callRoute('other', `/api/recording/${recA.id}`)).status, 404);

  const token = (overrides: Partial<CliTokenContext>): CliTokenContext => ({
    id: 't1', name: 'CI', actions: ['read'], hostIds: null, expiresAt: Date.now() + 60_000, createdAt: Date.now(),
    ...overrides,
  });
  const readAll = token({});
  assert.equal((await f.callRoute('owner', '/api/recordings', readAll)).status, 200);
  assert.equal((await f.callRoute('owner', `/api/recording/${recA.id}`, readAll)).status, 200);

  const restricted = token({ hostIds: [hostA] });
  const restrictedList = await f.callRoute('owner', '/api/recordings', restricted);
  const restrictedBody = await restrictedList.json() as any;
  assert.deepEqual(restrictedBody.recordings.map((item: any) => item.id), [recA.id]);
  assert.equal((await f.callRoute('owner', `/api/recording/${recA.id}`, restricted)).status, 200);
  assert.equal((await f.callRoute('owner', `/api/recording/${recB.id}`, restricted)).status, 403);
  assert.equal((await f.callRoute('owner', `/api/recording/${recNoHost.id}`, restricted)).status, 403);

  const execOnly = token({ actions: ['exec'] });
  assert.equal((await f.callRoute('owner', '/api/recordings', execOnly)).status, 403);
  assert.equal((await f.callRoute('owner', `/api/recording/${recA.id}`, execOnly)).status, 403);
  const manage = token({ actions: ['manage'] });
  assert.equal((await f.callRoute('owner', `/api/recording/${recA.id}`, manage)).status, 200);

  assert.equal((await f.callRoute('owner', `/api/recording/${recA.id}`, undefined, 'POST')).status, 405);
  assert.equal((await f.callRoute('owner', '/api/recording/..%2Fbad')).status, 404);
  assert.equal((await f.callRoute('owner', '/api/recordings/extra')).status, 404);
});

test('Worker 回放路由：CLI 令牌权限/主机范围与跨站写保护生效', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  const make = async (hostId: string, text: string) => {
    const recorder = new SessionRecorder({ env: f.env, accountId: 'owner', hostId, mode: 'terminal', now: () => now });
    recorder.record('terminal', encoder.encode(text));
    return recorder.finalize();
  };
  const recA = await make(hostA, 'alpha');
  const recB = await make(hostB, 'beta');
  const create = (name: string, actions: any[], hostIds: string[] | null = null) => createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name, actions, hostIds, expiresInDays: 7,
  });
  const readAll = await create('Reader', ['read']);
  const readHostA = await create('Host A reader', ['read'], [hostA]);
  const execOnly = await create('Runner', ['exec']);
  const fetchAs = (path: string, token?: string, method = 'GET') => worker.fetch(new Request(`${origin}${path}`, {
    method,
    ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
  }), f.env);

  const list = await fetchAs('/api/recordings', readAll.token);
  assert.equal(list.status, 200);
  const listBody = await list.json() as any;
  assert.deepEqual(new Set(listBody.recordings.map((item: any) => item.id)), new Set([recA.id, recB.id]));

  const detail = await fetchAs(`/api/recording/${recA.id}`, readAll.token);
  assert.equal(detail.status, 200);
  const detailBody = await detail.json() as any;
  assert.equal(detailBody.events[0].d, 'alpha');
  assert.equal(JSON.stringify(detailBody).includes('v2.'), false);

  const restrictedList = await fetchAs('/api/recordings', readHostA.token);
  const restrictedBody = await restrictedList.json() as any;
  assert.deepEqual(restrictedBody.recordings.map((item: any) => item.id), [recA.id]);
  assert.equal((await fetchAs(`/api/recording/${recA.id}`, readHostA.token)).status, 200);
  assert.equal((await fetchAs(`/api/recording/${recB.id}`, readHostA.token)).status, 403);
  assert.equal((await fetchAs('/api/recordings', execOnly.token)).status, 403);
  assert.equal((await fetchAs('/api/recordings')).status, 401);

  // Worker 路由同样透传录制导出：CLI 令牌 read 权限与主机范围生效，未登录 401。
  const exported = await fetchAs(`/api/recording/${recA.id}/export`, readAll.token);
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get('content-disposition'), `attachment; filename="edgessh-recording-${recA.id}.cast"`);
  const exportedText = await exported.text();
  assert.equal(JSON.parse(exportedText.split('\n')[0]).version, 2);
  assert.ok(exportedText.includes('"alpha"'));
  assert.equal((await fetchAs(`/api/recording/${recA.id}/export`, readHostA.token)).status, 200);
  assert.equal((await fetchAs(`/api/recording/${recB.id}/export`, readHostA.token)).status, 403);
  assert.equal((await fetchAs(`/api/recording/${recA.id}/export`, execOnly.token)).status, 403);
  assert.equal((await fetchAs(`/api/recording/${recA.id}/export`)).status, 401);
});

test('SSHSession 仅在显式开启且提供录制上下文时旁路录制，关闭时 finalize 落盘', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const base = {
    type: 'connect', host: 'example.com', port: 22, username: 'root', authMethod: 'password', password: 'test',
  };
  const socket = () => ({ close() {}, writable: new WritableStream(), readable: new ReadableStream() });
  const ws = () => ({ readyState: WebSocket.OPEN, send() {}, close() {} });
  const pending: Promise<unknown>[] = [];
  const recording = { env: f.env, accountId: 'owner', hostId: hostA, sessionId: 's1', mode: 'terminal' as const, now: () => 1000 };

  const disabled = new SSHSession(ws(), socket(), parseConnectMessage(base), undefined, { recording });
  assert.equal(disabled.recorder, undefined);
  const noContext = new SSHSession(ws(), socket(), parseConnectMessage({ ...base, record: true }), undefined, {});
  assert.equal(noContext.recorder, undefined);

  const terminal = new SSHSession(ws(), socket(), parseConnectMessage({ ...base, record: true }), undefined, {
    recording, waitUntil: (promise) => pending.push(promise),
  });
  assert.ok(terminal.recorder);
  terminal.sendRaw(encoder.encode('terminal output password=hunter2'));
  terminal.sendExecOutput(encoder.encode('stderr output'), true);
  terminal.close(true);
  assert.equal(pending.length, 1);
  await Promise.all(pending);
  const detail = await getRecording(f.env, 'owner', terminal.recorder.id, 1000);
  assert.ok(detail);
  assert.equal(detail.recording.hostId, hostA);
  assert.equal(detail.recording.sessionId, 's1');
  assert.equal(detail.recording.mode, 'terminal');
  assert.deepEqual(detail.events.map((event) => event.s), ['t', 'e']);
  const joined = detail.events.map((event) => event.d).join('');
  assert.match(joined, /terminal output password=\[REDACTED\]/);
  assert.match(joined, /stderr output/);
  assert.equal(joined.includes('hunter2'), false);

  const execPending: Promise<unknown>[] = [];
  const exec = new SSHSession(ws(), socket(), parseConnectMessage({
    ...base, mode: 'exec', command: 'true', record: true,
  }), undefined, {
    recording: { ...recording, mode: 'exec' }, waitUntil: (promise) => execPending.push(promise),
  });
  exec.sendExecOutput(encoder.encode('stdout line'), false);
  exec.sendExecOutput(encoder.encode('stderr line'), true);
  exec.close(true);
  await Promise.all(execPending);
  const execDetail = await getRecording(f.env, 'owner', exec.recorder.id, 1000);
  assert.equal(execDetail!.recording.mode, 'exec');
  assert.deepEqual(execDetail!.events.map((event) => [event.s, event.d]), [['o', 'stdout line'], ['e', 'stderr line']]);
});

test('asciicast v2 序列化：header/事件/时间换算、特殊字符与二进制安全 JSON 转义、安全文件名', () => {
  const headerLine = asciicastHeader({ startedAt: 1_700_000_000_250 });
  assert.ok(headerLine.endsWith('\n'));
  assert.equal(headerLine.slice(0, -1).includes('\n'), false);
  const header = JSON.parse(headerLine);
  assert.deepEqual(Object.keys(header), ['version', 'width', 'height', 'timestamp', 'title']);
  assert.equal(header.version, 2);
  assert.equal(header.width, 80);
  assert.equal(header.height, 24);
  assert.equal(header.timestamp, 1_700_000_000);
  assert.equal(typeof header.title, 'string');
  assert.equal(headerLine.includes('owner'), false);
  assert.equal(header.env, undefined);

  assert.equal(asciicastTimeSeconds(0), 0);
  assert.equal(asciicastTimeSeconds(1500), 1.5);
  assert.equal(asciicastTimeSeconds(1), 0.001);
  assert.equal(asciicastTimeSeconds(-500), 0);
  assert.equal(asciicastTimeSeconds(Number.NaN), 0);
  assert.equal(asciicastEventType('t'), 'o');
  assert.equal(asciicastEventType('o'), 'o');
  assert.equal(asciicastEventType('e'), 'o');
  assert.equal(asciicastEventType('i'), 'i');
  assert.equal(asciicastEventLine(1500, 'e', 'a'), '[1.5,"o","a"]\n');

  // 所有 ASCII 控制字符、引号、反斜杠、终端转义序列、多字节 UTF-8 与孤立代理项都必须保持单行合法 JSON。
  let control = '';
  for (let code = 0; code <= 0x1f; code++) control += String.fromCharCode(code);
  const special = `quote" backslash\\ ${control} esc\u001b[31m中文😀\ud800`;
  const line = asciicastEventLine(250, 't', special);
  assert.equal(line.slice(0, -1).includes('\n'), false);
  assert.equal(line.slice(0, -1).includes('\r'), false);
  const parsed = JSON.parse(line);
  assert.equal(parsed[0], 0.25);
  assert.equal(parsed[1], 'o');
  assert.equal(parsed[2], special);
  assert.match(line, /\\u001b/);
  assert.ok(line.includes('quote\\"'));

  assert.equal(recordingExportFilename('abc_DEF-123'), 'edgessh-recording-abc_DEF-123.cast');
  for (const unsafe of ['../evil', 'a/b', 'a\r\nX-Injected: 1', 'a"b', '']) {
    const filename = recordingExportFilename(unsafe);
    assert.equal(filename, 'edgessh-recording-recording.cast');
    assert.equal(/[\r\n"/\\]/.test(filename), false);
  }
});

test('录制导出路由：输出合规 asciicast v2、跨分片流式合并、no-store、安全文件名与审计写入', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  let clock = now;
  const recorder = new SessionRecorder({
    env: f.env, accountId: 'owner', hostId: hostA, mode: 'exec', now: () => clock,
  });
  const special = `quote" backslash\\ tab\tesc\u001b[31mred\u001b[0m 中文😀\n`;
  recorder.record('stdout', encoder.encode(`${'x'.repeat(20_000)}\n${special}`));
  clock += 500;
  recorder.record('stderr', encoder.encode('stderr-line\n'));
  const metadata = await recorder.finalize();
  assert.ok(metadata.chunkCount >= 3, `chunkCount=${metadata.chunkCount}`);

  const response = await f.callRoute('owner', `/api/recording/${metadata.id}/export`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), ASCICAST_CONTENT_TYPE);
  assert.equal(response.headers.get('content-disposition'), `attachment; filename="edgessh-recording-${metadata.id}.cast"`);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const text = await response.text();
  const lines = text.split('\n');
  assert.equal(lines.at(-1), '');
  lines.pop();
  const header = JSON.parse(lines[0]);
  assert.equal(header.version, 2);
  assert.equal(header.width, 80);
  assert.equal(header.height, 24);
  assert.equal(header.timestamp, Math.floor(now / 1000));
  assert.equal(text.includes('host_a'), false);

  const events = lines.slice(1).map((line) => JSON.parse(line) as [number, string, string]);
  assert.ok(events.length >= 2);
  let joined = '';
  let lastTime = -1;
  for (const event of events) {
    assert.equal(event.length, 3);
    assert.equal(event[1], 'o');
    assert.equal(typeof event[0], 'number');
    assert.ok(event[0] >= lastTime, '事件时间必须非递减');
    lastTime = event[0];
    joined += event[2];
  }
  assert.ok(joined.includes('x'.repeat(20_000)));
  assert.ok(joined.includes(special));
  assert.ok(joined.includes('stderr-line\n'));
  assert.equal(events[0][0], 0);
  assert.equal(events.at(-1)![0], 0.5);
  assert.equal(events.map((event) => event[2]).join(''), `${'x'.repeat(20_000)}\n${special}stderr-line\n`);

  const auditRows = f.sqlite.prepare(
    "SELECT action, target_type, target_id, source FROM audit_log WHERE action = 'recording.export'",
  ).all() as Array<{ action: string; target_type: string; target_id: string; source: string }>;
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].target_type, 'recording');
  assert.equal(auditRows[0].target_id, metadata.id);
  assert.equal(auditRows[0].source, 'web');
  assert.equal(JSON.stringify(auditRows).includes('xxxx'), false);
});

test('录制导出边界：空事件仅输出 header、过期/不存在/非法 ID 返回 404、非 GET 返回 405', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  insertRecordingRow(f.sqlite, { id: 'empty-rec', expiresAt: now + 60_000, startedAt: now });
  insertRecordingRow(f.sqlite, { id: 'expired-rec', expiresAt: now - 1, startedAt: now - 1000 });

  const empty = await f.callRoute('owner', '/api/recording/empty-rec/export');
  assert.equal(empty.status, 200);
  const emptyLines = (await empty.text()).split('\n').filter(Boolean);
  assert.equal(emptyLines.length, 1);
  const header = JSON.parse(emptyLines[0]);
  assert.equal(header.version, 2);
  assert.equal(empty.headers.get('content-disposition'), 'attachment; filename="edgessh-recording-empty-rec.cast"');

  assert.equal((await f.callRoute('owner', '/api/recording/expired-rec/export')).status, 404);
  assert.equal((await f.callRoute('owner', '/api/recording/missing-rec/export')).status, 404);
  assert.equal((await f.callRoute('owner', '/api/recording/..%2Fbad/export')).status, 404);
  assert.equal((await f.callRoute('owner', '/api/recording/empty-rec/export', undefined, 'POST')).status, 405);
});

test('录制导出授权：跨账号 404、主机范围 403、CLI read/manage 权限与审计来源', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  const make = async (accountId: string, hostId: string | undefined, text: string) => {
    const recorder = new SessionRecorder({
      env: f.env, accountId, ...(hostId ? { hostId } : {}), mode: 'terminal', now: () => now,
    });
    recorder.record('terminal', encoder.encode(text));
    return recorder.finalize();
  };
  const recA = await make('owner', hostA, 'a-output');
  const recB = await make('owner', hostB, 'b-output');
  const recNoHost = await make('owner', undefined, 'direct-output');
  const recOther = await make('other', hostA, 'other-output');

  const sessionA = await f.callRoute('owner', `/api/recording/${recA.id}/export`);
  assert.equal(sessionA.status, 200);
  assert.ok((await sessionA.text()).includes('"a-output"'));
  assert.equal((await f.callRoute('other', `/api/recording/${recOther.id}/export`)).status, 200);
  assert.equal((await f.callRoute('owner', `/api/recording/${recOther.id}/export`)).status, 404);
  assert.equal((await f.callRoute('other', `/api/recording/${recA.id}/export`)).status, 404);

  const token = (overrides: Partial<CliTokenContext>): CliTokenContext => ({
    id: 't1', name: 'CI', actions: ['read'], hostIds: null, expiresAt: Date.now() + 60_000, createdAt: Date.now(),
    ...overrides,
  });
  const readAll = token({});
  assert.equal((await f.callRoute('owner', `/api/recording/${recA.id}/export`, readAll)).status, 200);
  const restricted = token({ hostIds: [hostA] });
  assert.equal((await f.callRoute('owner', `/api/recording/${recA.id}/export`, restricted)).status, 200);
  assert.equal((await f.callRoute('owner', `/api/recording/${recB.id}/export`, restricted)).status, 403);
  assert.equal((await f.callRoute('owner', `/api/recording/${recNoHost.id}/export`, restricted)).status, 403);
  assert.equal((await f.callRoute('owner', `/api/recording/${recA.id}/export`, token({ actions: ['exec'] }))).status, 403);
  assert.equal((await f.callRoute('owner', `/api/recording/${recA.id}/export`, token({ actions: ['manage'] }))).status, 200);

  const cliAudit = f.sqlite.prepare(
    "SELECT source FROM audit_log WHERE action = 'recording.export' AND target_id = ? ORDER BY rowid DESC LIMIT 1",
  ).get(recA.id) as { source: string };
  assert.equal(cliAudit.source, 'cli:CI');
});

test('录制导出 MFA step-up：未验证 403 step_up_required、令牌单次使用且审计仅在成功后写入', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const now = Date.now();
  const secret = generateTotpSecret();
  const enrollAt = now - 120_000;
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, enrollAt), enrollAt);
  const recorder = new SessionRecorder({
    env: f.env, accountId: 'owner', hostId: hostA, mode: 'terminal', now: () => now,
  });
  recorder.record('terminal', encoder.encode('mfa-output'));
  const metadata = await recorder.finalize();
  const path = `/api/recording/${metadata.id}/export`;

  const denied = await f.callRoute('owner', path);
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: '此操作需要二次验证码。', code: 'step_up_required', stepUp: 'otp' });
  const countAudit = () => Number((f.sqlite.prepare(
    "SELECT COUNT(*) AS count FROM audit_log WHERE action = 'recording.export'",
  ).get() as { count: number }).count);
  assert.equal(countAudit(), 0);

  const issueAt = now + 30_000;
  const issued = await issueStepUpToken(f.env, 'owner', await totpCode(secret, issueAt), issueAt);
  const allowed = await f.callRoute('owner', path, undefined, 'GET', { 'X-Step-Up-Token': issued.token });
  assert.equal(allowed.status, 200);
  const body = await allowed.text();
  assert.equal(JSON.parse(body.split('\n')[0]).version, 2);
  assert.ok(body.includes('"mfa-output"'));
  assert.equal(countAudit(), 1);

  const reused = await f.callRoute('owner', path, undefined, 'GET', { 'X-Step-Up-Token': issued.token });
  assert.equal(reused.status, 403);
  assert.equal((await reused.json() as { code?: string }).code, 'step_up_reused');
  assert.equal(countAudit(), 1);
});
