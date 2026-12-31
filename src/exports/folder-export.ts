/**
 * 大目录异步打包导出（B2）Worker 侧：任务表、配额/并发、过期清理与 HTTP 路由。
 *
 * - 同步目录下载（/api/sftp-download kind=folder）保持 64 MiB 上限不变；
 *   超过上限的目录由本模块创建 D1 任务并派发到 SSHSessionDO 的 /folder-export 内部入口，
 *   DO 在后台通过 SFTP 流式生成 store 模式 ZIP 写入 BACKUPS R2 桶的 exports/ 前缀。
 * - 任务状态：pending → running → ready / failed / cancelled / expired。
 * - 过期对象不新增 Cron Trigger：在创建/列表/查询/下载/取消/重试路由入口按账户有界清理
 *   （每次最多 200 条），先删除 R2 对象再把任务标记为 expired/failed，随后删除终态行。
 * - 鉴权与敏感操作一致：列表/状态需要 read；创建/下载/取消/重试需要 sftp；
 *   CLI 令牌按 hostIds 过滤；创建、下载与重试启用 MFA 时要求 step-up；写审计白名单动作。
 */
import type { Env, SSHConnectionConfig } from '../types.ts';
import { parseConnectMessage } from '../types.ts';
import { APIError, json, readJSON } from '../accounts/http.ts';
import { secureResponse } from '../http-security.ts';
import { assertCliTokenAction, cliTokenAllowsHost, type CliTokenContext } from '../accounts/cli-tokens.ts';
import { requireStepUp } from '../accounts/security.ts';
import { recordAudit, requestAuditSource } from '../accounts/audit.ts';
import { hostSessionContext } from '../accounts/session-placement.ts';
import type { SessionPlacementRegion } from '../shared/host-contracts.ts';
import { hostConnectConfig } from '../accounts/batch.ts';
import type { HostPayload } from '../accounts/host-payload.ts';
import { downloadContentDisposition } from '../backend/download-response.ts';
import {
  FOLDER_EXPORT_ENCRYPTION_V1,
  FOLDER_EXPORT_HEADER_SIZE,
  createFolderExportDecryptStream,
  folderExportCipherRange,
  folderExportEncryptedSize,
  importFolderExportKey,
  parseFolderExportHeader,
  unwrapFolderExportKey,
} from './folder-export-crypto.ts';

export const FOLDER_EXPORT_DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
/** ZIP 总大小上限为 4 GiB（zipArchiveSize 校验），预留 1 MiB 给条目头与中央目录。 */
export const FOLDER_EXPORT_HARD_MAX_BYTES = 4 * 1024 * 1024 * 1024 - 1024 * 1024;
export const FOLDER_EXPORT_DEFAULT_MAX_FILES = 10_000;
export const FOLDER_EXPORT_HARD_MAX_FILES = 50_000;
export const FOLDER_EXPORT_DEFAULT_CONCURRENCY = 1;
export const FOLDER_EXPORT_HARD_CONCURRENCY = 4;
export const FOLDER_EXPORT_DEFAULT_QUOTA_BYTES = 2 * 1024 * 1024 * 1024;
export const FOLDER_EXPORT_HARD_QUOTA_BYTES = 10 * 1024 * 1024 * 1024;
export const FOLDER_EXPORT_DEFAULT_RETENTION_HOURS = 24;
export const FOLDER_EXPORT_MAX_RETENTION_HOURS = 168;
/** 单个后台导出任务最长存活时间（与 SFTP 会话允许的最长时限一致）。 */
export const FOLDER_EXPORT_ACTIVE_MAX_MS = 24 * 60 * 60 * 1000;
export const FOLDER_EXPORT_SESSION_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** 过期/超时状态保留一天便于用户看到原因，之后由下一次有界清理删除行。 */
export const FOLDER_EXPORT_EXPIRED_GRACE_MS = 24 * 60 * 60 * 1000;
export const FOLDER_EXPORT_PURGE_LIMIT = 200;

export const FOLDER_EXPORT_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const ROUTE_PATTERN = /^\/api\/folder-exports(?:\/([^/]+)(?:\/(download|cancel|retry))?)?$/;

export type FolderExportStatus = 'pending' | 'running' | 'ready' | 'failed' | 'cancelled' | 'expired';

export interface FolderExportTask {
  id: string;
  hostId: string;
  path: string;
  filename: string;
  status: FolderExportStatus;
  sizeBytes: number;
  processedBytes: number;
  fileCount: number;
  processedFiles: number;
  error: string | null;
  etag: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  expiresAt: number;
  updatedAt: number;
}

