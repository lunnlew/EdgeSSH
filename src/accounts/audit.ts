import type { Env } from '../types.ts';
import { secureResponse } from '../http-security.ts';
import { authProvider } from './auth-provider.ts';
import { APIError, json } from './http.ts';
import { logObservabilityEvent, resetObservabilitySamplingForTests, shouldSample } from '../observability/log.ts';
import { auditCsv } from './audit-csv.ts';
import { AUDIT_ACTIONS, type AuditAction } from '../shared/audit-actions.ts';
import {
  AUDIT_HARD_LIMIT, AUDIT_LIMIT, AUDIT_MAX_OFFSET, AUDIT_MAX_PAGE_SIZE, AUDIT_MIN_LIMIT, auditRetentionLimit,
} from './audit-limits.ts';
import {
  commitFallbackAuditChainHead, computeAuditChainFields, computeAuditChainFieldsBatch, fallbackAuditChainHead,
  insertChainedAudit, insertChainedAuditBatch, runFallbackAuditChainAppend, verifyAuditChain,
  type AuditChainFields, type AuditChainRecordInput,
} from './audit-chain.ts';
import {
  MAX_AUDIT_ARCHIVE_DOWNLOAD_BYTES, auditArchiveBucket, auditArchiveEnabled, listAuditArchives, readAuditArchive,
} from './audit-archive.ts';

export { AUDIT_ACTIONS, type AuditAction };
export { AUDIT_HARD_LIMIT, AUDIT_LIMIT, AUDIT_MAX_OFFSET, AUDIT_MAX_PAGE_SIZE, AUDIT_MIN_LIMIT, auditRetentionLimit };
const AUDIT_SOURCE_MAX_LENGTH = 128;

export interface AuditEntry {
  id: string;
  action: string;
  targetType: string;
  targetId: string | null;
  createdAt: number;
  source: string | null;
  /** 可选结构化摘要（C5）：仅当前记录带摘要时返回，旧记录保持原响应结构。 */
  details?: string | null;
}

export interface AuditQuery {
  actions?: readonly string[];
  from?: number | null;
  to?: number | null;
  limit?: number;
  offset?: number;
}

export interface AuditPage {
  entries: AuditEntry[];
  total: number;
  offset: number;
  pageSize: number;
  retentionLimit: number;
  hasMore: boolean;
  nextOffset: number | null;
}

interface AuditRow {
  id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  created_at: number;
  source: string | null;
  details: string | null;
}

interface AuditFilter {
  actions: AuditAction[];
  from: number | null;
  to: number | null;
}

/** 审计来源仅保存类别标签（web / access / cli:<令牌名称> / cli），不保存 Cookie、令牌或 IP。 */
export function normalizeAuditSource(source: unknown): string | null {
  if (typeof source !== 'string') return null;
  const cleaned = source.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, AUDIT_SOURCE_MAX_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}

/** 审计结构化摘要上限：仅保存操作计数/结果，拒绝控制字符并截断，绝不保存凭据/命令/IP。 */
export const AUDIT_DETAILS_MAX_LENGTH = 2048;
export function normalizeAuditDetails(details: unknown): string | null {
  if (typeof details !== 'string') return null;
  const cleaned = details.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, AUDIT_DETAILS_MAX_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}

/** 按当前登录方式与 CLI 令牌上下文推断审计来源，调用点无需逐层透传请求对象。 */
export function requestAuditSource(env: Pick<Env, 'AUTH_PROVIDER'>, cliToken?: { name?: string } | null): string {
  if (cliToken) {
    const name = typeof cliToken.name === 'string' ? cliToken.name.trim() : '';
    return normalizeAuditSource(name ? `cli:${name}` : 'cli') ?? 'cli';
  }
  const provider = authProvider(env);
  return provider === 'github' || provider === 'oidc' ? 'web' : 'access';
}

