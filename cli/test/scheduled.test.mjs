import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildScheduledRequest, parseScheduledArgs, scheduledRunFailed, SCHEDULED_SUBCOMMANDS,
} from '../lib/scheduled.mjs';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));
const token = `edgessh_cli_${'A'.repeat(43)}`;
const readToken = `edgessh_cli_${'B'.repeat(43)}`;
const jobId = '11111111-1111-4111-8111-111111111111';

async function server(handler, run) {
  const http = createServer(handler);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  try { await run(`http://127.0.0.1:${http.address().port}`); }
  finally {
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  }
}

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      env: { ...process.env, EDGESSH_CONFIG: env.EDGESSH_CONFIG, EDGESSH_TOKEN: env.EDGESSH_TOKEN ?? token, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('scheduled 参数解析与请求构造', () => {
  assert.deepEqual(SCHEDULED_SUBCOMMANDS, ['list', 'show', 'toggle', 'run']);
  assert.deepEqual(parseScheduledArgs(['list']), { sub: 'list' });
  assert.deepEqual(parseScheduledArgs(['show', jobId]), { sub: 'show', jobId });
  assert.deepEqual(parseScheduledArgs(['run', jobId.toUpperCase()]), { sub: 'run', jobId });
  assert.throws(() => parseScheduledArgs([]), /Usage: edgessh scheduled/);
  assert.throws(() => parseScheduledArgs(undefined), /Usage: edgessh scheduled/);
  assert.throws(() => parseScheduledArgs(['delete', jobId]), /Usage: edgessh scheduled/);
  assert.throws(() => parseScheduledArgs(['LIST']), /Usage: edgessh scheduled/);
  assert.throws(() => parseScheduledArgs(['list', jobId]), /Usage: edgessh scheduled list/);
  assert.throws(() => parseScheduledArgs(['show']), /Invalid scheduled job id/);
  assert.throws(() => parseScheduledArgs(['show', 'not-a-uuid']), /Invalid scheduled job id/);
  assert.throws(() => parseScheduledArgs(['show', `${jobId}/../x`]), /Invalid scheduled job id/);
  assert.throws(() => parseScheduledArgs(['run', jobId, 'extra']), /Usage: edgessh scheduled run/);

  assert.deepEqual(buildScheduledRequest({ sub: 'list' }), { sub: 'list', path: '/api/scheduled/jobs', body: undefined });
  assert.deepEqual(buildScheduledRequest({ sub: 'show', jobId }), { sub: 'show', path: `/api/scheduled/jobs/${jobId}`, body: undefined });
  assert.deepEqual(buildScheduledRequest({ sub: 'toggle', jobId }, { enabled: true }), {
    sub: 'toggle', path: `/api/scheduled/jobs/${jobId}/toggle`, body: { enabled: true },
  });
  assert.deepEqual(buildScheduledRequest({ sub: 'toggle', jobId }, { enabled: false }), {
    sub: 'toggle', path: `/api/scheduled/jobs/${jobId}/toggle`, body: { enabled: false },
  });
  assert.deepEqual(buildScheduledRequest({ sub: 'run', jobId }), { sub: 'run', path: `/api/scheduled/jobs/${jobId}/run`, body: {} });
  assert.throws(() => buildScheduledRequest({ sub: 'toggle', jobId }), /requires --enable or --disable/);
  assert.throws(() => buildScheduledRequest({ sub: 'toggle', jobId }, { enabled: 'yes' }), /requires --enable or --disable/);
  assert.throws(() => buildScheduledRequest({ sub: 'show', jobId: 'not-a-uuid' }), /Invalid scheduled job id/);
  assert.throws(() => buildScheduledRequest({ sub: 'run', jobId: `${jobId}/run` }), /Invalid scheduled job id/);
  assert.throws(() => buildScheduledRequest({ sub: 'remove', jobId }), /Usage: edgessh scheduled/);

  assert.equal(scheduledRunFailed({ status: 'ok', total: 2, ok: 2 }), false);
  for (const status of ['failed', 'refused', 'skipped', 'missing']) assert.equal(scheduledRunFailed({ status }), true);
  assert.equal(scheduledRunFailed(null), true);
  assert.equal(scheduledRunFailed('ok'), true);
  assert.equal(scheduledRunFailed({}), true);
});

test('edgessh scheduled list|show|toggle|run 调用现有定时任务接口并输出 JSON', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-scheduled-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, 'missing-config.json');
  const requests = [];
  let runSummary = { status: 'ok', runJobId: 'run-1', total: 2, ok: 2, failed: 0, skipped: 0, durationMs: 12 };
  const listPayload = {
    jobs: [{
      id: jobId, name: '每日检查', commandName: 'uptime', schedule: { type: 'interval', minutes: 15 },
      scheduleLabel: '每 15 分钟', enabled: true, hostCount: 2, dangerousConfirmed: false,
      lastRunAt: null, lastJobId: null, lastStatus: null, lastError: null, nextRunAt: 1_700_000_000_000,
      concurrency: 4, timeoutMs: 120_000, taskTimeoutMs: 30_000, maxOutputBytes: 65_536,
      createdAt: 1_600_000_000_000, updatedAt: 1_600_000_000_000,
    }],
    total: 1, limit: 20, offset: 0, hasMore: false, nextOffset: null,
  };
  const detailPayload = {
    id: jobId, name: '每日检查', commandName: 'uptime', schedule: { type: 'interval', minutes: 15 },
    scheduleLabel: '每 15 分钟', enabled: true, hostIds: ['h1', 'h2'], command: 'uptime',
    params: { service: 'nginx' }, dangerousConfirmed: false, concurrency: 4, timeoutMs: 120_000,
    taskTimeoutMs: 30_000, maxOutputBytes: 65_536,
  };
  await server((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ authProvider: 'github' }));
      return;
    }
    if (!request.url.startsWith('/api/scheduled/jobs')) {
      response.writeHead(404);
      response.end();
      return;
    }
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const parsed = body ? JSON.parse(body) : undefined;
      requests.push({ method: request.method, url: request.url, headers: request.headers, body: parsed });
      // 只读令牌调用 toggle：与网页一致的 403 权限错误。
      if (request.headers.authorization === `Bearer ${readToken}` && request.url.endsWith('/toggle')) {
        response.writeHead(403, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'CLI 令牌没有执行此操作的权限。' }));
        return;
      }
      const payload = request.url === '/api/scheduled/jobs' ? listPayload
        : request.url === `/api/scheduled/jobs/${jobId}` ? detailPayload
          : request.url.endsWith('/toggle') ? { jobId, enabled: parsed.enabled, nextRunAt: 1_700_000_000_000 }
            : request.url.endsWith('/run') ? runSummary
              : null;
      if (payload === null) {
        response.writeHead(404, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: '定时任务不存在。' }));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(payload));
    });
  }, async (origin) => {
    const list = await runCli(['scheduled', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(list.code, 0, list.stderr);
    assert.equal(list.stderr, '');
    assert.deepEqual(JSON.parse(list.stdout), listPayload);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].url, '/api/scheduled/jobs');
    assert.equal(requests[0].headers.authorization, `Bearer ${token}`);
    assert.equal(requests[0].headers.origin, origin);
    assert.equal(requests[0].body, undefined);

    const show = await runCli(['scheduled', 'show', jobId, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(show.code, 0, show.stderr);
    assert.deepEqual(JSON.parse(show.stdout), detailPayload);
    assert.equal(requests[1].method, 'GET');
    assert.equal(requests[1].url, `/api/scheduled/jobs/${jobId}`);

    const disabled = await runCli(['scheduled', 'toggle', jobId, '--disable', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(disabled.code, 0, disabled.stderr);
    assert.equal(JSON.parse(disabled.stdout).enabled, false);
    assert.equal(requests[2].method, 'POST');
    assert.equal(requests[2].url, `/api/scheduled/jobs/${jobId}/toggle`);
    assert.deepEqual(requests[2].body, { enabled: false });

    const enabled = await runCli(['scheduled', 'toggle', jobId, '--enable', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(enabled.code, 0, enabled.stderr);
    assert.deepEqual(requests[3].body, { enabled: true });

    const run = await runCli(['scheduled', 'run', jobId, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), runSummary);
    assert.equal(requests[4].method, 'POST');
    assert.equal(requests[4].url, `/api/scheduled/jobs/${jobId}/run`);
    assert.deepEqual(requests[4].body, {});

    // 运行摘要非 ok 时按 remote 失败退出；--json 输出结构化错误。
    runSummary = { status: 'refused', error: '危险命令未确认' };
    const refused = await runCli(['scheduled', 'run', jobId, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(refused.code, 4);
    assert.deepEqual(JSON.parse(refused.stdout), runSummary);
    assert.equal(refused.stderr, 'edgessh: [remote] Scheduled run finished with status refused\n');
    const refusedJson = await runCli(['scheduled', 'run', jobId, '--url', origin, '--json'], { EDGESSH_CONFIG: config });
    assert.equal(refusedJson.code, 4);
    assert.deepEqual(JSON.parse(refusedJson.stderr), { error: 'Scheduled run finished with status refused', kind: 'remote' });

    // 只读令牌调用 toggle：服务端 403 归为 auth，退出码 3。
    const forbidden = await runCli(['scheduled', 'toggle', jobId, '--enable', '--url', origin], {
      EDGESSH_CONFIG: config, EDGESSH_TOKEN: readToken,
    });
    assert.equal(forbidden.code, 3);
    assert.equal(forbidden.stdout, '');
    assert.equal(forbidden.stderr, 'edgessh: [auth] CLI 令牌没有执行此操作的权限。\n');
    const forbiddenJson = await runCli(['scheduled', 'toggle', jobId, '--enable', '--url', origin, '--json'], {
      EDGESSH_CONFIG: config, EDGESSH_TOKEN: readToken,
    });
    assert.equal(forbiddenJson.code, 3);
    assert.deepEqual(JSON.parse(forbiddenJson.stderr), { error: 'CLI 令牌没有执行此操作的权限。', kind: 'auth' });
  });
});

test('edgessh scheduled 选项校验在联网前拒绝非法组合', async () => {
  const base = ['--url', 'http://127.0.0.1:1'];
  const config = join(tmpdir(), 'edgessh-missing-config.json');
  const cases = [
    [['scheduled', ...base], /Usage: edgessh scheduled/],
    [['scheduled', 'delete', jobId, ...base], /Usage: edgessh scheduled/],
    [['scheduled', 'list', 'extra', ...base], /Usage: edgessh scheduled list/],
    [['scheduled', 'show', ...base], /Invalid scheduled job id/],
    [['scheduled', 'show', 'not-a-uuid', ...base], /Invalid scheduled job id/],
    [['scheduled', 'run', jobId, 'extra', ...base], /Invalid command or arguments/],
    [['scheduled', 'toggle', jobId, ...base], /requires --enable or --disable/],
    [['scheduled', 'toggle', jobId, '--enable', '--disable', ...base], /not both/],
    [['scheduled', 'list', '--enable', ...base], /only valid with scheduled toggle/],
    [['scheduled', 'run', jobId, '--disable', ...base], /only valid with scheduled toggle/],
    [['scheduled', 'list', '--limit', '5', ...base], /--limit is only valid with history list/],
    [['scheduled', 'list', '--force', ...base], /--force is not valid with scheduled or history/],
    [['scheduled', 'list', '--agent', ...base], /--agent is only valid for host connection commands/],
    [['scheduled', 'list', '--hosts', 'a', ...base], /only valid with runbook/],
    [['history', 'list', '--enable', ...base], /only valid with scheduled toggle/],
  ];
  for (const [args, pattern] of cases) {
    const result = await runCli(args, { EDGESSH_CONFIG: config });
    assert.equal(result.code, 2, `${args.join(' ')} => ${result.stderr}`);
    assert.match(result.stderr, pattern);
  }
  const json = await runCli(['scheduled', 'toggle', jobId, ...base, '--json'], { EDGESSH_CONFIG: config });
  assert.equal(json.code, 2);
  const parsed = JSON.parse(json.stderr);
  assert.equal(parsed.kind, 'usage');
  assert.match(parsed.error, /requires --enable or --disable/);
});
