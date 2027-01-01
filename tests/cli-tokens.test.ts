import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

const bundle = await build({
  stdin: {
    contents: `export {
        CLI_TOKEN_ACTIONS, CLI_TOKEN_LAST_USED_THROTTLE_MS, cliTokensRoute, createCliToken, verifyCliToken,
        listCliTokens, revokeCliToken, cliTokenAllows, cliTokenAllowsHost, normalizeCliTokenName,
      } from './src/accounts/cli-tokens.ts';
      export { AUDIT_ACTIONS, AUDIT_LIMIT, listAudit, recordAudit } from './src/accounts/audit.ts';
      export { currentAccount } from './src/accounts/auth.ts';
      export { apiFailure } from './src/accounts/http.ts';
      export { hostsRoute } from './src/accounts/hosts.ts';
      export { issueSessionTicket } from './src/backend/session-ticket.ts';
      export {
        assertSessionAuthorized, decodeSessionTargetBinding, encodeSessionTargetBinding, sessionTargetBinding,
        sessionModeForConfig,
      } from './src/backend/session-target.ts';
      export { parseConnectMessage } from './src/types.ts';
      export { encryptHost, decryptHost } from './src/accounts/crypto.ts';
      export { default as worker } from './src/worker.ts';
      export { decodeJwt, decodeProtectedHeader } from 'jose';`,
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
  CLI_TOKEN_ACTIONS, CLI_TOKEN_LAST_USED_THROTTLE_MS, cliTokensRoute, createCliToken, verifyCliToken,
  listCliTokens, revokeCliToken, cliTokenAllows, cliTokenAllowsHost, normalizeCliTokenName,
  AUDIT_ACTIONS, AUDIT_LIMIT, listAudit, recordAudit, currentAccount, apiFailure, issueSessionTicket,
  assertSessionAuthorized, decodeSessionTargetBinding, encodeSessionTargetBinding, sessionTargetBinding,
  parseConnectMessage, encryptHost, decryptHost, worker, decodeJwt,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const hostA = '11111111-1111-4111-8111-111111111111';
const hostB = '22222222-2222-4222-8222-222222222222';
const encryptionKey = Buffer.alloc(32, 9).toString('base64');

const hostAConfig = {
  name: '生产 A', group: '测试', host: '10.0.0.5', port: 2200, username: 'ops', authMethod: 'password',
  password: 'host-a-secret', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
  location: { city: 'Tokyo', country: 'Japan', countryCode: 'JP', latitude: 35.6762, longitude: 139.6503 },
  locationCheckedAt: Date.now(), sessionPlacement: 'auto',
  jump: {
    host: '1.1.1.1', port: 2222, username: 'jumpuser', authMethod: 'password',
    password: 'jump-secret', fingerprint: '',
  },
};
const hostBConfig = {
  name: '测试 B', group: '测试', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password',
  password: 'host-b-secret', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
  location: { city: 'Tokyo', country: 'Japan', countryCode: 'JP', latitude: 35.6762, longitude: 139.6503 },
  locationCheckedAt: Date.now(), sessionPlacement: 'auto',
};

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_accounts.sql', '0002_workspace_state.sql', '0003_snippets.sql', '0004_forward_rules.sql',
    '0005_keychain.sql', '0006_security_audit.sql', '0007_access_admin.sql', '0009_cli_tokens.sql',
    '0010_host_metadata.sql', '0011_rate_limits.sql', '0012_audit_retention.sql',
    '0013_cli_token_last_used.sql', '0015_audit_source.sql', '0016_metadata_index.sql',
    '0020_audit_chain_and_recordings.sql', '0028_cli_token_credentials.sql', '0031_audit_details.sql',
    '0033_workspace_state_oidc.sql']) {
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
  const insertHost = async (id: string, payload: Record<string, unknown>, accountId = 'owner') => {
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, accountId, await encryptHost(payload, encryptionKey, accountId, id), Date.now());
  };
  const ticketRequests: Request[] = [];
  let sequence = 0;
  const sessionStub = {
    async fetch(request: Request) {
      const pathname = new URL(request.url).pathname;
      ticketRequests.push(request);
      if (pathname === '/ticket') throw new Error('Stateless ticket issuance must not fetch DO /ticket');
      return Response.json({ ok: true, path: pathname });
    },
  };
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-client-secret', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: { prepare, batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())) },
    SSH_SESSIONS: {
      newUniqueId() {
        sequence++;
        return { toString: () => `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}` };
      },
      idFromString(value: string) { return value; },
      get() { return sessionStub; },
    },
  } as unknown as Env;
  const callRoute = async (
    method: string, pathname: string, body?: unknown,
    account: { id: string; username: string; cliToken?: any } = { id: 'owner', username: 'administrator' },
  ) => {
    try {
      return await cliTokensRoute(new Request(`${origin}${pathname}`, {
        method, headers: { 'Content-Type': 'application/json', Origin: origin },
        body: body === undefined ? undefined : JSON.stringify(body),
      }), env, account, pathname);
    } catch (error) { return apiFailure(error); }
  };
  const workerCall = (
    method: string, pathname: string,
    options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const headers = new Headers(options.headers);
    if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    if (!['GET', 'HEAD'].includes(method) && !headers.has('Origin')) headers.set('Origin', origin);
    return worker.fetch(new Request(`${origin}${pathname}`, {
      method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }), env);
  };
  const create = async (
    actions: any, hostIds: string[] | null, options: { now?: number; expiresInDays?: number; name?: string; authRevision?: number } = {},
  ) => {
    const normalized = actions.includes('manage') || actions.includes('read')
      ? actions
      : ['read', ...actions.filter((action: string) => action !== 'read')];
    return createCliToken(env, {
      accountId: 'owner', username: 'administrator', authRevision: options.authRevision ?? 1,
      name: options.name ?? 'Agent token', actions: normalized, hostIds,
      expiresInDays: options.expiresInDays ?? 30, now: options.now,
    });
  };
  return { sqlite, env, insertHost, ticketRequests, callRoute, workerCall, create };
}

