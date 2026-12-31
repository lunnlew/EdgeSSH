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
      export { batchRoute, hostConnectConfig } from './src/accounts/batch.ts';
      export { persistBatchJobHistory, batchHistoryCsv, queryScheduledJobRunStats, BATCH_HISTORY_CSV_HEADER } from './src/accounts/batch-history.ts';
      export { encryptHost } from './src/accounts/crypto.ts';
      export { createCliToken } from './src/accounts/cli-tokens.ts';
      export { enableOtp, issueStepUpToken, createPasskeyRegistrationOptions, registerPasskey, createStepUpPasskeyOptions, issueStepUpTokenWithPasskey } from './src/accounts/security.ts';
      export { generateTotpSecret, totpCode } from './src/accounts/totp.ts';
      export { SSHSessionDO } from './src/backend/durable-object.ts';
      export { validateSnippet } from './src/accounts/snippets.ts';
      export { normalizeHostTags } from './src/accounts/host-payload.ts';
      export { apiFailure } from './src/accounts/http.ts';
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
  worker, batchRoute, hostConnectConfig, encryptHost, persistBatchJobHistory, batchHistoryCsv,
  queryScheduledJobRunStats, BATCH_HISTORY_CSV_HEADER, createCliToken, enableOtp, issueStepUpToken,
  createPasskeyRegistrationOptions, registerPasskey, createStepUpPasskeyOptions, issueStepUpTokenWithPasskey,
  generateTotpSecret, totpCode, SSHSessionDO, validateSnippet, normalizeHostTags, apiFailure,
  resetAuditChainFallbackForTests,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const encryptionKey = Buffer.alloc(32, 17).toString('base64');
const hostA = '11111111-1111-4111-8111-111111111111';
const hostB = '22222222-2222-4222-8222-222222222222';
const hostC = '33333333-3333-4333-8333-333333333333';
const hostPayloads: Record<string, Record<string, unknown>> = {
  [hostA]: {
    name: 'prod-web', group: 'prod', host: '10.0.0.5', port: 22, username: 'ops', authMethod: 'password',
    password: 'secret-a', fingerprint: 'SHA256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    system: { family: 'linux', distribution: 'ubuntu', name: 'Ubuntu 22.04.4 LTS' },
    tags: ['prod', 'web'],
  },
  [hostB]: {
    name: 'prod-db', group: 'prod', host: '10.0.0.6', port: 2222, username: 'dba', authMethod: 'password',
    password: 'secret-b',
    system: { family: 'linux', distribution: 'debian', name: 'Debian 12' },
    tags: ['prod', 'db'],
  },
  [hostC]: {
    name: 'staging-1', group: 'staging', host: '10.0.0.7', port: 22, username: 'ops', authMethod: 'password',
    password: 'secret-c', tags: ['staging'],
  },
};

function fixture() {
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
  const batchCalls: any[][] = [];
  const doCalls: Array<{ id: string; path: string; accountId: string | null; body: any }> = [];
  let doHandler: (body: any, request: Request) => Response = (body) => Response.json({
    results: body.hosts.map((host: any) => ({
      hostId: host.hostId,
      name: host.name,
      ok: true,
      exitCode: 0,
      stdout: `${host.name}:${host.steps.map((step: any) => step.command ?? step.steps?.map((child: any) => child.command).join('|')).join(';')}`,
      stderr: '',
      durationMs: 3,
      steps: [],
      skipped: host.skipped,
    })),
    timedOut: false,
    durationMs: 3,
  });
  let sequence = 0;
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-secret', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: {
      prepare,
      async batch(statements: any[]) {
        batchCalls.push(statements);
        return Promise.all(statements.map((statement) => statement.run()));
      },
    },
    SSH_SESSIONS: {
      newUniqueId() {
        sequence++;
        return { toString: () => `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}` };
      },
      idFromString(value: string) { return value; },
      get(id: any) {
        return {
          async fetch(request: Request) {
            const body = await request.json();
            doCalls.push({
              id: String(id), path: new URL(request.url).pathname,
              accountId: request.headers.get('x-account-id'), body,
            });
            return doHandler(body, request);
          },
        };
      },
    },
  } as unknown as Env;
  const insertHost = async (id: string, payload: Record<string, unknown>, accountId = 'owner') => {
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, accountId, await encryptHost(payload, encryptionKey, accountId, id), Date.now());
  };
  const insertSnippet = async (name: string, payload: { command?: string; runbook?: string }) => {
    const id = crypto.randomUUID();
    sqlite.prepare('INSERT INTO snippets(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, 'owner', await encryptHost({ name, command: payload.command ?? '', ...(payload.runbook ? { runbook: payload.runbook } : {}) },
        encryptionKey, 'owner', `snippet:${id}`), Date.now());
    return id;
  };
  const createToken = async (options: { actions?: string[]; hostIds?: string[] | null; name?: string } = {}) => {
    const created = await createCliToken(env, {
      accountId: 'owner', username: 'administrator', authRevision: 1,
      name: options.name ?? 'CI Bot', actions: options.actions ?? ['exec'],
      hostIds: options.hostIds === undefined ? null : options.hostIds, expiresInDays: 30,
    });
    return created.token as string;
  };
  const workerCall = (
    method: string, pathname: string,
    options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const headers = new Headers(options.headers);
    if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    if (!['GET', 'HEAD'].includes(method)) headers.set('Origin', origin);
    return worker.fetch(new Request(`${origin}${pathname}`, {
      method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }), env);
  };
  const auditRows = () => sqlite.prepare(
    "SELECT seq, prev_hash, hash, key_id, action, target_type, target_id, source FROM audit_log WHERE action IN ('batch.exec','batch.exec.host_ok','batch.exec.host_failed','dangerous_command') ORDER BY rowid",
  ).all() as Array<{
    seq: number | null; prev_hash: string | null; hash: string | null; key_id: string | null;
    action: string; target_type: string; target_id: string | null; source: string | null;
  }>;
  return {
    sqlite, env, prepare, batchCalls, doCalls, insertHost, insertSnippet, createToken, workerCall, auditRows,
    setDoHandler(handler: typeof doHandler) { doHandler = handler; },
  };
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

