import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

import {
  GENESIS_HASH, canonicalAuditRecord, commitFallbackAuditChainHead, computeAuditChainFields, computeAuditChainFieldsBatch,
  computeAuditHash, fallbackAuditChainHead, resetAuditChainFallbackForTests, resolveAuditChainKey, verifyAuditChain,
} from '../src/accounts/audit-chain.ts';
import { recordAudit, recordAuditBatch } from '../src/accounts/audit.ts';
import { createCliToken } from '../src/accounts/cli-tokens.ts';
import { AuditChainDO } from '../src/backend/audit-chain-do.ts';

const bundle = await build({
  stdin: {
    contents: `export { default as worker } from './src/worker.ts';`,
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
const { worker } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const keyA = Buffer.alloc(32, 21).toString('base64');
const keyB = Buffer.alloc(32, 22).toString('base64');

function fixture(overrides: Partial<Env> = {}) {
  resetAuditChainFallbackForTests();
  const sqlite = new DatabaseSync(':memory:');
  for (const name of [
    '0001_accounts.sql', '0002_workspace_state.sql', '0005_keychain.sql', '0006_security_audit.sql',
    '0007_access_admin.sql', '0008_cli_auth_codes.sql', '0009_cli_tokens.sql', '0010_host_metadata.sql',
    '0011_rate_limits.sql', '0012_audit_retention.sql', '0013_cli_token_last_used.sql',
    '0014_revoked_sessions.sql', '0015_audit_source.sql', '0016_metadata_index.sql',
    '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql', '0033_workspace_state_oidc.sql',
  ]) {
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
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-client-secret', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: { prepare, batch: async (statements: any[]) => Promise.all(statements.map((statement) => statement.run())) },
    ...overrides,
  } as unknown as Env;
  return { sqlite, env, prepare };
}

function rows(sqlite: DatabaseSync, accountId = 'owner'): any[] {
  return sqlite.prepare(
    'SELECT id, seq, prev_hash, hash, key_id, action, target_type, target_id, created_at, source FROM audit_log WHERE account_id = ? ORDER BY seq ASC',
  ).all(accountId) as any[];
}

function anchorHeadJson(
  accountId: string, source: 'storage' | 'd1' | 'genesis', seq: number, hash: string, keyId: string | null = null,
): Response {
  return Response.json({ accountId, seq, hash, keyId, source });
}

function withAnchorStub(
  env: Env,
  respond: (request: Request) => Promise<Response> | Response,
): { env: Env; requests: Request[] } {
  const requests: Request[] = [];
  const namespace = {
    idFromName: (name: string) => name,
    get: () => ({
      async fetch(request: Request) {
        requests.push(request);
        return respond(request);
      },
    }),
  };
  return { env: { ...env, AUDIT_CHAIN: namespace } as unknown as Env, requests };
}

test('规范序列化与 HMAC 哈希确定、字段顺序无关且随任一字段变化', async () => {
  const record = {
    id: 'a1', accountId: 'owner', action: 'host.update', targetType: 'host', targetId: 'h1',
    createdAt: 1000, source: 'web', seq: 1, prevHash: GENESIS_HASH,
  };
  const canonical = canonicalAuditRecord(record);
  assert.equal(canonical, JSON.stringify([
    1, 'a1', 'owner', 'host.update', 'host', 'h1', 1000, 'web', GENESIS_HASH,
  ]));
  // details 为可选扩展：null/undefined 时保持旧 9 字段规范；非空时追加到末尾参与哈希。
  assert.equal(canonicalAuditRecord({ ...record, details: null }), canonical);
  assert.equal(canonicalAuditRecord({ ...record, details: '{"ok":true,"tables":{}}' }), JSON.stringify([
    1, 'a1', 'owner', 'host.update', 'host', 'h1', 1000, 'web', GENESIS_HASH, '{"ok":true,"tables":{}}',
  ]));
  assert.notEqual(
    await computeAuditHash(keyA, { ...record, details: '{"ok":true}' }),
    await computeAuditHash(keyA, { ...record, details: '{"ok":false}' }),
  );
  const first = await computeAuditHash(keyA, record);
  const second = await computeAuditHash(keyA, { ...record });
  assert.equal(first, second);
  assert.match(first, /^[A-Za-z0-9+/]+=*$/);
  assert.notEqual(await computeAuditHash(keyA, { ...record, action: 'host.delete' }), first);
  assert.notEqual(await computeAuditHash(keyA, { ...record, targetId: null }), first);
  assert.notEqual(await computeAuditHash(keyA, { ...record, seq: 2 }), first);
  assert.notEqual(await computeAuditHash(keyB, record), first);
});

test('recordAudit 生成单调哈希链，verify 校验通过并维护链头', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  resetAuditChainFallbackForTests();
  for (let index = 0; index < 3; index++) {
    await recordAudit(f.env, 'owner', 'host.update', 'host', `h-${index}`, 'web');
  }
  const list = rows(f.sqlite);
  assert.deepEqual(list.map((row) => row.seq), [1, 2, 3]);
  assert.equal(list[0].prev_hash, GENESIS_HASH);
  assert.equal(list[1].prev_hash, list[0].hash);
  assert.equal(list[2].prev_hash, list[1].hash);
  assert.equal(list.every((row) => typeof row.key_id === 'string' && row.key_id.length > 0), true);
  assert.equal(list.every((row) => row.key_id === list[0].key_id), true);

  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, true);
  assert.equal(verification.needsAttention, false);
  assert.equal(verification.reason, null);
  assert.equal(verification.checked, 3);
  assert.equal(verification.chained, 3);
  assert.equal(verification.legacy, 0);
  assert.equal(verification.trimmed, false);
  assert.equal(verification.startSeq, 1);
  assert.equal(verification.endSeq, 3);
  assert.deepEqual(verification.head, { seq: 3, hash: list[2].hash, keyId: list[2].key_id });
  assert.deepEqual(verification.tampered, []);
  // 未绑定 AUDIT_CHAIN 时不出现 anchor 字段，保持既有结果结构兼容。
  assert.equal('anchor' in verification, false);

  const head = f.sqlite.prepare('SELECT seq, hash, key_id FROM audit_chain_heads WHERE account_id = ?').get('owner') as any;
  assert.equal(head.seq, 3);
  assert.equal(head.hash, list[2].hash);
  assert.equal(head.key_id, list[2].key_id);
});

test('recordAudit 详情 details 写入审计并经哈希链校验；篡改或删除详情被检测', async (context) => {
  const f = fixture();
  context.after(() => f.sqlite.close());
  resetAuditChainFallbackForTests();
  const details = JSON.stringify({ ok: true, snapshotId: 'b1', tables: { hosts: { toAdd: 1 } } });
  await recordAudit(f.env, 'owner', 'backup.restore', 'backup', 'b1', 'web', details);
  const row = f.sqlite.prepare('SELECT details, hash FROM audit_log WHERE account_id = ?').get('owner') as any;
  assert.equal(row.details, details);
  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, true, JSON.stringify(verification.tampered));

  // 篡改详情：哈希不匹配。
  f.sqlite.prepare('UPDATE audit_log SET details = ? WHERE account_id = ?').run('{"ok":false}', 'owner');
  const tampered = await verifyAuditChain(f.env, 'owner');
  assert.equal(tampered.valid, false);
  assert.equal(tampered.tampered[0].reason, 'hash_mismatch');

  // 删除详情：同样导致哈希不匹配（不能把带详情的记录降级成旧 9 字段规范）。
  f.sqlite.prepare('UPDATE audit_log SET details = NULL WHERE account_id = ?').run('owner');
  const stripped = await verifyAuditChain(f.env, 'owner');
  assert.equal(stripped.valid, false);
  assert.equal(stripped.tampered[0].reason, 'hash_mismatch');
});

