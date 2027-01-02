import type { Env } from '../types.ts';
import { ciphertextHeader, decryptBytes, encryptBytes, resolveEncryptionKeys } from './crypto.ts';
import { AUDIT_HARD_LIMIT, auditRetentionLimit } from './audit-limits.ts';
import { APIError } from './http.ts';
import { logObservabilityEvent } from '../observability/log.ts';

/**
 * 审计日志自动归档（C2 完整性）——已停用：
 *
 * 该能力依赖 R2 桶保存加密归档对象，已随本次部署去 R2 一并停用。定时任务与
 * 手动归档入口始终跳过且不访问 D1/R2；`GET /api/audit/archives` 固定返回
 * `{ enabled: false, archives: [] }`，下载入口返回明确的停用错误。
 * 保留既有格式解析、加密/解密与清单辅助函数供数据结构测试与离线校验使用。
 */

export const AUDIT_ARCHIVE_FORMAT = 'edgessh-audit-archive';
export const AUDIT_ARCHIVE_VERSION = 1;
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
  & Partial<Pick<Env, 'ENCRYPTION_KEYS'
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

/** R2 审计归档已停用：不存在可用归档桶。 */
export function auditArchiveBucket(_env?: unknown): null {
  return null;
}

export function auditArchiveBucketByName(_env?: unknown, _name?: string): null {
  return null;
}

export function auditArchiveEnabled(_env?: unknown): boolean {
  return false;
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

/** R2 审计归档已停用：不执行任何对象清理。 */
export async function pruneAuditArchives(
  _env: AuditArchiveEnv, _accountId: string, _now: number,
): Promise<number> {
  return 0;
}

export interface AuditArchiveAccountOptions {
  now?: number;
}

/**
 * 单账户归档入口：R2 归档已停用，直接返回 skipped 且不修改任何 D1 审计行。
 */
export async function runAuditArchiveForAccount(
  _env: AuditArchiveEnv, accountId: string, _options: AuditArchiveAccountOptions = {},
): Promise<AuditArchiveAccountResult> {
  const result: AuditArchiveAccountResult = {
    accountId, status: 'skipped', skipped: 'r2_disabled', archived: 0, archives: 0, deleted: 0,
    legacyDeleted: 0, pruned: 0, bytes: 0,
  };
  logObservabilityEvent({
    event: 'audit.archive_skipped',
    level: 'info',
    stage: 'audit',
    operation: 'archive',
    errorKind: 'config',
    errorCode: 'r2_disabled',
    retryable: false,
    hostId: accountId,
  });
  return result;
}

/**
 * 定时任务入口：R2 归档已停用，直接返回 skipped 且不访问 D1/存储。
 */
export async function runAuditArchiveTask(
  _env: AuditArchiveEnv, _now = Date.now(),
): Promise<AuditArchiveTaskSummary> {
  return {
    accounts: 0, archived: 0, archives: 0, deleted: 0, pruned: 0, bytes: 0, failed: 0,
    skipped: 'r2_disabled',
  };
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

/** R2 审计归档已停用：下载入口返回明确停用错误，不访问 D1/存储。 */
export async function readAuditArchive(
  _env: Pick<Env, 'DB' | 'ENCRYPTION_KEY'> & Partial<Pick<Env, 'ENCRYPTION_KEYS'>>,
  _accountId: string, _archiveId: string,
): Promise<{ manifest: AuditArchiveManifestRow; rows: AuditArchiveRow[]; jsonl: string }> {
  throw new APIError('审计归档功能已停用：部署不再使用 R2 存储，历史归档对象不可访问。', 410, 'audit_archive_disabled');
}
