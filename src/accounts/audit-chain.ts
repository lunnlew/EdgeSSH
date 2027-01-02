import type { Env } from '../types.ts';
import { base64, deriveSigningKey, resolveEncryptionKeys, type EncryptionKeyRing } from './crypto.ts';
import {
  decryptAuditArchiveBody, type AuditArchiveManifestRow,
} from './audit-archive.ts';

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
  /** 可选结构化摘要（C5，例如恢复各表计数）；仅非空时追加到规范序列末尾，旧记录哈希保持不变。 */
  details?: string | null;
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
  details?: string | null;
  seq: number | null;
  prev_hash: string | null;
  hash: string | null;
  key_id: string | null;
}

export interface AuditArchiveVerification {
  id: string;
  bucket: string;
  fromSeq: number;
  toSeq: number;
  rowCount: number;
  bytes: number;
  kid: string;
  createdAt: number;
  pruned: boolean;
  verified: boolean;
  reason: string | null;
}

export interface AuditArchiveError {
  archiveId: string;
  reason: 'archive_missing' | 'archive_unavailable' | 'archive_tampered' | 'archive_chain_broken';
  detail: string;
}

export interface AuditChainAnchorVerification {
  bound: boolean;
  source: 'storage' | 'd1' | 'genesis' | 'unavailable';
  seq: number | null;
  hash: string | null;
  /**
   * D1 链头与 DO 存储锚点一致（`source='storage'` 时严格比较 seq 与 hash）；
   * 锚点尚未写入（`d1`/`genesis`，升级后首次校验或 DO 存储丢失回退）或 DO 不可达（`unavailable`）时
   * 为保守值 true，不判篡改，仅在结果中标明锚定状态。
   */
  matches: boolean;
}

export interface AuditChainVerification {
  valid: boolean;
  /** 校验未完全通过（存在篡改/断链、归档异常或未上链的 legacy 行）时为 true，便于 UI/CLI 统一展示告警。 */
  needsAttention: boolean;
  /** 非空时说明未通过原因：`tampered:<n>`、`legacy_rows:<n>`、`archive_missing:<n>`、
   *  `archive_unavailable:<n>`、`archive_tampered:<n>`、`archive_chain_broken:<n>` 以分号组合。 */
  reason: string | null;
  checked: number;
  chained: number;
  legacy: number;
  trimmed: boolean;
  startSeq: number | null;
  endSeq: number | null;
  head: AuditChainHead | null;
  tampered: Array<{ id: string; seq: number | null; reason: string }>;
  /** 清单中记录的归档行总数（含已按保留期清理对象的归档）。 */
  archived: number;
  /** 已从 R2 拉取、解密并逐条重算 HMAC 校验通过的归档行数。 */
  archivedVerified: number;
  archiveCount: number;
  /** 已按保留期清理 R2 对象、仅保留哈希锚点清单的归档份数。 */
  archivePruned: number;
  archiveStartSeq: number | null;
  archiveEndSeq: number | null;
  /** 归档区间与 D1 衔接连续且覆盖到链首 seq=1（无缺失/篡改/断链）时为 true。 */
  archiveComplete: boolean;
  archives: AuditArchiveVerification[];
  archiveErrors: AuditArchiveError[];
  /** 仅在绑定了 `AUDIT_CHAIN` DO 时出现：DO 存储链头与 D1 链头的交叉校验结果。 */
  anchor?: AuditChainAnchorVerification;
}

const AUDIT_CHAIN_ANCHOR_TIMEOUT_MS = 5000;

interface AuditChainAnchorHead {
  accountId: string;
  seq: number;
  hash: string;
  keyId: string | null;
  source: 'storage' | 'd1' | 'genesis';
}

