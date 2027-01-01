import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';
import {
  HOST_CSV_EXPORT_COLUMNS, HOST_CSV_MAX_ROWS, HostExportSerializeError, hostCsvIdentityKey, parseHostCsv,
  parseHostCsvJump, serializeHostCsv, serializeSshConfig,
} from '../src/shared/host-csv.ts';
import { createCertificateAuthority } from './fixtures/ssh-certificates.ts';

const bundle = await build({
  stdin: {
    contents: `export { hostsRoute } from './src/accounts/hosts.ts';
      export { encryptHost, decryptHost } from './src/accounts/crypto.ts';
      export { loadMetadataIndex } from './src/accounts/metadata-index.ts';`,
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
const { hostsRoute, encryptHost, decryptHost, loadMetadataIndex } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const encryptionKey = Buffer.alloc(32, 13).toString('base64');

interface BackgroundContext { waitUntil(promise: Promise<unknown>): void }
function backgroundContext(): BackgroundContext {
  return { waitUntil() { /* 导入路径不产生后台任务。 */ } };
}

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_accounts.sql', '0005_keychain.sql', '0006_security_audit.sql', '0010_host_metadata.sql', '0015_audit_source.sql', '0016_metadata_index.sql', '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql']) {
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
  const auditRows = () => sqlite.prepare('SELECT action, target_type, target_id, source FROM audit_log ORDER BY created_at, rowid').all() as Array<Record<string, unknown>>;
  const hostRows = () => sqlite.prepare('SELECT id, encrypted_payload, updated_at FROM hosts ORDER BY updated_at').all() as Array<{ id: string; encrypted_payload: string }>;
  const route = (method: string, path: string, body?: unknown, options: { cliToken?: any; accountId?: string } = {}) => {
    const url = new URL(`https://example.com${path}`);
    return hostsRoute(new Request(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env, options.accountId ?? 'owner', url.pathname, options.cliToken, backgroundContext());
  };
  const insertHost = async (id: string, payload: Record<string, unknown>, updatedAt = 100) => {
    const encrypted = await encryptHost(payload, encryptionKey, 'owner', id);
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, 'owner', encrypted, updatedAt);
    return encrypted;
  };
  return { sqlite, env, importCsv, listHosts, auditRows, hostRows, route, insertHost };
}

function hostUuid(n: number): string {
  return `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
}

function tokenContext(name: string, actions: string[], hostIds: string[] | null) {
  return { id: `tok-${name}`, name, actions, hostIds, expiresAt: Date.now() + 60_000, createdAt: Date.now() };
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

test('CSV 解析：可选 jump/fingerprint/hostCaKey 列、别名与格式错误（报行号）', () => {
  const ca = createCertificateAuthority('ed25519');
  const fingerprint = `SHA256:${'A'.repeat(43)}`;
  const csv = [
    'name,host,port,username,group,tags,jump,fingerprint,hostCaKey',
    `app,10.0.0.5,22,deploy,生产环境,"prod,web",bastion@203.0.113.5:2201|inner@10.0.0.8,${fingerprint},${ca.publicKey}`,
  ].join('\n');
  const parsed = parseHostCsv(csv);
  assert.deepEqual(parsed.headerErrors, []);
  assert.deepEqual(parsed.rowErrors, []);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0]!.jump, 'bastion@203.0.113.5:2201|inner@10.0.0.8');
  assert.equal(parsed.rows[0]!.fingerprint, fingerprint);
  assert.equal(parsed.rows[0]!.hostCaKey, ca.publicKey);

  // 中文别名与旧 CSV（无新列）兼容；缺省端口为 22，IPv6 用方括号。
  const aliased = parseHostCsv(`名称,地址,端口,用户,标签,跳板链,主机指纹,主机 CA 公钥\nbox,10.0.0.6,22,root,prod,ops@bastion,,`);
  assert.deepEqual(aliased.rowErrors, []);
  assert.equal(aliased.rows[0]!.jump, 'ops@bastion');
  assert.equal(aliased.rows[0]!.fingerprint, undefined);
  const old = parseHostCsv('name,host,port,username\nbox,203.0.113.1,22,root\n');
  assert.equal(old.rows[0]!.jump, undefined);
  assert.equal(old.rows[0]!.fingerprint, undefined);
  assert.equal(old.rows[0]!.hostCaKey, undefined);

  const ipv6 = parseHostCsvJump('ops@[2001:db8::1]:2200|root@bastion');
  assert.equal(ipv6.ok, true);
  assert.deepEqual(ipv6.ok ? ipv6.hops : null, [
    { host: '2001:db8::1', port: 2200, username: 'ops' },
    { host: 'bastion', port: 22, username: 'root' },
  ]);
  assert.equal(parseHostCsvJump('a@b|c@d|e@f|g@h|i@j').ok, false);
  assert.equal(parseHostCsvJump('a@b@c:22').ok, false);
  assert.equal(parseHostCsvJump('a@b:70000').ok, false);
  assert.equal(parseHostCsvJump('a@b:25').ok, false);
  assert.equal(parseHostCsvJump('a@b:22|a@b:22').ok, false);
  assert.equal(parseHostCsvJump('2001:db8::1').ok, false);

  const bad = parseHostCsv([
    'name,host,port,username,jump,fingerprint,hostCaKey',
    'ok,10.0.0.5,22,root,,,',
    'bad-jump,10.0.0.6,22,root,not-a-token,,',
    'too-many-hops,10.0.0.7,22,root,a@b|c@d|e@f|g@h|i@j,,',
    'bad-fp,10.0.0.8,22,root,,SHA256:short,',
    `long-fp,10.0.0.9,22,root,,${'A'.repeat(129)},`,
    `bad-ca,10.0.0.10,22,root,,,${'x'.repeat(8193)}`,
    'bad-ca-type,10.0.0.11,22,root,,,ssh-dss AAAA',
  ].join('\n'));
  assert.equal(bad.rows.length, 1);
  assert.deepEqual(bad.rowErrors.map((error) => error.line), [3, 4, 5, 6, 7, 8]);
  assert.match(bad.rowErrors[0]!.reason, /跳板链格式无效/);
  assert.match(bad.rowErrors[1]!.reason, /最多 4 跳/);
  assert.match(bad.rowErrors[2]!.reason, /主机指纹/);
  assert.match(bad.rowErrors[3]!.reason, /不能超过 128/);
  assert.match(bad.rowErrors[4]!.reason, /不能超过 8192/);
  assert.match(bad.rowErrors[5]!.reason, /类型不受支持/);
});

test('导入：jump/fingerprint/hostCaKey 写入载荷且无凭据，非法行报行号', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const ca = createCertificateAuthority('ed25519');
  const fingerprint = `SHA256:${'B'.repeat(43)}`;
  const csv = [
    'name,host,port,username,group,tags,jump,fingerprint,hostCaKey',
    `App,10.0.0.5,2222,deploy,生产环境,"prod,web",bastion@8.8.8.8:2201|inner@10.0.0.8:2222,${fingerprint},${ca.publicKey}`,
    'bad-public-target,8.8.4.4,22,root,测试,,bastion@8.8.8.8:2201,,',
    'bad-first-hop,10.0.0.9,22,root,测试,,10.0.0.20:22,,',
    'bad-ca-blob,10.0.0.10,22,root,测试,,,ed25519 AAAA',
  ].join('\n');
  const response = await f.importCsv(csv);
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.imported, 1);
  assert.equal(body.total, 4);
  assert.equal(body.failed.length, 3);
  assert.deepEqual(body.failed.map((item: any) => item.line).sort(), [3, 4, 5]);
  assert.ok(body.failed.every((item: any) => typeof item.reason === 'string' && item.reason.length > 0));

  const rows = f.hostRows();
  assert.equal(rows.length, 1);
  const payload = await decryptHost(rows[0]!.encrypted_payload, encryptionKey, 'owner', rows[0]!.id) as any;
  assert.equal(payload.host, '10.0.0.5');
  assert.equal(payload.fingerprint, fingerprint);
  assert.equal(payload.hostCaKey, ca.publicKey);
  assert.deepEqual(payload.tags, ['prod', 'web']);
  assert.equal(payload.password, undefined);
  assert.equal(payload.jump.host, '8.8.8.8');
  assert.equal(payload.jump.port, 2201);
  assert.equal(payload.jump.username, 'bastion');
  assert.equal(payload.jump.authMethod, 'password');
  assert.equal(payload.jump.password, undefined);
  assert.equal(payload.jump.privateKey, undefined);
  assert.equal(payload.jump.fingerprint, '');
  assert.equal(payload.jump.jump.host, '10.0.0.8');
  assert.equal(payload.jump.jump.port, 2222);
  assert.equal(payload.jump.jump.username, 'inner');
  assert.equal(payload.jump.jump.password, undefined);
  assert.equal(payload.jump.jump.jump, undefined);

  const list = await f.listHosts();
  const app = list.hosts.find((host) => host.name === 'App') as any;
  assert.equal(app.hasCredential, false);
  assert.equal(app.jump.hasCredential, false);
  assert.equal(app.jump.jump.hasCredential, false);
  assert.equal(app.jump.fingerprint, '');
  assert.equal(app.hostCaKey, ca.publicKey);
  assert.equal(app.fingerprint, fingerprint);
});

test('导出 CSV：包含 jump/fingerprint/hostCaKey 且不含凭据，导出后再导入元数据一致', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const ca = createCertificateAuthority('ed25519');
  const fingerprint = `SHA256:${'C'.repeat(43)}`;
  const id = hostUuid(71);
  const jumpPassword = ['jump', 'pass', 'one'].join('-');
  const jumpKey = ['JUMP', 'PRIVATE', 'KEY', 'MATERIAL'].join('-');
  const targetKey = ['TARGET', 'PRIVATE', 'KEY', 'MATERIAL'].join('-');
  const jump = {
    host: '8.8.8.8', port: 2201, username: 'bastion', authMethod: 'password',
    password: jumpPassword, fingerprint: '', hasCredential: true,
    jump: {
      host: '10.0.0.8', port: 2222, username: 'inner', authMethod: 'publickey',
      privateKey: jumpKey, fingerprint: '', hasCredential: true,
    },
  };
  await f.insertHost(id, {
    ...basePayload('10.0.0.5', 2222, 'deploy'),
    name: 'Tokyo VPS', group: '生产环境', tags: ['prod', 'web'],
    authMethod: 'publickey', password: undefined, privateKey: targetKey,
    fingerprint, hostCaKey: ca.publicKey, jump,
  });

  const response = await f.route('GET', '/api/hosts/export?format=csv');
  assert.equal(response.status, 200);
  const exported = await response.text();
  assert.match(exported, new RegExp(`^${HOST_CSV_EXPORT_COLUMNS.join(',')}\\r\\n`));
  for (const value of [jumpPassword, jumpKey, targetKey, 'saved-password']) {
    assert.equal(exported.includes(value), false);
  }

  const parsed = parseHostCsv(exported);
  assert.deepEqual(parsed.headerErrors, []);
  assert.deepEqual(parsed.rowErrors, []);
  const row = parsed.rows[0]!;
  assert.equal(row.jump, 'bastion@8.8.8.8:2201|inner@10.0.0.8:2222');
  assert.equal(row.fingerprint, fingerprint);
  assert.equal(row.hostCaKey, ca.publicKey);

  const g = await fixture();
  context.after(() => g.sqlite.close());
  const reimport = await g.importCsv(exported);
  assert.equal(reimport.status, 200);
  assert.deepEqual(await reimport.json(), { imported: 1, total: 1, failed: [] });
  const original = (await f.listHosts()).hosts[0] as any;
  const roundtrip = (await g.listHosts()).hosts[0] as any;
  const pick = (host: any) => ({
    name: host.name, host: host.host, port: host.port, username: host.username,
    group: host.group, tags: host.tags, fingerprint: host.fingerprint, hostCaKey: host.hostCaKey,
    jump: host.jump && {
      host: host.jump.host, port: host.jump.port, username: host.jump.username,
      jump: host.jump.jump && {
        host: host.jump.jump.host, port: host.jump.jump.port, username: host.jump.jump.username,
      },
    },
  });
  assert.deepEqual(pick(roundtrip), pick(original));
  assert.equal(original.jump.hasCredential, true);
  assert.equal(original.jump.jump.hasCredential, true);
  assert.equal(roundtrip.hasCredential, false);
  assert.equal(roundtrip.jump.hasCredential, false);
  assert.equal(roundtrip.jump.jump.hasCredential, false);
});

test('导出 CSV 边界：非法 jump/fingerprint/hostCaKey 报错而非静默改写', () => {
  const base = { name: 'ok', host: '203.0.113.1', port: 22, username: 'root' };
  const ca = createCertificateAuthority('ed25519');
  assert.throws(() => serializeHostCsv([{ ...base, fingerprint: 'SHA256:short' }]), HostExportSerializeError);
  assert.throws(() => serializeHostCsv([{ ...base, fingerprint: 'SHA256:x\n' }]), HostExportSerializeError);
  assert.throws(() => serializeHostCsv([{ ...base, hostCaKey: `${ca.publicKey}\nsecond` }]), HostExportSerializeError);
  assert.throws(() => serializeHostCsv([{ ...base, hostCaKey: 'ssh-dss AAAA' }]), HostExportSerializeError);
  assert.throws(() => serializeHostCsv([{ ...base, jump: { host: 'bad host', port: 22, username: 'root' } }]), HostExportSerializeError);
  assert.throws(() => serializeHostCsv([{
    ...base,
    jump: { host: '203.0.113.5', port: 22, username: 'root', jump: { host: '10.0.0.1', port: 22, username: 'root', jump: { host: '10.0.0.2', port: 22, username: 'root', jump: { host: '10.0.0.3', port: 22, username: 'root', jump: { host: '10.0.0.4', port: 22, username: 'root' } } } } },
  }]), HostExportSerializeError);
  // 合法跳板链与 CA 正常导出，CA 注释中的逗号/引号按 RFC 4180 转义并可回环解析。
  const quotedCa = `${ca.publicKey.split(' ')[0]} ${ca.publicKey.split(' ')[1]} comment, "quoted"`;
  const csv = serializeHostCsv([{ ...base, jump: { host: '203.0.113.5', port: 2201, username: 'bastion' }, hostCaKey: quotedCa }]);
  const parsed = parseHostCsv(csv);
  assert.deepEqual(parsed.rowErrors, []);
  assert.equal(parsed.rows[0]!.jump, 'bastion@203.0.113.5:2201');
  assert.equal(parsed.rows[0]!.hostCaKey, quotedCa);
});

test('单主机创建/更新标签为最终值（替换/清除），批量 PATCH 仍为并集', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const base = {
    name: 'Tags', group: '测试', host: '10.0.4.1', port: 22, username: 'root',
    authMethod: 'password', password: 'secret', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
  };
  const created = await f.route('POST', '/api/hosts', { ...base, tags: ['prod', 'web'] });
  assert.equal(created.status, 201);
  const host = (await created.json() as any).host;
  assert.deepEqual(host.tags, ['prod', 'web']);
  const id = host.id as string;

  const updated = await f.route('PUT', `/api/hosts/${id}`, { ...base, name: 'Tags 2', tags: ['db'] });
  assert.equal(updated.status, 200);
  assert.deepEqual((await updated.json() as any).host.tags, ['db']);
  const readPayload = async () => {
    const row = f.sqlite.prepare('SELECT encrypted_payload FROM hosts WHERE id = ?').get(id) as { encrypted_payload: string };
    return await decryptHost(row.encrypted_payload, encryptionKey, 'owner', id) as any;
  };
  assert.deepEqual((await readPayload()).tags, ['db']);

  const cleared = await f.route('PUT', `/api/hosts/${id}`, { ...base, name: 'Tags 2', tags: [] });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json() as any).host.tags, undefined);
  assert.equal((await readPayload()).tags, undefined);

  const bulk = await f.route('PATCH', '/api/hosts/bulk', { ids: [id], tags: ['prod'] });
  assert.equal(bulk.status, 200);
  assert.deepEqual((await readPayload()).tags, ['prod']);
  const bulkAgain = await f.route('PATCH', '/api/hosts/bulk', { ids: [id], tags: ['prod', 'web'] });
  assert.equal(bulkAgain.status, 200);
  assert.deepEqual((await readPayload()).tags, ['prod', 'web']);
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

test('导出 CSV：与 C9 导入互逆（逗号/引号转义），响应 no-store 且可直接再次导入', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const sourceCsv = [
    'name,host,port,username,group,tags',
    '"Tokyo, ""VPS""",203.0.113.10,2222,deploy,生产环境,"prod,web"',
    'NAS,10.0.0.5,2200,admin,内部网络,nas',
  ].join('\n');
  const imported = await f.importCsv(sourceCsv);
  assert.equal((await imported.json() as any).imported, 2);

  const response = await f.route('GET', '/api/hosts/export?format=csv');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.match(response.headers.get('Content-Type') ?? '', /^text\/csv/);
  assert.match(response.headers.get('Content-Disposition') ?? '', /attachment; filename="edgessh-hosts\.csv"/);
  const exported = await response.text();

  const parsed = parseHostCsv(exported);
  assert.deepEqual(parsed.headerErrors, []);
  assert.deepEqual(parsed.rowErrors, []);
  assert.equal(parsed.rows.length, 2);
  const parsedByName = new Map(parsed.rows.map((row) => [row.name, row]));
  assert.equal(parsedByName.get('Tokyo, "VPS"')?.host, '203.0.113.10');
  assert.equal(parsedByName.get('Tokyo, "VPS"')?.port, '2222');
  assert.equal(parsedByName.get('Tokyo, "VPS"')?.username, 'deploy');
  assert.equal(parsedByName.get('Tokyo, "VPS"')?.group, '生产环境');
  assert.equal(parsedByName.get('Tokyo, "VPS"')?.tags, 'prod,web');
  assert.equal(parsedByName.get('NAS')?.host, '10.0.0.5');
  assert.equal(parsedByName.get('NAS')?.tags, 'nas');

  // 回环：导入到全新账户后 名称/地址/端口/用户/分组/标签 完全一致。
  const g = await fixture();
  context.after(() => g.sqlite.close());
  const reimport = await g.importCsv(exported);
  assert.equal(reimport.status, 200);
  assert.deepEqual(await reimport.json(), { imported: 2, total: 2, failed: [] });
  const pick = (host: Record<string, unknown>) => ({
    name: host.name, host: host.host, port: host.port, username: host.username,
    group: host.group, tags: Array.isArray(host.tags) ? host.tags : [],
  });
  const byName = (a: { name?: unknown }, b: { name?: unknown }) => String(a.name).localeCompare(String(b.name));
  const original = (await f.listHosts()).hosts.map(pick).sort(byName);
  const roundtrip = (await g.listHosts()).hosts.map(pick).sort(byName);
  assert.deepEqual(roundtrip, original);
  assert.deepEqual(roundtrip, [
    { name: 'NAS', host: '10.0.0.5', port: 2200, username: 'admin', group: '内部网络', tags: ['nas'] },
    { name: 'Tokyo, "VPS"', host: '203.0.113.10', port: 2222, username: 'deploy', group: '生产环境', tags: ['prod', 'web'] },
  ]);
});

test('导出序列化边界：不可回环字段显式报错、SSH Host 别名去重', () => {
  const base = { name: 'ok', host: '203.0.113.1', port: 22, username: 'root' };
  assert.throws(() => serializeHostCsv([{ ...base, name: 'a\nb' }]), HostExportSerializeError);
  assert.throws(() => serializeHostCsv([{ ...base, name: ' padded ' }]), HostExportSerializeError);
  assert.throws(() => serializeHostCsv([{ ...base, tags: ['a,b'] }]), HostExportSerializeError);
  assert.throws(() => serializeHostCsv([{ ...base, tags: [' pad'] }]), HostExportSerializeError);
  assert.throws(() => serializeSshConfig([{ ...base, port: 70000 }]), HostExportSerializeError);

  const config = serializeSshConfig([
    { name: 'a b', host: '203.0.113.1', port: 22, username: 'root' },
    { name: 'a-b', host: '203.0.113.2', port: 22, username: 'root' },
    { name: 'a-b', host: '203.0.113.3', port: 22, username: 'root' },
  ]);
  const aliases = [...config.matchAll(/^Host (.+)$/gm)].map((match) => match[1]!);
  assert.equal(aliases.length, 3);
  assert.equal(new Set(aliases.map((alias) => alias.toLowerCase())).size, 3);
  assert.ok(aliases.every((alias) => /^[A-Za-z0-9._-]+$/.test(alias)));
});

test('导出 SSH config：ProxyJump 链完整、不含凭据与 IdentityFile，ssh -G 可解析', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const id = hostUuid(1);
  const jump = {
    host: '203.0.113.5', port: 2201, username: 'bastion', authMethod: 'password',
    password: 'jump-secret-1', fingerprint: 'SHA256:jump1',
    jump: {
      host: '10.0.0.8', port: 2222, username: 'inner', authMethod: 'password',
      password: 'jump-secret-2', fingerprint: '',
    },
  };
  await f.insertHost(id, {
    ...basePayload('203.0.113.10', 2222, 'deploy'),
    name: 'Tokyo VPS', group: '生产环境', tags: ['prod', 'web'],
    authMethod: 'publickey', privateKey: 'PRIVATE-KEY-MATERIAL', fingerprint: 'SHA256:target',
    jump,
  });

  const response = await f.route('GET', '/api/hosts/export?format=ssh-config');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.match(response.headers.get('Content-Type') ?? '', /^text\/plain/);
  assert.match(response.headers.get('Content-Disposition') ?? '', /attachment; filename="edgessh-hosts\.sshconfig"/);
  const config = await response.text();

  assert.match(config, /^Host Tokyo-VPS$/m);
  assert.match(config, /^ {2}HostName 203\.0\.113\.10$/m);
  assert.match(config, /^ {2}Port 2222$/m);
  assert.match(config, /^ {2}User deploy$/m);
  assert.match(config, /^ {2}ProxyJump bastion@203\.0\.113\.5:2201,inner@10\.0\.0\.8:2222$/m);
  assert.doesNotMatch(config, /saved-password|jump-secret|PRIVATE-KEY-MATERIAL/);
  assert.doesNotMatch(config, /^\s*(?:IdentityFile|CertificateFile|Password|Passphrase)\b/im);

  const dir = mkdtempSync(join(tmpdir(), 'edgessh-sshconfig-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config');
  writeFileSync(file, config, 'utf8');
  const result = spawnSync('ssh', ['-F', file, '-G', 'Tokyo-VPS'], { encoding: 'utf8' });
  if (result.error && (result.error as NodeJS.ErrnoException).code === 'ENOENT') {
    context.diagnostic('ssh 不可用，跳过 ssh -G 实际解析断言');
  } else {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^hostname 203\.0\.113\.10$/m);
    assert.match(result.stdout, /^port 2222$/m);
    assert.match(result.stdout, /^user deploy$/m);
    // OpenSSH 会按自身规则规范化带端口的跳板机 token（例如给私网地址补方括号）。
    assert.match(result.stdout, /^proxyjump bastion@203\.0\.113\.5:2201,inner@\[?10\.0\.0\.8\]?:2222$/m);
  }
});

test('导出按令牌主机范围过滤并要求 read 权限、拒绝未知格式', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const a = hostUuid(21);
  const b = hostUuid(22);
  await f.insertHost(a, { ...basePayload('203.0.113.21'), name: 'Scoped A', group: '范围' });
  await f.insertHost(b, { ...basePayload('203.0.113.22'), name: 'Scoped B', group: '范围' });

  const scopedToken = tokenContext('reader', ['read'], [a]);
  const scoped = await f.route('GET', '/api/hosts/export?format=csv', undefined, { cliToken: scopedToken });
  assert.equal(scoped.status, 200);
  const parsed = parseHostCsv(await scoped.text());
  assert.deepEqual(parsed.rows.map((row) => row.name), ['Scoped A']);

  const connectOnly = tokenContext('connector', ['connect'], null);
  await assert.rejects(
    f.route('GET', '/api/hosts/export?format=csv', undefined, { cliToken: connectOnly }),
    (error: any) => error?.status === 403,
  );
  await assert.rejects(f.route('GET', '/api/hosts/export?format=pdf'), (error: any) => error?.status === 400);
});

test('批量打标签：20 台单次请求、逐台加密载荷与索引更新，审计含计数与来源', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const ids: string[] = [];
  const before = new Map<string, string>();
  for (let i = 0; i < 20; i++) {
    const id = hostUuid(100 + i);
    ids.push(id);
    before.set(id, await f.insertHost(id, {
      ...basePayload(`10.0.2.${i + 1}`, 22, 'deploy'),
      group: '旧分组', tags: i === 0 ? ['prod'] : [`old-${i}`],
    }));
  }

  const response = await f.route('PATCH', '/api/hosts/bulk', { ids, tags: ['prod', 'web'] });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { updated: 20, total: 20, failed: [] });

  for (let i = 0; i < 20; i++) {
    const id = ids[i]!;
    const row = f.sqlite.prepare('SELECT encrypted_payload, updated_at FROM hosts WHERE id = ?').get(id) as { encrypted_payload: string; updated_at: number };
    assert.notEqual(row.encrypted_payload, before.get(id));
    assert.ok(row.updated_at > 100);
    const payload = await decryptHost(row.encrypted_payload, encryptionKey, 'owner', id) as Record<string, unknown>;
    assert.deepEqual(payload.tags, i === 0 ? ['prod', 'web'] : [`old-${i}`, 'prod', 'web']);
    assert.equal(payload.group, '旧分组');
    assert.equal(payload.password, 'saved-password');
  }
  const state = await loadMetadataIndex(f.env, 'owner');
  assert.equal(Object.keys(state.index.hosts).length, 20);
  for (const id of ids) {
    const entry = state.index.hosts[id] as any;
    assert.ok(entry?.metadata.tags?.includes('prod'));
    assert.ok(entry?.metadata.tags?.includes('web'));
  }
  const list = await f.listHosts();
  assert.ok(list.hosts.every((host) => Array.isArray(host.tags) && host.tags.includes('web')));

  const audits = f.auditRows().filter((row) => row.action === 'host.bulk_update');
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.target_type, 'host');
  assert.equal(audits[0]!.target_id, '20');
  assert.equal(audits[0]!.source, 'access');
});

test('批量改分组与越权 id：替换分组、越权 id 403 且不影响其余，令牌来源入审计', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const allowed = hostUuid(31);
  const denied = hostUuid(32);
  await f.insertHost(allowed, { ...basePayload('203.0.113.31'), name: 'Allowed', group: '旧', tags: ['keep'] });
  const deniedBefore = await f.insertHost(denied, { ...basePayload('203.0.113.32'), name: 'Denied', group: '旧', tags: ['keep'] });

  const scopedManage = tokenContext('ops-token', ['manage'], [allowed]);
  const response = await f.route('PATCH', '/api/hosts/bulk', { ids: [allowed, denied], group: '新分组' }, { cliToken: scopedManage });
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.updated, 1);
  assert.equal(body.total, 2);
  assert.equal(body.failed.length, 1);
  assert.equal(body.failed[0].id, denied);
  assert.equal(body.failed[0].status, 403);

  const allowedRow = f.sqlite.prepare('SELECT encrypted_payload FROM hosts WHERE id = ?').get(allowed) as { encrypted_payload: string };
  const allowedPayload = await decryptHost(allowedRow.encrypted_payload, encryptionKey, 'owner', allowed) as any;
  assert.equal(allowedPayload.group, '新分组');
  assert.deepEqual(allowedPayload.tags, ['keep']);
  const deniedRow = f.sqlite.prepare('SELECT encrypted_payload FROM hosts WHERE id = ?').get(denied) as { encrypted_payload: string };
  assert.equal(deniedRow.encrypted_payload, deniedBefore);
  const deniedPayload = await decryptHost(deniedRow.encrypted_payload, encryptionKey, 'owner', denied) as any;
  assert.equal(deniedPayload.group, '旧');

  const audits = f.auditRows().filter((row) => row.action === 'host.bulk_update');
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.target_id, '1');
  assert.equal(audits[0]!.source, 'cli:ops-token');

  const readOnly = tokenContext('reader', ['read'], null);
  await assert.rejects(
    f.route('PATCH', '/api/hosts/bulk', { ids: [allowed], tags: ['x'] }, { cliToken: readOnly }),
    (error: any) => error?.status === 403,
  );
  await assert.rejects(f.route('PATCH', '/api/hosts/bulk', { ids: [allowed] }), (error: any) => error?.status === 400);
  const tooMany = Array.from({ length: 51 }, (_, i) => hostUuid(500 + i));
  await assert.rejects(f.route('PATCH', '/api/hosts/bulk', { ids: tooMany, tags: ['x'] }), (error: any) => error?.status === 400);
});

test('批量打标签逐台校验：已有 20 个标签的主机单独失败且不影响其余主机', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const full = hostUuid(41);
  const room = hostUuid(42);
  await f.insertHost(full, { ...basePayload('203.0.113.41'), name: 'Full', tags: Array.from({ length: 20 }, (_, i) => `t${i}`) });
  await f.insertHost(room, { ...basePayload('203.0.113.42'), name: 'Room', tags: ['t0'] });

  const response = await f.route('PATCH', '/api/hosts/bulk', { ids: [full, room], tags: ['overflow'] });
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.updated, 1);
  assert.equal(body.total, 2);
  assert.equal(body.failed.length, 1);
  assert.equal(body.failed[0].id, full);
  assert.equal(body.failed[0].status, 400);
  assert.match(body.failed[0].reason, /标签/);
  const row = f.sqlite.prepare('SELECT encrypted_payload FROM hosts WHERE id = ?').get(room) as { encrypted_payload: string };
  const payload = await decryptHost(row.encrypted_payload, encryptionKey, 'owner', room) as any;
  assert.deepEqual(payload.tags, ['t0', 'overflow']);
  assert.equal(f.auditRows().filter((item) => item.action === 'host.bulk_update')[0]!.target_id, '1');
});

test('批量删除：必须显式确认，逐台删除并逐台审计，索引条目同步清理', async (context) => {
  const f = await fixture();
  context.after(() => f.sqlite.close());
  const ids = [hostUuid(201), hostUuid(202), hostUuid(203)];
  for (let i = 0; i < 3; i++) {
    await f.insertHost(ids[i]!, { ...basePayload(`10.0.3.${i + 1}`), name: `del-${i}`, group: '待删' });
  }

  await assert.rejects(
    f.route('DELETE', '/api/hosts/bulk', { ids: [ids[0], ids[1]] }),
    (error: any) => error?.status === 400 && /confirm/.test(error.message),
  );
  assert.equal(f.hostRows().length, 3);

  const missing = hostUuid(299);
  const response = await f.route('DELETE', '/api/hosts/bulk', { ids: [ids[0], ids[1], missing], confirm: true });
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.deleted, 2);
  assert.equal(body.total, 3);
  assert.deepEqual(body.failed.map((item: any) => ({ id: item.id, status: item.status })), [{ id: missing, status: 404 }]);

  assert.deepEqual(f.hostRows().map((row) => row.id), [ids[2]]);
  const list = await f.listHosts();
  assert.deepEqual(list.hosts.map((host) => host.id), [ids[2]]);
  const state = await loadMetadataIndex(f.env, 'owner');
  assert.deepEqual(Object.keys(state.index.hosts), [ids[2]]);

  const audits = f.auditRows().filter((row) => row.action === 'host.delete');
  assert.deepEqual(audits.map((row) => row.target_id).sort(), [ids[0], ids[1]].sort());
  assert.ok(audits.every((row) => row.target_type === 'host' && row.source === 'access'));
});
