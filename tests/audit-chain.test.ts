import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

import {
  GENESIS_HASH, canonicalAuditRecord, commitFallbackAuditChainHead, computeAuditChainFields, computeAuditHash,
  fallbackAuditChainHead, resetAuditChainFallbackForTests, resolveAuditChainKey, verifyAuditChain,
} from '../src/accounts/audit-chain.ts';
import { recordAudit } from '../src/accounts/audit.ts';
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
  const sqlite = new DatabaseSync(':memory:');
  for (const name of [
    '0001_accounts.sql', '0002_workspace_state.sql', '0005_keychain.sql', '0006_security_audit.sql',
    '0007_access_admin.sql', '0008_cli_auth_codes.sql', '0009_cli_tokens.sql', '0010_host_metadata.sql',
    '0011_rate_limits.sql', '0012_audit_retention.sql', '0013_cli_token_last_used.sql',
    '0014_revoked_sessions.sql', '0015_audit_source.sql', '0016_metadata_index.sql',
    '0020_audit_chain_and_recordings.sql',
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

test('规范序列化与 HMAC 哈希确定、字段顺序无关且随任一字段变化', async () => {
  const record = {
    id: 'a1', accountId: 'owner', action: 'host.update', targetType: 'host', targetId: 'h1',
    createdAt: 1000, source: 'web', seq: 1, prevHash: GENESIS_HASH,
  };
  const canonical = canonicalAuditRecord(record);
  assert.equal(canonical, JSON.stringify([
    1, 'a1', 'owner', 'host.update', 'host', 'h1', 1000, 'web', GENESIS_HASH,
  ]));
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
  assert.equal(verification.checked, 3);
  assert.equal(verification.chained, 3);
  assert.equal(verification.legacy, 0);
  assert.equal(verification.trimmed, false);
  assert.equal(verification.startSeq, 1);
  assert.equal(verification.endSeq, 3);
  assert.deepEqual(verification.head, { seq: 3, hash: list[2].hash, keyId: list[2].key_id });
  assert.deepEqual(verification.tampered, []);

  const head = f.sqlite.prepare('SELECT seq, hash, key_id FROM audit_chain_heads WHERE account_id = ?').get('owner') as any;
  assert.equal(head.seq, 3);
  assert.equal(head.hash, list[2].hash);
  assert.equal(head.key_id, list[2].key_id);
});

test('旧的无链审计记录标记为 legacy，不阻塞新链校验', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  resetAuditChainFallbackForTests();
  f.sqlite.prepare(`INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at, source)
    VALUES ('legacy', 'owner', 'auth.login', 'auth', 'github', 500, 'web')`).run();
  await recordAudit(f.env, 'owner', 'host.create', 'host', 'h1', 'web');
  const verification = await verifyAuditChain(f.env, 'owner');
  assert.equal(verification.valid, true);
  assert.equal(verification.chained, 1);
  assert.equal(verification.legacy, 1);
  assert.equal(verification.startSeq, 1);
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