export interface FolderExportRow {
  id: string;
  account_id: string;
  host_id: string;
  path: string;
  root_name: string;
  object_key: string;
  status: string;
  max_bytes: number;
  max_files: number;
  size_bytes: number;
  processed_bytes: number;
  file_count: number;
  processed_files: number;
  error: string | null;
  etag: string | null;
  encryption: string;
  encryption_key: string | null;
  encrypted_size_bytes: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  expires_at: number;
  updated_at: number;
}

export interface FolderExportLimits {
  maxBytes: number;
  maxFiles: number;
  concurrency: number;
  quotaBytes: number;
  retentionHours: number;
}

type FolderExportLimitsEnv = Partial<Pick<Env,
  'FOLDER_EXPORT_MAX_BYTES' | 'FOLDER_EXPORT_MAX_FILES' | 'FOLDER_EXPORT_QUOTA_BYTES'
  | 'FOLDER_EXPORT_CONCURRENCY' | 'FOLDER_EXPORT_RETENTION_HOURS'>>;

export type FolderExportStoreEnv = Pick<Env, 'DB'> & Partial<Pick<Env, 'BACKUPS'>>;

const ROW_COLUMNS = `id, account_id, host_id, path, root_name, object_key, status, max_bytes, max_files,
  size_bytes, processed_bytes, file_count, processed_files, error, etag, encryption, encryption_key,
  encrypted_size_bytes, created_at, started_at, finished_at, expires_at, updated_at`;

function envInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function folderExportLimits(env: FolderExportLimitsEnv): FolderExportLimits {
  return {
    maxBytes: envInt(env.FOLDER_EXPORT_MAX_BYTES, FOLDER_EXPORT_DEFAULT_MAX_BYTES, 1, FOLDER_EXPORT_HARD_MAX_BYTES),
    maxFiles: envInt(env.FOLDER_EXPORT_MAX_FILES, FOLDER_EXPORT_DEFAULT_MAX_FILES, 1, FOLDER_EXPORT_HARD_MAX_FILES),
    concurrency: envInt(env.FOLDER_EXPORT_CONCURRENCY, FOLDER_EXPORT_DEFAULT_CONCURRENCY, 1, FOLDER_EXPORT_HARD_CONCURRENCY),
    quotaBytes: envInt(env.FOLDER_EXPORT_QUOTA_BYTES, FOLDER_EXPORT_DEFAULT_QUOTA_BYTES, 0, FOLDER_EXPORT_HARD_QUOTA_BYTES),
    retentionHours: envInt(env.FOLDER_EXPORT_RETENTION_HOURS, FOLDER_EXPORT_DEFAULT_RETENTION_HOURS, 1, FOLDER_EXPORT_MAX_RETENTION_HOURS),
  };
}

export function folderExportObjectKey(accountId: string, taskId: string): string {
  return `exports/${accountId}/${taskId}.zip`;
}

export function folderExportFilename(rootName: string, id?: string): string {
  const name = typeof rootName === 'string' ? rootName.trim() : '';
  if (name && name.length <= 200 && !/[\x00-\x1f\x7f/\\]/.test(name)) return `${name}.zip`;
  return id ? `export-${id.slice(0, 8)}.zip` : 'export.zip';
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) {
    const value = bytes / 1024 ** 3;
    return `${Number.isInteger(value) ? value : value.toFixed(2)} GiB`;
  }
  if (bytes >= 1024 ** 2) {
    const value = bytes / 1024 ** 2;
    return `${Number.isInteger(value) ? value : value.toFixed(1)} MiB`;
  }
  return `${bytes} B`;
}

function normalizeStatus(raw: string): FolderExportStatus {
  return raw === 'running' || raw === 'ready' || raw === 'failed' || raw === 'cancelled' || raw === 'expired'
    ? raw
    : 'pending';
}

