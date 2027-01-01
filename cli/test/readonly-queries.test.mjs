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
  FORWARD_RULES_SUBCOMMANDS, HEALTH_DEFAULT_RANGE, HEALTH_RANGES, KEYCHAIN_CERTIFICATE_MAX_BYTES,
  KEYCHAIN_PUBLIC_KEY_MAX_BYTES, KEYCHAIN_SUBCOMMANDS, RECORDINGS_DEFAULT_LIMIT, RECORDINGS_MAX_LIMIT,
  RECORDINGS_SUBCOMMANDS, SNIPPETS_SUBCOMMANDS, SNIPPET_CONTENT_MAX_BYTES, formatForwardRules, formatHealth,
  formatKeychainList, formatRecordingsList, formatSnippetList, parseForwardRulesArgs, parseHealthArgs,
  parseKeychainArgs, parseRecordingsArgs, parseSnippetsArgs, truncateUtf8,
} from '../lib/queries.mjs';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));
const token = `edgessh_cli_${'Q'.repeat(43)}`;
const SNIPPET_ID = '11111111-1111-4111-8111-111111111111';
const LONG_SNIPPET_ID = '22222222-2222-4222-8222-222222222222';
const MISSING_ID = '99999999-9999-4999-8999-999999999999';
const KEY_ID = '33333333-3333-4333-8333-333333333333';
const HOST_ID = '44444444-4444-4444-8444-444444444444';
const RULE_ID = '55555555-5555-4555-8555-555555555555';
const RECORDING_ID = 'rec_abc_123';
const MISSING_RECORDING_ID = 'rec_missing';
const LONG_RUNBOOK = 'R'.repeat(20_000);
const KEY_TYPE = 'ssh-ed25519';
const LONG_PUBLIC_KEY = `${KEY_TYPE} ${'A'.repeat(5_000)}`;
const PRIVATE_KEY_SECRET = 'SECRET_PRIVATE_KEY_MATERIAL';
const PASSPHRASE_SECRET = 'SECRET_PASSPHRASE_VALUE';

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const childEnv = {
      ...process.env, EDGESSH_CONFIG: env.EDGESSH_CONFIG, EDGESSH_TOKEN: env.EDGESSH_TOKEN ?? token,
      EDGESSH_NO_DAEMON: '1', ...env,
    };
    if (!Object.hasOwn(env, 'EDGESSH_TOKEN')) childEnv.EDGESSH_TOKEN = token;
    if (env.EDGESSH_STEP_UP_CODE === undefined) delete childEnv.EDGESSH_STEP_UP_CODE;
    const child = spawn(process.execPath, [bin, ...args], { env: childEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function withServer(handler, run) {
  const http = createServer(handler);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  try { return await run(`http://127.0.0.1:${http.address().port}`); }
  finally {
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  }
}

function healthPayload(range) {
  const to = 1_700_000_000_000;
  const from = to - 24 * 60 * 60 * 1000;
  return {
    hostId: HOST_ID,
    range,
    from,
    to,
    retentionDays: 30,
    summary: {
      samples: 100, onlineSamples: 95, offlineSamples: 3, unknownSamples: 2,
      onlineRate: 0.95, avgLatencyMs: 42.5, p50LatencyMs: 40, p95LatencyMs: 120,
      offlineEvents: 2, offlineDurationMs: 60_000, ongoingEvents: 0,
    },
    daily: [{
      day: '2023-11-14', samples: 100, onlineSamples: 95, offlineSamples: 3, unknownSamples: 2,
      onlineRate: 0.95, avgLatencyMs: 42.5, p50LatencyMs: 40, p95LatencyMs: 120,
      offlineEvents: 2, offlineDurationMs: 60_000,
    }],
    weekly: [],
    events: [{
      id: 'event-1', startedAt: from + 1000, endedAt: from + 61_000, durationMs: 60_000,
      ongoing: false, samples: 3, detail: 'timeout', scope: 'target',
    }],
  };
}

function recordingMetadata(id, overrides = {}) {
  return {
    id, hostId: HOST_ID, sessionId: 'session-1', mode: 'terminal', storage: 'd1', status: 'complete',
    sizeBytes: 2048, chunkCount: 2, startedAt: 1_700_000_000_000, endedAt: 1_700_000_010_000,
    expiresAt: 1_700_000_600_000, redactedCount: 1, truncated: false, ...overrides,
  };
}

async function fixtureApi(state = {}) {
  const data = {
    snippets: state.snippets ?? [
      { id: SNIPPET_ID, name: 'deploy', command: 'systemctl status nginx', updatedAt: 1_700_000_000_000 },
      { id: LONG_SNIPPET_ID, name: 'long-runbook', command: 'echo start', runbook: LONG_RUNBOOK, updatedAt: 1_700_000_000_001 },
    ],
    keys: state.keys ?? [{
      id: KEY_ID, name: 'Production key', publicKey: LONG_PUBLIC_KEY, fingerprint: 'SHA256:abc123',
      certificate: `${KEY_TYPE}-cert-v01 AAAACertificateData`, updatedAt: 1_700_000_000_000,
      privateKey: PRIVATE_KEY_SECRET, passphrase: PASSPHRASE_SECRET,
    }],
    diagnostics: state.diagnostics ?? {
      checkedAt: 1_700_000_000_000,
      summary: { total: 1, ok: 0, warning: 1, error: 0, issues: 1 },
      keys: [{
        id: KEY_ID, name: 'Production key', keyType: 'ed25519', bits: 256, fingerprint: 'SHA256:abc123',
        updatedAt: 1_700_000_000_000, status: 'warning', parse: 'ok', passphrase: 'valid',
        issues: [{ code: 'certificate_expiring', severity: 'warning', message: 'expiring' }],
        certificate: { state: 'expiring', daysRemaining: 10, principals: ['prod'] },
        hosts: [{ id: HOST_ID, name: 'prod', host: '10.0.0.1', port: 22 }],
        privateKey: PRIVATE_KEY_SECRET,
      }],
    },
    recordings: state.recordings ?? [
      recordingMetadata(RECORDING_ID),
      recordingMetadata('rec_second'),
      recordingMetadata('rec_third', { mode: 'exec', status: 'truncated', truncated: true }),
    ],
    recordingDetail: state.recordingDetail ?? {
      recording: recordingMetadata(RECORDING_ID, { truncated: true }),
      events: [
        { t: 0, s: 't', d: 'SECRET_TERMINAL_OUTPUT' },
        { t: 1.25, s: 'o', d: 'stdout' },
        { t: 2.5, s: 'e', d: 'stderr' },
        { t: 3, s: 't', d: 'more output' },
      ],
      truncated: true,
    },
    hosts: state.hosts ?? [{
      id: HOST_ID, name: 'prod', host: '10.0.0.1', port: 22, username: 'root',
      authMethod: 'publickey', hasCredential: true,
    }],
    rules: state.rules ?? [{
      id: RULE_ID, name: 'Web UI', hostId: HOST_ID, port: 8080, mode: 'trusted',
      updatedAt: 1_700_000_000_000, password: 'SECRET_RULE_PASSWORD', credential: 'SECRET_RULE_CREDENTIAL',
    }],
  };
  let stepUpToken = null;
  let diagnosticsRequested = state.requireStepUp ? 0 : 1;
  const requests = [];
  const writes = [];
  const handler = (request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const url = new URL(request.url, 'http://127.0.0.1');
      requests.push({ method: request.method, url: request.url, path: url.pathname, headers: request.headers, body });
      if (request.method !== 'GET') writes.push({ method: request.method, path: url.pathname, body });
      if (state.responder?.(request, url, response, body)) return;
      const json = (status, value, headers = {}) => {
        response.writeHead(status, { 'content-type': 'application/json', ...headers });
        response.end(JSON.stringify(value));
      };
      if (url.pathname === '/api/health') return json(200, { authProvider: 'github' });
      if (url.pathname === '/api/snippets' && request.method === 'GET') return json(200, { snippets: data.snippets });
      if (url.pathname.startsWith('/api/snippets/') && request.method === 'GET') {
        const id = url.pathname.slice('/api/snippets/'.length);
        const snippet = data.snippets.find((item) => item.id === id);
        return snippet ? json(200, { snippet }) : json(404, { error: '片段不存在，请刷新列表。' });
      }
      if (url.pathname === '/api/keychain' && request.method === 'GET') return json(200, { keys: data.keys });
      if (url.pathname === '/api/keychain/diagnostics' && request.method === 'GET') {
        if (state.requireStepUp && diagnosticsRequested++ === 0) {
          return json(403, { error: '需要二次验证。', code: 'step_up_required' });
        }
        if (state.requireStepUp && request.headers['x-step-up-token'] !== stepUpToken) {
          return json(403, { error: '二次验证令牌无效。', code: 'step_up_required' });
        }
        return json(200, data.diagnostics);
      }
      if (url.pathname === '/api/security/step-up' && request.method === 'POST') {
        const parsed = JSON.parse(body || '{}');
        if (parsed.code !== '123456') return json(401, { error: '二次验证码无效。' });
        stepUpToken = 'step-up-token-1';
        return json(200, { token: stepUpToken });
      }
      if (url.pathname === '/api/recordings' && request.method === 'GET') return json(200, { recordings: data.recordings });
      if (url.pathname === `/api/recording/${RECORDING_ID}` && request.method === 'GET') return json(200, data.recordingDetail);
      if (url.pathname.startsWith('/api/recording/')) return json(404, { error: '录制不存在或已过期。' });
      if (url.pathname === '/api/hosts' && request.method === 'GET') return json(200, { hosts: data.hosts });
      if (url.pathname === `/api/host-health/${HOST_ID}` && request.method === 'GET') {
        return json(200, healthPayload(url.searchParams.get('range') || '7d'));
      }
      if (url.pathname.startsWith('/api/host-health/')) return json(404, { error: '主机不存在。' });
      if (url.pathname === '/api/forward-rules' && request.method === 'GET') return json(200, { rules: data.rules });
      return json(404, { error: 'not found' });
    });
  };
  return {
    data, requests, writes, handler,
    get stepUpToken() { return stepUpToken; },
  };
}