test('旧的无链审计记录标记为 legacy，并使校验明确失败/告警', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  f.sqlite.prepare(`INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at, source)
    VALUES ('legacy', 'owner', 'auth.login', 'auth', 'github', 500, 'web')`).run();
  await recordAudit(f.env, 'owner', 'host.create', 'host', 'h1', 'web');
  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, false);
  assert.equal(verification.needsAttention, true);
  assert.equal(verification.reason, 'legacy_rows:1');
  assert.equal(verification.chained, 1);
  assert.equal(verification.legacy, 1);
  assert.equal(verification.startSeq, 1);
  assert.deepEqual(verification.tampered, []);
});

test('仅有 legacy 行时校验同样失败并报告数量；同时存在篡改时 reason 列出两类问题', async (context) => {
  const onlyLegacy = fixture(); context.after(() => onlyLegacy.sqlite.close());
  onlyLegacy.sqlite.prepare(`INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at, source)
    VALUES ('legacy-1', 'owner', 'auth.login', 'auth', 'github', 500, 'web'),
           ('legacy-2', 'owner', 'auth.logout', 'auth', 'github', 600, 'web')`).run();
  const legacyOnly = await verifyAuditChain(onlyLegacy.env, 'owner');
  assert.equal(legacyOnly.valid, false);
  assert.equal(legacyOnly.needsAttention, true);
  assert.equal(legacyOnly.reason, 'legacy_rows:2');
  assert.equal(legacyOnly.checked, 0);
  assert.equal(legacyOnly.legacy, 2);

  const mixed = fixture(); context.after(() => mixed.sqlite.close());
  mixed.sqlite.prepare(`INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at, source)
    VALUES ('legacy', 'owner', 'auth.login', 'auth', 'github', 500, 'web')`).run();
  await recordAudit(mixed.env, 'owner', 'host.create', 'host', 'h1', 'web');
  mixed.sqlite.prepare('UPDATE audit_log SET action = ? WHERE seq = 1').run('host.delete');
  const both = await verifyAuditChain(mixed.env, 'owner');
  assert.equal(both.valid, false);
  assert.equal(both.needsAttention, true);
  assert.equal(both.reason, 'tampered:1;legacy_rows:1');
  assert.equal(both.tampered.length, 1);
  assert.equal(both.legacy, 1);
});