test('CLI 令牌批量命令：主机范围校验、单 DO 调用、按主机输出聚合与审计聚合写入', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  await f.insertHost(hostB, hostPayloads[hostB]!);
  await f.insertHost(hostC, hostPayloads[hostC]!);
  const token = await f.createToken({ actions: ['exec'], hostIds: [hostA, hostB], name: 'CI Bot' });

  const response = await f.workerCall('POST', '/api/batch/exec', {
    token,
    body: {
      hosts: ['prod-web', hostB], command: 'echo {{host.name}} {{params.msg}}', params: { msg: 'hello' },
      concurrency: 2, timeoutMs: 5000, taskTimeoutMs: 2000, maxOutputBytes: 4096,
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const result = await response.json() as any;
  assert.match(result.jobId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(result.summary, { total: 2, ok: 2, failed: 0, skipped: 0 });
  assert.equal(result.results.length, 2);
  assert.deepEqual(result.results.map((item: any) => item.hostId), [hostA, hostB]);
  assert.equal(result.results[0].stdout, 'prod-web:echo prod-web hello');
  assert.equal(result.results[1].stdout, 'prod-db:echo prod-db hello');

  assert.equal(f.doCalls.length, 1);
  assert.equal(f.doCalls[0]!.path, '/batch-exec');
  assert.equal(f.doCalls[0]!.accountId, 'owner');
  assert.equal(f.doCalls[0]!.body.jobId, result.jobId);
  assert.equal(f.doCalls[0]!.body.concurrency, 2);
  assert.equal(f.doCalls[0]!.body.hosts.length, 2);
  assert.equal(f.doCalls[0]!.body.hosts[0].config.type, 'connect');
  assert.equal(f.doCalls[0]!.body.hosts[0].config.password, 'secret-a');
  assert.equal(f.doCalls[0]!.body.hosts[0].config.host, '10.0.0.5');
  assert.equal(f.doCalls[0]!.body.hosts[1].config.port, 2222);
  assert.equal(f.doCalls[0]!.body.hosts[0].steps[0].command, 'echo prod-web hello');
  assert.equal(f.doCalls[0]!.body.hosts[1].steps[0].command, 'echo prod-db hello');

  const audit = f.auditRows();
  assert.deepEqual(audit.map((row) => [row.action, row.target_type, row.target_id, row.source]), [
    ['batch.exec', 'batch', result.jobId, 'cli:CI Bot'],
    ['batch.exec.host_ok', 'host', hostA, 'cli:CI Bot'],
    ['batch.exec.host_ok', 'host', hostB, 'cli:CI Bot'],
  ]);
  // 批量审计全部上链：连续 seq/prev_hash/hash，且链校验通过。
  assert.deepEqual(audit.map((row) => row.seq), [1, 2, 3]);
  assert.equal(audit[0]!.prev_hash, '0'.repeat(64));
  assert.equal(audit[1]!.prev_hash, audit[0]!.hash);
  assert.equal(audit[2]!.prev_hash, audit[1]!.hash);
  assert.ok(audit.every((row) => typeof row.hash === 'string' && row.hash.length > 0));
  assert.ok(audit.every((row) => typeof row.key_id === 'string' && row.key_id.length > 0));
  const auditor = await f.createToken({ actions: ['manage'], name: 'Auditor' });
  const verifyResponse = await f.workerCall('GET', '/api/audit/verify', { token: auditor });
  assert.equal(verifyResponse.status, 200);
  const verification = await verifyResponse.json() as any;
  assert.equal(verification.valid, true);
  assert.equal(verification.needsAttention, false);
  assert.equal(verification.checked, 3);
  assert.equal(verification.chained, 3);
  assert.equal(verification.legacy, 0);
  assert.equal(verification.endSeq, 3);
  assert.equal(f.batchCalls.some((statements) => statements.length === 3), true);
});

test('CLI 令牌权限与主机范围：缺少 exec 拒绝，范围外主机不可见，失败结果写 host_failed', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  await f.insertHost(hostB, hostPayloads[hostB]!);
  const readToken = await f.createToken({ actions: ['read', 'connect'], hostIds: null, name: 'Read only' });
  const denied = await f.workerCall('POST', '/api/batch/exec', {
    token: readToken, body: { hosts: [hostA], command: 'uptime' },
  });
  assert.equal(denied.status, 403);
  assert.match((await denied.json() as any).error, /权限/);
  assert.equal(f.doCalls.length, 0);

  const scoped = await f.createToken({ actions: ['exec'], hostIds: [hostA], name: 'Scoped' });
  const outOfScope = await f.workerCall('POST', '/api/batch/exec', {
    token: scoped, body: { hosts: ['prod-db'], command: 'uptime' },
  });
  assert.equal(outOfScope.status, 404);
  const mixed = await f.workerCall('POST', '/api/batch/exec', {
    token: scoped, body: { hosts: [hostA, hostB], command: 'uptime' },
  });
  assert.equal(mixed.status, 404);
  assert.equal(f.doCalls.length, 0);

  f.setDoHandler((body) => Response.json({
    results: body.hosts.map((host: any) => ({
      hostId: host.hostId, name: host.name, ok: false, exitCode: 2,
      stdout: '', stderr: 'failed', durationMs: 1, steps: [], skipped: host.skipped,
    })),
    timedOut: false, durationMs: 1,
  }));
  const failed = await f.workerCall('POST', '/api/batch/exec', {
    token: scoped, body: { hosts: [hostA], command: 'uptime' },
  });
  assert.equal(failed.status, 200);
  const failedBody = await failed.json() as any;
  assert.deepEqual(failedBody.summary, { total: 1, ok: 0, failed: 1, skipped: 0 });
  assert.deepEqual(f.auditRows().map((row) => row.action), ['batch.exec', 'batch.exec.host_failed']);
  assert.deepEqual(f.auditRows().map((row) => row.seq), [1, 2]);
  assert.ok(f.auditRows().every((row) => typeof row.hash === 'string' && row.hash.length > 0));
});

test('hostIds 字段与 hosts 等价：MCP runbook 工具复用的主机选择键', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken({ actions: ['exec'], hostIds: [hostA], name: 'HostIds Bot' });
  const response = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hostIds: [hostA], command: 'echo {{host.name}}' },
  });
  assert.equal(response.status, 200);
  const result = await response.json() as any;
  assert.deepEqual(result.summary, { total: 1, ok: 1, failed: 0, skipped: 0 });
  assert.equal(f.doCalls[0]!.body.hosts[0].hostId, hostA);
  assert.equal(f.auditRows()[0]!.source, 'cli:HostIds Bot');

  const empty = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hostIds: [], command: 'uptime' },
  });
  assert.equal(empty.status, 400);
  assert.match((await empty.json() as any).error, /hosts 必须包含/);
});

test('runbook 名称/ID/片段命令：条件跳过、参数替换与按主机计划展开', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  await f.insertHost(hostB, hostPayloads[hostB]!);
  const token = await f.createToken({ actions: ['exec'], name: 'Runbook Bot' });
  const runbookId = await f.insertSnippet('deploy', {
    runbook: [
      'params:',
      '  msg:',
      '    default: hi',
      'steps:',
      '  - id: web-step',
      '    command: echo web {{host.name}} {{params.msg}}',
      '    when:',
      '      tags: [web]',
      '  - id: db-step',
      '    command: echo db {{host.name}}',
      '    when:',
      '      tags: [db]',
      '  - id: skip-all',
      '    command: rm -rf /tmp/never',
      '    when:',
      '      hostType: [windows]',
    ].join('\n'),
  });
  const response = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA, hostB], runbookName: 'deploy', params: { msg: 'yo' } },
  });
  assert.equal(response.status, 200);
  const plans = f.doCalls[0]!.body.hosts;
  assert.deepEqual(plans[0].steps.map((step: any) => step.id), ['web-step']);
  assert.equal(plans[0].steps[0].command, 'echo web prod-web yo');
  assert.deepEqual(plans[0].skipped.map((step: any) => [step.id, step.reason]), [
    ['db-step', 'condition'], ['skip-all', 'condition'],
  ]);
  assert.deepEqual(plans[1].steps.map((step: any) => step.id), ['db-step']);
  assert.equal(plans[1].steps[0].command, 'echo db prod-db');
  assert.deepEqual(plans[1].skipped.map((step: any) => step.id), ['web-step', 'skip-all']);
  assert.equal(f.auditRows().some((row) => row.action === 'dangerous_command'), false);

  const byId = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA], runbookId, params: { msg: 'by-id' } },
  });
  assert.equal(byId.status, 200);
  assert.equal(f.doCalls[1]!.body.hosts[0].steps[0].command, 'echo web prod-web by-id');

  await f.insertSnippet('uptime-snippet', { command: 'uptime -p' });
  const fallback = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA], runbookName: 'uptime-snippet' },
  });
  assert.equal(fallback.status, 200);
  assert.equal(f.doCalls[2]!.body.hosts[0].steps[0].command, 'uptime -p');
});