function rowToTask(row: FolderExportRow): FolderExportTask {
  return {
    id: row.id,
    hostId: row.host_id,
    path: row.path,
    filename: folderExportFilename(row.root_name, row.id),
    status: normalizeStatus(row.status),
    sizeBytes: Number(row.size_bytes),
    processedBytes: Number(row.processed_bytes),
    fileCount: Number(row.file_count),
    processedFiles: Number(row.processed_files),
    error: row.error ?? null,
    etag: row.etag ?? null,
    createdAt: Number(row.created_at),
    startedAt: row.started_at === null || row.started_at === undefined ? null : Number(row.started_at),
    finishedAt: row.finished_at === null || row.finished_at === undefined ? null : Number(row.finished_at),
    expiresAt: Number(row.expires_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * 有界清理过期导出任务（每次最多 200 条）：
 * - ready 过期：删除 R2 对象，状态改为 expired（保留 1 天便于观察）；
 * - pending/running 超过最长存活时间：删除可能存在的半成品对象，状态改为 failed；
 * - 其余终态（failed/cancelled/expired）过期：删除行与残留对象。
 */
export async function purgeExpiredFolderExports(
  env: FolderExportStoreEnv, now = Date.now(), accountId?: string,
): Promise<number> {
  let rows: { results?: FolderExportRow[] };
  try {
    const where = accountId ? 'expires_at <= ? AND account_id = ?' : 'expires_at <= ?';
    const binds = accountId ? [now, accountId] : [now];
    rows = await env.DB.prepare(
      `SELECT ${ROW_COLUMNS} FROM folder_exports WHERE ${where} ORDER BY expires_at ASC LIMIT ${FOLDER_EXPORT_PURGE_LIMIT}`,
    ).bind(...binds).all<FolderExportRow>();
  } catch {
    return 0;
  }
  let purged = 0;
  for (const row of rows.results ?? []) {
    try {
      if (row.object_key && env.BACKUPS) await env.BACKUPS.delete(row.object_key);
      const status = normalizeStatus(row.status);
      if (status === 'ready') {
        await env.DB.prepare(
          `UPDATE folder_exports SET status = 'expired', error = ?, expires_at = ?, updated_at = ?
           WHERE id = ? AND account_id = ?`,
        ).bind('导出已过期，请重新创建。', now + FOLDER_EXPORT_EXPIRED_GRACE_MS, now, row.id, row.account_id).run();
      } else if (status === 'pending' || status === 'running') {
        await env.DB.prepare(
          `UPDATE folder_exports SET status = 'failed', error = ?, finished_at = ?, expires_at = ?, updated_at = ?
           WHERE id = ? AND account_id = ?`,
        ).bind('导出任务超时。', now, now + FOLDER_EXPORT_EXPIRED_GRACE_MS, now, row.id, row.account_id).run();
      } else {
        await env.DB.prepare('DELETE FROM folder_exports WHERE id = ? AND account_id = ?')
          .bind(row.id, row.account_id).run();
      }
      purged++;
    } catch {
      // 单条清理失败不阻塞其余过期任务；下次路由访问会重试。
    }
  }
  return purged;
}

export async function loadFolderExportRow(
  env: Pick<Env, 'DB'>, accountId: string, id: string,
): Promise<FolderExportRow | null> {
  if (!FOLDER_EXPORT_ID_PATTERN.test(id)) return null;
  const row = await env.DB.prepare(
    `SELECT ${ROW_COLUMNS} FROM folder_exports WHERE id = ? AND account_id = ?`,
  ).bind(id, accountId).first<FolderExportRow>();
  return row ?? null;
}

async function activeExportCount(env: Pick<Env, 'DB'>, accountId: string, now: number): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM folder_exports
     WHERE account_id = ? AND status IN ('pending', 'running') AND expires_at > ?`,
  ).bind(accountId, now).first<{ count: number }>();
  return Number(row?.count ?? 0);
}

async function accountExportUsage(env: Pick<Env, 'DB'>, accountId: string, now: number): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE
       WHEN status = 'ready' THEN size_bytes
       WHEN status IN ('pending', 'running') THEN max_bytes
       ELSE 0 END), 0) AS total
     FROM folder_exports WHERE account_id = ? AND expires_at > ?`,
  ).bind(accountId, now).first<{ total: number }>();
  return Number(row?.total ?? 0);
}

async function assertExportCapacity(
  env: Pick<Env, 'DB'>, accountId: string, limits: FolderExportLimits, now: number,
): Promise<void> {
  const active = await activeExportCount(env, accountId, now);
  if (active >= limits.concurrency) {
    throw new APIError(
      `当前已有 ${active} 个进行中的后台导出任务（每账户上限 ${limits.concurrency} 个），请等待完成或取消后再试。`,
      429,
      'folder_export_concurrency_limit',
    );
  }
  const usage = await accountExportUsage(env, accountId, now);
  if (limits.quotaBytes <= 0 || usage + limits.maxBytes > limits.quotaBytes) {
    throw new APIError(
      `后台导出配额不足：每账户上限 ${formatBytes(limits.quotaBytes)}，已占用 ${formatBytes(usage)}，`
      + `本次任务需要预留 ${formatBytes(limits.maxBytes)}。`,
      429,
      'folder_export_quota_exceeded',
    );
  }
}

function normalizeHostId(value: unknown): string {
  if (typeof value !== 'string' || !HOST_ID_PATTERN.test(value)) throw new APIError('主机 ID 无效。', 400);
  return value.toLowerCase();
}

function normalizeRemotePath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || value.includes('\0')) {
    throw new APIError('远端目录路径无效。', 400);
  }
  const segments = value.replace(/\/+$/, '').split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === '.' || segment === '..')) {
    throw new APIError('远端目录路径无效。', 400);
  }
  const rootName = segments[segments.length - 1];
  if (!rootName || rootName.includes('\\') || /[\x00-\x1f/]/.test(rootName)) {
    throw new APIError('远端目录名称无效。', 400);
  }
  return value;
}