test('篡改检测：改写字段、删除中间/末尾记录、改链头、缺失哈希与未知密钥', async (context) => {
  const setup = async () => {
    const f = fixture();
    resetAuditChainFallbackForTests();
    for (let index = 0; index < 4; index++) {
      await recordAudit(f.env, 'owner', 'host.update', 'host', `h-${index}`, 'web');
    }
    return f;
  };

  {
    const f = await setup(); context.after(() => f.sqlite.close());
    const middle = rows(f.sqlite)[1];
    f.sqlite.prepare('UPDATE audit_log SET action = ? WHERE id = ?').run('host.delete', middle.id);
    const result = await verifyAuditChain(f.env, 'owner');
    assert.equal(result.valid, false);
    assert.equal(result.tampered.length, 1);
    assert.equal(result.tampered[0].id, middle.id);
    assert.equal(result.tampered[0].seq, 2);
    assert.match(result.tampered[0].reason, /hash_mismatch/);
  }
  {
    const f = await setup(); context.after(() => f.sqlite.close());
    const middle = rows(f.sqlite)[1];
    f.sqlite.prepare('DELETE FROM audit_log WHERE id = ?').run(middle.id);
    const result = await verifyAuditChain(f.env, 'owner');
    assert.equal(result.valid, false);
    const entry = result.tampered.find((item) => item.seq === 3)!;
    assert.ok(entry);
    assert.match(entry.reason, /sequence_gap/);
    assert.match(entry.reason, /prev_hash_mismatch/);
  }
  {
    const f = await setup(); context.after(() => f.sqlite.close());
    const last = rows(f.sqlite).at(-1);
    f.sqlite.prepare('DELETE FROM audit_log WHERE id = ?').run(last.id);
    const result = await verifyAuditChain(f.env, 'owner');
    assert.equal(result.valid, false);
    assert.ok(result.tampered.some((item) => item.reason === 'head_mismatch' && item.seq === 3));
  }
  {
    const f = await setup(); context.after(() => f.sqlite.close());
    f.sqlite.prepare('UPDATE audit_chain_heads SET hash = ? WHERE account_id = ?').run('bad-head', 'owner');
    const result = await verifyAuditChain(f.env, 'owner');
    assert.equal(result.valid, false);
    assert.ok(result.tampered.some((item) => item.reason === 'head_mismatch' && item.seq === 4));
  }
  {
    const f = await setup(); context.after(() => f.sqlite.close());
    const first = rows(f.sqlite)[0];
    f.sqlite.prepare('UPDATE audit_log SET hash = NULL WHERE id = ?').run(first.id);
    const result = await verifyAuditChain(f.env, 'owner');
    assert.equal(result.valid, false);
    assert.ok(result.tampered.some((item) => item.id === first.id && /missing_hash/.test(item.reason)));
  }
  {
    const f = await setup(); context.after(() => f.sqlite.close());
    const second = rows(f.sqlite)[1];
    f.sqlite.prepare('UPDATE audit_log SET key_id = ? WHERE id = ?').run('missing-key', second.id);
    const result = await verifyAuditChain(f.env, 'owner');
    assert.equal(result.valid, false);
    assert.ok(result.tampered.some((item) => item.id === second.id && /unknown_key/.test(item.reason)));
  }
  {
    const f = await setup(); context.after(() => f.sqlite.close());
    f.sqlite.prepare('UPDATE audit_log SET prev_hash = ? WHERE seq = 1').run('not-genesis');
    const result = await verifyAuditChain(f.env, 'owner');
    assert.equal(result.valid, false);
    assert.ok(result.tampered.some((item) => item.seq === 1 && /prev_hash_mismatch/.test(item.reason)));
  }
});

test('保留窗口裁剪后首条 seq>1 标记 trimmed 且校验通过；链头存在但无链记录报告缺失', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  resetAuditChainFallbackForTests();
  for (let index = 0; index < 5; index++) {
    await recordAudit(f.env, 'owner', 'host.update', 'host', `h-${index}`, 'web');
  }
  f.sqlite.prepare('DELETE FROM audit_log WHERE seq IN (1, 2)').run();
  const trimmed = await verifyAuditChain(f.env, 'owner');
  assert.equal(trimmed.valid, true);
  assert.equal(trimmed.trimmed, true);
  assert.equal(trimmed.startSeq, 3);
  assert.equal(trimmed.endSeq, 5);
  assert.equal(trimmed.checked, 3);

  f.sqlite.prepare('DELETE FROM audit_log WHERE account_id = ?').run('owner');
  const missing = await verifyAuditChain(f.env, 'owner');
  assert.equal(missing.valid, false);
  assert.ok(missing.tampered.some((item) => item.reason === 'missing_chain_rows'));
});

test('密钥轮换：新记录使用新 key id，旧记录按 key_id 验证；缺少旧密钥报告 unknown_key', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  resetAuditChainFallbackForTests();
  const initial = { ...f.env, ENCRYPTION_KEYS: `k1:${keyA}` } as Env;
  await recordAudit(initial, 'owner', 'host.update', 'host', 'old-1', 'web');
  const rotated = {
    ...f.env,
    ENCRYPTION_KEY: keyB,
    ENCRYPTION_KEYS: `k2:${keyB},k1:${keyA}`,
  } as Env;
  await recordAudit(rotated, 'owner', 'host.update', 'host', 'new-1', 'web');
  const list = rows(f.sqlite);
  assert.deepEqual(list.map((row) => row.key_id), ['k1', 'k2']);
  assert.equal((await verifyAuditChain(rotated, 'owner')).valid, true);

  const onlyNew = { DB: f.env.DB, ENCRYPTION_KEY: keyB } as Env;
  const missingOld = await verifyAuditChain(onlyNew, 'owner');
  assert.equal(missingOld.valid, false);
  assert.ok(missingOld.tampered.some((item) => item.seq === 1 && /unknown_key/.test(item.reason)));

  const ring = await resolveAuditChainKey(rotated);
  assert.equal(ring.keyId, 'k2');
  assert.equal(ring.secret, keyB);
  const head = fallbackAuditChainHead('owner');
  const fields = await computeAuditChainFields(rotated, {
    id: 'manual', accountId: 'owner', action: 'host.update', targetType: 'host', targetId: null,
    createdAt: 1, source: null,
  }, head);
  assert.equal(fields.seq, 3);
  assert.equal(fields.prevHash, head.hash);
  commitFallbackAuditChainHead('owner', fields);
  assert.equal(fallbackAuditChainHead('owner').seq, 3);
});

