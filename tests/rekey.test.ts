import assert from 'node:assert/strict';
import { test } from 'node:test';
import { base64, ciphertextHeader, clearCryptoKeyCache, decryptHost, encryptHost } from '../src/accounts/crypto.ts';
import {
  ENCRYPTED_TABLES, reencryptAll, type RekeyDatabase, type RekeyRow, type RekeyTableSpec,
} from '../scripts/rekey.ts';

const oldKey = Buffer.alloc(32, 11).toString('base64');
const newKey = Buffer.alloc(32, 12).toString('base64');
const rotating = { ENCRYPTION_KEYS: `new:${newKey},old:${oldKey}` };
const newOnly = { ENCRYPTION_KEYS: `new:${newKey}` };
const oldOnly = { ENCRYPTION_KEYS: `old:${oldKey}` };
const specByTable = new Map(ENCRYPTED_TABLES.map((spec) => [spec.table, spec]));

async function makeV1(value: unknown, secret: string, accountId: string, hostId: string): Promise<string> {
  const keyBytes = Uint8Array.from(Buffer.from(secret, 'base64'));
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoder = new TextEncoder();
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv, additionalData: encoder.encode(`edgessh:v1:${accountId}:${hostId}`),
  }, key, encoder.encode(JSON.stringify(value)));
  return `v1.${base64(iv)}.${base64(new Uint8Array(ciphertext))}`;
}

interface StoredRow { accountId: string; ciphertext: string }

class FakeTable {
  rows = new Map<string, StoredRow>();
  updates = 0;
}

class FakeDatabase implements RekeyDatabase {
  tables = new Map<string, FakeTable>();
  updateCalls = 0;
  /** 返回 true 时模拟写入前的并发篡改；返回字符串时以该值代替真实写入。 */
  onUpdate?: (spec: RekeyTableSpec, row: RekeyRow, next: string) => 'skip' | 'corrupt' | { conflictCiphertext: string } | undefined;
  onRead?: (spec: RekeyTableSpec, id: string) => { value: string | undefined } | 'throw' | undefined;
  readCalls = 0;

  ensureTable(name: string): FakeTable {
    let table = this.tables.get(name);
    if (!table) {
      table = new FakeTable();
      this.tables.set(name, table);
    }
    return table;
  }

  async listExistingTables(): Promise<ReadonlySet<string>> {
    return new Set(this.tables.keys());
  }

  async selectBatch(spec: RekeyTableSpec, afterId: string, limit: number): Promise<RekeyRow[]> {
    const table = this.tables.get(spec.table);
    if (!table) return [];
    return [...table.rows.entries()]
      .filter(([id]) => id > afterId)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, limit)
      .map(([id, row]) => ({ id, accountId: row.accountId, ciphertext: row.ciphertext }));
  }

  async updatePayload(spec: RekeyTableSpec, row: RekeyRow, nextCiphertext: string): Promise<number> {
    this.updateCalls++;
    const table = this.tables.get(spec.table);
    if (!table) return 0;
    const type = this.onUpdate?.(spec, row, nextCiphertext);
    if (type === 'skip') return 0;
    if (type && typeof type === 'object') {
      // 并发修改：把当前密文换成另一个值，后续 readPayload 返回它。
      table.rows.set(row.id, { accountId: row.accountId, ciphertext: type.conflictCiphertext });
      return 0;
    }
    const current = table.rows.get(row.id);
    if (!current || current.ciphertext !== row.ciphertext) return 0;
    table.updates++;
    table.rows.set(row.id, {
      accountId: row.accountId,
      ciphertext: type === 'corrupt' ? `${nextCiphertext.slice(0, 5)}corrupted` : nextCiphertext,
    });
    return 1;
  }

  async readPayload(spec: RekeyTableSpec, id: string): Promise<string | undefined> {
    this.readCalls++;
    const override = this.onRead?.(spec, id);
    if (override === 'throw') throw new Error('simulated read error');
    if (override && typeof override === 'object') return override.value;
    return this.tables.get(spec.table)?.rows.get(id)?.ciphertext;
  }
}

async function seed(
  db: FakeDatabase, table: string, id: string, accountId: string, payload: unknown, keys: Parameters<typeof encryptHost>[1],
): Promise<string> {
  const spec = specByTable.get(table)!;
  const ciphertext = await encryptHost(payload, keys, accountId, spec.aadId({ id, accountId }));
  db.ensureTable(table).rows.set(id, { accountId, ciphertext });
  return ciphertext;
}