test('危险命令默认拒绝：未确认时 403 且不调用 DO，确认后执行并写入危险命令审计', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken({ actions: ['exec'], name: 'Danger Bot' });

  const blocked = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA], command: 'rm -rf /tmp/{{params.dir}}', params: { dir: 'cache' } },
  });
  assert.equal(blocked.status, 403);
  const blockedBody = await blocked.json() as any;
  assert.equal(blockedBody.code, 'dangerous_command_confirmation_required');
  assert.match(blockedBody.error, /危险命令/);
  assert.match(blockedBody.error, /启用 TOTP 或 Passkey 后使用 step-up 验证/);
  assert.equal(f.doCalls.length, 0);
  const blockedAudit = f.auditRows();
  assert.equal(blockedAudit.length, 1);
  assert.equal(blockedAudit[0]!.action, 'dangerous_command');
  assert.equal(blockedAudit[0]!.target_type, 'batch');
  assert.equal(blockedAudit[0]!.source, 'cli:Danger Bot');

  const confirmed = await f.workerCall('POST', '/api/batch/exec', {
    token,
    body: { hosts: [hostA], command: 'rm -rf /tmp/cache', confirmDangerous: true },
  });
  assert.equal(confirmed.status, 200);
  assert.equal(f.doCalls.length, 1);
  assert.deepEqual(f.auditRows().map((row) => row.action), [
    'dangerous_command', 'dangerous_command', 'batch.exec', 'batch.exec.host_ok',
  ]);
  // 单条 recordAudit（危险命令）与批量 recordAuditBatch 混写同一连续哈希链。
  const confirmedAudit = f.auditRows();
  assert.deepEqual(confirmedAudit.map((row) => row.seq), [1, 2, 3, 4]);
  assert.equal(confirmedAudit[0]!.prev_hash, '0'.repeat(64));
  for (let index = 1; index < confirmedAudit.length; index++) {
    assert.equal(confirmedAudit[index]!.prev_hash, confirmedAudit[index - 1]!.hash);
  }
  assert.ok(confirmedAudit.every((row) => typeof row.hash === 'string' && row.hash.length > 0));

  const badConfirm = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA], command: 'uptime', confirmDangerous: 'yes' },
  });
  assert.equal(badConfirm.status, 400);
});

test('启用 TOTP 时危险命令要求 step-up，普通命令与非危险步骤不受影响', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken({ actions: ['exec'], name: 'OTP Bot' });
  const base = Date.now() - 120_000;
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, base), base, 'web');

  const safe = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA], command: 'echo safe' },
  });
  assert.equal(safe.status, 200);
  assert.equal(f.doCalls.length, 1);

  const missing = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA], command: 'shutdown -h now' },
  });
  assert.equal(missing.status, 403);
  assert.equal((await missing.json() as any).code, 'step_up_required');
  assert.equal(f.doCalls.length, 1);
  assert.equal(f.auditRows().filter((row) => row.action === 'dangerous_command').length, 1);

  const issueAt = base + 30_000;
  const { token: stepUpToken } = await issueStepUpToken(f.env, 'owner', await totpCode(secret, issueAt), issueAt, null);
  const confirmed = await f.workerCall('POST', '/api/batch/exec', {
    token,
    headers: { 'X-Step-Up-Token': stepUpToken },
    body: { hosts: [hostA], command: 'reboot' },
  });
  assert.equal(confirmed.status, 200);
  assert.equal(f.doCalls.length, 2);
  const dangerousRows = f.auditRows().filter((row) => row.action === 'dangerous_command');
  assert.equal(dangerousRows.length, 2);
});

test('仅启用 Passkey 时危险命令要求 step-up，confirmDangerous 不能绕过，有效 Passkey step-up 通过', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken({ actions: ['exec'], name: 'Passkey Bot' });
  const auth = await registerOwnerPasskey(f.env);

  const safe = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA], command: 'echo safe' },
  });
  assert.equal(safe.status, 200);
  assert.equal(f.doCalls.length, 1);

  // passkey-only 账号即使携带 confirmDangerous: true 也必须走 step-up。
  const bypass = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA], command: 'rm -rf /tmp/cache', confirmDangerous: true },
  });
  assert.equal(bypass.status, 403);
  assert.equal((await bypass.json() as any).code, 'step_up_required');
  assert.equal(f.doCalls.length, 1);
  assert.equal(f.auditRows().filter((row) => row.action === 'dangerous_command').length, 1);

  const missing = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA], command: 'shutdown -h now' },
  });
  assert.equal(missing.status, 403);
  assert.equal((await missing.json() as any).code, 'step_up_required');
  assert.equal(f.doCalls.length, 1);

  const stepUpToken = await issueOwnerPasskeyStepUpToken(f.env, auth, 1);
  const confirmed = await f.workerCall('POST', '/api/batch/exec', {
    token,
    headers: { 'X-Step-Up-Token': stepUpToken },
    body: { hosts: [hostA], command: 'reboot' },
  });
  assert.equal(confirmed.status, 200);
  assert.equal(f.doCalls.length, 2);
  assert.equal(f.auditRows().filter((row) => row.action === 'dangerous_command').length, 3);
});

test('runbook 危险步骤在所有主机被条件跳过时不要求二次确认', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken({ actions: ['exec'], name: 'Skip Bot' });
  const response = await f.workerCall('POST', '/api/batch/exec', {
    token,
    body: {
      hosts: [hostA],
      runbook: 'steps:\n  - id: dangerous\n    command: rm -rf /tmp/x\n    when:\n      tags: [never]\n  - id: safe\n    command: uptime\n',
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(f.doCalls[0]!.body.hosts[0].steps.map((step: any) => step.id), ['safe']);
  assert.equal(f.auditRows().some((row) => row.action === 'dangerous_command'), false);
});

test('管理员会话（无 CLI 令牌）可调用且审计来源为 web；请求校验与上游错误分类', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  await f.insertHost(hostB, hostPayloads[hostB]!);
  await f.insertHost('44444444-4444-4444-8444-444444444444', { ...hostPayloads[hostA]!, host: '10.0.0.8' });
  const adminRequest = (body: unknown) => new Request(`${origin}/api/batch/exec`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
  });
  const ok = await batchRoute(adminRequest({ hosts: [hostA], command: 'uptime' }), f.env, 'owner', '/api/batch/exec');
  assert.equal(ok.status, 200);
  assert.equal(f.auditRows()[0]!.source, 'web');

  const directBatch = async (body: unknown, method = 'POST') => {
    try {
      return await batchRoute(new Request(`${origin}/api/batch/exec`, {
        method,
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: method === 'GET' ? undefined : JSON.stringify(body),
      }), f.env, 'owner', '/api/batch/exec');
    } catch (error) {
      return apiFailure(error);
    }
  };
  const badBodies: Array<[unknown, number, RegExp]> = [
    [{ hosts: [hostA], command: 'uptime', extra: true }, 400, /不支持的字段/],
    [{ hosts: [hostA], command: 'uptime', runbook: 'steps: []' }, 400, /只能提供一个/],
    [{ hosts: [hostA] }, 400, /command/],
    [{ hosts: [], command: 'uptime' }, 400, /hosts/],
    [{ hosts: [hostA], command: 'uptime', concurrency: 9 }, 400, /concurrency/],
    [{ hosts: [hostA], command: 'uptime', timeoutMs: 999 }, 400, /timeoutMs/],
    [{ hosts: [hostA], command: 'uptime', taskTimeoutMs: 0 }, 400, /taskTimeoutMs/],
    [{ hosts: [hostA], command: 'uptime', maxOutputBytes: 300_000 }, 400, /maxOutputBytes/],
    [{ hosts: [hostA], command: 'uptime', params: { x: 1 } }, 400, /字符串/],
    [{ hosts: [hostA], command: 'uptime', params: { 'bad key': '1' } }, 400, /参数名无效/],
    [{ hosts: [hostA], command: '' }, 400, /命令不能为空/],
    [{ hosts: [hostA], command: 'x'.repeat(4097) }, 400, /4096/],
    [{ hosts: [hostA], runbookName: 'missing' }, 404, /不存在/],
    [{ hosts: [hostA], runbookId: 'not-a-uuid' }, 400, /runbookId/],
    [{ hosts: [hostA], runbook: 'steps:\n  - id: x\n    command: echo {{params.missing}}' }, 400, /未定义/],
    [{ hosts: [hostA], runbook: 'steps: []' }, 400, /runbook 格式无效/],
  ];
  for (const [body, status, pattern] of badBodies) {
    const response = await directBatch(body);
    assert.equal(response.status, status, JSON.stringify(body).slice(0, 80));
    assert.match((await response.json() as any).error, pattern);
  }
  const method = await directBatch(undefined, 'GET');
  assert.equal(method.status, 405);
  assert.equal((await apiFailure(new Error('boom')).status), 500);

  // 重名主机、片段重名与上游 DO 错误。
  const duplicateHost = await directBatch({ hosts: ['prod-web'], command: 'uptime' });
  assert.equal(duplicateHost.status, 409);
  assert.match((await duplicateHost.json() as any).error, /不唯一/);

  await f.insertSnippet('dup', { command: 'uptime' });
  await f.insertSnippet('dup', { command: 'uptime -p' });
  const duplicateRunbook = await directBatch({ hosts: [hostA], runbookName: 'dup' });
  assert.equal(duplicateRunbook.status, 409);

  f.setDoHandler(() => Response.json({ error: 'bad plan' }, { status: 400 }));
  const upstream400 = await directBatch({ hosts: [hostA], command: 'uptime' });
  assert.equal(upstream400.status, 400);
  f.setDoHandler(() => Response.json({ error: 'do down' }, { status: 503 }));
  const upstream503 = await directBatch({ hosts: [hostA], command: 'uptime' });
  assert.equal(upstream503.status, 502);
  f.setDoHandler(() => Response.json({ nope: true }));
  const invalidResult = await directBatch({ hosts: [hostA], command: 'uptime' });
  assert.equal(invalidResult.status, 502);
  f.setDoHandler(() => { throw new Error('network down'); });
  const thrown = await directBatch({ hosts: [hostA], command: 'uptime' });
  assert.equal(thrown.status, 502);
});