test('AuditChainDO 串行化并发追加，并在存储丢失时从 D1 链头恢复', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const makeState = () => {
    const store = new Map<string, unknown>();
    return {
      storage: {
        async get(key: string) { return store.get(key); },
        async put(key: string, value: unknown) { store.set(key, value); },
      },
      store,
    };
  };
  const state = makeState();
  const object = new AuditChainDO(state as unknown as DurableObjectState, f.env);
  const makeRequest = (id: string) => new Request('https://audit-chain.internal/append', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id, accountId: 'owner', action: 'host.update', targetType: 'host', targetId: id,
      createdAt: 1000, source: 'web',
    }),
  });
  const [first, second] = await Promise.all([
    object.fetch(makeRequest('d1')).then((response) => response.json() as Promise<any>),
    object.fetch(makeRequest('d2')).then((response) => response.json() as Promise<any>),
  ]);
  assert.deepEqual([first.seq, second.seq].sort((left, right) => left - right), [1, 2]);
  assert.equal(second.prevHash, first.hash);
  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, true);
  assert.equal(verification.chained, 2);

  // 新 DO 实例存储为空：从 D1 audit_chain_heads 恢复链头后继续 seq=3。
  const recovered = new AuditChainDO(makeState() as unknown as DurableObjectState, f.env);
  const thirdResponse = await recovered.fetch(makeRequest('d3'));
  assert.equal(thirdResponse.status, 200);
  const third = await thirdResponse.json() as any;
  assert.equal(third.seq, 3);
  assert.equal(third.prevHash, verification.head!.hash);
  assert.equal((await verifyAuditChain(f.env, 'owner')).valid, true);

  const notFound = await recovered.fetch(new Request('https://audit-chain.internal/other'));
  assert.equal(notFound.status, 404);
  const invalidJson = await recovered.fetch(new Request('https://audit-chain.internal/append', {
    method: 'POST', body: '{bad',
  }));
  assert.equal(invalidJson.status, 400);
  const invalidRecord = await recovered.fetch(new Request('https://audit-chain.internal/append', {
    method: 'POST', body: JSON.stringify({ id: 'x' }),
  }));
  assert.equal(invalidRecord.status, 400);
});

test('AuditChainDO 写入失败返回 500 且不推进链头，后续追加可继续', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const state = {
    storage: {
      async get() { return undefined; },
      async put() {},
    },
  };
  let fail = true;
  const brokenEnv = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        if (fail && /^INSERT INTO audit_log/.test(sql)) throw new Error('D1 unavailable');
        return f.env.DB.prepare(sql);
      },
    },
  } as unknown as Env;
  const object = new AuditChainDO(state as unknown as DurableObjectState, brokenEnv);
  const request = new Request('https://audit-chain.internal/append', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'r1', accountId: 'owner', action: 'host.update', targetType: 'host', targetId: 'h1',
      createdAt: 1000, source: 'web',
    }),
  });
  const failed = await object.fetch(request);
  assert.equal(failed.status, 500);
  assert.equal(rows(f.sqlite).length, 0);
  fail = false;
  const ok = await object.fetch(new Request('https://audit-chain.internal/append', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'r1', accountId: 'owner', action: 'host.update', targetType: 'host', targetId: 'h1',
      createdAt: 1000, source: 'web',
    }),
  }));
  assert.equal(ok.status, 200);
  const fields = await ok.json() as any;
  assert.equal(fields.seq, 1);
  assert.equal((await verifyAuditChain(f.env, 'owner')).valid, true);
});

test('recordAuditBatch 与单条写入共用同一哈希链，字段语义不变且校验通过', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await recordAudit(f.env, 'owner', 'host.update', 'host', 'h0', 'web');
  await recordAuditBatch(f.env, 'owner', [
    { action: 'batch.exec', targetType: 'batch', targetId: 'job-1' },
    { action: 'batch.exec.host_ok', targetType: 'host', targetId: 'h1' },
    { action: 'dangerous_command', targetType: 'batch', targetId: 'job-2' },
  ], 'cli:CI');
  await recordAudit(f.env, 'owner', 'host.delete', 'host', 'h1', 'web');

  const list = rows(f.sqlite);
  assert.deepEqual(list.map((row) => row.seq), [1, 2, 3, 4, 5]);
  assert.equal(new Set(list.map((row) => row.id)).size, 5);
  assert.equal(list[0]!.prev_hash, GENESIS_HASH);
  for (let index = 1; index < list.length; index++) {
    assert.equal(list[index]!.prev_hash, list[index - 1]!.hash);
  }
  assert.equal(list.every((row) => typeof row.hash === 'string' && row.hash.length > 0), true);
  assert.equal(list.every((row) => typeof row.key_id === 'string' && row.key_id.length > 0), true);
  assert.deepEqual(list.slice(1, 4).map((row) => [row.action, row.target_type, row.target_id, row.source]), [
    ['batch.exec', 'batch', 'job-1', 'cli:CI'],
    ['batch.exec.host_ok', 'host', 'h1', 'cli:CI'],
    ['dangerous_command', 'batch', 'job-2', 'cli:CI'],
  ]);
  assert.equal(new Set(list.slice(1, 4).map((row) => row.created_at)).size, 1, '同批记录共享同一 created_at');

  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, true);
  assert.equal(verification.needsAttention, false);
  assert.equal(verification.reason, null);
  assert.equal(verification.checked, 5);
  assert.equal(verification.chained, 5);
  assert.equal(verification.legacy, 0);
  assert.equal(verification.endSeq, 5);

  // 篡改批量写入的任一链上行可被检出。
  const tamperedTarget = list[2]!;
  f.sqlite.prepare('UPDATE audit_log SET action = ? WHERE id = ?').run('batch.exec.host_failed', tamperedTarget.id);
  const tampered = await verifyAuditChain(f.env, 'owner');
  assert.equal(tampered.valid, false);
  assert.equal(tampered.needsAttention, true);
  assert.equal(tampered.reason, 'tampered:1');
  assert.ok(tampered.tampered.some((item) => item.id === tamperedTarget.id && /hash_mismatch/.test(item.reason)));
});

