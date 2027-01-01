import type { Env } from '../types.ts';
import { ciphertextHeader, decryptBytes, encryptBytes, resolveEncryptionKeys } from './crypto.ts';
import { AUDIT_HARD_LIMIT, auditRetentionLimit } from './audit-limits.ts';
import { APIError } from './http.ts';
import { logObservabilityEvent } from '../observability/log.ts';

/**
 * 审计日志自动归档（C2 完整性）：
 *
 * - D1 `audit_log` 只保留最近 `AUDIT_LIMIT` 条窗口；超出部分由定时任务按「读取最旧批次 →
 *   加密写入 R2 → 写入 `audit_archives` 清单 → 删除 D1 中已归档行」的顺序归档，任一步失败都
 *   不删除 D1 行，下一轮重试。
 * - R2 桶优先 `BACKUPS`，未绑定时回退 `RECORDINGS`；对象键 `audit/<accountId>/<archiveId>.json`，
 *   每账户独立前缀与清单。无可用 R2 绑定时优雅降级：不归档、不改写/删除 D1 行，并记录明确日志。
 * - 归档对象为 JSON wrapper，`payload` 使用现有 v2 信封（AES-256-GCM + `ENCRYPTION_KEYS` 轮换），
 *   AAD 绑定账户与归档 ID（`audit:archive:v1:<archiveId>`）；密文内明文为 JSONL 审计行，
 *   保留原 `seq`/`prev_hash`/`hash`/`key_id`，不破坏链字段。
 * - 清单锚点 `prev_hash`（首行前驱哈希）、`first_hash`、`last_hash` 使哈希链可跨归档与 D1 衔接。
 */

export const AUDIT_ARCHIVE_FORMAT = 'edgessh-audit-archive';
export const AUDIT_ARCHIVE_VERSION = 1;
export const AUDIT_ARCHIVE_BUCKET_NAMES = ['BACKUPS', 'RECORDINGS'] as const;
export type AuditArchiveBucketName = typeof AUDIT_ARCHIVE_BUCKET_NAMES[number];
export const AUDIT_ARCHIVE_DEFAULT_BATCH_SIZE = 300;
export const AUDIT_ARCHIVE_MIN_BATCH_SIZE = 1;
export const AUDIT_ARCHIVE_MAX_BATCH_SIZE = 500;
export const AUDIT_ARCHIVE_DEFAULT_RETENTION_DAYS = 365;
export const AUDIT_ARCHIVE_DEFAULT_RETENTION_COUNT = 1000;
export const MAX_AUDIT_ARCHIVE_PLAINTEXT_BYTES = 8 * 1024 * 1024;
export const MAX_AUDIT_ARCHIVE_OBJECT_BYTES = 12 * 1024 * 1024;
export const MAX_AUDIT_ARCHIVE_DOWNLOAD_BYTES = 16 * 1024 * 1024;
export const AUDIT_ARCHIVE_LIST_LIMIT = 200;
export const AUDIT_ARCHIVE_MAX_ACCOUNTS_PER_RUN = 25;
export const AUDIT_ARCHIVE_MAX_ROUNDS_PER_ACCOUNT = 10;
export const AUDIT_ARCHIVE_MAX_PRUNE_PER_RUN = 50;
const GENESIS_HASH = '0'.repeat(64);
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export interface AuditArchiveRow {
  id: string;
  accountId: string;
  action: string;
  targetType: string;
  targetId: string | null;
  createdAt: number;
  source: string | null;
  /** C5 起可选结构化摘要；旧归档行没有该字段，哈希校验按原规范序列处理。 */
  details?: string | null;
  seq: number;
  prevHash: string;
  hash: string;
  keyId: string;
}

export interface AuditArchiveEnvelope {
  format: typeof AUDIT_ARCHIVE_FORMAT;
  version: typeof AUDIT_ARCHIVE_VERSION;
  accountId: string;
  archiveId: string;
  createdAt: number;
  kid: string;
  payload: string;
}

export interface AuditArchiveManifestRow {
  id: string;
  account_id: string;
  object_key: string;
  bucket: string;
  format_version: number;
  from_seq: number;
  to_seq: number;
  prev_hash: string;
  first_hash: string;
  last_hash: string;
  row_count: number;
  size_bytes: number;
  kid: string;
  created_at: number;
  pruned_at: number | null;
}