async function buildExportConnectConfig(
  env: Env, accountId: string, hostId: string,
): Promise<{ config: SSHConnectionConfig; placementHint?: SessionPlacementRegion }> {
  const context = await hostSessionContext(env, accountId, hostId);
  if (!context) throw new APIError('主机不存在。', 404);
  try {
    const base = hostConnectConfig(context.payload as unknown as HostPayload);
    const config = parseConnectMessage({
      ...base,
      mode: 'sftp',
      timeoutMs: FOLDER_EXPORT_SESSION_TIMEOUT_MS,
    });
    return {
      config,
      ...(context.placementHint ? { placementHint: context.placementHint } : {}),
    };
  } catch {
    throw new APIError('主机配置不完整，无法建立连接。', 500);
  }
}

async function dispatchFolderExport(
  env: Env, accountId: string, hostId: string, config: SSHConnectionConfig,
  placementHint: SessionPlacementRegion | undefined, taskId: string,
): Promise<void> {
  const id = env.SSH_SESSIONS.newUniqueId();
  const stub = env.SSH_SESSIONS.get(id, placementHint ? { locationHint: placementHint } : undefined);
  const response = await stub.fetch(new Request('https://session.internal/folder-export', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-account-id': accountId,
      'x-host-id': hostId,
    },
    body: JSON.stringify({ taskId, config }),
  }));
  if (!response.ok) {
    let message = `后台导出任务派发失败（${response.status}）。`;
    try {
      const data = await response.json() as { error?: unknown };
      if (typeof data.error === 'string' && data.error) message = data.error;
    } catch { /* 非 JSON 错误响应沿用默认文案。 */ }
    throw new APIError(message, 502, 'folder_export_dispatch_failed');
  }
}

async function markDispatchFailed(
  env: Pick<Env, 'DB'>, accountId: string, id: string, message: string, now: number, retentionMs: number,
): Promise<void> {
  try {
    await env.DB.prepare(
      `UPDATE folder_exports SET status = 'failed', error = ?, finished_at = ?, expires_at = ?, updated_at = ?
       WHERE id = ? AND account_id = ? AND status = 'pending'`,
    ).bind(message.slice(0, 300), now, now + retentionMs, now, id, accountId).run();
  } catch { /* 尽力标记失败；DO 侧/清理任务会兜底 */ }
}

async function createExport(
  request: Request, env: Env, accountId: string, cliToken?: CliTokenContext,
): Promise<Response> {
  assertCliTokenAction(cliToken, 'sftp');
  const body = await readJSON(request);
  for (const key of Object.keys(body)) {
    if (key !== 'hostId' && key !== 'path') throw new APIError('请求包含不支持的字段。', 400);
  }
  const hostId = normalizeHostId(body.hostId);
  const path = normalizeRemotePath(body.path);
  if (!cliTokenAllowsHost(cliToken, hostId)) throw new APIError('CLI 令牌无权访问此主机。', 403);
  if (!env.BACKUPS) {
    throw new APIError('后台导出未配置：需要绑定 BACKUPS R2 桶。', 409, 'folder_export_not_configured');
  }
  await requireStepUp(request, env, accountId);
  const now = Date.now();
  await purgeExpiredFolderExports(env, now, accountId);
  const limits = folderExportLimits(env);
  const maxBytes = Math.min(limits.maxBytes, limits.quotaBytes);
  if (maxBytes <= 0) {
    throw new APIError('后台导出配额为 0，已禁用后台导出。', 429, 'folder_export_quota_exceeded');
  }
  const effectiveLimits: FolderExportLimits = { ...limits, maxBytes };
  await assertExportCapacity(env, accountId, effectiveLimits, now);
  const { config, placementHint } = await buildExportConnectConfig(env, accountId, hostId);
  const id = crypto.randomUUID();
  const objectKey = folderExportObjectKey(accountId, id);
  const segments = path.replace(/\/+$/, '').split('/').filter(Boolean);
  const rootName = segments[segments.length - 1] ?? '';
  const expiresAt = now + FOLDER_EXPORT_ACTIVE_MAX_MS;
  try {
    await env.DB.prepare(
      `INSERT INTO folder_exports(id, account_id, host_id, path, root_name, object_key, status, max_bytes, max_files,
        size_bytes, processed_bytes, file_count, processed_files, error, etag, created_at, started_at, finished_at,
        expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0, 0, 0, 0, NULL, NULL, ?, NULL, NULL, ?, ?)`,
    ).bind(
      id, accountId, hostId, path, rootName, objectKey, maxBytes, limits.maxFiles, now, expiresAt, now,
    ).run();
  } catch {
    throw new APIError('创建后台导出任务失败，请稍后重试。', 500);
  }
  await recordAudit(env, accountId, 'folder_export.create', 'folder_export', id, requestAuditSource(env, cliToken));
  const retentionMs = limits.retentionHours * 60 * 60 * 1000;
  try {
    await dispatchFolderExport(env, accountId, hostId, config, placementHint, id);
  } catch (error) {
    const message = error instanceof Error ? error.message : '后台导出任务派发失败。';
    await markDispatchFailed(env, accountId, id, message, now, retentionMs);
    throw error instanceof APIError ? error : new APIError(message, 502, 'folder_export_dispatch_failed');
  }
  const row = await loadFolderExportRow(env, accountId, id);
  return json({ export: row ? rowToTask(row) : null }, 202);
}

