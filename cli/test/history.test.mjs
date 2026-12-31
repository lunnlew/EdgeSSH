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
  buildHistoryRequest, parseHistoryArgs, parseHistoryLimit, HISTORY_MAX_LIMIT, HISTORY_SUBCOMMANDS,
} from '../lib/history.mjs';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));
const token = `edgessh_cli_${'A'.repeat(43)}`;
const jobId = '22222222-2222-4222-8222-222222222222';
const missingJobId = '99999999-9999-4999-8999-999999999999';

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

test('history 参数解析、limit 校验与请求构造', () => {
  assert.deepEqual(HISTORY_SUBCOMMANDS, ['list', 'show']);
  assert.equal(HISTORY_MAX_LIMIT, 50);
  assert.deepEqual(parseHistoryArgs(['list']), { sub: 'list' });
  assert.deepEqual(parseHistoryArgs(['show', jobId]), { sub: 'show', jobId });
  assert.deepEqual(parseHistoryArgs(['show', jobId.toUpperCase()]), { sub: 'show', jobId });
  assert.throws(() => parseHistoryArgs([]), /Usage: edgessh history/);
  assert.throws(() => parseHistoryArgs(undefined), /Usage: edgessh history/);
  assert.throws(() => parseHistoryArgs(['delete', jobId]), /Usage: edgessh history/);
  assert.throws(() => parseHistoryArgs(['list', jobId]), /Usage: edgessh history list/);
  assert.throws(() => parseHistoryArgs(['show']), /Invalid batch job id/);
  assert.throws(() => parseHistoryArgs(['show', 'not-a-uuid']), /Invalid batch job id/);
  assert.throws(() => parseHistoryArgs(['show', `${jobId}?limit=1`]), /Invalid batch job id/);
  assert.throws(() => parseHistoryArgs(['show', jobId, 'extra']), /Usage: edgessh history show/);

  assert.equal(parseHistoryLimit(undefined), undefined);
  assert.equal(parseHistoryLimit('1'), 1);
  assert.equal(parseHistoryLimit(' 50 '), 50);
  for (const value of ['0', '51', '-1', '1.5', 'abc', '', '1e2', '99999999999999999999']) {
    assert.throws(() => parseHistoryLimit(value), /--limit must be an integer in 1\.\.50/, `limit ${JSON.stringify(value)}`);
  }

  assert.deepEqual(buildHistoryRequest({ sub: 'list' }), { sub: 'list', path: '/api/batch/history', body: undefined });
  assert.deepEqual(buildHistoryRequest({ sub: 'list' }, { limit: 5 }), { sub: 'list', path: '/api/batch/history?limit=5', body: undefined });
  assert.deepEqual(buildHistoryRequest({ sub: 'show', jobId }), { sub: 'show', path: `/api/batch/history/${jobId}`, body: undefined });
  assert.throws(() => buildHistoryRequest({ sub: 'list' }, { limit: 0 }), /--limit/);
  assert.throws(() => buildHistoryRequest({ sub: 'show', jobId: 'not-a-uuid' }), /Invalid batch job id/);
  assert.throws(() => buildHistoryRequest({ sub: 'show', jobId: `${jobId}?limit=1` }), /Invalid batch job id/);
  assert.throws(() => buildHistoryRequest({ sub: 'purge', jobId }), /Usage: edgessh history/);
});