export interface AuditArchiveView {
  id: string;
  bucket: string;
  formatVersion: number;
  fromSeq: number;
  toSeq: number;
  prevHash: string;
  firstHash: string;
  lastHash: string;
  rowCount: number;
  sizeBytes: number;
  kid: string;
  createdAt: number;
  pruned: boolean;
  prunedAt: number | null;
}

export interface AuditArchiveConfig {
  batchSize: number;
  retentionDays: number;
  retentionCount: number;
}

export interface AuditArchiveAccountResult {
  accountId: string;
  status: 'ok' | 'failed' | 'skipped';
  skipped?: string;
  archived: number;
  archives: number;
  deleted: number;
  legacyDeleted: number;
  pruned: number;
  bytes: number;
  error?: string;
}

export interface AuditArchiveTaskSummary {
  accounts: number;
  archived: number;
  archives: number;
  deleted: number;
  pruned: number;
  bytes: number;
  failed: number;
  skipped?: string;
}

export type AuditArchiveEnv = Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'AUDIT_LIMIT'>
  & Partial<Pick<Env, 'ENCRYPTION_KEYS' | 'BACKUPS' | 'RECORDINGS'
    | 'AUDIT_ARCHIVE_BATCH_SIZE' | 'AUDIT_ARCHIVE_RETENTION_DAYS' | 'AUDIT_ARCHIVE_RETENTION_COUNT'>>;

interface AuditLogRow {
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

interface ChainedAuditRow extends AuditLogRow {
  seq: number;
  prev_hash: string;
  hash: string;
  key_id: string;
}

interface ArchiveAnchor {
  to_seq: number;
  last_hash: string;
}

function intEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  const raw = value?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** 选择可用归档桶：优先 BACKUPS，其次 RECORDINGS；都未绑定返回 null（调用方优雅降级）。 */
export function auditArchiveBucket(
  env: Partial<Pick<Env, 'BACKUPS' | 'RECORDINGS'>>,
): { name: AuditArchiveBucketName; bucket: R2Bucket } | null {
  if (env.BACKUPS) return { name: 'BACKUPS', bucket: env.BACKUPS };
  if (env.RECORDINGS) return { name: 'RECORDINGS', bucket: env.RECORDINGS };
  return null;
}

export function auditArchiveBucketByName(
  env: Partial<Pick<Env, 'BACKUPS' | 'RECORDINGS'>>, name: string,
): R2Bucket | null {
  if (name === 'BACKUPS') return env.BACKUPS ?? null;
  if (name === 'RECORDINGS') return env.RECORDINGS ?? null;
  return null;
}

export function auditArchiveEnabled(env: Partial<Pick<Env, 'BACKUPS' | 'RECORDINGS'>>): boolean {
  return auditArchiveBucket(env) !== null;
}

export function auditArchiveConfig(
  env: Partial<Pick<Env, 'AUDIT_ARCHIVE_BATCH_SIZE' | 'AUDIT_ARCHIVE_RETENTION_DAYS' | 'AUDIT_ARCHIVE_RETENTION_COUNT'>>,
): AuditArchiveConfig {
  return {
    batchSize: intEnv(env.AUDIT_ARCHIVE_BATCH_SIZE, AUDIT_ARCHIVE_DEFAULT_BATCH_SIZE,
      AUDIT_ARCHIVE_MIN_BATCH_SIZE, AUDIT_ARCHIVE_MAX_BATCH_SIZE),
    retentionDays: intEnv(env.AUDIT_ARCHIVE_RETENTION_DAYS, AUDIT_ARCHIVE_DEFAULT_RETENTION_DAYS, 1, 3650),
    retentionCount: intEnv(env.AUDIT_ARCHIVE_RETENTION_COUNT, AUDIT_ARCHIVE_DEFAULT_RETENTION_COUNT, 1, 10_000),
  };
}

export function auditArchiveObjectKey(accountId: string, archiveId: string): string {
  return `audit/${accountId}/${archiveId}.json`;
}

export function auditArchiveEncryptionContext(archiveId: string): string {
  return `audit:archive:v1:${archiveId}`;
}

function archiveRowsToJsonl(rows: readonly AuditArchiveRow[]): string {
  if (rows.length === 0) return '';
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

function parseArchiveRow(value: unknown): AuditArchiveRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid audit archive row');
  const row = value as Record<string, unknown>;
  const isString = (item: unknown): item is string => typeof item === 'string';
  if (!isString(row.id) || !isString(row.accountId) || !isString(row.action) || !isString(row.targetType)
    || !isString(row.prevHash) || !isString(row.hash) || !isString(row.keyId)
    || typeof row.createdAt !== 'number' || !Number.isFinite(row.createdAt)
    || typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq) || row.seq < 1
    || (row.targetId !== null && !isString(row.targetId))
    || (row.source !== null && !isString(row.source))
    || (row.details !== undefined && row.details !== null && !isString(row.details))) {
    throw new Error('Invalid audit archive row');
  }
  return {
    id: row.id,
    accountId: row.accountId,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    createdAt: row.createdAt,
    source: row.source,
    ...(typeof row.details === 'string' ? { details: row.details } : {}),
    seq: row.seq,
    prevHash: row.prevHash,
    hash: row.hash,
    keyId: row.keyId,
  };
}