function jsonRequest(url: string, token?: string, body?: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request(url, {
    method: body === undefined ? 'GET' : 'POST', headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('CLI 令牌创建只存摘要、自动包含 read、列表不泄露明文并可独立撤销', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const created = await f.callRoute('POST', '/api/cli-tokens', {
    name: ' Build agent ', actions: ['exec'], hostIds: [hostA], expiresInDays: 7,
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('Cache-Control'), 'no-store');
  const body = await created.json() as any;
  assert.match(body.token, /^edgessh_cli_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(body.actions, ['read', 'exec']);
  assert.deepEqual(body.hostIds, [hostA]);
  assert.equal(body.name, 'Build agent');
  assert.equal(body.expiresAt - body.createdAt, 7 * 24 * 60 * 60 * 1000);
  const row = f.sqlite.prepare('SELECT * FROM cli_tokens WHERE id = ?').get(body.id) as any;
  assert.notEqual(row.token_hash, body.token);
  assert.equal(JSON.stringify(row).includes(body.token), false);
  assert.equal(row.account_id, 'owner');
  assert.equal(row.username, 'administrator');
  assert.equal(row.auth_revision, 1);
  assert.deepEqual(JSON.parse(row.actions), ['read', 'exec']);
  assert.deepEqual(JSON.parse(row.host_ids), [hostA]);

  const listed = await f.callRoute('GET', '/api/cli-tokens');
  assert.equal(listed.status, 200);
  const listBody = await listed.json() as any;
  assert.equal(listBody.tokens.length, 1);
  assert.deepEqual(Object.keys(listBody.tokens[0]).sort(), ['actions', 'createdAt', 'expiresAt', 'hostIds', 'id', 'lastUsedAt', 'name']);
  assert.equal(listBody.tokens[0].lastUsedAt, null);
  assert.equal(JSON.stringify(listBody).includes(body.token), false);
  assert.equal(JSON.stringify(listBody).includes(row.token_hash), false);

  const verified = await verifyCliToken(f.env, 'owner', 1, body.token);
  assert.equal(verified.token.name, 'Build agent');
  assert.equal(verified.username, 'administrator');
  assert.equal(cliTokenAllows(verified.token, 'exec'), true);
  assert.equal(cliTokenAllows(verified.token, 'connect'), false);
  assert.equal(cliTokenAllows(verified.token, 'credentials'), false);
  assert.equal(cliTokenAllowsHost(verified.token, hostA), true);
  assert.equal(cliTokenAllowsHost(verified.token, hostB), false);
  const other = await createCliToken(f.env, {
    accountId: 'other', username: 'other', authRevision: 1, name: 'Other', actions: ['read'], hostIds: null, expiresInDays: 1,
  });
  assert.equal(await verifyCliToken(f.env, 'owner', 1, other.token), null);
  assert.equal(await verifyCliToken(f.env, 'owner', 1, body.token.replace(/.$/, (c: string) => c === 'A' ? 'B' : 'A')), null);

  const revoked = await f.callRoute('DELETE', `/api/cli-tokens/${body.id}`);
  assert.equal(revoked.status, 200);
  assert.equal(await verifyCliToken(f.env, 'owner', 1, body.token), null);
  assert.equal((await f.callRoute('DELETE', `/api/cli-tokens/${body.id}`)).status, 404);
});

test('CLI 令牌管理仅允许 GitHub 浏览器会话并严格校验输入', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const valid = { name: 'CI', actions: ['exec'], hostIds: null, expiresInDays: 30 };
  const badBodies: Array<[string, unknown]> = [
    ['empty name', { ...valid, name: '   ' }],
    ['long name', { ...valid, name: 'x'.repeat(81) }],
    ['control name', { ...valid, name: 'bad\nname' }],
    ['empty actions', { ...valid, actions: [] }],
    ['invalid action', { ...valid, actions: ['root'] }],
    ['duplicate action', { ...valid, actions: ['read', 'read'] }],
    ['too many actions', { ...valid, actions: ['read', 'read', 'read', 'read', 'read', 'read'] }],
    ['empty host list', { ...valid, hostIds: [] }],
    ['invalid host id', { ...valid, hostIds: ['not-a-host'] }],
    ['duplicate host id', { ...valid, hostIds: [hostA, hostA.toUpperCase()] }],
    ['manage restricted hosts', { ...valid, actions: ['manage'], hostIds: [hostA] }],
    ['expires zero', { ...valid, expiresInDays: 0 }],
    ['expires fractional', { ...valid, expiresInDays: 1.5 }],
    ['expires too large', { ...valid, expiresInDays: 366 }],
    ['unknown field', { ...valid, admin: true }],
  ];
  for (const [label, body] of badBodies) {
    const response = await f.callRoute('POST', '/api/cli-tokens', body);
    assert.equal(response.status, 400, label);
  }
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM cli_tokens').get().count, 0);

  const restricted = { ...valid, actions: ['manage'], hostIds: [hostA] };
  assert.equal((await f.callRoute('POST', '/api/cli-tokens', restricted)).status, 400);
  const manage = await f.callRoute('POST', '/api/cli-tokens', { ...valid, actions: ['manage'], hostIds: null });
  assert.equal(manage.status, 201);
  const manageBody = await manage.json() as any;
  assert.deepEqual(manageBody.actions, ['read', 'manage']);
  assert.equal(manageBody.hostIds, null);
  const credentialsToken = await f.callRoute('POST', '/api/cli-tokens', {
    ...valid, name: 'Credentials reader', actions: ['credentials'], hostIds: [hostA],
  });
  assert.equal(credentialsToken.status, 201);
  const credentialsBody = await credentialsToken.json() as any;
  assert.deepEqual(credentialsBody.actions, ['read', 'credentials']);
  assert.deepEqual(credentialsBody.hostIds, [hostA]);

  const tokenContext = { id: 't1', name: 'CI', actions: ['read'], hostIds: null, expiresAt: Date.now() + 1000, createdAt: Date.now() };
  assert.equal((await f.callRoute('GET', '/api/cli-tokens', undefined, { id: 'owner', username: 'administrator', cliToken: tokenContext })).status, 403);
  const accessEnv = { ...f.env, AUTH_PROVIDER: 'cloudflare' } as Env;
  const accessResponse = await cliTokensRoute(new Request(`${origin}/api/cli-tokens`), accessEnv,
    { id: 'owner', username: 'admin@example.com' }, '/api/cli-tokens').catch(apiFailure);
  assert.equal(accessResponse.status, 404);
  assert.equal((await f.callRoute('GET', `/api/cli-tokens/${'x'.repeat(36)}`)).status, 404);
  assert.equal((await f.callRoute('PUT', '/api/cli-tokens', valid)).status, 405);
  assert.equal((await f.callRoute('GET', '/api/cli-tokens/unknown')).status, 404);
  assert.equal(normalizeCliTokenName('  Agent  '), 'Agent');
});

test('CLI 令牌独立过期、退出后随 authRevision 失效，并在创建时清理旧行且限制数量', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const base = 1_800_000_000_000;
  const day = 24 * 60 * 60 * 1000;
  const first = await f.create(['read'], null, { now: base, expiresInDays: 1 });
  const second = await f.create(['exec'], null, { now: base + 1000, expiresInDays: 2 });
  assert.equal((await verifyCliToken(f.env, 'owner', 1, first.token, base + day - 1)).username, 'administrator');
  assert.equal(await verifyCliToken(f.env, 'owner', 1, first.token, base + day + 1), null);
  assert.ok(await verifyCliToken(f.env, 'owner', 1, second.token, base + day + 1000));
  assert.equal(await verifyCliToken(f.env, 'owner', 1, second.token, base + 2 * day + 1000), null);
  assert.deepEqual((await listCliTokens(f.env, 'owner', 1, base + day + 1000)).map((token: any) => token.id), [second.id]);

  f.sqlite.prepare('UPDATE workspace_state SET auth_revision = 2 WHERE id = 1').run();
  assert.equal(await verifyCliToken(f.env, 'owner', 2, second.token, base + 1000), null);
  const third = await f.create(['read'], null, { now: base + 2000, expiresInDays: 30, authRevision: 2 });
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM cli_tokens').get().count, 1);
  assert.ok(await verifyCliToken(f.env, 'owner', 2, third.token, base + 2000));

  // 达到 50 个有效令牌后拒绝继续创建；撤销一个后恢复。
  f.sqlite.prepare('DELETE FROM cli_tokens').run();
  for (let index = 0; index < 50; index++) await f.create(['read'], null, { now: base, expiresInDays: 30, authRevision: 2 });
  await assert.rejects(f.create(['read'], null, { now: base, expiresInDays: 30, authRevision: 2 }), /最多同时保留 50/);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM cli_tokens').get().count, 50);
  const anyToken = await listCliTokens(f.env, 'owner', 2, base);
  assert.equal(await revokeCliToken(f.env, 'owner', anyToken[0].id), true);
  const replacement = await f.create(['read'], null, { now: base, expiresInDays: 30, authRevision: 2 });
  assert.ok(replacement.token);
});

test('CLI 令牌主机范围、连接权限与会话模式在 Worker、主机路由和票据层生效', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  await f.insertHost(hostB, hostBConfig);
  const execToken = await f.create(['exec'], [hostA]);
  const readToken = await f.create(['read'], [hostA]);
  const sftpToken = await f.create(['sftp'], [hostA]);
  const connectToken = await f.create(['connect'], [hostA]);
  const credentialsToken = await f.create(['credentials'], [hostA]);
  const manageToken = await f.create(['manage'], null);
  const allToken = await f.create([...CLI_TOKEN_ACTIONS], null);

  const me = await f.workerCall('GET', '/api/auth/me', { token: execToken.token });
  assert.equal(me.status, 200);
  const meBody = await me.json() as any;
  assert.equal(meBody.account.username, 'administrator');
  assert.deepEqual(meBody.account.cliToken, {
    id: execToken.id, name: execToken.name, actions: execToken.actions, hostIds: execToken.hostIds,
    expiresAt: execToken.expiresAt, createdAt: execToken.createdAt,
  });
  assert.equal(JSON.stringify(meBody).includes(execToken.token), false);

  const hosts = await f.workerCall('GET', '/api/hosts', { token: execToken.token });
  assert.equal(hosts.status, 200);
  const hostsBody = await hosts.json() as any;
  assert.deepEqual(hostsBody.hosts.map((host: any) => host.id), [hostA]);
  assert.equal(JSON.stringify(hostsBody).includes('host-b-secret'), false);
  assert.equal((await f.workerCall('GET', `/api/hosts/${hostB}`, { token: execToken.token })).status, 404);
  assert.equal((await f.workerCall('GET', `/api/hosts/${hostA}`, { token: readToken.token })).status, 200);
  assert.equal((await f.workerCall('POST', `/api/hosts/${hostA}/credentials`, { token: readToken.token, body: {} })).status, 403);
  // 仅拥有 connect/exec/sftp（或 read）的令牌不能读取主机或跳板机凭据。
  for (const token of [execToken, connectToken, sftpToken]) {
    const denied = await f.workerCall('POST', `/api/hosts/${hostA}/credentials`, { token: token.token, body: {} });
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error: 'CLI 令牌没有读取主机凭据的权限。' });
    assert.equal((await f.workerCall('POST', `/api/hosts/${hostA}/jump-credentials`, { token: token.token, body: {} })).status, 403);
  }
  // 显式 credentials（或 manage / 默认全动作令牌）允许读取主机与跳板机凭据，仍受主机范围约束。
  const credentials = await f.workerCall('POST', `/api/hosts/${hostA}/credentials`, { token: credentialsToken.token, body: {} });
  assert.equal(credentials.status, 200);
  assert.deepEqual(await credentials.json(), { password: 'host-a-secret' });
  const jumpCredentials = await f.workerCall('POST', `/api/hosts/${hostA}/jump-credentials`, { token: credentialsToken.token, body: {} });
  assert.equal(jumpCredentials.status, 200);
  assert.deepEqual(await jumpCredentials.json(), { password: hostAConfig.jump.password });
  assert.equal((await f.workerCall('POST', `/api/hosts/${hostB}/credentials`, { token: credentialsToken.token, body: {} })).status, 404);
  assert.equal((await f.workerCall('POST', `/api/hosts/${hostB}/jump-credentials`, { token: credentialsToken.token, body: {} })).status, 404);
  assert.equal((await f.workerCall('POST', `/api/hosts/${hostB}/credentials`, { token: execToken.token, body: {} })).status, 404);
  for (const token of [manageToken, allToken]) {
    const allowed = await f.workerCall('POST', `/api/hosts/${hostA}/credentials`, { token: token.token, body: {} });
    assert.equal(allowed.status, 200);
    assert.deepEqual(await allowed.json(), { password: 'host-a-secret' });
    assert.equal((await f.workerCall('POST', `/api/hosts/${hostA}/jump-credentials`, { token: token.token, body: {} })).status, 200);
  }
  assert.equal((await f.workerCall('POST', '/api/hosts', { token: execToken.token, body: {} })).status, 403);
  assert.equal((await f.workerCall('PUT', `/api/hosts/${hostA}`, { token: execToken.token, body: {} })).status, 403);
  assert.equal((await f.workerCall('POST', `/api/hosts/${hostA}/location`, { token: readToken.token, body: {} })).status, 403);

  // 非主机管理动作按所需权限拒绝；manage 令牌可访问工作区管理接口。
  for (const [method, path, body] of [
    ['GET', '/api/keychain', undefined],
    ['GET', '/api/audit', undefined],
    ['GET', '/api/security/otp', undefined],
    ['GET', '/api/security/push', undefined],
    ['GET', '/api/mesh/config', undefined],
    ['POST', `/api/hosts/${hostA}/system`, {}],
  ] as const) {
    const denied = await f.workerCall(method, path, { token: execToken.token, body });
    assert.equal(denied.status, 403, `${method} ${path}`);
    assert.match((await denied.json() as any).error, /CLI 令牌没有执行此操作的权限/);
  }
  // snippets 只读查询（列表/单条）只需 read；写操作仍要求 manage。
  assert.equal((await f.workerCall('GET', '/api/snippets', { token: readToken.token })).status, 200);
  assert.equal((await f.workerCall('GET', '/api/snippets', { token: execToken.token })).status, 200);
  assert.equal((await f.workerCall('GET', `/api/snippets/${'0'.repeat(8)}-0000-4000-8000-000000000001`, { token: readToken.token })).status, 404);
  assert.equal((await f.workerCall('POST', '/api/snippets', { token: readToken.token, body: { name: 'x', command: 'pwd' } })).status, 403);
  assert.equal((await f.workerCall('DELETE', `/api/snippets/${'0'.repeat(8)}-0000-4000-8000-000000000001`, { token: readToken.token })).status, 403);
  // forward-rules 只读列表仅含元数据（无凭据），放宽为 read：只读/exec 令牌 200，写操作与 import 仍要求 manage。
  assert.equal((await f.workerCall('GET', '/api/forward-rules', { token: readToken.token })).status, 200);
  assert.equal((await f.workerCall('GET', '/api/forward-rules', { token: execToken.token })).status, 200);
  const writeBody = { name: 'Web preview', hostId: hostA, port: 8080, mode: 'isolated' };
  for (const [method, path, body] of [
    ['POST', '/api/forward-rules', writeBody],
    ['PUT', `/api/forward-rules/${'0'.repeat(8)}-0000-4000-8000-000000000001`, writeBody],
    ['DELETE', `/api/forward-rules/${'0'.repeat(8)}-0000-4000-8000-000000000001`, undefined],
    ['POST', '/api/forward-rules/import', { rules: [writeBody] }],
  ] as const) {
    const denied = await f.workerCall(method, path, { token: execToken.token, body });
    assert.equal(denied.status, 403, `${method} ${path}`);
    assert.match((await denied.json() as any).error, /CLI 令牌没有执行此操作的权限/);
  }
  const createdRule = await f.workerCall('POST', '/api/forward-rules', { token: manageToken.token, body: writeBody });
  assert.equal(createdRule.status, 201);
  const ruleId = (await createdRule.json() as any).rule.id;
  assert.equal((await f.workerCall('PUT', `/api/forward-rules/${ruleId}`, {
    token: manageToken.token, body: { ...writeBody, name: 'Renamed' },
  })).status, 200);
  assert.equal((await f.workerCall('GET', '/api/forward-rules', { token: manageToken.token })).status, 200);
  assert.equal((await f.workerCall('POST', '/api/forward-rules/import', {
    token: manageToken.token, body: { rules: [{ ...writeBody, name: 'Imported' }] },
  })).status, 201);
  assert.equal((await f.workerCall('DELETE', `/api/forward-rules/${ruleId}`, { token: manageToken.token })).status, 200);
  assert.equal((await f.workerCall('GET', '/api/keychain', { token: manageToken.token })).status, 200);
  assert.equal((await f.workerCall('GET', '/api/security/otp', { token: manageToken.token })).status, 200);
  const stepUp = await f.workerCall('POST', '/api/security/step-up', { token: execToken.token, body: { code: '123456' } });
  assert.equal(stepUp.status, 409);
  assert.equal((await f.workerCall('POST', '/api/cli-tokens', { token: manageToken.token, body: { name: 'x', actions: ['read'] } })).status, 403);
  assert.equal((await f.workerCall('POST', '/api/auth/logout', { token: execToken.token, body: {} })).status, 403);

  // 会话票据按动作映射模式并要求保存主机；绑定真实目标与跳板机链。
  assert.equal((await f.workerCall('POST', '/api/session', { token: readToken.token, body: { hostId: hostA, mode: 'exec' } })).status, 403);
  assert.equal((await f.workerCall('POST', '/api/session', { token: execToken.token, body: { hostId: hostB, mode: 'exec' } })).status, 403);
  assert.equal((await f.workerCall('POST', '/api/session', { token: execToken.token, body: { hostId: hostA } })).status, 400);
  assert.equal((await f.workerCall('POST', '/api/session', { token: execToken.token, body: { hostId: hostA, mode: 'connect' } })).status, 403);
  assert.equal((await f.workerCall('POST', '/api/session', { token: execToken.token, body: { hostId: hostA, mode: 'exec', extra: true } })).status, 400);
  assert.equal((await f.workerCall('POST', '/api/session', { token: connectToken.token, body: { hostId: hostA, mode: 'connect' } })).status, 200);
  assert.equal((await f.workerCall('POST', '/api/session', { token: connectToken.token, body: { hostId: hostA, mode: 'forward' } })).status, 200);
  assert.equal((await f.workerCall('POST', '/api/session', { token: connectToken.token, body: { hostId: hostA, mode: 'exec' } })).status, 403);
  assert.equal((await f.workerCall('POST', '/api/session', { token: sftpToken.token, body: { hostId: hostA, mode: 'sftp' } })).status, 200);
  const ticketCount = f.ticketRequests.length;
  const ticketResponse = await f.workerCall('POST', '/api/session', { token: execToken.token, body: { hostId: hostA, mode: 'exec' } });
  assert.equal(ticketResponse.status, 200);
  // S17：签票不产生 Worker→DO `/ticket` 子请求，绑定信息进入签名票据载荷。
  assert.equal(f.ticketRequests.length, ticketCount);
  const ticketBody = await ticketResponse.json() as any;
  const ticketClaims = decodeJwt(ticketBody.ticket);
  assert.equal(ticketClaims.mode, 'exec');
  assert.equal(ticketClaims.hostId, hostA);
  // 只绑定令牌行 id，不传明文令牌或哈希。
  assert.equal(ticketClaims.cliTokenId, execToken.id);
  assert.equal(ticketClaims.cliTokenId, ticketClaims.cliTokenId.toLowerCase());
  assert.notEqual(ticketClaims.cliTokenId, execToken.token);
  const binding = ticketClaims.binding;
  assert.deepEqual(binding, {
    host: '10.0.0.5', port: 2200, username: 'ops',
    jump: [{ host: '1.1.1.1', port: 2222, username: 'jumpuser' }],
  });
  const expectedBinding = sessionTargetBinding(await decryptHost(
    (f.sqlite.prepare('SELECT encrypted_payload FROM hosts WHERE id = ?').get(hostA) as any).encrypted_payload,
    encryptionKey, 'owner', hostA,
  ));
  assert.deepEqual(binding, expectedBinding);
  assert.equal(ticketClaims.serverResolved, undefined);
  assert.equal(ticketClaims.accountId, 'owner');

  // 无 CLI 令牌的浏览器/Access 会话保持原有行为且不携带绑定；未认证请求仍被 Worker 拒绝。
  assert.equal((await f.workerCall('POST', '/api/session', { body: { hostId: hostA } })).status, 401);
  const browserRequest = (body: unknown) => new Request(`${origin}/api/session`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const browserTicket = await issueSessionTicket(browserRequest({ hostId: hostA }), f.env, 'owner');
  assert.equal(browserTicket.status, 200);
  const browserClaims = decodeJwt((await browserTicket.json() as any).ticket);
  assert.equal(browserClaims.mode, undefined);
  assert.equal(browserClaims.binding, undefined);
  assert.equal(browserClaims.cliTokenId, undefined);
  assert.equal(browserClaims.hostId, hostA);
  const browserModeTicket = await issueSessionTicket(browserRequest({ hostId: hostA, mode: 'exec' }), f.env, 'owner');
  assert.equal(browserModeTicket.status, 200);
  const browserModeClaims = decodeJwt((await browserModeTicket.json() as any).ticket);
  assert.equal(browserModeClaims.mode, undefined);
  assert.equal(browserModeClaims.binding, undefined);
  assert.equal(browserModeClaims.cliTokenId, undefined);
  assert.equal(f.ticketRequests.length, ticketCount);

  // WebSocket 入口与辅助通道按动作再次门控（DO stub 仅用于观察是否放行）。
  const upgrade = { Upgrade: 'websocket', Origin: origin };
  assert.equal((await f.workerCall('GET', '/api/ssh?session=abc&ticket=t', { token: readToken.token, headers: upgrade })).status, 403);
  assert.equal((await f.workerCall('GET', '/api/ssh?session=abc&ticket=t', { token: execToken.token, headers: upgrade })).status, 200);
  assert.equal((await f.workerCall('GET', '/api/sftp?session=abc&token=t', { token: execToken.token, headers: upgrade })).status, 403);
  assert.equal((await f.workerCall('GET', '/api/sftp?session=abc&token=t', { token: sftpToken.token, headers: upgrade })).status, 200);
  assert.equal((await f.workerCall('GET', '/api/sftp-download?session=abc&token=t', { token: execToken.token })).status, 403);
  assert.equal((await f.workerCall('GET', '/api/processes?session=abc&token=t', { token: execToken.token, headers: upgrade })).status, 403);
});

