import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

const bundle = await build({
  stdin: {
    contents: `export { mcpRoute } from './src/mcp/server.ts';
      export { default as worker } from './src/worker.ts';
      export { createCliToken, verifyCliToken } from './src/accounts/cli-tokens.ts';
      export { encryptHost, decryptHost } from './src/accounts/crypto.ts';
      export { recordAudit } from './src/accounts/audit.ts';
      export { resetRateLimitForTests, RATE_LIMIT_RULES, consumeRateLimit, enforceRateLimits } from './src/rate-limit.ts';
      export { driveExec, driveSftp, VirtualWebSocket } from './src/backend/mcp-driver.ts';
      export { SSHSessionDO } from './src/backend/durable-object.ts';
      export { ConnectionPipeline } from './src/backend/connection-pipeline.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  plugins: [{
    name: 'no-real-sockets',
    setup(build) {
      build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
      build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
        contents: `export function connect(...args) {
          const stub = globalThis.__EDGESSH_TEST_CONNECT__;
          if (!stub) throw Error("Real sockets forbidden");
          return stub(...args);
        }`,
      }));
    },
  }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  mcpRoute, worker, createCliToken, encryptHost, decryptHost, recordAudit, resetRateLimitForTests,
  RATE_LIMIT_RULES, consumeRateLimit, enforceRateLimits,
  driveExec, driveSftp, VirtualWebSocket, SSHSessionDO, ConnectionPipeline,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const base = 1_800_000_000_000;
const hostA = '11111111-1111-4111-8111-111111111111';
const hostB = '22222222-2222-4222-8222-222222222222';
const unknownHost = '33333333-3333-4333-8333-333333333333';
const hostC = '44444444-4444-4444-8444-444444444444';
const encryptionKey = Buffer.alloc(32, 9).toString('base64');
const migrationNames = [
  '0001_accounts.sql', '0002_workspace_state.sql', '0003_snippets.sql', '0004_forward_rules.sql',
  '0005_keychain.sql', '0006_security_audit.sql', '0007_access_admin.sql', '0008_cli_auth_codes.sql',
  '0009_cli_tokens.sql', '0010_host_metadata.sql', '0011_rate_limits.sql', '0012_audit_retention.sql',
  '0013_cli_token_last_used.sql', '0014_revoked_sessions.sql', '0015_audit_source.sql',
  '0016_metadata_index.sql', '0017_step_up_uses.sql', '0018a_cron.sql', '0018b_host_health.sql',
  '0018c_webauthn_credentials.sql', '0019_recovery_codes.sql', '0020_audit_chain_and_recordings.sql',
  '0021_batch_jobs.sql', '0022_backup_jobs.sql', '0023_scheduled_jobs.sql', '0024_scheduled_once_and_batch_scheduled_job.sql',
  '0026_host_certificates.sql', '0027_folder_exports.sql', '0029_folder_export_encryption.sql',
  '0031_audit_details.sql', '0032_alert_channels.sql', '0033_workspace_state_oidc.sql',
];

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
const hostCConfig = {
  name: '暂存 C', group: 'staging', host: '9.9.9.9', port: 22, username: 'ops', authMethod: 'password',
  password: 'host-c-secret', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
  location: { city: 'Tokyo', country: 'Japan', countryCode: 'JP', latitude: 35.6762, longitude: 139.6503 },
  locationCheckedAt: Date.now(), sessionPlacement: 'auto', tags: ['staging'],
};

interface SessionCall {
  path: string;
  headers: Record<string, string>;
  body: any;
}

function fixture() {
  resetRateLimitForTests();
  const sqlite = new DatabaseSync(':memory:');
  for (const name of migrationNames) sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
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
      async run() {
        const result = query.run(...params);
        if (Number(result.changes) > 0) writes.push(sql);
        return { meta: { changes: Number(result.changes) } };
      },
    };
    return statement;
  };
  const writes: string[] = [];
  const insertHost = async (id: string, payload: Record<string, unknown>, accountId = 'owner') => {
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, accountId, await encryptHost(payload, encryptionKey, accountId, id), Date.now());
  };
  const insertSnippet = async (name: string, payload: { command?: string; runbook?: string }) => {
    const id = crypto.randomUUID();
    sqlite.prepare('INSERT INTO snippets(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, 'owner', await encryptHost(
        { name, command: payload.command ?? '', ...(payload.runbook ? { runbook: payload.runbook } : {}) },
        encryptionKey, 'owner', `snippet:${id}`,
      ), Date.now());
    return id;
  };
  const insertKeychain = async (payload: Record<string, unknown>, id = crypto.randomUUID()) => {
    sqlite.prepare('INSERT INTO keychain(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, 'owner', await encryptHost(payload, encryptionKey, 'owner', `keychain:${id}`), Date.now());
    return id;
  };
  const insertFolderExport = (
    overrides: {
      id?: string; accountId?: string; hostId?: string; path?: string; rootName?: string; status?: string;
      sizeBytes?: number; processedBytes?: number; fileCount?: number; processedFiles?: number;
      error?: string | null; createdAt?: number; expiresAt?: number; updatedAt?: number;
    } = {},
  ) => {
    const id = overrides.id ?? crypto.randomUUID();
    const accountId = overrides.accountId ?? 'owner';
    const now = overrides.createdAt ?? Date.now();
    const hostId = overrides.hostId ?? hostA;
    sqlite.prepare(`INSERT INTO folder_exports(id, account_id, host_id, path, root_name, object_key, status,
      max_bytes, max_files, size_bytes, processed_bytes, file_count, processed_files, error, etag,
      created_at, started_at, finished_at, expires_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, accountId, hostId, overrides.path ?? '/srv/data', overrides.rootName ?? 'data',
      `exports/${accountId}/${id}.zip`, overrides.status ?? 'ready', 1024 * 1024, 10_000,
      overrides.sizeBytes ?? 0, overrides.processedBytes ?? 0, overrides.fileCount ?? 0,
      overrides.processedFiles ?? 0, overrides.error ?? null, null,
      now, now, now, overrides.expiresAt ?? now + 60 * 60 * 1000, overrides.updatedAt ?? now,
    );
    return id;
  };
  const sessionCalls: SessionCall[] = [];
  const placements: unknown[] = [];
  let sessionHandler: (path: string, body: any) => Promise<Response> = async () => Response.json({ ok: true });
  let sequence = 0;
  const sessionStub = {
    async fetch(request: Request) {
      const path = new URL(request.url).pathname;
      const body = await request.json();
      sessionCalls.push({
        path,
        headers: Object.fromEntries(request.headers.entries()),
        body,
      });
      return await sessionHandler(path, body);
    },
  };
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-client-secret', GH_ADMIN_ID: '123',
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
  const create = async (
    actions: string[], hostIds: string[] | null, name = 'Agent token', options: { now?: number; expiresInDays?: number; authRevision?: number } = {},
  ) => {
    const normalized = actions.includes('manage') || actions.includes('read')
      ? actions
      : ['read', ...actions.filter((action) => action !== 'read')];
    return await createCliToken(env, {
      accountId: 'owner', username: 'administrator', authRevision: options.authRevision ?? 1,
      name, actions: normalized, hostIds, expiresInDays: options.expiresInDays ?? 30, now: options.now,
    }) as any;
  };
  const callMcp = async (
    payload: unknown,
    options: {
      token?: string | null; contentType?: string; method?: string; rawBody?: string;
      headers?: Record<string, string>; path?: string; body?: string;
    } = {},
  ) => {
    const headers: Record<string, string> = {
      'Content-Type': options.contentType ?? 'application/json', ...(options.headers ?? {}),
    };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    return await worker.fetch(new Request(`${origin}${options.path ?? '/mcp'}`, {
      method: options.method ?? 'POST',
      headers,
      body: options.body ?? options.rawBody ?? (payload === undefined ? undefined : JSON.stringify(payload)),
    }), env);
  };
  let requestId = 0;
  const callTool = async (token: string, name: string, args: Record<string, unknown>) => {
    requestId++;
    const response = await callMcp({
      jsonrpc: '2.0', id: requestId, method: 'tools/call', params: { name, arguments: args },
    }, { token });
    const body = await response.json() as any;
    return { response, body, result: body.result };
  };
  return {
    sqlite, env, insertHost, insertSnippet, insertKeychain, insertFolderExport, sessionCalls, placements, writes,
    setSessionHandler: (handler: typeof sessionHandler) => { sessionHandler = handler; },
    create, callMcp, callTool,
  };
}

test('Remote MCP：端点协议约束、initialize/tools/list、令牌校验与 JSON-RPC 错误', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await f.create(['read'], null, 'Protocol token');

  const noToken = await f.callMcp({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.equal(noToken.status, 401);
  assert.match(noToken.headers.get('WWW-Authenticate') ?? '', /^Bearer /);
  assert.equal((await noToken.json() as any).error.code, -32001);

  const badToken = await f.callMcp({ jsonrpc: '2.0', id: 1, method: 'initialize' }, { token: 'edgessh_cli_invalid' });
  assert.equal(badToken.status, 401);

  const getMethod = await f.callMcp(undefined, { token: token.token, method: 'GET' });
  assert.equal(getMethod.status, 405);
  assert.equal(getMethod.headers.get('Allow'), 'POST');

  const wrongType = await f.callMcp(
    { jsonrpc: '2.0', id: 1, method: 'initialize' },
    { token: token.token, contentType: 'text/plain' },
  );
  assert.equal(wrongType.status, 415);

  const initialized = await f.callMcp({
    jsonrpc: '2.0', id: 'init-1', method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  }, { token: token.token, contentType: 'application/jsonrpc; charset=utf-8' });
  assert.equal(initialized.status, 200);
  assert.equal(initialized.headers.get('Cache-Control'), 'no-store');
  const initBody = await initialized.json() as any;
  assert.equal(initBody.id, 'init-1');
  assert.equal(initBody.result.protocolVersion, '2025-03-26');
  assert.equal(initBody.result.serverInfo.name, 'edgessh');
  assert.equal(initBody.result.capabilities.tools.listChanged, false);
  assert.match(initBody.result.instructions, /Bearer/);

  const fallbackInit = await f.callMcp({
    jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: 'unknown-version' },
  }, { token: token.token });
  assert.equal((await fallbackInit.json() as any).result.protocolVersion, '2025-06-18');

  const notification = await f.callMcp({
    jsonrpc: '2.0', method: 'notifications/initialized',
  }, { token: token.token });
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), '');

  const ping = await f.callMcp({ jsonrpc: '2.0', id: 3, method: 'ping' }, { token: token.token });
  assert.deepEqual((await ping.json() as any).result, {});

  const listed = await f.callMcp({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, { token: token.token });
  assert.equal(listed.status, 200);
  const tools = (await listed.json() as any).result.tools as any[];
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'alert_channels', 'audit', 'backups', 'exec', 'folder_exports', 'forward', 'forward_rules', 'get', 'health',
    'history', 'hosts', 'keychain', 'ls', 'ops', 'put', 'read', 'recordings', 'runbook', 'scheduled',
    'scheduled_run', 'session', 'snippets',
  ]);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0);
    assert.ok(tool.inputSchema.properties && typeof tool.inputSchema.properties === 'object');
  }
  const execSchema = tools.find((tool) => tool.name === 'exec');
  assert.deepEqual(execSchema.inputSchema.required, ['hostId', 'command']);
  assert.equal(execSchema.inputSchema.properties.timeoutMs.maximum, 600_000);
  const runbookSchema = tools.find((tool) => tool.name === 'runbook');
  assert.deepEqual(runbookSchema.inputSchema.required, ['hostIds']);
  assert.equal(runbookSchema.inputSchema.properties.hostIds.maxItems, 20);
  assert.equal(runbookSchema.inputSchema.properties.maxOutputBytes.maximum, 256 * 1024);
  const healthSchema = tools.find((tool) => tool.name === 'health');
  assert.deepEqual(healthSchema.inputSchema.required, ['hostId']);
  assert.deepEqual(healthSchema.inputSchema.properties.range.enum, ['24h', '7d', '30d', '90d']);
  const auditSchema = tools.find((tool) => tool.name === 'audit');
  assert.equal(auditSchema.inputSchema.properties.limit.maximum, 200);
  const historySchema = tools.find((tool) => tool.name === 'history');
  assert.equal(historySchema.inputSchema.properties.limit.maximum, 50);
  assert.equal(historySchema.inputSchema.properties.offset.maximum, 10_000);
  assert.equal(historySchema.inputSchema.properties.jobId.pattern,
    '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$');
  assert.match(historySchema.description, /262144 bytes/);
  assert.deepEqual(tools.find((tool) => tool.name === 'scheduled').inputSchema.required, undefined);
  assert.deepEqual(tools.find((tool) => tool.name === 'scheduled_run').inputSchema.required, ['jobId']);
  for (const name of ['ops', 'backups']) {
    assert.deepEqual(tools.find((tool) => tool.name === name).inputSchema.properties, {});
  }
  assert.match(tools.find((tool) => tool.name === 'backups').description, /no download or manual-trigger/);

  const unknownMethod = await f.callMcp({ jsonrpc: '2.0', id: 5, method: 'resources/list' }, { token: token.token });
  assert.equal(unknownMethod.status, 200);
  assert.equal((await unknownMethod.json() as any).error.code, -32601);

  const badJson = await f.callMcp(undefined, { token: token.token, rawBody: '{' });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json() as any).error.code, -32700);

  const batch = await f.callMcp(undefined, { token: token.token, rawBody: '[]' });
  assert.equal(batch.status, 400);
  assert.equal((await batch.json() as any).error.code, -32600);

  const badEnvelope = await f.callMcp({ jsonrpc: '1.0', id: 6, method: 'ping' }, { token: token.token });
  assert.equal(badEnvelope.status, 400);
  assert.equal((await badEnvelope.json() as any).error.code, -32600);

  const unknownTool = await f.callTool(token.token, 'nope', {});
  assert.equal(unknownTool.response.status, 200);
  assert.equal(unknownTool.body.error.code, -32602);

  const missingParams = await f.callMcp({ jsonrpc: '2.0', id: 7, method: 'tools/call' }, { token: token.token });
  assert.equal(missingParams.status, 200);
  assert.equal((await missingParams.json() as any).error.code, -32602);

  const expired = await f.create(['read'], null, 'Expired token', {
    now: Date.now() - 2 * 24 * 60 * 60 * 1000, expiresInDays: 1,
  });
  assert.equal((await f.callMcp({ jsonrpc: '2.0', id: 8, method: 'ping' }, { token: expired.token })).status, 401);

  f.sqlite.prepare("UPDATE workspace_state SET auth_revision = 2 WHERE id = 1").run();
  assert.equal((await f.callMcp({ jsonrpc: '2.0', id: 9, method: 'ping' }, { token: token.token })).status, 401);
  f.sqlite.prepare("UPDATE workspace_state SET auth_revision = 1 WHERE id = 1").run();

  const cloudflareEnv = { ...f.env, AUTH_PROVIDER: 'cloudflare' } as unknown as Env;
  const cloudflareResponse = await worker.fetch(new Request(`${origin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }),
  }), cloudflareEnv);
  assert.equal(cloudflareResponse.status, 401);
});

test('Remote MCP hosts 工具按令牌主机范围过滤并写入 cli:<name> 审计来源', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  await f.insertHost(hostB, hostBConfig);
  const scoped = await f.create(['read'], [hostA], 'Scoped Reader');
  const all = await f.create(['read'], null, 'All Reader');

  const list = await f.callTool(scoped.token, 'hosts', {});
  assert.equal(list.response.status, 200);
  const listPayload = JSON.parse(list.result.content[0].text);
  assert.equal(listPayload.hosts.length, 1);
  assert.equal(listPayload.hosts[0].id, hostA);
  assert.equal(listPayload.hosts[0].name, '生产 A');
  assert.equal(JSON.stringify(listPayload).includes('host-a-secret'), false);
  assert.equal(JSON.stringify(listPayload).includes('jump-secret'), false);
  assert.equal(listPayload.hosts[0].password, undefined);
  assert.equal(listPayload.hosts[0].privateKey, undefined);
  assert.equal(listPayload.hosts[0].keyPassphrase, undefined);
  assert.equal(listPayload.hosts[0].jump.password, undefined);

  const one = await f.callTool(scoped.token, 'hosts', { hostId: hostA });
  assert.equal(JSON.parse(one.result.content[0].text).hosts.length, 1);

  const outOfScope = await f.callTool(scoped.token, 'hosts', { hostId: hostB });
  assert.equal(outOfScope.response.status, 403);
  assert.equal(outOfScope.body.error.code, -32003);

  const missing = await f.callTool(scoped.token, 'hosts', { hostId: unknownHost });
  assert.equal(missing.response.status, 403);
  const missingAll = await f.callTool(all.token, 'hosts', { hostId: unknownHost });
  assert.equal(missingAll.response.status, 404);
  assert.equal(missingAll.body.error.code, -32004);

  const allList = await f.callTool(all.token, 'hosts', {});
  assert.equal(JSON.parse(allList.result.content[0].text).hosts.length, 2);

  const forbidden = await f.callTool(scoped.token, 'exec', { hostId: hostA, command: 'id' });
  assert.equal(forbidden.response.status, 403);
  assert.equal(forbidden.body.error.code, -32003);

  const rows = f.sqlite.prepare(
    `SELECT action, target_type, target_id, source FROM audit_log
     WHERE account_id = 'owner' AND source = 'cli:Scoped Reader' ORDER BY rowid`,
  ).all() as any[];
  assert.ok(rows.length >= 5);
  assert.ok(rows.every((row) => row.action === 'mcp.tool.call' && row.target_type === 'mcp'));
  assert.deepEqual(rows.map((row) => row.target_id), ['hosts', 'hosts', 'hosts', 'hosts', 'exec']);
  const serialized = JSON.stringify(rows);
  assert.equal(serialized.includes('host-a-secret'), false);
  assert.equal(serialized.includes(scoped.token), false);
});

test('Remote MCP exec/SFTP 工具复用 DO 一次性会话并返回 text/resource 内容', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  await f.insertHost(hostB, hostBConfig);
  const token = await f.create(['read', 'exec', 'sftp'], [hostA], 'Operator');
  const okHandler = async (path: string, body: any) => {
    if (path === '/mcp-exec') return Response.json({ stdout: 'hello\n', stderr: 'warn', exitCode: 0, signal: null });
    if (path === '/mcp-sftp') {
      const operation = body.operation;
      if (operation.type === 'ls') {
        return Response.json({
          path: operation.path, isTruncated: false,
          entries: [{ name: 'a.txt', type: 'file', size: 3 }],
        });
      }
      if (operation.type === 'read') {
        return Response.json({ path: operation.path, size: 7, mtime: 123, content: 'web-1\n' });
      }
      if (operation.type === 'get') {
        return Response.json({
          path: operation.path, filename: 'app.json', size: 5, base64: Buffer.from('{"a":1}').toString('base64'),
        });
      }
      if (operation.type === 'put') {
        const size = Buffer.from(operation.contentBase64, 'base64').length;
        return Response.json({ path: operation.path, size });
      }
    }
    return Response.json({ error: 'unexpected request' }, { status: 500 });
  };
  f.setSessionHandler(okHandler);

  const exec = await f.callTool(token.token, 'exec', {
    hostId: hostA, command: 'echo hi', stdin: 'input', env: { LANG: 'C.UTF-8' }, timeoutMs: 5000,
  });
  assert.equal(exec.response.status, 200);
  assert.deepEqual(JSON.parse(exec.result.content[0].text), {
    hostId: hostA, stdout: 'hello\n', stderr: 'warn', exitCode: 0, signal: null,
  });
  const execCall = f.sessionCalls.at(-1)!;
  assert.deepEqual(f.placements.at(-1), { locationHint: 'apac-ne' });
  assert.equal(execCall.path, '/mcp-exec');
  assert.equal(execCall.headers['x-account-id'], 'owner');
  assert.equal(execCall.headers['x-host-id'], hostA);
  assert.equal(execCall.body.stdin, 'input');
  assert.equal(execCall.body.config.mode, 'exec');
  assert.equal(execCall.body.config.command, 'echo hi');
  assert.equal(execCall.body.config.host, '10.0.0.5');
  assert.equal(execCall.body.config.port, 2200);
  assert.equal(execCall.body.config.username, 'ops');
  assert.equal(execCall.body.config.password, 'host-a-secret');
  assert.equal(execCall.body.config.stdin, true);
  assert.equal(execCall.body.config.maxOutputBytes, 2 * 1024 * 1024);
  assert.equal(execCall.body.config.maxStdinBytes, 512 * 1024);
  assert.equal(execCall.body.config.timeoutMs, 5000);
  assert.deepEqual(execCall.body.config.env, { LANG: 'C.UTF-8' });
  assert.equal(execCall.body.config.jump.host, '1.1.1.1');
  assert.equal(execCall.body.config.jump.port, 2222);
  assert.equal(execCall.body.config.jump.password, 'jump-secret');

  const execPlain = await f.callTool(token.token, 'exec', { hostId: hostA.toUpperCase(), command: 'true' });
  assert.equal(execPlain.response.status, 200);
  const plainCall = f.sessionCalls.at(-1)!;
  assert.equal(plainCall.body.config.stdin, undefined);
  assert.equal(plainCall.body.stdin, undefined);
  assert.equal(plainCall.body.config.timeoutMs, 60_000);
  assert.equal(plainCall.headers['x-host-id'], hostA);

  const ls = await f.callTool(token.token, 'ls', { hostId: hostA });
  const lsPayload = JSON.parse(ls.result.content[0].text);
  assert.equal(lsPayload.path, '.');
  assert.equal(lsPayload.entries[0].name, 'a.txt');
  assert.equal(lsPayload.hostId, hostA);
  assert.deepEqual(f.sessionCalls.at(-1)!.body.operation, { type: 'ls', path: '.' });
  assert.equal(f.sessionCalls.at(-1)!.body.config.mode, 'sftp');
  assert.equal(f.sessionCalls.at(-1)!.body.config.timeoutMs, 120_000);

  const read = await f.callTool(token.token, 'read', { hostId: hostA, path: '/etc/hostname' });
  assert.equal(read.result.content[0].text, 'web-1\n');
  assert.deepEqual(f.sessionCalls.at(-1)!.body.operation, { type: 'read', path: '/etc/hostname' });

  const get = await f.callTool(token.token, 'get', { hostId: hostA, path: '/etc/app.json' });
  const resource = get.result.content[0];
  assert.equal(resource.type, 'resource');
  assert.equal(resource.resource.uri, `edgessh://host/${hostA}/file/etc/app.json`);
  assert.equal(resource.resource.mimeType, 'application/json');
  assert.equal(Buffer.from(resource.resource.blob, 'base64').toString(), '{"a":1}');
  assert.deepEqual(f.sessionCalls.at(-1)!.body.operation, { type: 'get', path: '/etc/app.json' });

  const put = await f.callTool(token.token, 'put', { hostId: hostA, path: '/tmp/hello.txt', content: 'hi' });
  assert.deepEqual(JSON.parse(put.result.content[0].text), { hostId: hostA, path: '/tmp/hello.txt', size: 2 });
  assert.deepEqual(f.sessionCalls.at(-1)!.body.operation, {
    type: 'put', path: '/tmp/hello.txt', contentBase64: 'aGk=', overwrite: false,
  });

  const putBase64 = await f.callTool(token.token, 'put', {
    hostId: hostA, path: '/tmp/bin', content: Buffer.from([0, 1, 2, 255]).toString('base64'),
    encoding: 'base64', overwrite: true,
  });
  assert.deepEqual(JSON.parse(putBase64.result.content[0].text), { hostId: hostA, path: '/tmp/bin', size: 4 });
  assert.deepEqual(f.sessionCalls.at(-1)!.body.operation, {
    type: 'put', path: '/tmp/bin', contentBase64: 'AAEC/w==', overwrite: true,
  });

  const callsBeforeFailure = f.sessionCalls.length;
  f.setSessionHandler(async () => Response.json({ error: 'SSH 连接失败' }, { status: 502 }));
  const failed = await f.callTool(token.token, 'exec', { hostId: hostA, command: 'true' });
  assert.equal(failed.response.status, 200);
  assert.equal(failed.result.isError, true);
  assert.equal(failed.result.content[0].text, 'SSH 连接失败');
  assert.equal(f.sessionCalls.length, callsBeforeFailure + 1);

  f.setSessionHandler(async () => Response.json({ error: 'Session owner mismatch' }, { status: 403 }));
  const ownerMismatch = await f.callTool(token.token, 'exec', { hostId: hostA, command: 'true' });
  assert.equal(ownerMismatch.response.status, 403);
  assert.equal(ownerMismatch.body.error.code, -32003);
  f.setSessionHandler(okHandler);

  const missingHost = await f.callTool(token.token, 'exec', { hostId: unknownHost, command: 'true' });
  assert.equal(missingHost.response.status, 403);
  const allHosts = await f.create(['read', 'exec', 'sftp'], null, 'All Operator');
  const missingHostAll = await f.callTool(allHosts.token, 'exec', { hostId: unknownHost, command: 'true' });
  assert.equal(missingHostAll.response.status, 404);
  assert.equal(missingHostAll.body.error.code, -32004);
  const outOfScope = await f.callTool(token.token, 'ls', { hostId: hostB });
  assert.equal(outOfScope.response.status, 403);

  const missingCommand = await f.callTool(token.token, 'exec', { hostId: hostA });
  assert.equal(missingCommand.response.status, 200);
  assert.equal(missingCommand.body.error.code, -32602);
  const badBase64 = await f.callTool(token.token, 'put', {
    hostId: hostA, path: '/tmp/x', content: '***', encoding: 'base64',
  });
  assert.equal(badBase64.body.error.code, -32602);
  const tooMuchStdin = await f.callTool(token.token, 'exec', {
    hostId: hostA, command: 'cat', stdin: 'x'.repeat(512 * 1024 + 1),
  });
  assert.equal(tooMuchStdin.body.error.code, -32602);
  const extraArgument = await f.callTool(token.token, 'ls', { hostId: hostA, nope: true });
  assert.equal(extraArgument.body.error.code, -32602);

  const readOnly = await f.create(['read'], [hostA], 'Read only');
  assert.equal((await f.callTool(readOnly.token, 'ls', { hostId: hostA })).response.status, 403);
  const sftpOnly = await f.create(['sftp'], [hostA], 'SFTP only');
  assert.equal((await f.callTool(sftpOnly.token, 'exec', { hostId: hostA, command: 'id' })).response.status, 403);
  assert.equal((await f.callTool(sftpOnly.token, 'ls', { hostId: hostA })).response.status, 200);

  const audit = f.sqlite.prepare(
    `SELECT target_id, source FROM audit_log WHERE account_id = 'owner' AND action = 'mcp.tool.call'
     ORDER BY rowid DESC LIMIT 1`,
  ).get() as any;
  assert.equal(audit.target_id, 'ls');
  assert.equal(audit.source, 'cli:SFTP only');
});