/**
 * session.create 审计采样模式：
 * - `on`（缺省或非法值）：逐条记录（保持现有行为）；
 * - `off`：完全不记录 session.create（其它安全敏感审计动作不受影响）；
 * - 整数 N ≥ 2：每 N 条记录 1 条。
 */
export type AuditSessionCreateMode = { on: true } | { on: false } | { on: true; sampleEvery: number };

export function auditSessionCreateMode(env: Pick<Env, 'AUDIT_SESSION_CREATE'>): AuditSessionCreateMode {
  const raw = env.AUDIT_SESSION_CREATE?.trim().toLowerCase();
  if (!raw) return { on: true };
  if (raw === 'off') return { on: false };
  if (raw === 'on' || raw === '1') return { on: true };
  if (/^\d+$/.test(raw)) {
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value >= 2) return { on: true, sampleEvery: value };
  }
  // 非法值回退默认逐条记录。
  return { on: true };
}

/** 判断本次 session.create 是否应记录审计（采样计数在模块内维护，按账号聚合）。 */
export function shouldAuditSessionCreate(env: Pick<Env, 'AUDIT_SESSION_CREATE'>): boolean {
  const mode = auditSessionCreateMode(env);
  if (!mode.on) return false;
  const every = 'sampleEvery' in mode ? mode.sampleEvery : 1;
  if (every <= 1) return true;
  return shouldSample('audit:session.create', every);
}

/** 仅用于测试隔离 session.create 采样计数。 */
export function resetAuditSamplingForTests(): void {
  resetObservabilitySamplingForTests();
}

export type AuditRecordEnv = Pick<Env, 'DB'> & Partial<Pick<Env, 'AUDIT_CHAIN' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>>;

/**
 * 事件 Webhook 出箱（D2）：审计写入成功后尽力把记录插入 `event_outbox`。
 * 单条 SQL `INSERT ... SELECT ... WHERE EXISTS (启用订阅)` 避免无订阅时多余往返；
 * 批量走一次 `DB.batch`（不可用时逐条）。入箱只保存审计记录本身字段（不含凭据/URL/secret），
 * 任何失败（表缺失、D1 不可用等）只记受控日志，绝不影响审计链与主操作。
 */
async function enqueueEventOutbox(env: Pick<Env, 'DB'>, records: readonly AuditChainRecordInput[]): Promise<void> {
  if (records.length === 0) return;
  try {
    const statements = records.map((record) => env.DB.prepare(
      `INSERT OR IGNORE INTO event_outbox(id, account_id, event_id, action, target_type, target_id, source, details, created_at, attempts, next_attempt_at, status)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'pending'
       WHERE EXISTS (SELECT 1 FROM event_subscriptions WHERE account_id = ? AND enabled = 1)`,
    ).bind(
      crypto.randomUUID(), record.accountId, record.id, record.action, record.targetType, record.targetId,
      record.source, record.details ?? null, record.createdAt, record.createdAt, record.accountId,
    ));
    // 单条审计不使用 DB.batch（保持写入路径仅 prepare+run）；批量入箱才合并为一次 batch。
    if (statements.length > 1 && typeof env.DB.batch === 'function') await env.DB.batch(statements);
    else for (const statement of statements) await statement.run();
  } catch (error) {
    // 旧库尚未应用迁移 0034（表不存在）时静默跳过，不产生噪声日志。
    if (error instanceof Error && /no such table/i.test(error.message)) return;
    logObservabilityEvent({
      event: 'event_outbox.enqueue_failed',
      level: 'warn',
      stage: 'event_outbox',
      errorKind: 'storage',
      errorCode: 'enqueue_failed',
      operation: 'enqueue',
      retryable: true,
    });
  }
}