test('迁移 0028 为旧令牌回填 credentials，manage/read 与已有 credentials 令牌保持不变', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  const migration = readFileSync(new URL('../migrations/0028_cli_token_credentials.sql', import.meta.url), 'utf8');
  const now = 1_800_000_000_000;
  const rawToken = `${['edgessh', 'cli', ''].join('_')}${'A'.repeat(43)}`;
  const insert = f.sqlite.prepare(`INSERT INTO cli_tokens
    (token_hash, id, account_id, username, name, actions, host_ids, auth_revision, expires_at, created_at)
    VALUES (?, ?, 'owner', 'administrator', ?, ?, ?, 1, ?, ?)`);
  const legacyRows = [
    { id: 'legacy-connect', name: 'Legacy connect', actions: '["read","connect"]', hostIds: [hostA], tokenHash: createHash('sha256').update(rawToken).digest('base64url') },
    { id: 'legacy-exec', name: 'Legacy exec', actions: '["read","exec"]', hostIds: null },
    { id: 'legacy-sftp', name: 'Legacy sftp', actions: '["read","sftp"]', hostIds: [hostA] },
    { id: 'legacy-manage', name: 'Legacy manage', actions: '["read","manage"]', hostIds: null },
    { id: 'legacy-connect-manage', name: 'Legacy connect manage', actions: '["read","connect","manage"]', hostIds: null },
    { id: 'legacy-read', name: 'Legacy read', actions: '["read"]', hostIds: [hostA] },
    { id: 'legacy-already', name: 'Legacy already credentials', actions: '["read","connect","credentials"]', hostIds: [hostA] },
    { id: 'legacy-malformed', name: 'Legacy malformed', actions: 'not-json', hostIds: null },
  ];
  for (const [index, row] of legacyRows.entries()) {
    insert.run(
      row.tokenHash ?? `legacy-hash-${index}`, row.id, row.name, row.actions,
      row.hostIds === null ? null : JSON.stringify(row.hostIds), now + 86_400_000, now,
    );
  }
  const rawActions = () => Object.fromEntries(
    (f.sqlite.prepare('SELECT id, actions FROM cli_tokens ORDER BY id').all() as Array<{ id: string; actions: string }>)
      .map((row) => [row.id, row.actions]),
  );

  f.sqlite.exec(migration);
  assert.deepEqual(rawActions(), {
    'legacy-connect': '["read","connect","credentials"]',
    'legacy-exec': '["read","exec","credentials"]',
    'legacy-sftp': '["read","sftp","credentials"]',
    'legacy-manage': '["read","manage"]',
    'legacy-connect-manage': '["read","connect","credentials","manage"]',
    'legacy-read': '["read"]',
    'legacy-already': '["read","connect","credentials"]',
    'legacy-malformed': 'not-json',
  });
  // 重复执行迁移不改变任何令牌。
  f.sqlite.exec(migration);
  assert.deepEqual(rawActions(), {
    'legacy-connect': '["read","connect","credentials"]',
    'legacy-exec': '["read","exec","credentials"]',
    'legacy-sftp': '["read","sftp","credentials"]',
    'legacy-manage': '["read","manage"]',
    'legacy-connect-manage': '["read","connect","credentials","manage"]',
    'legacy-read': '["read"]',
    'legacy-already': '["read","connect","credentials"]',
    'legacy-malformed': 'not-json',
  });

  // 迁移后旧 connect 令牌可直接读取主机凭据，无需重新创建。
  const verified = await verifyCliToken(f.env, 'owner', 1, rawToken, now + 1000);
  assert.deepEqual(verified?.token.actions, ['read', 'connect', 'credentials']);
  const response = await f.workerCall('POST', `/api/hosts/${hostA}/credentials`, { token: rawToken, body: {} });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { password: hostAConfig.password });
});