export function parseAuditArchiveEnvelope(body: string): AuditArchiveEnvelope {
  if (encoder.encode(body).length > MAX_AUDIT_ARCHIVE_OBJECT_BYTES) {
    throw new Error('Audit archive object exceeds size limit');
  }
  let envelope: unknown;
  try { envelope = JSON.parse(body); } catch { throw new Error('Audit archive envelope is not valid JSON'); }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Audit archive envelope is invalid');
  }
  const record = envelope as Record<string, unknown>;
  if (record.format !== AUDIT_ARCHIVE_FORMAT || record.version !== AUDIT_ARCHIVE_VERSION) {
    throw new Error('Unsupported audit archive format');
  }
  if (typeof record.accountId !== 'string' || typeof record.archiveId !== 'string'
    || typeof record.kid !== 'string' || typeof record.payload !== 'string'
    || typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) {
    throw new Error('Audit archive envelope is invalid');
  }
  return {
    format: AUDIT_ARCHIVE_FORMAT,
    version: AUDIT_ARCHIVE_VERSION,
    accountId: record.accountId,
    archiveId: record.archiveId,
    createdAt: record.createdAt,
    kid: record.kid,
    payload: record.payload,
  };
}

/** 加密归档行：JSONL 明文 → v2 信封密文 → 外层 JSON wrapper（含格式、账户、归档 ID 与 kid）。 */
export async function encryptAuditArchiveRows(
  env: AuditArchiveEnv,
  accountId: string,
  archiveId: string,
  rows: readonly AuditArchiveRow[],
  createdAt: number,
): Promise<{ body: string; sizeBytes: number; kid: string }> {
  const plaintext = encoder.encode(archiveRowsToJsonl(rows));
  if (plaintext.length > MAX_AUDIT_ARCHIVE_PLAINTEXT_BYTES) {
    throw new Error('Audit archive plaintext exceeds size limit');
  }
  const ring = await resolveEncryptionKeys(env);
  const payload = await encryptBytes(plaintext, env, accountId, auditArchiveEncryptionContext(archiveId));
  const envelope: AuditArchiveEnvelope = {
    format: AUDIT_ARCHIVE_FORMAT,
    version: AUDIT_ARCHIVE_VERSION,
    accountId,
    archiveId,
    createdAt,
    kid: ring.activeKid,
    payload,
  };
  const body = JSON.stringify(envelope);
  const sizeBytes = encoder.encode(body).length;
  if (sizeBytes > MAX_AUDIT_ARCHIVE_OBJECT_BYTES) throw new Error('Audit archive object exceeds size limit');
  return { body, sizeBytes, kid: ring.activeKid };
}