async function seedV1(
  db: FakeDatabase, table: string, id: string, accountId: string, payload: unknown, secret: string,
): Promise<string> {
  const spec = specByTable.get(table)!;
  const ciphertext = await makeV1(payload, secret, accountId, spec.aadId({ id, accountId }));
  db.ensureTable(table).rows.set(id, { accountId, ciphertext });
  return ciphertext;
}

test.beforeEach(() => clearCryptoKeyCache());

test('重加密覆盖全部存密文表：v1 与旧 kid 转为写密钥，已是写密钥的行跳过', async () => {
  const db = new FakeDatabase();
  const payloads = new Map<string, unknown>();
  const ids: Array<[string, string]> = [
    ['hosts', 'host-1'], ['keychain', 'key-1'], ['snippets', 'snip-1'],
    ['forward_rules', 'rule-1'], ['workspace_security', 'owner-a'], ['account_metadata_index', 'owner-a'],
  ];
  for (const [table, id] of ids) {
    const payload = { table, id, secret: `secret-${table}` };
    payloads.set(`${table}:${id}`, payload);
    await seed(db, table, id, 'owner-a', payload, oldOnly);
  }
  // 额外：v1 旧格式、以及已是写密钥的行。
  const v1Payload = { legacy: true };
  await seedV1(db, 'hosts', 'host-v1', 'owner-a', v1Payload, oldKey);
  payloads.set('hosts:host-v1', v1Payload);
  const alreadyNew = await seed(db, 'hosts', 'host-new', 'owner-a', { fresh: true }, newOnly);
  const v1Ciphertext = db.tables.get('hosts')!.rows.get('host-v1')!.ciphertext;
  assert.deepEqual(ciphertextHeader(v1Ciphertext), { version: 'v1' });

  const report = await reencryptAll({ db, keys: rotating, batchSize: 2 });
  assert.equal(report.dryRun, false);
  assert.equal(report.activeKid, 'new');
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.missingTables, []);
  assert.equal(report.totals.scanned, 8);
  assert.equal(report.totals.skipped, 1);
  assert.equal(report.totals.rotated, 7);
  assert.equal(report.totals.failed, 0);
  assert.equal(report.tables.length, 6);

  // 所有行都能只用新写密钥解密，内容不变。
  for (const [table, id] of [...ids, ['hosts', 'host-v1'] as [string, string]]) {
    const stored = db.tables.get(table)!.rows.get(id)!.ciphertext;
    const spec = specByTable.get(table)!;
    assert.equal(ciphertextHeader(stored)?.version, 'v2');
    assert.equal((ciphertextHeader(stored) as { kid: string }).kid, 'new');
    assert.deepEqual(
      await decryptHost(stored, newOnly, 'owner-a', spec.aadId({ id, accountId: 'owner-a' })),
      payloads.get(`${table}:${id}`),
    );
  }
  // 已是写密钥的行完全不被写入。
  assert.equal(db.tables.get('hosts')!.rows.get('host-new')!.ciphertext, alreadyNew);
  assert.equal(db.tables.get('hosts')!.updates, 2);
});

test('幂等：重复运行跳过已重加密的行，不再写入', async () => {
  const db = new FakeDatabase();
  await seedV1(db, 'hosts', 'h1', 'owner', { password: 'a' }, oldKey);
  await seed(db, 'keychain', 'k1', 'owner', { privateKey: 'b' }, { ENCRYPTION_KEYS: `old:${oldKey}` });

  const first = await reencryptAll({ db, keys: rotating });
  assert.equal(first.totals.rotated, 2);
  const updatesAfterFirst = db.updateCalls;

  const second = await reencryptAll({ db, keys: rotating });
  assert.equal(second.totals.scanned, 2);
  assert.equal(second.totals.skipped, 2);
  assert.equal(second.totals.wouldRotate, 0);
  assert.equal(second.totals.rotated, 0);
  assert.equal(second.totals.failed, 0);
  assert.equal(db.updateCalls, updatesAfterFirst);
});