test('edgessh history list|show 读取批量历史接口并原样输出字段', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-history-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, 'missing-config.json');
  const requests = [];
  const listPayload = {
    jobs: [{
      jobId, source: 'runbook', commandName: 'deploy-check', hostCount: 2, okCount: 1, failedCount: 1,
      skippedCount: 1, timedOut: false, durationMs: 42, createdAt: 1_700_000_000_000, expiresAt: 1_702_592_000_000,
    }],
    total: 1, limit: 20, offset: 0, hasMore: false, nextOffset: null, retentionDays: 30,
  };
  const detailPayload = {
    job: {
      jobId, source: 'runbook', commandName: 'deploy-check', hostCount: 2, okCount: 1, failedCount: 1,
      skippedCount: 1, timedOut: false, durationMs: 42, createdAt: 1_700_000_000_000, expiresAt: 1_702_592_000_000,
    },
    hosts: [
      {
        hostId: 'h1', name: 'web-1', ok: true, exitCode: 0, durationMs: 20, error: null,
        stdout: 'active\n', stderr: '', truncated: false, skipped: [], timedOut: false,
      },
      {
        hostId: 'h2', name: 'web-2', ok: false, exitCode: 1, durationMs: 22, error: 'command failed',
        stdout: `${'x'.repeat(64)}…[输出已截断]`, stderr: 'boom\n', truncated: true,
        skipped: [{ id: 'restart', reason: 'condition' }], timedOut: false,
      },
    ],
  };
  await server((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ authProvider: 'github' }));
      return;
    }
    if (!request.url.startsWith('/api/batch/history')) {
      response.writeHead(404);
      response.end();
      return;
    }
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    if (request.method !== 'GET') {
      response.writeHead(405, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: '不支持此请求方法。' }));
      return;
    }
    if (request.url === '/api/batch/history' || request.url === '/api/batch/history?limit=5') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(listPayload));
      return;
    }
    if (request.url === `/api/batch/history/${jobId}`) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(detailPayload));
      return;
    }
    if (request.url === `/api/batch/history/${missingJobId}`) {
      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: '批量任务不存在。' }));
      return;
    }
    response.writeHead(403, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: 'CLI 令牌无权访问此批量任务。' }));
  }, async (origin) => {
    const list = await runCli(['history', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(list.code, 0, list.stderr);
    assert.equal(list.stderr, '');
    assert.deepEqual(JSON.parse(list.stdout), listPayload);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].url, '/api/batch/history');
    assert.equal(requests[0].headers.authorization, `Bearer ${token}`);
    assert.equal(requests[0].headers.origin, origin);

    const limited = await runCli(['history', 'list', '--limit', '5', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(limited.code, 0, limited.stderr);
    assert.deepEqual(JSON.parse(limited.stdout), listPayload);
    assert.equal(requests[1].url, '/api/batch/history?limit=5');

    // show 输出与 GET /api/batch/history/<id> 字段一致（含每主机截断摘要与 truncated 标记）。
    const show = await runCli(['history', 'show', jobId, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(show.code, 0, show.stderr);
    assert.deepEqual(JSON.parse(show.stdout), detailPayload);
    assert.equal(JSON.parse(show.stdout).hosts[1].truncated, true);
    assert.equal(requests[2].url, `/api/batch/history/${jobId}`);

    // 退出码遵循 2/3/4/5 规范：404 归 remote(4)，越权 403 归 auth(3)。
    const missing = await runCli(['history', 'show', missingJobId, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(missing.code, 4);
    assert.equal(missing.stdout, '');
    assert.equal(missing.stderr, 'edgessh: [remote] 批量任务不存在。\n');
    const missingJson = await runCli(['history', 'show', missingJobId, '--url', origin, '--json'], { EDGESSH_CONFIG: config });
    assert.equal(missingJson.code, 4);
    assert.deepEqual(JSON.parse(missingJson.stderr), { error: '批量任务不存在。', kind: 'remote' });

    const forbidden = await runCli(['history', 'show', '33333333-3333-4333-8333-333333333333', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(forbidden.code, 3);
    assert.equal(forbidden.stdout, '');
    assert.equal(forbidden.stderr, 'edgessh: [auth] CLI 令牌无权访问此批量任务。\n');
    const forbiddenJson = await runCli(['history', 'show', '33333333-3333-4333-8333-333333333333', '--url', origin, '--json'], { EDGESSH_CONFIG: config });
    assert.equal(forbiddenJson.code, 3);
    assert.deepEqual(JSON.parse(forbiddenJson.stderr), { error: 'CLI 令牌无权访问此批量任务。', kind: 'auth' });
  });
});

test('edgessh history 选项校验在联网前拒绝非法组合', async () => {
  const base = ['--url', 'http://127.0.0.1:1'];
  const config = join(tmpdir(), 'edgessh-missing-config.json');
  const cases = [
    [['history', ...base], /Usage: edgessh history/],
    [['history', 'purge', jobId, ...base], /Usage: edgessh history/],
    [['history', 'list', 'extra', ...base], /Usage: edgessh history list/],
    [['history', 'show', ...base], /Invalid batch job id/],
    [['history', 'show', 'not-a-uuid', ...base], /Invalid batch job id/],
    [['history', 'show', jobId, 'extra', ...base], /Invalid command or arguments/],
    [['history', 'list', '--limit', '0', ...base], /--limit must be an integer in 1\.\.50/],
    [['history', 'list', '--limit', '51', ...base], /--limit must be an integer in 1\.\.50/],
    [['history', 'list', '--limit', 'abc', ...base], /--limit must be an integer in 1\.\.50/],
    [['history', 'show', jobId, '--limit', '5', ...base], /--limit is only valid with history list/],
    [['history', 'list', '--force', ...base], /--force is not valid with scheduled or history/],
    [['history', 'list', '--agent', ...base], /--agent is only valid for host connection commands/],
    [['history', 'list', '--command', 'uptime', ...base], /only valid with runbook/],
  ];
  for (const [args, pattern] of cases) {
    const result = await runCli(args, { EDGESSH_CONFIG: config });
    assert.equal(result.code, 2, `${args.join(' ')} => ${result.stderr}`);
    assert.match(result.stderr, pattern);
  }
  const json = await runCli(['history', 'list', '--limit', '0', ...base, '--json'], { EDGESSH_CONFIG: config });
  assert.equal(json.code, 2);
  const parsed = JSON.parse(json.stderr);
  assert.equal(parsed.kind, 'usage');
  assert.match(parsed.error, /--limit must be an integer in 1\.\.50/);
});