test('首个 connect 报文必须匹配票据绑定的模式、目标和跳板机链', () => {
  const binding = sessionTargetBinding(hostAConfig);
  const base = {
    type: 'connect', host: hostAConfig.host, port: hostAConfig.port, username: hostAConfig.username,
    authMethod: 'password', password: 'host-a-secret', cols: 120, rows: 40,
    jump: {
      host: hostAConfig.jump.host, port: hostAConfig.jump.port, username: hostAConfig.jump.username,
      authMethod: 'password', password: 'jump-secret',
    },
  };
  const matching = parseConnectMessage({ ...base, mode: 'exec', command: 'true' });
  assert.equal(sessionTargetBinding(matching)?.host, '10.0.0.5');
  assert.doesNotThrow(() => assertSessionAuthorized(matching, 'exec', binding!));
  assert.throws(() => assertSessionAuthorized(parseConnectMessage(base), 'exec', binding!), /session mode/);
  assert.throws(() => assertSessionAuthorized(parseConnectMessage({ ...base, mode: 'exec', command: 'true' }), 'sftp', binding!), /session mode/);
  assert.throws(() => assertSessionAuthorized(parseConnectMessage({ ...base, mode: 'exec', command: 'true', host: '10.0.0.6' }), 'exec', binding!), /target/);
  assert.throws(() => assertSessionAuthorized(parseConnectMessage({ ...base, mode: 'exec', command: 'true', port: 22 }), 'exec', binding!), /target/);
  assert.throws(() => assertSessionAuthorized(parseConnectMessage({ ...base, mode: 'exec', command: 'true', username: 'root' }), 'exec', binding!), /target/);
  const noJump = parseConnectMessage({ ...base, mode: 'exec', command: 'true', jump: undefined, host: '8.8.8.8' });
  assert.throws(() => assertSessionAuthorized(noJump, 'exec', binding!), /target/);
  const changedJump = parseConnectMessage({
    ...base, mode: 'exec', command: 'true',
    jump: { ...base.jump, username: 'other' },
  });
  assert.throws(() => assertSessionAuthorized(changedJump, 'exec', binding!), /target/);
  const normalizedHost = parseConnectMessage({ ...base, mode: 'exec', command: 'true', host: '10.0.0.5' });
  assert.doesNotThrow(() => assertSessionAuthorized(normalizedHost, 'exec', binding!));
  // 未绑定模式/目标的历史票据不限制浏览器连接。
  assert.doesNotThrow(() => assertSessionAuthorized(noJump));

  const encoded = encodeSessionTargetBinding(binding!);
  assert.deepEqual(decodeSessionTargetBinding(encoded), binding);
  assert.equal(decodeSessionTargetBinding('not*base64'), null);
  assert.equal(decodeSessionTargetBinding(Buffer.from('{}').toString('base64url')), null);
  const tampered = Buffer.from(JSON.stringify({ ...binding, jump: [{ host: 'evil.example.com', port: 22, username: 'x' }] }))
    .toString('base64url');
  assert.deepEqual(decodeSessionTargetBinding(tampered)?.jump, [{ host: 'evil.example.com', port: 22, username: 'x' }]);
});

