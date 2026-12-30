import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

const bundle = await build({
  stdin: {
    contents: `export { default as worker } from './src/worker.ts';
      export { batchRoute, hostConnectConfig } from './src/accounts/batch.ts';
      export { encryptHost } from './src/accounts/crypto.ts';
      export { createCliToken } from './src/accounts/cli-tokens.ts';
      export { enableOtp, issueStepUpToken } from './src/accounts/security.ts';
      export { generateTotpSecret, totpCode } from './src/accounts/totp.ts';
      export { SSHSessionDO } from './src/backend/durable-object.ts';
      export { validateSnippet } from './src/accounts/snippets.ts';
      export { normalizeHostTags } from './src/accounts/host-payload.ts';
      export { apiFailure } from './src/accounts/http.ts';`,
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
  worker, batchRoute, hostConnectConfig, encryptHost, createCliToken, enableOtp, issueStepUpToken,
  generateTotpSecret, totpCode, SSHSessionDO, validateSnippet, normalizeHostTags, apiFailure,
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
    "SELECT action, target_type, target_id, source FROM audit_log WHERE action IN ('batch.exec','batch.exec.host_ok','batch.exec.host_failed','dangerous_command') ORDER BY rowid",
  ).all() as Array<{ action: string; target_type: string; target_id: string | null; source: string | null }>;
  return {
    sqlite, env, prepare, batchCalls, doCalls, insertHost, insertSnippet, createToken, workerCall, auditRows,
    setDoHandler(handler: typeof doHandler) { doHandler = handler; },
  };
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