test('Remote MCP forward 工具保存转发规则并校验主机范围与权限', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  const forwarder = await f.create(['read', 'connect'], [hostA], 'Forwarder');

  const created = await f.callTool(forwarder.token, 'forward', {
    hostId: hostA, port: 8080, mode: 'trusted', name: 'Web preview',
  });
  assert.equal(created.response.status, 200);
  const rule = JSON.parse(created.result.content[0].text).rule;
  assert.equal(rule.name, 'Web preview');
  assert.equal(rule.hostId, hostA);
  assert.equal(rule.port, 8080);
  assert.equal(rule.mode, 'trusted');
  assert.match(rule.id, /^[a-f0-9-]{36}$/);
  const stored = f.sqlite.prepare('SELECT encrypted_payload FROM forward_rules WHERE id = ?').get(rule.id) as any;
  const payload = await decryptHost(stored.encrypted_payload, f.env, 'owner', `forward-rule:${rule.id}`);
  assert.deepEqual(payload, { name: 'Web preview', hostId: hostA, port: 8080, mode: 'trusted' });

  const defaulted = await f.callTool(forwarder.token, 'forward', { hostId: hostA, port: 9000 });
  const defaultRule = JSON.parse(defaulted.result.content[0].text).rule;
  assert.equal(defaultRule.name, 'MCP 转发 9000');
  assert.equal(defaultRule.mode, 'isolated');

  const outOfScope = await f.callTool(forwarder.token, 'forward', { hostId: hostB, port: 9000 });
  assert.equal(outOfScope.response.status, 403);
  const missingHost = await f.callTool(forwarder.token, 'forward', { hostId: unknownHost, port: 9000 });
  assert.equal(missingHost.response.status, 403);
  const allHostsForward = await f.create(['read', 'connect'], null, 'All Forwarder');
  const missingHostAll = await f.callTool(allHostsForward.token, 'forward', { hostId: unknownHost, port: 9000 });
  assert.equal(missingHostAll.response.status, 404);
  assert.equal(missingHostAll.body.error.code, -32004);
  const badPort = await f.callTool(forwarder.token, 'forward', { hostId: hostA, port: 0 });
  assert.equal(badPort.body.error.code, -32602);
  const badMode = await f.callTool(forwarder.token, 'forward', { hostId: hostA, port: 80, mode: 'open' });
  assert.equal(badMode.body.error.code, -32602);
  const badName = await f.callTool(forwarder.token, 'forward', { hostId: hostA, port: 80, name: 'bad\nname' });
  assert.equal(badName.body.error.code, -32602);

  const reader = await f.create(['read'], [hostA], 'No connect');
  const forbidden = await f.callTool(reader.token, 'forward', { hostId: hostA, port: 8080 });
  assert.equal(forbidden.response.status, 403);
});

