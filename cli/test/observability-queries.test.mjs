import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Client } from '../lib/client.mjs';
import {
  ALERT_CHANNELS_SUBCOMMANDS, FOLDER_EXPORTS_SUBCOMMANDS, LOG_DEFAULT_LINES, LOG_MAX_LINES, LOG_SOURCES,
  PROCESS_COMMAND_MAX_CHARS, PROCESS_MAX_ROWS, formatAlertChannelShow, formatAlertChannelsList, formatAlertRoutes,
  formatFolderExportShow, formatFolderExportsList, formatProcessSnapshot, parseAlertChannelsArgs, parseFolderExportsArgs,
  parseLogsArgs, parseProcessesArgs, runProcessLogs, runProcessSnapshot,
} from '../lib/observability-queries.mjs';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));
const token = ['edgessh', 'cli', 'Q'.repeat(43)].join('_');
const HOST_ID = '44444444-4444-4444-8444-444444444444';
const CHANNEL_ID = '66666666-6666-4666-8666-666666666666';
const CHANNEL_ID2 = '77777777-7777-4777-8777-777777777777';
const EXPORT_ID = '88888888-8888-4888-8888-888888888888';
const PENDING_ID = '99999999-9999-4999-8999-999999999999';
const MISSING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FINGERPRINT = `SHA256:${'A'.repeat(43)}`;
const RAW_URL_SECRET = 'https://hooks.example.com/services/RAW_SECRET_URL';
const RAW_TOKEN_SECRET = 'RAW_SECRET_TOKEN';
const EXTRA_SECRET = 'EXTRA_SECRET_VALUE';
const TEMPLATE_SECRET = 'TEMPLATE_SECRET_VALUE';
const ZIP_PAYLOAD = Buffer.from(`PK${'Z'.repeat(200_000)}END`, 'utf8');
const LONG_COMMAND = `command-${'x'.repeat(PROCESS_COMMAND_MAX_CHARS + 60)}`;

function baseEnv(env = {}) {
  const childEnv = {
    ...process.env, EDGESSH_CONFIG: env.EDGESSH_CONFIG, EDGESSH_TOKEN: env.EDGESSH_TOKEN ?? token,
    EDGESSH_NO_DAEMON: '1', ...env,
  };
  if (!Object.hasOwn(env, 'EDGESSH_TOKEN')) childEnv.EDGESSH_TOKEN = token;
  if (env.EDGESSH_STEP_UP_CODE === undefined) delete childEnv.EDGESSH_STEP_UP_CODE;
  delete childEnv.EDGESSH_TIMING;
  return childEnv;
}

function startCli(args, env = {}) {
  const child = spawn(process.execPath, [bin, ...args], { env: baseEnv(env) });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => child.once('close', (code) => resolve({ code, stdout, stderr })));
  return { child, done, get stdout() { return stdout; }, get stderr() { return stderr; } };
}

function runCli(args, env = {}) {
  return startCli(args, env).done;
}

async function configPath(context) {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-observability-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, config: join(directory, 'config.json') };
}

async function withHttpServer(handler, run) {
  const http = createServer(handler);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  try { return await run(`http://127.0.0.1:${http.address().port}`); }
  finally {
    http.closeAllConnections?.();
    await new Promise((resolve) => http.close(resolve));
  }
}

function alertChannelOne() {
  return {
    id: CHANNEL_ID, name: 'Ops webhook', type: 'slack', enabled: true,
    events: ['host_offline', 'cert_expiring'], maskedUrl: 'https://hooks.example.com/services/****',
    urlHost: 'hooks.example.com', hasToken: true, chatId: '-100123',
    template: TEMPLATE_SECRET, extra: { secret: EXTRA_SECRET },
    url: RAW_URL_SECRET, token: RAW_TOKEN_SECRET,
    createdAt: 1_700_000_000_000, updatedAt: 1_700_000_100_000,
    lastTestAt: 1_700_000_200_000, lastResult: 'ok',
  };
}

function alertChannelTwo() {
  return {
    id: CHANNEL_ID2, name: 'Telegram', type: 'telegram', enabled: false, events: [],
    maskedUrl: 'https://api.example.com/****', urlHost: 'api.example.com', hasToken: false,
    createdAt: 1_700_000_300_000, updatedAt: 1_700_000_400_000,
  };
}

function folderExportTasks() {
  return [
    {
      id: EXPORT_ID, hostId: HOST_ID, path: '/srv/data', filename: 'data.zip', status: 'ready',
      sizeBytes: ZIP_PAYLOAD.length, processedBytes: ZIP_PAYLOAD.length, fileCount: 3, processedFiles: 3,
      error: null, etag: '"etag-1"', createdAt: 1_700_000_000_000, startedAt: 1_700_000_001_000,
      finishedAt: 1_700_000_005_000, expiresAt: 1_700_086_400_000, updatedAt: 1_700_000_005_000,
    },
    {
      id: PENDING_ID, hostId: HOST_ID, path: '/srv/logs', filename: 'logs.zip', status: 'running',
      sizeBytes: 0, processedBytes: 4096, fileCount: 5, processedFiles: 1,
      error: null, etag: null, createdAt: 1_700_000_010_000, startedAt: 1_700_000_011_000,
      finishedAt: null, expiresAt: 1_700_086_400_000, updatedAt: 1_700_000_012_000,
    },
  ];
}