async function listExports(
  request: Request, env: Env, accountId: string, cliToken?: CliTokenContext,
): Promise<Response> {
  assertCliTokenAction(cliToken, 'read');
  const url = new URL(request.url);
  const rawHostId = url.searchParams.get('hostId');
  const hostId = rawHostId === null ? null : normalizeHostId(rawHostId);
  const now = Date.now();
  await purgeExpiredFolderExports(env, now, accountId);
  const rows = hostId
    ? await env.DB.prepare(
      `SELECT ${ROW_COLUMNS} FROM folder_exports
       WHERE account_id = ? AND host_id = ? AND expires_at > ? ORDER BY created_at DESC, rowid DESC LIMIT 100`,
    ).bind(accountId, hostId, now).all<FolderExportRow>()
    : await env.DB.prepare(
      `SELECT ${ROW_COLUMNS} FROM folder_exports
       WHERE account_id = ? AND expires_at > ? ORDER BY created_at DESC, rowid DESC LIMIT 100`,
    ).bind(accountId, now).all<FolderExportRow>();
  const exports = (rows.results ?? [])
    .filter((row) => cliTokenAllowsHost(cliToken, row.host_id))
    .map(rowToTask);
  return json({ exports });
}

async function cancelExport(
  env: Env, accountId: string, id: string, cliToken?: CliTokenContext,
): Promise<Response> {
  assertCliTokenAction(cliToken, 'sftp');
  const now = Date.now();
  await purgeExpiredFolderExports(env, now, accountId);
  const row = await loadFolderExportRow(env, accountId, id);
  if (!row) throw new APIError('导出任务不存在或已过期。', 404);
  if (!cliTokenAllowsHost(cliToken, row.host_id)) throw new APIError('CLI 令牌无权访问此导出。', 403);
  const status = normalizeStatus(row.status);
  if (status === 'cancelled') return json({ export: rowToTask(row) });
  if (status !== 'pending' && status !== 'running') {
    throw new APIError('导出任务当前状态不可取消。', 409, 'folder_export_not_cancellable');
  }
  const limits = folderExportLimits(env);
  const retentionMs = limits.retentionHours * 60 * 60 * 1000;
  const result = await env.DB.prepare(
    `UPDATE folder_exports SET status = 'cancelled', error = ?, finished_at = ?, expires_at = ?, updated_at = ?
     WHERE id = ? AND account_id = ? AND status IN ('pending', 'running')`,
  ).bind('已取消。', now, now + retentionMs, now, id, accountId).run();
  if (row.object_key && env.BACKUPS) await env.BACKUPS.delete(row.object_key).catch(() => undefined);
  if (result.meta?.changes) {
    await recordAudit(env, accountId, 'folder_export.cancel', 'folder_export', id, requestAuditSource(env, cliToken));
  }
  const fresh = await loadFolderExportRow(env, accountId, id);
  if (!fresh) throw new APIError('导出任务不存在或已过期。', 404);
  if (!result.meta?.changes && normalizeStatus(fresh.status) !== 'cancelled') {
    throw new APIError('导出任务当前状态不可取消。', 409, 'folder_export_not_cancellable');
  }
  return json({ export: rowToTask(fresh) });
}