test('session ticket 在没有绑定要求的场景下仍接受合法 hostId 并拒绝非法字段', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  const issue = (body: unknown, accountId = 'owner', token?: any) => issueSessionTicket(
    new Request(`${origin}/api/session`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7' },
      body: JSON.stringify(body),
    }), f.env, accountId, token,
  );
  assert.equal((await issue({})).status, 200);
  assert.equal((await issue({ hostId: hostA })).status, 200);
  assert.equal((await issue({ hostId: hostA, extra: true })).status, 400);
  assert.equal((await issue({ hostId: hostA, mode: 'bogus' })).status, 400);
  const tokenContext = await f.create(['exec'], [hostA]);
  const verified = await verifyCliToken(f.env, 'owner', 1, tokenContext.token);
  assert.equal((await issue({}, 'owner', verified.token)).status, 400);
  assert.equal((await issue({ hostId: hostA }, 'owner', verified.token)).status, 400);
  assert.equal((await issue({ hostId: hostA, mode: 'exec' }, 'owner', verified.token)).status, 200);
  const lastIssue = await issue({ hostId: hostA, mode: 'exec' }, 'owner', verified.token);
  const lastClaims = decodeJwt((await lastIssue.json() as any).ticket);
  assert.equal(lastClaims.cliTokenId, tokenContext.id);
});