async function httpFixture(state, run) {
  const data = {
    channels: state.channels ?? [alertChannelOne(), alertChannelTwo()],
    events: state.events ?? ['host_offline', 'cert_expiring'],
    types: state.types ?? ['generic', 'slack', 'telegram'],
    limit: state.limit ?? 10,
    routes: state.routes ?? { host_offline: [CHANNEL_ID], cert_expiring: [CHANNEL_ID] },
    hosts: state.hosts ?? [{ id: HOST_ID, name: 'prod', host: '203.0.113.10', port: 22, username: 'root', authMethod: 'publickey', hasCredential: true }],
    exports: state.exports ?? folderExportTasks(),
  };
  const requests = [];
  const writes = [];
  const stepUpRequests = [];
  let stepUpToken = 'stepup-token';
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
      if (url.pathname === '/api/hosts' && request.method === 'GET') return json(200, { hosts: data.hosts });
      if (url.pathname === '/api/alert-channels' && request.method === 'GET') {
        return json(200, { channels: data.channels, events: data.events, types: data.types, limit: data.limit });
      }
      if (url.pathname.startsWith('/api/alert-channels/') && request.method === 'GET') {
        const id = url.pathname.slice('/api/alert-channels/'.length);
        const channel = data.channels.find((item) => item.id === id);
        return channel ? json(200, { channel }) : json(404, { error: '告警渠道不存在。' });
      }
      if (url.pathname === '/api/alert-routes' && request.method === 'GET') {
        return json(200, { events: data.events, routes: data.routes });
      }
      if (url.pathname === '/api/security/step-up' && request.method === 'POST') {
        const parsed = JSON.parse(body || '{}');
        stepUpRequests.push({ body: parsed, headers: request.headers });
        if (parsed.code !== '123456') return json(401, { error: '二次验证码无效。' });
        stepUpToken = 'stepup-token';
        return json(200, { token: stepUpToken });
      }
      if (url.pathname === '/api/folder-exports' && request.method === 'GET') {
        const hostId = url.searchParams.get('hostId');
        const exports = hostId ? data.exports.filter((task) => task.hostId === hostId) : data.exports;
        return json(200, { exports });
      }
      if (/^\/api\/folder-exports\/[^/]+$/.test(url.pathname) && request.method === 'GET') {
        const id = url.pathname.slice('/api/folder-exports/'.length);
        const task = data.exports.find((item) => item.id === id);
        return task ? json(200, { export: task }) : json(404, { error: '导出任务不存在或已过期。' });
      }
      if (/^\/api\/folder-exports\/[^/]+\/download$/.test(url.pathname) && request.method === 'GET') {
        const id = url.pathname.slice('/api/folder-exports/'.length, -'/download'.length);
        if (state.downloadError) return json(state.downloadError.status, state.downloadError.body);
        if (state.requireStepUp && request.headers['x-step-up-token'] !== stepUpToken) {
          return json(403, { error: '此操作需要二次验证码。', code: 'step_up_required', stepUp: 'otp' });
        }
        const task = data.exports.find((item) => item.id === id);
        if (!task) return json(404, { error: '导出任务不存在或已过期。' });
        if (task.status !== 'ready') return json(409, { error: '导出任务仍在处理中，请稍后再试。', code: 'folder_export_not_ready' });
        response.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="${task.filename}"`,
          'content-length': String(ZIP_PAYLOAD.length),
          etag: '"etag-1"',
          'cache-control': 'no-store',
        });
        if (state.truncateDownload) {
          response.write(ZIP_PAYLOAD.subarray(0, 1024), () => response.destroy());
          return;
        }
        response.end(ZIP_PAYLOAD);
        return;
      }
      return json(404, { error: 'not found' });
    });
  };
  return withHttpServer(handler, async (origin) => run(origin, { requests, writes, stepUpRequests, data }));
}

test('observability 参数解析边界与格式化', () => {
  assert.deepEqual(ALERT_CHANNELS_SUBCOMMANDS, ['list', 'show', 'routes']);
  assert.deepEqual(FOLDER_EXPORTS_SUBCOMMANDS, ['list', 'show', 'download']);
  assert.deepEqual(LOG_SOURCES, ['auto', 'journal', 'file']);
  assert.equal(LOG_DEFAULT_LINES, 200);
  assert.equal(LOG_MAX_LINES, 2000);

  assert.deepEqual(parseAlertChannelsArgs(['list']), { sub: 'list' });
  assert.deepEqual(parseAlertChannelsArgs(['routes']), { sub: 'routes' });
  assert.deepEqual(parseAlertChannelsArgs(['show', CHANNEL_ID.toUpperCase()]), { sub: 'show', id: CHANNEL_ID });
  assert.throws(() => parseAlertChannelsArgs([]), /Usage: edgessh alert-channels list\|show/);
  assert.throws(() => parseAlertChannelsArgs(['delete', CHANNEL_ID]), /Usage: edgessh alert-channels/);
  assert.throws(() => parseAlertChannelsArgs(['list', 'extra']), /Usage: edgessh alert-channels list/);
  assert.throws(() => parseAlertChannelsArgs(['show', 'not-a-uuid']), /Invalid alert channel id/);
  assert.throws(() => parseAlertChannelsArgs(['show', CHANNEL_ID, 'extra']), /Usage: edgessh alert-channels show/);

  assert.deepEqual(parseFolderExportsArgs(['list']), { sub: 'list' });
  assert.deepEqual(parseFolderExportsArgs(['list'], { host: ' prod ' }), { sub: 'list', host: 'prod' });
  assert.deepEqual(parseFolderExportsArgs(['show', EXPORT_ID]), { sub: 'show', id: EXPORT_ID });
  assert.deepEqual(parseFolderExportsArgs(['download', EXPORT_ID, './out.zip']), {
    sub: 'download', id: EXPORT_ID, local: './out.zip',
  });
  assert.deepEqual(parseFolderExportsArgs(['download', EXPORT_ID, '-']), { sub: 'download', id: EXPORT_ID, local: '-' });
  assert.throws(() => parseFolderExportsArgs(['cancel', EXPORT_ID]), /Usage: edgessh folder-exports/);
  assert.throws(() => parseFolderExportsArgs(['list', 'extra']), /Usage: edgessh folder-exports list/);
  assert.throws(() => parseFolderExportsArgs(['show', 'bad']), /Invalid folder export id/);
  assert.throws(() => parseFolderExportsArgs(['show', EXPORT_ID, 'extra']), /Usage: edgessh folder-exports show/);
  assert.throws(() => parseFolderExportsArgs(['download', EXPORT_ID]), /Usage: edgessh folder-exports download/);
  assert.throws(() => parseFolderExportsArgs(['download', EXPORT_ID, 'a\nb']), /Invalid local path/);
  assert.throws(() => parseFolderExportsArgs(['list'], { host: ' ' }), /Invalid host selector/);

  assert.deepEqual(parseProcessesArgs(['prod']), { host: 'prod' });
  assert.deepEqual(parseProcessesArgs(['snapshot', HOST_ID]), { host: HOST_ID });
  assert.throws(() => parseProcessesArgs([]), /Usage: edgessh processes/);
  assert.throws(() => parseProcessesArgs(['snapshot']), /Usage: edgessh processes/);
  assert.throws(() => parseProcessesArgs(['a', 'b']), /Usage: edgessh processes/);
  assert.throws(() => parseProcessesArgs(['bad\nhost']), /Invalid host selector/);

  assert.deepEqual(parseLogsArgs(['prod', '1234']), {
    host: 'prod', pid: 1234, lines: 200, follow: false, source: 'auto',
  });
  assert.deepEqual(parseLogsArgs([HOST_ID, '42'], { lines: ' 50 ', follow: true, source: 'FILE', path: '/var/log/app.log' }), {
    host: HOST_ID, pid: 42, lines: 50, follow: true, source: 'file', path: '/var/log/app.log',
  });
  for (const pid of ['0', '-1', '2147483648', '1.5', 'abc', '']) {
    assert.throws(() => parseLogsArgs(['prod', pid]), /Invalid pid/, `pid ${pid}`);
  }
  for (const lines of ['0', '2001', '-1', '1.5', 'abc', '']) {
    assert.throws(() => parseLogsArgs(['prod', '1'], { lines }), /--lines must be an integer in 1\.\.2000/, `lines ${lines}`);
  }
  assert.throws(() => parseLogsArgs(['prod', '1'], { source: 'syslog' }), /--source must be one of/);
  assert.throws(() => parseLogsArgs(['prod', '1'], { source: 'file' }), /--source file requires --path/);
  for (const path of ['/tmp/app.log', '/var/log/', '/var/log/../etc/passwd', '/var/log/a b', '/var/log/a;rm', '/var/log//a']) {
    assert.throws(() => parseLogsArgs(['prod', '1'], { path }), /Invalid --path/, `path ${path}`);
  }
  assert.throws(() => parseLogsArgs(['prod']), /Usage: edgessh logs/);
  assert.throws(() => parseLogsArgs(['prod', '1', 'extra']), /Usage: edgessh logs/);

  assert.equal(formatAlertChannelsList({ channels: [], events: [], types: [], limit: 10 }), 'No alert channels.\n');
  assert.equal(formatFolderExportsList({ exports: [] }), 'No folder exports.\n');
  const routes = formatAlertRoutes({ events: ['host_offline', 'cron_alert'], routes: { host_offline: [CHANNEL_ID] } });
  assert.match(routes, /host_offline: 66666666-6666-4666-8666-666666666666/);
  assert.match(routes, /cron_alert: \(none\)/);
  assert.match(formatAlertChannelShow({ id: CHANNEL_ID, name: 'x', type: 'slack', enabled: true, maskedUrl: 'https://hooks.example.com/services/****', hasToken: true, events: [], createdAt: 1, updatedAt: 2 }), /URL \(masked\): https:\/\/hooks\.example\.com\/services\/\*\*\*\*/);
  assert.match(formatFolderExportShow(folderExportTasks()[0]), /Progress: 3\/3 files/);

  const snapshot = {
    timestamp: 1_700_000_000_000,
    metrics: { cpuPercent: 12.5, loadAverage: [1.01, 0.5, 0.25], memory: { usedBytes: 1024, totalBytes: 2048, percent: 50 }, swap: null, network: [{ iface: 'eth0', rxBytes: 10, txBytes: 20 }] },
    processes: [
      { pid: 1, user: 'root', cpuPercent: 0.1, memoryPercent: 0.5, memoryBytes: 1024, command: 'init' },
      { pid: 2, user: 'app', cpuPercent: null, memoryPercent: null, memoryBytes: null, command: LONG_COMMAND },
    ],
  };
  const text = formatProcessSnapshot(snapshot);
  assert.equal(text.includes('CPU: 12.5%  load: 1.01 / 0.50 / 0.25'), true);
  assert.match(text, /Memory: 1\.0 KiB \/ 2\.0 KiB \(50\.0%\)/);
  assert.equal(text.includes('PID  USER  CPU%  MEM%  MEM  COMMAND'), true);
  assert.equal(text.includes('x'.repeat(PROCESS_COMMAND_MAX_CHARS + 1)), false);
  assert.match(text, /…/);
  const many = Array.from({ length: PROCESS_MAX_ROWS + 1 }, (_, index) => ({ pid: index + 1, user: 'u', command: 'c' }));
  const manyText = formatProcessSnapshot({ timestamp: 1_700_000_000_000, metrics: {}, processes: many });
  assert.match(manyText, new RegExp(`Processes \\(${PROCESS_MAX_ROWS} of ${PROCESS_MAX_ROWS + 1}\\)`));
  assert.match(manyText, /1 more process/);
  assert.match(formatProcessSnapshot({ timestamp: 0, metrics: {}, processes: [] }), /No processes reported/);
});

test('edgessh alert-channels list/show/routes 仅输出掩码字段并支持 --json', async (context) => {
  const { config } = await configPath(context);
  await httpFixture({}, async (origin, api) => {
    const listText = await runCli(['alert-channels', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(listText.code, 0, listText.stderr);
    assert.equal(listText.stderr, '');
    assert.match(listText.stdout, /Alert channels \(2, limit 10\):/);
    assert.match(listText.stdout, /Ops webhook.*type=slack.*enabled=yes.*url=https:\/\/hooks\.example\.com\/services\/\*\*\*\*.*hasToken=yes/);
    assert.match(listText.stdout, /Telegram.*enabled=no.*hasToken=no.*events=none/);
    assert.doesNotMatch(listText.stdout, /RAW_SECRET|EXTRA_SECRET|TEMPLATE_SECRET/);

    const listJson = await runCli(['alert-channels', 'list', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(listJson.code, 0, listJson.stderr);
    assert.equal(listJson.stdout.includes('RAW_SECRET'), false);
    assert.equal(listJson.stdout.includes('EXTRA_SECRET'), false);
    assert.equal(listJson.stdout.includes('TEMPLATE_SECRET'), false);
    const parsed = JSON.parse(listJson.stdout);
    assert.deepEqual(parsed.channels[0], {
      id: CHANNEL_ID, name: 'Ops webhook', type: 'slack', enabled: true,
      events: ['host_offline', 'cert_expiring'], maskedUrl: 'https://hooks.example.com/services/****',
      urlHost: 'hooks.example.com', hasToken: true, chatId: '-100123',
      createdAt: 1_700_000_000_000, updatedAt: 1_700_000_100_000,
      lastTestAt: 1_700_000_200_000, lastResult: 'ok',
    });
    assert.equal(Object.hasOwn(parsed.channels[0], 'url'), false);
    assert.equal(Object.hasOwn(parsed.channels[0], 'token'), false);
    assert.equal(Object.hasOwn(parsed.channels[1], 'chatId'), false);
    assert.equal(Object.hasOwn(parsed.channels[1], 'lastTestAt'), false);
    assert.deepEqual(parsed.events, ['host_offline', 'cert_expiring']);
    assert.deepEqual(parsed.types, ['generic', 'slack', 'telegram']);
    assert.equal(parsed.limit, 10);

    const showText = await runCli(['alert-channels', 'show', CHANNEL_ID, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(showText.code, 0, showText.stderr);
    assert.match(showText.stdout, /Name: Ops webhook/);
    assert.match(showText.stdout, /Events: host_offline, cert_expiring/);
    assert.match(showText.stdout, /Last result: ok/);
    assert.doesNotMatch(showText.stdout, /RAW_SECRET|EXTRA_SECRET|TEMPLATE_SECRET/);

    const showJson = await runCli(['alert-channels', 'show', CHANNEL_ID, '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(showJson.code, 0, showJson.stderr);
    assert.equal(JSON.parse(showJson.stdout).channel.maskedUrl, 'https://hooks.example.com/services/****');
    assert.equal(showJson.stdout.includes('RAW_SECRET'), false);

    const routesText = await runCli(['alert-channels', 'routes', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(routesText.code, 0, routesText.stderr);
    assert.match(routesText.stdout, new RegExp(`host_offline: ${CHANNEL_ID}`));
    const routesJson = await runCli(['alert-channels', 'routes', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(routesJson.code, 0, routesJson.stderr);
    assert.deepEqual(JSON.parse(routesJson.stdout), {
      events: ['host_offline', 'cert_expiring'],
      routes: { host_offline: [CHANNEL_ID], cert_expiring: [CHANNEL_ID] },
    });
    assert.equal(api.writes.length, 0);
    assert.equal(api.requests.every((item) => item.method === 'GET'), true);
  });
  await httpFixture({ channels: [], events: [], routes: {} }, async (origin) => {
    const empty = await runCli(['alert-channels', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(empty.code, 0, empty.stderr);
    assert.equal(empty.stdout, 'No alert channels.\n');
    const emptyJson = await runCli(['alert-channels', 'list', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    const parsed = JSON.parse(emptyJson.stdout);
    assert.deepEqual(parsed.channels, []);
    const missing = await runCli(['alert-channels', 'show', MISSING_ID, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(missing.code, 4);
    assert.match(missing.stderr, /^edgessh: \[remote\] 告警渠道不存在/);
  });
});

test('edgessh folder-exports list/show 只读查询进度并支持主机过滤', async (context) => {
  const { config } = await configPath(context);
  await httpFixture({}, async (origin, api) => {
    const listText = await runCli(['folder-exports', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(listText.code, 0, listText.stderr);
    assert.match(listText.stdout, /Folder exports \(2\):/);
    assert.match(listText.stdout, /status=ready.*files=3\/3.*path=\/srv\/data/);
    assert.match(listText.stdout, /status=running.*files=1\/5/);
    assert.equal(api.requests.some((item) => item.path === '/api/hosts'), false);

    const listJson = await runCli(['folder-exports', 'list', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(listJson.code, 0, listJson.stderr);
    const parsed = JSON.parse(listJson.stdout);
    assert.equal(parsed.exports.length, 2);
    assert.deepEqual(parsed.exports[0], folderExportTasks()[0]);

    const byName = await runCli(['folder-exports', 'list', '--host', 'prod', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(byName.code, 0, byName.stderr);
    assert.ok(api.requests.some((item) => item.path === '/api/hosts'));
    assert.ok(api.requests.some((item) => item.url === `/api/folder-exports?hostId=${HOST_ID}`));
    const byId = await runCli(['folder-exports', 'list', '--host', HOST_ID, '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(byId.code, 0, byId.stderr);
    assert.equal(JSON.parse(byId.stdout).exports.length, 2);

    const showText = await runCli(['folder-exports', 'show', EXPORT_ID, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(showText.code, 0, showText.stderr);
    assert.match(showText.stdout, /Status: ready/);
    assert.match(showText.stdout, /ETag: "etag-1"/);
    const showJson = await runCli(['folder-exports', 'show', EXPORT_ID, '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(showJson.code, 0, showJson.stderr);
    assert.deepEqual(JSON.parse(showJson.stdout).export, folderExportTasks()[0]);
    const missing = await runCli(['folder-exports', 'show', MISSING_ID, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(missing.code, 4);
    assert.match(missing.stderr, /^edgessh: \[remote\] 导出任务不存在/);
    assert.equal(api.writes.length, 0);
  });
  await httpFixture({ exports: [] }, async (origin) => {
    const empty = await runCli(['folder-exports', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(empty.code, 0, empty.stderr);
    assert.equal(empty.stdout, 'No folder exports.\n');
  });
});

test('edgessh folder-exports download 流式写文件、--force、stdout 与失败清理', async (context) => {
  const { directory, config } = await configPath(context);
  await httpFixture({}, async (origin, api) => {
    const target = join(directory, 'export.zip');
    const downloaded = await runCli(['folder-exports', 'download', EXPORT_ID, target, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(downloaded.code, 0, downloaded.stderr);
    assert.equal(downloaded.stderr, '');
    const summary = JSON.parse(downloaded.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.id, EXPORT_ID);
    assert.equal(summary.file, target);
    assert.equal(summary.bytes, ZIP_PAYLOAD.length);
    assert.equal(summary.filename, 'data.zip');
    assert.equal(summary.contentType, 'application/zip');
    assert.equal(Buffer.compare(await readFile(target), ZIP_PAYLOAD), 0);
    assert.equal((await readdir(directory)).some((name) => name.endsWith('.part')), false);
    const downloadRequest = api.requests.find((item) => item.path === `/api/folder-exports/${EXPORT_ID}/download`);
    assert.equal(downloadRequest.method, 'GET');
    assert.equal(downloadRequest.headers.authorization, `Bearer ${token}`);

    const stdoutDownload = await runCli(['folder-exports', 'download', EXPORT_ID, '-', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(stdoutDownload.code, 0, stdoutDownload.stderr);
    assert.equal(stdoutDownload.stdout, ZIP_PAYLOAD.toString('utf8'));
    assert.equal(stdoutDownload.stderr, '');

    // 目标已存在且未加 --force：以 [transfer] 5 拒绝并保持原内容。
    const existing = join(directory, 'existing.zip');
    await writeFile(existing, 'old-content');
    const conflict = await runCli(['folder-exports', 'download', EXPORT_ID, existing, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(conflict.code, 5, conflict.stderr);
    assert.match(conflict.stderr, /^edgessh: \[transfer\] Local destination already exists; use --force to overwrite/);
    assert.equal(await readFile(existing, 'utf8'), 'old-content');
    assert.equal((await readdir(directory)).some((name) => name.endsWith('.part')), false);

    const forced = await runCli(['folder-exports', 'download', EXPORT_ID, existing, '--force', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(forced.code, 0, forced.stderr);
    assert.equal(Buffer.compare(await readFile(existing), ZIP_PAYLOAD), 0);

    const jsonStdout = await runCli(['folder-exports', 'download', EXPORT_ID, '-', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(jsonStdout.code, 2);
    assert.match(jsonStdout.stderr, /--json cannot be used when folder-exports download writes to stdout/);
    const forceStdout = await runCli(['folder-exports', 'download', EXPORT_ID, '-', '--force', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(forceStdout.code, 2);
    assert.match(forceStdout.stderr, /--force is not valid when folder-exports download writes to stdout/);

    // 未就绪任务返回 409 -> remote 4，且不创建目标文件。
    const notReadyTarget = join(directory, 'pending.zip');
    const notReady = await runCli(['folder-exports', 'download', PENDING_ID, notReadyTarget, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(notReady.code, 4);
    assert.match(notReady.stderr, /^edgessh: \[remote\] 导出任务仍在处理中/);
    const notReadyJson = await runCli(['folder-exports', 'download', PENDING_ID, notReadyTarget, '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(notReadyJson.code, 4);
    assert.deepEqual(JSON.parse(notReadyJson.stderr), { error: '导出任务仍在处理中，请稍后再试。', kind: 'remote' });
    assert.equal((await readdir(directory)).includes('pending.zip'), false);
  });

  await httpFixture({ truncateDownload: true }, async (origin) => {
    const keep = join(directory, 'keep.zip');
    await writeFile(keep, 'previous-good-file');
    const failed = await runCli(['folder-exports', 'download', EXPORT_ID, keep, '--force', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(failed.code, 4, failed.stderr);
    assert.match(failed.stderr, /^edgessh: \[remote\] /);
    assert.equal(await readFile(keep, 'utf8'), 'previous-good-file');
    assert.equal((await readdir(directory)).some((name) => name.endsWith('.part')), false);
  });

  await httpFixture({ requireStepUp: true }, async (origin, api) => {
    const target = join(directory, 'mfa.zip');
    const denied = await runCli(['folder-exports', 'download', EXPORT_ID, target, '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(denied.code, 3);
    assert.match(denied.stderr, /Step-up verification required/);
    const stepped = await runCli(['folder-exports', 'download', EXPORT_ID, target, '--url', origin], {
      EDGESSH_CONFIG: config, EDGESSH_STEP_UP_CODE: '123456',
    });
    assert.equal(stepped.code, 0, stepped.stderr);
    assert.deepEqual(api.stepUpRequests[0].body, { code: '123456' });
    const downloadRequest = api.requests.filter((item) => item.path === `/api/folder-exports/${EXPORT_ID}/download`).at(-1);
    assert.equal(downloadRequest.headers['x-step-up-token'], 'stepup-token');
    assert.equal(Buffer.compare(await readFile(target), ZIP_PAYLOAD), 0);
  });
});

test('Client.downloadStream 经自定义 transport 流式读取且不整块缓存响应', async () => {
  let seenAuth = null;
  await withHttpServer((request, response) => {
    seenAuth = request.headers.authorization;
    if (request.url !== `/api/folder-exports/${EXPORT_ID}/download`) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":"not found"}');
      return;
    }
    response.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': 'attachment; filename="data.zip"',
      'content-length': String(ZIP_PAYLOAD.length),
    });
    response.write(ZIP_PAYLOAD.subarray(0, 65_536));
    setTimeout(() => response.end(ZIP_PAYLOAD.subarray(65_536)), 5);
  }, async (origin) => {
    const port = new URL(origin).port;
    const client = new Client(`http://example.com:${port}`, token, new AbortController().signal, 'bearer', {
      resolver: {
        resolve: async () => [{ address: '127.0.0.1', family: 4 }],
        clear() {},
      },
    });
    const download = await client.downloadStream(`/api/folder-exports/${EXPORT_ID}/download`, 10_000);
    assert.equal(download.status, 200);
    assert.equal(download.filename, 'data.zip');
    assert.equal(download.contentType, 'application/zip');
    assert.equal(download.contentLength, ZIP_PAYLOAD.length);
    const chunks = [];
    for await (const chunk of download.stream()) chunks.push(chunk);
    assert.equal(chunks.length >= 2, true);
    assert.equal(Buffer.concat(chunks).equals(ZIP_PAYLOAD), true);
    assert.equal(seenAuth, `Bearer ${token}`);
    client.close();
  });
});

