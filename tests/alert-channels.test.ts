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
      export { runCron, sendWebhook } from './src/observability/cron.ts';
      export { sendHostHealthWebhook, buildHostHealthNotification } from './src/health/host-health-webhook.ts';
      export { createCliToken } from './src/accounts/cli-tokens.ts';
      export { enableOtp, issueStepUpToken } from './src/accounts/security.ts';
      export { generateTotpSecret, totpCode } from './src/accounts/totp.ts';
      export { resetRateLimitForTests, protectedRateLimit, RATE_LIMIT_RULES } from './src/rate-limit.ts';
      export * from './src/notifications/alert-channels.ts';`,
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
  worker, runCron, sendHostHealthWebhook, createCliToken, enableOtp, issueStepUpToken,
  generateTotpSecret, totpCode, alertChannelsRoute, sendAlertEventToAccount,
  sendAlertChannelMessage, maskAlertUrl, resetRateLimitForTests, protectedRateLimit, RATE_LIMIT_RULES,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const keyA = Buffer.alloc(32, 31).toString('base64');
const keyB = Buffer.alloc(32, 32).toString('base64');
const origin = 'https://ssh.example.com';
const base = 1_800_000_000_000;

function fixture(overrides: Partial<Env> = {}) {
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
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: keyA,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'client-secret-value', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: {
      prepare,
      batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())),
    },
    ...overrides,
  } as unknown as Env;

  const call = async (method: string, pathname: string, body?: unknown, accountId = 'owner', cliToken?: any) => {
    const request = new Request(`https://example.com${pathname}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return alertChannelsRoute(request, env, accountId, pathname, cliToken);
  };

  const workerCall = (method: string, pathname: string, token?: string, body?: unknown, headers: Record<string, string> = {}) =>
    worker.fetch(new Request(`${origin}${pathname}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        Origin: origin,
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);

  return { sqlite, env, call, workerCall };
}

const baseChannel = {
  name: 'Ops Slack',
  type: 'slack',
  url: 'https://hooks.slack.com/services/T111/B222/SUPERSECRETPATH',
  events: ['host_offline'],
};

function channelBody(overrides: Record<string, unknown> = {}) {
  return { ...baseChannel, ...overrides };
}

function auditRows(sqlite: DatabaseSync, action: string): any[] {
  return sqlite.prepare('SELECT action, target_type, target_id, source FROM audit_log WHERE action = ? ORDER BY rowid').all(action);
}

test('告警渠道 CRUD：掩码、v2 加密存储、密钥轮换可解密、留空保持与校验', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());

  // 校验失败 400：Telegram 缺 chat_id、非 https、未知类型、未知事件、名称过长、URL 含凭据。
  await assert.rejects(f.call('POST', '/api/alert-channels', channelBody({ type: 'telegram' })), /chat_id/);
  await assert.rejects(f.call('POST', '/api/alert-channels', channelBody({ url: 'http://hooks.example.com/x' })), /https/);
  await assert.rejects(f.call('POST', '/api/alert-channels', channelBody({ type: 'email' })), /类型/);
  await assert.rejects(f.call('POST', '/api/alert-channels', channelBody({ events: ['unknown_event'] })), /未知的告警事件/);
  await assert.rejects(f.call('POST', '/api/alert-channels', channelBody({ name: 'X'.repeat(81) })), /渠道名称/);
  await assert.rejects(f.call('POST', '/api/alert-channels', channelBody({ url: 'https://user:pass@hooks.example.com/x' })), /用户名或密码/);
  await assert.rejects(f.call('POST', '/api/alert-channels', channelBody({ token: 'bad\ntoken' })), /令牌/);

  const token = 'super-secret-token-value';
  const created = await f.call('POST', '/api/alert-channels', channelBody({
    type: 'generic',
    token,
    events: ['host_offline', 'cert_expiring'],
    template: '{{title}} :: {{body}} :: {{counts}}',
    chatId: '@ops_channel',
  }));
  assert.equal(created.status, 201);
  const createdBody = await created.json() as any;
  const channel = createdBody.channel;
  assert.match(channel.id, /^[a-f0-9-]{36}$/);
  assert.equal(channel.maskedUrl, 'https://hooks.slack.com/services/****');
  assert.equal(channel.urlHost, 'hooks.slack.com');
  assert.equal(channel.hasToken, true);
  assert.deepEqual(channel.events, ['host_offline', 'cert_expiring']);
  assert.equal(channel.enabled, true);
  const serialized = JSON.stringify(createdBody);
  assert.equal(serialized.includes('SUPERSECRETPATH'), false);
  assert.equal(serialized.includes(token), false);
  const baseUrlPattern = new RegExp(baseChannel.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  assert.equal(baseUrlPattern.test(serialized), false);

  // D1 只保存 v2 密文（含 kid），无明文 URL/令牌。
  const row = f.sqlite.prepare('SELECT * FROM alert_channels WHERE id = ?').get(channel.id) as any;
  assert.match(row.url_encrypted, /^v2\.[A-Za-z0-9_-]+\.[^.]+\.[^.]+$/);
  assert.match(row.token_encrypted, /^v2\.[A-Za-z0-9_-]+\.[^.]+\.[^.]+$/);
  assert.equal(row.url_encrypted.includes('SUPERSECRETPATH'), false);
  assert.equal(row.token_encrypted.includes(token), false);
  assert.match(row.url_encrypted.split('.')[1], /^[a-f0-9]{16}$/);

  // 列表只回传掩码与 hasToken。
  const listed = await (await f.call('GET', '/api/alert-channels')).json() as any;
  assert.equal(listed.channels.length, 1);
  assert.equal(listed.channels[0].maskedUrl, 'https://hooks.slack.com/services/****');
  assert.equal(listed.channels[0].hasToken, true);
  assert.equal(JSON.stringify(listed).includes('SUPERSECRETPATH'), false);
  assert.equal(JSON.stringify(listed).includes(token), false);
  assert.equal(listed.limit, 10);
  assert.ok(listed.events.includes('scheduled_batch_success'));

  // 密钥轮换：新写密钥 k2 + 旧密钥 k1 仍可解密历史密文，新写入使用 k2。
  const rotated = fixture({ ENCRYPTION_KEYS: `k2:${keyB},k1:${keyA}` });
  rotated.sqlite.prepare(`INSERT INTO alert_channels(id, account_id, name, type, url_encrypted, token_encrypted,
    chat_id, template, extra, events, enabled, created_at, updated_at, last_test_at, last_result)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.id, row.account_id, row.name, row.type, row.url_encrypted, row.token_encrypted,
    row.chat_id, row.template, row.extra, row.events, row.enabled, row.created_at, row.updated_at,
    row.last_test_at, row.last_result,
  );
  const rotatedList = await (await rotated.call('GET', '/api/alert-channels')).json() as any;
  assert.equal(rotatedList.channels[0].maskedUrl, 'https://hooks.slack.com/services/****');
  assert.equal(rotatedList.channels[0].hasToken, true);
  const created2 = await rotated.call('POST', '/api/alert-channels', channelBody({ name: 'Rotated' }));
  assert.equal(created2.status, 201);
  const row2 = rotated.sqlite.prepare('SELECT url_encrypted FROM alert_channels WHERE id = ?')
    .get((await created2.json() as any).channel.id) as any;
  assert.equal(row2.url_encrypted.split('.')[1], 'k2');
  rotated.sqlite.close();

  // 更新：敏感字段留空/_省略_时保持原值；非敏感字段更新；禁用。
  const updated = await f.call('PATCH', `/api/alert-channels/${channel.id}`, {
    name: 'Renamed', enabled: false, events: ['cert_expiring'],
  });
  assert.equal(updated.status, 200);
  const updatedBody = await updated.json() as any;
  assert.equal(updatedBody.channel.name, 'Renamed');
  assert.equal(updatedBody.channel.enabled, false);
  assert.equal(updatedBody.channel.maskedUrl, 'https://hooks.slack.com/services/****');
  assert.equal(updatedBody.channel.hasToken, true);
  const rowAfter = f.sqlite.prepare('SELECT url_encrypted, token_encrypted FROM alert_channels WHERE id = ?').get(channel.id) as any;
  assert.match(rowAfter.url_encrypted, /^v2\./);
  assert.match(rowAfter.token_encrypted, /^v2\./);

  // 更新时显式传入非法 URL 仍然 400；Telegram 缺 chat_id 400。
  await assert.rejects(f.call('PUT', `/api/alert-channels/${channel.id}`, { url: 'http://bad.example.com' }), /https/);
  await assert.rejects(f.call('PUT', `/api/alert-channels/${channel.id}`, { type: 'telegram', chatId: '' }), /chat_id/);

  // 跨账户隔离：列表为空，读取/更新/删除/测试返回 404。
  assert.deepEqual((await (await f.call('GET', '/api/alert-channels', undefined, 'other')).json() as any).channels, []);
  await assert.rejects(f.call('GET', `/api/alert-channels/${channel.id}`, undefined, 'other'), /不存在/);
  await assert.rejects(f.call('PUT', `/api/alert-channels/${channel.id}`, { name: 'X' }, 'other'), /不存在/);
  await assert.rejects(f.call('DELETE', `/api/alert-channels/${channel.id}`, undefined, 'other'), /不存在/);
  await assert.rejects(f.call('POST', `/api/alert-channels/${channel.id}/test`, {}, 'other'), /不存在/);

  // 审计创建/更新事件仅记录资源 ID，不含敏感值。
  const createAudit = auditRows(f.sqlite, 'alert_channel.create');
  assert.equal(createAudit.length, 1);
  assert.equal(createAudit[0].target_type, 'alert_channel');
  assert.equal(createAudit[0].target_id, channel.id);
  assert.equal(JSON.stringify(createAudit).includes('SUPERSECRETPATH'), false);
  assert.equal(auditRows(f.sqlite, 'alert_channel.update').length, 1);

  // 删除后 404，并记录删除审计。
  const removed = await f.call('DELETE', `/api/alert-channels/${channel.id}`);
  assert.equal(removed.status, 200);
  await assert.rejects(f.call('DELETE', `/api/alert-channels/${channel.id}`), /不存在/);
  assert.equal(auditRows(f.sqlite, 'alert_channel.delete').length, 1);
});