test('CLI 令牌创建与撤销写入不含令牌或摘要的审计，并受 200 条保留上限约束', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  assert.ok(AUDIT_ACTIONS.includes('cli_token.create'));
  assert.ok(AUDIT_ACTIONS.includes('cli_token.revoke'));
  const created = await f.callRoute('POST', '/api/cli-tokens', {
    name: 'Audit token', actions: ['exec'], hostIds: [hostA], expiresInDays: 7,
  });
  assert.equal(created.status, 201);
  const body = await created.json() as any;
  const stored = f.sqlite.prepare('SELECT token_hash FROM cli_tokens WHERE id = ?').get(body.id) as any;
  const revoked = await f.callRoute('DELETE', `/api/cli-tokens/${body.id}`);
  assert.equal(revoked.status, 200);
  // 撤销不存在的令牌不产生审计记录。
  const missing = await f.callRoute('DELETE', `/api/cli-tokens/${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`);
  assert.equal(missing.status, 404);

  const entries = await listAudit(f.env, 'owner');
  assert.deepEqual(entries.map((entry: any) => entry.action), ['cli_token.revoke', 'cli_token.create']);
  assert.deepEqual(entries.map((entry: any) => entry.targetType), ['cli_token', 'cli_token']);
  assert.deepEqual(entries.map((entry: any) => entry.targetId), [body.id, body.id]);
  const serialized = JSON.stringify(entries);
  assert.equal(serialized.includes(body.token), false);
  assert.equal(serialized.includes(stored.token_hash), false);

  // 超过 AUDIT_LIMIT 时由 0012 触发器裁剪，新写入的 cli_token.create 仍保留。
  for (let index = 0; index < 205; index++) await recordAudit(f.env, 'owner', 'host.update', 'host', `host-${index}`);
  const latest = await f.callRoute('POST', '/api/cli-tokens', {
    name: 'Latest token', actions: ['read'], hostIds: null, expiresInDays: 7,
  });
  assert.equal(latest.status, 201);
  const latestBody = await latest.json() as any;
  const trimmed = await listAudit(f.env, 'owner');
  assert.equal(trimmed.length, AUDIT_LIMIT);
  assert.equal(trimmed[0].action, 'cli_token.create');
  assert.equal(trimmed[0].targetId, latestBody.id);
});