/**
 * 仅记录敏感操作的类型、资源 ID 与来源类别；不记录凭据、命令内容、IP 或请求体。
 * 审计写入失败不应破坏已经完成的主操作，仅输出不含秘密的服务端日志。
 *
 * 写入始终只有单条 INSERT：每账户硬上限由迁移 0015 的 audit_log_trim 触发器按
 * audit_retention 中同步的保留上限（缺省 1000）条件裁剪，不在写入路径附带 DELETE。
 *
 * 防篡改哈希链（N-4）：配置 AUDIT_CHAIN DO 时由每账户单写者 DO 串行计算 seq/prev_hash/HMAC
 * 并执行单条 INSERT（不在请求内重算整链）；未绑定 DO 的测试/兼容路径使用 isolate 内按账户回退链头。
 * 单条写入与批量写入共用同一账号链，回退路径同样按账号串行化，避免并发重复 seq。
 */
export async function recordAudit(
  env: AuditRecordEnv,
  accountId: string,
  action: AuditAction,
  targetType: string,
  targetId?: string,
  source?: string | null,
  details?: string | null,
): Promise<void> {
  const safeTargetId = typeof targetId === 'string' && targetId.length > 0 && targetId.length <= 128 ? targetId : null;
  const record: AuditChainRecordInput = {
    id: crypto.randomUUID(),
    accountId,
    action,
    targetType: targetType.slice(0, 32),
    targetId: safeTargetId,
    createdAt: Date.now(),
    source: normalizeAuditSource(source),
    details: normalizeAuditDetails(details),
  };
  try {
    if (env.AUDIT_CHAIN) {
      const id = env.AUDIT_CHAIN.idFromName(accountId);
      const response = await env.AUDIT_CHAIN.get(id).fetch(new Request('https://audit-chain.internal/append', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(record),
      }));
      if (!response.ok) throw new Error('Audit chain append failed');
      await enqueueEventOutbox(env, [record]);
      return;
    }
    await runFallbackAuditChainAppend(accountId, async () => {
      const fields: AuditChainFields = await computeAuditChainFields(env, record, fallbackAuditChainHead(accountId));
      await insertChainedAudit(env, record, fields);
      commitFallbackAuditChainHead(accountId, fields);
    });
    await enqueueEventOutbox(env, [record]);
  } catch {
    logObservabilityEvent({
      event: 'audit.write_failed',
      level: 'error',
      stage: 'audit',
      operation: action,
      errorKind: 'storage',
      errorCode: 'audit_write_failed',
      retryable: true,
    });
  }
}

export interface AuditBatchEntry {
  action: AuditAction;
  targetType: string;
  targetId?: string;
  details?: string | null;
}

/** 单次 DO/DB.batch 追加的最大条数（批量执行实际最多 21 条，留出余量并避免超大 D1 batch）。 */
const AUDIT_BATCH_CHUNK_SIZE = 40;

/**
 * 批量写入审计（批量执行：批次来源 + 每主机结果 + 危险命令）：
 * 与单条写入共用同一账号哈希链，经 `AUDIT_CHAIN` 的 `/append-batch` 一次分配连续 seq 并串联 hash，
 * 由 DO 串行化后在单次 D1 batch 中原子写入（未绑定 DO 时使用按账号串行化的 isolate 回退链）；
 * 失败只记录服务端日志，不破坏主操作。
 */