test('runbooks 接口：读取需要 read，写入需要 manage 并复用片段存储', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const readToken = await f.createToken({ actions: ['read'], name: 'Reader' });
  const manageToken = await f.createToken({ actions: ['read', 'manage'], name: 'Manager' });
  const runbook = 'steps:\n  - id: hello\n    command: echo hi\n';
  const created = await f.workerCall('POST', '/api/runbooks', {
    token: manageToken, body: { name: 'hello-rb', command: '', runbook },
  });
  assert.equal(created.status, 201);
  const { snippet } = await created.json() as any;
  assert.equal(snippet.runbook, runbook);
  const list = await f.workerCall('GET', '/api/runbooks', { token: readToken });
  assert.equal(list.status, 200);
  const { runbooks } = await list.json() as any;
  assert.ok(runbooks.some((item: any) => item.id === snippet.id && item.name === 'hello-rb'));
  const single = await f.workerCall('GET', `/api/runbooks/${snippet.id}`, { token: readToken });
  assert.equal(single.status, 200);
  assert.equal((await single.json() as any).runbook.id, snippet.id);
  const missing = await f.workerCall('GET', '/api/runbooks/99999999-9999-4999-8999-999999999999', { token: readToken });
  assert.equal(missing.status, 404);
  const forbidden = await f.workerCall('POST', '/api/runbooks', {
    token: readToken, body: { name: 'x', command: 'uptime' },
  });
  assert.equal(forbidden.status, 403);
  const invalid = await f.workerCall('POST', '/api/runbooks', {
    token: manageToken, body: { name: 'bad', command: '', runbook: 'steps: []' },
  });
  assert.equal(invalid.status, 400);
});

test('DO /batch-exec 入口：校验归属与请求体，用注入执行器并行执行且不返回缓存', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const executed: string[] = [];
  const runner = {
    async execute(host: any, command: any, context: any) {
      executed.push(`${host.hostId}:${command.id}`);
      assert.equal(context.maxOutputBytes, 2048);
      return { stdout: `out:${command.command}`, stderr: '', exitCode: 0, signal: null, durationMs: 2, truncated: false };
    },
  };
  const state = {
    getWebSockets: () => [],
    storage: { get: async (key: string) => (key === 'account-id' ? 'owner' : undefined) },
  };
  const object = new SSHSessionDO(state, {}, { batchRunner: runner });
  const body = {
    jobId: 'job-do', concurrency: 2, timeoutMs: 5000, taskTimeoutMs: 2000, maxOutputBytes: 2048,
    hosts: [hostA, hostB].map((hostId, index) => ({
      hostId, name: `h${index + 1}`,
      config: {
        type: 'connect', host: '10.0.0.5', port: 22, username: 'ops', authMethod: 'password', password: 'secret',
      },
      steps: [
        { kind: 'command', id: 'one', command: 'uptime' },
        { kind: 'parallel', id: 'fan', steps: [{ id: 'a', command: 'echo a' }, { id: 'b', command: 'echo b' }] },
      ],
      skipped: [{ id: 'skipped', reason: 'condition' }],
    })),
  };
  const doRequest = (payload: unknown, accountId: string | null = 'owner', method = 'POST') => new Request(
    'https://session.internal/batch-exec', {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(accountId ? { 'x-account-id': accountId } : {}),
      },
      body: method === 'GET' ? undefined : JSON.stringify(payload),
    },
  );
  const response = await object.fetch(doRequest(body));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const result = await response.json() as any;
  assert.equal(result.results.length, 2);
  assert.equal(result.results[0].stdout, 'out:uptimeout:echo aout:echo b');
  assert.equal(result.results[0].skipped[0].id, 'skipped');
  assert.equal(executed.length, 6);

  assert.equal((await object.fetch(doRequest(body, 'other'))).status, 403);
  assert.equal((await object.fetch(doRequest(body, null))).status, 401);
  assert.equal((await object.fetch(doRequest(body, 'owner', 'GET'))).status, 405);
  const invalid = await object.fetch(doRequest({ hosts: [] }));
  assert.equal(invalid.status, 400);
  const malformed = await object.fetch(new Request('https://session.internal/batch-exec', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-account-id': 'owner' }, body: '{bad',
  }));
  assert.equal(malformed.status, 400);

  const otherState = { getWebSockets: () => [], storage: { get: async () => 'someone-else' } };
  const otherObject = new SSHSessionDO(otherState, {}, { batchRunner: runner });
  assert.equal((await otherObject.fetch(doRequest(body, 'owner'))).status, 403);
});