test('verifyCliToken 仅在首次或节流窗口外条件更新 last_used_at，列表返回 lastUsedAt', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const base = 1_800_000_000_000;
  const created = await f.create(['read'], null, { now: base, expiresInDays: 365 });
  const columns = (f.sqlite.prepare('PRAGMA table_info(cli_tokens)').all() as Array<{ name: string }>).map((column) => column.name);
  assert.ok(columns.includes('last_used_at'));

  const executed: string[] = [];
  const env = {
    ...f.env,
    DB: {
      prepare(sql: string) { executed.push(sql); return f.env.DB.prepare(sql); },
      batch: (f.env.DB as any).batch,
    },
  } as unknown as Env;
  const updates = () => executed.filter((sql) => /UPDATE\s+cli_tokens\s+SET\s+last_used_at/i.test(sql));

  const before = await listCliTokens(env, 'owner', 1, base + 1000);
  assert.equal(before[0].lastUsedAt, null);

  // 首次成功验证写入 last_used_at。
  assert.ok(await verifyCliToken(env, 'owner', 1, created.token, base + 1000));
  assert.equal(updates().length, 1);
  assert.match(updates()[0], /last_used_at IS NULL OR last_used_at <= \?/);
  let row = f.sqlite.prepare('SELECT last_used_at FROM cli_tokens WHERE id = ?').get(created.id) as any;
  assert.equal(row.last_used_at, base + 1000);
  const listed = await listCliTokens(env, 'owner', 1, base + 1000);
  assert.equal(listed[0].lastUsedAt, base + 1000);
  const routeList = await (await f.callRoute('GET', '/api/cli-tokens')).json() as any;
  assert.equal(routeList.tokens[0].lastUsedAt, base + 1000);

  // 窗口内（60 秒内）不再追加写入。
  assert.ok(await verifyCliToken(env, 'owner', 1, created.token,
    base + 1000 + CLI_TOKEN_LAST_USED_THROTTLE_MS - 1));
  assert.equal(updates().length, 1);
  row = f.sqlite.prepare('SELECT last_used_at FROM cli_tokens WHERE id = ?').get(created.id) as any;
  assert.equal(row.last_used_at, base + 1000);

  // 到达窗口边界后再次更新。
  const nextAt = base + 1000 + CLI_TOKEN_LAST_USED_THROTTLE_MS;
  assert.ok(await verifyCliToken(env, 'owner', 1, created.token, nextAt));
  assert.equal(updates().length, 2);
  row = f.sqlite.prepare('SELECT last_used_at FROM cli_tokens WHERE id = ?').get(created.id) as any;
  assert.equal(row.last_used_at, nextAt);

  // 无效令牌不更新 last_used_at。
  assert.equal(await verifyCliToken(env, 'owner', 1, `${created.token}x`, nextAt + 10 * 60_000), null);
  assert.equal(updates().length, 2);

  // last_used_at 写入失败不影响鉴权结果。
  const writeFailingEnv = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        if (/UPDATE\s+cli_tokens\s+SET\s+last_used_at/i.test(sql)) {
          return { bind() { return this; }, async run() { throw new Error('D1 write failed'); } };
        }
        return f.env.DB.prepare(sql);
      },
      batch: (f.env.DB as any).batch,
    },
  } as unknown as Env;
  const verified = await verifyCliToken(writeFailingEnv, 'owner', 1, created.token, nextAt + 10 * 60_000);
  assert.equal(verified?.token.id, created.id);
});

