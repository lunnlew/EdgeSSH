import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

const bundle = await build({
  stdin: {
    contents: `export { createCliToken } from './src/accounts/cli-tokens.ts';
      export { listAudit } from './src/accounts/audit.ts';
      export { resolveConnectSession } from './src/backend/session-ticket.ts';
      export { signSessionTicket, verifySessionTicket } from './src/backend/session-ticket-signing.ts';
      export { decodeSessionTargetBinding, sessionTargetBinding } from './src/backend/session-target.ts';
      export { encryptHost } from './src/accounts/crypto.ts';
      export { enableOtp, issueStepUpToken } from './src/accounts/security.ts';
      export { generateTotpSecret, totpCode } from './src/accounts/totp.ts';
      export { SSHSessionDO } from './src/backend/durable-object.ts';
      export { SSHSession } from './src/backend/session.ts';
      export { isServerResolvedConnectFrame, parseServerConnectMessage, resolveStoredHostConnection } from './src/backend/server-connect.ts';
      export { default as worker } from './src/worker.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  plugins: [{
    name: 'no-real-sockets',
    setup(build) {
      build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
      build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
        contents: 'export function connect(...args) { const stub = globalThis.__EDGESSH_TEST_CONNECT__; if (!stub) throw Error("Real sockets forbidden"); return stub(...args); }',
      }));
    },
  }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  createCliToken, listAudit, decodeSessionTargetBinding, sessionTargetBinding, encryptHost,
  enableOtp, issueStepUpToken, generateTotpSecret, totpCode,
  SSHSessionDO, SSHSession, isServerResolvedConnectFrame, parseServerConnectMessage, resolveStoredHostConnection,
  verifySessionTicket, worker,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const hostA = '11111111-1111-4111-8111-111111111111';
const hostB = '22222222-2222-4222-8222-222222222222';
const encryptionKey = Buffer.alloc(32, 9).toString('base64');

const hostAConfig = {
  name: '生产 A', group: '测试', host: '10.0.0.5', port: 2200, username: 'ops', authMethod: 'password',
  password: 'target-secret-A', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
  fingerprint: `SHA256:${'A'.repeat(43)}`, location: null, sessionPlacement: 'auto',
  jump: {
    host: '1.1.1.1', port: 2222, username: 'jumpuser', authMethod: 'password',
    password: 'jump-secret-A', fingerprint: `SHA256:${'B'.repeat(43)}`,
  },
};
const hostBConfig = {
  name: '测试 B', group: '测试', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password',
  password: 'target-secret-B', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
  fingerprint: '', location: null, sessionPlacement: 'auto',
};

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));
  for (const name of readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(`${migrationsDir}/${name}`, 'utf8'));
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
  const placements: unknown[] = [];
  let sequence = 0;
  const sessionStub = {
    async fetch(request: Request) {
      ticketRequests.push(request);
      throw new Error(`Unexpected Durable Object fetch during ticket issuance: ${new URL(request.url).pathname}`);
    },
  };
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'github-secret', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: { prepare, batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())) },
    SSH_SESSIONS: {
      newUniqueId() {
        sequence++;
        return { toString: () => `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}` };
      },
      idFromString(value: string) { return value; },
      get(_id: unknown, options?: unknown) { placements.push(options); return sessionStub; },
    },
  } as unknown as Env;
  const workerCall = (
    method: string, pathname: string,
    options: { token?: string; body?: unknown; headers?: Record<string, string>; cf?: Record<string, unknown> } = {},
  ) => {
    const headers = new Headers(options.headers);
    if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    if (!['GET', 'HEAD'].includes(method) && !headers.has('Origin')) headers.set('Origin', origin);
    const request = new Request(`${origin}${pathname}`, {
      method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    if (options.cf !== undefined) Object.defineProperty(request, 'cf', { value: options.cf });
    return worker.fetch(request, env);
  };
  const create = async (actions: any, hostIds: string[] | null) => {
    const normalized = actions.includes('manage') || actions.includes('read')
      ? actions
      : ['read', ...actions.filter((action: string) => action !== 'read')];
    return createCliToken(env, {
      accountId: 'owner', username: 'administrator', authRevision: 1,
      name: 'Agent token', actions: normalized, hostIds, expiresInDays: 30,
    });
  };
  return { sqlite, env, insertHost, ticketRequests, placements, workerCall, create };
}

test('POST /api/connect 允许无 credentials 作用域的令牌一次完成解析、审计与绑定票据签发', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  const execToken = await f.create(['exec'], [hostA]);
  assert.deepEqual(execToken.actions, ['read', 'exec']);
  // 旧凭据接口仍需 credentials 作用域。
  assert.equal((await f.workerCall('POST', `/api/hosts/${hostA}/credentials`, { token: execToken.token, body: {} })).status, 403);

  const response = await f.workerCall('POST', '/api/connect', { token: execToken.token, body: { host: '生产 A', mode: 'exec' } });
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(typeof body.ticket, 'string');
  assert.equal(typeof body.sessionId, 'string');
  assert.equal(body.mode, 'exec');
  assert.equal(body.host.id, hostA);
  assert.equal(body.host.name, '生产 A');
  assert.equal(body.host.host, '10.0.0.5');
  assert.equal(body.host.fingerprint, hostAConfig.fingerprint);
  assert.equal(body.host.jump.host, '1.1.1.1');
  assert.equal(body.host.jump.fingerprint, hostAConfig.jump.fingerprint);
  assert.equal(body.host.jump.password, undefined);
  assert.equal(body.host.password, undefined);
  assert.equal(body.host.privateKey, undefined);
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes('target-secret-A'), false);
  assert.equal(serialized.includes('jump-secret-A'), false);

  // S17：Worker 本地签名票据，不触发任何 Worker→DO `/ticket` 子请求。
  assert.equal(f.ticketRequests.length, 0);
  const claims = await verifySessionTicket(f.env, body.ticket, { sessionId: body.sessionId, clientIp: 'unknown' });
  assert.ok(claims, 'signed ticket should verify locally');
  assert.equal(claims.accountId, 'owner');
  assert.equal(claims.mode, 'exec');
  assert.equal(claims.serverResolved, true);
  assert.equal(claims.hostId, hostA);
  assert.equal(claims.cliTokenId, execToken.id);
  assert.equal(claims.authRevision, 1);
  assert.deepEqual(claims.binding, sessionTargetBinding(hostAConfig));
  assert.equal(JSON.stringify(claims).includes('target-secret-A'), false);
  assert.equal(JSON.stringify(claims).includes(execToken.token), false);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');

  const audit = await listAudit(f.env, 'owner');
  assert.deepEqual(audit.map((entry: any) => entry.action), [
    'session.create', 'host.jump_credentials.read', 'host.credentials.read',
  ]);
  assert.equal(JSON.stringify(audit).includes('target-secret-A'), false);
  assert.equal(JSON.stringify(audit).includes('jump-secret-A'), false);
});

test('POST /api/connect 将请求来源 GeoIP 作为无定位私网主机的放置回退', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  const token = await f.create(['exec'], [hostA]);
  const placed = await f.workerCall('POST', '/api/connect', {
    token: token.token, body: { hostId: hostA, mode: 'exec' },
    cf: { latitude: '37.7749', longitude: '-122.4194', country: 'US' },
  });
  assert.equal(placed.status, 200);
  assert.deepEqual(f.placements.at(-1), { locationHint: 'wnam' });
  const fallback = await f.workerCall('POST', '/api/connect', { token: token.token, body: { hostId: hostA, mode: 'exec' } });
  assert.equal(fallback.status, 200);
  assert.equal(f.placements.at(-1), undefined);
});

test('POST /api/connect 按主机 ID 解析并对越权主机、动作、模式与未知主机拒绝', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  await f.insertHost(hostB, hostBConfig);
  const readToken = await f.create(['read'], [hostA]);
  const execToken = await f.create(['exec'], [hostA]);
  const connectToken = await f.create(['connect'], [hostA]);
  const sftpToken = await f.create(['sftp'], [hostA]);

  assert.equal((await f.workerCall('POST', '/api/connect', { token: readToken.token, body: { hostId: hostA, mode: 'exec' } })).status, 403);
  assert.equal((await f.workerCall('POST', '/api/connect', { token: execToken.token, body: { hostId: hostB, mode: 'exec' } })).status, 403);
  assert.equal((await f.workerCall('POST', '/api/connect', { token: execToken.token, body: { host: hostB, mode: 'exec' } })).status, 403);
  assert.equal((await f.workerCall('POST', '/api/connect', { token: execToken.token, body: { hostId: hostA, mode: 'connect' } })).status, 403);
  assert.equal((await f.workerCall('POST', '/api/connect', { token: connectToken.token, body: { hostId: hostA, mode: 'forward' } })).status, 200);
  assert.equal((await f.workerCall('POST', '/api/connect', { token: connectToken.token, body: { hostId: hostA, mode: 'exec' } })).status, 403);
  assert.equal((await f.workerCall('POST', '/api/connect', { token: sftpToken.token, body: { hostId: hostA, mode: 'sftp' } })).status, 200);

  const missing = '99999999-9999-4999-8999-999999999999';
  const manageToken = await f.create(['manage'], null);
  assert.equal((await f.workerCall('POST', '/api/connect', { token: execToken.token, body: { hostId: missing, mode: 'exec' } })).status, 403);
  assert.equal((await f.workerCall('POST', '/api/connect', { token: manageToken.token, body: { hostId: missing, mode: 'exec' } })).status, 404);
  assert.equal((await f.workerCall('POST', '/api/connect', { token: execToken.token, body: { host: '不存在的主机', mode: 'exec' } })).status, 404);
  assert.equal((await f.workerCall('POST', '/api/connect', { token: execToken.token, body: { hostId: hostA } })).status, 400);
  assert.equal((await f.workerCall('POST', '/api/connect', { token: execToken.token, body: { hostId: hostA, mode: 'exec', extra: true } })).status, 400);
  assert.equal((await f.workerCall('POST', '/api/connect', { token: execToken.token, body: { hostId: hostA, host: 'x', mode: 'exec' } })).status, 400);
  assert.equal((await f.workerCall('POST', '/api/connect', { body: { hostId: hostA, mode: 'exec' } })).status, 401);
  // 名称重复时要求使用主机 ID。
  await f.insertHost('33333333-3333-4333-8333-333333333333', { ...hostBConfig });
  assert.equal((await f.workerCall('POST', '/api/connect', { token: manageToken.token, body: { host: '测试 B', mode: 'exec' } })).status, 400);

  // 旧 /api/session 路径保持原行为且不携带服务端解析标记、签名票据不触发 DO 调用。
  const legacy = await f.workerCall('POST', '/api/session', { token: execToken.token, body: { hostId: hostA, mode: 'exec' } });
  assert.equal(legacy.status, 200);
  const legacyBody = await legacy.json() as any;
  const legacyClaims = await verifySessionTicket(f.env, legacyBody.ticket, {
    sessionId: legacyBody.sessionId, clientIp: 'unknown',
  });
  assert.ok(legacyClaims);
  assert.equal(legacyClaims.serverResolved, undefined);
  assert.equal(legacyClaims.mode, 'exec');
  assert.equal(legacyClaims.cliTokenId, execToken.id);
  assert.equal(f.ticketRequests.length, 0);
});

test('启用 MFA 时 /api/connect 要求 step-up，验证后仅消费一次令牌并保留审计', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  const token = await f.create(['exec'], [hostA]);
  const now = Date.now();
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, now), now);

  const denied = await f.workerCall('POST', '/api/connect', { token: token.token, body: { hostId: hostA, mode: 'exec' } });
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: '此操作需要二次验证码。', code: 'step_up_required', stepUp: 'otp' });
  assert.equal(f.ticketRequests.length, 0);

  const issueAt = now + 30_000;
  const stepUp = await issueStepUpToken(f.env, 'owner', await totpCode(secret, issueAt), issueAt);
  const allowed = await f.workerCall('POST', '/api/connect', {
    token: token.token, body: { hostId: hostA, mode: 'exec' }, headers: { 'X-Step-Up-Token': stepUp.token },
  });
  assert.equal(allowed.status, 200);
  assert.equal(f.ticketRequests.length, 0);
  const allowedBody = await allowed.json() as any;
  assert.ok(await verifySessionTicket(f.env, allowedBody.ticket, { sessionId: allowedBody.sessionId, clientIp: 'unknown' }));
  const reused = await f.workerCall('POST', '/api/connect', {
    token: token.token, body: { hostId: hostA, mode: 'exec' }, headers: { 'X-Step-Up-Token': stepUp.token },
  });
  assert.equal(reused.status, 403);
  assert.equal((await reused.json() as any).code, 'step_up_reused');
});

test('DO 轻量 connect 报文按票据账户解密保存的主机/跳板凭据并保留旧完整报文兼容', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  await f.insertHost(hostB, hostBConfig);
  const originalStart = SSHSession.prototype.start;
  const originalOpenForward = SSHSession.prototype.openForward;
  const sessions: any[] = [];
  SSHSession.prototype.start = async function (this: any) {
    sessions.push(this);
    (this as any).ready = Promise.resolve();
  };
  SSHSession.prototype.openForward = async function () {
    return { readable: new ReadableStream(), writable: new WritableStream(), write: async () => undefined, close: async () => undefined };
  };
  context.after(() => {
    SSHSession.prototype.start = originalStart;
    SSHSession.prototype.openForward = originalOpenForward;
  });
  const previousConnect = (globalThis as any).__EDGESSH_TEST_CONNECT__;
  (globalThis as any).__EDGESSH_TEST_CONNECT__ = () => ({
    opened: Promise.resolve(), close: async () => undefined,
  });
  context.after(() => { (globalThis as any).__EDGESSH_TEST_CONNECT__ = previousConnect; });

  const makeWs = (attachment: Record<string, unknown>) => {
    const messages: any[] = [];
    const ws: any = {
      readyState: WebSocket.OPEN,
      attachment,
      deserializeAttachment: () => ws.attachment,
      serializeAttachment: (value: unknown) => { ws.attachment = value as Record<string, unknown>; },
      send: (raw: string) => messages.push(JSON.parse(raw)),
      close: () => {},
    };
    return { ws, messages };
  };
  const binding = sessionTargetBinding(hostAConfig);
  const makeState = (accountId = 'owner') => ({
    getWebSockets: () => [],
    storage: {
      get: async (key: string) => (key === 'account-id' ? accountId : undefined),
      delete: async () => undefined,
    },
    acceptWebSocket: () => undefined,
  });

  // 轻量报文：客户端只带主机引用、模式、命令与目标/跳板指纹覆盖。
  const lightweight = makeWs({
    role: 'main', phase: 'waiting', allowedMode: 'exec', binding, hostId: hostA, serverResolved: true,
  });
  await new SSHSessionDO(makeState(), f.env as any).webSocketMessage(lightweight.ws, JSON.stringify({
    type: 'connect', hostId: hostA, mode: 'exec', command: 'hostname',
    expectedFingerprint: hostAConfig.fingerprint,
    jumpFingerprints: [`SHA256:${'C'.repeat(43)}`],
    env: { LANG: 'C.UTF-8' }, cols: 100, rows: 30, term: 'xterm-256color', timeoutMs: 60_000, record: true,
  }));
  assert.equal(lightweight.messages.some((message: any) => message.type === 'error'), false, JSON.stringify(lightweight.messages));
  const jumpSession = sessions.at(-2)!;
  const targetSession = sessions.at(-1)!;
  assert.equal(jumpSession.config.host, '1.1.1.1');
  assert.equal(jumpSession.config.password, 'jump-secret-A');
  assert.equal(jumpSession.config.expectedFingerprint, `SHA256:${'C'.repeat(43)}`);
  const config = targetSession.config;
  assert.equal(config.host, '10.0.0.5');
  assert.equal(config.port, 2200);
  assert.equal(config.username, 'ops');
  assert.equal(config.password, 'target-secret-A');
  assert.equal(config.expectedFingerprint, hostAConfig.fingerprint);
  assert.equal(config.mode, 'exec');
  assert.equal(config.command, 'hostname');
  assert.deepEqual(config.env, { LANG: 'C.UTF-8' });
  assert.equal(config.cols, 100);
  assert.equal(config.rows, 30);
  assert.equal(config.record, true);

  // --agent 目标覆盖：仅目标改用 agent 公钥，跳板机仍用保存凭据。
  const publicKey = Buffer.from('agent-public-key-blob').toString('base64');
  const agentFrame = makeWs({
    role: 'main', phase: 'waiting', allowedMode: 'exec', binding, hostId: hostA, serverResolved: true,
  });
  await new SSHSessionDO(makeState(), f.env as any).webSocketMessage(agentFrame.ws, JSON.stringify({
    type: 'connect', hostId: hostA, mode: 'exec', command: 'true',
    authMethod: 'agent', agentPublicKey: publicKey,
  }));
  assert.equal(agentFrame.messages.some((message: any) => message.type === 'error'), false, JSON.stringify(agentFrame.messages));
  const agentConfig = sessions.at(-1)!.config;
  assert.equal(agentConfig.authMethod, 'agent');
  assert.equal(agentConfig.agentPublicKey, publicKey);
  assert.equal(agentConfig.password, undefined);
  assert.equal(agentConfig.privateKey, undefined);
  assert.equal(sessions.at(-2)!.config.password, 'jump-secret-A');

  // 未标记 serverResolved 的票据拒绝轻量报文（浏览器 /api/session 票据不能跳过 step-up/审计）。
  const unauthorized = makeWs({
    role: 'main', phase: 'waiting', allowedMode: 'exec', binding, hostId: hostA,
  });
  await new SSHSessionDO(makeState(), f.env as any).webSocketMessage(unauthorized.ws, JSON.stringify({
    type: 'connect', hostId: hostA, mode: 'exec', command: 'true',
  }));
  assert.match(unauthorized.messages.at(-1).message, /not authorized/);

  // 主机引用/模式与票据不一致被拒绝。
  for (const [frame, attachment] of [
    [{ type: 'connect', hostId: hostB, mode: 'exec', command: 'true' }, { role: 'main', phase: 'waiting', allowedMode: 'exec', binding, hostId: hostA, serverResolved: true }],
    [{ type: 'connect', hostId: hostA, mode: 'sftp' }, { role: 'main', phase: 'waiting', allowedMode: 'exec', binding, hostId: hostA, serverResolved: true }],
  ] as const) {
    const rejected = makeWs(attachment);
    await new SSHSessionDO(makeState(), f.env as any).webSocketMessage(rejected.ws, JSON.stringify(frame));
    assert.equal(rejected.messages.some((message: any) => message.type === 'error'), true, JSON.stringify(frame));
  }
  // 轻量报文不允许携带凭据字段。
  assert.throws(() => parseServerConnectMessage({
    type: 'connect', hostId: hostA, password: 'smuggled',
  }), /Unsupported connection field/);

  // 旧客户端完整 connect 报文仍可直接携带凭据建立连接（不读取 D1）。
  const legacyFrame = makeWs({ role: 'main', phase: 'waiting', allowedMode: 'exec', binding, hostId: hostA });
  await new SSHSessionDO(makeState(), f.env as any).webSocketMessage(legacyFrame.ws, JSON.stringify({
    type: 'connect', host: '10.0.0.5', port: 2200, username: 'ops', authMethod: 'password', password: 'target-secret-A',
    mode: 'exec', command: 'true',
    jump: { host: '1.1.1.1', port: 2222, username: 'jumpuser', authMethod: 'password', password: 'jump-secret-A' },
  }));
  assert.equal(legacyFrame.messages.some((message: any) => message.type === 'error'), false, JSON.stringify(legacyFrame.messages));
  assert.equal(sessions.at(-1)!.config.password, 'target-secret-A');
  assert.equal(sessions.at(-2)!.config.password, 'jump-secret-A');
});

test('resolveStoredHostConnection 不跨账户解密且拒绝主机引用不一致', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  const parsed = parseServerConnectMessage({ type: 'connect', hostId: hostA, mode: 'exec', command: 'true' });
  const config = await resolveStoredHostConnection(f.env, 'owner', hostA, parsed);
  assert.equal(config.password, 'target-secret-A');
  assert.equal(config.jump?.password, 'jump-secret-A');
  await assert.rejects(
    () => resolveStoredHostConnection(f.env, 'other', hostA, parsed),
    /主机不存在/,
  );
  await assert.rejects(
    () => resolveStoredHostConnection(f.env, 'owner', hostA, { ...parsed, hostId: hostB }),
    /does not match/,
  );
  assert.equal(isServerResolvedConnectFrame({ type: 'connect', hostId: hostA }), true);
  assert.equal(isServerResolvedConnectFrame({ type: 'connect', host: '10.0.0.5', port: 2200, username: 'ops', authMethod: 'password' }), false);
});