async function retryExport(
  request: Request, env: Env, accountId: string, id: string, cliToken?: CliTokenContext,
): Promise<Response> {
  assertCliTokenAction(cliToken, 'sftp');
  if (!env.BACKUPS) {
    throw new APIError('后台导出未配置：需要绑定 BACKUPS R2 桶。', 409, 'folder_export_not_configured');
  }
  await requireStepUp(request, env, accountId);
  const now = Date.now();
  await purgeExpiredFolderExports(env, now, accountId);
  const row = await loadFolderExportRow(env, accountId, id);
  if (!row) throw new APIError('导出任务不存在或已过期。', 404);
  if (!cliTokenAllowsHost(cliToken, row.host_id)) throw new APIError('CLI 令牌无权访问此导出。', 403);
  const status = normalizeStatus(row.status);
  if (status !== 'failed' && status !== 'cancelled' && status !== 'expired') {
    throw new APIError('仅失败、已取消或已过期的导出任务可以重试。', 409, 'folder_export_not_retryable');
  }
  const limits = folderExportLimits(env);
  const maxBytes = Math.min(limits.maxBytes, limits.quotaBytes);
  if (maxBytes <= 0) {
    throw new APIError('后台导出配额为 0，已禁用后台导出。', 429, 'folder_export_quota_exceeded');
  }
  await assertExportCapacity(env, accountId, { ...limits, maxBytes }, now);
  const { config, placementHint } = await buildExportConnectConfig(env, accountId, row.host_id);
  const expiresAt = now + FOLDER_EXPORT_ACTIVE_MAX_MS;
  const updated = await env.DB.prepare(
    `UPDATE folder_exports SET status = 'pending', max_bytes = ?, max_files = ?, size_bytes = 0, processed_bytes = 0,
      file_count = 0, processed_files = 0, error = NULL, etag = NULL, encryption = 'none', encryption_key = NULL,
      encrypted_size_bytes = 0, started_at = NULL, finished_at = NULL, expires_at = ?, updated_at = ?
     WHERE id = ? AND account_id = ? AND status = ?`,
  ).bind(maxBytes, limits.maxFiles, expiresAt, now, id, accountId, row.status).run();
  if (!updated.meta?.changes) {
    throw new APIError('导出任务状态已变化，请刷新后重试。', 409, 'folder_export_not_retryable');
  }
  if (row.object_key && env.BACKUPS) await env.BACKUPS.delete(row.object_key).catch(() => undefined);
  await recordAudit(env, accountId, 'folder_export.retry', 'folder_export', id, requestAuditSource(env, cliToken));
  const retentionMs = limits.retentionHours * 60 * 60 * 1000;
  try {
    await dispatchFolderExport(env, accountId, row.host_id, config, placementHint, id);
  } catch (error) {
    const message = error instanceof Error ? error.message : '后台导出任务派发失败。';
    await markDispatchFailed(env, accountId, id, message, now, retentionMs);
    throw error instanceof APIError ? error : new APIError(message, 502, 'folder_export_dispatch_failed');
  }
  const fresh = await loadFolderExportRow(env, accountId, id);
  return json({ export: fresh ? rowToTask(fresh) : null }, 202);
}

type ByteRange = { start: number; end: number };

function parseExportRange(value: string | null, total: number): ByteRange | 'unsatisfiable' | null {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return null;
  let start: number;
  let end: number;
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || total <= 0) return 'unsatisfiable';
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(rawStart);
    if (!Number.isSafeInteger(start)) return null;
    end = rawEnd === '' ? total - 1 : Number(rawEnd);
    if (!Number.isSafeInteger(end)) return null;
    if (start >= total || end < start) return 'unsatisfiable';
    if (end >= total) end = total - 1;
  }
  return { start, end };
}

async function readBodyBytes(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      total += value.length;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new Error('body too large');
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* 已释放 */ }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

/**
 * 解密型导出对象的下载准备：先校验密文对象总长与头部（魔数/版本/分块参数/明文总长），
 * 再用 D1 中包装的文件密钥解开密钥，按明文 Range 只读取覆盖所需密文块。
 */
