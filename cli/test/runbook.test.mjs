import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildRunbookRequest, parseRunbookHosts, parseRunbookInteger, parseRunbookParams, readRunbookFile,
  runbookBatchFailed, RUNBOOK_FILE_MAX_BYTES,
} from '../lib/runbook.mjs';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));
const token = `edgessh_cli_${'A'.repeat(43)}`;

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

test('runbook 参数与请求体辅助函数校验边界', () => {
  assert.deepEqual(parseRunbookHosts('a, b'), ['a', 'b']);
  assert.deepEqual(parseRunbookHosts(['a,b', 'b', 'c']), ['a', 'b', 'c']);
  assert.throws(() => parseRunbookHosts(undefined), /--hosts is required/);
  assert.throws(() => parseRunbookHosts(''), /empty host selector/);
  assert.throws(() => parseRunbookHosts('a\nb'), /Invalid host selector/);
  assert.throws(() => parseRunbookHosts(Array.from({ length: 21 }, (_, index) => `h${index}`)), /at most 20 hosts/);

  assert.deepEqual(parseRunbookParams(undefined), {});
  assert.deepEqual(parseRunbookParams(['a=1', 'b=x=y']), { a: '1', b: 'x=y' });
  assert.deepEqual(parseRunbookParams('a='), { a: '' });
  assert.throws(() => parseRunbookParams(['a=1', 'a=2']), /Duplicate --param/);
  assert.throws(() => parseRunbookParams(['bad key=1']), /Invalid --param name/);
  assert.throws(() => parseRunbookParams(['noequals']), /KEY=VALUE/);
  assert.throws(() => parseRunbookParams(['a=\0']), /NUL/);
  assert.throws(() => parseRunbookParams([`a=${'x'.repeat(4097)}`]), /4096 bytes/);
  assert.throws(() => parseRunbookParams(Array.from({ length: 65 }, (_, index) => `k${index}=1`)), /at most 64/);

  assert.equal(parseRunbookInteger(undefined, '--x', 1, 5, 4), 4);
  assert.equal(parseRunbookInteger('3', '--x', 1, 5, 4), 3);
  for (const value of ['0', '6', '1.5', '-1', 'abc']) assert.throws(() => parseRunbookInteger(value, '--x', 1, 5, 4), /--x/);

  const runbookId = '11111111-1111-4111-8111-111111111111';
  assert.deepEqual(buildRunbookRequest({
    selector: 'deploy', hosts: ['a'], params: { x: '1' }, concurrency: 3, timeoutSeconds: 30,
    taskTimeoutSeconds: 10, maxOutputBytes: 2048, confirmDangerous: true,
  }), {
    hosts: ['a'], concurrency: 3, timeoutMs: 30_000, taskTimeoutMs: 10_000, maxOutputBytes: 2048,
    params: { x: '1' }, confirmDangerous: true, runbookName: 'deploy',
  });
  assert.equal(buildRunbookRequest({
    selector: runbookId, hosts: ['a'], params: {}, concurrency: 1, timeoutSeconds: 1,
    taskTimeoutSeconds: 1, maxOutputBytes: 1, confirmDangerous: false,
  }).runbookId, runbookId);
  assert.equal(buildRunbookRequest({
    selector: 'deploy', hosts: ['a'], params: {}, concurrency: 1, timeoutSeconds: 1,
    taskTimeoutSeconds: 1, maxOutputBytes: 1, confirmDangerous: false,
  }).params, undefined);
  assert.deepEqual(buildRunbookRequest({
    command: 'echo {{params.x}}', hosts: ['a'], params: { x: '1' }, concurrency: 1, timeoutSeconds: 1,
    taskTimeoutSeconds: 1, maxOutputBytes: 1, confirmDangerous: false,
  }).command, 'echo {{params.x}}');
  assert.throws(() => buildRunbookRequest({
    selector: 'deploy', command: 'uptime', hosts: ['a'], params: {}, concurrency: 1, timeoutSeconds: 1,
    taskTimeoutSeconds: 1, maxOutputBytes: 1, confirmDangerous: false,
  }), /not both/);
  assert.throws(() => buildRunbookRequest({
    hosts: ['a'], params: {}, concurrency: 1, timeoutSeconds: 1, taskTimeoutSeconds: 1, maxOutputBytes: 1,
    confirmDangerous: false,
  }), /Provide a runbook/);
  assert.throws(() => buildRunbookRequest({
    command: '   ', hosts: ['a'], params: {}, concurrency: 1, timeoutSeconds: 1, taskTimeoutSeconds: 1,
    maxOutputBytes: 1, confirmDangerous: false,
  }), /cannot be empty/);
  assert.throws(() => buildRunbookRequest({
    command: `echo ${'x'.repeat(4097)}`, hosts: ['a'], params: {}, concurrency: 1, timeoutSeconds: 1,
    taskTimeoutSeconds: 1, maxOutputBytes: 1, confirmDangerous: false,
  }), /4096 bytes/);

  assert.equal(runbookBatchFailed({ timedOut: true }), true);
  assert.equal(runbookBatchFailed({ summary: { failed: 1 }, results: [{ ok: true }] }), true);
  assert.equal(runbookBatchFailed({ summary: { failed: 0 }, results: [{ ok: false }] }), false);
  assert.equal(runbookBatchFailed({ results: [{ ok: true }, { ok: false }] }), true);
  assert.equal(runbookBatchFailed({ results: [{ ok: true }] }), false);
  assert.equal(runbookBatchFailed(null), true);
});