/** 校验 wrapper 与密文头 kid，解密并解析 JSONL 归档行；篡改/密钥不匹配时抛出明确错误。 */
export async function decryptAuditArchiveBody(
  env: Partial<Pick<Env, 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>>,
  accountId: string,
  archiveId: string,
  body: string,
): Promise<{ envelope: AuditArchiveEnvelope; rows: AuditArchiveRow[] }> {
  const envelope = parseAuditArchiveEnvelope(body);
  if (envelope.accountId !== accountId || envelope.archiveId !== archiveId) {
    throw new Error('Audit archive envelope does not match manifest');
  }
  const header = ciphertextHeader(envelope.payload);
  if (!header || header.version !== 'v2') throw new Error('Audit archive payload is not a v2 envelope');
  if (header.kid !== envelope.kid) throw new Error('Audit archive key id mismatch');
  const plaintext = await decryptBytes(envelope.payload, env, accountId, auditArchiveEncryptionContext(archiveId));
  let text: string;
  try { text = decoder.decode(plaintext); } catch { throw new Error('Audit archive plaintext is not valid UTF-8'); }
  const rows: AuditArchiveRow[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { throw new Error('Audit archive payload is not valid JSONL'); }
    rows.push(parseArchiveRow(parsed));
  }
  return { envelope, rows };
}

function isChainedRow(row: AuditLogRow): row is ChainedAuditRow {
  return typeof row.seq === 'number' && Number.isSafeInteger(row.seq) && row.seq >= 1
    && typeof row.prev_hash === 'string' && row.prev_hash.length > 0
    && typeof row.hash === 'string' && row.hash.length > 0
    && typeof row.key_id === 'string' && row.key_id.length > 0;
}

function toArchiveRow(row: ChainedAuditRow, accountId: string): AuditArchiveRow {
  return {
    id: row.id,
    accountId,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id ?? null,
    createdAt: Number(row.created_at),
    source: row.source ?? null,
    ...(row.details ? { details: row.details } : {}),
    seq: Number(row.seq),
    prevHash: row.prev_hash,
    hash: row.hash,
    keyId: row.key_id,
  };
}

function validateSelection(sorted: readonly ChainedAuditRow[], previous: ArchiveAnchor | null): string | null {
  const first = sorted[0];
  if (!first) return 'empty_selection';
  if (first.seq === 1 && first.prev_hash !== GENESIS_HASH) return 'prev_hash_not_genesis';
  if (previous) {
    if (first.seq === previous.to_seq + 1 && first.prev_hash !== previous.last_hash) return 'prev_hash_mismatch';
    if (first.seq <= previous.to_seq) return 'overlaps_previous_archive';
  }
  let expectedSeq = first.seq;
  let previousHash = first.prev_hash;
  for (const row of sorted) {
    if (row.seq !== expectedSeq) return 'sequence_gap';
    if (row.prev_hash !== previousHash) return 'prev_hash_mismatch';
    expectedSeq += 1;
    previousHash = row.hash;
  }
  return null;
}

async function deleteAuditRowsByIds(env: Pick<Env, 'DB'>, accountId: string, ids: readonly string[]): Promise<number> {
  let deleted = 0;
  for (let offset = 0; offset < ids.length; offset += 50) {
    const chunk = ids.slice(offset, offset + 50);
    if (chunk.length === 0) continue;
    const placeholders = chunk.map(() => '?').join(', ');
    const result = await env.DB.prepare(
      `DELETE FROM audit_log WHERE account_id = ? AND id IN (${placeholders})`,
    ).bind(accountId, ...chunk).run();
    deleted += Number(result?.meta?.changes ?? 0) || 0;
  }
  return deleted;
}

async function latestArchiveAnchor(env: Pick<Env, 'DB'>, accountId: string): Promise<ArchiveAnchor | null> {
  const row = await env.DB.prepare(
    'SELECT to_seq, last_hash FROM audit_archives WHERE account_id = ? ORDER BY to_seq DESC LIMIT 1',
  ).bind(accountId).first<{ to_seq: number; last_hash: string }>();
  return row ? { to_seq: Number(row.to_seq), last_hash: row.last_hash } : null;
}

function archiveLogFailure(errorCode: string, accountId: string): void {
  logObservabilityEvent({
    event: 'audit.archive_failed',
    level: 'error',
    stage: 'audit',
    operation: 'archive',
    errorKind: 'storage',
    errorCode,
    retryable: true,
    hostId: accountId,
  });
}

