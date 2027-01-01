import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';
import { WEBPUSH_MAX_SUBSCRIPTIONS_PER_ACCOUNT, base64UrlEncode, concatBytes, toBytes } from '../src/notifications/webpush.ts';

const bundle = await build({
  stdin: {
    contents: `export * from './src/accounts/security.ts';
      export * from './src/accounts/audit.ts';
      export * from './src/notifications/push-subscriptions.ts';
      export { pushSecurityRoute } from './src/notifications/push-subscriptions.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  plugins: [{ name: 'no-real-sockets', setup(build) {
    build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
    build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export function connect() { throw Error("Real sockets forbidden"); }' }));
  } }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  securityRoute, listAudit, pushSecurityRoute, listPushSubscriptions,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const MIGRATIONS = [
  '0001_accounts.sql', '0005_keychain.sql', '0006_security_audit.sql', '0010_host_metadata.sql',
  '0012_audit_retention.sql', '0015_audit_source.sql', '0016_metadata_index.sql', '0017_step_up_uses.sql',
  '0018c_webauthn_credentials.sql', '0019_recovery_codes.sql', '0020_audit_chain_and_recordings.sql',
  '0025_push_subscriptions.sql', '0031_audit_details.sql',
];

async function generateVapid() {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
  )) as CryptoKeyPair;
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const publicKey = base64UrlEncode(concatBytes(
    new Uint8Array([0x04]), base64UrlDecode(publicJwk.x!), base64UrlDecode(publicJwk.y!),
  ));
  return { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateJwk.d! };
}

function base64UrlDecode(value: string): Uint8Array {
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(normalized + '='.repeat((4 - (normalized.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function subscriptionPayload(endpoint = 'https://fcm.googleapis.com/fcm/send/abc123') {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'],
  )) as CryptoKeyPair;
  const p256dh = base64UrlEncode(toBytes(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const auth = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
  return { endpoint, keys: { p256dh, auth } };
}

function fixture(overrides: Record<string, unknown> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of MIGRATIONS) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  const prepare = (sql: string) => {
    let params: any[] = [];
    const query = sqlite.prepare(sql);
    const statement = {
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const env = {
    ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
    DB: { prepare },
    ...overrides,
  } as unknown as Env;
  return { sqlite, env };
}

function jsonRequest(url: string, method = 'POST', body?: unknown) {
  return new Request(url, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('推送订阅接口：登记、摘要列表不回传密钥、去重刷新并写审计', async (context) => {
  const vapid = await generateVapid();
  const f = fixture({ ...vapid, VAPID_SUBJECT: 'mailto:ops@example.com' });
  context.after(() => f.sqlite.close());
  const payload = await subscriptionPayload();

  const status = await (await securityRoute(
    jsonRequest('https://ssh.example.com/api/security/push', 'GET'), f.env, 'owner', '/api/security/push',
  )).json() as any;
  assert.equal(status.enabled, true);
  assert.equal(status.publicKey, vapid.VAPID_PUBLIC_KEY);
  assert.equal(status.maxSubscriptions, WEBPUSH_MAX_SUBSCRIPTIONS_PER_ACCOUNT);
  assert.deepEqual(status.subscriptions, []);
  assert.equal(JSON.stringify(status).includes(vapid.VAPID_PRIVATE_KEY), false);

  const created = await securityRoute(
    jsonRequest('https://ssh.example.com/api/security/push/subscriptions', 'POST', payload),
    f.env, 'owner', '/api/security/push/subscriptions',
  );
  assert.equal(created.status, 200);
  const createdBody = await created.json() as any;
  assert.equal(createdBody.created, true);
  assert.match(createdBody.subscription.id, /^[0-9a-f-]{36}$/);
  assert.equal(createdBody.subscription.endpointHost, 'fcm.googleapis.com');
  assert.match(createdBody.subscription.endpointHash, /^[a-f0-9]{16}$/);
  assert.equal(JSON.stringify(createdBody).includes(payload.endpoint), false);
  assert.equal(JSON.stringify(createdBody).includes(payload.keys.p256dh), false);
  assert.equal(JSON.stringify(createdBody).includes(payload.keys.auth), false);

  // 数据库中仅保存原始订阅密钥（用于加密），不暴露给客户端；
  const stored = f.sqlite.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions').get() as any;
  assert.equal(stored.endpoint, payload.endpoint);
  assert.equal(stored.p256dh, payload.keys.p256dh);
  assert.equal(stored.auth, payload.keys.auth);

  const listed = await (await securityRoute(
    jsonRequest('https://ssh.example.com/api/security/push', 'GET'), f.env, 'owner', '/api/security/push',
  )).json() as any;
  assert.equal(listed.subscriptions.length, 1);
  assert.equal(listed.subscriptions[0].id, createdBody.subscription.id);
  assert.equal(JSON.stringify(listed).includes(payload.endpoint), false);
  assert.equal(JSON.stringify(listed).includes(payload.keys.p256dh), false);
  assert.equal(JSON.stringify(listed).includes(payload.keys.auth), false);

  // 同一 endpoint 重复上报是刷新：不新增行，更新密钥与 last_seen_at。
  const refreshedPayload = { endpoint: payload.endpoint, keys: { ...payload.keys } };
  const refreshed = await (await securityRoute(
    jsonRequest('https://ssh.example.com/api/security/push/subscriptions', 'POST', refreshedPayload),
    f.env, 'owner', '/api/security/push/subscriptions',
  )).json() as any;
  assert.equal(refreshed.created, false);
  assert.equal(refreshed.subscription.id, createdBody.subscription.id);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS total FROM push_subscriptions').get() as any).total, 1);

  const audit = (await listAudit(f.env, 'owner')).map((entry: any) => entry.action);
  assert.deepEqual(audit.filter((action: string) => action.startsWith('push.')), ['push.subscribe', 'push.subscribe']);
});

test('推送订阅接口：校验 HTTPS 与密钥格式、每账号上限并隔离跨账号', async (context) => {
  const vapid = await generateVapid();
  const f = fixture(vapid);
  context.after(() => f.sqlite.close());
  const payload = await subscriptionPayload();

  const call = (method: string, body?: unknown, accountId = 'owner', path = '/api/security/push/subscriptions') =>
    securityRoute(jsonRequest(`https://ssh.example.com${path}`, method, body), f.env, accountId, path);

  // 端点与密钥校验。
  const reject = async (body: unknown, pattern: RegExp, code = 'invalid_push_endpoint') => {
    await assert.rejects(
      () => call('POST', body),
      (error: any) => error.status === 400 && error.code === code && pattern.test(error.message),
    );
  };
  await reject({ ...payload, endpoint: 'http://fcm.googleapis.com/fcm/send/abc' }, /HTTPS/);
  await reject({ ...payload, endpoint: 'not a url' }, /推送订阅地址无效/);
  await reject({ ...payload, endpoint: 'https://user:pass@fcm.googleapis.com/fcm/send/abc' }, /用户信息/);
  await reject({ ...payload, endpoint: 'https://fcm.googleapis.com:8443/fcm/send/abc' }, /443/);
  await reject({ ...payload, endpoint: 'https://fcm.googleapis.com/fcm/send/abc#frag' }, /片段/);
  await reject({ ...payload, endpoint: 'https://evil.example.com/push' }, /受支持的浏览器推送服务/);
  await reject({ ...payload, endpoint: 'https://127.0.0.1/push' }, /内网、回环或保留地址/);
  await reject({ ...payload, endpoint: 'https://10.0.0.1/push' }, /内网、回环或保留地址/);
  await reject({ ...payload, endpoint: 'https://169.254.169.254/latest/meta-data/' }, /内网、回环或保留地址/);
  await reject({ ...payload, endpoint: 'https://[::1]/push' }, /内网、回环或保留地址/);
  await reject({ ...payload, endpoint: 'https://[fe80::1]/push' }, /内网、回环或保留地址/);
  await reject({ ...payload, keys: { p256dh: 'bad!', auth: payload.keys.auth } }, /密钥格式无效/, 'invalid_push_keys');
  await reject({ ...payload, keys: { p256dh: payload.keys.auth, auth: payload.keys.auth } }, /公钥无效/, 'invalid_push_keys');
  await reject({ ...payload, keys: { p256dh: payload.keys.p256dh, auth: 'AAAA' } }, /认证密钥无效/, 'invalid_push_keys');
  await reject({ ...payload, keys: null }, /缺少推送订阅密钥/, 'invalid_push_keys');
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS total FROM push_subscriptions').get() as any).total, 0);

  // 上限：每个账号最多 5 个不同 endpoint。
  for (let index = 0; index < WEBPUSH_MAX_SUBSCRIPTIONS_PER_ACCOUNT; index++) {
    const item = await subscriptionPayload(`https://updates.push.services.mozilla.com/wpush/v2/token-${index}`);
    const response = await call('POST', item);
    assert.equal(response.status, 200);
  }
  const overflow = await subscriptionPayload('https://updates.push.services.mozilla.com/wpush/v2/token-overflow');
  await assert.rejects(
    () => call('POST', overflow),
    (error: any) => error.status === 409 && error.code === 'push_subscription_limit',
  );
  // 已登记的 endpoint 刷新不受上限阻塞。
  const existing = await subscriptionPayload('https://updates.push.services.mozilla.com/wpush/v2/token-0');
  assert.equal((await call('POST', existing)).status, 200);

  // 跨账号：不同账号有独立配额；不能接管或删除别人的 endpoint/订阅。
  const otherPayload = await subscriptionPayload('https://fcm.googleapis.com/fcm/send/other-account');
  assert.equal((await call('POST', otherPayload, 'other')).status, 200);
  await assert.rejects(
    () => call('POST', otherPayload, 'owner'),
    (error: any) => error.status === 409 && error.code === 'push_endpoint_conflict',
  );
  const ownerList = await listPushSubscriptions(f.env, 'owner');
  const otherList = await listPushSubscriptions(f.env, 'other');
  assert.equal(ownerList.length, 5);
  assert.equal(otherList.length, 1);
  const otherId = otherList[0].id;
  await assert.rejects(
    () => call('DELETE', undefined, 'owner', `/api/security/push/subscriptions/${otherId}`),
    (error: any) => error.status === 404 && error.code === 'push_subscription_not_found',
  );
  // 删除自己的一条并写退订审计；重复删除返回 404。
  const deleted = await call('DELETE', undefined, 'owner', `/api/security/push/subscriptions/${ownerList[0].id}`);
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { ok: true });
  assert.equal((await listPushSubscriptions(f.env, 'owner')).length, 4);
  await assert.rejects(
    () => call('DELETE', undefined, 'owner', `/api/security/push/subscriptions/${ownerList[0].id}`),
    (error: any) => error.status === 404,
  );
  const audit = (await listAudit(f.env, 'owner')).map((entry: any) => entry.action);
  assert.ok(audit.includes('push.unsubscribe'));
});