test('dry-run 只校验并统计待重加密行，不写入任何数据', async () => {
  const db = new FakeDatabase();
  const original = await seedV1(db, 'hosts', 'h1', 'owner', { password: 'a' }, oldKey);
  await seed(db, 'snippets', 's1', 'owner', { content: 'b' }, { ENCRYPTION_KEYS: `old:${oldKey}` });
  await seed(db, 'hosts', 'bad', 'owner', { password: 'c' }, { ENCRYPTION_KEYS: `other:${newKey}` });

  const report = await reencryptAll({ db, keys: rotating, dryRun: true });
  assert.equal(report.dryRun, true);
  assert.equal(report.totals.scanned, 3);
  assert.equal(report.totals.wouldRotate, 2);
  assert.equal(report.totals.rotated, 0);
  assert.equal(report.totals.failed, 1);
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].table, 'hosts');
  assert.equal(report.failures[0].id, 'bad');
  assert.equal(db.updateCalls, 0);
  assert.equal(db.tables.get('hosts')!.rows.get('h1')!.ciphertext, original);
});

test('单行解密失败不影响其他行，失败行保持原样并可续跑', async () => {
  const db = new FakeDatabase();
  const goodOriginal = await seedV1(db, 'hosts', 'h-good', 'owner', { password: 'good' }, oldKey);
  await seed(db, 'hosts', 'h-good-2', 'owner', { password: 'good-2' }, { ENCRYPTION_KEYS: `old:${oldKey}` });
  // 密文被损坏（截断）。
  const broken = goodOriginal.slice(0, goodOriginal.length - 4);
  db.tables.get('hosts')!.rows.set('h-broken', { accountId: 'owner', ciphertext: broken });
  await seed(db, 'keychain', 'k-good', 'owner', { privateKey: 'key' }, { ENCRYPTION_KEYS: `old:${oldKey}` });

  // host 的 AAD 必须是 id；用错 account 写入的行揭示 AAD 不匹配。
  await seed(db, 'hosts', 'h-wrong-account', 'other-owner', { password: 'x' }, oldOnly);
  // 手动把 account_id 改成 owner，密文仍是 other-owner 的 AAD。
  const row = db.tables.get('hosts')!.rows.get('h-wrong-account')!;
  db.tables.get('hosts')!.rows.set('h-wrong-account', { accountId: 'owner', ciphertext: row.ciphertext });

  const report = await reencryptAll({ db, keys: rotating });
  assert.equal(report.failures.length, 2);
  assert.deepEqual(report.failures.map((failure) => failure.id).sort(), ['h-broken', 'h-wrong-account']);
  assert.ok(report.failures.every((failure) => failure.reason.startsWith('decrypt failed:')));
  assert.equal(report.failures.some((failure) => failure.reason.includes(oldKey)), false);
  assert.equal(report.totals.rotated, 3);
  assert.equal(db.tables.get('hosts')!.rows.get('h-broken')!.ciphertext, broken);

  // 修复失败行后可重跑续跑：已成功的行跳过，修复后的行被重加密。
  db.tables.get('hosts')!.rows.set('h-broken', {
    accountId: 'owner',
    ciphertext: await encryptHost({ password: 'recovered' }, { ENCRYPTION_KEYS: `old:${oldKey}` }, 'owner', 'h-broken'),
  });
  const resumed = await reencryptAll({ db, keys: rotating });
  assert.equal(resumed.failures.length, 1);
  assert.equal(resumed.failures[0].id, 'h-wrong-account');
  assert.equal(resumed.totals.skipped, 3);
  assert.equal(resumed.totals.rotated, 1);
});

test('回读校验发现写入内容不一致时记为失败并尽力恢复原密文', async () => {
  const db = new FakeDatabase();
  const original = await seedV1(db, 'hosts', 'h1', 'owner', { password: 'original' }, oldKey);
  const tampered = await encryptHost({ password: 'tampered' }, newOnly, 'owner', 'h1');
  let reads = 0;
  db.onRead = (spec, id) => {
    // 首次读取（写入后的回读校验）返回另一份用写密钥加密的密文，模拟写入被破坏；
    // 后续读取（含回滚）返回真实存储值。
    if (spec.table === 'hosts' && id === 'h1' && reads++ === 0) return { value: tampered };
    return;
  };

  const report = await reencryptAll({ db, keys: rotating });
  assert.equal(report.totals.rotated, 0);
  assert.equal(report.totals.failed, 1);
  assert.match(report.failures[0].reason, /^verification failed: decrypted payload differs from original/);
  // 校验失败后回滚为原密文。
  assert.equal(db.tables.get('hosts')!.rows.get('h1')!.ciphertext, original);
});