/** 清理上次「清单已写入但 D1 删除失败」遗留的已归档行（不涉及未归档范围）。 */
async function cleanupArchivedD1Rows(env: Pick<Env, 'DB'>, accountId: string): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM audit_log
     WHERE account_id = ? AND seq IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM audit_archives a
         WHERE a.account_id = audit_log.account_id
           AND audit_log.seq >= a.from_seq AND audit_log.seq <= a.to_seq
       )`,
  ).bind(accountId).run();
}

/** 按保留份数/天数清理更旧归档对象：先删 R2 对象，成功后仅标记清单 pruned_at（保留锚点）。 */
export async function pruneAuditArchives(
  env: AuditArchiveEnv, accountId: string, now: number,
): Promise<number> {
  const config = auditArchiveConfig(env);
  const rows = (await env.DB.prepare(
    `SELECT id, object_key, bucket, created_at, pruned_at
     FROM audit_archives WHERE account_id = ?
     ORDER BY created_at DESC, to_seq DESC LIMIT ?`,
  ).bind(accountId, 2000).all<{ id: string; object_key: string; bucket: string; created_at: number; pruned_at: number | null }>())
    .results ?? [];
  const cutoff = now - config.retentionDays * 86_400_000;
  let pruned = 0;
  for (const [index, row] of rows.entries()) {
    if (pruned >= AUDIT_ARCHIVE_MAX_PRUNE_PER_RUN) break;
    if (row.pruned_at !== null && row.pruned_at !== undefined) continue;
    const beyondCount = index >= config.retentionCount;
    const expired = Number(row.created_at) < cutoff;
    if (!beyondCount && !expired) continue;
    const bucket = auditArchiveBucketByName(env, row.bucket);
    if (!bucket) continue;
    try {
      await bucket.delete(row.object_key);
    } catch {
      archiveLogFailure('prune_object_delete_failed', accountId);
      continue;
    }
    try {
      await env.DB.prepare(
        'UPDATE audit_archives SET pruned_at = ? WHERE id = ? AND account_id = ? AND pruned_at IS NULL',
      ).bind(now, row.id, accountId).run();
    } catch {
      archiveLogFailure('prune_mark_failed', accountId);
    }
    pruned += 1;
  }
  return pruned;
}

export interface AuditArchiveAccountOptions {
  now?: number;
}

/**
 * 对单个账户执行归档循环：D1 行数超过保留窗口时，按最旧顺序分批归档并删除已归档行。
 * 任一步失败均不删除本批 D1 行；清单写入失败会回滚删除已上传的孤儿对象。
 */
export async function runAuditArchiveForAccount(
  env: AuditArchiveEnv, accountId: string, options: AuditArchiveAccountOptions = {},
): Promise<AuditArchiveAccountResult> {
  const now = options.now ?? Date.now();
  const result: AuditArchiveAccountResult = {
    accountId, status: 'ok', archived: 0, archives: 0, deleted: 0, legacyDeleted: 0, pruned: 0, bytes: 0,
  };
  const bucketInfo = auditArchiveBucket(env);
  if (!bucketInfo) {
    result.status = 'skipped';
    result.skipped = 'no_r2_binding';
    logObservabilityEvent({
      event: 'audit.archive_skipped',
      level: 'warn',
      stage: 'audit',
      operation: 'archive',
      errorKind: 'config',
      errorCode: 'no_r2_binding',
      retryable: false,
      hostId: accountId,
    });
    return result;
  }
  try {
    await cleanupArchivedD1Rows(env, accountId);
  } catch {
    archiveLogFailure('archive_store_unavailable', accountId);
    result.status = 'failed';
    result.error = 'archive_store_unavailable';
    return result;
  }
  const retention = auditRetentionLimit(env);
  const config = auditArchiveConfig(env);
  // 目标保留水位：AUDIT_LIMIT=1000（等于数据库硬上限）时 D1 没有余量区分「窗口内」与「待归档」，
  // 因此按保留窗口向下腾出一批余量（仍保留最近 N - batch 行，其余全部先归档再删除），
  // 避免触发器在硬上限处直接丢弃未归档行。
  const keepTarget = retention >= AUDIT_HARD_LIMIT
    ? Math.max(1, retention - Math.max(1, Math.min(config.batchSize, 200)))
    : retention;
  let previous: ArchiveAnchor | null;
  try {
    previous = await latestArchiveAnchor(env, accountId);
  } catch {
    archiveLogFailure('archive_store_unavailable', accountId);
    result.status = 'failed';
    result.error = 'archive_store_unavailable';
    return result;
  }

  for (let round = 0; round < AUDIT_ARCHIVE_MAX_ROUNDS_PER_ACCOUNT; round++) {
    const countRow = await env.DB.prepare(
      'SELECT COUNT(*) AS count FROM audit_log WHERE account_id = ?',
    ).bind(accountId).first<{ count: number }>();
    const total = Number(countRow?.count ?? 0) || 0;
    const atOrAboveThreshold = retention >= AUDIT_HARD_LIMIT ? total >= retention : total > retention;
    const excess = total - keepTarget;
    if (!atOrAboveThreshold || excess <= 0) break;
    const take = Math.min(excess, config.batchSize);
    const rows = (await env.DB.prepare(
      `SELECT id, action, target_type, target_id, created_at, source, details, seq, prev_hash, hash, key_id
       FROM audit_log WHERE account_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?`,
    ).bind(accountId, take).all<AuditLogRow>()).results ?? [];
    if (rows.length === 0) break;
    const chainedRows = rows.filter(isChainedRow);
    if (chainedRows.length === 0) {
      // 仅 legacy 行（seq/hash 为空）：无法进入归档链，沿用保留窗口裁剪语义删除本批。
      try {
        const changes = await deleteAuditRowsByIds(env, accountId, rows.map((row) => row.id));
        result.deleted += changes;
        result.legacyDeleted += changes;
      } catch {
        archiveLogFailure('d1_delete_failed', accountId);
        result.status = 'failed';
        result.error = 'd1_delete_failed';
        return result;
      }
      continue;
    }
    const sorted = [...chainedRows].sort((a, b) => Number(a.seq) - Number(b.seq));
    const validationError = validateSelection(sorted, previous);
    if (validationError) {
      archiveLogFailure('chain_validation_failed', accountId);
      result.status = 'failed';
      result.error = validationError;
      return result;
    }
    const archiveRows = sorted.map((row) => toArchiveRow(row, accountId));
    const first = archiveRows[0]!;
    const last = archiveRows[archiveRows.length - 1]!;
    const archiveId = crypto.randomUUID();
    let encrypted: { body: string; sizeBytes: number; kid: string };
    try {
      encrypted = await encryptAuditArchiveRows(env, accountId, archiveId, archiveRows, now);
    } catch {
      archiveLogFailure('archive_encrypt_failed', accountId);
      result.status = 'failed';
      result.error = 'archive_encrypt_failed';
      return result;
    }
    const objectKey = auditArchiveObjectKey(accountId, archiveId);
    try {
      await bucketInfo.bucket.put(objectKey, encrypted.body, {
        customMetadata: { format: AUDIT_ARCHIVE_FORMAT, version: String(AUDIT_ARCHIVE_VERSION) },
      });
    } catch {
      archiveLogFailure('r2_put_failed', accountId);
      result.status = 'failed';
      result.error = 'r2_put_failed';
      return result;
    }
    try {
      await env.DB.prepare(
        `INSERT INTO audit_archives
           (id, account_id, object_key, bucket, format_version, from_seq, to_seq,
            prev_hash, first_hash, last_hash, row_count, size_bytes, kid, created_at, pruned_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).bind(
        archiveId, accountId, objectKey, bucketInfo.name, AUDIT_ARCHIVE_VERSION,
        first.seq, last.seq, first.prevHash, first.hash, last.hash,
        archiveRows.length, encrypted.sizeBytes, encrypted.kid, now,
      ).run();
    } catch {
      // 清单写入失败：先回滚删除已上传对象，D1 行保持不动，下一轮重试。
      try { await bucketInfo.bucket.delete(objectKey); } catch { /* 孤儿密文等待人工清理 */ }
      archiveLogFailure('manifest_write_failed', accountId);
      result.status = 'failed';
      result.error = 'manifest_write_failed';
      return result;
    }
    // 清单成功后删除本批 D1 行（含同批被选中的 legacy 行）；删除失败时清单仍在，下一轮先清理再继续。
    try {
      const changes = await deleteAuditRowsByIds(env, accountId, rows.map((row) => row.id));
      result.deleted += changes;
    } catch {
      archiveLogFailure('d1_delete_failed', accountId);
      result.archived += archiveRows.length;
      result.archives += 1;
      result.bytes += encrypted.sizeBytes;
      result.status = 'failed';
      result.error = 'd1_delete_failed';
      return result;
    }
    result.archived += archiveRows.length;
    result.archives += 1;
    result.bytes += encrypted.sizeBytes;
    previous = { to_seq: last.seq, last_hash: last.hash };
  }

  try {
    result.pruned = await pruneAuditArchives(env, accountId, now);
  } catch {
    archiveLogFailure('prune_failed', accountId);
  }
  return result;
}