async function prepareEncryptedDownload(
  env: Env, accountId: string, row: FolderExportRow, total: number, range: ByteRange | null,
): Promise<{ body: ReadableStream<Uint8Array> | null; etag: string }> {
  const bucket = env.BACKUPS;
  if (!bucket) throw new APIError('后台导出未配置：需要绑定 BACKUPS R2 桶。', 409, 'folder_export_not_configured');
  const storedCipherSize = Number(row.encrypted_size_bytes);
  if (!Number.isSafeInteger(storedCipherSize) || storedCipherSize <= 0) {
    throw new APIError('导出文件元数据缺少密文长度，对象可能已损坏。', 500, 'folder_export_corrupted');
  }
  let etag = row.etag ?? '';
  if (typeof bucket.head === 'function') {
    const head = await bucket.head(row.object_key);
    if (!head) throw new APIError('导出文件不存在或已过期，请重新创建。', 404, 'folder_export_missing');
    if (Number(head.size) !== storedCipherSize) {
      throw new APIError('导出文件已截断或大小异常，无法下载。', 500, 'folder_export_corrupted');
    }
    if (!etag && head.etag) etag = head.etag;
  }
  const headerObject = await bucket.get(row.object_key, {
    range: { offset: 0, length: FOLDER_EXPORT_HEADER_SIZE },
  });
  if (!headerObject) throw new APIError('导出文件不存在或已过期，请重新创建。', 404, 'folder_export_missing');
  if (!etag && headerObject.etag) etag = headerObject.etag;
  let headerBytes: Uint8Array;
  try {
    headerBytes = await readBodyBytes(headerObject.body, FOLDER_EXPORT_HEADER_SIZE);
  } catch {
    throw new APIError('导出文件头部读取失败或对象已损坏。', 500, 'folder_export_corrupted');
  }
  let header;
  try {
    header = parseFolderExportHeader(headerBytes);
  } catch (error) {
    throw new APIError(
      error instanceof Error ? error.message : '导出文件格式不受支持或已损坏。',
      500,
      'folder_export_corrupted',
    );
  }
  if (header.plaintextSize !== total) {
    throw new APIError('导出文件大小与任务记录不一致，对象可能已损坏。', 500, 'folder_export_corrupted');
  }
  let expectedCipherSize: number;
  try {
    expectedCipherSize = folderExportEncryptedSize(header.plaintextSize, header.chunkSize);
  } catch {
    throw new APIError('导出文件头部无效，无法下载。', 500, 'folder_export_corrupted');
  }
  if (expectedCipherSize !== storedCipherSize) {
    throw new APIError('导出文件元数据不一致，对象可能已损坏。', 500, 'folder_export_corrupted');
  }
  if (!row.encryption_key) {
    throw new APIError('导出文件缺少解密密钥。', 500, 'folder_export_decrypt_failed');
  }
  let key: CryptoKey;
  try {
    const raw = await unwrapFolderExportKey(row.encryption_key, env, accountId, row.id);
    try {
      key = await importFolderExportKey(raw);
    } finally {
      raw.fill(0);
    }
  } catch {
    throw new APIError('导出文件解密失败：密钥不匹配或对象已损坏。', 500, 'folder_export_decrypt_failed');
  }
  if (total === 0) return { body: null, etag };
  const start = range ? range.start : 0;
  const end = range ? range.end : total - 1;
  const cipherRange = folderExportCipherRange(header, start, end);
  const cipherObject = await bucket.get(row.object_key, {
    range: { offset: cipherRange.offset, length: cipherRange.length },
  });
  if (!cipherObject) throw new APIError('导出文件不存在或已过期，请重新创建。', 404, 'folder_export_missing');
  if (!etag && cipherObject.etag) etag = cipherObject.etag;
  const body = createFolderExportDecryptStream(cipherObject.body, {
    key, header, accountId, taskId: row.id, start, end,
  });
  return { body, etag };
}