test('edgessh runbook 发送批量请求并输出 JSON；失败结果退出码为 4', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-runbook-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, 'missing-config.json');
  const requests = [];
  let responseBody = {
    jobId: 'job-1',
    results: [{ hostId: 'h1', name: 'a', ok: true, exitCode: 0, stdout: 'ok', stderr: '', durationMs: 5, steps: [], skipped: [] }],
    timedOut: false,
    durationMs: 5,
    summary: { total: 1, ok: 1, failed: 0, skipped: 0 },
  };
  await server((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ authProvider: 'github' }));
      return;
    }
    if (request.url === '/api/batch/exec') {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        requests.push({ headers: request.headers, body: JSON.parse(body) });
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(responseBody));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  }, async (origin) => {
    const success = await runCli([
      'runbook', 'deploy', '--url', origin, '--hosts', 'a,b', '--hosts', 'c', '--param', 'x=1',
      '--concurrency', '3', '--task-timeout', '10', '--timeout', '30', '--max-output', '2048', '--confirm-dangerous',
    ], { EDGESSH_CONFIG: config });
    assert.equal(success.code, 0, success.stderr);
    assert.equal(success.stderr, '');
    assert.equal(JSON.parse(success.stdout).jobId, 'job-1');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].headers.authorization, `Bearer ${token}`);
    assert.equal(requests[0].headers.origin, origin);
    assert.deepEqual(requests[0].body, {
      hosts: ['a', 'b', 'c'], concurrency: 3, timeoutMs: 30_000, taskTimeoutMs: 10_000,
      maxOutputBytes: 2048, params: { x: '1' }, confirmDangerous: true, runbookName: 'deploy',
    });

    responseBody = {
      jobId: 'job-2',
      results: [{ hostId: 'h1', name: 'a', ok: false, exitCode: 1, stdout: '', stderr: 'boom', durationMs: 2, steps: [], skipped: [] }],
      timedOut: false, durationMs: 2, summary: { total: 1, ok: 0, failed: 1, skipped: 0 },
    };
    const failed = await runCli([
      'runbook', '--command', 'echo {{params.x}}', '--hosts', 'a', '--param', 'x=1', '--url', origin,
    ], { EDGESSH_CONFIG: config });
    assert.equal(failed.code, 4);
    assert.match(failed.stderr, /\[remote\].*failed commands/);
    assert.equal(JSON.parse(failed.stdout).jobId, 'job-2');
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].body, {
      hosts: ['a'], concurrency: 4, timeoutMs: 120_000, taskTimeoutMs: 30_000,
      maxOutputBytes: 65_536, params: { x: '1' }, command: 'echo {{params.x}}',
    });
  });
});