test('Remote MCP session 工具仅 manage 令牌可用并返回审计与会话记录', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await recordAudit(f.env, 'owner', 'session.create', 'host', hostA, 'cli:Seed');
  await recordAudit(f.env, 'owner', 'host.create', 'host', hostB, 'web');
  const admin = await f.create(['read', 'manage'], null, 'Admin');
  const reader = await f.create(['read'], null, 'Reader');

  const result = await f.callTool(admin.token, 'session', { limit: 10 });
  assert.equal(result.response.status, 200);
  const payload = JSON.parse(result.result.content[0].text);
  assert.equal(payload.token.name, 'Admin');
  assert.deepEqual(payload.token.actions, ['read', 'manage']);
  assert.equal(payload.token.hostIds, null);
  assert.equal(payload.source, 'cli:Admin');
  assert.deepEqual(payload.activeSessions, []);
  assert.equal(payload.recentSessions.length, 1);
  assert.equal(payload.recentSessions[0].action, 'session.create');
  assert.equal(payload.recentSessions[0].targetId, hostA);
  assert.equal(payload.recentSessions[0].source, 'cli:Seed');
  assert.equal(payload.audit.length, 3);
  assert.equal(payload.audit[0].action, 'mcp.tool.call');
  assert.equal(payload.audit[0].targetType, 'mcp');
  assert.equal(payload.audit[0].targetId, 'session');
  assert.equal(payload.audit[0].source, 'cli:Admin');
  assert.equal(JSON.stringify(payload).includes(admin.token), false);

  const limited = await f.callTool(admin.token, 'session', { limit: 1 });
  const limitedPayload = JSON.parse(limited.result.content[0].text);
  assert.equal(limitedPayload.audit.length, 1);
  assert.equal(limitedPayload.audit[0].targetId, 'session');
  assert.deepEqual(limitedPayload.recentSessions, []);

  const forbidden = await f.callTool(reader.token, 'session', {});
  assert.equal(forbidden.response.status, 403);
  const badLimit = await f.callTool(admin.token, 'session', { limit: 51 });
  assert.equal(badLimit.body.error.code, -32602);
});

test('Remote MCP runbook 工具复用批量执行通道：范围校验、危险命令确认与审计聚合', async (context) => {
  resetRateLimitForTests();
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  await f.insertHost(hostB, hostBConfig);
  await f.insertHost(hostC, hostCConfig);
  const token = await f.create(['read', 'exec'], [hostA, hostB], 'Batch Agent');
  f.setSessionHandler(async (path: string, body: any) => {
    if (path !== '/batch-exec') return Response.json({ error: 'unexpected request' }, { status: 500 });
    return Response.json({
      results: body.hosts.map((host: any) => ({
        hostId: host.hostId, name: host.name, ok: true, exitCode: 0,
        stdout: `out:${host.name}`, stderr: '', durationMs: 3, steps: [], skipped: host.skipped,
      })),
      timedOut: false, durationMs: 3,
    });
  });

  const run = await f.callTool(token.token, 'runbook', {
    hostIds: [hostA, hostB], command: 'echo {{params.msg}}', params: { msg: 'hi' },
    concurrency: 2, timeoutMs: 5000, taskTimeoutMs: 2000, maxOutputBytes: 4096,
  });
  assert.equal(run.response.status, 200);
  const payload = JSON.parse(run.result.content[0].text);
  assert.match(payload.jobId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(payload.summary, { total: 2, ok: 2, failed: 0, skipped: 0 });
  assert.deepEqual(payload.results.map((item: any) => item.hostId), [hostA, hostB]);
  assert.equal(payload.results[0].stdout, 'out:生产 A');
  const batchCall = f.sessionCalls.at(-1)!;
  assert.equal(batchCall.path, '/batch-exec');
  assert.equal(batchCall.headers['x-account-id'], 'owner');
  assert.equal(batchCall.body.concurrency, 2);
  assert.equal(batchCall.body.timeoutMs, 5000);
  assert.equal(batchCall.body.taskTimeoutMs, 2000);
  assert.equal(batchCall.body.maxOutputBytes, 4096);
  assert.equal(batchCall.body.hosts[0].steps[0].command, 'echo hi');
  assert.equal(batchCall.body.hosts[0].config.password, 'host-a-secret');

  const callsBeforeFailure = f.sessionCalls.length;
  const outOfScope = await f.callTool(token.token, 'runbook', { hostIds: [hostA, hostC], command: 'uptime' });
  assert.equal(outOfScope.response.status, 403);
  assert.equal(outOfScope.body.error.code, -32003);
  assert.equal(f.sessionCalls.length, callsBeforeFailure);
  const allToken = await f.create(['read', 'exec'], null, 'Batch All');
  const missing = await f.callTool(allToken.token, 'runbook', { hostIds: ['no-such-host'], command: 'uptime' });
  assert.equal(missing.response.status, 404);
  assert.equal(missing.body.error.code, -32004);
  assert.equal(f.sessionCalls.length, callsBeforeFailure);

  const blocked = await f.callTool(token.token, 'runbook', {
    hostIds: [hostA], command: 'rm -rf /tmp/{{params.dir}}', params: { dir: 'cache' },
  });
  assert.equal(blocked.response.status, 200);
  assert.equal(blocked.result.isError, true);
  assert.match(blocked.result.content[0].text, /危险命令/);
  assert.equal(f.sessionCalls.length, callsBeforeFailure);

  const confirmed = await f.callTool(token.token, 'runbook', {
    hostIds: [hostA], command: 'rm -rf /tmp/cache', confirmDangerous: true,
  });
  assert.equal(confirmed.response.status, 200);
  assert.equal(JSON.parse(confirmed.result.content[0].text).summary.total, 1);
  assert.equal(f.sessionCalls.length, callsBeforeFailure + 1);

  const runbookId = await f.insertSnippet('deploy', {
    runbook: 'steps:\n  - id: hello\n    command: echo rb {{host.name}}\n',
  });
  const byRunbook = await f.callTool(token.token, 'runbook', { hostIds: [hostB], runbookId });
  assert.equal(byRunbook.response.status, 200);
  assert.equal(JSON.parse(byRunbook.result.content[0].text).summary.total, 1);
  assert.equal(f.sessionCalls.at(-1)!.body.hosts[0].steps[0].command, 'echo rb 测试 B');
  const missingRunbook = await f.callTool(token.token, 'runbook', {
    hostIds: [hostA], runbookId: '99999999-9999-4999-8999-999999999999',
  });
  assert.equal(missingRunbook.response.status, 404);

  const tooManyHosts = await f.callTool(token.token, 'runbook', {
    hostIds: Array.from({ length: 21 }, () => hostA), command: 'uptime',
  });
  assert.equal(tooManyHosts.body.error.code, -32602);
  const bothSources = await f.callTool(token.token, 'runbook', { hostIds: [hostA], command: 'uptime', runbookId });
  assert.equal(bothSources.body.error.code, -32602);
  const noSource = await f.callTool(token.token, 'runbook', { hostIds: [hostA] });
  assert.equal(noSource.body.error.code, -32602);
  const badRunbookId = await f.callTool(token.token, 'runbook', { hostIds: [hostA], runbookId: 'not-a-uuid' });
  assert.equal(badRunbookId.body.error.code, -32602);

  const reader = await f.create(['read'], [hostA], 'Batch Reader');
  const forbidden = await f.callTool(reader.token, 'runbook', { hostIds: [hostA], command: 'uptime' });
  assert.equal(forbidden.response.status, 403);

  const auditRows = f.sqlite.prepare(
    `SELECT action, target_type, target_id, source FROM audit_log WHERE account_id = 'owner' ORDER BY rowid`,
  ).all() as any[];
  const dangerous = auditRows.filter((row) => row.action === 'dangerous_command');
  assert.equal(dangerous.length, 2);
  assert.ok(dangerous.every((row) => row.target_type === 'batch' && row.source === 'cli:Batch Agent'));
  const batchExec = auditRows.filter((row) => row.action === 'batch.exec');
  assert.equal(batchExec.length, 3);
  assert.ok(batchExec.every((row) => row.target_type === 'batch' && row.source === 'cli:Batch Agent'));
  const toolCalls = auditRows.filter((row) => row.action === 'mcp.tool.call' && row.target_id === 'runbook'
    && row.source === 'cli:Batch Agent');
  assert.equal(toolCalls.length, 6);
  assert.ok(toolCalls.every((row) => row.target_type === 'mcp'));
});

test('Remote MCP runbook 工具复用 batch-exec 限流规则（20 次/分钟）', async (context) => {
  resetRateLimitForTests();
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  const token = await f.create(['read', 'exec'], [hostA], 'Rate Agent');
  f.setSessionHandler(async (_path: string, body: any) => Response.json({
    results: body.hosts.map((host: any) => ({
      hostId: host.hostId, name: host.name, ok: true, exitCode: 0,
      stdout: 'ok', stderr: '', durationMs: 1, steps: [], skipped: host.skipped,
    })),
    timedOut: false, durationMs: 1,
  }));
  for (let index = 0; index < 20; index++) {
    const call = await f.callTool(token.token, 'runbook', { hostIds: [hostA], command: 'true' });
    assert.equal(call.response.status, 200, `第 ${index + 1} 次调用应放行`);
  }
  const limited = await f.callTool(token.token, 'runbook', { hostIds: [hostA], command: 'true' });
  assert.equal(limited.response.status, 429);
  assert.ok(Number(limited.response.headers.get('Retry-After')) >= 1);
  assert.equal(limited.body.error.code, -32000);
  assert.match(limited.body.error.message, /频繁/);
  const toolCalls = f.sqlite.prepare(
    "SELECT COUNT(*) AS count FROM audit_log WHERE action = 'mcp.tool.call' AND target_id = 'runbook'",
  ).get() as any;
  assert.equal(toolCalls.count, 20);
});

test('Remote MCP health/recordings/audit 只读工具与越权/跨账号语义', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  await f.insertHost(hostB, hostBConfig);
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  f.sqlite.prepare(
    `INSERT INTO host_health_daily(host_id, account_id, day, samples, online_samples, offline_samples,
      unknown_samples, latency_count, latency_sum, latency_min, latency_max, latency_hist, offline_events,
      offline_ms, updated_at) VALUES (?, 'owner', ?, 4, 3, 1, 0, 3, 300, 80, 120, '[80,100,120]', 1, 5000, ?)`,
  ).run(hostA, day, now);
  f.sqlite.prepare(
    `INSERT INTO host_health_events(id, account_id, host_id, started_at, ended_at, duration_ms, samples, updated_at)
     VALUES ('evt-1', 'owner', ?, ?, ?, 60000, 3, ?)`,
  ).run(hostA, now - 600_000, now - 540_000, now);
  const insertRecording = (
    id: string, hostId: string, accountId = 'owner', expiresAt = now + 6 * 86_400_000,
  ) => {
    f.sqlite.prepare(
      `INSERT INTO recordings(id, account_id, host_id, session_id, mode, storage, status, size_bytes, chunk_count,
        started_at, ended_at, expires_at, redacted_count, truncated)
       VALUES (?, ?, ?, 'sess-1', 'terminal', 'd1', 'complete', 1200, 1, ?, ?, ?, 2, 0)`,
    ).run(id, accountId, hostId, now - 60_000, now - 50_000, expiresAt);
  };
  insertRecording('rec-a', hostA);
  insertRecording('rec-b', hostB);
  insertRecording('rec-other', hostA, 'someone-else');
  insertRecording('rec-expired', hostA, 'owner', now - 1000);
  await recordAudit(f.env, 'owner', 'host.create', 'host', hostA, 'web');
  await recordAudit(f.env, 'owner', 'session.create', 'host', hostB, 'cli:Seeder');

  const scoped = await f.create(['read'], [hostA], 'Ops Reader');
  const all = await f.create(['read'], null, 'All Reader');

  const health = await f.callTool(scoped.token, 'health', { hostId: hostA, range: '24h' });
  assert.equal(health.response.status, 200);
  const healthPayload = JSON.parse(health.result.content[0].text);
  assert.equal(healthPayload.hostId, hostA);
  assert.equal(healthPayload.range, '24h');
  assert.equal(healthPayload.daily.length, 1);
  assert.equal(healthPayload.summary.samples, 4);
  assert.equal(healthPayload.events.length, 1);
  assert.equal(healthPayload.events[0].id, 'evt-1');

  const defaultRange = await f.callTool(scoped.token, 'health', { hostId: hostA });
  assert.equal(JSON.parse(defaultRange.result.content[0].text).range, '7d');

  const outOfScope = await f.callTool(scoped.token, 'health', { hostId: hostB });
  assert.equal(outOfScope.response.status, 403);
  assert.equal(outOfScope.body.error.code, -32003);
  const crossAccount = await f.callTool(all.token, 'health', { hostId: '55555555-5555-4555-8555-555555555555' });
  assert.equal(crossAccount.response.status, 404);
  assert.equal(crossAccount.body.error.code, -32004);
  const badRange = await f.callTool(scoped.token, 'health', { hostId: hostA, range: '1y' });
  assert.equal(badRange.body.error.code, -32602);

  const recordings = await f.callTool(scoped.token, 'recordings', {});
  assert.equal(recordings.response.status, 200);
  const recordingsPayload = JSON.parse(recordings.result.content[0].text);
  assert.deepEqual(recordingsPayload.recordings.map((item: any) => item.id), ['rec-a']);
  assert.equal(recordingsPayload.total, 1);

  const byHost = await f.callTool(scoped.token, 'recordings', { hostId: hostA });
  assert.equal(JSON.parse(byHost.result.content[0].text).total, 1);
  const outOfScopeRecording = await f.callTool(scoped.token, 'recordings', { hostId: hostB });
  assert.equal(outOfScopeRecording.response.status, 403);

  const allRecordings = JSON.parse((await f.callTool(all.token, 'recordings', {})).result.content[0].text);
  assert.deepEqual(allRecordings.recordings.map((item: any) => item.id), ['rec-b', 'rec-a']);
  const allByHost = JSON.parse((await f.callTool(all.token, 'recordings', { hostId: hostA })).result.content[0].text);
  assert.deepEqual(allByHost.recordings.map((item: any) => item.id), ['rec-a']);

  const audit = await f.callTool(scoped.token, 'audit', { actions: ['host.create'], limit: 10 });
  assert.equal(audit.response.status, 200);
  const auditPage = JSON.parse(audit.result.content[0].text);
  assert.equal(auditPage.entries.length, 1);
  assert.equal(auditPage.entries[0].action, 'host.create');
  assert.equal(auditPage.entries[0].targetId, hostA);
  assert.equal(auditPage.entries[0].source, 'web');
  assert.equal(auditPage.total, 1);

  const windowed = JSON.parse((await f.callTool(scoped.token, 'audit', {
    from: new Date(now - 3_600_000).toISOString(), to: new Date(now + 3_600_000).toISOString(), limit: 50,
  })).result.content[0].text);
  assert.ok(windowed.entries.length >= 3);
  assert.ok(windowed.entries.some((entry: any) => entry.action === 'session.create'));

  const badAction = await f.callTool(scoped.token, 'audit', { actions: ['not.an.action'] });
  assert.equal(badAction.body.error.code, -32602);
  const badFrom = await f.callTool(scoped.token, 'audit', { from: 'yesterday' });
  assert.equal(badFrom.body.error.code, -32602);
  const badLimit = await f.callTool(scoped.token, 'audit', { limit: 201 });
  assert.equal(badLimit.body.error.code, -32602);

  const manageToken = await f.create(['read', 'manage'], null, 'Manager');
  const manageAudit = await f.callTool(manageToken.token, 'audit', {});
  assert.equal(manageAudit.response.status, 200);

  // 形状合法的调用（含越权 403 与动作名/时间格式被 /api/audit 语义拒绝的 400）都会写 mcp.tool.call 审计；
  // 仅 MCP 参数结构错误（-32602 解析失败）不写。
  const toolCallAudit = f.sqlite.prepare(
    `SELECT target_id FROM audit_log WHERE action = 'mcp.tool.call'
     AND target_id IN ('health', 'recordings', 'audit') AND source = 'cli:Ops Reader' ORDER BY rowid`,
  ).all() as any[];
  assert.equal(toolCallAudit.length, 10);
  assert.deepEqual(applicationWrites(f.writes), [], '只读工具除审计与令牌使用时间外不写 D1');
});