/**
 * 定时任务入口：找出 D1 行数超过保留窗口的账户（以及已有归档清单、可能需要保留期清理的账户），
 * 逐账户归档。未绑定 R2 时安全降级并记录明确日志；单账户失败不中断其他账户。
 */
export async function runAuditArchiveTask(
  env: AuditArchiveEnv, now = Date.now(),
): Promise<AuditArchiveTaskSummary> {
  const summary: AuditArchiveTaskSummary = {
    accounts: 0, archived: 0, archives: 0, deleted: 0, pruned: 0, bytes: 0, failed: 0,
  };
  const bucketInfo = auditArchiveBucket(env);
  if (!bucketInfo) {
    let hasExcess = false;
    try {
      const retention = auditRetentionLimit(env);
      const row = await env.DB.prepare(
        'SELECT account_id FROM audit_log GROUP BY account_id HAVING COUNT(*) > ? LIMIT 1',
      ).bind(retention).first<{ account_id: string }>();
      hasExcess = Boolean(row);
    } catch {
      // D1 不可读时仍保持降级返回，不影响主流程。
    }
    if (hasExcess) {
      logObservabilityEvent({
        event: 'audit.archive_skipped',
        level: 'warn',
        stage: 'audit',
        operation: 'archive',
        errorKind: 'config',
        errorCode: 'no_r2_binding',
        retryable: false,
      });
    }
    return { ...summary, skipped: 'no_r2_binding' };
  }
  const retention = auditRetentionLimit(env);
  const config = auditArchiveConfig(env);
  const threshold = retention >= AUDIT_HARD_LIMIT ? retention : retention + 1;
  let excessAccounts: string[] = [];
  try {
    excessAccounts = (await env.DB.prepare(
      'SELECT account_id FROM audit_log GROUP BY account_id HAVING COUNT(*) >= ? ORDER BY account_id LIMIT ?',
    ).bind(threshold, AUDIT_ARCHIVE_MAX_ACCOUNTS_PER_RUN).all<{ account_id: string }>())
      .results.map((row) => row.account_id);
  } catch {
    return { ...summary, failed: 1 };
  }
  let archiveAccounts: string[] = [];
  try {
    archiveAccounts = (await env.DB.prepare(
      'SELECT DISTINCT account_id FROM audit_archives ORDER BY account_id LIMIT ?',
    ).bind(AUDIT_ARCHIVE_MAX_ACCOUNTS_PER_RUN).all<{ account_id: string }>())
      .results.map((row) => row.account_id);
  } catch {
    // 迁移 0030 尚未执行时不清理/上报，仅处理超过阈值的账户会在下面按失败返回。
  }
  const accounts = [...new Set([...excessAccounts, ...archiveAccounts])]
    .slice(0, AUDIT_ARCHIVE_MAX_ACCOUNTS_PER_RUN);
  if (accounts.length === 0) return { ...summary, skipped: 'below_threshold' };
  for (const accountId of accounts) {
    summary.accounts += 1;
    try {
      const result = await runAuditArchiveForAccount(env, accountId, { now });
      summary.archived += result.archived;
      summary.archives += result.archives;
      summary.deleted += result.deleted;
      summary.pruned += result.pruned;
      summary.bytes += result.bytes;
      if (result.status === 'failed') summary.failed += 1;
    } catch {
      summary.failed += 1;
      archiveLogFailure('archive_unexpected', accountId);
    }
  }
  return summary;
}