test('edgessh runbook 危险命令 step-up：自动兑换一次性令牌并携带 X-Step-Up-Token 重试', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-runbook-stepup-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, 'missing-config.json');
  const batchHeaders = [];
  let batchCalls = 0;
  await server((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ authProvider: 'github' }));
      return;
    }
    if (request.url === '/api/security/step-up') {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        assert.deepEqual(JSON.parse(body), { code: '123456' });
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ token: 'step-token', expiresIn: 300 }));
      });
      return;
    }
    if (request.url === '/api/batch/exec') {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        batchCalls++;
        batchHeaders.push(request.headers);
        if (!request.headers['x-step-up-token']) {
          response.writeHead(403, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: '此操作需要二次验证码。', code: 'step_up_required' }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          jobId: 'job-3', results: [], timedOut: false, durationMs: 1,
          summary: { total: 0, ok: 0, failed: 0, skipped: 0 },
        }));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  }, async (origin) => {
    const result = await runCli(['runbook', '--command', 'reboot', '--hosts', 'a', '--url', origin], {
      EDGESSH_CONFIG: config, EDGESSH_STEP_UP_CODE: '123456',
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(batchCalls, 2);
    assert.equal(batchHeaders[0]['x-step-up-token'], undefined);
    assert.equal(batchHeaders[1]['x-step-up-token'], 'step-token');
  });
});

test('edgessh runbook 选项校验在联网前拒绝非法组合', async () => {
  const base = ['--url', 'http://127.0.0.1:1'];
  const cases = [
    [['runbook', 'deploy', ...base], /--hosts is required/],
    [['runbook', 'deploy', '--command', 'uptime', '--hosts', 'a', ...base], /not both/],
    [['runbook', '--hosts', 'a', ...base], /Provide a runbook/],
    [['runbook', 'deploy', '--hosts', 'a', '--concurrency', '6', ...base], /--concurrency/],
    [['runbook', 'deploy', '--hosts', 'a', '--task-timeout', '0', ...base], /--task-timeout/],
    [['runbook', 'deploy', '--hosts', 'a', '--max-output', '262145', ...base], /--max-output/],
    [['runbook', 'deploy', '--hosts', 'a', '--agent', ...base], /--agent is not supported/],
    [['runbook', 'deploy', '--hosts', 'a', '--timeout', '601', ...base], /--timeout/],
    [['exec', 'host', 'uptime', '--hosts', 'a', ...base], /only valid with runbook/],
    [['hosts', '--param', 'x=1', ...base], /only valid with runbook/],
    [['hosts', '--file', 'runbook.yaml', ...base], /only valid with runbook/],
  ];
  for (const [args, pattern] of cases) {
    const result = await runCli(args, { EDGESSH_CONFIG: join(tmpdir(), 'edgessh-missing-config.json') });
    assert.equal(result.code, 2, `${args.join(' ')} => ${result.stderr}`);
    assert.match(result.stderr, pattern);
  }
});

test('readRunbookFile 只做路径、类型与 64 KiB 预检，不在本地解析内容', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-runbook-read-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const yaml = 'name: deploy-check\nsteps:\n  - id: check\n    command: "uptime"\n';
  const file = join(directory, 'runbook.yaml');
  await writeFile(file, yaml, 'utf8');
  assert.equal(await readRunbookFile(file), yaml);

  const boundary = join(directory, 'boundary.yaml');
  await writeFile(boundary, 'x'.repeat(RUNBOOK_FILE_MAX_BYTES), 'utf8');
  assert.equal(Buffer.byteLength(await readRunbookFile(boundary), 'utf8'), RUNBOOK_FILE_MAX_BYTES);

  const oversized = join(directory, 'oversized.yaml');
  await writeFile(oversized, 'x'.repeat(RUNBOOK_FILE_MAX_BYTES + 1), 'utf8');
  // 本地不解析：语法错误的文本原样返回，由服务端 parseRunbook 给出 RunbookError。
  const broken = join(directory, 'broken.yaml');
  await writeFile(broken, 'steps:\n  - command: "unterminated\n', 'utf8');
  assert.equal(await readRunbookFile(broken), 'steps:\n  - command: "unterminated\n');

  for (const [target, pattern] of [
    [join(directory, 'missing.yaml'), /Cannot read runbook file/],
    [directory, /not a regular file/],
    [oversized, /exceeds 65536 bytes/],
    ['', /--file requires a path/],
    ['   ', /--file requires a path/],
    ['a\0b', /--file requires a path/],
    [undefined, /--file requires a path/],
  ]) {
    await assert.rejects(() => readRunbookFile(target), error => error.kind === 'usage' && pattern.test(error.message));
  }
});