test('回读校验失败且无法恢复时仍记录失败并继续其他行', async () => {
  const db = new FakeDatabase();
  await seedV1(db, 'hosts', 'h1', 'owner', { password: 'a' }, oldKey);
  await seedV1(db, 'hosts', 'h2', 'owner', { password: 'b' }, oldKey);
  db.onUpdate = (spec, row) => {
    if (row.id === 'h1') return 'corrupt';
    return;
  };
  const report = await reencryptAll({ db, keys: rotating });
  assert.equal(report.totals.failed, 1);
  assert.equal(report.failures[0].id, 'h1');
  assert.match(report.failures[0].reason, /verification failed:/);
  assert.equal(report.totals.rotated, 1);
  assert.equal((ciphertextHeader(db.tables.get('hosts')!.rows.get('h2')!.ciphertext) as { kid: string }).kid, 'new');
});

test('并发修改：已被并行重加密或删除的行记为跳过，被改成其他内容的行记为失败', async () => {
  const db = new FakeDatabase();
  await seedV1(db, 'hosts', 'h-deleted', 'owner', { a: 1 }, oldKey);
  await seedV1(db, 'hosts', 'h-concurrent-new', 'owner', { a: 2 }, oldKey);
  await seedV1(db, 'hosts', 'h-concurrent-other', 'owner', { a: 3 }, oldKey);
  await seedV1(db, 'hosts', 'h-ok', 'owner', { a: 4 }, oldKey);
  const concurrentNew = await encryptHost({ a: 2 }, newOnly, 'owner', 'h-concurrent-new');
  db.onUpdate = (spec, row) => {
    if (spec.table !== 'hosts') return;
    if (row.id === 'h-deleted') {
      db.tables.get('hosts')!.rows.delete(row.id);
      return 'skip';
    }
    if (row.id === 'h-concurrent-new') {
      db.tables.get('hosts')!.rows.set(row.id, { accountId: row.accountId, ciphertext: concurrentNew });
      return 'skip';
    }
    if (row.id === 'h-concurrent-other') return 'skip';
    return;
  };

  const report = await reencryptAll({ db, keys: rotating });
  assert.equal(report.totals.scanned, 4);
  assert.equal(report.totals.rotated, 1);
  assert.equal(report.totals.skipped, 2);
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].id, 'h-concurrent-other');
  assert.match(report.failures[0].reason, /^concurrent modification:/);
  assert.equal(
    (ciphertextHeader(db.tables.get('hosts')!.rows.get('h-ok')!.ciphertext) as { kid: string }).kid, 'new',
  );
});

test('表不存在时跳过并记录，表级统计与分页处理完整', async () => {
  const db = new FakeDatabase();
  for (let index = 0; index < 7; index++) {
    await seedV1(db, 'hosts', `host-${index}`, 'owner', { index }, oldKey);
  }
  const report = await reencryptAll({ db, keys: rotating, batchSize: 2 });
  assert.equal(report.tables.length, 1);
  assert.equal(report.tables[0].table, 'hosts');
  assert.equal(report.tables[0].rotated, 7);
  assert.deepEqual(report.missingTables, ['keychain', 'snippets', 'forward_rules', 'workspace_security', 'account_metadata_index']);
  for (let index = 0; index < 7; index++) {
    const spec = specByTable.get('hosts')!;
    const decrypted = await decryptHost(
      db.tables.get('hosts')!.rows.get(`host-${index}`)!.ciphertext, newOnly, 'owner', spec.aadId({ id: `host-${index}`, accountId: 'owner' }),
    );
    assert.deepEqual(decrypted, { index });
  }
});

test('单密钥字符串配置会把 v1 规范化为带派生 kid 的 v2，且仍可解密', async () => {
  const db = new FakeDatabase();
  await seedV1(db, 'hosts', 'h1', 'owner', { password: 'a' }, oldKey);
  const report = await reencryptAll({ db, keys: oldKey });
  assert.equal(report.totals.rotated, 1);
  const stored = db.tables.get('hosts')!.rows.get('h1')!.ciphertext;
  const header = ciphertextHeader(stored);
  assert.equal(header?.version, 'v2');
  assert.equal((header as { kid: string }).kid, report.activeKid);
  assert.deepEqual(await decryptHost(stored, oldKey, 'owner', 'h1'), { password: 'a' });
  // 再跑一次：已是写密钥，全部跳过。
  const again = await reencryptAll({ db, keys: oldKey });
  assert.equal(again.totals.skipped, 1);
  assert.equal(again.totals.rotated, 0);
});