test('无 DO 绑定回退链并发单条/批量追加同样串行连续，超 40 条分段仍连续上链', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  await Promise.all([
    recordAudit(f.env, 'owner', 'host.update', 'host', 'h1', 'web'),
    recordAuditBatch(f.env, 'owner', [
      { action: 'batch.exec', targetType: 'batch', targetId: 'j1' },
      { action: 'batch.exec.host_ok', targetType: 'host', targetId: 'h2' },
    ], 'cli:CI'),
    recordAudit(f.env, 'owner', 'host.delete', 'host', 'h3', 'web'),
  ]);
  const concurrent = rows(f.sqlite);
  assert.equal(concurrent.length, 4);
  assert.deepEqual(concurrent.map((row) => row.seq), [1, 2, 3, 4]);
  assert.equal(concurrent[0]!.prev_hash, GENESIS_HASH);
  for (let index = 1; index < concurrent.length; index++) {
    assert.equal(concurrent[index]!.prev_hash, concurrent[index - 1]!.hash);
  }
  assert.equal((await verifyAuditChain(f.env, 'owner')).valid, true);

  const entries = Array.from({ length: 45 }, (_, index) => ({
    action: 'batch.exec.host_ok' as const,
    targetType: 'host',
    targetId: `h-${index}`,
  }));
  await recordAuditBatch(f.env, 'owner', entries, 'scheduled');
  const chained = rows(f.sqlite);
  assert.equal(chained.length, 49);
  assert.deepEqual(chained.map((row) => row.seq), Array.from({ length: 49 }, (_, index) => index + 1));
  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, true);
  assert.equal(verification.chained, 49);
  assert.equal(verification.endSeq, 49);
});

test('recordAudit/recordAuditBatch 经 AuditChainDO 并发混写仍保持链连续', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const store = new Map<string, unknown>();
  const state = {
    storage: {
      async get(key: string) { return store.get(key); },
      async put(key: string, value: unknown) { store.set(key, value); },
    },
  };
  const object = new AuditChainDO(state as unknown as DurableObjectState, f.env);
  const namespace = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: (request: Request) => object.fetch(request) }),
  };
  const env = { ...f.env, AUDIT_CHAIN: namespace } as unknown as Env;
  await Promise.all([
    recordAuditBatch(env, 'owner', [
      { action: 'batch.exec', targetType: 'batch', targetId: 'j1' },
      { action: 'batch.exec.host_ok', targetType: 'host', targetId: 'h1' },
    ], 'cli:CI'),
    recordAudit(env, 'owner', 'host.update', 'host', 'h2', 'web'),
    recordAuditBatch(env, 'owner', [
      { action: 'dangerous_command', targetType: 'batch', targetId: 'j2' },
    ], 'scheduled'),
    recordAudit(env, 'owner', 'host.delete', 'host', 'h3', 'web'),
  ]);
  const list = rows(f.sqlite);
  assert.equal(list.length, 5);
  assert.deepEqual(list.map((row) => row.seq), [1, 2, 3, 4, 5]);
  for (let index = 1; index < list.length; index++) {
    assert.equal(list[index]!.prev_hash, list[index - 1]!.hash);
  }
  const verification = await verifyAuditChain(env, 'owner');
  assert.equal(verification.valid, true);
  assert.equal(verification.checked, 5);
  assert.equal(verification.endSeq, 5);
});