function insertHistoryJob(
  sqlite: DatabaseSync,
  options: {
    id: string; hosts: string[]; accountId?: string; createdAt?: number; expiresAt?: number;
    stdout?: string; stderr?: string; truncated?: number; scheduledJobId?: string | null;
  },
): void {
  const now = Date.now();
  const accountId = options.accountId ?? 'owner';
  sqlite.prepare(
    `INSERT INTO batch_jobs(id, account_id, source, command_name, scheduled_job_id, host_count, ok_count, failed_count,
       skipped_count, timed_out, duration_ms, created_at, expires_at)
     VALUES (?, ?, 'command', 'uptime', ?, ?, ?, 0, 0, 0, 5, ?, ?)`,
  ).run(
    options.id, accountId, options.scheduledJobId ?? null, options.hosts.length, options.hosts.length,
    options.createdAt ?? now, options.expiresAt ?? now + 30 * 86_400_000,
  );
  for (const hostId of options.hosts) {
    sqlite.prepare(
      `INSERT INTO batch_job_hosts(job_id, account_id, host_id, host_name, ok, exit_code, duration_ms,
         error, stdout, stderr, truncated, skipped, timed_out, created_at)
       VALUES (?, ?, ?, ?, 1, 0, 5, NULL, ?, ?, ?, NULL, 0, ?)`,
    ).run(
      options.id, accountId, hostId, `host-${hostId.slice(0, 1)}`, options.stdout ?? 'ok', options.stderr ?? '',
      options.truncated ?? 0, options.createdAt ?? now,
    );
  }
}

async function insertScheduledJob(
  sqlite: DatabaseSync, id: string, hostIds: string[], accountId = 'owner', command = 'echo scheduled',
): Promise<void> {
  const now = Date.now();
  sqlite.prepare(
    `INSERT INTO scheduled_jobs(id, account_id, name, command_name, schedule_type, interval_minutes, cron_expr,
       enabled, host_ids, encrypted_payload, concurrency, timeout_ms, task_timeout_ms, max_output_bytes,
       dangerous_confirmed, retry_count, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'interval', 15, NULL, 1, ?, ?, 4, 120000, 30000, 65536, 0, 0, ?, ?, ?)`,
  ).run(
    id, accountId, `job-${id.slice(0, 4)}`, command, JSON.stringify(hostIds),
    await encryptHost({ command, params: { path: '/tmp' } }, encryptionKey, accountId, `scheduled:${id}`),
    now + 60_000, now, now,
  );
}

function applicationWrites(writes: readonly string[]): string[] {
  return writes.filter((sql) => !/\b(?:audit_log|cli_tokens)\b/i.test(sql));
}

test('Remote MCP history：令牌范围、越权/跨账号、限幅、只读与分页边界', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const scopedJob = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const mixedJob = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const expiredJob = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const otherJob = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const largeJob = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const now = Date.now();
  const scheduledJobId = '11111111-2222-4333-8444-555555555555';
  insertHistoryJob(f.sqlite, { id: scopedJob, hosts: [hostA], createdAt: now - 3_000, scheduledJobId });
  insertHistoryJob(f.sqlite, { id: mixedJob, hosts: [hostA, hostB], createdAt: now - 2_000 });
  insertHistoryJob(f.sqlite, { id: expiredJob, hosts: [hostA], createdAt: now - 1_000, expiresAt: now - 1 });
  insertHistoryJob(f.sqlite, { id: otherJob, hosts: [hostA], accountId: 'someone-else' });
  insertHistoryJob(f.sqlite, {
    id: largeJob, hosts: [hostA], createdAt: now - 4_000,
    stdout: `start-${'x'.repeat(40 * 1024)}`, stderr: `error-${'e'.repeat(40 * 1024)}`, truncated: 1,
  });
  const scoped = await f.create(['read'], [hostA], 'History Reader');
  const all = await f.create(['read'], null, 'History All');

  const list = await f.callTool(scoped.token, 'history', {});
  assert.equal(list.response.status, 200);
  const page = JSON.parse(list.result.content[0].text);
  assert.deepEqual(page.jobs.map((job: any) => job.jobId), [scopedJob, largeJob]);
  assert.equal(page.jobs[0].scheduledJobId, scheduledJobId);
  assert.equal(page.jobs[1].scheduledJobId, null);
  assert.equal(page.total, 2);
  assert.equal(page.limit, 20);
  assert.equal(page.offset, 0);
  assert.equal(page.hasMore, false);
  assert.equal(page.retentionDays, 30);

  const paged = JSON.parse((await f.callTool(scoped.token, 'history', { limit: 1, offset: 1 })).result.content[0].text);
  assert.deepEqual(paged.jobs.map((job: any) => job.jobId), [largeJob]);
  assert.equal(paged.hasMore, false);
  const empty = JSON.parse((await f.callTool(scoped.token, 'history', { limit: 1, offset: 2 })).result.content[0].text);
  assert.deepEqual(empty.jobs, []);
  assert.equal(empty.total, 2);

  const detail = JSON.parse((await f.callTool(scoped.token, 'history', { jobId: scopedJob })).result.content[0].text);
  assert.equal(detail.job.jobId, scopedJob);
  assert.equal(detail.job.scheduledJobId, scheduledJobId);
  assert.deepEqual(detail.hosts.map((host: any) => host.hostId), [hostA]);
  assert.deepEqual(detail.mcpResponse, { maxBytes: 256 * 1024, hostOutputBytes: 8 * 1024, truncated: false });
  assert.equal(detail.hosts[0].mcpTruncated, false);

  const limited = await f.callTool(scoped.token, 'history', { jobId: largeJob });
  assert.equal(limited.response.status, 200);
  assert.ok(Buffer.byteLength(limited.result.content[0].text) <= 256 * 1024);
  const limitedDetail = JSON.parse(limited.result.content[0].text);
  assert.equal(limitedDetail.job.jobId, largeJob);
  assert.equal(limitedDetail.hosts[0].truncated, true, '保留 C2 存储截断标记');
  assert.equal(limitedDetail.hosts[0].mcpTruncated, true, '显式标记 MCP 额外限幅');
  assert.equal(limitedDetail.mcpResponse.truncated, true);
  assert.ok(limitedDetail.hosts[0].stdout.length < 40 * 1024);
  assert.ok(Buffer.byteLength(limitedDetail.hosts[0].stdout) <= limitedDetail.mcpResponse.hostOutputBytes);
  assert.ok(Buffer.byteLength(limitedDetail.hosts[0].stderr) <= limitedDetail.mcpResponse.hostOutputBytes);
  assert.ok(limitedDetail.hosts[0].stdout.endsWith('…[输出已截断]'));

  const forbidden = await f.callTool(scoped.token, 'history', { jobId: mixedJob });
  assert.equal(forbidden.response.status, 403);
  assert.equal(forbidden.body.error.code, -32003);
  const unknown = await f.callTool(scoped.token, 'history', { jobId: unknownHost });
  assert.equal(unknown.response.status, 404);
  assert.equal(unknown.body.error.code, -32004);
  const crossAccount = await f.callTool(all.token, 'history', { jobId: otherJob });
  assert.equal(crossAccount.response.status, 404);
  assert.equal(crossAccount.body.error.code, -32004);
  const allPage = JSON.parse((await f.callTool(all.token, 'history', {})).result.content[0].text);
  assert.deepEqual(allPage.jobs.map((job: any) => job.jobId), [mixedJob, scopedJob, largeJob]);

  for (const args of [
    { limit: 51 }, { offset: 10_001 }, { jobId: scopedJob, limit: 1 }, { jobId: 'not-a-uuid' },
    { jobId: scopedJob, extra: true },
  ]) {
    const invalid = await f.callTool(scoped.token, 'history', args);
    assert.equal(invalid.body.error.code, -32602, JSON.stringify(args));
  }
  const missingJobId = await f.callTool(scoped.token, 'history', { jobId: undefined });
  assert.equal(missingJobId.response.status, 200);

  // 只读语义：过期任务仍返回 404，但 MCP 不执行 REST 读取路径的过期 DELETE。
  const expired = await f.callTool(scoped.token, 'history', { jobId: expiredJob });
  assert.equal(expired.response.status, 404);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS count FROM batch_jobs WHERE id = ?').get(expiredJob) as any).count, 1);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS count FROM batch_job_hosts WHERE job_id = ?').get(expiredJob) as any).count, 1);
  assert.deepEqual(applicationWrites(f.writes), []);

  const audits = f.sqlite.prepare(
    `SELECT target_id FROM audit_log WHERE action = 'mcp.tool.call'
       AND target_id = 'history' AND source = 'cli:History Reader' ORDER BY rowid`,
  ).all() as any[];
  assert.deepEqual(audits.map((row) => row.target_id), Array(9).fill('history'));
});

