import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';
import { assertionCredential, createEs256Authenticator, registrationCredential, type TestAuthenticator } from './helpers/webauthn.ts';

const bundle = await build({
  stdin: {
    contents: `export { default as worker } from './src/worker.ts';
      export { ScheduledJobsDO, scheduledCronStateTask, scheduledJobPayloadContext, SCHEDULED_RETRY_DELAY_MS, SCHEDULED_RETRY_LIMIT } from './src/schedule/scheduled-jobs-do.ts';
      export { runScheduledDispatch } from './src/schedule/scheduled-cron.ts';
      export { parseCronExpression, computeNextRunAt, parseScheduleSpec, describeSchedule, SCHEDULE_ONCE_MAX_FUTURE_DAYS } from './src/schedule/schedule-time.ts';
      export { encryptHost } from './src/accounts/crypto.ts';
      export { createCliToken } from './src/accounts/cli-tokens.ts';
      export { enableOtp, issueStepUpToken, createPasskeyRegistrationOptions, registerPasskey, createStepUpPasskeyOptions, issueStepUpTokenWithPasskey } from './src/accounts/security.ts';
      export { generateTotpSecret, totpCode } from './src/accounts/totp.ts';
      export { resetAuditChainFallbackForTests } from './src/accounts/audit-chain.ts';`,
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
  worker, ScheduledJobsDO, scheduledCronStateTask, scheduledJobPayloadContext, SCHEDULED_RETRY_DELAY_MS,
  SCHEDULED_RETRY_LIMIT, runScheduledDispatch, parseCronExpression, computeNextRunAt, parseScheduleSpec,
  describeSchedule, SCHEDULE_ONCE_MAX_FUTURE_DAYS, encryptHost, createCliToken, enableOtp, issueStepUpToken,
  createPasskeyRegistrationOptions, registerPasskey, createStepUpPasskeyOptions, issueStepUpTokenWithPasskey,
  generateTotpSecret, totpCode, resetAuditChainFallbackForTests,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const encryptionKey = Buffer.alloc(32, 17).toString('base64');
const hostA = '11111111-1111-4111-8111-111111111111';
const hostB = '22222222-2222-4222-8222-222222222222';
const hostPayloads: Record<string, Record<string, unknown>> = {
  [hostA]: {
    name: 'prod-web', group: 'prod', host: '10.0.0.5', port: 22, username: 'ops', authMethod: 'password',
    password: '{{SECRET_qwerty12}}', fingerprint: 'SHA256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    system: { family: 'linux', distribution: 'ubuntu', name: 'Ubuntu 22.04.4 LTS' },
    tags: ['prod', 'web'],
  },
  [hostB]: {
    name: 'prod-db', group: 'prod', host: '10.0.0.6', port: 2222, username: 'dba', authMethod: 'password',
    password: '{{SECRET_zxcvbn34}}', tags: ['prod'],
  },
};
const RUNBOOK_YAML = `name: daily-check
params:
  - name: path
    default: /tmp
steps:
  - id: df
    command: df -h {{params.path}} on {{host.name}}
`;

// ---------------------------------------------------------------- 定时计算（纯逻辑）

test('parseCronExpression：合法表达式与字段折叠', () => {
  assert.deepEqual(parseCronExpression('*/15 * * * *'), {
    minutes: [0, 15, 30, 45], hours: Array.from({ length: 24 }, (_, i) => i),
    daysOfMonth: null, months: Array.from({ length: 12 }, (_, i) => i + 1), daysOfWeek: null,
  });
  const weekly = parseCronExpression('30 9 * * 1');
  assert.deepEqual(weekly?.minutes, [30]);
  assert.deepEqual(weekly?.hours, [9]);
  assert.deepEqual(weekly?.daysOfWeek, [1]);
  // 7 视为周日（0）
  assert.deepEqual(parseCronExpression('0 0 * * 7')?.daysOfWeek, [0]);
  assert.deepEqual(parseCronExpression('0 0 1,15 * *')?.daysOfMonth, [1, 15]);
  assert.equal(parseCronExpression('60 * * * *'), null);
  assert.equal(parseCronExpression('* * * *'), null);
  assert.equal(parseCronExpression('a b c d e'), null);
  assert.equal(parseCronExpression('*/0 * * * *'), null);
  assert.equal(parseCronExpression('0 0 * * 1-8'), null);
  assert.equal(parseCronExpression(''), null);
});

test('computeNextRunAt：间隔与 cron 的下一次触发点', () => {
  const base = Date.UTC(2026, 5, 10, 8, 30, 12);
  assert.equal(computeNextRunAt({ type: 'interval', minutes: 15 }, base), base + 15 * 60_000);
  // 每天 09:30 UTC：08:30 之后当日命中
  assert.equal(
    computeNextRunAt({ type: 'cron', expr: '30 9 * * *' }, base),
    Date.UTC(2026, 5, 10, 9, 30),
  );
  // 已过 09:30 → 次日
  assert.equal(
    computeNextRunAt({ type: 'cron', expr: '30 9 * * *' }, Date.UTC(2026, 5, 10, 9, 30)),
    Date.UTC(2026, 5, 11, 9, 30),
  );
  // 每周一 09:00：2026-06-10 是周三 → 下一个周一 2026-06-15
  assert.equal(
    computeNextRunAt({ type: 'cron', expr: '0 9 * * 1' }, base),
    Date.UTC(2026, 5, 15, 9, 0),
  );
  // 星号分钟：对齐到下一分钟
  assert.equal(computeNextRunAt({ type: 'cron', expr: '* * * * *' }, base), Date.UTC(2026, 5, 10, 8, 31));
  assert.equal(computeNextRunAt({ type: 'interval', minutes: 15 }, Number.NaN), null);
});

test('parseScheduleSpec：调度参数校验', () => {
  assert.deepEqual(parseScheduleSpec({ scheduleType: 'interval', intervalMinutes: 15 }), { type: 'interval', minutes: 15 });
  assert.deepEqual(parseScheduleSpec({ scheduleType: 'cron', cron: '0 9 * * 1' }), { type: 'cron', expr: '0 9 * * 1' });
  assert.throws(() => parseScheduleSpec({ scheduleType: 'interval', intervalMinutes: 0 }), /intervalMinutes/);
  assert.throws(() => parseScheduleSpec({ scheduleType: 'interval', intervalMinutes: 1.5 }), /intervalMinutes/);
  assert.throws(() => parseScheduleSpec({ scheduleType: 'cron', cron: 'bad' }), /cron/);
  assert.throws(() => parseScheduleSpec({ scheduleType: 'weekly' }), /scheduleType/);
});

test('once 调度：未来时间校验、上限、触发点与摘要', () => {
  const now = Date.UTC(2026, 5, 10, 8, 0, 0);
  const runAt = now + 90_000;
  assert.deepEqual(parseScheduleSpec({ scheduleType: 'once', runAt }, now), { type: 'once', runAt });
  assert.throws(() => parseScheduleSpec({ scheduleType: 'once', runAt: now }, now), /未来时间/);
  assert.throws(() => parseScheduleSpec({ scheduleType: 'once', runAt: now - 1000 }, now), /未来时间/);
  assert.throws(() => parseScheduleSpec({ scheduleType: 'once', runAt: now + 1.5 }, now), /runAt/);
  assert.throws(() => parseScheduleSpec({ scheduleType: 'once', runAt: 'tomorrow' }, now), /runAt/);
  assert.throws(() => parseScheduleSpec({ scheduleType: 'once' }, now), /runAt/);
  assert.throws(
    () => parseScheduleSpec({ scheduleType: 'once', runAt: now + SCHEDULE_ONCE_MAX_FUTURE_DAYS * 86_400_000 + 1 }, now),
    /366 天/,
  );
  // 边界：恰好未来 366 天允许。
  assert.equal(
    parseScheduleSpec({ scheduleType: 'once', runAt: now + SCHEDULE_ONCE_MAX_FUTURE_DAYS * 86_400_000 }, now).type,
    'once',
  );
  const spec = { type: 'once' as const, runAt };
  assert.equal(computeNextRunAt(spec, now), runAt);
  assert.equal(computeNextRunAt(spec, runAt), null, '到点后不再有下一次触发');
  assert.equal(computeNextRunAt(spec, runAt + 1), null);
  assert.equal(describeSchedule(spec), `指定时刻 ${new Date(runAt).toISOString()}`);
});

// ---------------------------------------------------------------- 测试夹具

class FakeDOStorage {
  readonly map = new Map<string, unknown>();
  alarmValue: number | null = null;
  async get<T>(key: string): Promise<T | undefined> { return this.map.get(key) as T | undefined; }
  async put(key: string, value: unknown): Promise<void> { this.map.set(key, value); }
  async delete(key: string): Promise<boolean> { return this.map.delete(key); }
  async list<T>(options: { prefix?: string; limit?: number } = {}): Promise<Map<string, T>> {
    const result = new Map<string, T>();
    for (const [key, value] of this.map) {
      if (options.prefix && !key.startsWith(options.prefix)) continue;
      if (options.limit !== undefined && result.size >= options.limit) break;
      result.set(key, value as T);
    }
    return result;
  }
  async getAlarm(): Promise<number | null> { return this.alarmValue; }
  async setAlarm(time: number): Promise<void> { this.alarmValue = time; }
  async deleteAlarm(): Promise<void> { this.alarmValue = null; }
}

interface Fixture {
  sqlite: DatabaseSync;
  env: Env;
  insertHost(id: string, payload: Record<string, unknown>): Promise<void>;
  insertRunbook(name: string, runbook: string): Promise<string>;
  createToken(): Promise<string>;
  workerCall(method: string, pathname: string, options?: { token?: string; body?: unknown }): Promise<Response>;
  execCalls: Array<{ request: { jobId: string; hosts: Array<{ hostId: string; steps: unknown[] }> }; accountId: string }>;
  setExecFailure(message: string | null): void;
  setHostFailure(value: boolean): void;
  scheduledDo(account?: string): InstanceType<typeof ScheduledJobsDO>;
  scheduledInstances(): Map<string, InstanceType<typeof ScheduledJobsDO>>;
}

function fixture(overrides: Partial<Env> = {}): Fixture {
  resetAuditChainFallbackForTests();
  const sqlite = new DatabaseSync(':memory:');
  const migrations = readdirSync(new URL('../migrations', import.meta.url))
    .filter((name) => name.endsWith('.sql')).sort();
  for (const name of migrations) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  sqlite.prepare(`UPDATE workspace_state SET account_id = 'owner', auth_provider = 'github',
    auth_revision = 1, access_not_before = 0, access_admin_email = 'admin@example.com', github_admin_id = '123'
    WHERE id = 1`).run();
  const prepare = (sql: string) => {
    let params: any[] = [];
    const query = sqlite.prepare(sql);
    const statement: any = {
      sql,
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };

  const execCalls: Fixture['execCalls'] = [];
  let execFailure: string | null = null;
  let hostFailure = false;
  const execBatch = async (request: any, accountId: string) => {
    execCalls.push({ request, accountId });
    if (execFailure) throw new Error(execFailure);
    return {
      results: request.hosts.map((host: any) => ({
        hostId: host.hostId,
        name: host.name,
        ok: !hostFailure,
        exitCode: hostFailure ? 1 : 0,
        stdout: hostFailure ? '' : `ok:${host.hostId}`,
        stderr: hostFailure ? 'boom' : '',
        ...(hostFailure ? { error: 'Command exited with code 1' } : {}),
        durationMs: 3,
        steps: [],
        skipped: host.skipped ?? [],
      })),
      timedOut: false,
      durationMs: 3,
    };
  };

  const env: Env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-secret', GH_ADMIN_ID: '123',
    CRON_SCHEDULED_ENABLED: 'true',
    DB: {
      prepare,
      async batch(statements: any[]) {
        return Promise.all(statements.map((statement) => statement.run()));
      },
    },
    ...overrides,
  } as unknown as Env;

  const instances = new Map<string, InstanceType<typeof ScheduledJobsDO>>();
  const scheduledNamespace = {
    idFromName: (name: string) => name,
    get(id: string) {
      let instance = instances.get(String(id));
      if (!instance) {
        const storage = new FakeDOStorage();
        instance = new ScheduledJobsDO(
          { storage, getWebSockets: () => [] } as unknown as DurableObjectState,
          env, { execBatch },
        );
        (instance as any).__storage = storage;
        instances.set(String(id), instance);
      }
      return { fetch: (request: Request) => instance!.fetch(request) };
    },
  };
  (env as any).SCHEDULED_JOBS = scheduledNamespace;

  const insertHost = async (id: string, payload: Record<string, unknown>) => {
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, 'owner', await encryptHost(payload, encryptionKey, 'owner', id), Date.now());
  };
  const insertRunbook = async (name: string, runbook: string): Promise<string> => {
    const id = crypto.randomUUID();
    sqlite.prepare('INSERT INTO snippets(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, 'owner', await encryptHost({ name, command: '', runbook }, encryptionKey, 'owner', `snippet:${id}`), Date.now());
    return id;
  };
  const createToken = async (): Promise<string> => {
    const created = await createCliToken(env, {
      accountId: 'owner', username: 'administrator', authRevision: 1,
      name: 'CI Bot', actions: ['manage'], hostIds: null, expiresInDays: 30,
    });
    return created.token as string;
  };
  const workerCall = async (
    method: string, pathname: string, options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Response> => {
    const headers = new Headers(options.headers);
    if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    if (!['GET', 'HEAD'].includes(method)) headers.set('Origin', origin);
    return worker.fetch(new Request(`${origin}${pathname}`, {
      method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }), env);
  };
  return {
    sqlite, env, insertHost, insertRunbook, createToken, workerCall, execCalls,
    setExecFailure(message: string | null) { execFailure = message; },
    setHostFailure(value: boolean) { hostFailure = value; },
    scheduledDo(account = 'owner') {
      scheduledNamespace.get(scheduledNamespace.idFromName(account));
      return instances.get(account)!;
    },
    scheduledInstances: () => instances,
  };
}

function alarmStorage(instance: InstanceType<typeof ScheduledJobsDO>): FakeDOStorage {
  return (instance as any).__storage as FakeDOStorage;
}

async function runAlarm(instance: InstanceType<typeof ScheduledJobsDO>): Promise<void> {
  await instance.alarm();
}

async function insertJobRow(
  sqlite: DatabaseSync,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const id = overrides.id ?? crypto.randomUUID();
  const payloadCommand = overrides.payload_command ?? 'echo hi';
  sqlite.prepare(
    `INSERT INTO scheduled_jobs(id, account_id, name, command_name, schedule_type, interval_minutes, cron_expr, run_at,
       enabled, host_ids, encrypted_payload, concurrency, timeout_ms, task_timeout_ms, max_output_bytes,
       dangerous_confirmed, retry_count, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, 'owner',
    overrides.name ?? 'sql-job',
    overrides.command_name ?? payloadCommand,
    overrides.schedule_type ?? 'interval',
    overrides.interval_minutes ?? 15,
    overrides.cron_expr ?? null,
    overrides.run_at ?? null,
    overrides.enabled === undefined ? 1 : overrides.enabled,
    overrides.host_ids ?? JSON.stringify([hostA]),
    await encryptHost({ command: payloadCommand }, encryptionKey, 'owner', scheduledJobPayloadContext(id as string)),
    overrides.concurrency ?? 4,
    overrides.timeout_ms ?? 120000,
    overrides.task_timeout_ms ?? 30000,
    overrides.max_output_bytes ?? 65536,
    overrides.dangerous_confirmed ?? 0,
    overrides.retry_count ?? 0,
    overrides.next_run_at ?? Date.now() - 1000,
    Date.now(), Date.now(),
  );
  return id as string;
}

/** 触发一次 Cron 投递（模拟 Cron Trigger 在到期后轮询投递到调度 DO）。 */
async function triggerJob(
  instance: InstanceType<typeof ScheduledJobsDO>, jobId: string, scheduledFor?: number,
): Promise<Response> {
  return instance.fetch(new Request('https://scheduled-jobs.internal/trigger', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId, accountId: 'owner', scheduledFor: scheduledFor ?? Date.now() }),
  }));
}

async function registerOwnerPasskey(env: Env): Promise<TestAuthenticator> {
  const auth = await createEs256Authenticator();
  const rpId = new URL(origin).hostname;
  const options = await createPasskeyRegistrationOptions(env, 'owner', rpId);
  const credential = await registrationCredential(auth, options.publicKey.challenge, rpId, origin);
  await registerPasskey(env, 'owner', { name: 'Test Passkey', challengeId: options.challengeId, credential }, origin, rpId, Date.now(), 'web');
  return auth;
}

async function issueOwnerPasskeyStepUpToken(env: Env, auth: TestAuthenticator, counter: number): Promise<string> {
  const rpId = new URL(origin).hostname;
  const options = await createStepUpPasskeyOptions(env, 'owner', rpId);
  const credential = await assertionCredential(auth, options.publicKey.challenge, counter, rpId, origin);
  const issued = await issueStepUpTokenWithPasskey(env, 'owner', options.challengeId, credential, origin, rpId, Date.now(), null);
  return issued.token as string;
}

// ---------------------------------------------------------------- 路由与校验

test('创建定时任务：调度预计算、主机集固定与加密载荷', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();

  const response = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: {
      name: '每日检查', hosts: [hostA], command: 'echo {{host.name}}',
      scheduleType: 'interval', intervalMinutes: 15, concurrency: 2, timeoutMs: 5000,
      taskTimeoutMs: 2000, maxOutputBytes: 4096,
    },
  });
  assert.equal(response.status, 201);
  const created = await response.json() as { jobId: string; nextRunAt: number };
  assert.match(created.jobId, /^[0-9a-f-]{36}$/);
  const before = Date.now();
  assert.ok(created.nextRunAt >= before && created.nextRunAt <= before + 15 * 60_000 + 1000);

  const listResponse = await f.workerCall('GET', '/api/scheduled/jobs', { token });
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json() as { jobs: Array<Record<string, unknown>>; total: number };
  assert.equal(list.total, 1);
  const job = list.jobs[0]!;
  assert.equal(job.name, '每日检查');
  assert.equal(job.scheduleLabel, '每 15 分钟');
  assert.equal(job.hostCount, 1);
  assert.equal(job.enabled, true);
  assert.equal(job.dangerousConfirmed, false);

  // 明文列只保存单行摘要；加密载荷由详情接口解密回填（不经明文列）。
  const row = f.sqlite.prepare('SELECT command_name FROM scheduled_jobs WHERE id = ?').get(created.jobId) as any;
  assert.equal(row.command_name, 'echo {{host.name}}');

  const detailResponse = await f.workerCall('GET', `/api/scheduled/jobs/${created.jobId}`, { token });
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json() as any;
  assert.equal(detail.command, 'echo {{host.name}}');
  assert.deepEqual(detail.hostIds, [hostA]);
  assert.equal(detail.schedule.type, 'interval');
});

test('创建定时任务：危险命令默认拒绝、确认后放行并写审计', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();

  const refused = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: {
      name: '危险任务', hosts: [hostA], command: 'rm -rf /tmp/data',
      scheduleType: 'interval', intervalMinutes: 60,
    },
  });
  assert.equal(refused.status, 403);
  const refusedBody = await refused.json() as { code?: string; error?: string };
  assert.equal(refusedBody.code, 'dangerous_command_confirmation_required');
  assert.match(refusedBody.error ?? '', /危险命令/);
  const audits = f.sqlite.prepare("SELECT action FROM audit_log WHERE action = 'dangerous_command'").all() as any[];
  assert.equal(audits.length, 1);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM scheduled_jobs').get() as any).n, 0);

  const confirmed = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: {
      name: '危险任务', hosts: [hostA], command: 'rm -rf /tmp/data',
      scheduleType: 'interval', intervalMinutes: 60, confirmDangerous: true,
    },
  });
  assert.equal(confirmed.status, 201);
  const created = await confirmed.json() as { jobId: string };
  const row = f.sqlite.prepare('SELECT dangerous_confirmed FROM scheduled_jobs WHERE id = ?').get(created.jobId) as any;
  assert.equal(row.dangerous_confirmed, 1);
  assert.equal((f.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'dangerous_command'").get() as any).n, 2);
});

test('创建定时任务：仅启用 Passkey 时危险命令必须 step-up，confirmDangerous 不能绕过，有效 Passkey step-up 通过', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();
  const auth = await registerOwnerPasskey(f.env);

  const bypass = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: {
      name: '危险任务', hosts: [hostA], command: 'rm -rf /tmp/data',
      scheduleType: 'interval', intervalMinutes: 60, confirmDangerous: true,
    },
  });
  assert.equal(bypass.status, 403);
  assert.equal((await bypass.json() as any).code, 'step_up_required');
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM scheduled_jobs').get() as any).n, 0);
  assert.equal((f.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'dangerous_command'").get() as any).n, 1);

  const stepUpToken = await issueOwnerPasskeyStepUpToken(f.env, auth, 1);
  const confirmed = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    headers: { 'X-Step-Up-Token': stepUpToken },
    body: {
      name: '危险任务', hosts: [hostA], command: 'rm -rf /tmp/data',
      scheduleType: 'interval', intervalMinutes: 60,
    },
  });
  assert.equal(confirmed.status, 201);
  const created = await confirmed.json() as { jobId: string };
  const row = f.sqlite.prepare('SELECT dangerous_confirmed FROM scheduled_jobs WHERE id = ?').get(created.jobId) as any;
  assert.equal(row.dangerous_confirmed, 1);
  assert.equal((f.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'dangerous_command'").get() as any).n, 2);
});

test('创建定时任务：启用 TOTP 时危险命令要求 step-up，有效 TOTP step-up 通过', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();
  const base = Date.now() - 120_000;
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, base), base, 'web');

  const missing = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: {
      name: '危险任务', hosts: [hostA], command: 'shutdown -h now',
      scheduleType: 'interval', intervalMinutes: 60, confirmDangerous: true,
    },
  });
  assert.equal(missing.status, 403);
  assert.equal((await missing.json() as any).code, 'step_up_required');
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM scheduled_jobs').get() as any).n, 0);

  const issueAt = base + 30_000;
  const { token: stepUpToken } = await issueStepUpToken(f.env, 'owner', await totpCode(secret, issueAt), issueAt, null);
  const confirmed = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    headers: { 'X-Step-Up-Token': stepUpToken },
    body: {
      name: '危险任务', hosts: [hostA], command: 'shutdown -h now',
      scheduleType: 'interval', intervalMinutes: 60,
    },
  });
  assert.equal(confirmed.status, 201);
});

test('创建定时任务：调度与来源校验分支', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();

  const invalidInterval = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: 'x', hosts: [hostA], command: 'echo hi', scheduleType: 'interval', intervalMinutes: 0 },
  });
  assert.equal(invalidInterval.status, 400);

  const invalidCron = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: 'x', hosts: [hostA], command: 'echo hi', scheduleType: 'cron', cron: 'bad expr' },
  });
  assert.equal(invalidCron.status, 400);

  const inlineRunbook = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: 'x', hosts: [hostA], command: 'echo hi', runbookId: crypto.randomUUID(), scheduleType: 'interval', intervalMinutes: 10 },
  });
  assert.equal(inlineRunbook.status, 400);

  const unknownRunbook = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: 'x', hosts: [hostA], runbookId: crypto.randomUUID(), scheduleType: 'interval', intervalMinutes: 10 },
  });
  assert.equal(unknownRunbook.status, 404);

  const missingHosts = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: 'x', hosts: ['99999999-9999-4999-8999-999999999999'], command: 'echo hi', scheduleType: 'interval', intervalMinutes: 10 },
  });
  assert.equal(missingHosts.status, 404);
});

test('编辑/启停/删除：next_run_at 重算与 cron_state 清理', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();
  const created = await (await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: '旧名字', hosts: [hostA], command: 'echo hi', scheduleType: 'interval', intervalMinutes: 60 },
  })).json() as { jobId: string };

  const updated = await f.workerCall('PUT', `/api/scheduled/jobs/${created.jobId}`, {
    token,
    body: { name: '新名字', scheduleType: 'cron', cron: '0 9 * * 1' },
  });
  assert.equal(updated.status, 200);
  const row = f.sqlite.prepare('SELECT name, cron_expr, schedule_type, next_run_at, retry_count FROM scheduled_jobs WHERE id = ?').get(created.jobId) as any;
  assert.equal(row.name, '新名字');
  assert.equal(row.cron_expr, '0 9 * * 1');
  assert.equal(row.retry_count, 0);

  // 启停：停用后 next_run_at 置空、due 查询不再命中；重新启用时重算。
  const toggled = await f.workerCall('POST', `/api/scheduled/jobs/${created.jobId}/toggle`, {
    token, body: { enabled: false },
  });
  assert.equal(toggled.status, 200);
  const disabled = f.sqlite.prepare('SELECT enabled, next_run_at FROM scheduled_jobs WHERE id = ?').get(created.jobId) as any;
  assert.equal(disabled.enabled, 0);
  assert.equal(disabled.next_run_at, null);
  const due = f.sqlite.prepare(
    'SELECT id FROM scheduled_jobs WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?',
  ).all(Date.now() + 3_600_000) as any[];
  assert.equal(due.length, 0);

  const reEnabled = await f.workerCall('POST', `/api/scheduled/jobs/${created.jobId}/toggle`, {
    token, body: { enabled: true },
  });
  assert.equal(reEnabled.status, 200);
  const enabledRow = f.sqlite.prepare('SELECT enabled, next_run_at FROM scheduled_jobs WHERE id = ?').get(created.jobId) as any;
  assert.equal(enabledRow.enabled, 1);
  assert.ok(enabledRow.next_run_at > Date.now());

  // 删除时清理 cron_state（先插入一行状态）。
  f.sqlite.prepare('INSERT INTO cron_state(task, last_run_at, last_status, last_summary) VALUES (?, ?, ?, ?)')
    .run(scheduledCronStateTask(created.jobId), Date.now(), 'ok', '{}');
  const deleted = await f.workerCall('DELETE', `/api/scheduled/jobs/${created.jobId}`, { token });
  assert.equal(deleted.status, 200);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM scheduled_jobs').get() as any).n, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM cron_state WHERE task = ?')
    .get(scheduledCronStateTask(created.jobId)) as any).n, 0);
});

// ---------------------------------------------------------------- 调度 DO alarm

test('调度 DO alarm：到期认领执行、审计与 C2 历史落库、cron_state 记录', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  await f.insertHost(hostB, hostPayloads[hostB]!);
  const token = await f.createToken();
  const created = await (await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: '每 15 分钟巡检', hosts: [hostA, hostB], command: 'echo {{host.name}}', scheduleType: 'interval', intervalMinutes: 15 },
  })).json() as { jobId: string; nextRunAt: number };

  const instance = f.scheduledDo();
  const storage = alarmStorage(instance);
  // Cron 派发进入 DO：登记待运行请求并安排 alarm（scheduledFor 对齐到期点）。
  const triggerResponse = await triggerJob(instance, created.jobId, created.nextRunAt + 1000);
  assert.equal(triggerResponse.status, 200);
  assert.equal(storage.map.size, 1);
  assert.ok(storage.alarmValue !== null);

  await runAlarm(instance);
  assert.equal(storage.map.size, 0, '运行完成后清空待处理请求');
  assert.equal(f.execCalls.length, 1);
  assert.equal(f.execCalls[0]!.accountId, 'owner');
  assert.equal(f.execCalls[0]!.request.hosts.length, 2);

  const row = f.sqlite.prepare(
    'SELECT last_status, last_job_id, next_run_at, retry_count FROM scheduled_jobs WHERE id = ?',
  ).get(created.jobId) as any;
  assert.equal(row.last_status, 'ok');
  assert.match(row.last_job_id, /^[0-9a-f-]{36}$/);
  assert.equal(row.retry_count, 0);
  // next_run_at 已被认领推进约 15 分钟。
  assert.ok(row.next_run_at > Date.now() + 14 * 60_000);

  // C2 结果表：任务摘要 + 每主机行。
  const batchJob = f.sqlite.prepare('SELECT source, command_name, host_count, ok_count, scheduled_job_id FROM batch_jobs WHERE id = ?')
    .get(row.last_job_id) as any;
  assert.equal(batchJob.source, 'command');
  assert.equal(batchJob.host_count, 2);
  assert.equal(batchJob.ok_count, 2);
  assert.equal(batchJob.scheduled_job_id, created.jobId, '定时运行写入任务来源 ID');
  const hostRows = f.sqlite.prepare('SELECT host_id, ok FROM batch_job_hosts WHERE job_id = ? ORDER BY rowid')
    .all(row.last_job_id) as any[];
  assert.deepEqual(hostRows.map((r: any) => r.host_id), [hostA, hostB]);

  // 聚合审计（来源 scheduled）与 cron_state 状态行。
  const auditActions = f.sqlite.prepare(
    "SELECT action, source FROM audit_log WHERE source = 'scheduled' ORDER BY rowid",
  ).all() as any[];
  assert.deepEqual(auditActions.map((r: any) => r.action), ['batch.exec', 'batch.exec.host_ok', 'batch.exec.host_ok']);
  assert.ok(auditActions.every((r: any) => r.source === 'scheduled'));
  // 定时批量审计同样上链：与任务创建等单条审计连续，verify 通过。
  const chainedAudit = f.sqlite.prepare(
    'SELECT seq, prev_hash, hash, key_id, action FROM audit_log ORDER BY seq ASC',
  ).all() as any[];
  assert.ok(chainedAudit.length >= 4);
  assert.equal(chainedAudit[0].seq, 1);
  assert.equal(chainedAudit[0].prev_hash, '0'.repeat(64));
  chainedAudit.forEach((row: any, index: number) => {
    assert.equal(row.seq, index + 1);
    assert.ok(typeof row.hash === 'string' && row.hash.length > 0);
    assert.ok(typeof row.key_id === 'string' && row.key_id.length > 0);
    if (index > 0) assert.equal(row.prev_hash, chainedAudit[index - 1].hash);
  });
  assert.equal(chainedAudit.filter((row: any) => row.action === 'batch.exec').length, 1);
  const verifyResponse = await f.workerCall('GET', '/api/audit/verify', { token });
  assert.equal(verifyResponse.status, 200);
  const verification = await verifyResponse.json() as any;
  assert.equal(verification.valid, true);
  assert.equal(verification.needsAttention, false);
  assert.equal(verification.legacy, 0);
  assert.equal(verification.checked, chainedAudit.length);
  const state = f.sqlite.prepare('SELECT last_status, last_summary FROM cron_state WHERE task = ?')
    .get(scheduledCronStateTask(created.jobId)) as any;
  assert.equal(state.last_status, 'ok');
  const summary = JSON.parse(state.last_summary) as Record<string, number>;
  assert.equal(summary.total, 2);
  assert.equal(summary.ok, 2);

  // 批量历史 API 能读到该结果（跨能力复用）。
  const history = await f.workerCall('GET', '/api/batch/history?limit=5', { token });
  const page = await history.json() as { jobs: Array<{ jobId: string; source: string }> };
  assert.ok(page.jobs.some((entry) => entry.jobId === row.last_job_id));
});

test('调度 DO alarm：危险命令未确认默认拒绝并写审计', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();
  const created = await (await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: '危险定时', hosts: [hostA], command: 'rm -rf /tmp/x', scheduleType: 'interval', intervalMinutes: 60, confirmDangerous: true },
  })).json() as { jobId: string; nextRunAt: number };
  // 模拟「创建时未确认」的行（直接 SQL 改回未确认）。
  f.sqlite.prepare('UPDATE scheduled_jobs SET dangerous_confirmed = 0 WHERE id = ?').run(created.jobId);

  const instance = f.scheduledDo();
  await triggerJob(instance, created.jobId, created.nextRunAt + 1000);
  await runAlarm(instance);

  const row = f.sqlite.prepare('SELECT last_status, last_error, last_job_id, next_run_at FROM scheduled_jobs WHERE id = ?')
    .get(created.jobId) as any;
  assert.equal(row.last_status, 'refused');
  assert.match(row.last_error ?? '', /危险命令未确认/);
  assert.equal(row.last_job_id, null);
  // 拒绝是终态：不重试，next_run_at 保持在认领值（60 分钟后）。
  assert.ok(row.next_run_at > Date.now() + 55 * 60_000);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM batch_jobs').get() as any).n, 0);
  const audit = f.sqlite.prepare("SELECT action, target_type FROM audit_log WHERE action = 'dangerous_command' ORDER BY rowid DESC")
    .get() as any;
  assert.equal(audit.target_type, 'scheduled');
  const state = f.sqlite.prepare('SELECT last_status FROM cron_state WHERE task = ?')
    .get(scheduledCronStateTask(created.jobId)) as any;
  assert.equal(state.last_status, 'refused');
});

test('调度 DO alarm：失败重试受上限约束并在耗尽后等待下一次计划触发', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();
  const created = await (await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: '会失败的任务', hosts: [hostA], command: 'echo hi', scheduleType: 'interval', intervalMinutes: 10 },
  })).json() as { jobId: string };
  const instance = f.scheduledDo();
  const nextRunOf = async (): Promise<number> => {
    const row = f.sqlite.prepare('SELECT next_run_at FROM scheduled_jobs WHERE id = ?').get(created.jobId) as any;
    return Number(row.next_run_at);
  };
  // Cron Trigger 在到期后轮询：scheduledFor 对齐当前 next_run_at。
  const trigger = async (): Promise<number> => {
    const scheduledFor = (await nextRunOf()) + 1000;
    await triggerJob(instance, created.jobId, scheduledFor);
    return scheduledFor;
  };

  f.setExecFailure('批量执行服务暂时不可用');
  const firstScheduledFor = await trigger();
  await runAlarm(instance);
  const afterFirst = f.sqlite.prepare('SELECT last_status, retry_count, next_run_at FROM scheduled_jobs WHERE id = ?')
    .get(created.jobId) as any;
  assert.equal(afterFirst.last_status, 'failed');
  assert.equal(afterFirst.retry_count, 1);
  assert.ok(afterFirst.next_run_at >= firstScheduledFor + SCHEDULED_RETRY_DELAY_MS - 2000);
  assert.ok(afterFirst.next_run_at <= firstScheduledFor + SCHEDULED_RETRY_DELAY_MS + 5000);

  // 第二次失败：retry_count = 2（仍 ≤ SCHEDULED_RETRY_LIMIT），继续 +120s 重试。
  const secondScheduledFor = await trigger();
  await runAlarm(instance);
  const second = f.sqlite.prepare('SELECT retry_count, next_run_at FROM scheduled_jobs WHERE id = ?')
    .get(created.jobId) as any;
  assert.equal(second.retry_count, 2);
  assert.ok(second.next_run_at >= secondScheduledFor + SCHEDULED_RETRY_DELAY_MS - 2000);
  assert.ok(second.next_run_at <= secondScheduledFor + SCHEDULED_RETRY_DELAY_MS + 5000);

  // 第三次失败：重试耗尽，回退到下一次计划触发点（间隔 10 分钟），不再 +120s。
  const thirdScheduledFor = await trigger();
  await runAlarm(instance);
  const third = f.sqlite.prepare('SELECT retry_count, next_run_at, last_status FROM scheduled_jobs WHERE id = ?')
    .get(created.jobId) as any;
  assert.equal(third.retry_count, 0, '重试耗尽后计数清零，等待下一次计划触发');
  assert.ok(third.next_run_at >= thirdScheduledFor + 10 * 60_000 - 2000, '耗尽后回退到下一次计划触发点');
  assert.ok(third.next_run_at <= thirdScheduledFor + 10 * 60_000 + 5000);

  // 恢复执行后计数复位、状态转 ok。
  f.setExecFailure(null);
  await trigger();
  await runAlarm(instance);
  const recovered = f.sqlite.prepare('SELECT last_status, retry_count FROM scheduled_jobs WHERE id = ?')
    .get(created.jobId) as any;
  assert.equal(recovered.last_status, 'ok');
  assert.equal(recovered.retry_count, 0);
  const state = f.sqlite.prepare('SELECT last_status, last_summary FROM cron_state WHERE task = ?')
    .get(scheduledCronStateTask(created.jobId)) as any;
  assert.equal(state.last_status, 'ok');
  assert.equal(JSON.parse(state.last_summary).total, 1);
});

test('调度 DO alarm：停用任务与重复派发的幂等认领', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const jobId = await insertJobRow(f.sqlite, { enabled: 0, next_run_at: Date.now() - 1000 });
  const instance = f.scheduledDo();
  await triggerJob(instance, jobId);
  await runAlarm(instance);
  assert.equal(f.execCalls.length, 0, '停用任务不执行');

  // 未到期任务不会被认领执行。
  const futureJob = await insertJobRow(f.sqlite, { next_run_at: Date.now() + 3_600_000, name: 'future' });
  await triggerJob(instance, futureJob);
  await runAlarm(instance);
  assert.equal(f.execCalls.length, 0, '未到期任务跳过');

  // 已删除任务：清理孤儿 cron_state 并丢弃请求。
  const ghost = await insertJobRow(f.sqlite, { next_run_at: Date.now() - 1000, name: 'ghost' });
  f.sqlite.prepare('DELETE FROM scheduled_jobs WHERE id = ?').run(ghost);
  f.sqlite.prepare('INSERT INTO cron_state(task, last_run_at, last_status) VALUES (?, ?, ?)')
    .run(scheduledCronStateTask(ghost), Date.now(), 'ok');
  await triggerJob(instance, ghost);
  await runAlarm(instance);
  assert.equal(f.execCalls.length, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM cron_state WHERE task = ?')
    .get(scheduledCronStateTask(ghost)) as any).n, 0);
});

test('调度 DO：Runbook 来源与手动立即执行（force 绕过 due 判定）', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const runbookId = await f.insertRunbook('磁盘巡检', RUNBOOK_YAML);
  const token = await f.createToken();
  const created = await (await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: {
      name: 'Runbook 定时', hosts: [hostA], runbookId,
      scheduleType: 'cron', cron: '0 9 * * 1', params: { path: '/var' },
    },
  })).json() as { jobId: string };

  // 未到期（下一次是周一 09:00）也能手动立即执行。
  const runResponse = await f.workerCall('POST', `/api/scheduled/jobs/${created.jobId}/run`, { token, body: {} });
  assert.equal(runResponse.status, 200);
  const summary = await runResponse.json() as { status: string; total?: number; ok?: number; runJobId?: string };
  assert.equal(summary.status, 'ok');
  assert.equal(summary.total, 1);
  assert.equal(summary.ok, 1);
  const batchJob = f.sqlite.prepare('SELECT source, command_name, scheduled_job_id FROM batch_jobs WHERE id = ?')
    .get(summary.runJobId) as any;
  assert.equal(batchJob.source, 'runbookId');
  // S7：批量历史 command_name 落库为 v2 密文信封，不再明文保存。
  assert.match(batchJob.command_name, /^v2\./);
  assert.equal(batchJob.command_name.includes('磁盘巡检'), false);
  // 定时任务的手动立即执行同样计入任务级运行历史（scheduled_job_id = 任务 ID）。
  assert.equal(batchJob.scheduled_job_id, created.jobId);
  const audit = f.sqlite.prepare("SELECT action FROM audit_log WHERE action = 'batch.exec'").all() as any[];
  assert.equal(audit.length, 1);
});

test('调度 DO：全部主机失效时标记失败且不调用执行内核', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();
  const created = await (await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: '主机失效', hosts: [hostA], command: 'echo hi', scheduleType: 'interval', intervalMinutes: 30 },
  })).json() as { jobId: string };
  f.sqlite.prepare('DELETE FROM hosts WHERE id = ?').run(hostA);
  const instance = f.scheduledDo();
  await triggerJob(instance, created.jobId, created.nextRunAt + 1000);
  await runAlarm(instance);
  assert.equal(f.execCalls.length, 0);
  const row = f.sqlite.prepare('SELECT last_status, last_error, retry_count FROM scheduled_jobs WHERE id = ?')
    .get(created.jobId) as any;
  assert.equal(row.last_status, 'failed');
  assert.match(row.last_error ?? '', /没有可用主机/);
  assert.equal(row.retry_count, 1, '主机失效按失败重试处理');
});

// ---------------------------------------------------------------- Cron 派发

test('Cron 派发：开关、配额与轮次状态写入', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const dueJob = await insertJobRow(f.sqlite, { next_run_at: Date.now() - 1000 });
  const futureJob = await insertJobRow(f.sqlite, { next_run_at: Date.now() + 3_600_000, name: 'future' });
  const disabledJob = await insertJobRow(f.sqlite, { enabled: 0, next_run_at: Date.now() - 1000, name: 'off' });

  // 关闭开关：不读 D1、不投递（调度 DO 实例不会被创建）。
  const offEnv = { ...f.env, CRON_SCHEDULED_ENABLED: 'false' } as Env;
  const off = await runScheduledDispatch(offEnv, { now: Date.now() });
  assert.equal(off.enabled, false);
  assert.equal(off.skipped, true);
  assert.equal(off.dispatched, 0);
  assert.equal(f.scheduledInstances().size, 0);

  const result = await runScheduledDispatch(f.env, { now: Date.now() });
  assert.equal(result.due, 1);
  assert.equal(result.dispatched, 1);
  assert.equal(result.accepted, 1);
  assert.equal(result.failed, 0);
  const instance = f.scheduledDo();
  const storage = alarmStorage(instance);
  assert.equal(storage.map.size, 1, '到期任务已投递到调度 DO');
  assert.ok(storage.map.has(`run:${dueJob}`));
  assert.ok(!storage.map.has(`run:${futureJob}`));
  assert.ok(!storage.map.has(`run:${disabledJob}`));
  const state = f.sqlite.prepare("SELECT last_status, last_summary FROM cron_state WHERE task = 'scheduled_exec'").get() as any;
  assert.equal(state.last_status, 'ok');
  assert.equal(JSON.parse(state.last_summary).due, 1);

  // 配额上限：只投递按 next_run_at 排序的前 2 条到期任务。
  f.sqlite.prepare('DELETE FROM cron_state WHERE task = ?').run('scheduled_exec');
  const extraA = await insertJobRow(f.sqlite, { next_run_at: Date.now() - 2000, name: 'extra-a' });
  const extraB = await insertJobRow(f.sqlite, { next_run_at: Date.now() - 3000, name: 'extra-b' });
  const quotaEnv = { ...f.env, CRON_SCHEDULED_MAX_DISPATCH: '2' } as Env;
  const limited = await runScheduledDispatch(quotaEnv, { now: Date.now() });
  assert.equal(limited.due, 2);
  assert.equal(limited.dispatched, 2);
  assert.ok(storage.map.has(`run:${extraA}`) && storage.map.has(`run:${extraB}`), '配额内任务全部投递');
  assert.equal(storage.map.size, 3, '上一轮的 dueJob 请求仍在待处理队列中');
  const quotaState = f.sqlite.prepare("SELECT last_summary FROM cron_state WHERE task = 'scheduled_exec'").get() as any;
  assert.equal(JSON.parse(quotaState.last_summary).dispatched, 2);
});

test('Cron 派发：单个任务投递失败不影响其余任务并记录失败状态', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  await insertJobRow(f.sqlite, { next_run_at: Date.now() - 1000, name: 'ok-job' });
  await insertJobRow(f.sqlite, { next_run_at: Date.now() - 1000, name: 'bad-job', host_ids: JSON.stringify([hostB]) });
  // 第一次 trigger 抛错（DO 临时不可用），第二次走真实 DO：失败不阻塞其余任务。
  const failingEnv = { ...f.env } as Env;
  let calls = 0;
  (failingEnv as any).SCHEDULED_JOBS = {
    idFromName: (name: string) => name,
    get() {
      calls++;
      if (calls === 1) throw new Error('do unavailable');
      return f.env.SCHEDULED_JOBS!.get(f.env.SCHEDULED_JOBS!.idFromName('owner'));
    },
  };
  const result = await runScheduledDispatch(failingEnv, { now: Date.now() });
  assert.equal(result.due, 2);
  assert.equal(result.dispatched, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.errors.length, 1);
  const state = f.sqlite.prepare("SELECT last_status FROM cron_state WHERE task = 'scheduled_exec'").get() as any;
  assert.equal(state.last_status, 'failed');
});

test('Worker scheduled handler：5 分钟触发器派发定时任务，每小时触发器不影响其状态', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  await insertJobRow(f.sqlite, { next_run_at: Date.now() - 1000, name: 'cron-worker-job' });
  await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now() }, f.env);
  const storage = alarmStorage(f.scheduledDo());
  assert.equal(storage.map.size, 1);
  assert.ok([...storage.map.keys()][0]!.startsWith('run:'));

  // 每小时触发器仍走 N-1 巡检路径；巡检未启用（CRON_ENABLED=false）时跳过全部任务
  // 且不写 cron_state，也不触碰定时任务派发（C5 备份任务并存：未绑定时同样跳过）。
  await worker.scheduled({ cron: '0 * * * *', scheduledTime: Date.now() }, f.env);
  const hourlyState = f.sqlite.prepare(
    "SELECT task FROM cron_state WHERE task IN ('offline','cert','anomaly','cleanup','backup')",
  ).all() as any[];
  assert.equal(hourlyState.length, 0);
  assert.equal(storage.map.size, 1);
});

test('手动执行与账号隔离', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();
  const created = await (await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: '手工任务', hosts: [hostA], command: 'echo hi', scheduleType: 'interval', intervalMinutes: 15 },
  })).json() as { jobId: string };
  // 手动执行走真实调度 DO（force，无需到期）。
  const runResponse = await f.workerCall('POST', `/api/scheduled/jobs/${created.jobId}/run`, { token, body: {} });
  assert.equal(runResponse.status, 200);
  assert.equal(((await runResponse.json()) as { status: string }).status, 'ok');

  // 其他账号的任务不可见（账号隔离）。
  const otherId = await insertJobRow(f.sqlite, { id: crypto.randomUUID(), name: '别人家的任务' });
  f.sqlite.prepare('UPDATE scheduled_jobs SET account_id = ? WHERE id = ?').run('someone-else', otherId);
  const detail = await f.workerCall('GET', `/api/scheduled/jobs/${otherId}`, { token });
  assert.equal(detail.status, 404);
});

// ---------------------------------------------------------------- Q4：一次性 once 调度

test('once 调度：创建校验、到点只执行一次并自动停用、重复投递幂等', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();

  const past = await f.workerCall('POST', '/api/scheduled/jobs', {
    token, body: { name: '过去时刻', hosts: [hostA], command: 'echo hi', scheduleType: 'once', runAt: Date.now() - 1000 },
  });
  assert.equal(past.status, 400);
  const tooFar = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: {
      name: '太远', hosts: [hostA], command: 'echo hi', scheduleType: 'once',
      runAt: Date.now() + (SCHEDULE_ONCE_MAX_FUTURE_DAYS + 1) * 86_400_000,
    },
  });
  assert.equal(tooFar.status, 400);
  assert.match((await tooFar.json() as { error: string }).error, /366 天/);

  const runAt = Date.now() + 90_000;
  const createdResponse = await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: '一次性任务', hosts: [hostA], command: 'echo hi', scheduleType: 'once', runAt },
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json() as { jobId: string; nextRunAt: number };
  assert.equal(created.nextRunAt, runAt);
  const stored = f.sqlite.prepare('SELECT schedule_type, run_at, next_run_at, enabled FROM scheduled_jobs WHERE id = ?')
    .get(created.jobId) as any;
  assert.equal(stored.schedule_type, 'once');
  assert.equal(stored.run_at, runAt);
  assert.equal(stored.next_run_at, runAt);
  assert.equal(stored.enabled, 1);

  const list = await (await f.workerCall('GET', '/api/scheduled/jobs', { token })).json() as any;
  assert.equal(list.jobs[0].schedule.type, 'once');
  assert.equal(list.jobs[0].schedule.runAt, runAt);
  assert.match(list.jobs[0].scheduleLabel, /指定时刻/);
  const detail = await (await f.workerCall('GET', `/api/scheduled/jobs/${created.jobId}`, { token })).json() as any;
  assert.equal(detail.schedule.type, 'once');
  assert.equal(detail.schedule.runAt, runAt);

  const instance = f.scheduledDo();
  // 未到点：Cron 投递不会认领。
  await triggerJob(instance, created.jobId, runAt - 1000);
  await runAlarm(instance);
  assert.equal(f.execCalls.length, 0, '未到点不执行');
  const untouched = f.sqlite.prepare('SELECT enabled, next_run_at FROM scheduled_jobs WHERE id = ?').get(created.jobId) as any;
  assert.equal(untouched.enabled, 1);
  assert.equal(untouched.next_run_at, runAt);

  // 到点：重复投递（入队去重 + 执行后再次投递）只执行一次。
  await triggerJob(instance, created.jobId, runAt + 1000);
  await triggerJob(instance, created.jobId, runAt + 1000);
  await runAlarm(instance);
  assert.equal(f.execCalls.length, 1);
  const after = f.sqlite.prepare(
    'SELECT last_status, last_job_id, enabled, next_run_at, retry_count FROM scheduled_jobs WHERE id = ?',
  ).get(created.jobId) as any;
  assert.equal(after.last_status, 'ok');
  assert.equal(after.enabled, 0, '成功后自动停用');
  assert.equal(after.next_run_at, null);
  assert.equal(after.retry_count, 0);
  const batchJob = f.sqlite.prepare('SELECT scheduled_job_id FROM batch_jobs WHERE id = ?').get(after.last_job_id) as any;
  assert.equal(batchJob.scheduled_job_id, created.jobId);

  await triggerJob(instance, created.jobId, runAt + 2000);
  await runAlarm(instance);
  assert.equal(f.execCalls.length, 1, '重复投递不重复执行');

  // 已过执行时刻的 once 不允许重新启用。
  const reenable = await f.workerCall('POST', `/api/scheduled/jobs/${created.jobId}/toggle`, {
    token, body: { enabled: true },
  });
  assert.equal(reenable.status, 400);
  assert.match((await reenable.json() as { error: string }).error, /一次性任务已过执行时刻/);
});

test('once 调度：失败重试 120s×2 耗尽后自动停用且不再重试', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();
  const runAt = Date.now() + 90_000;
  const created = await (await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: '失败的一次性任务', hosts: [hostA], command: 'echo hi', scheduleType: 'once', runAt },
  })).json() as { jobId: string; nextRunAt: number };
  const instance = f.scheduledDo();
  f.setExecFailure('批量执行服务暂时不可用');
  const triggerAt = async (scheduledFor: number): Promise<void> => {
    await triggerJob(instance, created.jobId, scheduledFor);
    await runAlarm(instance);
  };

  const firstAt = created.nextRunAt + 1000;
  await triggerAt(firstAt);
  const first = f.sqlite.prepare(
    'SELECT last_status, retry_count, enabled, next_run_at FROM scheduled_jobs WHERE id = ?',
  ).get(created.jobId) as any;
  assert.equal(first.last_status, 'failed');
  assert.equal(first.retry_count, 1);
  assert.equal(first.enabled, 1, '重试窗口内保持启用');
  assert.ok(first.next_run_at >= firstAt + SCHEDULED_RETRY_DELAY_MS - 2000);
  assert.ok(first.next_run_at <= firstAt + SCHEDULED_RETRY_DELAY_MS + 5000);

  const secondAt = Number(first.next_run_at) + 1000;
  await triggerAt(secondAt);
  const second = f.sqlite.prepare(
    'SELECT retry_count, enabled, next_run_at FROM scheduled_jobs WHERE id = ?',
  ).get(created.jobId) as any;
  assert.equal(second.retry_count, 2);
  assert.equal(second.enabled, 1);
  assert.ok(second.next_run_at >= secondAt + SCHEDULED_RETRY_DELAY_MS - 2000);
  assert.ok(second.next_run_at <= secondAt + SCHEDULED_RETRY_DELAY_MS + 5000);

  const thirdAt = Number(second.next_run_at) + 1000;
  await triggerAt(thirdAt);
  const third = f.sqlite.prepare(
    'SELECT retry_count, enabled, next_run_at, last_status FROM scheduled_jobs WHERE id = ?',
  ).get(created.jobId) as any;
  assert.equal(third.last_status, 'failed');
  assert.equal(third.retry_count, 0, '重试耗尽后计数清零');
  assert.equal(third.enabled, 0, '重试耗尽后自动停用');
  assert.equal(third.next_run_at, null);
  assert.equal(f.execCalls.length, 3);

  await triggerAt(thirdAt + 1000);
  assert.equal(f.execCalls.length, 3, '停用后不再重试');
});

test('once 调度：拒绝终态自动停用；手动 force 不消耗重试预算且保留未到点计划', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();
  const runAt = Date.now() + 3_600_000;
  const created = await (await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: {
      name: '一次性危险任务', hosts: [hostA], command: 'rm -rf /tmp/once', scheduleType: 'once', runAt,
      confirmDangerous: true,
    },
  })).json() as { jobId: string };

  // 未到点手动执行：成功且保留原定执行时刻与启用状态。
  const runOk = await f.workerCall('POST', `/api/scheduled/jobs/${created.jobId}/run`, { token, body: {} });
  assert.equal(runOk.status, 200);
  const okSummary = await runOk.json() as { status: string; runJobId: string };
  assert.equal(okSummary.status, 'ok');
  let row = f.sqlite.prepare('SELECT enabled, next_run_at, retry_count FROM scheduled_jobs WHERE id = ?')
    .get(created.jobId) as any;
  assert.equal(row.enabled, 1);
  assert.equal(row.next_run_at, runAt);
  assert.equal(row.retry_count, 0);
  const manualJob = f.sqlite.prepare('SELECT scheduled_job_id FROM batch_jobs WHERE id = ?').get(okSummary.runJobId) as any;
  assert.equal(manualJob.scheduled_job_id, created.jobId, '手动立即执行计入任务运行历史');

  // 未到点手动执行失败：不消耗重试预算、不改变 next_run_at。
  f.setExecFailure('批量执行服务暂时不可用');
  const runFailed = await f.workerCall('POST', `/api/scheduled/jobs/${created.jobId}/run`, { token, body: {} });
  assert.equal(runFailed.status, 200);
  assert.equal(((await runFailed.json()) as { status: string }).status, 'failed');
  row = f.sqlite.prepare('SELECT enabled, next_run_at, retry_count FROM scheduled_jobs WHERE id = ?')
    .get(created.jobId) as any;
  assert.equal(row.enabled, 1);
  assert.equal(row.next_run_at, runAt);
  assert.equal(row.retry_count, 0);
  f.setExecFailure(null);

  // 到点执行时危险命令未确认：refused 终态并自动停用。
  f.sqlite.prepare('UPDATE scheduled_jobs SET dangerous_confirmed = 0 WHERE id = ?').run(created.jobId);
  const instance = f.scheduledDo();
  await triggerJob(instance, created.jobId, runAt + 1000);
  await runAlarm(instance);
  row = f.sqlite.prepare('SELECT last_status, enabled, next_run_at, retry_count FROM scheduled_jobs WHERE id = ?')
    .get(created.jobId) as any;
  assert.equal(row.last_status, 'refused');
  assert.equal(row.enabled, 0, '拒绝终态自动停用');
  assert.equal(row.next_run_at, null);
  assert.equal(row.retry_count, 0);

  // 到点后的手动执行视为消费该一次性计划并停用。
  const runAt2 = Date.now() + 90_000;
  const second = await (await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: { name: '到点手动执行', hosts: [hostA], command: 'echo hi', scheduleType: 'once', runAt: runAt2 },
  })).json() as { jobId: string };
  const response = await instance.fetch(new Request('https://scheduled-jobs.internal/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId: second.jobId, accountId: 'owner', scheduledFor: runAt2 + 1000, force: true }),
  }));
  assert.equal(((await response.json()) as { status: string }).status, 'ok');
  const afterDue = f.sqlite.prepare('SELECT enabled, next_run_at FROM scheduled_jobs WHERE id = ?')
    .get(second.jobId) as any;
  assert.equal(afterDue.enabled, 0);
  assert.equal(afterDue.next_run_at, null);
});

test('定时任务详情：近 10 次运行（ok/failed/refused）与 7 天成功率', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();
  const created = await (await f.workerCall('POST', '/api/scheduled/jobs', {
    token,
    body: {
      name: '运行历史任务', hosts: [hostA], command: 'rm -rf /tmp/stats', scheduleType: 'interval',
      intervalMinutes: 15, confirmDangerous: true,
    },
  })).json() as { jobId: string; nextRunAt: number };
  const instance = f.scheduledDo();
  const nextRunOf = async (): Promise<number> => Number((f.sqlite.prepare(
    'SELECT next_run_at FROM scheduled_jobs WHERE id = ?',
  ).get(created.jobId) as any).next_run_at);

  // 第 1 次：成功。
  await triggerJob(instance, created.jobId, created.nextRunAt + 1000);
  await runAlarm(instance);
  // 第 2 次：主机执行失败（产生 failed 状态的 batch_jobs 行并进入重试窗口）。
  f.setHostFailure(true);
  const secondAt = (await nextRunOf()) + 1000;
  await triggerJob(instance, created.jobId, secondAt);
  await runAlarm(instance);
  f.setHostFailure(false);
  // 第 3 次：危险命令未确认 → refused 终态（不产生 batch_jobs 行）。
  f.sqlite.prepare('UPDATE scheduled_jobs SET dangerous_confirmed = 0 WHERE id = ?').run(created.jobId);
  const thirdAt = (await nextRunOf()) + 1000;
  await triggerJob(instance, created.jobId, thirdAt);
  await runAlarm(instance);

  const detail = await (await f.workerCall('GET', `/api/scheduled/jobs/${created.jobId}`, { token })).json() as any;
  assert.deepEqual(detail.recentRuns.map((run: any) => run.status), ['refused', 'failed', 'ok']);
  assert.equal(detail.recentRuns[0].jobId, null);
  assert.match(detail.recentRuns[0].error ?? '', /危险命令未确认/);
  assert.equal(detail.recentRuns[1].total, 1);
  assert.equal(detail.recentRuns[1].failed, 1);
  assert.equal(detail.recentRuns[2].ok, 1);
  assert.deepEqual(detail.stats7d, { ok: 1, failed: 1, refused: 1, total: 3, successRate: 50 });
  assert.equal(detail.recentRuns.length <= 10, true);
});

test('C7 定时批量通知：事件路由命中 UI 渠道时替换环境变量 Webhook，未命中回退 CRON_WEBHOOK_URL', async (context) => {
  const f = fixture({ CRON_WEBHOOK_URL: 'https://env.example.com/scheduled', CRON_WEBHOOK_RETRIES: '0' });
  context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken();
  const calls: Array<{ url: string; body: any }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  try {
    const created = await (await f.workerCall('POST', '/api/scheduled/jobs', {
      token,
      body: { name: 'C7 通知任务', hosts: [hostA], command: 'echo hi', scheduleType: 'interval', intervalMinutes: 30 },
    })).json() as { jobId: string; nextRunAt: number };
    const instance = f.scheduledDo();
    const nextRunOf = async (jobId: string): Promise<number> => Number((f.sqlite.prepare(
      'SELECT next_run_at FROM scheduled_jobs WHERE id = ?',
    ).get(jobId) as any).next_run_at);

    // 未配置 UI 渠道：失败事件回退环境变量 CRON_WEBHOOK_URL，行为与既有版本一致。
    f.setHostFailure(true);
    await triggerJob(instance, created.jobId, created.nextRunAt + 1000);
    await runAlarm(instance);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://env.example.com/scheduled');
    assert.equal(calls[0].body.text.includes('定时任务'), true);
    f.setHostFailure(false);

    // 创建订阅 scheduled_batch_failed 的 UI 渠道：失败事件发往 UI 渠道，不再发往环境变量 URL。
    const createdChannel = await f.workerCall('POST', '/api/alert-channels', {
      token,
      body: {
        name: 'UI batch', type: 'generic', url: 'https://ui.example.com/batch', events: ['scheduled_batch_failed'],
      },
    });
    assert.equal(createdChannel.status, 201);
    const channelId = ((await createdChannel.json()) as any).channel.id as string;
    calls.length = 0;
    f.setHostFailure(true);
    await triggerJob(instance, created.jobId, (await nextRunOf(created.jobId)) + 1000);
    await runAlarm(instance);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://ui.example.com/batch');
    assert.equal(calls[0].body.event, 'scheduled_batch_failed');
    f.setHostFailure(false);

    // 显式路由 scheduled_batch_success 时成功事件也发送（不受 CRON_SCHEDULED_WEBHOOK_NOTIFY_SUCCESS 限制）。
    const updated = await f.workerCall('PUT', `/api/alert-channels/${channelId}`, {
      token, body: { events: ['scheduled_batch_failed', 'scheduled_batch_success'] },
    });
    assert.equal(updated.status, 200);
    calls.length = 0;
    const okJob = await (await f.workerCall('POST', '/api/scheduled/jobs', {
      token,
      body: { name: 'C7 成功任务', hosts: [hostA], command: 'echo ok', scheduleType: 'interval', intervalMinutes: 30 },
    })).json() as { jobId: string; nextRunAt: number };
    await triggerJob(instance, okJob.jobId, okJob.nextRunAt + 1000);
    await runAlarm(instance);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://ui.example.com/batch');
    assert.equal(calls[0].body.event, 'scheduled_batch_success');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