async function withFixture(state, run) {
  const api = await fixtureApi(state);
  return withServer(api.handler, async (origin) => run(origin, api));
}

async function configPath(context) {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-readonly-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'config.json');
}

test('queries 参数解析、limit/range 边界与 UTF-8 截断', () => {
  assert.deepEqual(SNIPPETS_SUBCOMMANDS, ['list', 'show']);
  assert.deepEqual(KEYCHAIN_SUBCOMMANDS, ['list', 'show', 'diagnostics']);
  assert.deepEqual(RECORDINGS_SUBCOMMANDS, ['list', 'show']);
  assert.deepEqual(FORWARD_RULES_SUBCOMMANDS, ['list']);
  assert.deepEqual(HEALTH_RANGES, ['24h', '7d', '30d', '90d']);
  assert.equal(HEALTH_DEFAULT_RANGE, '7d');
  assert.equal(RECORDINGS_DEFAULT_LIMIT, 20);
  assert.equal(RECORDINGS_MAX_LIMIT, 50);
  assert.equal(SNIPPET_CONTENT_MAX_BYTES, 16 * 1024);
  assert.equal(KEYCHAIN_PUBLIC_KEY_MAX_BYTES, 4 * 1024);
  assert.equal(KEYCHAIN_CERTIFICATE_MAX_BYTES, 8 * 1024);

  assert.deepEqual(parseSnippetsArgs(['list']), { sub: 'list' });
  assert.deepEqual(parseSnippetsArgs(['show', 'deploy']), { sub: 'show', selector: 'deploy' });
  assert.deepEqual(parseSnippetsArgs(['show', SNIPPET_ID]), { sub: 'show', selector: SNIPPET_ID });
  assert.throws(() => parseSnippetsArgs([]), /Usage: edgessh snippets/);
  assert.throws(() => parseSnippetsArgs(['list', 'extra']), /Usage: edgessh snippets list/);
  assert.throws(() => parseSnippetsArgs(['show']), /Usage: edgessh snippets show/);
  assert.throws(() => parseSnippetsArgs(['show', ' ']), /Invalid snippet selector/);
  assert.throws(() => parseSnippetsArgs(['delete', SNIPPET_ID]), /Usage: edgessh snippets/);

  assert.deepEqual(parseKeychainArgs(['list']), { sub: 'list' });
  assert.deepEqual(parseKeychainArgs(['diagnostics']), { sub: 'diagnostics' });
  assert.deepEqual(parseKeychainArgs(['show', KEY_ID.toUpperCase()]), { sub: 'show', id: KEY_ID });
  assert.throws(() => parseKeychainArgs(['show', 'not-a-uuid']), /Invalid keychain key id/);
  assert.throws(() => parseKeychainArgs(['list', 'extra']), /Usage: edgessh keychain list/);
  assert.throws(() => parseKeychainArgs(['diagnostics', 'extra']), /Usage: edgessh keychain diagnostics/);
  assert.throws(() => parseKeychainArgs(['remove', KEY_ID]), /Usage: edgessh keychain/);

  assert.deepEqual(parseRecordingsArgs(['list']), { sub: 'list', limit: 20 });
  assert.deepEqual(parseRecordingsArgs(['list'], { limit: '1' }), { sub: 'list', limit: 1 });
  assert.deepEqual(parseRecordingsArgs(['list'], { limit: ' 50 ' }), { sub: 'list', limit: 50 });
  assert.deepEqual(parseRecordingsArgs(['show', RECORDING_ID]), { sub: 'show', id: RECORDING_ID });
  for (const value of ['0', '51', '-1', '1.5', 'abc', '', '1e2', '99999999999999999999']) {
    assert.throws(() => parseRecordingsArgs(['list'], { limit: value }), /--limit must be an integer in 1\.\.50/, `limit ${JSON.stringify(value)}`);
  }
  assert.throws(() => parseRecordingsArgs(['show', RECORDING_ID], { limit: '1' }), /Usage: edgessh recordings show/);
  assert.throws(() => parseRecordingsArgs(['show', 'bad/id']), /Invalid recording id/);
  assert.throws(() => parseRecordingsArgs(['export', RECORDING_ID]), /Usage: edgessh recordings/);
  assert.throws(() => parseRecordingsArgs(['list', 'extra']), /Usage: edgessh recordings list/);

  assert.deepEqual(parseHealthArgs(['prod']), { host: 'prod', range: '7d' });
  assert.deepEqual(parseHealthArgs([HOST_ID], { range: ' 24H ' }), { host: HOST_ID, range: '24h' });
  for (const range of ['4h', '1y', '']) assert.throws(() => parseHealthArgs(['prod'], { range }), /--range must be one of/);
  assert.throws(() => parseHealthArgs([]), /Usage: edgessh health/);
  assert.throws(() => parseHealthArgs(['a', 'b']), /Usage: edgessh health/);
  assert.throws(() => parseHealthArgs(['bad\nhost']), /Invalid host selector/);

  assert.deepEqual(parseForwardRulesArgs(['list']), { sub: 'list' });
  assert.throws(() => parseForwardRulesArgs([]), /Usage: edgessh forward-rules list/);
  assert.throws(() => parseForwardRulesArgs(['show', RULE_ID]), /Usage: edgessh forward-rules list/);

  assert.deepEqual(truncateUtf8('abc', 10), { text: 'abc', truncated: false, originalBytes: 3 });
  assert.deepEqual(truncateUtf8('你', 3), { text: '你', truncated: false, originalBytes: 3 });
  assert.deepEqual(truncateUtf8('你', 2), { text: '', truncated: true, originalBytes: 3 });
  assert.deepEqual(truncateUtf8('你好', 4), { text: '你', truncated: true, originalBytes: 6 });

  assert.equal(formatSnippetList([]), 'No snippets.\n');
  assert.equal(formatKeychainList([]), 'No keys.\n');
  assert.equal(formatRecordingsList({ recordings: [], total: 0, limit: 20, hasMore: false }), 'No recordings (total 0).\n');
  assert.equal(formatForwardRules([]), 'No forward rules.\n');
  assert.match(formatHealth(healthPayload('24h')), /Availability: 95\.0%/);
});