test('AuditChainDO /append-batch 原子分配连续序号，失败不推进链头且非法批次返回 400', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const makeState = () => {
    const store = new Map<string, unknown>();
    return {
      storage: {
        async get(key: string) { return store.get(key); },
        async put(key: string, value: unknown) { store.set(key, value); },
      },
      store,
    };
  };
  const state = makeState();
  const object = new AuditChainDO(state as unknown as DurableObjectState, f.env);
  const appendBatch = (body: unknown) => new Request('https://audit-chain.internal/append-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const batch = await object.fetch(appendBatch({
    accountId: 'owner',
    records: [
      { id: 'b1', accountId: 'owner', action: 'batch.exec', targetType: 'batch', targetId: 'j1', createdAt: 1000, source: 'web' },
      { id: 'b2', accountId: 'owner', action: 'batch.exec.host_ok', targetType: 'host', targetId: 'h1', createdAt: 1000, source: 'web' },
    ],
  }));
  assert.equal(batch.status, 200);
  const body = await batch.json() as any;
  assert.equal(body.appended, 2);
  assert.deepEqual(body.fields.map((field: any) => field.seq), [1, 2]);
  assert.equal(body.fields[0].prevHash, GENESIS_HASH);
  assert.equal(body.fields[1].prevHash, body.fields[0].hash);
  assert.equal(body.head.seq, 2);
  assert.equal(body.head.hash, body.fields[1].hash);
  assert.deepEqual(rows(f.sqlite).map((row) => row.seq), [1, 2]);
  assert.equal((await verifyAuditChain(f.env, 'owner')).valid, true);

  // 并发单条与批量追加由 DO 队列串行化，序号连续且链头最终一致。
  const [single, concurrentBatch] = await Promise.all([
    object.fetch(new Request('https://audit-chain.internal/append', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 's3', accountId: 'owner', action: 'host.update', targetType: 'host', targetId: 'h2',
        createdAt: 2000, source: 'web',
      }),
    })),
    object.fetch(appendBatch({
      accountId: 'owner',
      records: [
        { id: 'b4', accountId: 'owner', action: 'batch.exec', targetType: 'batch', targetId: 'j2', createdAt: 3000, source: 'cli:CI' },
        { id: 'b5', accountId: 'owner', action: 'batch.exec.host_ok', targetType: 'host', targetId: 'h3', createdAt: 3000, source: 'cli:CI' },
      ],
    })),
  ]);
  assert.equal(single.status, 200);
  assert.equal(concurrentBatch.status, 200);
  const after = rows(f.sqlite);
  assert.deepEqual(after.map((row) => row.seq), [1, 2, 3, 4, 5]);
  assert.equal(after[0]!.prev_hash, GENESIS_HASH);
  const afterVerification = await verifyAuditChain(f.env, 'owner');
  assert.equal(afterVerification.valid, true);
  assert.equal(afterVerification.head!.seq, 5);

  for (const payload of [
    '{bad',
    { accountId: 'owner', records: [] },
    { accountId: 'owner', records: [{ id: 'x' }] },
    { accountId: 'owner', records: [{ id: 'x', accountId: 'other', action: 'host.update', targetType: 'host', createdAt: 1, targetId: null, source: null }] },
    { accountId: 'owner', records: [{ id: 'x', accountId: 'owner', action: 'host.update', targetType: 'host', createdAt: 1, targetId: 9, source: null }] },
  ]) {
    const invalid = await object.fetch(appendBatch(payload));
    assert.equal(invalid.status, 400, JSON.stringify(payload));
  }
  assert.equal(rows(f.sqlite).length, 5);

  // 批量 D1 写入失败：返回 500，不推进 DO 链头也不留下部分行；恢复后从 seq=6 继续。
  let fail = true;
  const brokenEnv = {
    ...f.env,
    DB: {
      prepare(sql: string) { return f.env.DB.prepare(sql); },
      async batch(statements: any[]) {
        if (fail) throw new Error('D1 unavailable');
        return Promise.all(statements.map((statement) => statement.run()));
      },
    },
  } as unknown as Env;
  const brokenObject = new AuditChainDO(makeState() as unknown as DurableObjectState, brokenEnv);
  const brokenRecords = [
    { id: 'b6', accountId: 'owner', action: 'batch.exec', targetType: 'batch', targetId: 'j3', createdAt: 4000, source: 'web' },
    { id: 'b7', accountId: 'owner', action: 'batch.exec.host_ok', targetType: 'host', targetId: 'h4', createdAt: 4000, source: 'web' },
  ];
  const failed = await brokenObject.fetch(appendBatch({ accountId: 'owner', records: brokenRecords }));
  assert.equal(failed.status, 500);
  assert.equal(rows(f.sqlite).length, 5);
  fail = false;
  const recovered = await brokenObject.fetch(appendBatch({ accountId: 'owner', records: brokenRecords }));
  assert.equal(recovered.status, 200);
  const recoveredBody = await recovered.json() as any;
  assert.deepEqual(recoveredBody.fields.map((field: any) => field.seq), [6, 7]);
  assert.equal((await verifyAuditChain(f.env, 'owner')).valid, true);
});

test('recordAuditBatch 链写入失败保持 fail-safe：不抛出且不写入半截记录', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const requests: string[] = [];
  const env = {
    ...f.env,
    AUDIT_CHAIN: {
      idFromName: (name: string) => name,
      get: () => ({
        async fetch(request: Request) {
          const body = await request.json() as any;
          requests.push(`${new URL(request.url).pathname}:${body.records.length}`);
          return Response.json({ error: 'audit chain unavailable' }, { status: 500 });
        },
      }),
    },
  } as unknown as Env;
  await recordAuditBatch(env, 'owner', [
    { action: 'batch.exec', targetType: 'batch', targetId: 'j1' },
    { action: 'batch.exec.host_ok', targetType: 'host', targetId: 'h1' },
  ], 'web');
  assert.deepEqual(requests, ['/append-batch:2']);
  assert.equal(rows(f.sqlite).length, 0);
  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, true);
  assert.equal(verification.checked, 0);
});

