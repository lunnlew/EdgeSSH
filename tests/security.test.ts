import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

const bundle = await build({
  stdin: {
    contents: `export * from './src/accounts/totp.ts'; export * from './src/accounts/security.ts';
      export * from './src/accounts/audit.ts'; export * from './src/accounts/hosts.ts'; export * from './src/accounts/keychain.ts';
      export * from './src/accounts/crypto.ts'; export * from './src/accounts/http.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  plugins: [{ name: 'no-real-sockets', setup(build) {
    build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
    build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export function connect() { throw Error("Real sockets forbidden"); }' }));
  } }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  base32Decode, base32Encode, generateTotpSecret, totpCode, totpUri, verifyTotpCode,
  securityRoute, enableOtp, disableOtp, issueStepUpToken, requireStepUp, otpStatus,
  auditRoute, recordAudit, listAudit, AUDIT_LIMIT, hostsRoute, keychainRoute, encryptHost, decryptHost, apiFailure,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_accounts.sql', '0005_keychain.sql', '0006_security_audit.sql', '0010_host_metadata.sql', '0012_audit_retention.sql', '0015_audit_source.sql', '0016_metadata_index.sql', '0017_step_up_uses.sql', '0018c_webauthn_credentials.sql', '0019_recovery_codes.sql', '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql']) {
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
  const env = { ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'), DB: { prepare } } as unknown as Env;
  return { sqlite, env, prepare };
}

function jsonRequest(url: string, method = 'POST', body?: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('TOTP 实现符合 RFC 6238 SHA-1 向量、Base32 往返并校验时间窗口', async () => {
  const raw = new TextEncoder().encode('12345678901234567890');
  const secret = base32Encode(raw);
  assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.deepEqual([...base32Decode(secret)], [...raw]);
  assert.equal(await totpCode(secret, 59_000, { digits: 8 }), '94287082');
  assert.equal(await totpCode(secret, 1111111109_000, { digits: 8 }), '07081804');
  assert.deepEqual(await verifyTotpCode(secret, '94287082', 59_000, { digits: 8, window: 0 }), { step: 1 });
  assert.deepEqual(await verifyTotpCode(secret, '94287082', 89_000, { digits: 8, window: 1 }), { step: 1 });
  assert.equal(await verifyTotpCode(secret, '94287082', 120_000, { digits: 8, window: 1 }), null);
  assert.equal(await verifyTotpCode(secret, 'abc123', 59_000, { digits: 8 }), null);
  const generated = generateTotpSecret();
  assert.equal(base32Decode(generated).length, 20);
  assert.match(totpUri(generated), /^otpauth:\/\/totp\/EdgeSSH%3Aadmin\?secret=[A-Z2-7]+&issuer=EdgeSSH&algorithm=SHA1&digits=6&period=30$/);
  assert.throws(() => base32Decode('not base32!'), /Base32/);
});

test('安全接口支持启用、二次验证签发、敏感路由拦截与关闭 OTP', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  // 每个时间步只使用一次验证码：启用、签发 step-up、关闭各用下一个 30 秒窗口。
  const base = Date.now() - 120_000;
  const status = await (await securityRoute(jsonRequest('https://example.com/api/security/otp', 'GET'), f.env, 'owner', '/api/security/otp')).json();
  assert.deepEqual(status, { enabled: false });

  const setup = await (await securityRoute(jsonRequest('https://example.com/api/security/otp/setup', 'POST', {}), f.env, 'owner', '/api/security/otp/setup')).json();
  assert.match(setup.uri, /^otpauth:\/\/totp\//);
  assert.deepEqual(base32Decode(setup.secret).length, 20);
  await assert.rejects(enableOtp(f.env, 'owner', setup.secret, '000000', base), /二次验证码无效/);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM workspace_security').get().count, 0);

  const code = await totpCode(setup.secret, base);
  const enabled = await enableOtp(f.env, 'owner', setup.secret, code, base);
  assert.equal(enabled.enabled, true);
  assert.deepEqual(await otpStatus(f.env, 'owner'), { enabled: true, enabledAt: base });
  const stored = f.sqlite.prepare('SELECT encrypted_payload FROM workspace_security WHERE account_id = ?').get('owner');
  assert.equal(String(stored.encrypted_payload).includes(setup.secret), false);
  assert.equal(JSON.stringify(await listAudit(f.env, 'owner')).includes(setup.secret), false);

  await assert.rejects(requireStepUp(jsonRequest('https://example.com/api/hosts/x/credentials'), f.env, 'owner'),
    (error: any) => error.status === 403 && error.code === 'step_up_required');
  const issueAt = base + 30_000;
  const issued = await issueStepUpToken(f.env, 'owner', await totpCode(setup.secret, issueAt), issueAt);
  assert.equal(issued.expiresIn, 300);
  await requireStepUp(jsonRequest('https://example.com/api/hosts/x/credentials', 'POST', undefined, { 'X-Step-Up-Token': issued.token }), f.env, 'owner');
  await assert.rejects(requireStepUp(jsonRequest('https://example.com/api/hosts/x/credentials', 'POST', undefined, { 'X-Step-Up-Token': `${issued.token}x` }), f.env, 'owner'),
    (error: any) => error.status === 403 && error.code === 'step_up_required');

  const disableAt = base + 60_000;
  const disabled = await disableOtp(f.env, 'owner', await totpCode(setup.secret, disableAt), disableAt);
  assert.deepEqual(disabled, { enabled: false });
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM workspace_security').get().count, 0);
  await requireStepUp(jsonRequest('https://example.com/api/hosts/x/credentials'), f.env, 'owner');

  const actions = (await listAudit(f.env, 'owner')).map((entry: { action: string }) => entry.action);
  assert.deepEqual(actions, ['security.otp.disable', 'security.otp.enable']);
});

test('无 MFA 账号首次注册 TOTP 无需 step-up，已有 TOTP 时路由仍返回 409', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const call = (path: string, body: unknown) => securityRoute(
    jsonRequest(`https://example.com${path}`, 'POST', body), f.env, 'owner', path, 'web',
  ).catch(apiFailure);
  const secret = generateTotpSecret();
  const enabled = await call('/api/security/otp/enable', { secret, code: await totpCode(secret, Date.now()) });
  assert.equal(enabled.status, 200);
  const replacement = generateTotpSecret();
  const conflict = await call('/api/security/otp/enable', {
    secret: replacement, code: await totpCode(replacement, Date.now()),
  });
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json() as { error: string }).error, /请先关闭/);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM workspace_security').get().count, 1);
});