test('批量执行历史（C2）：任务摘要与每主机行落库，分页列表与详情可回溯', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  await f.insertHost(hostB, hostPayloads[hostB]!);
  const token = await f.createToken({ actions: ['exec', 'read'], name: 'History Bot' });
  const first = await f.workerCall('POST', '/api/batch/exec', {
    token,
    body: { hosts: ['prod-web', 'prod-db'], command: 'echo {{params.msg}}', params: { msg: 'hi' }, maxOutputBytes: 4096 },
  });
  assert.equal(first.status, 200);
  const firstBody = await first.json() as any;
  const commandJobId = firstBody.jobId as string;

  const runbookId = await f.insertSnippet('巡检', { command: 'uptime' });
  const second = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: ['prod-web'], runbookId, params: {} },
  });
  assert.equal(second.status, 200);
  const runbookJobId = ((await second.json()) as any).jobId as string;

  // 任务摘要行：来源与命令/Runbook 名、汇总计数。
  const jobs = f.sqlite.prepare(
    'SELECT id, account_id, source, command_name, host_count, ok_count, failed_count, skipped_count, timed_out, created_at, expires_at FROM batch_jobs ORDER BY rowid',
  ).all() as any[];
  assert.equal(jobs.length, 2);
  assert.deepEqual([jobs[0].id, jobs[0].account_id, jobs[0].source], [commandJobId, 'owner', 'command']);
  // S7：敏感字段落库即为带版本/kid 的 v2 密文信封，不含明文。
  assert.match(jobs[0].command_name, /^v2\.[A-Za-z0-9_-]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
  assert.equal(jobs[0].command_name.includes('echo {{params.msg}}'), false);
  assert.deepEqual([jobs[0].host_count, jobs[0].ok_count, jobs[0].failed_count, jobs[0].skipped_count, jobs[0].timed_out], [2, 2, 0, 0, 0]);
  assert.ok(jobs[0].expires_at > jobs[0].created_at);
  assert.deepEqual([jobs[1].source, jobs[1].host_count], ['runbookId', 1]);
  assert.match(jobs[1].command_name, /^v2\./);
  assert.equal(jobs[1].command_name.includes('巡检'), false);
  // 保留期默认 30 天。
  assert.equal(Math.round((jobs[0].expires_at - jobs[0].created_at) / 86_400_000), 30);

  // 每主机行：状态、退出码、耗时、输出摘要与跳过/超时；敏感字段均为密文。
  const hostRows = f.sqlite.prepare(
    'SELECT job_id, host_id, host_name, ok, exit_code, duration_ms, stdout, stderr, truncated, skipped, timed_out FROM batch_job_hosts ORDER BY rowid',
  ).all() as any[];
  assert.equal(hostRows.length, 3);
  assert.deepEqual(hostRows.map((row: any) => [row.job_id, row.host_id, row.ok, row.exit_code]), [
    [commandJobId, hostA, 1, 0],
    [commandJobId, hostB, 1, 0],
    [runbookJobId, hostA, 1, 0],
  ]);
  for (const row of hostRows) {
    assert.match(row.host_name, /^v2\./);
    assert.match(row.stdout, /^v2\./);
    assert.match(row.stderr, /^v2\./);
  }
  assert.equal(hostRows[0].host_name.includes('prod-web'), false);
  assert.equal(hostRows[0].stdout.includes('prod-web:echo hi'), false);
  assert.equal(hostRows[0].truncated, 0);
  assert.equal(hostRows[0].skipped, null);
  assert.equal(hostRows[0].timed_out, 0);
  // 历史与审计一样使用单次 D1 batch 聚合写入：1 条任务行 + 主机行数（每次执行一批）。
  const historyBatches = (f.batchCalls as any[][])
    .filter((batch) => typeof batch[0]?.sql === 'string' && batch[0].sql.includes('INSERT INTO batch_jobs'));
  assert.equal(historyBatches.length, 2);
  assert.deepEqual(historyBatches.map((batch) => batch.length), [3, 2]);
  assert.ok(historyBatches[0].every((statement) => statement.sql.includes('INSERT INTO batch_job')));

  // 分页列表：limit/offset/total/hasMore 与默认保留期。
  const list = await f.workerCall('GET', '/api/batch/history?limit=1&offset=0', { token });
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('Cache-Control'), 'no-store');
  const listBody = await list.json() as any;
  assert.equal(listBody.total, 2);
  assert.equal(listBody.retentionDays, 30);
  assert.equal(listBody.jobs.length, 1);
  assert.equal(listBody.jobs[0].jobId, runbookJobId);
  assert.equal(listBody.jobs[0].commandName, '巡检');
  assert.equal(listBody.jobs[0].hostCount, 1);
  assert.equal(listBody.jobs[0].scheduledJobId, null, '手动批量执行 scheduledJobId 为 null');
  assert.equal(listBody.hasMore, true);
  assert.equal(listBody.nextOffset, 1);
  const nextPage = await f.workerCall('GET', '/api/batch/history?limit=1&offset=1', { token });
  const nextPageBody = await nextPage.json() as any;
  assert.equal(nextPageBody.jobs.length, 1);
  assert.equal(nextPageBody.jobs[0].jobId, commandJobId);
  assert.equal(nextPageBody.hasMore, false);
  assert.equal(nextPageBody.nextOffset, null);
  const emptyPage = await f.workerCall('GET', '/api/batch/history?limit=1&offset=2', { token });
  assert.deepEqual(await (emptyPage.json() as any), {
    jobs: [], total: 2, limit: 1, offset: 2, hasMore: false, nextOffset: null, retentionDays: 30,
  });

  // 单任务详情：每主机输出摘要与时间可回溯。
  const detail = await f.workerCall('GET', `/api/batch/history/${commandJobId}`, { token });
  assert.equal(detail.status, 200);
  assert.equal(detail.headers.get('Cache-Control'), 'no-store');
  const detailBody = await detail.json() as any;
  assert.equal(detailBody.job.jobId, commandJobId);
  assert.equal(detailBody.job.source, 'command');
  assert.equal(detailBody.hosts.length, 2);
  assert.equal(detailBody.hosts[0].name, 'prod-web');
  assert.equal(detailBody.hosts[0].stdout, 'prod-web:echo hi');
  assert.equal(detailBody.hosts[0].skipped.length, 0);
  assert.equal(detailBody.hosts[0].truncated, false);
  assert.equal(detailBody.hosts[0].timedOut, false);

  // 未知 / 畸形任务 404；方法与未知路径分类正确。
  const missing = await f.workerCall('GET', '/api/batch/history/99999999-9999-4999-8999-999999999999', { token });
  assert.equal(missing.status, 404);
  const malformed = await f.workerCall('GET', '/api/batch/history/not-a-uuid', { token });
  assert.equal(malformed.status, 404);
  assert.equal((await f.workerCall('POST', '/api/batch/history', { token, body: {} })).status, 405);
  assert.equal((await f.workerCall('GET', '/api/batch/unknown', { token })).status, 404);
  const badLimit = await f.workerCall('GET', '/api/batch/history?limit=0', { token });
  assert.equal(badLimit.status, 400);
  const badOffset = await f.workerCall('GET', '/api/batch/history?offset=-1', { token });
  assert.equal(badOffset.status, 400);
});

test('批量执行历史权限：read 动作校验、主机范围过滤与 403、跨账号 404', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  await f.insertHost(hostB, hostPayloads[hostB]!);
  const execOnly = await f.createToken({ actions: ['exec'], name: 'Exec Only' });
  const exec1 = await f.workerCall('POST', '/api/batch/exec', {
    token: execOnly, body: { hosts: [hostA], command: 'uptime' },
  });
  assert.equal(exec1.status, 200);
  const scopedJobId = ((await exec1.json()) as any).jobId as string;
  // 无 read 动作的令牌可执行，但不能读取历史。
  const denied = await f.workerCall('GET', '/api/batch/history', { token: execOnly });
  assert.equal(denied.status, 403);
  assert.match((await denied.json() as any).error, /权限/);
  assert.equal((await f.workerCall('GET', `/api/batch/history/${scopedJobId}`, { token: execOnly })).status, 403);

  // 管理员会话（无 CLI 令牌）执行包含 hostA + hostB 的任务。
  const adminRequest = (body: unknown) => new Request(`${origin}/api/batch/exec`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
  });
  const adminExec = await batchRoute(adminRequest({ hosts: [hostA, hostB], command: 'uname -a' }), f.env, 'owner', '/api/batch/exec');
  assert.equal(adminExec.status, 200);
  const mixedJobId = ((await adminExec.json()) as any).jobId as string;

  // read 令牌范围 hostA：包含 hostB 的任务不出现在列表中，详情 403。
  const reader = await f.createToken({ actions: ['read'], hostIds: [hostA], name: 'Scoped Reader' });
  const list = await f.workerCall('GET', '/api/batch/history', { token: reader });
  assert.equal(list.status, 200);
  const listBody = await list.json() as any;
  assert.equal(listBody.total, 1);
  assert.deepEqual(listBody.jobs.map((job: any) => job.jobId), [scopedJobId]);
  const forbidden = await f.workerCall('GET', `/api/batch/history/${mixedJobId}`, { token: reader });
  assert.equal(forbidden.status, 403);
  assert.match((await forbidden.json() as any).error, /无权/);

  // 未限定范围（hostIds: null）的 read 令牌可见全部任务。
  const globalReader = await f.createToken({ actions: ['read'], hostIds: null, name: 'Global Reader' });
  assert.equal(((await (await f.workerCall('GET', '/api/batch/history', { token: globalReader })).json()) as any).total, 2);

  // 跨账号：列表为空，详情 404。
  const otherDetail = await batchRoute(
    new Request(`${origin}/api/batch/history/${scopedJobId}`, { headers: { Origin: origin } }),
    f.env, 'someone-else', `/api/batch/history/${scopedJobId}`,
  ).catch((error: unknown) => apiFailure(error));
  assert.equal(otherDetail.status, 404);
  const otherList = await batchRoute(
    new Request(`${origin}/api/batch/history`, { headers: { Origin: origin } }),
    f.env, 'someone-else', '/api/batch/history',
  ).catch((error: unknown) => apiFailure(error));
  assert.equal(otherList.status, 200);
  assert.equal(((await otherList.json()) as any).total, 0);
});

