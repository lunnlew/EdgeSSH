import type { Env } from '../types.ts';
import { base64, deriveSigningKey, resolveEncryptionKeys } from './crypto.ts';

/** 链首前驱哈希（固定 64 个 0，不参与 HMAC 密钥材料）。 */
export const GENESIS_HASH = '0'.repeat(64);
const AUDIT_CHAIN_INFO = 'audit-chain:v1';
const encoder = new TextEncoder();

export interface AuditChainRecordInput {
  id: string;
  accountId: string;
  action: string;
  targetType: string;
  targetId: string | null;
  createdAt: number;
  source: string | null;
}

export interface AuditChainHead {
  seq: number;
  hash: string;
  keyId: string | null;
}

export interface AuditChainFields extends AuditChainHead {
  prevHash: string;
}

export interface AuditChainEnv {
  ENCRYPTION_KEY?: string;
  ENCRYPTION_KEYS?: string;
}

export interface AuditLogRow {
  id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  created_at: number;
  source: string | null;
  seq: number | null;
  prev_hash: string | null;
  hash: string | null;
  key_id: string | null;
}

export interface AuditChainVerification {
  valid: boolean;
  checked: number;
  chained: number;
  legacy: number;
  trimmed: boolean;
  startSeq: number | null;
  endSeq: number | null;
  head: AuditChainHead | null;
  tampered: Array<{ id: string; seq: number | null; reason: string }>;
}

/**
 * 规范序列化：字段顺序固定，避免 JSON 属性顺序差异导致不同实现算出不同哈希。
 * 数组形式同时避免 undefined 字段被省略造成歧义（source/targetId 显式使用 null）。
 */
export function canonicalAuditRecord(record: AuditChainRecordInput & { seq: number; prevHash: string }): string {
  return JSON.stringify([
    record.seq,
    record.id,
    record.accountId,
    record.action,
    record.targetType,
    record.targetId,
    record.createdAt,
    record.source,
    record.prevHash,
  ]);
}

async function chainSigningKey(secret: string): Promise<CryptoKey> {
  return deriveSigningKey(secret, AUDIT_CHAIN_INFO);
}

/** HMAC-SHA256(chainKey, canonical(record))，输出 Base64。 */
export async function computeAuditHash(
  secret: string,
  record: AuditChainRecordInput & { seq: number; prevHash: string },
): Promise<string> {
  const signature = await crypto.subtle.sign('HMAC', await chainSigningKey(secret), encoder.encode(canonicalAuditRecord(record)));
  return base64(new Uint8Array(signature));
}

export async function resolveAuditChainKey(env: AuditChainEnv): Promise<{ keyId: string; secret: string }> {
  const ring = await resolveEncryptionKeys(env);
  const secret = ring.keys.get(ring.activeKid);
  if (!secret) throw new Error('Active encryption key is unavailable');
  return { keyId: ring.activeKid, secret };
}

export async function computeAuditChainFields(
  env: AuditChainEnv,
  record: AuditChainRecordInput,
  head: AuditChainHead,
): Promise<AuditChainFields> {
  const { keyId, secret } = await resolveAuditChainKey(env);
  const seq = head.seq + 1;
  const prevHash = head.hash;
  const hash = await computeAuditHash(secret, { ...record, seq, prevHash });
  return { seq, prevHash, hash, keyId };
}

/**
 * 无 AUDIT_CHAIN 绑定（单元测试或未配置 DO 的兼容路径）时的 isolate 内单写者回退。
 * 以账号为键保持单调序号；生产环境必须配置 AUDIT_CHAIN DO 以获得跨 isolate 串行化。
 */
const fallbackHeads = new Map<string, AuditChainHead>();

export function fallbackAuditChainHead(accountId: string): AuditChainHead {
  return fallbackHeads.get(accountId) ?? { seq: 0, hash: GENESIS_HASH, keyId: null };
}

export function commitFallbackAuditChainHead(accountId: string, fields: AuditChainFields): void {
  fallbackHeads.set(accountId, { seq: fields.seq, hash: fields.hash, keyId: fields.keyId });
}

export function resetAuditChainFallbackForTests(): void {
  fallbackHeads.clear();
}

export const INSERT_CHAINED_AUDIT_SQL =
  'INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at, source, seq, prev_hash, hash, key_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

export async function insertChainedAudit(
  env: Pick<Env, 'DB'>, record: AuditChainRecordInput, fields: AuditChainFields,
): Promise<void> {
  await env.DB.prepare(INSERT_CHAINED_AUDIT_SQL).bind(
    record.id, record.accountId, record.action, record.targetType, record.targetId, record.createdAt,
    record.source, fields.seq, fields.prevHash, fields.hash, fields.keyId,
  ).run();
}