test('推送订阅接口：接受 Apple、Mozilla、FCM 与 Windows WNS 等主流推送 endpoint', async (context) => {
  const vapid = await generateVapid();
  const f = fixture(vapid);
  context.after(() => f.sqlite.close());
  const endpoints = [
    'https://fcm.googleapis.com/fcm/send/token-0',
    'https://web.push.apple.com/QGx0ZXN0dG9rZW4',
    'https://updates.push.services.mozilla.com/wpush/v2/token-1',
    'https://wns2-bl2p.notify.windows.com/WNS/v3/token-2',
    'https://db5p.notify.windows.com/w/?token=token-3',
  ];
  for (const endpoint of endpoints) {
    const payload = await subscriptionPayload(endpoint);
    const response = await securityRoute(
      jsonRequest('https://ssh.example.com/api/security/push/subscriptions', 'POST', payload),
      f.env, 'owner', '/api/security/push/subscriptions',
    );
    assert.equal(response.status, 200, `expected ${endpoint} to be accepted`);
    const body = await response.json() as any;
    assert.equal(body.created, true);
    assert.equal(body.subscription.endpointHost, new URL(endpoint).hostname);
  }
  const stored = f.sqlite.prepare('SELECT endpoint FROM push_subscriptions ORDER BY endpoint').all() as any[];
  assert.equal(stored.length, endpoints.length);
});