test('批量执行历史保留期：可配置天数（非法值回退 30），过期任务读取时有界清理', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const adminExec = (env: Env, body: unknown) => batchRoute(new Request(`${origin}/api/batch/exec`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
  }), env, 'owner', '/api/batch/exec');

  const week = await adminExec({ ...f.env, BATCH_HISTORY_RETENTION_DAYS: '7' } as Env, { hosts: [hostA], command: 'uptime' });
  assert.equal(week.status, 200);
  const weekJobId = ((await week.json()) as any).jobId as string;
  const sevenDays = f.sqlite.prepare('SELECT expires_at - created_at AS ttl FROM batch_jobs ORDER BY rowid').get() as any;
  assert.equal(Math.round(sevenDays.ttl / 86_400_000), 7);

  // 非法配置回退默认 30 天。
  const fallback = await adminExec({ ...f.env, BATCH_HISTORY_RETENTION_DAYS: '9999' } as Env, { hosts: [hostA], command: 'uptime' });
  assert.equal(fallback.status, 200);
  const fallbackDays = f.sqlite.prepare('SELECT expires_at - created_at AS ttl FROM batch_jobs ORDER BY rowid DESC').get() as any;
  assert.equal(Math.round(fallbackDays.ttl / 86_400_000), 30);

  // 过期任务：列表读取触发有界清理，任务与主机行一并删除，详情 404。
  f.sqlite.prepare('UPDATE batch_jobs SET expires_at = ?').run(Date.now() - 1000);
  const reader = await f.createToken({ actions: ['read'], name: 'Reader' });
  const list = await f.workerCall('GET', '/api/batch/history', { token: reader });
  const listBody = await list.json() as any;
  assert.equal(listBody.total, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS c FROM batch_jobs').get() as any).c, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS c FROM batch_job_hosts').get() as any).c, 0);
  const expiredDetail = await f.workerCall('GET', `/api/batch/history/${weekJobId}`, { token: reader });
  assert.equal(expiredDetail.status, 404);
});

test('历史输出摘要：按存储上限截断并标记 truncated，DO 失败路径不落历史', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const stdout = 'x'.repeat(40 * 1024);
  const stderr = 'e'.repeat(33 * 1024);
  f.setDoHandler((body) => Response.json({
    results: body.hosts.map((host: any) => ({
      hostId: host.hostId, name: host.name, ok: true, exitCode: 0,
      stdout, stderr, durationMs: 5, steps: [], skipped: host.skipped,
    })),
    timedOut: false, durationMs: 5,
  }));
  const token = await f.createToken({ actions: ['exec'], name: 'Truncate Bot' });
  const response = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA], command: 'cat /var/log/big', maxOutputBytes: 262_144 },
  });
  assert.equal(response.status, 200);
  const row = f.sqlite.prepare('SELECT stdout, stderr, truncated FROM batch_job_hosts').get() as any;
  assert.equal(row.truncated, 1);
  // 截断在加密前完成：原始 D1 列为密文，明文摘要与截断标记仅在解密后可见。
  assert.match(row.stdout, /^v2\./);
  assert.match(row.stderr, /^v2\./);
  assert.equal(row.stdout.includes('xxxx'), false);
  assert.equal(row.stdout.includes('…[输出已截断]'), false);
  assert.equal(row.stderr.includes('…[输出已截断]'), false);
  // 详情返回截断后的摘要与标记。
  const jobId = (f.sqlite.prepare('SELECT id FROM batch_jobs').get() as any).id;
  const reader = await f.createToken({ actions: ['read'], name: 'Reader' });
  const detail = await f.workerCall('GET', `/api/batch/history/${jobId}`, { token: reader });
  const detailBody = await detail.json() as any;
  assert.equal(detailBody.hosts[0].truncated, true);
  assert.ok(detailBody.hosts[0].stdout.endsWith('…[输出已截断]'));
  assert.equal(detailBody.hosts[0].stderr.endsWith('…[输出已截断]'), true);

  // DO 失败：已有历史 1 条，失败路径不新增。
  f.setDoHandler(() => Response.json({ error: 'do down' }, { status: 503 }));
  const failed = await f.workerCall('POST', '/api/batch/exec', { token, body: { hosts: [hostA], command: 'uptime' } });
  assert.equal(failed.status, 502);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS c FROM batch_jobs').get() as any).c, 1);
  // 危险命令拒绝路径同样不落历史。
  const blocked = await f.workerCall('POST', '/api/batch/exec', { token, body: { hosts: [hostA], command: 'rm -rf /tmp/x' } });
  assert.equal(blocked.status, 403);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS c FROM batch_jobs').get() as any).c, 1);
});

test('S7 批量历史密文损坏：列表/详情降级并标记 corrupted，CSV 导出返回明确错误', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken({ actions: ['exec', 'read'], name: 'Tamper Bot' });
  const response = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA], command: 'uptime secret-cmd' },
  });
  assert.equal(response.status, 200);
  const jobId = ((await response.json()) as any).jobId as string;
  const raw = f.sqlite.prepare('SELECT command_name FROM batch_jobs WHERE id = ?').get(jobId) as any;
  assert.match(raw.command_name, /^v2\./);
  assert.equal(raw.command_name.includes('secret-cmd'), false);
  const parts = raw.command_name.split('.');
  const body = parts[parts.length - 1]!;
  const middle = Math.floor(body.length / 2);
  parts[parts.length - 1] = `${body.slice(0, middle)}${body[middle] === 'A' ? 'B' : 'A'}${body.slice(middle + 1)}`;
  f.sqlite.prepare('UPDATE batch_jobs SET command_name = ? WHERE id = ?').run(parts.join('.'), jobId);

  const list = await f.workerCall('GET', '/api/batch/history', { token });
  assert.equal(list.status, 200);
  const listBody = await list.json() as any;
  assert.equal(listBody.total, 1);
  assert.equal(listBody.jobs[0].jobId, jobId);
  assert.equal(listBody.jobs[0].commandName, '');
  assert.equal(listBody.jobs[0].corrupted, true);

  const detail = await f.workerCall('GET', `/api/batch/history/${jobId}`, { token });
  assert.equal(detail.status, 200);
  const detailBody = await detail.json() as any;
  assert.equal(detailBody.job.commandName, '');
  assert.equal(detailBody.job.corrupted, true);
  assert.equal(detailBody.hosts[0].hostId, hostA);
  assert.equal(detailBody.hosts[0].name, 'prod-web');
  assert.equal(detailBody.hosts[0].stdout, 'prod-web:uptime secret-cmd');
  assert.equal(detailBody.hosts[0].corrupted, undefined);

  const exported = await f.workerCall('GET', '/api/batch/history/export?format=csv', { token });
  assert.equal(exported.status, 500);
  const errorBody = await exported.json() as any;
  assert.equal(errorBody.code, 'batch_history_decrypt_failed');
  assert.match(errorBody.error, /解密失败/);
  // 错误响应不包含明文命令或密文内容。
  assert.equal(JSON.stringify(errorBody).includes('secret-cmd'), false);
});