test('Remote MCP scheduled/scheduled_run：只读范围过滤与 manage 手动触发边界', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const scopedJob = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const mixedJob = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const otherJob = '33333333-cccc-4ccc-8ccc-cccccccccccc';
  await insertScheduledJob(f.sqlite, scopedJob, [hostA]);
  await insertScheduledJob(f.sqlite, mixedJob, [hostA, hostB]);
  await insertScheduledJob(f.sqlite, otherJob, [hostA], 'someone-else');
  const scoped = await f.create(['read'], [hostA], 'Schedule Reader');
  const all = await f.create(['read'], null, 'Schedule All');
  const manager = await f.create(['manage'], null, 'Schedule Manager');

  const list = JSON.parse((await f.callTool(scoped.token, 'scheduled', {})).result.content[0].text);
  assert.deepEqual(list.jobs.map((job: any) => job.id), [scopedJob]);
  assert.equal(list.total, 1);
  assert.equal(list.jobs[0].hostCount, 1);
  const detail = JSON.parse((await f.callTool(scoped.token, 'scheduled', { jobId: scopedJob })).result.content[0].text);
  assert.equal(detail.command, 'echo scheduled');
  assert.deepEqual(detail.params, { path: '/tmp' });
  assert.deepEqual(detail.hostIds, [hostA]);
  assert.equal(detail.scheduleLabel, '每 15 分钟');
  assert.deepEqual(detail.recentRuns, []);
  assert.deepEqual(detail.stats7d, { ok: 0, failed: 0, refused: 0, total: 0, successRate: null });

  const forbidden = await f.callTool(scoped.token, 'scheduled', { jobId: mixedJob });
  assert.equal(forbidden.response.status, 403);
  assert.equal(forbidden.body.error.code, -32003);
  const unknown = await f.callTool(all.token, 'scheduled', { jobId: unknownHost });
  assert.equal(unknown.response.status, 404);
  const crossAccount = await f.callTool(all.token, 'scheduled', { jobId: otherJob });
  assert.equal(crossAccount.response.status, 404);
  const allList = JSON.parse((await f.callTool(all.token, 'scheduled', { limit: 1, offset: 1 })).result.content[0].text);
  assert.equal(allList.total, 2);
  assert.equal(allList.jobs.length, 1);
  assert.equal(allList.hasMore, false);
  const empty = JSON.parse((await f.callTool(all.token, 'scheduled', { limit: 1, offset: 2 })).result.content[0].text);
  assert.deepEqual(empty.jobs, []);

  const runCalls: Array<{ url: string; body: any }> = [];
  (f.env as any).SCHEDULED_JOBS = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      fetch: async (request: Request) => {
        runCalls.push({ url: request.url, body: await request.json() });
        return Response.json({ status: 'ok', runJobId: '99999999-9999-4999-8999-999999999999', total: 1, ok: 1 });
      },
    }),
  };
  const denied = await f.callTool(scoped.token, 'scheduled_run', { jobId: scopedJob });
  assert.equal(denied.response.status, 403);
  assert.equal(denied.body.error.code, -32003);
  assert.equal(runCalls.length, 0);
  const missing = await f.callTool(manager.token, 'scheduled_run', { jobId: otherJob });
  assert.equal(missing.response.status, 404);
  assert.equal(runCalls.length, 0);
  const run = await f.callTool(manager.token, 'scheduled_run', { jobId: scopedJob });
  assert.equal(run.response.status, 200);
  assert.deepEqual(JSON.parse(run.result.content[0].text), {
    status: 'ok', runJobId: '99999999-9999-4999-8999-999999999999', total: 1, ok: 1,
  });
  assert.equal(runCalls.length, 1);
  assert.equal(new URL(runCalls[0].url).pathname, '/run');
  assert.equal(runCalls[0].body.jobId, scopedJob);
  assert.equal(runCalls[0].body.accountId, 'owner');
  assert.equal(runCalls[0].body.force, true);

  for (const args of [{ limit: 51 }, { offset: 10_001 }, { jobId: scopedJob, offset: 1 }, { jobId: 'bad' }]) {
    const invalid = await f.callTool(scoped.token, 'scheduled', args);
    assert.equal(invalid.body.error.code, -32602, JSON.stringify(args));
  }
  assert.equal((await f.callTool(manager.token, 'scheduled_run', {})).body.error.code, -32602);
  assert.equal((await f.callTool(manager.token, 'scheduled_run', { jobId: scopedJob, extra: true })).body.error.code, -32602);

  const audits = f.sqlite.prepare(
    `SELECT target_id, source FROM audit_log WHERE action = 'mcp.tool.call'
       AND target_id IN ('scheduled', 'scheduled_run') ORDER BY rowid`,
  ).all() as any[];
  assert.deepEqual(audits.map((row) => [row.target_id, row.source]), [
    ['scheduled', 'cli:Schedule Reader'], ['scheduled', 'cli:Schedule Reader'], ['scheduled', 'cli:Schedule Reader'],
    ['scheduled', 'cli:Schedule All'], ['scheduled', 'cli:Schedule All'], ['scheduled', 'cli:Schedule All'],
    ['scheduled', 'cli:Schedule All'], ['scheduled_run', 'cli:Schedule Reader'],
    ['scheduled_run', 'cli:Schedule Manager'], ['scheduled_run', 'cli:Schedule Manager'],
  ]);
});

test('Remote MCP ops/backups：范围汇总、配置摘要、空结果与只读边界', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  await f.insertHost(hostB, hostBConfig);
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  f.sqlite.prepare(
    `INSERT INTO host_health_daily(host_id, account_id, day, samples, online_samples, offline_samples,
       unknown_samples, latency_count, latency_sum, latency_min, latency_max, latency_hist, offline_events,
       offline_ms, updated_at) VALUES (?, 'owner', ?, 10, 8, 2, 0, 8, 800, 80, 120, '[80,100,120]', 1, 5000, ?)`,
  ).run(hostA, day, now);
  f.sqlite.prepare(
    `INSERT INTO host_health_state(host_id, account_id, status, consecutive_offline, last_checked_at, updated_at)
     VALUES (?, 'owner', 'online', 0, ?, ?)`,
  ).run(hostA, now, now);
  const insertBackup = (id: string, createdAt: number, accountId = 'owner') => {
    f.sqlite.prepare(
      `INSERT INTO backup_jobs(id, account_id, object_key, trigger_type, status, size_bytes, host_count,
         keychain_count, error, created_at) VALUES (?, ?, ?, 'cron', 'ok', 1024, 2, 1, NULL, ?)`,
    ).run(id, accountId, `backups/${accountId}/${id}.json`, createdAt);
  };
  for (let index = 0; index < 21; index++) {
    insertBackup(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, now + index);
  }
  insertBackup('99999999-9999-4999-8999-999999999999', now + 100, 'someone-else');
  const scoped = await f.create(['read'], [hostA], 'Ops Reader');
  const all = await f.create(['read'], null, 'Ops All');
  (f.env as any).CRON_BACKUP_ENABLED = 'true';
  (f.env as any).CRON_BACKUP_INTERVAL_MINUTES = '360';
  (f.env as any).CRON_BACKUP_RETENTION = '3';
  (f.env as any).BACKUPS = {};

  const ops = JSON.parse((await f.callTool(scoped.token, 'ops', {})).result.content[0].text);
  assert.deepEqual(ops.hosts.map((host: any) => host.id), [hostA]);
  assert.equal(ops.hosts[0].onlineRate, 80);
  assert.equal(ops.hosts[0].status, 'online');
  assert.equal(ops.hostHealthEnabled, false);
  assert.equal(ops.cronEnabled, false);
  assert.equal(ops.cronTasks.length, 4);
  assert.deepEqual(ops.scheduledTasks, []);
  assert.deepEqual(ops.offlineEvents, []);
  assert.deepEqual(ops.certificates, {
    checked: 1, expiring: 0, expired: 0, invalid: 0, flagged: [],
    hostCertificates: { checked: 0, expiring: 0, expired: 0, items: [] },
  });
  const allOps = JSON.parse((await f.callTool(all.token, 'ops', {})).result.content[0].text);
  assert.deepEqual(allOps.hosts.map((host: any) => host.id).sort(), [hostA, hostB]);

  const backups = JSON.parse((await f.callTool(scoped.token, 'backups', {})).result.content[0].text);
  assert.equal(backups.enabled, true);
  assert.equal(backups.configured, true);
  assert.equal(backups.intervalMinutes, 360);
  assert.equal(backups.retention, 3);
  assert.equal(backups.backups.length, 20, 'MCP 只返回 REST 默认的最近 20 条');
  assert.equal(backups.backups[0].createdAt, now + 20);
  assert.ok(backups.backups.every((backup: any) => !String(backup.id).startsWith('99999999')));

  const invalidOps = await f.callTool(scoped.token, 'ops', { limit: 1 });
  assert.equal(invalidOps.body.error.code, -32602);
  const invalidBackups = await f.callTool(scoped.token, 'backups', { download: true });
  assert.equal(invalidBackups.body.error.code, -32602);
  const manager = await f.create(['manage'], null, 'Backup Manager');
  const noTrigger = await f.callTool(manager.token, 'backups', { trigger: true });
  assert.equal(noTrigger.body.error.code, -32602, 'MCP backups 不暴露手动触发参数');
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS count FROM backup_jobs WHERE account_id = ?').get('owner') as any).count, 21);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS count FROM batch_jobs').get() as any).count, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS count FROM scheduled_jobs').get() as any).count, 0);
  assert.deepEqual(applicationWrites(f.writes), []);

  const audits = f.sqlite.prepare(
    `SELECT target_id, source FROM audit_log WHERE action = 'mcp.tool.call'
       AND target_id IN ('ops', 'backups') ORDER BY rowid`,
  ).all() as any[];
  assert.deepEqual(audits.map((row) => [row.target_id, row.source]), [
    ['ops', 'cli:Ops Reader'], ['ops', 'cli:Ops All'], ['backups', 'cli:Ops Reader'],
  ]);
});

test('Remote MCP 新查询工具空结果：空历史、无定时任务、无主机与无备份', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await f.create(['read', 'manage'], null, 'Empty Reader');
  const history = JSON.parse((await f.callTool(token.token, 'history', {})).result.content[0].text);
  assert.deepEqual(history.jobs, []);
  assert.equal(history.total, 0);
  const scheduled = JSON.parse((await f.callTool(token.token, 'scheduled', {})).result.content[0].text);
  assert.deepEqual(scheduled.jobs, []);
  assert.equal(scheduled.total, 0);
  const ops = JSON.parse((await f.callTool(token.token, 'ops', {})).result.content[0].text);
  assert.deepEqual(ops.hosts, []);
  assert.deepEqual(ops.offlineEvents, []);
  assert.deepEqual(ops.scheduledTasks, []);
  const backups = JSON.parse((await f.callTool(token.token, 'backups', {})).result.content[0].text);
  assert.deepEqual(backups.backups, []);
  assert.equal(backups.enabled, false);
  assert.equal(backups.configured, false);
});

// ---- mcp-driver：虚拟 WebSocket 与 exec/SFTP 驱动 ----

function frameBytes(tag: number, text: string): Uint8Array {
  const payload = new TextEncoder().encode(text);
  const result = new Uint8Array(payload.length + 1);
  result[0] = tag;
  result.set(payload, 1);
  return result;
}

function fakeDriverSession(ws: VirtualWebSocket) {
  const messages: Array<string | ArrayBuffer> = [];
  const sftpMessages: Array<string | ArrayBuffer> = [];
  let attached: unknown = null;
  const session = {
    messages,
    sftpMessages,
    attached: () => attached,
    async handleClientMessage(message: string | ArrayBuffer) { messages.push(message); },
    async handleSFTPClientMessage(message: string | ArrayBuffer) { sftpMessages.push(message); },
    attachSFTPWebSocket(target: WebSocket) { attached = target; },
    close() { ws.close(); },
  };
  return session;
}

test('VirtualWebSocket 队列、等待者、关闭与超时', async () => {
  const ws = new VirtualWebSocket();
  assert.equal(ws.readyState, 1);
  ws.serializeAttachment({ phase: 'x' });
  assert.deepEqual(ws.deserializeAttachment(), { phase: 'x' });
  ws.send('a');
  ws.send(new Uint8Array([1, 2]));
  ws.send(new Uint8Array([3, 4]).buffer);
  assert.equal(await ws.next(100), 'a');
  assert.deepEqual(await ws.next(100), new Uint8Array([1, 2]));
  assert.deepEqual(await ws.next(100), new Uint8Array([3, 4]));
  const waiting = ws.next(1000);
  ws.send('b');
  assert.equal(await waiting, 'b');
  await assert.rejects(ws.next(1), /timed out/);
  const closedWait = ws.next(1000);
  ws.close();
  assert.equal(ws.readyState, 3);
  assert.equal(await closedWait, null);
  assert.equal(await ws.next(100), null);
  ws.send('ignored');
  assert.equal(await ws.next(100), null);
  ws.close();
});