/** 读取 DO 的只读 `/head` 锚点；任何失败/超时/非 2xx/响应格式异常都返回 null（调用方标为 unavailable）。 */
async function fetchAuditChainAnchorHead(
  env: Pick<Env, 'AUDIT_CHAIN'>, accountId: string,
): Promise<AuditChainAnchorHead | null> {
  const namespace = env.AUDIT_CHAIN;
  if (!namespace) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const id = namespace.idFromName(accountId);
    const request = new Request(
      `https://audit-chain.internal/head?accountId=${encodeURIComponent(accountId)}`,
      { method: 'GET', signal: AbortSignal.timeout(AUDIT_CHAIN_ANCHOR_TIMEOUT_MS) },
    );
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), AUDIT_CHAIN_ANCHOR_TIMEOUT_MS);
    });
    const response = await Promise.race([namespace.get(id).fetch(request), timeout]);
    if (!response || !response.ok) return null;
    const payload = await response.json() as unknown;
    if (!payload || typeof payload !== 'object') return null;
    const head = payload as Record<string, unknown>;
    if (head.accountId !== accountId) return null;
    if (head.source !== 'storage' && head.source !== 'd1' && head.source !== 'genesis') return null;
    if (typeof head.seq !== 'number' || !Number.isSafeInteger(head.seq) || head.seq < 0) return null;
    if (typeof head.hash !== 'string' || head.hash.length === 0) return null;
    return {
      accountId,
      seq: head.seq,
      hash: head.hash,
      keyId: typeof head.keyId === 'string' ? head.keyId : null,
      source: head.source,
    };
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 规范序列化：字段顺序固定，避免 JSON 属性顺序差异导致不同实现算出不同哈希。
 * 数组形式同时避免 undefined 字段被省略造成歧义（source/targetId 显式使用 null）。
 */