test('主机连接配置与标签/runbook 校验辅助', () => {
  const config = hostConnectConfig({
    name: 'x', group: 'g', host: '10.0.0.5', port: 2200, username: 'ops', authMethod: 'publickey',
    privateKey: 'key', keyPassphrase: 'pass', fingerprint: 'SHA256:abc',
    jump: {
      host: '1.1.1.1', port: 2222, username: 'jump', authMethod: 'password', password: 'pw',
      fingerprint: 'SHA256:def',
      jump: { host: '2.2.2.2', port: 22, username: 'jump2', authMethod: 'password', password: 'pw2' },
    },
  } as any);
  assert.equal(config.type, 'connect');
  assert.equal(config.expectedFingerprint, 'SHA256:abc');
  assert.equal(config.jump?.expectedFingerprint, 'SHA256:def');
  assert.equal(config.jump?.jump?.host, '2.2.2.2');
  assert.equal(config.cols, 120);
  assert.equal(config.rows, 40);
  assert.equal(config.term, 'xterm-256color');

  assert.deepEqual(normalizeHostTags(' a, b , a '), ['a', 'b']);
  assert.deepEqual(normalizeHostTags(undefined, ['old']), ['old']);
  assert.equal(normalizeHostTags(null, ['old']), undefined);
  assert.equal(normalizeHostTags(''), undefined);
  assert.throws(() => normalizeHostTags(Array.from({ length: 21 }, (_, i) => `t${i}`)), /最多 20/);
  assert.throws(() => normalizeHostTags(['x'.repeat(33)]), /不超过 32/);
  assert.throws(() => normalizeHostTags([1]), /格式无效/);
  assert.throws(() => normalizeHostTags(['a\nb']), /不超过 32/);

  assert.deepEqual(validateSnippet({ name: 'rb', runbook: 'steps:\r\n  - command: echo hi\r\n' }), {
    name: 'rb', command: '', runbook: 'steps:\n  - command: echo hi\n',
  });
  assert.throws(() => validateSnippet({ name: 'rb', runbook: 'steps: []' }), /runbook 格式无效/);
  assert.throws(() => validateSnippet({ name: 'rb', runbook: 'x'.repeat(32 * 1024 + 1) }), /32 KiB/);
  assert.throws(() => validateSnippet({ name: 'rb', runbook: 'steps:\n  - command: echo\0' }), /控制字符/);
});

test('定时任务（C3）运行结果复用批量执行历史：来源与摘要按 C2 语义展示', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken({ actions: ['read'], hostIds: null, name: 'CI Bot' });
  const jobId = crypto.randomUUID();
  // 模拟调度 DO 成功运行后的落库路径（与 src/schedule/scheduled-jobs-do.ts 的 runJob 相同参数）。
  await persistBatchJobHistory(f.env, {
    jobId,
    accountId: 'owner',
    source: 'runbookId',
    commandName: '磁盘巡检',
    response: {
      results: [{
        hostId: hostA, name: 'prod-web', ok: true, exitCode: 0,
        stdout: 'Filesystem Size\n/dev/sda1 40G', stderr: '', durationMs: 12, steps: [], skipped: [],
      }],
      timedOut: false,
      durationMs: 15,
    },
    retentionDays: 30,
    now: 1_800_000_000_000,
  });
  const response = await f.workerCall('GET', '/api/batch/history?limit=10', { token });
  assert.equal(response.status, 200);
  const page = await response.json() as { jobs: Array<{ jobId: string; source: string; commandName: string; hostCount: number }> };
  const entry = page.jobs.find((job) => job.jobId === jobId);
  assert.ok(entry, '定时任务的运行结果出现在批量执行历史中');
  assert.equal(entry!.source, 'runbookId');
  assert.equal(entry!.commandName, '磁盘巡检');
  assert.equal(entry!.hostCount, 1);
  const detail = await f.workerCall('GET', `/api/batch/history/${jobId}`, { token });
  assert.equal(detail.status, 200);
  const detailBody = await detail.json() as { job: { scheduledJobId: string | null }; hosts: Array<{ stdout: string; ok: boolean }> };
  assert.equal(detailBody.job.scheduledJobId, null, '手动批量执行详情 scheduledJobId 为 null');
  assert.equal(detailBody.hosts.length, 1);
  assert.match(detailBody.hosts[0]!.stdout, /dev\/sda1/);
});

test('批量历史 scheduledJobId：定时任务运行（含手动立即执行）非空，手动批量执行为 null', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  const token = await f.createToken({ actions: ['exec', 'read'], name: 'CI Bot' });
  const manual = await f.workerCall('POST', '/api/batch/exec', {
    token, body: { hosts: [hostA], command: 'uptime' },
  });
  assert.equal(manual.status, 200);
  const manualJobId = ((await manual.json()) as any).jobId as string;
  const scheduledJobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const runJobId = crypto.randomUUID();
  await persistBatchJobHistory(f.env, {
    jobId: runJobId,
    accountId: 'owner',
    source: 'command',
    commandName: 'echo hi',
    scheduledJobId,
    response: {
      results: [{
        hostId: hostA, name: 'prod-web', ok: true, exitCode: 0,
        stdout: 'ok', stderr: '', durationMs: 4, steps: [], skipped: [],
      }],
      timedOut: false,
      durationMs: 4,
    },
    retentionDays: 30,
  });
  const list = await (await f.workerCall('GET', '/api/batch/history', { token })).json() as any;
  const byId = new Map(list.jobs.map((job: any) => [job.jobId, job]));
  assert.equal((byId.get(manualJobId) as any).scheduledJobId, null);
  assert.equal((byId.get(runJobId) as any).scheduledJobId, scheduledJobId);
  const detail = await (await f.workerCall('GET', `/api/batch/history/${runJobId}`, { token })).json() as any;
  assert.equal(detail.job.scheduledJobId, scheduledJobId);
  const stored = f.sqlite.prepare('SELECT scheduled_job_id FROM batch_jobs WHERE id = ?').get(runJobId) as any;
  assert.equal(stored.scheduled_job_id, scheduledJobId);
  const manualStored = f.sqlite.prepare('SELECT scheduled_job_id FROM batch_jobs WHERE id = ?').get(manualJobId) as any;
  assert.equal(manualStored.scheduled_job_id, null);
});