test('driveExec 收集 stdout/stderr、处理 stdin、流控 ack 与错误路径', async () => {
  const ws = new VirtualWebSocket();
  const session = fakeDriverSession(ws);
  ws.send(JSON.stringify({ type: 'status', message: 'ignored' }));
  ws.send('not-json');
  ws.send(JSON.stringify({ type: 'ready' }));
  ws.send(frameBytes(1, 'out-'));
  ws.send(frameBytes(1, ''));
  ws.send(frameBytes(2, 'err'));
  ws.send(frameBytes(1, 'x'.repeat(256 * 1024)));
  ws.send(frameBytes(1, 'tail'));
  ws.send(JSON.stringify({ type: 'exec_result', exitCode: 0, signal: null }));
  const result = await driveExec(ws, session, { timeoutMs: 1000 });
  assert.equal(result.stdout, `out-${'x'.repeat(256 * 1024)}tail`);
  assert.equal(result.stderr, 'err');
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(session.messages.length, 1);
  assert.deepEqual(JSON.parse(session.messages[0] as string), {
    type: 'exec_output_ack', bytes: 256 * 1024 + 4 + 3,
  });

  const ws2 = new VirtualWebSocket();
  const session2 = fakeDriverSession(ws2);
  ws2.send(JSON.stringify({ type: 'ready' }));
  const stdin = 'y'.repeat(70 * 1024);
  const originalHandle = session2.handleClientMessage;
  session2.handleClientMessage = async (message) => {
    await originalHandle(message);
    if (typeof message === 'string' && JSON.parse(message).type === 'exec_eof') {
      ws2.send(frameBytes(1, 'done'));
      ws2.send(JSON.stringify({ type: 'exec_result', exitCode: 7, signal: 'TERM' }));
    }
  };
  const result2 = await driveExec(ws2, session2, { timeoutMs: 1000, stdin });
  assert.equal(result2.stdout, 'done');
  assert.equal(result2.exitCode, 7);
  assert.equal(result2.signal, 'TERM');
  const binaryMessages = session2.messages.filter((message) => message instanceof ArrayBuffer) as ArrayBuffer[];
  assert.equal(binaryMessages.length, 2);
  assert.equal(binaryMessages.reduce((sum, item) => sum + item.byteLength, 0), 70 * 1024);
  assert.deepEqual(JSON.parse(session2.messages.at(-1) as string), { type: 'exec_eof' });

  const errorWs = new VirtualWebSocket();
  const errorSession = fakeDriverSession(errorWs);
  errorWs.send(JSON.stringify({ type: 'ready' }));
  errorWs.send(JSON.stringify({ type: 'error', message: 'auth failed' }));
  await assert.rejects(driveExec(errorWs, errorSession, { timeoutMs: 1000 }), /auth failed/);

  const hostKeyWs = new VirtualWebSocket();
  const hostKeySession = fakeDriverSession(hostKeyWs);
  hostKeyWs.send(JSON.stringify({ type: 'host_key', trusted: false, fingerprint: 'SHA256:abc' }));
  await assert.rejects(driveExec(hostKeyWs, hostKeySession, { timeoutMs: 1000 }), /not trusted/);
  assert.deepEqual(JSON.parse(hostKeySession.messages[0] as string), {
    type: 'host_key_decision', accept: false, fingerprint: 'SHA256:abc',
  });

  const trustedWs = new VirtualWebSocket();
  const trustedSession = fakeDriverSession(trustedWs);
  trustedWs.send(JSON.stringify({ type: 'host_key', trusted: true, fingerprint: 'SHA256:abc' }));
  trustedWs.send(JSON.stringify({ type: 'ready' }));
  trustedWs.send(JSON.stringify({ type: 'exec_result', exitCode: null, signal: null }));
  assert.equal((await driveExec(trustedWs, trustedSession, { timeoutMs: 1000 })).exitCode, null);

  const closedWs = new VirtualWebSocket();
  const closedSession = fakeDriverSession(closedWs);
  closedWs.send(JSON.stringify({ type: 'ready' }));
  closedWs.close();
  await assert.rejects(driveExec(closedWs, closedSession, { timeoutMs: 1000 }), /closed/);

  const timeoutWs = new VirtualWebSocket();
  const timeoutSession = fakeDriverSession(timeoutWs);
  timeoutWs.send(JSON.stringify({ type: 'ready' }));
  await assert.rejects(driveExec(timeoutWs, timeoutSession, { timeoutMs: 1 }), /timed out/);

  const badFrameWs = new VirtualWebSocket();
  const badFrameSession = fakeDriverSession(badFrameWs);
  badFrameWs.send(JSON.stringify({ type: 'ready' }));
  badFrameWs.send(new Uint8Array([9, 1]).buffer);
  await assert.rejects(driveExec(badFrameWs, badFrameSession, { timeoutMs: 1000 }), /Invalid exec output frame/);

  const limitWs = new VirtualWebSocket();
  const limitSession = fakeDriverSession(limitWs);
  limitWs.send(JSON.stringify({ type: 'ready' }));
  limitWs.send(frameBytes(1, 'x'.repeat(2 * 1024 * 1024 + 1)));
  await assert.rejects(driveExec(limitWs, limitSession, { timeoutMs: 1000 }), /exceeds the MCP limit/);

  const stdinLimitWs = new VirtualWebSocket();
  const stdinLimitSession = fakeDriverSession(stdinLimitWs);
  stdinLimitWs.send(JSON.stringify({ type: 'ready' }));
  await assert.rejects(
    driveExec(stdinLimitWs, stdinLimitSession, { timeoutMs: 1000, stdin: 'x'.repeat(512 * 1024 + 1) }),
    /standard input exceeds/,
  );
});

test('driveSftp 完成 ls/read/get/put 操作并处理错误帧与限制', async () => {
  const makeSession = () => {
    const ws = new VirtualWebSocket();
    const session = fakeDriverSession(ws);
    let requestId = '';
    let uploadPath = '';
    let uploadLoaded = 0;
    const originalHandle = session.handleSFTPClientMessage;
    session.handleSFTPClientMessage = async (message) => {
      await originalHandle(message);
      if (typeof message !== 'string') {
        if (uploadLoaded >= 0) {
          uploadLoaded += message.byteLength;
          ws.send(JSON.stringify({ type: 'sftp_upload_progress', requestId, loaded: uploadLoaded }));
        }
        return;
      }
      const frame = JSON.parse(message);
      if (frame.type === 'sftp_init') {
        ws.send(JSON.stringify({ type: 'sftp_ready' }));
      } else if (frame.type === 'sftp_list') {
        requestId = frame.requestId;
        ws.send(JSON.stringify({
          type: 'sftp_list_result', requestId: frame.requestId, path: frame.path, isTruncated: true,
          entries: [{ name: 'a', type: 'file' }],
        }));
      } else if (frame.type === 'sftp_read_text') {
        requestId = frame.requestId;
        ws.send(new TextEncoder().encode('hello ').buffer);
        ws.send(new TextEncoder().encode('world').buffer);
        ws.send(JSON.stringify({ type: 'sftp_read_text_result', requestId: frame.requestId, path: frame.path, size: 11, mtime: 42 }));
      } else if (frame.type === 'sftp_download') {
        requestId = frame.requestId;
        ws.send(JSON.stringify({ type: 'sftp_download_start', requestId: frame.requestId, filename: 'file.bin', size: 3 }));
        ws.send(new Uint8Array([1, 2, 3]).buffer);
        ws.send(JSON.stringify({ type: 'sftp_download_done', requestId: frame.requestId, size: 3 }));
      } else if (frame.type === 'sftp_upload_start') {
        requestId = frame.requestId;
        uploadPath = frame.path;
        uploadLoaded = 0;
        ws.send(JSON.stringify({ type: 'sftp_upload_ready', requestId: frame.requestId, offset: 0 }));
      } else if (frame.type === 'sftp_upload_end') {
        ws.send(JSON.stringify({
          type: 'sftp_upload_complete', requestId: frame.requestId, path: uploadPath, size: uploadLoaded,
        }));
      }
    };
    ws.send(JSON.stringify({ type: 'ready' }));
    return { ws, session };
  };

  const ls = makeSession();
  const lsResult = await driveSftp(ls.ws, ls.session, { type: 'ls', path: '/tmp' }, { timeoutMs: 1000 });
  assert.deepEqual(lsResult, { path: '/tmp', isTruncated: true, entries: [{ name: 'a', type: 'file' }] });
  assert.ok(ls.session.attached());

  const read = makeSession();
  const readResult = await driveSftp(read.ws, read.session, { type: 'read', path: '/a.txt' }, { timeoutMs: 1000 });
  assert.deepEqual(readResult, { path: '/a.txt', size: 11, mtime: 42, content: 'hello world' });

  const get = makeSession();
  const getResult = await driveSftp(get.ws, get.session, { type: 'get', path: '/dir/file.bin' }, { timeoutMs: 1000 });
  assert.deepEqual(getResult, {
    path: '/dir/file.bin', filename: 'file.bin', size: 3, base64: Buffer.from([1, 2, 3]).toString('base64'),
  });

  const put = makeSession();
  const putBytes = new Uint8Array(70 * 1024).fill(7);
  const putResult = await driveSftp(put.ws, put.session, {
    type: 'put', path: '/upload.bin', contentBase64: Buffer.from(putBytes).toString('base64'), overwrite: true,
  }, { timeoutMs: 1000 });
  assert.deepEqual(putResult, { path: '/upload.bin', size: 70 * 1024 });
  const startFrame = JSON.parse(put.session.sftpMessages[1] as string);
  assert.deepEqual(startFrame, {
    type: 'sftp_upload_start', requestId: startFrame.requestId, path: '/upload.bin', size: 70 * 1024, overwrite: true,
  });

  const downloadTooLarge = makeSession();
  const originalHandle = downloadTooLarge.session.handleSFTPClientMessage;
  downloadTooLarge.session.handleSFTPClientMessage = async (message) => {
    if (typeof message === 'string') {
      const frame = JSON.parse(message);
      if (frame.type === 'sftp_download') {
        downloadTooLarge.ws.send(JSON.stringify({
          type: 'sftp_download_start', requestId: frame.requestId, filename: 'big', size: 4 * 1024 * 1024 + 1,
        }));
        return;
      }
    }
    await originalHandle(message);
  };
  await assert.rejects(
    driveSftp(downloadTooLarge.ws, downloadTooLarge.session, { type: 'get', path: '/big' }, { timeoutMs: 1000 }),
    /exceeds the MCP transfer limit/,
  );
  assert.ok(downloadTooLarge.session.sftpMessages.some((message) =>
    typeof message === 'string' && JSON.parse(message).type === 'sftp_download_cancel'));

  for (const [frame, pattern] of [
    [{ type: 'sftp_error', requestId: 'x', message: 'permission denied' }, /permission denied/],
    [{ type: 'sftp_closed' }, /SFTP channel closed/],
    [{ type: 'error', message: 'channel failed' }, /channel failed/],
    [{ type: 'host_key', trusted: false, fingerprint: 'SHA256:zzz' }, /not trusted/],
  ] as const) {
    const failing = makeSession();
    const handle = failing.session.handleSFTPClientMessage;
    failing.session.handleSFTPClientMessage = async (message) => {
      await handle(message);
      if (typeof message === 'string' && JSON.parse(message).type === 'sftp_init') {
        failing.ws.send(JSON.stringify(frame));
      }
    };
    await assert.rejects(
      driveSftp(failing.ws, failing.session, { type: 'ls', path: '.' }, { timeoutMs: 1000 }),
      pattern,
    );
  }

  const closed = makeSession();
  closed.ws.close();
  await assert.rejects(
    driveSftp(closed.ws, closed.session, { type: 'ls', path: '.' }, { timeoutMs: 1000 }),
    /closed/,
  );

  const badPut = makeSession();
  await assert.rejects(
    driveSftp(badPut.ws, badPut.session, {
      type: 'put', path: '/x', contentBase64: '***', overwrite: false,
    }, { timeoutMs: 1000 }),
    /Invalid base64/,
  );
});

// ---- DO /mcp-exec 与 /mcp-sftp 一次性会话入口 ----

function fakeDoState(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  return {
    store,
    storage: {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => { store.set(key, value); },
      delete: async (key: string) => { store.delete(key); },
    },
    getWebSockets: () => [],
    acceptWebSocket: () => undefined,
  };
}

test('DO /mcp-exec 与 /mcp-sftp：校验请求并在虚拟 WebSocket 上驱动一次性会话', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const config = {
    type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'x',
    cols: 120, rows: 40, term: 'xterm-256color', mode: 'exec', command: 'echo hi', timeoutMs: 5000,
  };
  const originalEstablish = ConnectionPipeline.prototype.establish;
  context.after(() => { ConnectionPipeline.prototype.establish = originalEstablish; });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}, method = 'POST') => {
    const state = fakeDoState(headers['x-test-stored'] ? { 'account-id': headers['x-test-stored'] } : {});
    const object = new SSHSessionDO(state, f.env);
    const requestHeaders: Record<string, string> = { 'content-type': 'application/json' };
    if (!('x-no-account' in headers)) requestHeaders['x-account-id'] = 'owner';
    if (!('x-no-host' in headers)) requestHeaders['x-host-id'] = hostA;
    return { object, state, request: new Request(`https://session.internal${path}`, {
      method,
      headers: requestHeaders,
      body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    }) };
  };

  const nonPost = post('/mcp-exec', undefined, {}, 'GET');
  assert.equal((await nonPost.object.fetch(nonPost.request)).status, 405);

  const noAccount = post('/mcp-exec', {}, { 'x-no-account': '1' });
  assert.equal((await noAccount.object.fetch(noAccount.request)).status, 401);

  const mismatch = post('/mcp-exec', {}, { 'x-test-stored': 'other' });
  assert.equal((await mismatch.object.fetch(mismatch.request)).status, 403);

  const invalidJson = post('/mcp-exec', '{');
  assert.equal((await invalidJson.object.fetch(invalidJson.request)).status, 400);

  const invalidConfig = post('/mcp-exec', { config: { type: 'connect' } });
  assert.equal((await invalidConfig.object.fetch(invalidConfig.request)).status, 400);

  const modeMismatch = post('/mcp-exec', { config: { ...config, mode: 'sftp' } });
  assert.equal((await modeMismatch.object.fetch(modeMismatch.request)).status, 400);

  const invalidOperation = post('/mcp-sftp', { config: { ...config, mode: 'sftp', command: undefined } });
  assert.equal((await invalidOperation.object.fetch(invalidOperation.request)).status, 400);
  const invalidPut = post('/mcp-sftp', {
    config: { ...config, mode: 'sftp', command: undefined },
    operation: { type: 'put', path: '/x', contentBase64: 'AA==', overwrite: 'yes' },
  });
  assert.equal((await invalidPut.object.fetch(invalidPut.request)).status, 400);

  ConnectionPipeline.prototype.establish = async function (this: any, ws: any, cfg: any) {
    const messages: Array<string | ArrayBuffer> = [];
    const fake = {
      async handleClientMessage(message: string | ArrayBuffer) {
        messages.push(message);
        if (typeof message === 'string' && JSON.parse(message).type === 'exec_eof') {
          ws.send(new Uint8Array([1, ...new TextEncoder().encode('ok')]).buffer);
          ws.send(JSON.stringify({ type: 'exec_result', exitCode: 0, signal: null }));
        }
      },
      async handleSFTPClientMessage(message: string | ArrayBuffer) {
        if (typeof message !== 'string') return;
        const frame = JSON.parse(message);
        if (frame.type === 'sftp_init') ws.send(JSON.stringify({ type: 'sftp_ready' }));
        if (frame.type === 'sftp_list') {
          ws.send(JSON.stringify({
            type: 'sftp_list_result', requestId: frame.requestId, path: frame.path, isTruncated: false, entries: [],
          }));
        }
      },
      attachSFTPWebSocket() {},
      close() { ws.close(); },
      messages,
    };
    this.host.sessions.set(ws, fake);
    ws.send(JSON.stringify({ type: 'ready' }));
    if (cfg.mode === 'exec' && !cfg.stdin) {
      ws.send(new Uint8Array([1, ...new TextEncoder().encode('ok')]).buffer);
      ws.send(JSON.stringify({ type: 'exec_result', exitCode: 0, signal: null }));
    }
  };

  const execOk = post('/mcp-exec', { config, stdin: 'in' });
  const execResponse = await execOk.object.fetch(execOk.request);
  assert.equal(execResponse.status, 200);
  assert.deepEqual(await execResponse.json(), { stdout: 'ok', stderr: '', exitCode: 0, signal: null });
  assert.equal(execOk.state.store.has('account-id'), false);

  const execNoStdin = post('/mcp-exec', { config: { ...config, stdin: undefined } }, { 'x-test-stored': 'owner' });
  const execNoStdinResponse = await execNoStdin.object.fetch(execNoStdin.request);
  assert.equal(execNoStdinResponse.status, 200);
  assert.equal(execNoStdin.state.store.get('account-id'), 'owner');

  const sftpConfig = { ...config, mode: 'sftp' };
  delete (sftpConfig as any).command;
  const sftpOk = post('/mcp-sftp', { config: sftpConfig, operation: { type: 'ls', path: '/tmp' } });
  const sftpResponse = await sftpOk.object.fetch(sftpOk.request);
  assert.equal(sftpResponse.status, 200);
  assert.deepEqual(await sftpResponse.json(), { path: '/tmp', isTruncated: false, entries: [] });

  ConnectionPipeline.prototype.establish = async () => { throw new Error('TCP connect failed'); };
  const failed = post('/mcp-exec', { config });
  const failedResponse = await failed.object.fetch(failed.request);
  assert.equal(failedResponse.status, 502);
  assert.deepEqual(await failedResponse.json(), { error: 'TCP connect failed' });
});