export async function recordAuditBatch(
  env: AuditRecordEnv,
  accountId: string,
  entries: readonly AuditBatchEntry[],
  source?: string | null,
): Promise<void> {
  if (entries.length === 0) return;
  const now = Date.now();
  const normalizedSource = normalizeAuditSource(source);
  const records: AuditChainRecordInput[] = entries.map((entry) => {
    const safeTargetId = typeof entry.targetId === 'string' && entry.targetId.length > 0 && entry.targetId.length <= 128
      ? entry.targetId : null;
    return {
      id: crypto.randomUUID(),
      accountId,
      action: entry.action,
      targetType: entry.targetType.slice(0, 32),
      targetId: safeTargetId,
      createdAt: now,
      source: normalizedSource,
      details: normalizeAuditDetails(entry.details),
    };
  });
  try {
    for (let offset = 0; offset < records.length; offset += AUDIT_BATCH_CHUNK_SIZE) {
      const chunk = records.slice(offset, offset + AUDIT_BATCH_CHUNK_SIZE);
      if (env.AUDIT_CHAIN) {
        const id = env.AUDIT_CHAIN.idFromName(accountId);
        const response = await env.AUDIT_CHAIN.get(id).fetch(new Request('https://audit-chain.internal/append-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId, records: chunk }),
        }));
        if (!response.ok) throw new Error('Audit chain batch append failed');
        await enqueueEventOutbox(env, chunk);
        continue;
      }
      await runFallbackAuditChainAppend(accountId, async () => {
        const result = await computeAuditChainFieldsBatch(env, chunk, fallbackAuditChainHead(accountId));
        await insertChainedAuditBatch(env, chunk, result.fields);
        commitFallbackAuditChainHead(accountId, result.fields[result.fields.length - 1]!);
      });
      await enqueueEventOutbox(env, chunk);
    }
  } catch {
    logObservabilityEvent({
      event: 'audit.write_failed',
      level: 'error',
      stage: 'audit',
      operation: 'batch',
      errorKind: 'storage',
      errorCode: 'audit_write_failed',
      retryable: true,
    });
  }
}

export type AuditRetentionEnv = Pick<Env, 'DB' | 'AUDIT_LIMIT'> & Partial<Pick<Env, 'BACKUPS' | 'RECORDINGS'>>;

/**
 * 低频同步可配置保留窗口：在列出/导出审计时写入 audit_retention 并按当前上限裁剪一次。
 * 绑定可用 R2 归档桶时不在此处删除超出窗口的行（由归档任务先加密归档再删除，避免丢行）；
 * 未绑定 R2 时保持原有语义，直接按保留窗口裁剪（优雅降级）。
 */
async function syncAuditRetention(env: AuditRetentionEnv, accountId: string): Promise<number> {
  const retention = auditRetentionLimit(env);
  try {
    await env.DB.prepare(
      `INSERT INTO audit_retention(account_id, retention_limit) VALUES (?, ?)
       ON CONFLICT(account_id) DO UPDATE SET retention_limit = excluded.retention_limit
       WHERE audit_retention.retention_limit != excluded.retention_limit`,
    ).bind(accountId, retention).run();
    if (!auditArchiveBucket(env)) {
      await env.DB.prepare(
        `DELETE FROM audit_log
         WHERE account_id = ?
           AND id NOT IN (
             SELECT id FROM audit_log WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
           )`,
      ).bind(accountId, accountId, retention).run();
    }
  } catch (error) {
    console.error('[audit] 同步审计保留窗口失败', error instanceof Error ? error.message : 'unknown');
  }
  return retention;
}