test('同一 TOTP 验证码不能重复使用，重放不会增加失败锁定计数', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const base = Date.now() - 150_000;
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, base), base);
  const firstAt = base + 30_000;
  const firstCode = await totpCode(secret, firstAt);
  const issued = await issueStepUpToken(f.env, 'owner', firstCode, firstAt);
  assert.ok(issued.token);
  // 同一时间窗内重放。
  await assert.rejects(issueStepUpToken(f.env, 'owner', firstCode, firstAt), /已使用/);
  // 进入下一时间窗后，旧验证码仍在 ±1 容差内但也不能再次兑换。
  await assert.rejects(issueStepUpToken(f.env, 'owner', firstCode, firstAt + 30_000), /已使用/);
  // 连续重放不应触发失败锁定；下一个验证码仍可正常使用。
  for (let attempt = 0; attempt < 6; attempt++) {
    await assert.rejects(issueStepUpToken(f.env, 'owner', firstCode, firstAt + 30_000), /已使用/);
  }
  const nextAt = firstAt + 60_000;
  const nextCode = await totpCode(secret, nextAt);
  assert.ok((await issueStepUpToken(f.env, 'owner', nextCode, nextAt)).token);
  // 已消费的验证码也不能用于关闭二次验证。
  await assert.rejects(disableOtp(f.env, 'owner', nextCode, nextAt), /已使用/);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM workspace_security').get().count, 1);
  const disableAt = nextAt + 30_000;
  assert.deepEqual(await disableOtp(f.env, 'owner', await totpCode(secret, disableAt), disableAt), { enabled: false });
});

test('连续错误验证码触发临时锁定且不无限累计尝试', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const now = Date.now();
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, now), now);
  for (let attempt = 1; attempt <= 4; attempt++) {
    await assert.rejects(issueStepUpToken(f.env, 'owner', '000000', now), /无效/);
  }
  await assert.rejects(issueStepUpToken(f.env, 'owner', '000000', now), /次数过多/, '第 5 次错误应锁定');
  await assert.rejects(issueStepUpToken(f.env, 'owner', await totpCode(secret, now), now), /次数过多/);
  const later = now + 5 * 60_000 + 1;
  const token = await issueStepUpToken(f.env, 'owner', await totpCode(secret, later), later);
  assert.ok(token.token.length > 20);
});