test('Remote MCP 端点按 IP 维度限流：超限返回 429 + Retry-After，其它 IP 不受影响', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: base });
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await f.create(['read'], null, 'MCP IP Agent');
  const ip = '203.0.113.70';
  // 预填 IP 额度到上限：模拟同一来源 IP 在窗口内已用满 MCP 配额。
  for (let i = 0; i < RATE_LIMIT_RULES.mcp.limit; i++) {
    await consumeRateLimit(f.env, RATE_LIMIT_RULES.mcp, 'ip', ip, base);
  }
  const limited = await f.callMcp({ jsonrpc: '2.0', id: 1, method: 'initialize' }, {
    token: token.token, headers: { 'CF-Connecting-IP': ip },
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) >= 1);
  assert.equal(limited.headers.get('Cache-Control'), 'no-store');
  const body = await limited.json();
  assert.equal(body.error.code, -32000);
  assert.equal(body.result, undefined);
  // 不同 IP 使用独立额度，不受影响。
  const other = await f.callMcp({ jsonrpc: '2.0', id: 2, method: 'initialize' }, {
    token: token.token, headers: { 'CF-Connecting-IP': '203.0.113.71' },
  });
  assert.equal(other.status, 200);
});

test('Remote MCP 端点鉴权后按账号维度限流：超限 429 + Retry-After，窗口重置后放行', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: base });
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await f.create(['read'], null, 'MCP Account Agent');
  const ip = '203.0.113.72';
  // 预填账号额度到上限：模拟同一账号（单管理员工作区）在窗口内已用满 MCP 配额。
  for (let i = 0; i < RATE_LIMIT_RULES.mcpToken.limit; i++) {
    await consumeRateLimit(f.env, RATE_LIMIT_RULES.mcpToken, 'account', 'owner', base);
  }
  const limited = await f.callMcp({ jsonrpc: '2.0', id: 1, method: 'initialize' }, {
    token: token.token, headers: { 'CF-Connecting-IP': ip },
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) >= 1);
  const body = await limited.json();
  assert.equal(body.error.code, -32000);
  assert.match(body.error.message, /频繁/);
  // 窗口重置后放行：同账号新窗口重新计数，initialize 正常返回。
  context.mock.timers.setTime(base + RATE_LIMIT_RULES.mcpToken.windowMs);
  const reset = await f.callMcp({ jsonrpc: '2.0', id: 2, method: 'initialize' }, {
    token: token.token, headers: { 'CF-Connecting-IP': '203.0.113.73' },
  });
  assert.equal(reset.status, 200);
  assert.equal((await reset.json()).result.serverInfo.name, 'edgessh');
});

// ---- C3：Streamable HTTP 传输协商、协议版本与 OAuth 发现元数据 ----

test('Remote MCP Streamable HTTP：Accept 协商 JSON/SSE、406、GET/DELETE 405 与协议版本', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await f.create(['read'], null, 'Stream Agent');

  // JSON 默认（无 Accept）保持现有行为。
  const jsonDefault = await f.callMcp(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { token: token.token },
  );
  assert.equal(jsonDefault.status, 200);
  assert.match(jsonDefault.headers.get('Content-Type') ?? '', /^application\/json/);
  assert.equal(jsonDefault.headers.get('MCP-Protocol-Version'), '2025-03-26');
  assert.equal((await jsonDefault.json() as any).result.protocolVersion, '2025-03-26');

  // Accept: text/event-stream 时返回 SSE（单条 message 事件，data 可解析）。
  const sse = await f.callMcp(
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { token: token.token, headers: { Accept: 'text/event-stream' } },
  );
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get('Content-Type') ?? '', /^text\/event-stream/);
  assert.equal(sse.headers.get('MCP-Protocol-Version'), '2025-06-18');
  const sseText = await sse.text();
  const sseEvent = sseText.match(/^event: message\ndata: (.+)\n\n$/m);
  assert.ok(sseEvent, 'SSE 格式应为 event: message + data');
  assert.deepEqual(JSON.parse(sseEvent![1]!), { jsonrpc: '2.0', id: 2, result: {} });

  // Accept 同时含 SSE 与 JSON，q 相同时 SSE 优先；JSON 权重更高时 JSON 优先。
  const ssePreferred = await f.callMcp({ jsonrpc: '2.0', id: 3, method: 'ping' }, {
    token: token.token, headers: { Accept: 'application/json, text/event-stream' },
  });
  assert.match(ssePreferred.headers.get('Content-Type') ?? '', /^text\/event-stream/);
  const jsonPreferred = await f.callMcp({ jsonrpc: '2.0', id: 4, method: 'ping' }, {
    token: token.token, headers: { Accept: 'application/json;q=1, text/event-stream;q=0.5' },
  });
  assert.match(jsonPreferred.headers.get('Content-Type') ?? '', /^application\/json/);

  // Accept 只含不支持的媒体类型 → 406。
  const notAcceptable = await f.callMcp({ jsonrpc: '2.0', id: 5, method: 'ping' }, {
    token: token.token, headers: { Accept: 'text/plain' },
  });
  assert.equal(notAcceptable.status, 406);
  assert.equal((await notAcceptable.json() as any).error.code, -32600);

  // 通知在 SSE 模式下仍返回 202 空响应体（Streamable HTTP 约定与 Accept 无关）。
  const notificationSse = await f.callMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, {
    token: token.token, headers: { Accept: 'text/event-stream' },
  });
  assert.equal(notificationSse.status, 202);
  assert.equal(await notificationSse.text(), '');

  // MCP-Protocol-Version 请求头：合法值回显，非法值返回 400。
  const versionOk = await f.callMcp({ jsonrpc: '2.0', id: 6, method: 'ping' }, {
    token: token.token, headers: { 'MCP-Protocol-Version': '2024-11-05' },
  });
  assert.equal(versionOk.status, 200);
  assert.equal(versionOk.headers.get('MCP-Protocol-Version'), '2024-11-05');
  const versionBad = await f.callMcp({ jsonrpc: '2.0', id: 7, method: 'ping' }, {
    token: token.token, headers: { 'MCP-Protocol-Version': '2099-01-01' },
  });
  assert.equal(versionBad.status, 400);
  assert.equal((await versionBad.json() as any).error.code, -32600);

  // GET / DELETE 明确 405（GET 无服务端主动推送，DELETE 无状态会话）。
  const getMethod = await f.callMcp(undefined, { token: token.token, method: 'GET' });
  assert.equal(getMethod.status, 405);
  assert.equal(getMethod.headers.get('Allow'), 'POST');
  const deleteMethod = await f.callMcp(undefined, { token: token.token, method: 'DELETE' });
  assert.equal(deleteMethod.status, 405);
  assert.equal(deleteMethod.headers.get('Allow'), 'POST');
});

test('Remote MCP 401 带 WWW-Authenticate 与 resource_metadata 发现地址', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const noToken = await f.callMcp({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.equal(noToken.status, 401);
  const header = noToken.headers.get('WWW-Authenticate') ?? '';
  assert.match(header, /^Bearer /);
  assert.match(header, /realm="edgessh-mcp"/);
  // APP_ORIGIN = origin，resource_metadata 指向公开发现元数据。
  assert.match(header, /resource_metadata="https:\/\/ssh\.example\.com\/\.well-known\/oauth-protected-resource"/);
});

test('GET /.well-known/oauth-protected-resource 返回 RFC 9728 元数据且与真实鉴权一致', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const root = await worker.fetch(new Request(`${origin}/.well-known/oauth-protected-resource`), f.env);
  assert.equal(root.status, 200);
  assert.match(root.headers.get('Content-Type') ?? '', /^application\/json/);
  assert.equal(root.headers.get('Cache-Control'), 'no-store');
  const metadata = await root.json() as any;
  assert.equal(metadata.resource, `${origin}/mcp`);
  assert.equal(metadata.resource_name, 'EdgeSSH Remote MCP');
  assert.deepEqual(metadata.authorization_servers, [], 'EdgeSSH 不提供 MCP OAuth 授权服务器，不得编造');
  assert.deepEqual(metadata.bearer_methods_supported, ['header']);
  assert.deepEqual(metadata.scopes_supported, ['read', 'connect', 'exec', 'sftp', 'credentials', 'manage']);

  // path-specific 变体同样可用。
  const variant = await worker.fetch(new Request(`${origin}/.well-known/oauth-protected-resource/mcp`), f.env);
  assert.equal(variant.status, 200);
  assert.equal((await variant.json() as any).resource, `${origin}/mcp`);

  // 非 GET 明确 405；未配置 APP_ORIGIN 时回退请求 origin。
  const noOriginEnv = { ...f.env, APP_ORIGIN: undefined } as unknown as Env;
  const fallback = await worker.fetch(
    new Request('https://ssh.example.com/.well-known/oauth-protected-resource'), noOriginEnv,
  );
  assert.equal((await fallback.json() as any).resource, 'https://ssh.example.com/mcp');
  const post = await worker.fetch(new Request(`${origin}/.well-known/oauth-protected-resource`, {
    method: 'POST',
  }), f.env);
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('Allow'), 'GET, HEAD');
});

// ---- C3：snippets / keychain 只读工具 ----

test('Remote MCP snippets 只读工具：分页、读取、截断、权限与不初始化默认库', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await f.create(['read'], null, 'Snippet Reader');

  const list = await f.callTool(token.token, 'snippets', {});
  assert.equal(list.response.status, 200);
  const listPayload = JSON.parse(list.result.content[0].text);
  assert.equal(listPayload.snippets.length, 0);
  assert.equal(listPayload.total, 0);
  // 不初始化默认片段库：读取后 snippets 表仍为空。
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM snippets').get()!.count, 0);

  const idA = await f.insertSnippet('重启服务', { command: 'systemctl restart nginx' });
  const longCommand = `echo ${'x'.repeat(20 * 1024)}`;
  const idB = await f.insertSnippet('长命令', { command: longCommand });
  const idC = await f.insertSnippet('批量脚本', { runbook: 'steps:\n  - run: echo hi\n' });
  await f.insertSnippet('另一个', { command: 'pwd' });

  const full = JSON.parse((await f.callTool(token.token, 'snippets', {})).result.content[0].text);
  assert.equal(full.total, 4);
  assert.equal(full.snippets.length, 4);
  const summary = full.snippets.find((item: any) => item.id === idC);
  assert.equal(summary.hasCommand, false);
  assert.equal(summary.hasRunbook, true);

  const paged = JSON.parse((await f.callTool(token.token, 'snippets', { limit: 2, offset: 0 })).result.content[0].text);
  assert.equal(paged.snippets.length, 2);
  assert.equal(paged.hasMore, true);
  assert.equal(paged.nextOffset, 2);

  const detail = JSON.parse((await f.callTool(token.token, 'snippets', { id: idA })).result.content[0].text);
  assert.equal(detail.snippet.name, '重启服务');
  assert.equal(detail.snippet.command, 'systemctl restart nginx');
  assert.equal(detail.truncated, false);

  // 内容超限截断并显式标记，不返回完整内容。
  const truncated = JSON.parse((await f.callTool(token.token, 'snippets', { id: idB })).result.content[0].text);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.commandTruncated, true);
  assert.equal(truncated.commandOriginalBytes, 20 * 1024 + 5);
  assert.ok(truncated.snippet.command.length < 20 * 1024);

  const runbook = JSON.parse((await f.callTool(token.token, 'snippets', { id: idC })).result.content[0].text);
  assert.equal(runbook.snippet.runbook, 'steps:\n  - run: echo hi\n');

  const missing = await f.callTool(token.token, 'snippets', { id: '99999999-9999-4999-8999-999999999999' });
  assert.equal(missing.response.status, 404);

  // 参数校验：带 id 时不允许 limit/offset。
  const badParams = await f.callTool(token.token, 'snippets', { id: idA, limit: 10 });
  assert.equal(badParams.body.error.code, -32602);
  // 只读：不写片段相关 D1。
  assert.deepEqual(applicationWrites(f.writes).filter((sql) => /snippet/i.test(sql)), []);
});