/**
 * 校验某账户的审计哈希链：检查序号连续性、prev_hash 串联、逐条 HMAC 以及链头锚点。
 * 保留窗口裁剪导致的首条 seq > 1 视为 trimmed（不算篡改）；窗口内任何字段被改写、
 * 插入/删除中间记录、链头与末条记录不一致都会被标记为 tampered。
 */
export async function verifyAuditChain(
  env: Pick<Env, 'DB'> & AuditChainEnv,
  accountId: string,
): Promise<AuditChainVerification> {
  const tampered: AuditChainVerification['tampered'] = [];
  const rows = await env.DB.prepare(
    `SELECT id, action, target_type, target_id, created_at, source, seq, prev_hash, hash, key_id
     FROM audit_log WHERE account_id = ? AND seq IS NOT NULL ORDER BY seq ASC`,
  ).bind(accountId).all<AuditLogRow>();
  const legacyRow = await env.DB.prepare(
    'SELECT COUNT(*) AS count FROM audit_log WHERE account_id = ? AND seq IS NULL',
  ).bind(accountId).first<{ count: number }>();
  const legacy = Number(legacyRow?.count ?? 0);
  let head: AuditChainHead | null = null;
  try {
    const headRow = await env.DB.prepare(
      'SELECT seq, hash, key_id FROM audit_chain_heads WHERE account_id = ?',
    ).bind(accountId).first<{ seq: number; hash: string; key_id: string | null }>();
    if (headRow) head = { seq: Number(headRow.seq), hash: headRow.hash, keyId: headRow.key_id ?? null };
  } catch {
    // 旧库尚未执行迁移 0020 时视为无链头；有链记录时会在下方报告 head 缺失。
  }

  const list = rows.results ?? [];
  const ring = list.length > 0 ? await resolveEncryptionKeys(env) : null;
  const startSeq = list.length > 0 ? list[0].seq : null;
  const endSeq = list.length > 0 ? list[list.length - 1].seq : null;
  let previousHash: string | null = null;
  let expectedSeq: number | null = null;
  let lastRow: AuditLogRow | null = null;

  for (const row of list) {
    const reasons: string[] = [];
    if (typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq) || row.seq < 1) {
      tampered.push({ id: row.id, seq: row.seq ?? null, reason: 'invalid_seq' });
      continue;
    }
    if (expectedSeq === null) {
      if (row.seq === 1 && row.prev_hash !== GENESIS_HASH) reasons.push('prev_hash_mismatch');
      if (row.seq > 1 && !row.prev_hash) reasons.push('missing_prev_hash');
    } else {
      if (row.seq !== expectedSeq) reasons.push('sequence_gap');
      if (row.prev_hash !== previousHash) reasons.push('prev_hash_mismatch');
    }
    if (!row.hash) {
      reasons.push('missing_hash');
    } else {
      const secret = row.key_id ? ring?.keys.get(row.key_id) : undefined;
      if (!secret) {
        reasons.push('unknown_key');
      } else {
        const expected = await computeAuditHash(secret, {
          id: row.id,
          accountId,
          action: row.action,
          targetType: row.target_type,
          targetId: row.target_id,
          createdAt: Number(row.created_at),
          source: row.source,
          seq: row.seq,
          prevHash: row.prev_hash ?? '',
        });
        if (expected !== row.hash) reasons.push('hash_mismatch');
      }
    }
    if (reasons.length > 0) tampered.push({ id: row.id, seq: row.seq, reason: reasons.join(',') });
    expectedSeq = row.seq + 1;
    previousHash = row.hash ?? '';
    lastRow = row;
  }

  if (lastRow) {
    if (!head) {
      tampered.push({ id: lastRow.id, seq: lastRow.seq, reason: 'missing_head' });
    } else if (head.seq !== lastRow.seq || head.hash !== lastRow.hash) {
      tampered.push({ id: lastRow.id, seq: lastRow.seq, reason: 'head_mismatch' });
    }
  } else if (head) {
    tampered.push({ id: 'head', seq: head.seq, reason: 'missing_chain_rows' });
  }

  return {
    valid: tampered.length === 0,
    checked: list.length,
    chained: list.length,
    legacy,
    trimmed: startSeq !== null && startSeq > 1,
    startSeq,
    endSeq,
    head,
    tampered,
  };
}