test('敏感主机与密钥链路由需要二次验证令牌并记录不含凭据的审计事件', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const hostId = '11111111-1111-4111-8111-111111111111';
  const keyId = '22222222-2222-4222-8222-222222222222';
  const host = {
    name: '审计主机', group: '测试', host: '10.0.0.8', port: 22, username: 'ops', authMethod: 'password',
    password: 'host-password-secret', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
    fingerprint: '', location: null, sessionPlacement: 'auto',
    jump: { host: '203.0.113.10', port: 22, username: 'jump', authMethod: 'password', password: 'jump-password-secret', fingerprint: '' },
  };
  const key = { name: '审计密钥', publicKey: 'ssh-ed25519 AAAA', privateKey: 'private-key-secret', fingerprint: 'SHA256:test' };
  f.sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(hostId, 'owner', await encryptHost(host, f.env.ENCRYPTION_KEY, 'owner', hostId), 1);
  f.sqlite.prepare('INSERT INTO keychain(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(keyId, 'owner', await encryptHost(key, f.env.ENCRYPTION_KEY, 'owner', `keychain:${keyId}`), 1);

  const call = async (method: string, path: string, headers: Record<string, string> = {}) => {
    const pathname = new URL(`https://example.com${path}`).pathname;
    const request = jsonRequest(`https://example.com${path}`, method, undefined, headers);
    try {
      if (pathname.startsWith('/api/hosts')) return await hostsRoute(request, f.env, 'owner', pathname);
      return await keychainRoute(request, f.env, 'owner', pathname);
    } catch (error) { return apiFailure(error); }
  };

  const plainCredentials = await call('POST', `/api/hosts/${hostId}/credentials`);
  assert.equal(plainCredentials.status, 200);
  assert.deepEqual(await plainCredentials.json(), { password: 'host-password-secret' });
  const plainJump = await call('POST', `/api/hosts/${hostId}/jump-credentials?hop=0`);
  assert.equal((await plainJump.json()).password, 'jump-password-secret');
  const plainKey = await call('POST', `/api/keychain/${keyId}/private-key`);
  assert.equal((await plainKey.json()).privateKey, 'private-key-secret');
  const actionsBefore = (await listAudit(f.env, 'owner')).map((entry: { action: string }) => entry.action);
  assert.deepEqual(actionsBefore, ['keychain.private_key.export', 'host.jump_credentials.read', 'host.credentials.read']);

  const now = Date.now();
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, now), now);
  // 每个敏感操作使用独立的 step-up 令牌（令牌单次使用）；各令牌按 30s 时间步签发。
  const issueAt = (step: number) => now + step * 30_000;
  const issue = async (step: number) =>
    (await issueStepUpToken(f.env, 'owner', await totpCode(secret, issueAt(step)), issueAt(step))).token;
  const firstToken = await issue(1);

  for (const [method, path] of [
    ['POST', `/api/hosts/${hostId}/credentials`],
    ['POST', `/api/hosts/${hostId}/jump-credentials`],
    ['POST', `/api/keychain/${keyId}/private-key`],
  ] as const) {
    const denied = await call(method, path);
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error: '此操作需要二次验证码。', code: 'step_up_required', stepUp: 'otp' });
  }
  const allowed = await call('POST', `/api/hosts/${hostId}/credentials`, { 'X-Step-Up-Token': firstToken });
  assert.deepEqual(await allowed.json(), { password: 'host-password-secret' });
  const deniedDelete = await call('DELETE', `/api/hosts/${hostId}`);
  assert.equal(deniedDelete.status, 403);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM hosts').get().count, 1);
  const deleted = await call('DELETE', `/api/hosts/${hostId}`, { 'X-Step-Up-Token': await issue(2) });
  assert.equal(deleted.status, 200);
  const deniedKeyDelete = await call('DELETE', `/api/keychain/${keyId}`);
  assert.equal(deniedKeyDelete.status, 403);
  const keyDeleted = await call('DELETE', `/api/keychain/${keyId}`, { 'X-Step-Up-Token': await issue(3) });
  assert.equal(keyDeleted.status, 200);

  const response = await auditRoute(new Request('https://example.com/api/audit'), f.env, 'owner', '/api/audit');
  const audit = await response.json() as { entries: Array<{ action: string; targetType: string; targetId: string | null }>; limit: number };
  assert.equal(audit.limit, AUDIT_LIMIT);
  assert.deepEqual(audit.entries.slice(0, 6).map((entry) => entry.action), [
    'keychain.delete', 'host.delete', 'host.credentials.read', 'security.otp.enable',
    'keychain.private_key.export', 'host.jump_credentials.read',
  ]);
  assert.equal(audit.entries.find((entry) => entry.action === 'host.delete')?.targetId, hostId);
  const serialized = JSON.stringify(audit);
  for (const secretValue of ['host-password-secret', 'jump-password-secret', 'private-key-secret', secret, firstToken]) {
    assert.equal(serialized.includes(secretValue), false, `审计日志泄露 ${secretValue}`);
  }
  await assert.rejects(auditRoute(new Request('https://example.com/api/audit', { method: 'DELETE' }), f.env, 'owner', '/api/audit'), /不支持/);
});