test('edgessh snippets list/show 输出人类可读与 --json，并对长内容截断', async (context) => {
  const config = await configPath(context);
  await withFixture({}, async (origin, api) => {
    const listText = await runCli(['snippets', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(listText.code, 0, listText.stderr);
    assert.equal(listText.stderr, '');
    assert.match(listText.stdout, /Snippets \(2\):/);
    assert.match(listText.stdout, /deploy/);
    const listJson = await runCli(['snippets', 'list', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(listJson.code, 0, listJson.stderr);
    const parsed = JSON.parse(listJson.stdout);
    assert.equal(parsed.snippets.length, 2);
    assert.equal(parsed.snippets[1].runbook, LONG_RUNBOOK);
    assert.equal(api.requests.filter((r) => r.path === '/api/snippets').every((r) => r.headers.authorization === `Bearer ${token}`), true);

    const showById = await runCli(['snippets', 'show', SNIPPET_ID, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(showById.code, 0, showById.stderr);
    assert.match(showById.stdout, /Name: deploy/);
    assert.match(showById.stdout, /systemctl status nginx/);
    assert.ok(api.requests.some((r) => r.path === `/api/snippets/${SNIPPET_ID}`));

    const showByName = await runCli(['snippets', 'show', 'long-runbook', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(showByName.code, 0, showByName.stderr);
    const longJson = JSON.parse(showByName.stdout);
    assert.equal(longJson.snippet.runbook, LONG_RUNBOOK);

    const showLongText = await runCli(['snippets', 'show', LONG_SNIPPET_ID, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(showLongText.code, 0, showLongText.stderr);
    assert.equal(showLongText.stdout.includes(LONG_RUNBOOK), false);
    assert.match(showLongText.stdout, /runbook truncated: showing first 16384 of 20000 bytes/);

    const missing = await runCli(['snippets', 'show', MISSING_ID, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(missing.code, 4);
    assert.match(missing.stderr, /^edgessh: \[remote\] 片段不存在/);
    const missingJson = await runCli(['snippets', 'show', MISSING_ID, '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(missingJson.code, 4);
    assert.deepEqual(JSON.parse(missingJson.stderr), { error: '片段不存在，请刷新列表。', kind: 'remote' });
    const missingName = await runCli(['snippets', 'show', 'no-such-snippet', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(missingName.code, 4);
    assert.match(missingName.stderr, /Snippet not found/);
    assert.equal(api.writes.length, 0);
  });
});

test('edgessh snippets 空列表与重名歧义', async (context) => {
  const config = await configPath(context);
  await withFixture({ snippets: [
    { id: SNIPPET_ID, name: 'dup', command: 'echo a', updatedAt: 1 },
    { id: LONG_SNIPPET_ID, name: 'dup', command: 'echo b', updatedAt: 2 },
  ] }, async (origin) => {
    const ambiguous = await runCli(['snippets', 'show', 'dup', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(ambiguous.code, 2);
    assert.match(ambiguous.stderr, /ambiguous/);
  });
  await withFixture({ snippets: [] }, async (origin) => {
    const empty = await runCli(['snippets', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(empty.code, 0, empty.stderr);
    assert.equal(empty.stdout, 'No snippets.\n');
    const emptyJson = await runCli(['snippets', 'list', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(emptyJson.code, 0, emptyJson.stderr);
    assert.deepEqual(JSON.parse(emptyJson.stdout), { snippets: [] });
  });
});

test('edgessh keychain list/show 只输出公开元数据，绝不泄露私钥或口令', async (context) => {
  const config = await configPath(context);
  await withFixture({}, async (origin, api) => {
    const listText = await runCli(['keychain', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(listText.code, 0, listText.stderr);
    assert.match(listText.stdout, /Keys \(1\):/);
    assert.match(listText.stdout, /type=\S+/);
    assert.match(listText.stdout, /SHA256:abc123/);
    assert.doesNotMatch(listText.stdout, /SECRET_PRIVATE_KEY|SECRET_PASSPHRASE|privateKey|passphrase/);

    const listJson = await runCli(['keychain', 'list', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(listJson.code, 0, listJson.stderr);
    const parsed = JSON.parse(listJson.stdout);
    assert.equal(parsed.keys.length, 1);
    assert.equal(parsed.keys[0].id, KEY_ID);
    assert.equal(parsed.keys[0].publicKey, LONG_PUBLIC_KEY);
    assert.equal(parsed.keys[0].hasCertificate, true);
    assert.equal(listJson.stdout.includes('SECRET_PRIVATE_KEY'), false);
    assert.equal(listJson.stdout.includes('SECRET_PASSPHRASE'), false);
    assert.equal(Object.hasOwn(parsed.keys[0], 'privateKey'), false);
    assert.equal(Object.hasOwn(parsed.keys[0], 'passphrase'), false);

    const showText = await runCli(['keychain', 'show', KEY_ID, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(showText.code, 0, showText.stderr);
    assert.match(showText.stdout, /Fingerprint: SHA256:abc123/);
    assert.equal(showText.stdout.includes('A'.repeat(5_000)), false);
    assert.match(showText.stdout, /\[publicKey truncated: showing first 4096 of/);
    assert.doesNotMatch(showText.stdout, /SECRET_PRIVATE_KEY|SECRET_PASSPHRASE|privateKey|passphrase/);

    const showJson = await runCli(['keychain', 'show', KEY_ID.toUpperCase(), '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(showJson.code, 0, showJson.stderr);
    const keyJson = JSON.parse(showJson.stdout);
    assert.equal(keyJson.key.publicKey, LONG_PUBLIC_KEY);
    assert.equal(Object.hasOwn(keyJson.key, 'privateKey'), false);
    assert.equal(Object.hasOwn(keyJson.key, 'passphrase'), false);
    assert.equal(showJson.stdout.includes('SECRET_PRIVATE_KEY'), false);
    assert.equal(showJson.stdout.includes('SECRET_PASSPHRASE'), false);

    const missing = await runCli(['keychain', 'show', MISSING_ID, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(missing.code, 4);
    assert.match(missing.stderr, /Key not found/);
    // 服务端没有单条详情路由：只允许调用列表接口，绝不调用 private-key 导出。
    assert.equal(api.requests.some((r) => r.path.includes('/private-key')), false);
    assert.equal(api.requests.every((r) => r.method === 'GET' || r.path === '/api/security/step-up'), true);
  });
});

test('edgessh keychain diagnostics 通过 step-up 重试且不输出密钥材料', async (context) => {
  const config = await configPath(context);
  await withFixture({ requireStepUp: true }, async (origin, api) => {
    const denied = await runCli(['keychain', 'diagnostics', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(denied.code, 3);
    assert.match(denied.stderr, /Step-up verification required/);

    const ok = await runCli(['keychain', 'diagnostics', '--url', origin], {
      EDGESSH_CONFIG: config, EDGESSH_STEP_UP_CODE: '123456',
    });
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /Keychain diagnostics/);
    assert.match(ok.stdout, /passphraseState=valid/);
    assert.equal(ok.stdout.includes('SECRET_PRIVATE_KEY'), false);
    assert.ok(api.requests.some((r) => r.path === '/api/keychain/diagnostics'));
    assert.ok(api.requests.some((r) => r.method === 'POST' && r.path === '/api/security/step-up'));

    const json = await runCli(['keychain', 'diagnostics', '--json', '--url', origin], {
      EDGESSH_CONFIG: config, EDGESSH_STEP_UP_CODE: '123456',
    });
    assert.equal(json.code, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.keys[0].passphraseState, 'valid');
    assert.equal(Object.hasOwn(parsed.keys[0], 'privateKey'), false);
    assert.equal(Object.hasOwn(parsed.keys[0], 'passphrase'), false);
    assert.equal(json.stdout.includes('SECRET_PRIVATE_KEY'), false);
  });
});

test('edgessh recordings list/show 支持 limit、空列表、摘要与不导出', async (context) => {
  const config = await configPath(context);
  await withFixture({}, async (origin, api) => {
    const listText = await runCli(['recordings', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(listText.code, 0, listText.stderr);
    assert.match(listText.stdout, /Recordings \(showing 3 of 3, limit 20\):/);
    assert.match(listText.stdout, /mode=terminal/);

    const limited = await runCli(['recordings', 'list', '--limit', '1', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(limited.code, 0, limited.stderr);
    assert.match(limited.stdout, /showing 1 of 3, limit 1, more available/);
    assert.match(limited.stdout, new RegExp(RECORDING_ID));

    const limitedJson = await runCli(['recordings', 'list', '--limit', '2', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(limitedJson.code, 0, limitedJson.stderr);
    const page = JSON.parse(limitedJson.stdout);
    assert.equal(page.recordings.length, 2);
    assert.equal(page.total, 3);
    assert.equal(page.limit, 2);
    assert.equal(page.hasMore, true);

    const allJson = await runCli(['recordings', 'list', '--limit', '50', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(allJson.code, 0, allJson.stderr);
    assert.equal(JSON.parse(allJson.stdout).hasMore, false);

    const showText = await runCli(['recordings', 'show', RECORDING_ID, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(showText.code, 0, showText.stderr);
    assert.match(showText.stdout, /Events: 4 \(terminal=2, stdout=1, stderr=1/);
    assert.equal(showText.stdout.includes('SECRET_TERMINAL_OUTPUT'), false);

    const showJson = await runCli(['recordings', 'show', RECORDING_ID, '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(showJson.code, 0, showJson.stderr);
    const summary = JSON.parse(showJson.stdout);
    assert.equal(summary.recording.id, RECORDING_ID);
    assert.deepEqual(summary.events, {
      count: 4, terminal: 2, stdout: 1, stderr: 1, lastTimestampMs: 3000, truncated: true,
    });
    assert.equal(showJson.stdout.includes('SECRET_TERMINAL_OUTPUT'), false);

    const missing = await runCli(['recordings', 'show', MISSING_RECORDING_ID, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(missing.code, 4);
    assert.match(missing.stderr, /录制不存在或已过期/);
    // show/list 只读，绝不调用 /export。
    assert.equal(api.requests.some((r) => r.path.includes('/export')), false);
    assert.equal(api.writes.length, 0);
  });
  await withFixture({ recordings: [] }, async (origin) => {
    const empty = await runCli(['recordings', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(empty.code, 0, empty.stderr);
    assert.equal(empty.stdout, 'No recordings (total 0).\n');
    const emptyJson = await runCli(['recordings', 'list', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(emptyJson.code, 0, emptyJson.stderr);
    assert.deepEqual(JSON.parse(emptyJson.stdout), { recordings: [], total: 0, limit: 20, hasMore: false });
  });
});

test('edgessh health 按主机名/IP 解析并输出摘要与范围参数', async (context) => {
  const config = await configPath(context);
  await withFixture({}, async (origin, api) => {
    const byName = await runCli(['health', 'prod', '--range', '24h', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(byName.code, 0, byName.stderr);
    assert.match(byName.stdout, /Host health: prod \(/);
    assert.match(byName.stdout, /Availability: 95\.0%/);
    assert.match(byName.stdout, /Latency: avg=43ms p50=40ms p95=120ms/);
    assert.match(byName.stdout, /Offline events: 2/);
    assert.ok(api.requests.some((r) => r.path === `/api/host-health/${HOST_ID}` && r.url.includes('range=24h')));

    const byId = await runCli(['health', HOST_ID, '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(byId.code, 0, byId.stderr);
    const payload = JSON.parse(byId.stdout);
    assert.equal(payload.range, '7d');
    assert.equal(payload.summary.onlineRate, 0.95);
    assert.equal(payload.events.length, 1);

    const before = api.requests.filter((r) => r.path === '/api/hosts').length;
    const idOnly = await runCli(['health', HOST_ID, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(idOnly.code, 0, idOnly.stderr);
    assert.equal(api.requests.filter((r) => r.path === '/api/hosts').length, before);

    const badRange = await runCli(['health', 'prod', '--range', '1y', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(badRange.code, 2);
    assert.match(badRange.stderr, /--range must be one of/);
    const unknown = await runCli(['health', 'missing-host', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /Host not found/);
  });
});

test('edgessh forward-rules list 只读并剥离任何凭据字段', async (context) => {
  const config = await configPath(context);
  await withFixture({}, async (origin, api) => {
    const text = await runCli(['forward-rules', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /Forward rules \(1\):/);
    assert.match(text.stdout, /Web UI.*port=8080.*mode=trusted/);
    assert.equal(text.stdout.includes('SECRET_RULE'), false);
    assert.doesNotMatch(text.stdout, /password|credential/i);

    const json = await runCli(['forward-rules', 'list', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(json.code, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.rules.length, 1);
    assert.deepEqual(parsed.rules[0], {
      id: RULE_ID, name: 'Web UI', hostId: HOST_ID, port: 8080, mode: 'trusted', updatedAt: 1_700_000_000_000,
    });
    assert.equal(json.stdout.includes('SECRET_RULE'), false);
    assert.equal(api.writes.length, 0);
  });
  await withFixture({ rules: [] }, async (origin) => {
    const empty = await runCli(['forward-rules', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(empty.code, 0, empty.stderr);
    assert.equal(empty.stdout, 'No forward rules.\n');
    const emptyJson = await runCli(['forward-rules', 'list', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.deepEqual(JSON.parse(emptyJson.stdout), { rules: [] });
  });
});

test('只读命令的 401/403/404/429 与网络错误沿用现有错误结构与退出码', async (context) => {
  const config = await configPath(context);
  const cases = [
    [['snippets', 'list'], '/api/snippets', 401, { error: '请先登录。' }, 3, 'auth'],
    [['recordings', 'list'], '/api/recordings', 403, { error: 'CLI 令牌没有执行此操作的权限。' }, 3, 'auth'],
    [['health', HOST_ID], `/api/host-health/${HOST_ID}`, 403, { error: 'CLI 令牌没有执行此操作的权限。' }, 3, 'auth'],
    [['snippets', 'show', SNIPPET_ID], `/api/snippets/${SNIPPET_ID}`, 404, { error: '片段不存在，请刷新列表。' }, 4, 'remote'],
    [['forward-rules', 'list'], '/api/forward-rules', 429, { error: '请求过于频繁，请稍后重试。' }, 4, 'remote'],
    [['keychain', 'list'], '/api/keychain', 500, { error: '密钥链服务暂时不可用。' }, 4, 'remote'],
  ];
  for (const [args, path, status, body, expectedCode, expectedKind] of cases) {
    const state = { responder: (request, url, response) => {
      if (url.pathname !== path) return false;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
      return true;
    } };
    await withFixture(state, async (origin) => {
      const text = await runCli([...args, '--url', origin], { EDGESSH_CONFIG: config });
      assert.equal(text.code, expectedCode, `${args.join(' ')} => ${text.stderr}`);
      assert.match(text.stderr, new RegExp(`^edgessh: \\[${expectedKind}\\] `));
      const withJson = await runCli([...args, '--json', '--url', origin], { EDGESSH_CONFIG: config });
      assert.equal(withJson.code, expectedCode, `${args.join(' ')} --json => ${withJson.stderr}`);
      const parsed = JSON.parse(withJson.stderr);
      assert.equal(parsed.kind, expectedKind);
      assert.equal(typeof parsed.error, 'string');
    });
  }

  // 连接被重置/中断：网络错误归为 remote（4）。
  await withFixture({ responder: (request, url) => {
    if (url.pathname !== '/api/recordings') return false;
    request.socket.destroy();
    return true;
  } }, async (origin) => {
    const result = await runCli(['recordings', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(result.code, 4, result.stderr);
    assert.match(result.stderr, /^edgessh: \[remote\] /);
  });
});

test('只读命令支持 --timings 且 stdout 结果不变', async (context) => {
  const config = await configPath(context);
  await withFixture({}, async (origin) => {
    const result = await runCli(['snippets', 'list', '--json', '--timings', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).snippets.map((item) => item.name), ['deploy', 'long-runbook']);
    assert.match(result.stderr, /^edgessh timing: auth discover=.*query=.*total=/);
  });
});

test('只读命令选项校验在联网前拒绝非法组合', async () => {
  const config = join(tmpdir(), 'edgessh-missing-config.json');
  const base = ['--url', 'http://127.0.0.1:1'];
  const cases = [
    [['snippets', ...base], /Invalid command or arguments/],
    [['snippets', 'list', 'extra', ...base], /Usage: edgessh snippets list/],
    [['snippets', 'show', ...base], /Usage: edgessh snippets show/],
    [['snippets', 'list', '--range', '7d', ...base], /--range is only valid with health/],
    [['snippets', 'list', '--force', ...base], /--force is not valid with read-only query commands/],
    [['snippets', 'list', '--agent', ...base], /--agent is only valid for host connection commands/],
    [['keychain', 'show', 'not-a-uuid', ...base], /Invalid keychain key id/],
    [['keychain', 'diagnostics', 'extra', ...base], /Usage: edgessh keychain diagnostics/],
    [['recordings', 'list', '--limit', '0', ...base], /--limit must be an integer in 1\.\.50/],
    [['recordings', 'list', '--limit', '51', ...base], /--limit must be an integer in 1\.\.50/],
    [['recordings', 'list', '--limit', 'abc', ...base], /--limit must be an integer in 1\.\.50/],
    [['recordings', 'show', RECORDING_ID, '--limit', '5', ...base], /--limit is only valid with history list or recordings list/],
    [['recordings', 'show', 'bad/id', ...base], /Invalid recording id/],
    [['recordings', 'export', RECORDING_ID, ...base], /Usage: edgessh recordings/],
    [['health', ...base], /Invalid command or arguments/],
    [['health', 'a', 'b', ...base], /Invalid command or arguments/],
    [['health', 'prod', '--range', '1y', ...base], /--range must be one of/],
    [['health', 'prod', '--limit', '5', ...base], /--limit is only valid with history list or recordings list/],
    [['forward-rules', ...base], /Invalid command or arguments/],
    [['forward-rules', 'show', RULE_ID, ...base], /Usage: edgessh forward-rules list/],
  ];
  for (const [args, pattern] of cases) {
    const result = await runCli(args, { EDGESSH_CONFIG: config });
    assert.equal(result.code, 2, `${args.join(' ')} => ${result.stderr}`);
    assert.match(result.stderr, pattern);
  }
  const json = await runCli(['recordings', 'list', '--limit', '0', ...base, '--json'], { EDGESSH_CONFIG: config });
  assert.equal(json.code, 2);
  const parsed = JSON.parse(json.stderr);
  assert.equal(parsed.kind, 'usage');
  assert.match(parsed.error, /--limit must be an integer in 1\.\.50/);
});