test('未配置 VAPID 时开关关闭、拒绝新订阅且不泄露任何密钥；方法限制与存储清理', async (context) => {
  const off = fixture();
  context.after(() => off.sqlite.close());
  const offStatus = await (await securityRoute(
    jsonRequest('https://ssh.example.com/api/security/push', 'GET'), off.env, 'owner', '/api/security/push',
  )).json() as any;
  assert.deepEqual(offStatus, { enabled: false, maxSubscriptions: 5, subscriptions: [] });
  const payload = await subscriptionPayload();
  await assert.rejects(
    () => securityRoute(
      jsonRequest('https://ssh.example.com/api/security/push/subscriptions', 'POST', payload),
      off.env, 'owner', '/api/security/push/subscriptions',
    ),
    (error: any) => error.status === 409 && error.code === 'webpush_disabled',
  );
  assert.equal((off.sqlite.prepare('SELECT COUNT(*) AS total FROM push_subscriptions').get() as any).total, 0);

  const vapid = await generateVapid();
  const env = { ...off.env, ...vapid } as unknown as Env;
  await assert.rejects(
    () => securityRoute(jsonRequest('https://ssh.example.com/api/security/push', 'POST', {}), env, 'owner', '/api/security/push'),
    (error: any) => error.status === 405,
  );
  await assert.rejects(
    () => securityRoute(jsonRequest('https://ssh.example.com/api/security/push/subscriptions', 'GET'), env, 'owner', '/api/security/push/subscriptions'),
    (error: any) => error.status === 405,
  );
  await assert.rejects(
    () => pushSecurityRoute(jsonRequest('https://ssh.example.com/api/security/push/subscriptions/x', 'POST', {}), env, 'owner', '/api/security/push/subscriptions/x'),
    (error: any) => error.status === 405,
  );
  await assert.rejects(
    () => pushSecurityRoute(jsonRequest('https://ssh.example.com/api/security/push/unknown', 'GET'), env, 'owner', '/api/security/push/unknown'),
    (error: any) => error.status === 404,
  );
  await assert.rejects(
    () => pushSecurityRoute(jsonRequest('https://ssh.example.com/api/security/push/subscriptions/%E0%A4%A', 'DELETE'), env, 'owner', '/api/security/push/subscriptions/%E0%A4%A'),
    (error: any) => error.status === 400,
  );
});