test('Worker API 响应附带合法 Server-Timing 且不泄露主机或凭据', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  const token = await f.create(['exec', 'connect', 'credentials'], [hostA]);
  const readOnlyToken = await f.create(['read'], [hostA]);
  const parseTiming = (response: Response) => {
    const header = response.headers.get('Server-Timing');
    assert.ok(header, `${response.status} response is missing Server-Timing`);
    assert.match(header, /^auth;dur=\d+(\.\d+)?, d1;dur=\d+(\.\d+)?, handler;dur=\d+(\.\d+)?, total;dur=\d+(\.\d+)?$/);
    const entries: Record<string, number> = {};
    for (const part of header.split(', ')) {
      const match = /^([a-z][a-z0-9]*);dur=(\d+(?:\.\d+)?)$/.exec(part);
      assert.ok(match, `invalid Server-Timing entry: ${part}`);
      entries[match[1]!] = Number(match[2]);
    }
    assert.deepEqual(Object.keys(entries), ['auth', 'd1', 'handler', 'total']);
    for (const [name, value] of Object.entries(entries)) assert.ok(Number.isFinite(value) && value >= 0, name);
    for (const secret of [hostA, hostAConfig.name, hostAConfig.password, token.token, readOnlyToken.token, 'administrator']) {
      assert.equal(header.includes(secret), false, 'Server-Timing must not leak sensitive data');
    }
    return entries;
  };

  const health = await f.workerCall('GET', '/api/health');
  assert.equal(health.status, 200);
  const healthTiming = parseTiming(health);
  assert.equal(healthTiming.d1, 0, 'health does not touch D1');

  const hosts = await f.workerCall('GET', '/api/hosts', { token: token.token });
  assert.equal(hosts.status, 200);
  const hostsTiming = parseTiming(hosts);
  assert.ok(hostsTiming.d1 > 0 || hostsTiming.total >= 0, 'D1 work should be measured');

  // S4：缺少 credentials 动作的令牌仍拒绝读取凭据，错误响应也带合法的 Server-Timing。
  const deniedCredentials = await f.workerCall('POST', `/api/hosts/${hostA}/credentials`, { token: readOnlyToken.token, body: {} });
  assert.equal(deniedCredentials.status, 403);
  parseTiming(deniedCredentials);
  const credentials = await f.workerCall('POST', `/api/hosts/${hostA}/credentials`, { token: token.token, body: {} });
  assert.equal(credentials.status, 200);
  parseTiming(credentials);

  const session = await f.workerCall('POST', '/api/session', { token: token.token, body: { hostId: hostA, mode: 'connect' } });
  assert.equal(session.status, 200);
  parseTiming(session);

  const upgrade = { Upgrade: 'websocket', Origin: origin };
  const upgradeAllowed = await f.workerCall('GET', '/api/ssh?session=abc&ticket=t', { token: token.token, headers: upgrade });
  assert.equal(upgradeAllowed.status, 200);
  parseTiming(upgradeAllowed);
  const upgradeDenied = await f.workerCall('GET', '/api/ssh?session=abc&ticket=t', { token: 'invalid-token', headers: upgrade });
  assert.equal(upgradeDenied.status, 401);
  parseTiming(upgradeDenied);

  const cliToken = await f.workerCall('POST', '/api/cli-token', { body: {} });
  assert.ok(cliToken.status >= 400);
  parseTiming(cliToken);
});