test('审计日志按账户隔离并截断为最近 200 条', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  for (let index = 0; index < 203; index++) {
    await recordAudit(f.env, 'owner', 'host.update', 'host', `host-${index}`);
    if (index === 0) await recordAudit(f.env, 'other', 'host.delete', 'host', 'other-host');
  }
  const entries = await listAudit(f.env, 'owner');
  assert.equal(entries.length, 200);
  assert.equal(entries[0].targetId, 'host-202');
  assert.equal(entries.some((entry: { targetId: string }) => entry.targetId === 'host-0'), false);
  assert.deepEqual((await listAudit(f.env, 'other')).map((entry: { targetId: string }) => entry.targetId), ['other-host']);
});

test('审计写入只执行单条 INSERT，不再附带 DELETE 清理语句', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const executed: string[] = [];
  const wrappedEnv = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        executed.push(sql);
        return f.prepare(sql);
      },
    },
  } as unknown as Env;
  for (let index = 0; index < 205; index++) {
    await recordAudit(wrappedEnv, 'owner', 'session.create', 'host', `host-${index}`);
  }
  // 每条审计：1 条 audit_log INSERT + 1 条条件出箱 INSERT ... SELECT ... WHERE EXISTS（无订阅时不写行）。
  const auditInserts = executed.filter((sql) => /audit_log/i.test(sql));
  assert.equal(auditInserts.length, 205);
  assert.equal(auditInserts.every((sql) => /^\s*INSERT INTO audit_log\b/i.test(sql)), true);
  const outboxInserts = executed.filter((sql) => /event_outbox/i.test(sql));
  assert.equal(outboxInserts.length, 205);
  assert.equal(outboxInserts.every((sql) => /^\s*INSERT OR IGNORE INTO event_outbox\b/i.test(sql)
    && /WHERE EXISTS \(SELECT 1 FROM event_subscriptions WHERE account_id = \? AND enabled = 1\)/.test(sql)), true);
  assert.equal(executed.some((sql) => /\bDELETE\b/i.test(sql)), false);
  const entries = await listAudit(wrappedEnv, 'owner');
  assert.equal(entries.length, AUDIT_LIMIT);
  assert.equal(entries[0].targetId, 'host-204');
  assert.equal(entries[entries.length - 1].targetId, 'host-5');
});