test('runbook --file 请求体、互斥与内联文本上限', () => {
  const base = {
    hosts: ['a'], params: {}, concurrency: 1, timeoutSeconds: 1, taskTimeoutSeconds: 1,
    maxOutputBytes: 1, confirmDangerous: false,
  };
  assert.deepEqual(buildRunbookRequest({ ...base, runbook: 'steps: []' }), {
    hosts: ['a'], concurrency: 1, timeoutMs: 1000, taskTimeoutMs: 1000, maxOutputBytes: 1, runbook: 'steps: []',
  });
  assert.deepEqual(buildRunbookRequest({
    ...base, runbook: 'steps: []', params: { x: '1' }, confirmDangerous: true,
  }), {
    hosts: ['a'], concurrency: 1, timeoutMs: 1000, taskTimeoutMs: 1000, maxOutputBytes: 1,
    params: { x: '1' }, confirmDangerous: true, runbook: 'steps: []',
  });
  // 内联文本不做本地解析：空内容与语法错误都交给服务端返回 RunbookError。
  assert.equal(buildRunbookRequest({ ...base, runbook: '' }).runbook, '');
  assert.throws(() => buildRunbookRequest({ ...base, selector: 'deploy', runbook: 'steps: []' }), /not both/);
  assert.throws(() => buildRunbookRequest({ ...base, command: 'uptime', runbook: 'steps: []' }), /not both/);
  assert.throws(() => buildRunbookRequest({ ...base, runbook: 'a\0b' }), /NUL/);
  assert.throws(() => buildRunbookRequest({ ...base, runbook: 'x'.repeat(RUNBOOK_FILE_MAX_BYTES + 1) }), /exceeds 65536 bytes/);
  assert.throws(() => buildRunbookRequest({ ...base, runbook: 42 }), /must be text/);
});