test('verifyAuditChain 绑定 AUDIT_CHAIN 时交叉校验 DO 存储锚点与 D1 链头', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  resetAuditChainFallbackForTests();
  for (let index = 0; index < 3; index++) {
    await recordAudit(f.env, 'owner', 'host.update', 'host', `h-${index}`, 'web');
  }
  const list = rows(f.sqlite);
  const anchorHead = list[2]!;
  const { env, requests } = withAnchorStub(f.env, (request) => {
    const url = new URL(request.url);
    assert.equal(request.method, 'GET');
    assert.equal(url.pathname, '/head');
    assert.equal(url.searchParams.get('accountId'), 'owner');
    return anchorHeadJson('owner', 'storage', 3, anchorHead.hash, anchorHead.key_id);
  });
  const verification = await verifyAuditChain(env, 'owner');
  assert.equal(verification.valid, true);
  assert.equal(verification.needsAttention, false);
  assert.equal(verification.reason, null);
  assert.deepEqual(verification.anchor, {
    bound: true, source: 'storage', seq: 3, hash: anchorHead.hash, matches: true,
  });
  assert.equal(requests.length, 1);
});

test('verifyAuditChain 检测 D1 链头回滚/截断与哈希改写（anchor_mismatch）', async (context) => {
  {
    const f = fixture(); context.after(() => f.sqlite.close());
    resetAuditChainFallbackForTests();
    for (let index = 0; index < 3; index++) {
      await recordAudit(f.env, 'owner', 'host.update', 'host', `h-${index}`, 'web');
    }
    const list = rows(f.sqlite);
    const anchorHead = list[2]!;
    // D1 侧回滚/截断：删除 seq 2/3 并把 D1 链头改回 seq=1（链自身仍自洽，仅锚点能发现）。
    f.sqlite.prepare('DELETE FROM audit_log WHERE seq IN (2, 3)').run();
    f.sqlite.prepare('UPDATE audit_chain_heads SET seq = 1, hash = ? WHERE account_id = ?').run(list[0]!.hash, 'owner');
    const { env } = withAnchorStub(f.env, () => anchorHeadJson('owner', 'storage', 3, anchorHead.hash, anchorHead.key_id));
    const verification = await verifyAuditChain(env, 'owner');
    assert.equal(verification.valid, false);
    assert.equal(verification.reason, 'tampered:1');
    assert.deepEqual(verification.anchor, {
      bound: true, source: 'storage', seq: 3, hash: anchorHead.hash, matches: false,
    });
    assert.ok(verification.tampered.some(
      (item) => item.id === 'anchor' && item.seq === 3 && item.reason === 'anchor_mismatch',
    ));
  }
  {
    const f = fixture(); context.after(() => f.sqlite.close());
    resetAuditChainFallbackForTests();
    await recordAudit(f.env, 'owner', 'host.update', 'host', 'h-0', 'web');
    const list = rows(f.sqlite);
    const anchorHead = list[0]!;
    // D1 链头 seq 相同但 hash 被改写。
    f.sqlite.prepare('UPDATE audit_chain_heads SET hash = ? WHERE account_id = ?').run('forged-head', 'owner');
    const { env } = withAnchorStub(f.env, () => anchorHeadJson('owner', 'storage', 1, anchorHead.hash, anchorHead.key_id));
    const verification = await verifyAuditChain(env, 'owner');
    assert.equal(verification.valid, false);
    assert.deepEqual(verification.anchor, {
      bound: true, source: 'storage', seq: 1, hash: anchorHead.hash, matches: false,
    });
    assert.ok(verification.tampered.some(
      (item) => item.id === 'anchor' && item.seq === 1 && item.reason === 'anchor_mismatch',
    ));
  }
});

test('verifyAuditChain 检测绕过 DO 追加导致 D1 链头领先锚点（anchor_ahead）', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  resetAuditChainFallbackForTests();
  for (let index = 0; index < 3; index++) {
    await recordAudit(f.env, 'owner', 'host.update', 'host', `h-${index}`, 'web');
  }
  const list = rows(f.sqlite);
  const anchorHead = list[1]!;
  const { env } = withAnchorStub(f.env, () => anchorHeadJson('owner', 'storage', 2, anchorHead.hash, anchorHead.key_id));
  const verification = await verifyAuditChain(env, 'owner');
  assert.equal(verification.valid, false);
  assert.equal(verification.needsAttention, true);
  assert.equal(verification.reason, 'tampered:1');
  assert.deepEqual(verification.anchor, {
    bound: true, source: 'storage', seq: 2, hash: anchorHead.hash, matches: false,
  });
  assert.ok(verification.tampered.some(
    (item) => item.id === 'anchor' && item.seq === 3 && item.reason === 'anchor_ahead',
  ));
});

test('verifyAuditChain 在 DO 存储为空回退 D1 或 genesis 时不误报篡改', async (context) => {
  {
    const f = fixture(); context.after(() => f.sqlite.close());
    const { env } = withAnchorStub(f.env, () => anchorHeadJson('owner', 'genesis', 0, GENESIS_HASH));
    const verification = await verifyAuditChain(env, 'owner');
    assert.equal(verification.valid, true);
    assert.deepEqual(verification.anchor, {
      bound: true, source: 'genesis', seq: 0, hash: GENESIS_HASH, matches: true,
    });
  }
  {
    const f = fixture(); context.after(() => f.sqlite.close());
    resetAuditChainFallbackForTests();
    for (let index = 0; index < 2; index++) {
      await recordAudit(f.env, 'owner', 'host.update', 'host', `h-${index}`, 'web');
    }
    const last = rows(f.sqlite).at(-1)!;
    const { env } = withAnchorStub(f.env, () => anchorHeadJson('owner', 'd1', 2, last.hash, last.key_id));
    const verification = await verifyAuditChain(env, 'owner');
    assert.equal(verification.valid, true);
    assert.deepEqual(verification.anchor, {
      bound: true, source: 'd1', seq: 2, hash: last.hash, matches: true,
    });
  }
});

