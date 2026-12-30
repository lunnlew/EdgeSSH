import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';
import {
  HOST_CSV_MAX_ROWS, hostCsvIdentityKey, parseHostCsv,
} from '../src/shared/host-csv.ts';

const bundle = await build({
  stdin: {
    contents: `export { hostsRoute } from './src/accounts/hosts.ts';
      export { encryptHost, decryptHost } from './src/accounts/crypto.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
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
const { hostsRoute, encryptHost, decryptHost } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const encryptionKey = Buffer.alloc(32, 13).toString('base64');

interface BackgroundContext { waitUntil(promise: Promise<unknown>): void }
function backgroundContext(): BackgroundContext {
  return { waitUntil() { /* 导入路径不产生后台任务。 */ } };
}

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_accounts.sql', '0005_keychain.sql', '0006_security_audit.sql', '0010_host_metadata.sql', '0015_audit_source.sql', '0016_metadata_index.sql', '0020_audit_chain_and_recordings.sql']) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  const prepare = (sql: string) => {
    let params: unknown[] = [];
    const query = sqlite.prepare(sql);
    const statement: any = {
      bind(...values: unknown[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const env = { ENCRYPTION_KEY: encryptionKey, DB: { prepare } } as unknown as Env;
  const importCsv = (csv: string) => hostsRoute(
    new Request('https://example.com/api/hosts/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ csv }),
    }),
    env, 'owner', '/api/hosts/import', undefined, backgroundContext(),
  );
  const listHosts = async () => (await hostsRoute(
    new Request('https://example.com/api/hosts', { method: 'GET' }),
    env, 'owner', '/api/hosts', undefined, backgroundContext(),
  )).json() as Promise<{ hosts: Array<Record<string, unknown>> }>;
  const auditRows = () => sqlite.prepare('SELECT action, target_type, target_id, source FROM audit_log ORDER BY created_at').all() as Array<Record<string, unknown>>;
  const hostRows = () => sqlite.prepare('SELECT id, encrypted_payload, updated_at FROM hosts ORDER BY updated_at').all() as Array<{ id: string; encrypted_payload: string }>;
  return { sqlite, env, importCsv, listHosts, auditRows, hostRows };
}

function basePayload(host: string, port = 22, username = 'root'): Record<string, unknown> {
  return {
    name: host, group: '测试', host, port, username, authMethod: 'password',
    password: 'saved-password', initialCommand: '', termType: 'xterm-256color',
    encoding: 'utf-8', fingerprint: '', location: null, locationCheckedAt: 0,
    sessionPlacement: 'auto', system: null,
  };
}

const VALID_CSV = [
  'name,host,port,username,group,tags',
  'Tokyo VPS,203.0.113.10,22,deploy,生产环境,"prod,web"',
  'NAS,10.0.0.5,2200,admin,内部网络,nas',
].join('\n');

test('CSV 解析：必需列缺失 / 凭据列 / 中文别名 / 引号与空行', () => {
  const missing = parseHostCsv('name,host,port\nweb,1.2.3.4,22\n');
  assert.deepEqual(missing.headerErrors, ['缺少必需列：username。']);
  assert.equal(missing.rows.length, 0);

  const credential = parseHostCsv('name,host,port,username,password\nweb,1.2.3.4,22,root,secret\n');
  assert.deepEqual(credential.headerErrors, ['不允许包含凭据列：password。']);
  assert.equal(credential.rows.length, 0);

  const empty = parseHostCsv('\n  \n');
  assert.deepEqual(empty.headerErrors, ['文件为空，缺少表头。']);

  // 原型链键名不能伪装成已知列。
  const protoKey = parseHostCsv('constructor,host,port,username\nx,1.2.3.4,22,root\n');
  assert.deepEqual(protoKey.headerErrors, ['缺少必需列：name。']);
  assert.equal(protoKey.rows.length, 0);

  const chinese = parseHostCsv('名称,地址,端口,用户,分组,标签\n"东京,VPS","203.0.113.10","22","deploy","生产环境","prod, web"\n');
  assert.equal(chinese.headerErrors.length, 0);
  assert.equal(chinese.rows.length, 1);
  assert.deepEqual(chinese.rows[0], {
    line: 2, name: '东京,VPS', host: '203.0.113.10', port: '22', username: 'deploy', group: '生产环境', tags: 'prod, web',
  });

  const crlfBom = parseHostCsv('\uFEFFname,host,port,username\r\nA,1.2.3.4,22,root\r\n\r\nB,5.6.7.8,22,root\r\n');
  assert.equal(crlfBom.headerErrors.length, 0);
  assert.equal(crlfBom.rows.length, 2);
  assert.equal(crlfBom.rows[0].line, 2);
  assert.equal(crlfBom.rows[1].line, 4);

  const extraFields = parseHostCsv('name,host,port,username\nA,1.2.3.4,22,root,oops\n');
  assert.equal(extraFields.rows.length, 0);
  assert.deepEqual(extraFields.rowErrors, [{ line: 2, reason: '该行列数（5）超过表头列数（4）。' }]);

  const unclosed = parseHostCsv('name,host,port,username\nA,"1.2.3.4,22,root\n');
  assert.deepEqual(unclosed.rowErrors[0].reason, '该行引号未闭合，无法解析。');

  const missingValue = parseHostCsv('name,host,port,username,group,tags\nA,1.2.3.4,,root,,\n');
  assert.deepEqual(missingValue.rowErrors, [{ line: 2, reason: '缺少必需字段值：port。' }]);
});

test('CSV 解析：行数上限与身份键', () => {
  const lines = ['name,host,port,username'];
  for (let index = 1; index <= HOST_CSV_MAX_ROWS + 3; index++) lines.push(`host-${index},10.0.0.${index % 250},22,root`);
  const parsed = parseHostCsv(lines.join('\n'));
  assert.equal(parsed.headerErrors.length, 0);
  assert.equal(parsed.rows.length, HOST_CSV_MAX_ROWS);
  assert.equal(parsed.rowErrors.length, 3);
  assert.match(parsed.rowErrors[0].reason, /单次导入最多/);

  assert.equal(hostCsvIdentityKey('Web.Example.COM', '22', 'root'), 'root@web.example.com:22');
});

test('导入：合法 CSV 全部落库、无凭据、标签生效并记录计数审计', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());

  const response = await f.importCsv(VALID_CSV);
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.deepEqual(body, { imported: 2, total: 2, failed: [] });

  const rows = f.hostRows();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const payload = await decryptHost(row.encrypted_payload, encryptionKey, 'owner', row.id) as Record<string, unknown>;
    assert.equal(payload.password, undefined);
    assert.equal(payload.privateKey, undefined);
    assert.equal(payload.keychainId, undefined);
    assert.equal(payload.certificate, undefined);
    assert.equal(payload.authMethod, 'password');
  }
  const list = await f.listHosts();
  assert.equal(list.hosts.length, 2);
  const tokyo = list.hosts.find((host) => host.name === 'Tokyo VPS');
  assert.ok(tokyo);
  assert.deepEqual(tokyo.tags, ['prod', 'web']);
  assert.equal(tokyo.hasCredential, false);

  const audits = f.auditRows().filter((row) => row.action === 'host.import');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].target_type, 'host');
  assert.equal(audits[0].target_id, '2');
  assert.equal(audits[0].source, 'access');
});

test('导入：失败行单独回执且不落库（端口/地址/重复/配额）', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());

  const csv = [
    'name,host,port,username,group,tags',
    'bad-port,203.0.113.20,70000,root,测试,',
    'bad-host,not a host,22,root,测试,',
    `bad-tag,203.0.113.21,22,root,测试,${'x'.repeat(33)}`,
    'dup,203.0.113.30,22,root,测试,',
    'dup,203.0.113.30,22,root,测试,', // 文件内重复
    'ok,203.0.113.40,22,root,测试,prod',
  ].join('\n');
  const response = await f.importCsv(csv);
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.imported, 2);
  assert.equal(body.total, 6);
  assert.equal(body.failed.length, 4);
  const reasons = body.failed.map((item: any) => item.reason);
  assert.ok(reasons.some((reason: string) => reason.includes('端口')));
  assert.ok(reasons.some((reason: string) => reason.includes('地址')));
  assert.ok(reasons.some((reason: string) => reason.includes('标签')));
  assert.ok(reasons.some((reason: string) => reason.includes('重复')));
  const dupFailure = body.failed.find((item: any) => item.name === 'dup');
  assert.match(dupFailure.reason, /与文件内前面的行重复/);
  assert.equal(f.hostRows().length, 2);
});

test('导入：与既有主机重复的行被拒绝', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const existingId = '55555555-5555-4555-8555-555555555555';
  f.sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(existingId, 'owner', await encryptHost(basePayload('203.0.113.50', 22, 'deploy'), encryptionKey, 'owner', existingId), 100);

  const csv = [
    'name,host,port,username',
    'Same,203.0.113.50,22,deploy',
    'Fresh,203.0.113.60,22,root',
  ].join('\n');
  const response = await f.importCsv(csv);
  const body = await response.json() as any;
  assert.equal(body.imported, 1);
  assert.equal(body.failed.length, 1);
  assert.match(body.failed[0].reason, /已存在/);
  assert.equal(f.hostRows().length, 2);
});

test('导入：账户配额（200 台）内的行成功、超限行回执', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  for (let index = 0; index < 199; index++) {
    const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    f.sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, 'owner', await encryptHost(basePayload(`10.0.1.${index + 1}`), encryptionKey, 'owner', id), 100);
  }
  const csv = [
    'name,host,port,username',
    'One,203.0.113.70,22,root',
    'Two,203.0.113.71,22,root',
    'Three,203.0.113.72,22,root',
  ].join('\n');
  const response = await f.importCsv(csv);
  const body = await response.json() as any;
  assert.equal(body.imported, 1);
  assert.equal(body.failed.length, 2);
  assert.ok(body.failed.every((item: any) => item.reason.includes('上限')));
  assert.equal(f.hostRows().length, 200);
});

test('导入：表头含凭据列整体拒绝且不写任何行', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const csv = [
    'name,host,port,username,password,privateKey',
    'Leak,203.0.113.80,22,root,secret,key-material',
  ].join('\n');
  // 路由抛出的 APIError 由 worker 包装为 400 响应；这里断言异常本体。
  await assert.rejects(f.importCsv(csv), (error: any) => {
    if (error?.status !== 400) return false;
    assert.match(error.message, /凭据列/);
    return true;
  });
  assert.equal(f.hostRows().length, 0);
  assert.equal(f.auditRows().filter((row) => row.action === 'host.import').length, 0);
});

test('导入：空 CSV 与非法请求体返回 400/415', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  await assert.rejects(f.importCsv('  '), (error: any) => error.status === 400);
  await assert.rejects(hostsRoute(
    new Request('https://example.com/api/hosts/import', { method: 'POST', body: 'nope' }),
    f.env, 'owner', '/api/hosts/import', undefined, backgroundContext(),
  ), (error: any) => error.status === 415);
});