export function auditArchiveView(row: AuditArchiveManifestRow): AuditArchiveView {
  return {
    id: row.id,
    bucket: row.bucket,
    formatVersion: Number(row.format_version),
    fromSeq: Number(row.from_seq),
    toSeq: Number(row.to_seq),
    prevHash: row.prev_hash,
    firstHash: row.first_hash,
    lastHash: row.last_hash,
    rowCount: Number(row.row_count),
    sizeBytes: Number(row.size_bytes),
    kid: row.kid,
    createdAt: Number(row.created_at),
    pruned: row.pruned_at !== null && row.pruned_at !== undefined,
    prunedAt: row.pruned_at === null || row.pruned_at === undefined ? null : Number(row.pruned_at),
  };
}

export async function listAuditArchives(
  env: Pick<Env, 'DB'>, accountId: string, limit = AUDIT_ARCHIVE_LIST_LIMIT,
): Promise<AuditArchiveView[]> {
  const bounded = Math.min(AUDIT_ARCHIVE_LIST_LIMIT, Math.max(1, Math.floor(Number(limit)) || AUDIT_ARCHIVE_LIST_LIMIT));
  try {
    const rows = (await env.DB.prepare(
      `SELECT id, account_id, object_key, bucket, format_version, from_seq, to_seq,
         prev_hash, first_hash, last_hash, row_count, size_bytes, kid, created_at, pruned_at
       FROM audit_archives WHERE account_id = ?
       ORDER BY created_at DESC, from_seq DESC LIMIT ?`,
    ).bind(accountId, bounded).all<AuditArchiveManifestRow>()).results ?? [];
    return rows.map(auditArchiveView);
  } catch {
    // 旧库尚未执行迁移 0030 时返回空清单而不是 500。
    return [];
  }
}