test('edgessh runbook --file 提交内联 runbook 文本并透传服务端 RunbookError 与危险命令门禁', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-runbook-file-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, 'missing-config.json');
  const file = join(directory, 'runbook.yaml');
  const yaml = 'name: deploy-check\nsteps:\n  - id: check\n    command: "systemctl is-active {{params.service}}"\n';
  await writeFile(file, yaml, 'utf8');
  const requests = [];
  await server((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ authProvider: 'github' }));
      return;
    }
    if (request.url === '/api/batch/exec') {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        const parsed = JSON.parse(body);
        requests.push(parsed);
        if (parsed.runbook.includes('unterminated')) {
          response.writeHead(400, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: 'runbook 格式无效：YAML 字符串未闭合。' }));
          return;
        }
        if (/rm -rf/.test(parsed.runbook) && parsed.confirmDangerous !== true) {
          response.writeHead(403, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({
            error: '检测到危险命令（rm -rf），需要二次确认：启用 TOTP 后使用 step-up 验证，或显式传入 confirmDangerous: true。',
            code: 'dangerous_command_confirmation_required',
          }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          jobId: 'job-file',
          results: [{ hostId: 'h1', name: 'a', ok: true, exitCode: 0, stdout: 'active\n', stderr: '', durationMs: 5, steps: [], skipped: [] }],
          timedOut: false, durationMs: 5, summary: { total: 1, ok: 1, failed: 0, skipped: 0 },
        }));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  }, async (origin) => {
    const success = await runCli([
      'runbook', '--file', file, '--hosts', 'a,b', '--param', 'service=nginx', '--url', origin,
    ], { EDGESSH_CONFIG: config });
    assert.equal(success.code, 0, success.stderr);
    assert.equal(success.stderr, '');
    assert.equal(JSON.parse(success.stdout).jobId, 'job-file');
    assert.deepEqual(requests[0], {
      hosts: ['a', 'b'], concurrency: 4, timeoutMs: 120_000, taskTimeoutMs: 30_000,
      maxOutputBytes: 65_536, params: { service: 'nginx' }, runbook: yaml,
    });

    // 服务端 RunbookError 消息原样透传（本地不解析、不静默），退出码按 remote 分类。
    const broken = join(directory, 'broken.yaml');
    await writeFile(broken, 'steps:\n  - command: "unterminated\n', 'utf8');
    const invalid = await runCli(['runbook', '--file', broken, '--hosts', 'a', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(invalid.code, 4);
    assert.equal(invalid.stdout, '');
    assert.equal(invalid.stderr, 'edgessh: [remote] runbook 格式无效：YAML 字符串未闭合。\n');

    const invalidJson = await runCli(['runbook', '--file', broken, '--hosts', 'a', '--url', origin, '--json'], { EDGESSH_CONFIG: config });
    assert.equal(invalidJson.code, 4);
    assert.deepEqual(JSON.parse(invalidJson.stderr), { error: 'runbook 格式无效：YAML 字符串未闭合。', kind: 'remote' });

    // 危险命令：默认拒绝（服务端 403 归为 auth），--confirm-dangerous 放行并随请求体提交。
    const dangerous = join(directory, 'dangerous.yaml');
    await writeFile(dangerous, 'steps:\n  - id: clean\n    command: "rm -rf /tmp/x"\n', 'utf8');
    const denied = await runCli(['runbook', '--file', dangerous, '--hosts', 'a', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(denied.code, 3);
    assert.match(denied.stderr, /检测到危险命令（rm -rf）/);
    const confirmed = await runCli([
      'runbook', '--file', dangerous, '--hosts', 'a', '--url', origin, '--confirm-dangerous',
    ], { EDGESSH_CONFIG: config });
    assert.equal(confirmed.code, 0, confirmed.stderr);
    assert.equal(requests.at(-1).confirmDangerous, true);
  });
});

test('edgessh runbook --file 读取失败与互斥组合在联网前以 usage 拒绝', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-runbook-file-local-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, 'missing-config.json');
  const oversized = join(directory, 'oversized.yaml');
  await writeFile(oversized, 'x'.repeat(RUNBOOK_FILE_MAX_BYTES + 1), 'utf8');
  const valid = join(directory, 'runbook.yaml');
  await writeFile(valid, 'steps:\n  - command: uptime\n', 'utf8');
  // 指向不可达站点：退出码仍为 2 说明在联网前就已完成本地校验。
  const base = ['--hosts', 'a', '--url', 'http://127.0.0.1:1'];
  const cases = [
    [['runbook', '--file', join(directory, 'missing.yaml'), ...base], /Cannot read runbook file/],
    [['runbook', '--file', directory, ...base], /not a regular file/],
    [['runbook', '--file', oversized, ...base], /exceeds 65536 bytes/],
    [['runbook', 'deploy', '--file', valid, ...base], /not both/],
    [['runbook', '--command', 'uptime', '--file', valid, ...base], /not both/],
    [['runbook', '--file', valid, '--hosts', 'a', '--concurrency', '6', '--url', 'http://127.0.0.1:1'], /--concurrency/],
    [['runbook', '--file', join(directory, 'missing.yaml'), '--url', 'http://127.0.0.1:1'], /--hosts is required/],
  ];
  for (const [args, pattern] of cases) {
    const result = await runCli(args, { EDGESSH_CONFIG: config });
    assert.equal(result.code, 2, `${args.join(' ')} => ${result.stderr}`);
    assert.match(result.stderr, pattern);
  }
  const missingJson = await runCli(['runbook', '--file', join(directory, 'missing.yaml'), ...base, '--json'], { EDGESSH_CONFIG: config });
  assert.equal(missingJson.code, 2);
  const parsed = JSON.parse(missingJson.stderr);
  assert.equal(parsed.kind, 'usage');
  assert.match(parsed.error, /Cannot read runbook file/);
});