/** 解析 RFC 4180 CSV（仅测试用，支持双引号包裹与转义引号）。 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index]!;
    if (quoted) {
      if (ch === '"') {
        if (text[index + 1] === '"') { cell += '"'; index++; } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(cell); cell = ''; continue; }
    if (ch === '\r' && text[index + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      index++;
      continue;
    }
    cell += ch;
  }
  return rows;
}

test('B6 批量历史 CSV 导出：转义/公式注入/回环/令牌范围/权限/响应头', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostPayloads[hostA]!);
  await f.insertHost(hostB, hostPayloads[hostB]!);
  const globalReader = await f.createToken({ actions: ['read'], hostIds: null, name: 'Global Reader' });
  const scopedReader = await f.createToken({ actions: ['read'], hostIds: [hostA], name: 'Scoped Reader' });
  const execOnly = await f.createToken({ actions: ['exec'], name: 'Exec Only' });

  // 手动批量执行（hostA，scheduled_job_id 为 NULL）。
  const manual = await f.workerCall('POST', '/api/batch/exec', {
    token: await f.createToken({ actions: ['exec'], name: 'Exec' }), body: { hosts: [hostA], command: 'uptime' },
  });
  assert.equal(manual.status, 200);
  const manualJobId = ((await manual.json()) as any).jobId as string;

  // 定时任务运行（hostB，带 scheduled_job_id，命令含公式注入前缀与引号/逗号）。
  const scheduledJobId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const scheduledRunId = crypto.randomUUID();
  const createdAt = 1_800_000_000_000;
  await persistBatchJobHistory(f.env, {
    jobId: scheduledRunId,
    accountId: 'owner',
    source: 'command',
    commandName: '=HYPERLINK("http://evil","click"), ok',
    scheduledJobId,
    response: {
      results: [{
        hostId: hostB, name: 'prod-db', ok: false, exitCode: 1,
        stdout: 'out', stderr: 'err', durationMs: 9, steps: [], skipped: [],
      }],
      timedOut: false,
      durationMs: 9,
    },
    retentionDays: 30,
    now: createdAt,
  });

  const exportUrl = '/api/batch/history/export?format=csv';
  const response = await f.workerCall('GET', exportUrl, { token: globalReader });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'text/csv; charset=utf-8');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Content-Disposition'), 'attachment; filename="edgessh-batch-history.csv"');
  const csv = await response.text();
  assert.ok(csv.endsWith('\r\n'));
  const rows = parseCsv(csv);
  assert.deepEqual(rows[0], [...BATCH_HISTORY_CSV_HEADER]);
  assert.equal(rows.length, 3);
  assert.equal(rows[1]![0], scheduledRunId);
  assert.equal(rows[1]![1], String(createdAt));
  assert.equal(rows[1]![3], '\'=HYPERLINK("http://evil","click"), ok', '公式注入前缀被前置单引号，引号/逗号按 RFC 4180 转义');
  assert.equal(rows[1]![4], scheduledJobId);
  assert.equal(rows[1]![5], '1');
  assert.equal(rows[1]![6], '0');
  assert.equal(rows[1]![7], '1');
  assert.equal(rows[1]![9], 'false');
  assert.equal(rows[2]![0], manualJobId);
  assert.equal(rows[2]![4], '', '手动批量执行 scheduledJobId 为空单元格');
  // 原始 CSV 中公式单元格确实以单引号包裹的引号字段出现。
  assert.ok(csv.includes('"\'=HYPERLINK(""http://evil"",""click""), ok"'));

  // 令牌主机范围过滤：只含 hostA 的任务（手动执行），含 hostB 的定时运行被排除。
  const scoped = await f.workerCall('GET', exportUrl, { token: scopedReader });
  assert.equal(scoped.status, 200);
  const scopedRows = parseCsv(await scoped.text());
  assert.deepEqual(scopedRows.map((row) => row[0]), [BATCH_HISTORY_CSV_HEADER[0], manualJobId]);

  // 权限：无 read 动作 403；非 GET 405；非法 format 400；缺省 format 默认 csv。
  assert.equal((await f.workerCall('GET', exportUrl, { token: execOnly })).status, 403);
  assert.equal((await f.workerCall('POST', '/api/batch/history/export', { token: globalReader, body: {} })).status, 405);
  const badFormat = await f.workerCall('GET', '/api/batch/history/export?format=json', { token: globalReader });
  assert.equal(badFormat.status, 400);
  assert.match((await badFormat.json() as any).error, /仅支持 csv/);
  const defaultFormat = await f.workerCall('GET', '/api/batch/history/export', { token: globalReader });
  assert.equal(defaultFormat.status, 200);
  assert.equal(parseCsv(await defaultFormat.text()).length, 3);

  // 跨账号：只返回表头，不泄漏其他账号数据。
  const other = await batchRoute(
    new Request(`${origin}/api/batch/history/export?format=csv`, { headers: { Origin: origin } }),
    f.env, 'someone-else', '/api/batch/history/export',
  );
  assert.equal(other.status, 200);
  assert.deepEqual(parseCsv(await other.text()), [[...BATCH_HISTORY_CSV_HEADER]]);

  // 纯函数：所有公式前缀字符（= + - @）均前置单引号，换行/引号正确转义。
  const csvText = batchHistoryCsv([
    {
      jobId: 'j1', source: '+cmd', commandName: '-1+2', scheduledJobId: '@SUM(A1)', hostCount: 1,
      okCount: 1, failedCount: 0, skippedCount: 0, timedOut: false, durationMs: 1, createdAt: 1, expiresAt: 2,
    },
    {
      jobId: 'j2', source: 'command', commandName: 'line1\r\nline2 "q"', scheduledJobId: null, hostCount: 0,
      okCount: 0, failedCount: 0, skippedCount: 0, timedOut: true, durationMs: 0, createdAt: 2, expiresAt: 3,
    },
  ]);
  assert.ok(csvText.includes("'@SUM(A1)"));
  assert.ok(csvText.includes("'-1+2"));
  assert.ok(csvText.includes("'+cmd"));
  assert.ok(csvText.includes('"line1\r\nline2 ""q"""'));
});

test('定时任务运行统计聚合：近 10 次、7 天成功率/计数、最近 refused 与账号隔离', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const jobId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const now = 1_800_000_000_000;
  const insert = (
    id: string, scheduledJobId: string | null, createdAt: number,
    counts: { ok?: number; failed?: number; timedOut?: number; account?: string },
  ) => {
    f.sqlite.prepare(
      `INSERT INTO batch_jobs(id, account_id, source, command_name, scheduled_job_id, host_count, ok_count, failed_count,
         skipped_count, timed_out, duration_ms, created_at, expires_at)
       VALUES (?, ?, 'command', 'echo', ?, ?, ?, ?, 0, ?, 5, ?, ?)`,
    ).run(
      id, counts.account ?? 'owner', scheduledJobId, (counts.ok ?? 0) + (counts.failed ?? 0),
      counts.ok ?? 0, counts.failed ?? 0, counts.timedOut ?? 0, createdAt, createdAt + 30 * 86_400_000,
    );
  };
  // 12 条本任务运行：9 成功、2 失败、1 超时失败；其中 2 条在 7 天窗口外。
  for (let index = 0; index < 12; index++) {
    const status = index === 1 ? { failed: 1 } : index === 2 ? { ok: 1, failed: 1, timedOut: 1 } : { ok: 1 };
    insert(`run-${index}`, jobId, now - 8 * 86_400_000 - index * 1000 + (index < 2 ? 0 : 0), status);
  }
  // 另一任务与其他账号的行不得混入。
  insert('other-job', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', now - 1000, { ok: 1 });
  insert('other-account', jobId, now - 1000, { ok: 1, account: 'someone-else' });

  const stats = await queryScheduledJobRunStats(f.env, 'owner', jobId, {
    now,
    latestRefused: { at: now - 500, error: '危险命令未确认' },
  });
  assert.equal(stats.recentRuns.length, 10);
  assert.equal(stats.recentRuns[0]!.status, 'refused');
  assert.equal(stats.recentRuns[0]!.jobId, null);
  assert.equal(stats.recentRuns[0]!.error, '危险命令未确认');
  assert.equal(stats.recentRuns[1]!.status, 'ok');
  assert.equal(stats.recentRuns[1]!.jobId, 'run-0');
  assert.equal(stats.recentRuns.some((run) => run.jobId === 'other-job' || run.jobId === 'other-account'), false);
  // 12 条运行全部在 7 天窗口外：近 10 次仍可见（含最近 refused），7 天计数只剩 refused。
  assert.deepEqual(stats.stats7d, { ok: 0, failed: 0, refused: 1, total: 1, successRate: null });
  // 改用窗口内时间重跑：10 成功 1 普通失败 + 1 超时失败，另加最近 refused。
  f.sqlite.prepare('DELETE FROM batch_jobs').run();
  for (let index = 0; index < 12; index++) {
    const status = index === 1 ? { failed: 1 } : index === 2 ? { ok: 1, failed: 1, timedOut: 1 } : { ok: 1 };
    insert(`run-${index}`, jobId, now - index * 1000, status);
  }
  insert('old-run', jobId, now - 8 * 86_400_000, { ok: 1 });
  insert('other-job', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', now - 1000, { ok: 1 });
  insert('other-account', jobId, now - 1000, { ok: 1, account: 'someone-else' });
  const windowed = await queryScheduledJobRunStats(f.env, 'owner', jobId, {
    now,
    latestRefused: { at: now - 500 },
  });
  // 12 条窗口内：10 成功、index 1 失败、index 2 主机失败且超时 → 10 ok / 2 failed；最近 refused 另计。
  assert.deepEqual(windowed.stats7d, { ok: 10, failed: 2, refused: 1, total: 13, successRate: 83 });
  assert.equal(windowed.recentRuns.length, 10);
  assert.equal(windowed.recentRuns[0]!.status, 'refused');
  assert.equal(windowed.recentRuns[1]!.jobId, 'run-0');
  assert.equal(windowed.recentRuns[2]!.status, 'failed');
  assert.equal(windowed.recentRuns[3]!.status, 'failed');
  assert.equal(windowed.recentRuns.filter((run) => run.status === 'ok').length, 7);

  // 最近 refused 在 7 天窗口外：只进入近 10 次，不计入 7 天计数。
  const oldRefused = await queryScheduledJobRunStats(f.env, 'owner', jobId, {
    now,
    latestRefused: { at: now - 8 * 86_400_000 },
  });
  assert.deepEqual(oldRefused.stats7d, { ok: 10, failed: 2, refused: 0, total: 12, successRate: 83 });

  // 没有运行记录：成功率为 null。
  const empty = await queryScheduledJobRunStats(f.env, 'owner', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', { now });
  assert.deepEqual(empty, { recentRuns: [], stats7d: { ok: 0, failed: 0, refused: 0, total: 0, successRate: null } });
});