test('已启用时禁止覆盖 TOTP，重新启用会使旧二次验证令牌失效', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const base = Date.now() - 150_000;
  const firstSecret = generateTotpSecret();
  await enableOtp(f.env, 'owner', firstSecret, await totpCode(firstSecret, base), base);
  const secondSecret = generateTotpSecret();
  await assert.rejects(enableOtp(f.env, 'owner', secondSecret, await totpCode(secondSecret, base), base), /请先关闭/);
  const oldTokenAt = base + 30_000;
  const oldToken = (await issueStepUpToken(f.env, 'owner', await totpCode(firstSecret, oldTokenAt), oldTokenAt)).token;
  const disableAt = base + 60_000;
  await disableOtp(f.env, 'owner', await totpCode(firstSecret, disableAt), disableAt);
  const enableAt = base + 90_000;
  await enableOtp(f.env, 'owner', secondSecret, await totpCode(secondSecret, enableAt), enableAt);
  await assert.rejects(
    requireStepUp(jsonRequest('https://example.com/api/hosts/x/credentials', 'POST', undefined, { 'X-Step-Up-Token': oldToken }), f.env, 'owner'),
    (error: any) => error.status === 403 && error.code === 'step_up_required',
  );
  const newTokenAt = base + 120_000;
  const newToken = (await issueStepUpToken(f.env, 'owner', await totpCode(secondSecret, newTokenAt), newTokenAt)).token;
  await requireStepUp(jsonRequest('https://example.com/api/hosts/x/credentials', 'POST', undefined, { 'X-Step-Up-Token': newToken }), f.env, 'owner');
  await assert.rejects(enableOtp(f.env, 'owner', 'not-base32!!', '123456', base), /二次验证密钥无效/);
});

test('启用二次验证后修改主机连接目标或凭据需要新的二次验证', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const hostId = '33333333-3333-4333-8333-333333333333';
  const original = {
    name: '办公主机', group: '测试', host: '10.0.0.8', port: 22, username: 'ops', authMethod: 'password',
    password: 'secret-host-password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
    fingerprint: `SHA256:${'A'.repeat(43)}`, location: null, sessionPlacement: 'auto',
  };
  f.sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(hostId, 'owner', await encryptHost(original, f.env.ENCRYPTION_KEY, 'owner', hostId), 1);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const pathname = new URL(`https://example.com${path}`).pathname;
    try {
      return await hostsRoute(jsonRequest(`https://example.com${path}`, method, body, headers), f.env, 'owner', pathname);
    } catch (error) { return apiFailure(error); }
  };
  const stored = async () => {
    const encrypted = f.sqlite.prepare('SELECT encrypted_payload FROM hosts WHERE id = ?').get(hostId).encrypted_payload;
    return await decryptHost(encrypted, f.env.ENCRYPTION_KEY, 'owner', hostId);
  };

  const base = Date.now() - 120_000;
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, base), base);

  // 仅修改展示字段（名称/分组）不需要二次验证，且保留已保存密码。
  const rename = await call('PUT', `/api/hosts/${hostId}`, {
    ...original, name: '重命名主机', group: '新分组',
  });
  assert.equal(rename.status, 200);
  assert.equal((await stored()).name, '重命名主机');

  // 把目标地址改到攻击者服务器并省略 password：旧密码会被沿用，必须拦截（防止已保存密码被发往新目标）。
  const hijack = await call('PUT', `/api/hosts/${hostId}`, {
    ...original, host: '198.51.100.9',
  });
  assert.equal(hijack.status, 403);
  assert.deepEqual(await hijack.json(), { error: '此操作需要二次验证码。', code: 'step_up_required', stepUp: 'otp' });
  assert.equal((await stored()).host, '10.0.0.8');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM hosts').get().count, 1);

  // 清空固定指纹同样属于信任配置变更，必须二次验证。
  const unpin = await call('PUT', `/api/hosts/${hostId}`, { ...original, fingerprint: '' });
  assert.equal(unpin.status, 403);
  assert.equal((await stored()).fingerprint, original.fingerprint);

  // 添加跳板机链（包括跳板机密码）也是连接目标变更。
  const addJump = await call('PUT', `/api/hosts/${hostId}`, {
    ...original,
    jump: { host: '93.184.216.34', port: 22, username: 'jump', authMethod: 'password', password: 'jump-secret', fingerprint: '' },
  });
  assert.equal(addJump.status, 403);

  const tokenAt = base + 30_000;
  const token = (await issueStepUpToken(f.env, 'owner', await totpCode(secret, tokenAt), tokenAt)).token;
  const allowed = await call('PUT', `/api/hosts/${hostId}`, { ...original, host: '198.51.100.9' }, { 'X-Step-Up-Token': token });
  assert.equal(allowed.status, 200);
  const updated = await stored();
  assert.equal(updated.host, '198.51.100.9');
  assert.equal(updated.password, 'secret-host-password');
  // 凭据字段本身被修改同样要求二次验证（此处没有令牌）。
  const credentialChange = await call('PUT', `/api/hosts/${hostId}`, { ...original, host: '198.51.100.9', password: 'another' });
  assert.equal(credentialChange.status, 403);
});