test('alert-channels/folder-exports 401/403/404/409/429 与网络错误映射退出码与 [kind]', async (context) => {
  const { config } = await configPath(context);
  const cases = [
    [['alert-channels', 'list'], '/api/alert-channels', 401, { error: '请先登录。' }, 3, 'auth'],
    [['alert-channels', 'show', CHANNEL_ID], `/api/alert-channels/${CHANNEL_ID}`, 403, { error: 'CLI 令牌没有执行此操作的权限。' }, 3, 'auth'],
    [['alert-channels', 'routes'], '/api/alert-routes', 429, { error: '请求过于频繁，请稍后重试。' }, 4, 'remote'],
    [['folder-exports', 'list'], '/api/folder-exports', 401, { error: '请先登录。' }, 3, 'auth'],
    [['folder-exports', 'show', EXPORT_ID], `/api/folder-exports/${EXPORT_ID}`, 404, { error: '导出任务不存在或已过期。' }, 4, 'remote'],
    [['folder-exports', 'download', EXPORT_ID, 'x.zip'], `/api/folder-exports/${EXPORT_ID}/download`, 409, { error: '导出任务仍在处理中，请稍后再试。' }, 4, 'remote'],
    [['folder-exports', 'download', EXPORT_ID, 'x.zip'], `/api/folder-exports/${EXPORT_ID}/download`, 403, { error: 'CLI 令牌无权访问此导出。' }, 3, 'auth'],
  ];
  for (const [args, path, status, body, expectedCode, expectedKind] of cases) {
    await httpFixture({ responder: (request, url, response) => {
      if (url.pathname !== path) return false;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
      return true;
    } }, async (origin) => {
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
  // 连接重置：网络错误归为 remote 4。
  await httpFixture({ responder: (request, url) => {
    if (url.pathname !== '/api/folder-exports') return false;
    request.socket.destroy();
    return true;
  } }, async (origin) => {
    const result = await runCli(['folder-exports', 'list', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(result.code, 4, result.stderr);
    assert.match(result.stderr, /^edgessh: \[remote\] /);
  });
});

test('edgessh hosts 补充 tags/locationHostId/updatedAt 元数据且不含任何凭据字段', async (context) => {
  const { config } = await configPath(context);
  const host = {
    id: HOST_ID, name: 'prod', group: 'web', host: '203.0.113.10', port: 22, username: 'root', authMethod: 'publickey',
    hasCredential: true, fingerprint: FINGERPRINT, tags: ['prod', 'edge'], locationHostId: PENDING_ID,
    updatedAt: 1_700_000_000_000, password: 'SECRET_PASSWORD', privateKey: 'SECRET_PRIVATE_KEY',
    keyPassphrase: 'SECRET_KEY_PASSPHRASE', certificate: 'SSH-CERT-DATA',
    jump: {
      host: 'jump.example.com', port: 22, username: 'ops', authMethod: 'publickey', hasCredential: true,
      fingerprint: FINGERPRINT, password: 'SECRET_JUMP_PASSWORD', privateKey: 'SECRET_JUMP_KEY',
      keyPassphrase: 'SECRET_JUMP_PASSPHRASE',
    },
  };
  await httpFixture({ hosts: [host] }, async (origin) => {
    const result = await runCli(['hosts', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.includes('SECRET_PASSWORD'), false);
    assert.equal(result.stdout.includes('SECRET_PRIVATE_KEY'), false);
    assert.equal(result.stdout.includes('SECRET_KEY_PASSPHRASE'), false);
    assert.equal(result.stdout.includes('SECRET_JUMP_PASSWORD'), false);
    assert.equal(result.stdout.includes('SECRET_JUMP_KEY'), false);
    assert.equal(result.stdout.includes('SECRET_JUMP_PASSPHRASE'), false);
    const parsed = JSON.parse(result.stdout);
    const entry = parsed.hosts[0];
    assert.deepEqual(entry.tags, ['prod', 'edge']);
    assert.equal(entry.locationHostId, PENDING_ID);
    assert.equal(entry.updatedAt, 1_700_000_000_000);
    assert.equal(entry.group, 'web');
    for (const field of ['password', 'privateKey', 'keyPassphrase', 'certificate']) {
      assert.equal(Object.hasOwn(entry, field), false, `host leaked ${field}`);
    }
    for (const field of ['password', 'privateKey', 'keyPassphrase']) {
      assert.equal(Object.hasOwn(entry.jump, field), false, `jump leaked ${field}`);
    }
  });
  await httpFixture({ hosts: [{ id: HOST_ID, name: 'plain', group: '', host: '203.0.113.11', port: 22, username: 'root', authMethod: 'publickey', hasCredential: false, fingerprint: '' }] }, async (origin) => {
    const result = await runCli(['hosts', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(result.code, 0, result.stderr);
    const entry = JSON.parse(result.stdout).hosts[0];
    assert.equal(Object.hasOwn(entry, 'tags'), false);
    assert.equal(Object.hasOwn(entry, 'locationHostId'), false);
  });
});

test('observability 命令选项校验在联网前拒绝非法组合', async () => {
  const config = join(tmpdir(), 'edgessh-missing-observability-config.json');
  const base = ['--url', 'http://127.0.0.1:1'];
  const cases = [
    [['alert-channels', ...base], /Invalid command or arguments/],
    [['alert-channels', 'delete', CHANNEL_ID, ...base], /Usage: edgessh alert-channels/],
    [['alert-channels', 'show', 'not-a-uuid', ...base], /Invalid alert channel id/],
    [['alert-channels', 'list', '--force', ...base], /--force is not valid with read-only query commands/],
    [['alert-channels', 'list', '--watch', ...base], /--watch is only valid with processes/],
    [['alert-channels', 'list', '--follow', ...base], /--lines, --follow, --source and --path are only valid with logs/],
    [['alert-channels', 'list', '--agent', ...base], /--agent is only valid for host connection commands/],
    [['alert-channels', 'list', '--host', 'prod', ...base], /--host is only valid with git-ssh or folder-exports list/],
    [['folder-exports', ...base], /Invalid command or arguments/],
    [['folder-exports', 'cancel', EXPORT_ID, ...base], /Usage: edgessh folder-exports/],
    [['folder-exports', 'show', 'bad-id', ...base], /Invalid folder export id/],
    [['folder-exports', 'list', '--force', ...base], /--force is not valid with read-only query commands/],
    [['folder-exports', 'list', '--host', ' ', ...base], /Invalid host selector/],
    [['folder-exports', 'download', EXPORT_ID, 'x.zip', '--agent', ...base], /--agent is only valid for host connection commands/],
    [['folder-exports', 'download', EXPORT_ID, 'bad\npath', ...base], /Invalid local path/],
    [['processes', ...base], /Invalid command or arguments/],
    [['processes', 'prod', '--lines', '10', ...base], /--lines, --follow, --source and --path are only valid with logs/],
    [['processes', 'prod', '--source', 'journal', ...base], /--lines, --follow, --source and --path are only valid with logs/],
    [['processes', 'prod', '--path', '/var/log/a.log', ...base], /--lines, --follow, --source and --path are only valid with logs/],
    [['processes', 'prod', '--force', ...base], /--force is not valid with processes or logs/],
    [['logs', ...base], /Invalid command or arguments/],
    [['logs', 'prod', 'abc', ...base], /Invalid pid/],
    [['logs', 'prod', '1', '--watch', ...base], /--watch is only valid with processes/],
    [['logs', 'prod', '1', '--lines', '0', ...base], /--lines must be an integer in 1\.\.2000/],
    [['logs', 'prod', '1', '--source', 'file', ...base], /--source file requires --path/],
    [['logs', 'prod', '1', '--path', '/tmp/a.log', ...base], /Invalid --path/],
    [['logs', 'prod', '1', '--force', ...base], /--force is not valid with processes or logs/],
  ];
  for (const [args, pattern] of cases) {
    const result = await runCli(args, { EDGESSH_CONFIG: config });
    assert.equal(result.code, 2, `${args.join(' ')} => ${result.stderr}`);
    assert.match(result.stderr, pattern);
  }
});

function makeSnapshot(index) {
  return {
    type: 'process_snapshot',
    timestamp: 1_700_000_000_000 + index * 1000,
    metrics: {
      cpuPercent: 12.5 + index,
      loadAverage: [1.01, 0.5, 0.25],
      memory: { usedBytes: 1073741824, totalBytes: 4294967296, percent: 25 },
      swap: { usedBytes: 0, totalBytes: 0, percent: 0 },
      network: [{ iface: 'eth0', rxBytes: 1024, txBytes: 2048 }],
    },
    processes: [
      { pid: 1, user: 'root', memoryBytes: 1048576, memoryPercent: 0.5, cpuPercent: 0.1, state: 'S', time: '00:01', command: '/sbin/init' },
      { pid: 42, user: 'app', memoryBytes: 2097152, memoryPercent: 1.2, cpuPercent: 3.4, state: 'R', time: '00:02', command: LONG_COMMAND },
    ],
  };
}

function processLogsErrorForPid(pid) {
  switch (pid) {
    case 9001: return { code: 'permission_denied', message: 'Permission denied reading the log source' };
    case 9002: return { code: 'tool_missing', message: 'Required logging tool is not available on the remote host' };
    case 9003: return { code: 'timeout', message: 'Timed out opening the log stream' };
    case 9004: return { code: 'path_not_allowed', message: 'Log path is not allowed' };
    case 9005: return { code: 'not_found', message: 'Log source was not found' };
    default: return { code: 'internal', message: 'Failed to read the process log' };
  }
}

async function processFixture(state, run) {
  const seen = {
    connectRequests: [], mainConnect: null, mainConnections: 0, processConnections: 0, processUrl: null,
    processStart: false, logsRequest: null, logsStop: null,
  };
  const listener = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const url = new URL(request.url, 'http://127.0.0.1');
      const json = (value, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      if (url.pathname === '/api/health') return json({ authProvider: 'github' });
      if (url.pathname === '/api/connect' && request.method === 'POST') {
        const parsed = JSON.parse(body || '{}');
        seen.connectRequests.push(parsed);
        return json({
          sessionId: 'session-1', ticket: 'ticket-1', mode: parsed.mode,
          host: {
            id: HOST_ID, name: 'prod', host: '203.0.113.10', port: 22, username: 'root', authMethod: 'publickey',
            termType: 'xterm-256color', hasCredential: true,
          },
        });
      }
      return json({ error: 'not found' }, 404);
    });
  });
  const wss = new WebSocketServer({ server: listener });
  const sockets = new Set();
  wss.on('connection', (socket, request) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/api/ssh') {
      seen.mainConnections++;
      socket.on('message', (data, binary) => {
        if (binary) return;
        const message = JSON.parse(data.toString());
        if (message.type !== 'connect') return;
        seen.mainConnect = message;
        socket.send(JSON.stringify({ type: 'host_key', fingerprint: FINGERPRINT, verifiedBy: 'certificate', trusted: true }));
        socket.send(JSON.stringify({ type: 'ready' }));
        socket.send(JSON.stringify({ type: 'process_attach', url: '/api/processes?session=session-1&token=proc-token' }));
      });
      return;
    }
    if (url.pathname !== '/api/processes') return;
    seen.processConnections++;
    seen.processUrl = url;
    socket.on('message', (data, binary) => {
      if (binary) return;
      const message = JSON.parse(data.toString());
      if (message.type === 'process_start') {
        seen.processStart = true;
        if (state.processError) {
          socket.send(JSON.stringify({ type: 'process_error', message: 'The process monitor stopped' }));
          return;
        }
        socket.send(JSON.stringify({ type: 'process_ready' }));
        const first = makeSnapshot(0);
        socket.send(JSON.stringify(first));
        const secondTimer = setTimeout(() => {
          if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(makeSnapshot(1)));
        }, 40);
        socket.once('close', () => clearTimeout(secondTimer));
        return;
      }
      if (message.type === 'process_logs') {
        seen.logsRequest = message;
        if (message.pid >= 9000) {
          const error = processLogsErrorForPid(message.pid);
          socket.send(JSON.stringify({ type: 'process_logs_error', requestId: message.requestId, ...error }));
          return;
        }
        socket.send(JSON.stringify({
          type: 'process_logs_start', requestId: message.requestId, pid: message.pid,
          source: 'journal', target: `journal:_PID=${message.pid}`, follow: message.follow === true,
        }));
        socket.send(JSON.stringify({ type: 'process_logs_chunk', requestId: message.requestId, data: `line1 pid=${message.pid}\n` }));
        socket.send(JSON.stringify({ type: 'process_logs_chunk', requestId: message.requestId, data: 'line2 truncated\n', truncated: true }));
        socket.send(JSON.stringify({
          type: 'process_logs_end', requestId: message.requestId, reason: message.follow ? 'closed' : 'complete',
        }));
        return;
      }
      if (message.type === 'process_logs_stop') {
        seen.logsStop = message;
      }
    });
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const origin = `http://127.0.0.1:${listener.address().port}`;
  try {
    return await run(origin, seen);
  } finally {
    for (const socket of sockets) socket.terminate();
    await new Promise((resolve) => wss.close(resolve));
    listener.closeAllConnections?.();
    await new Promise((resolve) => listener.close(resolve));
  }
}

test('edgessh processes 走 connect 会话与 process_attach 附件通道，输出快照与截断命令', async (context) => {
  const { config } = await configPath(context);
  await processFixture({}, async (origin, seen) => {
    const human = await runCli(['processes', 'prod', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(human.code, 0, human.stderr);
    assert.equal(human.stderr, '');
    assert.match(human.stdout, /Process snapshot \(/);
    assert.equal(human.stdout.includes('CPU: 12.5%  load: 1.01 / 0.50 / 0.25'), true);
    assert.equal(human.stdout.includes('PID  USER  CPU%  MEM%  MEM  COMMAND'), true);
    assert.equal(human.stdout.includes('42  app  3.4%  1.2%  2.00 MiB  command-'), true);
    assert.equal(human.stdout.includes('x'.repeat(PROCESS_COMMAND_MAX_CHARS + 1)), false);
    assert.equal(human.stdout.split('Process snapshot').length - 1, 1);
    assert.equal(seen.connectRequests.length, 1);
    assert.equal(seen.connectRequests[0].mode, 'connect');
    assert.equal(seen.mainConnections, 1);
    assert.equal(seen.processConnections, 1);
    assert.equal(seen.processUrl.searchParams.get('token'), 'proc-token');
    assert.equal(seen.processStart, true);
    assert.equal(seen.mainConnect.mode, undefined);

    const json = await runCli(['processes', 'snapshot', HOST_ID, '--json', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(json.code, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.type, 'process_snapshot');
    assert.equal(parsed.metrics.cpuPercent, 12.5);
    assert.equal(parsed.processes[1].command, LONG_COMMAND);
    assert.deepEqual(parsed.processes.map((item) => item.pid), [1, 42]);
  });
  await processFixture({ processError: true }, async (origin) => {
    const failed = await runCli(['processes', 'prod', '--url', origin], { EDGESSH_CONFIG: config });
    assert.equal(failed.code, 4);
    assert.match(failed.stderr, /^edgessh: \[remote\] The process monitor stopped/);
  });
});

test('edgessh processes --watch 连续输出多帧并可被中断干净退出', async (context) => {
  const { config } = await configPath(context);
  await processFixture({}, async (origin) => {
    const cli = startCli(['processes', 'prod', '--watch', '--json', '--url', origin], { EDGESSH_CONFIG: config });
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && cli.stdout.split('\n').filter(Boolean).length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const lines = cli.stdout.split('\n').filter(Boolean);
    assert.equal(lines.length >= 2, true, `expected two snapshots, got ${cli.stdout}`);
    assert.equal(JSON.parse(lines[0]).timestamp, 1_700_000_000_000);
    assert.equal(JSON.parse(lines[1]).timestamp, 1_700_000_001_000);
    cli.child.kill();
    await cli.done;
  });
});

test('edgessh logs 读取与跟随日志、NDJSON 输出与错误码映射', async (context) => {
  const { config } = await configPath(context);
  await processFixture({}, async (origin, seen) => {
    const human = await runCli(['logs', 'prod', '1234', '--source', 'journal', '--lines', '50', '--url', origin], {
      EDGESSH_CONFIG: config,
    });
    assert.equal(human.code, 0, human.stderr);
    assert.equal(human.stderr, '');
    assert.equal(human.stdout, 'line1 pid=1234\nline2 truncated\n');
    assert.equal(seen.logsRequest.type, 'process_logs');
    assert.equal(seen.logsRequest.pid, 1234);
    assert.equal(seen.logsRequest.lines, 50);
    assert.equal(seen.logsRequest.source, 'journal');
    assert.equal(seen.logsRequest.follow, false);
    assert.equal(Object.hasOwn(seen.logsRequest, 'path'), false);

    const json = await runCli(['logs', 'prod', '1234', '--follow', '--path', '/var/log/app.log', '--json', '--url', origin], {
      EDGESSH_CONFIG: config,
    });
    assert.equal(json.code, 0, json.stderr);
    const events = json.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(events.map((event) => event.type), ['start', 'chunk', 'chunk', 'end']);
    assert.equal(events[0].pid, 1234);
    assert.equal(events[0].source, 'journal');
    assert.equal(events[0].follow, true);
    assert.equal(events[1].data, 'line1 pid=1234\n');
    assert.equal(events[2].truncated, true);
    assert.equal(events[3].reason, 'closed');
    assert.equal(seen.logsRequest.follow, true);
    assert.equal(seen.logsRequest.path, '/var/log/app.log');

    const expected = [
      ['9001', 4, 'remote', 'Permission denied reading the log source'],
      ['9002', 4, 'remote', 'Required logging tool is not available'],
      ['9003', 4, 'remote', 'Timed out opening the log stream'],
      ['9004', 2, 'usage', 'Log path is not allowed'],
      ['9005', 4, 'remote', 'Log source was not found'],
    ];
    for (const [pid, code, kind, pattern] of expected) {
      const result = await runCli(['logs', 'prod', pid, '--url', origin], { EDGESSH_CONFIG: config });
      assert.equal(result.code, code, `${pid} => ${result.stderr}`);
      assert.match(result.stderr, new RegExp(`^edgessh: \\[${kind}\\] ${pattern}`));
      const withJson = await runCli(['logs', 'prod', pid, '--json', '--url', origin], { EDGESSH_CONFIG: config });
      assert.equal(withJson.code, code);
      assert.equal(JSON.parse(withJson.stderr).kind, kind);
    }
    assert.equal(seen.mainConnect.mode, undefined);
  });
});

function captureStream() {
  let output = '';
  return {
    write(chunk) { output += String(chunk); return true; },
    get output() { return output; },
  };
}

function fakeProcessClient(processChannel, seen) {
  const main = {
    send(message) { seen.mainMessages.push(message); },
    async until(type) {
      if (type === 'ready') return { type: 'ready' };
      if (type === 'process_attach') return { type: 'process_attach', url: '/api/processes?session=s1&token=ptok' };
      throw new Error(`unexpected until ${type}`);
    },
    close() { seen.closedMain = true; },
  };
  return {
    async request(path, body) {
      seen.requests.push({ path, body });
      if (path === '/api/connect') {
        return {
          sessionId: 's1', ticket: 't1',
          host: { id: HOST_ID, name: 'prod', host: '203.0.113.10', port: 22, username: 'root', authMethod: 'publickey' },
        };
      }
      throw new Error(`unexpected request ${path}`);
    },
    async open(path) {
      seen.opens.push(path);
      if (path.startsWith('/api/ssh?')) return main;
      if (path.startsWith('/api/processes?')) return processChannel;
      throw new Error(`unexpected open ${path}`);
    },
  };
}

test('logs --follow 中断时发送 process_logs_stop 并干净返回', async (context) => {
  const { directory } = await configPath(context);
  const previous = process.env.EDGESSH_CONFIG;
  process.env.EDGESSH_CONFIG = join(directory, 'config.json');
  context.after(() => {
    if (previous === undefined) delete process.env.EDGESSH_CONFIG;
    else process.env.EDGESSH_CONFIG = previous;
  });
  const abort = new AbortController();
  const sent = [];
  const seen = { requests: [], opens: [], mainMessages: [], closedMain: false };
  const processChannel = {
    send(message) { sent.push(message); },
    next() {
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(abort.signal.reason);
        if (abort.signal.aborted) { onAbort(); return; }
        abort.signal.addEventListener('abort', onAbort, { once: true });
        resolve({ type: 'process_logs_start', requestId: sent[0].requestId, pid: 7, source: 'journal', target: 'journal:_PID=7', follow: true });
      });
    },
    close() { seen.closedProcess = true; },
  };
  // 第一次 next 返回 start；第二次 next 等待并触发中断。
  const originalNext = processChannel.next.bind(processChannel);
  let calls = 0;
  processChannel.next = () => {
    calls++;
    if (calls === 1) return originalNext();
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abort.signal.reason);
      if (abort.signal.aborted) { onAbort(); return; }
      abort.signal.addEventListener('abort', onAbort, { once: true });
      setTimeout(() => abort.abort(new Error('Interrupted')), 10);
    });
  };
  const client = fakeProcessClient(processChannel, seen);
  const stdout = captureStream();
  const result = await runProcessLogs(
    { host: 'prod', pid: 7, lines: 200, follow: true, source: 'auto' },
    client,
    { options: { timeout: 600 }, signal: abort.signal, json: true, stdout },
  );
  assert.equal(result, undefined);
  assert.equal(sent[0].type, 'process_logs');
  assert.equal(sent[0].follow, true);
  const stop = sent.find((message) => message.type === 'process_logs_stop');
  assert.ok(stop, 'process_logs_stop should be sent on abort');
  assert.equal(stop.requestId, sent[0].requestId);
  assert.equal(seen.closedProcess, true);
  assert.equal(seen.closedMain, true);
  assert.match(stdout.output, /"type":"end".*"reason":"stopped"/);
});

test('processes --watch 中断时干净返回且关闭通道', async (context) => {
  const { directory } = await configPath(context);
  const previous = process.env.EDGESSH_CONFIG;
  process.env.EDGESSH_CONFIG = join(directory, 'config.json');
  context.after(() => {
    if (previous === undefined) delete process.env.EDGESSH_CONFIG;
    else process.env.EDGESSH_CONFIG = previous;
  });
  const abort = new AbortController();
  const sent = [];
  const seen = { requests: [], opens: [], mainMessages: [], closedMain: false };
  let calls = 0;
  const processChannel = {
    send(message) { sent.push(message); },
    next() {
      calls++;
      if (calls === 1) return Promise.resolve({ ...makeSnapshot(0), type: 'process_snapshot' });
      setTimeout(() => abort.abort(new Error('Interrupted')), 10);
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(abort.signal.reason);
        if (abort.signal.aborted) { onAbort(); return; }
        abort.signal.addEventListener('abort', onAbort, { once: true });
      });
    },
    close() { seen.closedProcess = true; },
  };
  const client = fakeProcessClient(processChannel, seen);
  const stdout = captureStream();
  await runProcessSnapshot({ host: 'prod' }, client, {
    options: { timeout: 600, watch: true }, signal: abort.signal, json: true, stdout,
  });
  assert.equal(sent[0].type, 'process_start');
  assert.equal(stdout.output.trim().split('\n').length, 1);
  assert.equal(JSON.parse(stdout.output.trim()).type, 'process_snapshot');
  assert.equal(seen.closedProcess, true);
  assert.equal(seen.closedMain, true);
});
