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
  mcpRoute, worker, createCliToken, encryptHost, decryptHost, recordAudit,
  driveExec, driveSftp, VirtualWebSocket, SSHSessionDO, ConnectionPipeline,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const hostA = '11111111-1111-4111-8111-111111111111';
const hostB = '22222222-2222-4222-8222-222222222222';
const unknownHost = '33333333-3333-4333-8333-333333333333';
const encryptionKey = Buffer.alloc(32, 9).toString('base64');
const migrationNames = [
  '0001_accounts.sql', '0002_workspace_state.sql', '0003_snippets.sql', '0004_forward_rules.sql',
  '0005_keychain.sql', '0006_security_audit.sql', '0007_access_admin.sql', '0008_cli_auth_codes.sql',
  '0009_cli_tokens.sql', '0010_host_metadata.sql', '0011_rate_limits.sql', '0012_audit_retention.sql',
  '0013_cli_token_last_used.sql', '0014_revoked_sessions.sql', '0015_audit_source.sql',
  '0016_metadata_index.sql', '0017_step_up_uses.sql', '0020_audit_chain_and_recordings.sql',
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

interface SessionCall {
  path: string;
  headers: Record<string, string>;
  body: any;
}

function fixture() {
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
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const insertHost = async (id: string, payload: Record<string, unknown>, accountId = 'owner') => {
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, accountId, await encryptHost(payload, encryptionKey, accountId, id), Date.now());
  };
  const sessionCalls: SessionCall[] = [];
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
      headers?: Record<string, string>;
    } = {},
  ) => {
    const headers: Record<string, string> = {
      'Content-Type': options.contentType ?? 'application/json', ...(options.headers ?? {}),
    };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    return await worker.fetch(new Request(`${origin}/mcp`, {
      method: options.method ?? 'POST',
      headers,
      body: options.rawBody ?? (payload === undefined ? undefined : JSON.stringify(payload)),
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
    sqlite, env, insertHost, sessionCalls, setSessionHandler: (handler: typeof sessionHandler) => { sessionHandler = handler; },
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
  assert.deepEqual(tools.map((tool) => tool.name).sort(),
    ['exec', 'forward', 'get', 'hosts', 'ls', 'put', 'read', 'session']);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0);
    assert.ok(tool.inputSchema.properties && typeof tool.inputSchema.properties === 'object');
  }
  const execSchema = tools.find((tool) => tool.name === 'exec');
  assert.deepEqual(execSchema.inputSchema.required, ['hostId', 'command']);
  assert.equal(execSchema.inputSchema.properties.timeoutMs.maximum, 600_000);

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