export function canonicalAuditRecord(record: AuditChainRecordInput & { seq: number; prevHash: string }): string {
  const fields: unknown[] = [
    record.seq,
    record.id,
    record.accountId,
    record.action,
    record.targetType,
    record.targetId,
    record.createdAt,
    record.source,
    record.prevHash,
  ];
  // details 为可选扩展：仅非空时追加，保证迁移 0031 之前/historical 记录的哈希规范完全不变。
  if (typeof record.details === 'string' && record.details.length > 0) fields.push(record.details);
  return JSON.stringify(fields);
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
 * 一次为多条记录分配连续 seq 并串联计算 HMAC（同一密钥/账号链），供 DO 批量 append 使用。
 * 输入记录顺序即链上顺序；返回链尾链头供 DO storage 提交。
 */
export async function computeAuditChainFieldsBatch(
  env: AuditChainEnv,
  records: readonly AuditChainRecordInput[],
  head: AuditChainHead,
): Promise<{ fields: AuditChainFields[]; head: AuditChainHead }> {
  if (records.length === 0) return { fields: [], head: { seq: head.seq, hash: head.hash, keyId: head.keyId } };
  const { keyId, secret } = await resolveAuditChainKey(env);
  const fields: AuditChainFields[] = [];
  let seq = head.seq;
  let prevHash = head.hash;
  for (const record of records) {
    seq += 1;
    const hash = await computeAuditHash(secret, { ...record, seq, prevHash });
    fields.push({ seq, prevHash, hash, keyId });
    prevHash = hash;
  }
  return { fields, head: { seq, hash: prevHash, keyId } };
}

/**
 * 无 AUDIT_CHAIN 绑定（单元测试或未配置 DO 的兼容路径）时的 isolate 内单写者回退。
 * 以账号为键保持单调序号；生产环境必须配置 AUDIT_CHAIN DO 以获得跨 isolate 串行化。
 */
const fallbackHeads = new Map<string, AuditChainHead>();
const fallbackQueues = new Map<string, Promise<void>>();

export function fallbackAuditChainHead(accountId: string): AuditChainHead {
  return fallbackHeads.get(accountId) ?? { seq: 0, hash: GENESIS_HASH, keyId: null };
}

export function commitFallbackAuditChainHead(accountId: string, fields: AuditChainFields): void {
  fallbackHeads.set(accountId, { seq: fields.seq, hash: fields.hash, keyId: fields.keyId });
}

/** 串行化 isolate 回退链的读取链头 → 计算字段 → 写入 → 提交链头，避免同账号单条/批量并发重复 seq。 */
export function runFallbackAuditChainAppend<T>(accountId: string, task: () => Promise<T>): Promise<T> {
  const previous = fallbackQueues.get(accountId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(() => undefined, () => undefined);
  fallbackQueues.set(accountId, tail);
  void tail.then(() => {
    if (fallbackQueues.get(accountId) === tail) fallbackQueues.delete(accountId);
  });
  return run;
}

export function resetAuditChainFallbackForTests(): void {
  fallbackHeads.clear();
  fallbackQueues.clear();
}

export const INSERT_CHAINED_AUDIT_SQL =
  'INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at, source, details, seq, prev_hash, hash, key_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

export async function insertChainedAudit(
  env: Pick<Env, 'DB'>, record: AuditChainRecordInput, fields: AuditChainFields,
): Promise<void> {
  await env.DB.prepare(INSERT_CHAINED_AUDIT_SQL).bind(
    record.id, record.accountId, record.action, record.targetType, record.targetId, record.createdAt,
    record.source, record.details ?? null, fields.seq, fields.prevHash, fields.hash, fields.keyId,
  ).run();
}

/** 一次 D1 batch（不可用时回退逐条）原子写入同一批带链审计记录；失败时抛错由调用方 fail-safe 处理。 */
export async function insertChainedAuditBatch(
  env: Pick<Env, 'DB'>,
  records: readonly AuditChainRecordInput[],
  fields: readonly AuditChainFields[],
): Promise<void> {
  if (records.length !== fields.length) throw new Error('Audit chain batch size mismatch');
  if (records.length === 0) return;
  const statements = records.map((record, index) => {
    const entry = fields[index]!;
    return env.DB.prepare(INSERT_CHAINED_AUDIT_SQL).bind(
      record.id, record.accountId, record.action, record.targetType, record.targetId, record.createdAt,
      record.source, record.details ?? null, entry.seq, entry.prevHash, entry.hash, entry.keyId,
    );
  });
  if (typeof env.DB.batch === 'function') await env.DB.batch(statements);
  else for (const statement of statements) await statement.run();
}

async function verifyArchiveRows(
  accountId: string,
  manifest: AuditArchiveManifestRow,
  rows: readonly Awaited<ReturnType<typeof decryptAuditArchiveBody>>['rows'][number][],
  ring: EncryptionKeyRing | null,
): Promise<string | null> {
  const fromSeq = Number(manifest.from_seq);
  const toSeq = Number(manifest.to_seq);
  if (!Array.isArray(rows) || rows.length !== Number(manifest.row_count)) return 'row_count_mismatch';
  if (rows.length === 0) return 'empty_archive';
  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  if (first.seq !== fromSeq || last.seq !== toSeq) return 'seq_range_mismatch';
  if (first.prevHash !== manifest.prev_hash) return 'anchor_prev_hash_mismatch';
  if (first.hash !== manifest.first_hash) return 'anchor_first_hash_mismatch';
  if (last.hash !== manifest.last_hash) return 'anchor_last_hash_mismatch';
  let expectedSeq = first.seq;
  let previousHash = first.prevHash;
  for (const row of rows) {
    if (row.accountId !== accountId) return 'account_mismatch';
    if (row.seq !== expectedSeq) return 'sequence_gap';
    if (row.prevHash !== previousHash) return 'prev_hash_mismatch';
    const secret = row.keyId ? ring?.keys.get(row.keyId) : undefined;
    if (!secret) return 'unknown_key';
    const expected = await computeAuditHash(secret, {
      id: row.id,
      accountId,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      createdAt: row.createdAt,
      source: row.source,
      details: row.details ?? null,
      seq: row.seq,
      prevHash: row.prevHash,
    });
    if (expected !== row.hash) return 'hash_mismatch';
    expectedSeq = row.seq + 1;
    previousHash = row.hash;
  }
  return null;
}

/**
 * 校验某账户的审计哈希链：检查 D1 现存行的序号连续性、prev_hash 串联、逐条 HMAC 以及链头锚点。
 * R2 审计归档已停用，不再读取或校验历史归档清单；保留窗口裁剪导致的首条 seq > 1 视为 trimmed。
 * 窗口内任何字段被改写、插入/删除中间记录、链头与末条记录不一致都会被标记为 tampered。
 */
export async function verifyAuditChain(
  env: Pick<Env, 'DB'> & AuditChainEnv & Partial<Pick<Env, 'AUDIT_CHAIN'>>,
  accountId: string,
): Promise<AuditChainVerification> {
  const tampered: AuditChainVerification['tampered'] = [];
  const rows = await env.DB.prepare(
    `SELECT id, action, target_type, target_id, created_at, source, details, seq, prev_hash, hash, key_id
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
  // R2 审计归档已停用：不再读取历史归档清单。
  const manifests: AuditArchiveManifestRow[] = [];

  const list = rows.results ?? [];
  const ring = list.length > 0 || manifests.length > 0 ? await resolveEncryptionKeys(env) : null;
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
          details: row.details ?? null,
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

  // R2 审计归档已停用：不读取/解密历史归档对象，仅校验 D1 现存哈希链。
  const archives: AuditArchiveVerification[] = [];
  const archiveErrors: AuditArchiveError[] = [];
  const archiveErrorCounts = new Map<string, number>();
  const archivedTotal = 0;
  const archivedVerified = 0;
  // 归档末份与 D1 最早一行的衔接校验不再执行。

  if (lastRow) {
    if (!head) {
      tampered.push({ id: lastRow.id, seq: lastRow.seq, reason: 'missing_head' });
    } else if (head.seq !== lastRow.seq || head.hash !== lastRow.hash) {
      tampered.push({ id: lastRow.id, seq: lastRow.seq, reason: 'head_mismatch' });
    }
  } else if (head) {
    tampered.push({ id: 'head', seq: head.seq, reason: 'missing_chain_rows' });
  }

  // DO 存储链头锚点交叉校验（D4）：拥有 D1 写权限者若同时改写审计行与 D1 链头，可在此被发现。
  // 仅在绑定 AUDIT_CHAIN 时执行；未绑定/不可达/DO 尚未写入锚点时保持原 valid 语义。
  let anchor: AuditChainAnchorVerification | undefined;
  if (env.AUDIT_CHAIN) {
    const anchorHead = await fetchAuditChainAnchorHead(env, accountId);
    if (!anchorHead) {
      anchor = { bound: true, source: 'unavailable', seq: null, hash: null, matches: true };
    } else if (anchorHead.source === 'storage') {
      const d1Head: AuditChainHead = head ?? { seq: 0, hash: GENESIS_HASH, keyId: null };
      if (d1Head.seq === anchorHead.seq && d1Head.hash === anchorHead.hash) {
        anchor = { bound: true, source: 'storage', seq: anchorHead.seq, hash: anchorHead.hash, matches: true };
      } else if (d1Head.seq < anchorHead.seq
        || (d1Head.seq === anchorHead.seq && d1Head.hash !== anchorHead.hash)) {
        anchor = { bound: true, source: 'storage', seq: anchorHead.seq, hash: anchorHead.hash, matches: false };
        tampered.push({ id: 'anchor', seq: anchorHead.seq, reason: 'anchor_mismatch' });
      } else {
        anchor = { bound: true, source: 'storage', seq: anchorHead.seq, hash: anchorHead.hash, matches: false };
        tampered.push({ id: 'anchor', seq: d1Head.seq, reason: 'anchor_ahead' });
      }
    } else {
      // DO 存储尚未写入锚点（升级后首次校验或存储丢失后回退读 D1）：不判篡改，如实标明来源。
      anchor = { bound: true, source: anchorHead.source, seq: anchorHead.seq, hash: anchorHead.hash, matches: true };
    }
  }

  const archiveStartSeq = manifests.length > 0 ? Number(manifests[0].from_seq) : null;
  const archiveEndSeq = manifests.length > 0 ? Number(manifests[manifests.length - 1].to_seq) : null;
  const archivePruned = archives.filter((item) => item.pruned).length;
  const earliestKnownSeq = archiveStartSeq !== null && Number.isFinite(archiveStartSeq)
    ? (startSeq !== null ? Math.min(startSeq, archiveStartSeq) : archiveStartSeq)
    : startSeq;
  const trimmed = earliestKnownSeq !== null && earliestKnownSeq > 1;
  // 链可完整核验：无归档错误、无按保留期清理的归档、且最早已知序号覆盖到 seq=1。
  const archiveComplete = archiveErrors.length === 0 && archivePruned === 0
    && (earliestKnownSeq === null || earliestKnownSeq === 1);
  const archiveReasonParts: string[] = [];
  for (const token of ['archive_missing', 'archive_unavailable', 'archive_tampered', 'archive_chain_broken'] as const) {
    const count = archiveErrorCounts.get(token) ?? 0;
    if (count > 0) archiveReasonParts.push(`${token}:${count}`);
  }
  const reason = [
    tampered.length > 0 ? `tampered:${tampered.length}` : null,
    legacy > 0 ? `legacy_rows:${legacy}` : null,
    ...archiveReasonParts,
  ].filter((value): value is string => value !== null).join(';');
  const valid = reason.length === 0;
  return {
    valid,
    needsAttention: !valid,
    reason: valid ? null : reason,
    checked: list.length,
    chained: list.length,
    legacy,
    trimmed,
    startSeq,
    endSeq,
    head,
    tampered,
    archived: archivedTotal,
    archivedVerified,
    archiveCount: manifests.length,
    archivePruned,
    archiveStartSeq,
    archiveEndSeq,
    archiveComplete,
    archives,
    archiveErrors,
    ...(anchor ? { anchor } : {}),
  };
}