async function downloadExport(
  request: Request, env: Env, accountId: string, id: string, cliToken?: CliTokenContext,
): Promise<Response> {
  assertCliTokenAction(cliToken, 'sftp');
  if (!env.BACKUPS) {
    throw new APIError('后台导出未配置：需要绑定 BACKUPS R2 桶。', 409, 'folder_export_not_configured');
  }
  const now = Date.now();
  await purgeExpiredFolderExports(env, now, accountId);
  const row = await loadFolderExportRow(env, accountId, id);
  if (!row) throw new APIError('导出任务不存在或已过期。', 404);
  if (!cliTokenAllowsHost(cliToken, row.host_id)) throw new APIError('CLI 令牌无权访问此导出。', 403);
  const taskStatus = normalizeStatus(row.status);
  if (taskStatus === 'expired') throw new APIError('导出已过期，请重新创建。', 410, 'folder_export_expired');
  if (taskStatus === 'pending' || taskStatus === 'running') {
    throw new APIError('导出任务仍在处理中，请稍后再试。', 409, 'folder_export_not_ready');
  }
  if (taskStatus === 'failed') {
    throw new APIError(row.error ? `导出任务失败：${row.error}` : '导出任务失败，请重试。', 409, 'folder_export_not_ready');
  }
  if (taskStatus === 'cancelled') throw new APIError('导出任务已取消。', 409, 'folder_export_not_ready');
  if (taskStatus !== 'ready') throw new APIError('导出任务不可下载。', 409, 'folder_export_not_ready');
  // 下载完整目录内容与下载云端备份同属敏感操作：启用 MFA 时必须 step-up。
  await requireStepUp(request, env, accountId);
  const total = Number(row.size_bytes);
  const range = parseExportRange(request.headers.get('Range'), total);
  if (range === 'unsatisfiable') {
    return secureResponse(Response.json(
      { error: '请求的下载范围无效。', code: 'range_not_satisfiable' },
      { status: 416, headers: { 'Cache-Control': 'no-store', 'Content-Range': `bytes */${total}` } },
    ));
  }
  const partial = range !== null;
  let body: ReadableStream<Uint8Array> | null;
  let etag: string;
  if (row.encryption === FOLDER_EXPORT_ENCRYPTION_V1) {
    ({ body, etag } = await prepareEncryptedDownload(env, accountId, row, total, range));
  } else {
    // 迁移前创建的旧任务行 encryption = 'none'：R2 中为明文 ZIP，保持原有直读与 Range 语义。
    const object = await env.BACKUPS.get(
      row.object_key,
      partial ? { range: { offset: range.start, length: range.end - range.start + 1 } } : undefined,
    );
    if (!object) throw new APIError('导出文件不存在或已过期，请重新创建。', 404, 'folder_export_missing');
    etag = row.etag || object.etag || '';
    body = object.body;
  }
  const headers = new Headers({
    'Content-Type': 'application/zip',
    'Content-Disposition': downloadContentDisposition(folderExportFilename(row.root_name, row.id)),
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes',
    ...(etag ? { ETag: etag.startsWith('"') ? etag : `"${etag}"` } : {}),
  });
  let httpStatus = 200;
  if (partial) {
    httpStatus = 206;
    headers.set('Content-Range', `bytes ${range.start}-${range.end}/${total}`);
    headers.set('Content-Length', String(range.end - range.start + 1));
  } else {
    headers.set('Content-Length', String(total));
  }
  await recordAudit(env, accountId, 'folder_export.download', 'folder_export', id, requestAuditSource(env, cliToken));
  return secureResponse(new Response(body, { status: httpStatus, headers }));
}

/**
 * /api/folder-exports 路由入口：
 * - POST   /api/folder-exports                创建异步导出任务（202）
 * - GET    /api/folder-exports[?hostId=...]   列出当前账户未过期任务
 * - GET    /api/folder-exports/:id            查询任务状态与进度
 * - GET    /api/folder-exports/:id/download   下载就绪 ZIP（支持 Range/ETag/Content-Length）
 * - POST   /api/folder-exports/:id/cancel     取消 pending/running 任务
 * - POST   /api/folder-exports/:id/retry      重试 failed/cancelled/expired 任务
 */
export async function folderExportRoute(
  request: Request, env: Env, accountId: string, pathname: string, cliToken?: CliTokenContext,
): Promise<Response> {
  const match = ROUTE_PATTERN.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const [, rawId, action] = match;
  if (!rawId) {
    if (request.method === 'POST') return await createExport(request, env, accountId, cliToken);
    if (request.method === 'GET') return await listExports(request, env, accountId, cliToken);
    throw new APIError('不支持的请求方法。', 405);
  }
  if (!FOLDER_EXPORT_ID_PATTERN.test(rawId)) throw new APIError('导出任务不存在或已过期。', 404);
  if (!action) {
    if (request.method !== 'GET') throw new APIError('不支持的请求方法。', 405);
    assertCliTokenAction(cliToken, 'read');
    const now = Date.now();
    await purgeExpiredFolderExports(env, now, accountId);
    const row = await loadFolderExportRow(env, accountId, rawId);
    if (!row) throw new APIError('导出任务不存在或已过期。', 404);
    if (!cliTokenAllowsHost(cliToken, row.host_id)) throw new APIError('CLI 令牌无权访问此导出。', 403);
    return json({ export: rowToTask(row) });
  }
  if (action === 'download') {
    if (request.method !== 'GET') throw new APIError('不支持的请求方法。', 405);
    return await downloadExport(request, env, accountId, rawId, cliToken);
  }
  if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
  if (action === 'cancel') return await cancelExport(env, accountId, rawId, cliToken);
  return await retryExport(request, env, accountId, rawId, cliToken);
}