test('Remote MCP keychain 只读工具：元数据概览、截断与永不返回私钥/口令', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const token = await f.create(['read'], null, 'Keychain Reader');

  const empty = JSON.parse((await f.callTool(token.token, 'keychain', {})).result.content[0].text);
  assert.equal(empty.keys.length, 0);
  assert.equal(empty.total, 0);

  const privateKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET-MATERIAL\n-----END OPENSSH PRIVATE KEY-----';
  const idA = await f.insertKeychain({
    name: '生产密钥', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEdgeSSHTestOnly', fingerprint: 'SHA256:A'.repeat(43),
  });
  const idB = await f.insertKeychain({
    name: '证书密钥', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOther',
    fingerprint: 'SHA256:B'.repeat(43), privateKey, passphrase: 'jump-secret',
    certificate: 'ssh-ed25519-cert-v01@openssh.com AAACert',
  });

  const list = JSON.parse((await f.callTool(token.token, 'keychain', {})).result.content[0].text);
  assert.equal(list.total, 2);
  const serialized = JSON.stringify(list);
  assert.equal(serialized.includes('SECRET-MATERIAL'), false);
  assert.equal(serialized.includes(privateKey), false);
  assert.equal(serialized.includes('passphrase'), false);
  const keyB = list.keys.find((item: any) => item.id === idB);
  assert.equal(keyB.hasCertificate, true);

  const detail = JSON.parse((await f.callTool(token.token, 'keychain', { keyId: idB })).result.content[0].text);
  assert.equal(detail.key.name, '证书密钥');
  assert.equal(detail.key.hasCertificate, true);
  assert.match(detail.key.certificate, /^ssh-ed25519-cert/);
  assert.equal(detail.key.privateKey, undefined);
  assert.equal(detail.key.passphrase, undefined);
  assert.equal(JSON.stringify(detail).includes('SECRET-MATERIAL'), false);

  // 公钥超限截断。
  const bigKey = await f.insertKeychain({
    name: '大公钥', publicKey: `ssh-ed25519 ${'A'.repeat(6 * 1024)}`, fingerprint: 'SHA256:C'.repeat(43),
  });
  const truncated = JSON.parse((await f.callTool(token.token, 'keychain', { keyId: bigKey })).result.content[0].text);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.publicKeyTruncated, true);
  assert.ok(truncated.key.publicKey.length < 6 * 1024);

  const missing = await f.callTool(token.token, 'keychain', { keyId: '99999999-9999-4999-8999-999999999999' });
  assert.equal(missing.response.status, 404);

  // 只读：不写密钥链 D1。
  assert.deepEqual(applicationWrites(f.writes).filter((sql) => /keychain/i.test(sql)), []);
});

// ---- D6：alert_channels / folder_exports / forward_rules 只读工具 ----

async function connectOnlyToken(f: ReturnType<typeof fixture>, name: string) {
  const token = await f.create(['connect'], null, name);
  f.sqlite.prepare('UPDATE cli_tokens SET actions = ? WHERE id = ?').run(JSON.stringify(['connect']), token.id);
  return token;
}

test('Remote MCP alert_channels 只读工具：列表/单条/路由、掩码不泄露明文与 read 权限', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const manage = await f.create(['manage'], null, 'Alert Admin');
  const createChannel = async (body: Record<string, unknown>) => {
    const response = await f.callMcp(undefined, {
      token: manage.token, method: 'POST', path: '/api/alert-channels',
      headers: { Origin: origin }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 201);
    return (await response.json() as any).channel;
  };
  const channelA = await createChannel({
    name: 'Ops Slack', type: 'slack', url: 'https://hooks.slack.com/services/T111/B222/SUPERSECRETPATH',
    events: ['host_offline'],
  });
  const channelB = await createChannel({
    name: 'Generic Hook', type: 'generic', url: 'https://alerts.example.com/hook/TOP-SECRET-TOKEN',
    token: 'hook-secret-token', events: ['host_recovered'],
  });
  const reader = await f.create(['read'], null, 'Alert Reader');

  const list = await f.callTool(reader.token, 'alert_channels', {});
  assert.equal(list.response.status, 200);
  const listText = list.result.content[0].text as string;
  const listPayload = JSON.parse(listText);
  assert.equal(listPayload.channels.length, 2);
  assert.equal(listPayload.limit, 10);
  assert.ok(listPayload.events.includes('host_offline'));
  assert.ok(listPayload.types.includes('slack'));
  const viewA = listPayload.channels.find((item: any) => item.id === channelA.id);
  const viewB = listPayload.channels.find((item: any) => item.id === channelB.id);
  assert.equal(new URL(viewA.maskedUrl).host, 'hooks.slack.com');
  assert.equal(new URL(viewB.maskedUrl).host, 'alerts.example.com');
  assert.equal(viewA.hasToken, false);
  assert.equal(viewB.hasToken, true);
  // 渠道视图不含明文 URL/令牌，也不含可能携带密钥的路径片段。
  assert.equal(viewA.url, undefined);
  assert.equal(viewA.token, undefined);
  for (const secret of ['SUPERSECRETPATH', 'TOP-SECRET-TOKEN', 'hook-secret-token']) {
    assert.equal(listText.includes(secret), false);
  }

  const single = await f.callTool(reader.token, 'alert_channels', { id: channelA.id });
  assert.equal(single.response.status, 200);
  const singlePayload = JSON.parse(single.result.content[0].text);
  assert.equal(singlePayload.channel.id, channelA.id);
  assert.equal(singlePayload.channel.maskedUrl, viewA.maskedUrl);
  assert.equal(JSON.stringify(singlePayload).includes('SUPERSECRETPATH'), false);

  const routes = await f.callTool(reader.token, 'alert_channels', { routes: true });
  assert.equal(routes.response.status, 200);
  const routesPayload = JSON.parse(routes.result.content[0].text);
  assert.ok(routesPayload.events.includes('host_recovered'));
  assert.ok(routesPayload.routes.host_offline.includes(channelA.id));
  assert.ok(routesPayload.routes.host_recovered.includes(channelB.id));

  const missing = await f.callTool(reader.token, 'alert_channels', { id: '99999999-9999-4999-8999-999999999999' });
  assert.equal(missing.response.status, 404);
  assert.equal(missing.body.error.code, -32004);

  const both = await f.callTool(reader.token, 'alert_channels', { id: channelA.id, routes: true });
  assert.equal(both.body.error.code, -32602);
  const badId = await f.callTool(reader.token, 'alert_channels', { id: 'not-a-uuid' });
  assert.equal(badId.body.error.code, -32602);

  // 只含 connect 的令牌缺少 read 动作，被 MCP 拒绝。
  const connectOnly = await connectOnlyToken(f, 'Connect Only');
  const denied = await f.callTool(connectOnly.token, 'alert_channels', {});
  assert.equal(denied.response.status, 403);
  assert.equal(denied.body.error.code, -32003);
});

test('Remote MCP folder_exports 只读工具：列表/过滤/截断/单条与主机范围', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const now = Date.now();
  const idA = f.insertFolderExport({
    hostId: hostA, status: 'ready', sizeBytes: 1234, fileCount: 5, processedFiles: 3, createdAt: now - 3000,
  });
  const idB = f.insertFolderExport({
    hostId: hostB, status: 'running', processedBytes: 512, fileCount: 10, processedFiles: 2, createdAt: now - 2000,
  });
  const idC = f.insertFolderExport({
    hostId: hostA, status: 'failed', error: 'boom', createdAt: now - 1000,
  });
  const otherAccount = f.insertFolderExport({
    accountId: 'someone-else', hostId: hostA, status: 'ready', createdAt: now - 500,
  });
  const all = await f.create(['read'], null, 'Export Reader');
  const scoped = await f.create(['read'], [hostA], 'Scoped Export Reader');

  const list = await f.callTool(all.token, 'folder_exports', {});
  assert.equal(list.response.status, 200);
  const listPayload = JSON.parse(list.result.content[0].text);
  assert.equal(listPayload.total, 3);
  assert.deepEqual(listPayload.exports.map((item: any) => item.id), [idC, idB, idA]);
  assert.equal(listPayload.exports.some((item: any) => item.id === otherAccount), false);
  // 仅任务元数据/进度，不含下载内容或存储对象键。
  assert.equal(listPayload.exports[0].objectKey, undefined);
  assert.equal(listPayload.exports[0].content, undefined);

  const limited = JSON.parse((await f.callTool(all.token, 'folder_exports', { limit: 2 })).result.content[0].text);
  assert.equal(limited.exports.length, 2);
  assert.equal(limited.total, 3);
  assert.equal(limited.limit, 2);
  assert.equal(limited.hasMore, true);

  const filtered = JSON.parse((await f.callTool(all.token, 'folder_exports', { hostId: hostA })).result.content[0].text);
  assert.equal(filtered.total, 2);
  assert.deepEqual(filtered.exports.map((item: any) => item.id), [idC, idA]);

  // 受限令牌：列表按主机范围过滤，范围外 hostId/单条返回 403。
  const scopedList = JSON.parse((await f.callTool(scoped.token, 'folder_exports', {})).result.content[0].text);
  assert.equal(scopedList.total, 2);
  assert.deepEqual(scopedList.exports.map((item: any) => item.id), [idC, idA]);
  const outOfScopeHost = await f.callTool(scoped.token, 'folder_exports', { hostId: hostB });
  assert.equal(outOfScopeHost.response.status, 403);
  const outOfScopeDetail = await f.callTool(scoped.token, 'folder_exports', { id: idB });
  assert.equal(outOfScopeDetail.response.status, 403);

  const detail = await f.callTool(scoped.token, 'folder_exports', { id: idA });
  assert.equal(detail.response.status, 200);
  const detailPayload = JSON.parse(detail.result.content[0].text);
  assert.equal(detailPayload.export.id, idA);
  assert.equal(detailPayload.export.status, 'ready');
  assert.equal(detailPayload.export.processedFiles, 3);

  const missing = await f.callTool(all.token, 'folder_exports', { id: '99999999-9999-4999-8999-999999999999' });
  assert.equal(missing.response.status, 404);
  assert.equal(missing.body.error.code, -32004);
  const crossAccount = await f.callTool(all.token, 'folder_exports', { id: otherAccount });
  assert.equal(crossAccount.response.status, 404);

  const badParams = await f.callTool(all.token, 'folder_exports', { id: idA, limit: 5 });
  assert.equal(badParams.body.error.code, -32602);
  const badLimit = await f.callTool(all.token, 'folder_exports', { limit: 51 });
  assert.equal(badLimit.body.error.code, -32602);
  const badId = await f.callTool(all.token, 'folder_exports', { id: 'not-a-uuid' });
  assert.equal(badId.body.error.code, -32602);

  const connectOnly = await connectOnlyToken(f, 'Export Connect Only');
  const denied = await f.callTool(connectOnly.token, 'folder_exports', {});
  assert.equal(denied.response.status, 403);
  assert.equal(denied.body.error.code, -32003);
});

test('Remote MCP forward_rules 只读工具与 REST 只读放宽：主机过滤、仅元数据与写操作仍 manage', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await f.insertHost(hostA, hostAConfig);
  await f.insertHost(hostB, hostBConfig);
  const writer = await f.create(['read', 'connect'], null, 'Rule Writer');
  const createRule = async (body: Record<string, unknown>) => {
    const response = await f.callTool(writer.token, 'forward', body);
    assert.equal(response.response.status, 200);
    return JSON.parse(response.result.content[0].text).rule;
  };
  const ruleA1 = await createRule({ hostId: hostA, port: 8080, name: 'Web A1', mode: 'trusted' });
  const ruleA2 = await createRule({ hostId: hostA, port: 8081, name: 'Web A2' });
  const ruleB = await createRule({ hostId: hostB, port: 9090, name: 'Web B' });

  const scoped = await f.create(['read'], [hostA], 'Rule Reader');
  const all = await f.create(['read'], null, 'Rule All');

  const list = await f.callTool(scoped.token, 'forward_rules', {});
  assert.equal(list.response.status, 200);
  const listText = list.result.content[0].text as string;
  const listPayload = JSON.parse(listText);
  assert.equal(listPayload.total, 2);
  assert.deepEqual(listPayload.rules.map((rule: any) => rule.id).sort(), [ruleA1.id, ruleA2.id].sort());
  for (const rule of listPayload.rules) {
    assert.deepEqual(Object.keys(rule).sort(), ['hostId', 'id', 'mode', 'name', 'port', 'updatedAt']);
    assert.equal(rule.hostId, hostA);
    assert.equal(rule.password, undefined);
    assert.equal(rule.privateKey, undefined);
  }
  assert.equal(listText.includes('password'), false);

  const filtered = JSON.parse((await f.callTool(scoped.token, 'forward_rules', { hostId: hostA })).result.content[0].text);
  assert.equal(filtered.total, 2);
  const outOfScopeHost = await f.callTool(scoped.token, 'forward_rules', { hostId: hostB });
  assert.equal(outOfScopeHost.response.status, 403);
  const allList = JSON.parse((await f.callTool(all.token, 'forward_rules', {})).result.content[0].text);
  assert.equal(allList.total, 3);
  assert.ok(allList.rules.some((rule: any) => rule.id === ruleB.id));
  const badHost = await f.callTool(all.token, 'forward_rules', { hostId: 'not-a-uuid' });
  assert.equal(badHost.body.error.code, -32602);

  const connectOnly = await connectOnlyToken(f, 'Rule Connect Only');
  const denied = await f.callTool(connectOnly.token, 'forward_rules', {});
  assert.equal(denied.response.status, 403);
  assert.equal(denied.body.error.code, -32003);

  // REST GET /api/forward-rules 放宽为 read：只读/exec 令牌 200，写操作仍 403。
  const execToken = await f.create(['exec'], [hostA], 'Rule Exec');
  const restRead = await f.callMcp(undefined, { token: scoped.token, method: 'GET', path: '/api/forward-rules' });
  assert.equal(restRead.status, 200);
  const restBody = await restRead.json() as any;
  // REST 列表路由本身不做令牌主机范围过滤（沿用既有路由行为）；MCP 工具层负责按 hostIds 过滤。
  assert.equal(restBody.rules.length, 3);
  assert.equal((await f.callMcp(undefined, { token: execToken.token, method: 'GET', path: '/api/forward-rules' })).status, 200);
  const writeRequest = (method: string, path: string, body?: unknown) => f.callMcp(undefined, {
    token: scoped.token, method, path, headers: { Origin: origin },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal((await writeRequest('POST', '/api/forward-rules', { name: 'x', hostId: hostA, port: 80, mode: 'isolated' })).status, 403);
  assert.equal((await writeRequest('PUT', `/api/forward-rules/${ruleA1.id}`, { name: 'y', hostId: hostA, port: 81, mode: 'isolated' })).status, 403);
  assert.equal((await writeRequest('DELETE', `/api/forward-rules/${ruleA1.id}`)).status, 403);
  assert.equal((await writeRequest('POST', '/api/forward-rules/import', { rules: [] })).status, 403);
});