test('告警渠道每账户最多 10 个，超出返回 409；Telegram 需有效 chat_id', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const telegram = await f.call('POST', '/api/alert-channels', channelBody({
    name: 'TG', type: 'telegram', url: 'https://api.telegram.org/botSECRET/sendMessage', chatId: '-1001234567890',
  }));
  assert.equal(telegram.status, 201);
  assert.equal(JSON.stringify(await telegram.json()).includes('SECRET'), false);
  await assert.rejects(f.call('POST', '/api/alert-channels', channelBody({ name: 'Bad TG', type: 'telegram', chatId: 'bad chat' })), /chat_id/);
  for (let index = 1; index < 10; index++) {
    const response = await f.call('POST', '/api/alert-channels', channelBody({ name: `Channel ${index}` }));
    assert.equal(response.status, 201);
  }
  await assert.rejects(f.call('POST', '/api/alert-channels', channelBody({ name: 'Overflow' })), /最多保存 10 个告警渠道/);
  // 其他账户仍有独立额度。
  const other = await f.call('POST', '/api/alert-channels', channelBody({ name: 'Other' }), 'other');
  assert.equal(other.status, 201);
});

test('事件路由：每个事件只匹配启用且订阅该事件的渠道，未知事件 400', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  const create = async (name: string, events: string[], enabled = true, type = 'generic') => {
    const response = await f.call('POST', '/api/alert-channels', channelBody({
      name, type, url: `https://hooks.example.com/${name}`, events, enabled,
    }));
    assert.equal(response.status, 201);
    return (await response.json() as any).channel.id as string;
  };
  const channelA = await create('a', ['host_offline']);
  const channelB = await create('b', ['host_offline', 'scheduled_batch_failed']);
  const channelC = await create('c', ['host_offline'], false);
  await create('d', ['cert_expiring']);

  // 路由映射保留禁用渠道的订阅（界面可编辑），发送时禁用渠道不参与。
  const routes = await (await f.call('GET', '/api/alert-routes')).json() as any;
  assert.deepEqual([...routes.routes.host_offline].sort(), [channelA, channelB, channelC].sort());
  assert.equal(routes.routes.cert_expiring.length, 1);
  assert.deepEqual(routes.routes.cron_alert, []);

  const calls: string[] = [];
  const fetchImpl = (async (url: any) => {
    calls.push(String(url));
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  const notification = { title: 'T', text: 'B', timestamp: base, counts: { offline: 1 } };
  const result = await sendAlertEventToAccount(f.env, 'owner', 'host_offline', notification, { fetchImpl, sleep: async () => undefined });
  assert.deepEqual({ configured: result.configured, matched: result.matched, sent: result.sent, failed: result.failed }, {
    configured: true, matched: 2, sent: 2, failed: 0,
  });
  assert.deepEqual(calls.sort(), ['https://hooks.example.com/a', 'https://hooks.example.com/b']);

  // 禁用渠道即使订阅事件也不发送；未订阅事件不匹配。
  calls.length = 0;
  const cert = await sendAlertEventToAccount(f.env, 'owner', 'cert_expiring', notification, { fetchImpl, sleep: async () => undefined });
  assert.equal(cert.matched, 1);
  assert.deepEqual(calls, ['https://hooks.example.com/d']);
  calls.length = 0;
  const unmatched = await sendAlertEventToAccount(f.env, 'owner', 'scheduled_batch_success', notification, { fetchImpl, sleep: async () => undefined });
  assert.equal(unmatched.matched, 0);
  assert.equal(unmatched.configured, true);
  assert.equal(calls.length, 0);

  // 事件路由 PUT：重排路由并写审计；未知事件 400；跨账户渠道 404。
  const saved = await f.call('PUT', '/api/alert-routes', {
    routes: { host_offline: [channelA], scheduled_batch_success: [channelA, channelB] },
  });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json() as any;
  assert.deepEqual(savedBody.routes.host_offline, [channelA]);
  assert.deepEqual([...savedBody.routes.scheduled_batch_success].sort(), [channelA, channelB].sort());
  assert.deepEqual(savedBody.routes.cert_expiring, []);
  assert.equal(auditRows(f.sqlite, 'alert_routes.update').length, 1);
  await assert.rejects(f.call('PUT', '/api/alert-routes', { routes: { not_an_event: [channelA] } }), /未知的告警事件/);
  await assert.rejects(f.call('PUT', '/api/alert-routes', { routes: { host_offline: ['00000000-0000-4000-8000-000000000000'] } }), /不存在/);
  await assert.rejects(
    f.call('PUT', '/api/alert-routes', { routes: { host_offline: [channelA] } }, 'other'),
    /不存在/,
  );
});

test('发送路径：平台载荷、模板占位符、失败隔离、有限重试与日志脱敏', async (context) => {
  const f = fixture({ CRON_WEBHOOK_RETRIES: '1', CRON_WEBHOOK_RETRY_DELAY_MS: '0' });
  context.after(() => f.sqlite.close());
  const secretUrl = 'https://hooks.example.com/secret-path-xyz';
  const secretToken = '{{SECRET_wph4fbfg}}token-xyz';
  const create = async (name: string, type: string, events: string[], extra: Record<string, unknown> = {}) => {
    const response = await f.call('POST', '/api/alert-channels', channelBody({
      name, type, events, url: extra.url ?? `https://hooks.example.com/${name}`,
      ...(extra.token ? { token: extra.token } : {}),
      ...(extra.template ? { template: extra.template } : {}),
      ...(extra.chatId ? { chatId: extra.chatId } : {}),
    }));
    assert.equal(response.status, 201);
    return (await response.json() as any).channel.id as string;
  };
  // 失败渠道（始终 500，响应体含敏感字符串）+ 成功渠道（generic 带 Bearer 与模板）。
  await create('failing', 'generic', ['host_offline'], { url: secretUrl, token: secretToken });
  await create('ok', 'generic', ['host_offline'], { template: '{{title}}|{{time}}|{{counts}}|{{body}}' });
  await create('feishu', 'feishu', ['cert_expiring']);
  await create('slack', 'slack', ['cert_expiring']);
  await create('discord', 'discord', ['cert_expiring']);
  await create('telegram', 'telegram', ['cert_expiring'], { url: 'https://api.telegram.org/botSECRET/sendMessage', chatId: '-100123' });

  const calls: Array<{ url: string; headers: Record<string, string>; body: any; hasSignal: boolean }> = [];
  const fetchImpl = (async (url: any, init: any) => {
    calls.push({
      url: String(url), headers: init.headers, body: JSON.parse(init.body),
      hasSignal: init.signal instanceof AbortSignal,
    });
    if (String(url) === secretUrl) return new Response('RESPONSE_SECRET_BODY', { status: 500 });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;

  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try {
    const notification = { title: 'EdgeSSH 告警', text: '离线 1 台', timestamp: base, counts: { offline: 1 } };
    const result = await sendAlertEventToAccount(f.env, 'owner', 'host_offline', notification, {
      fetchImpl, sleep: async () => undefined,
    });
    assert.equal(result.matched, 2);
    assert.equal(result.sent, 1);
    assert.equal(result.failed, 1);
    // 失败渠道重试 2 次（retries=1），成功渠道 1 次。
    assert.equal(result.attempts, 3);
    const failingCalls = calls.filter((call) => call.url === secretUrl);
    assert.equal(failingCalls.length, 2);
    assert.equal(failingCalls[0].headers.Authorization, `Bearer ${secretToken}`);
    assert.equal(failingCalls[0].hasSignal, true);
    const okCall = calls.find((call) => call.url === 'https://hooks.example.com/ok')!;
    assert.match(okCall.body.text, /^EdgeSSH 告警\|\d{4}-\d{2}-\d{2}T.*\|\{"offline":1\}\|离线 1 台$/);
    assert.equal(okCall.body.event, 'host_offline');

    // 失败日志受控：只有事件/错误码，不含 URL、令牌或响应体。
    assert.ok(errors.length >= 1);
    const logs = errors.join('\n');
    assert.match(logs, /alert_channel\.send_failed/);
    assert.match(logs, /http_500/);
    const secretPattern = new RegExp(secretUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    assert.equal(secretPattern.test(logs), false);
    assert.equal(/secret-path-xyz/.test(logs), false);
    assert.equal(logs.includes(secretToken), false);
    assert.equal(logs.includes('RESPONSE_SECRET_BODY'), false);

    // 各平台载荷格式与 Telegram chat_id。
    calls.length = 0;
    const cert = await sendAlertEventToAccount(f.env, 'owner', 'cert_expiring', notification, {
      fetchImpl, sleep: async () => undefined,
    });
    assert.equal(cert.sent, 4);
    const byUrl = new Map(calls.map((call) => [call.url, call.body]));
    assert.deepEqual(byUrl.get('https://hooks.example.com/feishu'), { msg_type: 'text', content: { text: '离线 1 台' } });
    assert.deepEqual(byUrl.get('https://hooks.example.com/slack'), { text: '离线 1 台' });
    assert.deepEqual(byUrl.get('https://hooks.example.com/discord'), { content: '离线 1 台' });
    const telegramCall = calls.find((call) => {
      const parsed = new URL(call.url);
      return parsed.protocol === 'https:' && parsed.hostname === 'api.telegram.org'
        && parsed.pathname === '/botSECRET/sendMessage';
    });
    assert.ok(telegramCall, 'expected telegram sendMessage request');
    const telegramBody = telegramCall.body;
    assert.equal(telegramBody.chat_id, '-100123');
    assert.equal(telegramBody.text, '离线 1 台');

    // 网络失败重试后成功。
    let attempts = 0;
    const flaky = (async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('network down');
      return new Response('ok', { status: 200 });
    }) as typeof fetch;
    const single = await sendAlertEventToAccount(f.env, 'owner', 'host_offline', notification, {
      fetchImpl: flaky, sleep: async () => undefined,
    });
    // 两个渠道：失败渠道第 1 次抛错后第 2 次成功；ok 渠道直接成功。
    assert.equal(single.sent, 2);
    assert.equal(attempts, 3);
  } finally {
    console.error = originalError;
  }

  // 发送前兜底校验：非 https 与缺 chat_id 直接跳过，不发起请求。
  let called = 0;
  const noFetch = (async () => { called += 1; return new Response('ok', { status: 200 }); }) as typeof fetch;
  const insecure = await sendAlertChannelMessage(f.env, {
    id: 'x', accountId: 'owner', name: 'bad', type: 'generic', url: 'http://insecure.example.com', events: [], enabled: true,
    createdAt: 0, updatedAt: 0,
  }, { title: 't', text: 'x', timestamp: base, counts: {} }, { fetchImpl: noFetch });
  assert.equal(insecure.skipped, 'insecure_url');
  const missingChat = await sendAlertChannelMessage(f.env, {
    id: 'x', accountId: 'owner', name: 'tg', type: 'telegram', url: 'https://api.telegram.org/botx/sendMessage', events: [], enabled: true,
    createdAt: 0, updatedAt: 0,
  }, { title: 't', text: 'x', timestamp: base, counts: {} }, { fetchImpl: noFetch });
  assert.equal(missingChat.skipped, 'missing_chat_id');
  assert.equal(called, 0);
});

test('主机健康告警：命中 UI 渠道时替换环境变量，未命中事件完全回退 HOST_HEALTH_WEBHOOK_*', async (context) => {
  const f = fixture({
    HOST_HEALTH_WEBHOOK_URL: 'https://env.example.com/health',
    HOST_HEALTH_WEBHOOK_TYPE: 'generic',
    HOST_HEALTH_WEBHOOK_TOKEN: 'env-token',
    CRON_WEBHOOK_RETRIES: '0',
  });
  context.after(() => f.sqlite.close());
  const alerts = [
    { type: 'offline', hostId: 'host-1', accountId: 'owner', at: base, consecutiveOffline: 3, threshold: 3 },
    { type: 'recovered', hostId: 'host-2', accountId: 'owner', at: base },
  ];

  // 未配置 UI 渠道：完全回退环境变量行为，发送到 HOST_HEALTH_WEBHOOK_URL。
  const envCalls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const envFetch = (async (url: any, init: any) => {
    envCalls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  const envResult = await sendHostHealthWebhook(f.env, alerts, base, { fetchImpl: envFetch, sleep: async () => undefined });
  assert.equal(envResult.sent, true);
  assert.equal(envResult.attempts, 1);
  assert.equal(envResult.type, 'generic');
  assert.equal(envCalls.length, 1);
  assert.equal(envCalls[0].url, 'https://env.example.com/health');
  assert.equal(envCalls[0].body.event, 'host_health.alert');
  assert.equal(envCalls[0].headers.Authorization, 'Bearer env-token');
  assert.equal(envCalls[0].body.alerts.length, 2);

  // 创建仅路由 host_offline 的 UI 渠道：离线告警发往 UI，恢复告警仍回退环境变量。
  const created = await f.call('POST', '/api/alert-channels', channelBody({
    name: 'UI Generic', type: 'generic', url: 'https://ui.example.com/alert', events: ['host_offline'],
  }));
  assert.equal(created.status, 201);
  const calls: string[] = [];
  const fetchImpl = (async (url: any) => {
    calls.push(String(url));
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  const mixed = await sendHostHealthWebhook(f.env, alerts, base, { fetchImpl, sleep: async () => undefined });
  assert.equal(mixed.sent, true);
  assert.equal(mixed.channels.matched, 1);
  assert.equal(calls.filter((url) => url === 'https://ui.example.com/alert').length, 1);
  assert.equal(calls.filter((url) => url === 'https://env.example.com/health').length, 1);

  // 仅离线告警且已路由：不会再发往环境变量 URL。
  calls.length = 0;
  const uiOnly = await sendHostHealthWebhook(f.env, [alerts[0]], base, { fetchImpl, sleep: async () => undefined });
  assert.equal(uiOnly.sent, true);
  assert.deepEqual(calls, ['https://ui.example.com/alert']);

  // 无告警不发送。
  assert.equal((await sendHostHealthWebhook(f.env, [], base, { fetchImpl })).skipped, 'no_alerts');

  // UI 渠道发送失败不抛错、不阻塞；仍返回受控失败结果。
  const failFetch = (async () => { throw new Error('network'); }) as typeof fetch;
  const failed = await sendHostHealthWebhook(f.env, [alerts[0]], base, { fetchImpl: failFetch, sleep: async () => undefined });
  assert.equal(failed.sent, false);
  assert.equal(failed.channels.failed, 1);

  // D1 不可用/表缺失时安全回退环境变量；没有 Webhook 配置时安全跳过，不阻塞采样。
  const brokenEnv = { ...f.env, DB: { prepare() { throw new Error('D1 down'); } } } as unknown as Env;
  const fallback = await sendHostHealthWebhook(brokenEnv, [alerts[0]], base, { fetchImpl, sleep: async () => undefined });
  assert.equal(fallback.sent, true);
  const noConfig = await sendHostHealthWebhook(
    { DB: { prepare() { throw new Error('D1 down'); } } } as unknown as Env, [alerts[0]], base,
    { fetchImpl, sleep: async () => undefined },
  );
  assert.equal(noConfig.skipped, 'not_configured');
});

test('Cron 巡检：UI 渠道按事件（cron_alert / cert_expiring）路由，未命中时回退 CRON_WEBHOOK_URL', async (context) => {
  const f = fixture({
    CRON_ENABLED: 'true', CRON_WEBHOOK_URL: 'https://env.example.com/cron', CRON_WEBHOOK_TYPE: 'generic',
    CRON_WEBHOOK_RETRIES: '0',
  });
  context.after(() => f.sqlite.close());
  f.sqlite.prepare('INSERT OR REPLACE INTO rate_limits(key, window_start, count, expires_at) VALUES (?, ?, ?, ?)')
    .run('auth:ip:203.0.113.9', base - 1000, 25, base + 60_000);

  // 先创建只订阅 cert_expiring 的渠道：cron 异常告警（cron_alert）未命中，回退环境变量 Webhook。
  const certOnly = await f.call('POST', '/api/alert-channels', channelBody({
    name: 'Cert only', type: 'generic', url: 'https://ui.example.com/cert', events: ['cert_expiring'],
  }));
  assert.equal(certOnly.status, 201);
  const calls: Array<{ url: string; body: any }> = [];
  const fetchImpl = (async (url: any, init: any) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  const first = await runCron(f.env, { now: base, fetchImpl, sleep: async () => undefined });
  assert.equal(first.hasAlerts, true);
  assert.equal(first.notified, true);
  assert.equal(first.notification.webhook?.sent, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://env.example.com/cron');

  // 再创建订阅 cron_alert 的渠道：UI 渠道接管，环境变量 Webhook 不再发送。
  const cronAlert = await f.call('POST', '/api/alert-channels', channelBody({
    name: 'Cron alert', type: 'slack', url: 'https://ui.example.com/cron', events: ['cron_alert'],
  }));
  assert.equal(cronAlert.status, 201);
  calls.length = 0;
  const now2 = base + 2 * 60 * 60_000;
  f.sqlite.prepare('INSERT OR REPLACE INTO rate_limits(key, window_start, count, expires_at) VALUES (?, ?, ?, ?)')
    .run('auth:ip:203.0.113.9', now2 - 1000, 40, now2 + 60_000);
  const second = await runCron(f.env, { now: now2, fetchImpl, sleep: async () => undefined });
  assert.equal(second.hasAlerts, true);
  assert.equal(second.notified, true);
  assert.equal(second.notification.webhook, undefined);
  assert.equal(second.notification.channels?.matched, 1);
  assert.equal(second.notification.channels?.sent, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://ui.example.com/cron');
  assert.equal(calls[0].body.text.includes('203.0.113.9'), false);
});

test('API 权限与审计：read 令牌只读、manage 令牌可写、匿名 401，测试发送写审计且不回显敏感值', async (context) => {
  const f = fixture({ CRON_WEBHOOK_RETRIES: '0' });
  context.after(() => f.sqlite.close());
  const manage = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Manager',
    actions: ['manage'], hostIds: null, expiresInDays: 7,
  });
  const read = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Reader',
    actions: ['read'], hostIds: null, expiresInDays: 7,
  });

  assert.equal((await f.workerCall('GET', '/api/alert-channels')).status, 401);
  assert.equal((await f.workerCall('GET', '/api/alert-channels', read.token)).status, 200);
  const readWrite = await f.workerCall('POST', '/api/alert-channels', read.token, channelBody());
  assert.equal(readWrite.status, 403);
  const readRoutes = await f.workerCall('PUT', '/api/alert-routes', read.token, { routes: {} });
  assert.equal(readRoutes.status, 403);

  const created = await f.workerCall('POST', '/api/alert-channels', manage.token, channelBody({
    type: 'generic', url: 'https://hooks.example.com/SENSITIVE', token: '{{SECRET_2mrfj3vd}}token',
  }));
  assert.equal(created.status, 201);
  const { channel } = await created.json() as any;
  const createAudit = f.sqlite.prepare(
    `SELECT action, target_type, target_id, source FROM audit_log WHERE action = 'alert_channel.create'`,
  ).get() as any;
  assert.equal(createAudit.target_type, 'alert_channel');
  assert.equal(createAudit.target_id, channel.id);
  assert.match(String(createAudit.source), /^cli:Manager/);

  // 测试发送：mock fetch 成功，写 alert_channel.test 审计，响应不含 URL/令牌/响应体。
  let sentBody = '';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    sentBody = String(init.body);
    return new Response('RESPONSE_SECRET_BODY', { status: 200 });
  }) as typeof fetch;
  try {
    const tested = await f.workerCall('POST', `/api/alert-channels/${channel.id}/test`, manage.token, {});
    assert.equal(tested.status, 200);
    const testedBody = await tested.json() as any;
    assert.equal(testedBody.sent, true);
    assert.equal(testedBody.attempts, 1);
    assert.equal(testedBody.result, 'ok');
    const testedText = JSON.stringify(testedBody);
    assert.equal(testedText.includes('SENSITIVE'), false);
    assert.equal(testedText.includes('{{SECRET_2mrfj3vd}}token'), false);
    assert.equal(testedText.includes('RESPONSE_SECRET_BODY'), false);
    assert.equal(sentBody.includes('SENSITIVE'), false);
    assert.equal(auditRows(f.sqlite, 'alert_channel.test').length, 1);
    const row = f.sqlite.prepare('SELECT last_test_at, last_result FROM alert_channels WHERE id = ?').get(channel.id) as any;
    assert.ok(Number(row.last_test_at) > 0);
    assert.equal(row.last_result, 'ok');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 测试失败记录受控 last_result，不泄露响应体。
  globalThis.fetch = (async () => new Response('RESPONSE_SECRET_BODY', { status: 503 })) as typeof fetch;
  try {
    const failed = await f.workerCall('POST', `/api/alert-channels/${channel.id}/test`, manage.token, {});
    assert.equal(failed.status, 200);
    const failedBody = await failed.json() as any;
    assert.equal(failedBody.sent, false);
    assert.equal(failedBody.result, 'http_503');
    assert.equal(JSON.stringify(failedBody).includes('RESPONSE_SECRET_BODY'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('MFA step-up：创建/测试/删除需二次验证令牌且单次使用，失败不写审计', async (context) => {
  const f = fixture({ CRON_WEBHOOK_RETRIES: '0' });
  context.after(() => f.sqlite.close());
  const now = base - 3_600_000;
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, now - 120_000), now - 120_000);
  const manage = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Manager',
    actions: ['manage'], hostIds: null, expiresInDays: 7,
  });
  const issue = async (offset: number) => {
    const at = now + offset;
    return (await issueStepUpToken(f.env, 'owner', await totpCode(secret, at), at)).token as string;
  };

  const denied = await f.workerCall('POST', '/api/alert-channels', manage.token, channelBody());
  assert.equal(denied.status, 403);
  assert.equal((await denied.json() as any).code, 'step_up_required');
  assert.equal(auditRows(f.sqlite, 'alert_channel.create').length, 0);

  const stepToken = await issue(60_000);
  const created = await f.workerCall('POST', '/api/alert-channels', manage.token, channelBody(), {
    'X-Step-Up-Token': stepToken,
  });
  assert.equal(created.status, 201);
  const { channel } = await created.json() as any;
  assert.equal(auditRows(f.sqlite, 'alert_channel.create').length, 1);
  const reused = await f.workerCall('PUT', `/api/alert-channels/${channel.id}`, manage.token, { name: 'Reuse' }, {
    'X-Step-Up-Token': stepToken,
  });
  assert.equal(reused.status, 403);
  assert.equal((await reused.json() as any).code, 'step_up_reused');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('ok', { status: 200 })) as typeof fetch;
  try {
    const deniedTest = await f.workerCall('POST', `/api/alert-channels/${channel.id}/test`, manage.token, {});
    assert.equal(deniedTest.status, 403);
    assert.equal((await deniedTest.json() as any).code, 'step_up_required');
    const testToken = await issue(120_000);
    const tested = await f.workerCall('POST', `/api/alert-channels/${channel.id}/test`, manage.token, {}, {
      'X-Step-Up-Token': testToken,
    });
    assert.equal(tested.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const deleteToken = await issue(180_000);
  const deleted = await f.workerCall('DELETE', `/api/alert-channels/${channel.id}`, manage.token, undefined, {
    'X-Step-Up-Token': deleteToken,
  });
  assert.equal(deleted.status, 200);
  assert.equal(auditRows(f.sqlite, 'alert_channel.delete').length, 1);
});

test('限流：告警渠道写操作与测试发送使用账号+IP 双维度规则，超限返回 429', async (context) => {
  resetRateLimitForTests();
  assert.deepEqual(protectedRateLimit('POST', '/api/alert-channels'), {
    rule: RATE_LIMIT_RULES.alertChannelWrite, dimensions: ['ip', 'account'],
  });
  assert.deepEqual(protectedRateLimit('PUT', '/api/alert-routes'), {
    rule: RATE_LIMIT_RULES.alertChannelWrite, dimensions: ['ip', 'account'],
  });
  assert.deepEqual(protectedRateLimit('DELETE', `/api/alert-channels/${'a'.repeat(8)}-1111-4111-8111-111111111111`), {
    rule: RATE_LIMIT_RULES.alertChannelWrite, dimensions: ['ip', 'account'],
  });
  assert.deepEqual(protectedRateLimit('POST', `/api/alert-channels/${'a'.repeat(8)}-1111-4111-8111-111111111111/test`), {
    rule: RATE_LIMIT_RULES.alertChannelTest, dimensions: ['ip', 'account'],
  });
  assert.equal(protectedRateLimit('GET', '/api/alert-channels'), null);
  assert.equal(protectedRateLimit('GET', '/api/alert-routes'), null);

  const f = fixture({ CRON_WEBHOOK_RETRIES: '0' });
  context.after(() => { f.sqlite.close(); resetRateLimitForTests(); });
  const manage = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Manager',
    actions: ['manage'], hostIds: null, expiresInDays: 7,
  });
  const created = await f.workerCall('POST', '/api/alert-channels', manage.token, channelBody());
  assert.equal(created.status, 201);
  const { channel } = await created.json() as any;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('ok', { status: 200 })) as typeof fetch;
  try {
    for (let index = 0; index < RATE_LIMIT_RULES.alertChannelTest.limit; index++) {
      const response = await f.workerCall('POST', `/api/alert-channels/${channel.id}/test`, manage.token, {});
      assert.equal(response.status, 200);
    }
    const limited = await f.workerCall('POST', `/api/alert-channels/${channel.id}/test`, manage.token, {});
    assert.equal(limited.status, 429);
    assert.equal((await limited.json() as any).code, 'rate_limited');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('掩码工具：不回传路径与查询参数', () => {
  assert.equal(maskAlertUrl('https://hooks.slack.com/services/T111/B222/SECRET?x=1'), 'https://hooks.slack.com/services/****');
  assert.equal(maskAlertUrl('https://api.telegram.org/botSECRET/sendMessage'), 'https://api.telegram.org/****');
  assert.equal(maskAlertUrl('https://discord.com/api/webhooks/123/SECRET'), 'https://discord.com/api/webhooks/****');
  assert.equal(maskAlertUrl('https://open.feishu.cn/open-apis/bot/v2/hook/SECRET'), 'https://open.feishu.cn/open-apis/bot/****');
  assert.equal(maskAlertUrl('https://hooks.example.com/SECRET'), 'https://hooks.example.com/****');
  assert.equal(maskAlertUrl('not a url'), '****');
});