test('verifyAuditChain 在 DO 锚点不可达/非 2xx/响应异常/超时时标记 unavailable 且不影响原 valid 结论', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  resetAuditChainFallbackForTests();
  await recordAudit(f.env, 'owner', 'host.update', 'host', 'h-0', 'web');
  const unavailableCases: Array<(request: Request) => Promise<Response> | Response> = [
    () => { throw new Error('DO unavailable'); },
    () => new Response('upstream failed', { status: 500 }),
    () => new Response('not json', { status: 200 }),
    () => Response.json({ accountId: 'owner', seq: 1, hash: 'h', source: 'bogus' }),
    () => Response.json({ accountId: 'other', seq: 1, hash: 'h', source: 'storage' }),
    () => new Promise<Response>(() => {}),
  ];
  for (const respond of unavailableCases) {
    const { env } = withAnchorStub(f.env, respond);
    const verification = await verifyAuditChain(env, 'owner');
    assert.equal(verification.valid, true);
    assert.equal(verification.needsAttention, false);
    assert.equal(verification.reason, null);
    assert.deepEqual(verification.tampered, []);
    assert.deepEqual(verification.anchor, {
      bound: true, source: 'unavailable', seq: null, hash: null, matches: true,
    });
  }
});

test('AuditChainDO GET /head 返回存储锚点、回退 D1 或 genesis，并拒绝非法请求', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const makeState = () => {
    const store = new Map<string, unknown>();
    return {
      storage: {
        async get(key: string) { return store.get(key); },
        async put(key: string, value: unknown) { store.set(key, value); },
      },
      store,
    };
  };
  const object = new AuditChainDO(makeState() as unknown as DurableObjectState, f.env);
  const headRequest = (accountId: string, init?: RequestInit) => new Request(
    `https://audit-chain.internal/head?accountId=${encodeURIComponent(accountId)}`, init,
  );

  // 空存储 + 无 D1 链头 → genesis。
  const genesis = await object.fetch(headRequest('owner'));
  assert.equal(genesis.status, 200);
  assert.deepEqual(await genesis.json(), {
    accountId: 'owner', seq: 0, hash: GENESIS_HASH, keyId: null, source: 'genesis',
  });

  // 追加一条后存储命中 → storage。
  const appended = await object.fetch(new Request('https://audit-chain.internal/append', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'head-1', accountId: 'owner', action: 'host.update', targetType: 'host', targetId: 'h1',
      createdAt: 1000, source: 'web',
    }),
  }));
  assert.equal(appended.status, 200);
  const fields = await appended.json() as any;
  const stored = await object.fetch(headRequest('owner'));
  assert.equal(stored.status, 200);
  assert.deepEqual(await stored.json(), {
    accountId: 'owner', seq: 1, hash: fields.hash, keyId: fields.keyId, source: 'storage',
  });

  // 存储中的链头属于其它账户时不复用，回退 D1（无行则 genesis）。
  const other = await object.fetch(headRequest('other'));
  assert.deepEqual(await other.json(), {
    accountId: 'other', seq: 0, hash: GENESIS_HASH, keyId: null, source: 'genesis',
  });

  // 新 DO 实例存储为空：回退读取 D1 audit_chain_heads → d1。
  const recovered = new AuditChainDO(makeState() as unknown as DurableObjectState, f.env);
  const fromD1 = await recovered.fetch(headRequest('owner'));
  assert.equal(fromD1.status, 200);
  assert.deepEqual(await fromD1.json(), {
    accountId: 'owner', seq: 1, hash: fields.hash, keyId: fields.keyId, source: 'd1',
  });

  // 非法请求：缺少/空 accountId 400，非 GET 405，未知路径 404。
  assert.equal((await object.fetch(new Request('https://audit-chain.internal/head'))).status, 400);
  assert.equal((await object.fetch(headRequest(''))).status, 400);
  assert.equal((await object.fetch(headRequest('owner', { method: 'POST' }))).status, 405);
  assert.equal((await object.fetch(headRequest('owner', { method: 'DELETE' }))).status, 405);
  assert.equal((await object.fetch(new Request('https://audit-chain.internal/head/extra'))).status, 404);
});

test('GET /api/audit/verify 需要 manage 令牌，返回链校验结果', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  resetAuditChainFallbackForTests();
  await recordAudit(f.env, 'owner', 'host.update', 'host', 'h1', 'web');
  const manage = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Auditor',
    actions: ['manage'], hostIds: null, expiresInDays: 7,
  });
  const read = await createCliToken(f.env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Reader',
    actions: ['read'], hostIds: null, expiresInDays: 7,
  });
  const response = await worker.fetch(new Request(`${origin}/api/audit/verify`, {
    headers: { Authorization: `Bearer ${manage.token}` },
  }), f.env);
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.valid, true);
  assert.equal(body.checked, 1);

  const forbidden = await worker.fetch(new Request(`${origin}/api/audit/verify`, {
    headers: { Authorization: `Bearer ${read.token}` },
  }), f.env);
  assert.equal(forbidden.status, 403);
  const anonymous = await worker.fetch(new Request(`${origin}/api/audit/verify`), f.env);
  assert.equal(anonymous.status, 401);
});