/** 读取并解密一份归档（仅限所属账户）；返回清单行与解密后的 JSONL 审计行。 */
export async function readAuditArchive(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY'> & Partial<Pick<Env, 'ENCRYPTION_KEYS' | 'BACKUPS' | 'RECORDINGS'>>,
  accountId: string, archiveId: string,
): Promise<{ manifest: AuditArchiveManifestRow; rows: AuditArchiveRow[]; jsonl: string }> {
  const row = await env.DB.prepare(
    `SELECT id, account_id, object_key, bucket, format_version, from_seq, to_seq,
       prev_hash, first_hash, last_hash, row_count, size_bytes, kid, created_at, pruned_at
     FROM audit_archives WHERE id = ? AND account_id = ?`,
  ).bind(archiveId, accountId).first<AuditArchiveManifestRow>();
  if (!row) throw new APIError('审计归档不存在。', 404);
  if (row.pruned_at !== null && row.pruned_at !== undefined) {
    throw new APIError('审计归档对象已按保留策略清理。', 410, 'audit_archive_pruned');
  }
  const bucket = auditArchiveBucketByName(env, row.bucket);
  if (!bucket) throw new APIError('审计归档所用 R2 桶未绑定。', 409, 'audit_archive_bucket_missing');
  const object = await bucket.get(row.object_key);
  if (!object) throw new APIError('审计归档对象不存在（可能已被清理或删除）。', 404, 'audit_archive_missing');
  const body = await object.text();
  if (encoder.encode(body).length > MAX_AUDIT_ARCHIVE_OBJECT_BYTES) {
    throw new APIError('审计归档对象超过大小限制。', 413, 'audit_archive_too_large');
  }
  let decrypted: { rows: AuditArchiveRow[] };
  try {
    decrypted = await decryptAuditArchiveBody(env, accountId, archiveId, body);
  } catch {
    throw new APIError('审计归档解密或格式校验失败。', 500, 'audit_archive_corrupted');
  }
  if (decrypted.rows.length !== Number(row.row_count)) {
    throw new APIError('审计归档行数与清单不一致。', 500, 'audit_archive_corrupted');
  }
  const jsonl = archiveRowsToJsonl(decrypted.rows);
  return { manifest: row, rows: decrypted.rows, jsonl };
}
