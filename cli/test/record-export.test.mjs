import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseRecordArgs, RECORD_SUBCOMMANDS } from '../lib/record.mjs';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));
const token = `edgessh_cli_${'A'.repeat(43)}`;
const cast = '{"version":2,"width":80,"height":24,"timestamp":1700000000,"title":"EdgeSSH session recording"}\n[0,"o","hello\\n"]\n';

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

test('record export 参数解析与 ID/输出路径校验', () => {
  assert.deepEqual(RECORD_SUBCOMMANDS, ['export']);
  assert.deepEqual(parseRecordArgs(['export', 'rec_1'], { output: 'out.cast' }), {
    sub: 'export', id: 'rec_1', output: 'out.cast', path: '/api/recording/rec_1/export',
  });
  assert.equal(parseRecordArgs(['export', 'a-b_C'], { output: '-' }).output, '-');
  assert.throws(() => parseRecordArgs([], { output: 'x' }), /Usage: edgessh record export/);
  assert.throws(() => parseRecordArgs(['list', 'rec_1'], { output: 'x' }), /Usage: edgessh record export/);
  assert.throws(() => parseRecordArgs(['export'], { output: 'x' }), /Usage: edgessh record export/);
  assert.throws(() => parseRecordArgs(['export', 'rec_1', 'extra'], { output: 'x' }), /Usage: edgessh record export/);
  for (const id of ['../bad', 'a/b', 'a b', 'a?b', '', 'x'.repeat(65)]) {
    assert.throws(() => parseRecordArgs(['export', id], { output: 'x' }), /Invalid recording id/, id);
  }
  assert.throws(() => parseRecordArgs(['export', 'rec_1'], {}), /requires -o <file>/);
  assert.throws(() => parseRecordArgs(['export', 'rec_1'], { output: '' }), /requires -o <file>/);
  assert.throws(() => parseRecordArgs(['export', 'rec_1'], { output: 'a\nb' }), /Invalid output path/);
});