function buildFilter(filter: AuditFilter): { where: string; binds: Array<string | number> } {
  const clauses: string[] = [];
  const binds: Array<string | number> = [];
  if (filter.actions.length > 0) {
    clauses.push(`action IN (${filter.actions.map(() => '?').join(', ')})`);
    binds.push(...filter.actions);
  }
  if (filter.from !== null) {
    clauses.push('created_at >= ?');
    binds.push(filter.from);
  }
  if (filter.to !== null) {
    clauses.push('created_at <= ?');
    binds.push(filter.to);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', binds };
}

export async function queryAudit(
  env: AuditRetentionEnv, accountId: string, query: AuditQuery = {},
  options: { syncRetention?: boolean } = {},
): Promise<AuditPage> {
  const retentionLimit = options.syncRetention === false
    ? auditRetentionLimit(env)
    : await syncAuditRetention(env, accountId);
  const pageSize = Math.min(Math.max(query.limit ?? retentionLimit, 1), AUDIT_HARD_LIMIT);
  const offset = Math.max(query.offset ?? 0, 0);
  const filter: AuditFilter = {
    actions: [...new Set(query.actions ?? [])] as AuditAction[],
    from: query.from ?? null,
    to: query.to ?? null,
  };
  const { where, binds } = buildFilter(filter);
  const inner = `SELECT id, action, target_type, target_id, created_at, source, details, rowid AS rid
    FROM audit_log WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`;
  const rows = await env.DB.prepare(
    `SELECT id, action, target_type, target_id, created_at, source, details FROM (${inner}) ${where}
     ORDER BY created_at DESC, rid DESC LIMIT ? OFFSET ?`,
  ).bind(accountId, retentionLimit, ...binds, pageSize, offset).all<AuditRow>();
  const countRow = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM (${inner}) ${where}`,
  ).bind(accountId, retentionLimit, ...binds).first<{ total: number }>();
  const entries = rows.results.map((row) => ({
    id: row.id, action: row.action, targetType: row.target_type, targetId: row.target_id,
    createdAt: row.created_at, source: row.source ?? null,
    ...(row.details ? { details: row.details } : {}),
  }));
  const total = Number(countRow?.total ?? 0);
  const nextOffset = offset + entries.length < total ? offset + entries.length : null;
  return { entries, total, offset, pageSize, retentionLimit, hasMore: nextOffset !== null, nextOffset };
}

export async function listAudit(
  env: AuditRetentionEnv, accountId: string, query: AuditQuery = {},
): Promise<AuditEntry[]> {
  return (await queryAudit(env, accountId, query)).entries;
}

const EPOCH_SECONDS = /^\d{1,11}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function parseAuditTime(name: 'from' | 'to', raw: string): number {
  const value = raw.trim();
  if (EPOCH_SECONDS.test(value)) {
    const ms = Number(value) * 1000;
    if (Number.isSafeInteger(ms)) return ms;
  } else if (ISO_TIMESTAMP.test(value)) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  const label = name === 'from' ? 'from' : 'to';
  throw new APIError(`${label} 时间格式无效，请使用 ISO 8601 时间戳（含时区）或 Unix 秒。`, 400);
}

/** 解析筛选条件；`from` 与 `to` 均为闭区间边界（from <= createdAt <= to）。 */
export function parseAuditFilters(params: URLSearchParams): AuditFilter {
  const actionValues = params.getAll('action');
  const actions: AuditAction[] = [];
  if (actionValues.length > 0) {
    const raw = actionValues.flatMap((value) => value.split(',')).map((value) => value.trim());
    if (raw.some((value) => value.length === 0)) throw new APIError('审计动作参数无效。', 400);
    for (const value of raw) {
      if (!(AUDIT_ACTIONS as readonly string[]).includes(value)) throw new APIError('审计动作参数无效。', 400);
      if (!actions.includes(value as AuditAction)) actions.push(value as AuditAction);
    }
  }
  const fromRaw = params.get('from');
  const toRaw = params.get('to');
  const from = fromRaw === null || fromRaw === '' ? null : parseAuditTime('from', fromRaw);
  const to = toRaw === null || toRaw === '' ? null : parseAuditTime('to', toRaw);
  if (from !== null && to !== null && from > to) throw new APIError('开始时间不能晚于结束时间。', 400);
  return { actions, from, to };
}

export function parseAuditPagination(params: URLSearchParams): { limit: number; offset: number } {
  const limitRaw = params.get('limit');
  let limit = AUDIT_LIMIT;
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) throw new APIError(`limit 必须为 1 到 ${AUDIT_MAX_PAGE_SIZE} 的整数。`, 400);
    limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > AUDIT_MAX_PAGE_SIZE) {
      throw new APIError(`limit 必须为 1 到 ${AUDIT_MAX_PAGE_SIZE} 的整数。`, 400);
    }
  }
  const offsetRaw = params.get('offset');
  let offset = 0;
  if (offsetRaw !== null) {
    if (!/^\d+$/.test(offsetRaw)) throw new APIError('offset 必须为非负整数。', 400);
    offset = Number(offsetRaw);
    if (!Number.isSafeInteger(offset) || offset > AUDIT_MAX_OFFSET) {
      throw new APIError('offset 必须为非负整数。', 400);
    }
  }
  return { limit, offset };
}

/**
 * GET /api/audit：列出保留窗口内最近记录，支持 action（可重复或逗号分隔）、
 * from/to（闭区间，ISO 8601 或 Unix 秒）、limit/offset 分页。
 * GET /api/audit/export?format=json|csv：复用相同筛选条件，导出当前窗口内全部匹配记录。
 * GET /api/audit/verify：校验当前账户审计哈希链（含 R2 归档跨归档衔接），返回被篡改记录与链头信息。
 * GET /api/audit/archives：列出当前账户已归档的 R2 清单（不含对象键与密文）。
 * GET /api/audit/archives/:id/download：解密下载一份归档的 JSONL 审计行并记录审计事件。
 */
export async function auditRoute(
  request: Request, env: Env, accountId: string, pathname: string,
  options: { syncRetention?: boolean; auditSource?: string | null } = {},
): Promise<Response> {
  if (pathname === '/api/audit/archives') {
    if (request.method !== 'GET') throw new APIError('不支持的请求方法。', 405);
    return json({ enabled: auditArchiveEnabled(env), archives: await listAuditArchives(env, accountId) });
  }
  const archiveDownload = /^\/api\/audit\/archives\/([a-f0-9-]{36})\/download$/.exec(pathname);
  if (archiveDownload) {
    if (request.method !== 'GET') throw new APIError('不支持的请求方法。', 405);
    const archiveId = archiveDownload[1]!;
    const { jsonl } = await readAuditArchive(env, accountId, archiveId);
    if (new TextEncoder().encode(jsonl).length > MAX_AUDIT_ARCHIVE_DOWNLOAD_BYTES) {
      throw new APIError('审计归档下载内容超过大小限制。', 413, 'audit_archive_too_large');
    }
    await recordAudit(env, accountId, 'audit.archive.download', 'audit_archive', archiveId, options.auditSource ?? null);
    const headers = new Headers({
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Content-Disposition': `attachment; filename="edgessh-audit-archive-${archiveId}.jsonl"`,
      'Cache-Control': 'no-store',
    });
    return secureResponse(new Response(jsonl, { headers }));
  }
  if (pathname !== '/api/audit' && pathname !== '/api/audit/export' && pathname !== '/api/audit/verify') {
    throw new APIError('接口不存在。', 404);
  }
  if (request.method !== 'GET') throw new APIError('不支持的请求方法。', 405);
  if (pathname === '/api/audit/verify') return json(await verifyAuditChain(env, accountId));
  const params = new URL(request.url).searchParams;
  const filter = parseAuditFilters(params);
  if (pathname === '/api/audit/export') {
    const format = params.get('format') ?? 'json';
    if (format !== 'json' && format !== 'csv') throw new APIError('导出格式仅支持 json 或 csv。', 400);
    const page = await queryAudit(env, accountId, { ...filter, limit: AUDIT_HARD_LIMIT, offset: 0 }, options);
    const headers = new Headers({
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="edgessh-audit.${format}"`,
    });
    if (format === 'csv') {
      headers.set('Content-Type', 'text/csv; charset=utf-8');
      return secureResponse(new Response(auditCsv(page.entries), { headers }));
    }
    headers.set('Content-Type', 'application/json; charset=utf-8');
    const document = JSON.stringify({
      exportedAt: new Date().toISOString(),
      retentionLimit: page.retentionLimit,
      count: page.entries.length,
      entries: page.entries,
    }, null, 2);
    return secureResponse(new Response(document, { headers }));
  }
  const pagination = parseAuditPagination(params);
  const page = await queryAudit(env, accountId, { ...filter, ...pagination }, options);
  return json({
    entries: page.entries,
    limit: page.retentionLimit,
    pageSize: page.pageSize,
    offset: page.offset,
    total: page.total,
    hasMore: page.hasMore,
    nextOffset: page.nextOffset,
  });
}