test('edgessh record export 下载 asciicast 文件、写文件与 stdout，并遵循错误分类', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-record-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, 'missing-config.json');
  const output = join(directory, 'session.cast');
  const requests = [];
  const stepUpRequests = [];

  await server((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ authProvider: 'github' }));
      return;
    }
    if (request.method === 'POST' && request.url === '/api/security/step-up') {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        stepUpRequests.push({ body: JSON.parse(body), headers: request.headers });
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ token: 'step-up-token-1' }));
      });
      return;
    }
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    if (request.method !== 'GET') {
      response.writeHead(405, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: '不支持的请求方法。' }));
      return;
    }
    if (request.url === '/api/recording/rec-1/export') {
      response.writeHead(200, {
        'Content-Type': 'application/x-asciicast; charset=utf-8',
        'Content-Disposition': 'attachment; filename="edgessh-recording-rec-1.cast"',
        'Cache-Control': 'no-store',
      });
      response.end(cast);
      return;
    }
    if (request.url === '/api/recording/mfa-1/export') {
      if (request.headers['x-step-up-token'] !== 'step-up-token-1') {
        response.writeHead(403, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: '此操作需要二次验证码。', code: 'step_up_required', stepUp: 'otp' }));
        return;
      }
      response.writeHead(200, {
        'Content-Type': 'application/x-asciicast; charset=utf-8',
        'Content-Disposition': 'attachment; filename="edgessh-recording-mfa-1.cast"',
      });
      response.end(cast);
      return;
    }
    if (request.url === '/api/recording/forbidden-1/export') {
      response.writeHead(403, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'CLI 令牌无权访问此录制。' }));
      return;
    }
    if (request.url === '/api/recording/missing-1/export') {
      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: '录制不存在或已过期。' }));
      return;
    }
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: '录制不存在或已过期。' }));
  }, async (origin) => {
    const exported = await runCli(['record', 'export', 'rec-1', '-o', output, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(exported.code, 0, exported.stderr);
    assert.equal(exported.stderr, '');
    const summary = JSON.parse(exported.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.file, output);
    assert.equal(summary.filename, 'edgessh-recording-rec-1.cast');
    assert.equal(summary.contentType, 'application/x-asciicast; charset=utf-8');
    assert.equal(summary.bytes, Buffer.byteLength(cast));
    assert.equal(await readFile(output, 'utf8'), cast);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].url, '/api/recording/rec-1/export');
    assert.equal(requests[0].headers.authorization, `Bearer ${token}`);
    assert.equal(requests[0].headers.origin, origin);

    // -o - 将原始 .cast 写到 stdout（不加 JSON 摘要）；--json 与此互斥。
    const stdout = await runCli(['record', 'export', 'rec-1', '-o', '-', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(stdout.code, 0, stdout.stderr);
    assert.equal(stdout.stdout, cast);
    const stdoutJson = await runCli(['record', 'export', 'rec-1', '-o', '-', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(stdoutJson.code, 2);
    assert.match(stdoutJson.stderr, /--json cannot be used when record export writes to stdout/);

    // 启用 MFA 时按 step_up_required 自动兑换令牌并携带 X-Step-Up-Token 重试一次。
    const missingCode = await runCli(['record', 'export', 'mfa-1', '--output', join(directory, 'mfa.cast'), '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(missingCode.code, 3);
    assert.match(missingCode.stderr, /EDGESSH_STEP_UP_CODE/);
    const steppedUp = await runCli(
      ['record', 'export', 'mfa-1', '--output', join(directory, 'mfa.cast'), '--url', origin],
      { EDGESSH_CONFIG: config, EDGESSH_STEP_UP_CODE: '123456' },
    );
    assert.equal(steppedUp.code, 0, steppedUp.stderr);
    assert.equal(stepUpRequests.length, 1);
    assert.deepEqual(stepUpRequests[0].body, { code: '123456' });
    assert.equal(await readFile(join(directory, 'mfa.cast'), 'utf8'), cast);
    const retried = requests.filter((item) => item.url === '/api/recording/mfa-1/export');
    assert.equal(retried.at(-1).headers['x-step-up-token'], 'step-up-token-1');

    // 越权 403 归 auth(3)，不存在 404 归 remote(4)。
    const forbidden = await runCli(['record', 'export', 'forbidden-1', '-o', join(directory, 'x.cast'), '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(forbidden.code, 3);
    assert.equal(forbidden.stderr, 'edgessh: [auth] CLI 令牌无权访问此录制。\n');
    const forbiddenJson = await runCli(['record', 'export', 'forbidden-1', '-o', join(directory, 'x.cast'), '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(forbiddenJson.code, 3);
    assert.deepEqual(JSON.parse(forbiddenJson.stderr), { error: 'CLI 令牌无权访问此录制。', kind: 'auth' });
    const missing = await runCli(['record', 'export', 'missing-1', '-o', join(directory, 'x.cast'), '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(missing.code, 4);
    assert.equal(missing.stderr, 'edgessh: [remote] 录制不存在或已过期。\n');
  });
});

test('edgessh record export 选项校验在联网前拒绝非法组合', async () => {
  const base = ['--url', 'http://127.0.0.1:1'];
  const config = join(tmpdir(), 'edgessh-missing-config.json');
  const cases = [
    [['record', ...base], /Invalid command or arguments/],
    [['record', 'export', '../bad', '-o', 'x.cast', ...base], /Invalid recording id/],
    [['record', 'export', 'rec-1', ...base], /requires -o <file>/],
    [['record', 'export', 'rec-1', '-o', 'x.cast', '--force', ...base], /--force is not valid with record/],
    [['record', 'export', 'rec-1', '-o', 'x.cast', '--agent', ...base], /--agent is only valid for host connection commands/],
    [['history', 'list', '-o', 'x.cast', ...base], /-o\/--output is only valid with record export/],
  ];
  for (const [args, pattern] of cases) {
    const result = await runCli(args, { EDGESSH_CONFIG: config });
    assert.equal(result.code, 2, `${args.join(' ')} => ${result.stderr}`);
    assert.match(result.stderr, pattern);
  }
});
