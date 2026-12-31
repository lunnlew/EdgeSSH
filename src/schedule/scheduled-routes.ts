/**
 * 定时批量任务 API（C3，Worker 侧）：
 * - GET/POST /api/scheduled/jobs、PUT/DELETE /api/scheduled/jobs/<id>、
 *   POST /api/scheduled/jobs/<id>/toggle 与 /run（需 manage 权限，账号隔离）；
 * - 创建/编辑时解析命令或 runbookId + 主机集（复用批量执行同一套校验与主机解密），
 *   危险命令必须显式确认（MFA 启用走 step-up，否则 confirmDangerous=true），
 *   拒绝与确认路径均写审计；调度表达式在此校验并预计算 next_run_at；
 * - 命令/Runbook 引用与参数经 AES-256-GCM 加密存放（AAD 绑定账户与任务 ID），
 *   明文列只保存单行命令摘要（command_name）；
 * - 手动执行经 ScheduledJobsDO 的 /run 入口同步执行并返回摘要；
 *   删除任务时同步清理 cron_state（task = 'scheduled:<jobId>'）。
 */
import type { Env } from '../types.ts';
import type { BatchHostPlan } from '../shared/batch-contracts.ts';
import {
  BATCH_DEFAULT_CONCURRENCY, BATCH_DEFAULT_MAX_OUTPUT_BYTES, BATCH_DEFAULT_TASK_TIMEOUT_MS,
  BATCH_DEFAULT_TOTAL_TIMEOUT_MS, BATCH_MAX_CONCURRENCY, BATCH_MAX_OUTPUT_BYTES,
  BATCH_MAX_TASK_TIMEOUT_MS, BATCH_MAX_TOTAL_TIMEOUT_MS,
} from '../backend/batch-exec.ts';
import { APIError, json, readJSON } from '../accounts/http.ts';
import { decryptHost, encryptHost } from '../accounts/crypto.ts';
import { recordAudit, requestAuditSource } from '../accounts/audit.ts';
import type { CliTokenContext } from '../accounts/cli-tokens.ts';
import { mfaStatus, requireStepUp } from '../accounts/security.ts';
import { parseBatchHistoryPagination, queryScheduledJobRunStats } from '../accounts/batch-history.ts';
import {
  collectDangerousSummary, hostContext, hostConnectConfig, parseHostSelectors, parseParamsBody,
  positiveInt, resolveHosts, resolveRunbook,
} from '../accounts/batch.ts';
import { planRunbookForHost, validateRunbookParams, type DangerousCommandFinding } from '../accounts/runbook.ts';
import { computeNextRunAt, describeSchedule, parseScheduleSpec, type ScheduleSpec } from './schedule-time.ts';
import {
  scheduledCronStateTask, scheduledJobPayloadContext, type ScheduledJobPayload, type ScheduledRunSummary,
} from './scheduled-jobs-do.ts';

const SCHEDULED_BODY_MAX_BYTES = 160 * 1024;
const NAME_MAX_CHARS = 80;
const ALLOWED_FIELDS = new Set([
  'name', 'hosts', 'hostIds', 'command', 'runbookId', 'params', 'scheduleType', 'intervalMinutes', 'cron', 'runAt',
  'enabled', 'concurrency', 'timeoutMs', 'taskTimeoutMs', 'maxOutputBytes', 'confirmDangerous',
]);
const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ScheduledJobListRow {
  id: string;
  name: string;
  command_name: string;
  schedule_type: string;
  interval_minutes: number | null;
  cron_expr: string | null;
  run_at: number | null;
  enabled: number;
  host_ids: string;
  dangerous_confirmed: number;
  last_run_at: number | null;
  last_job_id: string | null;
  last_status: string | null;
  last_error: string | null;
  next_run_at: number | null;
  concurrency: number;
  timeout_ms: number;
  task_timeout_ms: number;
  max_output_bytes: number;
  created_at: number;
  updated_at: number;
}

function sanitizeName(value: unknown): string {
  if (typeof value !== 'string') throw new APIError('任务名称必须是字符串。');
  const name = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name || name.length > NAME_MAX_CHARS) throw new APIError(`任务名称必须为 1..${NAME_MAX_CHARS} 个字符。`);
  return name;
}

function boolField(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new APIError(`${field} 必须是布尔值。`);
  return value;
}

/** 校验后的任务输入（创建与更新共用）。 */
interface ScheduledJobInput {
  name: string;
  selectors: string[];
  source: { command: string } | { runbookId: string };
  params: Record<string, string>;
  schedule: ScheduleSpec;
  enabled: boolean;
  concurrency: number;
  timeoutMs: number;
  taskTimeoutMs: number;
  maxOutputBytes: number;
  confirmDangerous: boolean;
}

function parseJobBody(body: Record<string, unknown>, partial: boolean, now: number): Partial<ScheduledJobInput> {
  for (const field of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(field)) throw new APIError(`请求包含不支持的字段：${field}。`);
  }
  if (body.runbook !== undefined || body.runbookName !== undefined) {
    throw new APIError('定时任务只支持 command 或 runbookId 之一。');
  }
  const sourceFields = [body.command, body.runbookId].filter((value) => value !== undefined && value !== null);
  if (sourceFields.length > 1) throw new APIError('command 与 runbookId 只能提供一个。');
  if (!partial && sourceFields.length === 0) throw new APIError('请提供 command 或 runbookId 之一。');
  const input: Partial<ScheduledJobInput> = {};
  if (!partial || body.name !== undefined) input.name = sanitizeName(body.name);
  if (!partial || body.hosts !== undefined || body.hostIds !== undefined) input.selectors = parseHostSelectors(body);
  if (body.command !== undefined && body.command !== null) {
    const command = body.command;
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) {
      throw new APIError('命令不能为空或包含非法字符。');
    }
    if (new TextEncoder().encode(command).length > 4096) throw new APIError('命令超过 4096 字节上限。');
    input.source = { command };
  } else if (body.runbookId !== undefined && body.runbookId !== null) {
    if (typeof body.runbookId !== 'string' || !JOB_ID_PATTERN.test(body.runbookId)) {
      throw new APIError('runbookId 无效。');
    }
    input.source = { runbookId: body.runbookId };
  }
  if (!partial || body.params !== undefined) input.params = parseParamsBody(body.params);
  if (!partial || body.scheduleType !== undefined || body.runAt !== undefined) {
    try {
      input.schedule = parseScheduleSpec(body, now);
    } catch (error) {
      throw new APIError(error instanceof Error ? error.message : '调度表达式无效。');
    }
  }
  if (!partial || body.enabled !== undefined) input.enabled = boolField(body.enabled, 'enabled', true);
  if (!partial || body.concurrency !== undefined) {
    input.concurrency = positiveInt(body.concurrency, 'concurrency', 1, BATCH_MAX_CONCURRENCY, BATCH_DEFAULT_CONCURRENCY);
  }
  if (!partial || body.timeoutMs !== undefined) {
    input.timeoutMs = positiveInt(body.timeoutMs, 'timeoutMs', 1_000, BATCH_MAX_TOTAL_TIMEOUT_MS, BATCH_DEFAULT_TOTAL_TIMEOUT_MS);
  }
  if (!partial || body.taskTimeoutMs !== undefined) {
    input.taskTimeoutMs = positiveInt(body.taskTimeoutMs, 'taskTimeoutMs', 1_000, BATCH_MAX_TASK_TIMEOUT_MS, BATCH_DEFAULT_TASK_TIMEOUT_MS);
  }
  if (!partial || body.maxOutputBytes !== undefined) {
    input.maxOutputBytes = positiveInt(body.maxOutputBytes, 'maxOutputBytes', 1, BATCH_MAX_OUTPUT_BYTES, BATCH_DEFAULT_MAX_OUTPUT_BYTES);
  }
  if (!partial || body.confirmDangerous !== undefined) {
    if (body.confirmDangerous !== undefined && typeof body.confirmDangerous !== 'boolean') {
      throw new APIError('confirmDangerous 必须是布尔值。');
    }
    input.confirmDangerous = body.confirmDangerous === true;
  }
  return input;
}

function resolveScheduleFromRow(
  row: Pick<ScheduledJobListRow, 'schedule_type' | 'interval_minutes' | 'cron_expr' | 'run_at'>,
): ScheduleSpec {
  if (row.schedule_type === 'once') {
    return { type: 'once', runAt: row.run_at === null || row.run_at === undefined ? 0 : Number(row.run_at) };
  }
  return row.schedule_type === 'cron' && row.cron_expr
    ? { type: 'cron', expr: row.cron_expr }
    : { type: 'interval', minutes: Math.max(1, Number(row.interval_minutes) || 1) };
}

function parseHostIds(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((id): id is string => typeof id === 'string');
  } catch { /* ignore */ }
  return [];
}

/** 令牌主机范围过滤：只有主机集完全落在范围内的定时任务可见（与批量历史语义一致）。 */
function jobScopeFilter(cliToken: CliTokenContext | undefined, alias: string): { clause: string; binds: string[] } {
  if (!cliToken || cliToken.hostIds === null) return { clause: '', binds: [] };
  const hostIds = [...cliToken.hostIds];
  if (hostIds.length === 0) return { clause: ' AND 1 = 0', binds: [] };
  const placeholders = hostIds.map(() => '?').join(', ');
  return {
    clause: ` AND NOT EXISTS (
      SELECT 1 FROM json_each(${alias}.host_ids) AS scoped_host
      WHERE CAST(scoped_host.value AS TEXT) NOT IN (${placeholders})
    )`,
    binds: hostIds,
  };
}

function assertJobScope(cliToken: CliTokenContext | undefined, hostIds: readonly string[]): void {
  if (!cliToken || cliToken.hostIds === null) return;
  const allowed = new Set(cliToken.hostIds);
  if (hostIds.some((hostId) => !allowed.has(hostId.toLowerCase()))) {
    throw new APIError('CLI 令牌无权访问此定时任务。', 403);
  }
}

function jobView(row: ScheduledJobListRow) {
  const schedule = resolveScheduleFromRow(row);
  return {
    id: row.id,
    name: row.name,
    commandName: row.command_name,
    schedule,
    scheduleLabel: describeSchedule(schedule),
    enabled: row.enabled === 1,
    hostCount: parseHostIds(row.host_ids).length,
    dangerousConfirmed: row.dangerous_confirmed === 1,
    lastRunAt: row.last_run_at === null ? null : Number(row.last_run_at),
    lastJobId: row.last_job_id,
    lastStatus: row.last_status,
    lastError: row.last_error,
    nextRunAt: row.next_run_at === null ? null : Number(row.next_run_at),
    concurrency: Number(row.concurrency),
    timeoutMs: Number(row.timeout_ms),
    taskTimeoutMs: Number(row.task_timeout_ms),
    maxOutputBytes: Number(row.max_output_bytes),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

async function decryptScheduledPayload(env: Env, accountId: string, jobId: string, encrypted: string): Promise<ScheduledJobPayload> {
  return decryptHost<ScheduledJobPayload>(encrypted, env, accountId, scheduledJobPayloadContext(jobId));
}

/** 单任务详情（编辑回填）：解密来源与参数，返回主机集与全部表单字段。 */
async function jobDetail(
  env: Env, accountId: string, jobId: string, cliToken?: CliTokenContext,
): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT id, name, command_name, schedule_type, interval_minutes, cron_expr, run_at, enabled, host_ids,
       dangerous_confirmed, encrypted_payload, concurrency, timeout_ms, task_timeout_ms, max_output_bytes,
       last_run_at, last_status, last_error
     FROM scheduled_jobs WHERE id = ? AND account_id = ?`,
  ).bind(jobId, accountId).first<ScheduledJobListRow & { encrypted_payload: string }>();
  if (!row) throw new APIError('定时任务不存在。', 404);
  const payload = await decryptScheduledPayload(env, accountId, jobId, row.encrypted_payload);
  const schedule = resolveScheduleFromRow(row);
  const hostIds = parseHostIds(row.host_ids);
  assertJobScope(cliToken, hostIds);
  const runStats = await queryScheduledJobRunStats(env, accountId, jobId, {
    latestRefused: row.last_status === 'refused' && row.last_run_at !== null
      ? { at: Number(row.last_run_at), error: row.last_error }
      : null,
  });
  return json({
    id: row.id,
    name: row.name,
    commandName: row.command_name,
    schedule,
    scheduleLabel: describeSchedule(schedule),
    enabled: row.enabled === 1,
    hostIds,
    command: payload.command,
    runbookId: payload.runbookId,
    params: payload.params ?? {},
    dangerousConfirmed: row.dangerous_confirmed === 1,
    lastRunAt: row.last_run_at === null || row.last_run_at === undefined ? null : Number(row.last_run_at),
    lastStatus: row.last_status ?? null,
    lastError: row.last_error ?? null,
    recentRuns: runStats.recentRuns,
    stats7d: runStats.stats7d,
    concurrency: Number(row.concurrency),
    timeoutMs: Number(row.timeout_ms),
    taskTimeoutMs: Number(row.task_timeout_ms),
    maxOutputBytes: Number(row.max_output_bytes),
  });
}

/** 来源 + 主机集的执行计划（创建/编辑校验与危险命令检测共用）。 */
async function buildPlans(
  env: Env, accountId: string, source: { command: string } | { runbookId: string },
  params: Record<string, string>, selectors: string[],
): Promise<{ plans: BatchHostPlan[]; findings: DangerousCommandFinding[]; commandName: string }> {
  const body: Record<string, unknown> = 'command' in source ? { command: source.command } : { runbookId: source.runbookId };
  const resolved = await resolveRunbook(env, accountId, body, params);
  try {
    validateRunbookParams(resolved.runbook, params);
  } catch (error) {
    throw new APIError(error instanceof Error ? error.message : '参数校验失败。');
  }
  const hosts = await resolveHosts(env, accountId, selectors, undefined);
  const plans: BatchHostPlan[] = [];
  const findings: DangerousCommandFinding[] = [];
  for (const { id, payload } of hosts) {
    const plan = planRunbookForHost(resolved.runbook, hostContext(id, payload), params);
    findings.push(...plan.dangerous);
    plans.push({
      hostId: id,
      name: payload.name,
      config: hostConnectConfig(payload),
      steps: plan.steps,
      skipped: plan.skipped,
    });
  }
  return { plans, findings, commandName: resolved.commandName };
}

/** 创建/编辑共用的危险命令门禁：返回是否已确认（写入 dangerous_confirmed）。拒绝与确认均写审计。 */
async function gateDangerousCommands(
  request: Request, env: Env, accountId: string, findings: readonly DangerousCommandFinding[],
  confirmDangerous: boolean, jobId: string, auditSource: string,
): Promise<boolean> {
  if (findings.length === 0) return false;
  const mfa = await mfaStatus(env, accountId);
  if (mfa.enabled) {
    try {
      await requireStepUp(request, env, accountId);
    } catch (error) {
      await recordAudit(env, accountId, 'dangerous_command', 'scheduled', jobId, auditSource);
      throw error;
    }
    await recordAudit(env, accountId, 'dangerous_command', 'scheduled', jobId, auditSource);
    return true;
  }
  if (confirmDangerous !== true) {
    await recordAudit(env, accountId, 'dangerous_command', 'scheduled', jobId, auditSource);
    throw new APIError(
      `检测到危险命令（${collectDangerousSummary(findings)}），定时执行时无法在线二次确认：请在创建时显式传入 confirmDangerous: true，或启用 TOTP 或 Passkey 后通过 step-up 验证。`,
      403,
      'dangerous_command_confirmation_required',
    );
  }
  await recordAudit(env, accountId, 'dangerous_command', 'scheduled', jobId, auditSource);
  return true;
}

function payloadForStorage(source: { command: string } | { runbookId: string }, params: Record<string, string>): ScheduledJobPayload {
  return 'command' in source
    ? { command: source.command, params }
    : { runbookId: source.runbookId, params };
}

export async function scheduledRoute(
  request: Request, env: Env, accountId: string, pathname: string, cliToken?: CliTokenContext,
): Promise<Response> {
  const auditSource = requestAuditSource(env, cliToken);
  const now = Date.now();
  if (pathname === '/api/scheduled/jobs') {
    if (request.method === 'GET') {
      const pagination = parseBatchHistoryPagination(new URL(request.url).searchParams);
      const scope = jobScopeFilter(cliToken, 'j');
      const rows = (await env.DB.prepare(
        `SELECT j.id, j.name, j.command_name, j.schedule_type, j.interval_minutes, j.cron_expr, j.run_at, j.enabled, j.host_ids,
           j.dangerous_confirmed, j.last_run_at, j.last_job_id, j.last_status, j.last_error, j.next_run_at,
           j.concurrency, j.timeout_ms, j.task_timeout_ms, j.max_output_bytes, j.created_at, j.updated_at
         FROM scheduled_jobs j WHERE j.account_id = ?${scope.clause}
         ORDER BY j.updated_at DESC, j.rowid DESC LIMIT ? OFFSET ?`,
      ).bind(accountId, ...scope.binds, pagination.limit, pagination.offset).all<ScheduledJobListRow>()).results ?? [];
      const countRow = await env.DB.prepare(
        `SELECT COUNT(*) AS total FROM scheduled_jobs j WHERE j.account_id = ?${scope.clause}`,
      ).bind(accountId, ...scope.binds).first<{ total: number }>();
      const total = Number(countRow?.total ?? 0);
      const nextOffset = pagination.offset + rows.length < total ? pagination.offset + rows.length : null;
      return json({
        jobs: rows.map(jobView),
        total,
        limit: pagination.limit,
        offset: pagination.offset,
        hasMore: nextOffset !== null,
        nextOffset,
      });
    }
    if (request.method === 'POST') return createJob(request, env, accountId, auditSource, now);
    throw new APIError('不支持此请求方法。', 405);
  }
  const rest = pathname.slice('/api/scheduled/jobs/'.length);
  const jobId = rest.replace(/\/(toggle|run)$/, '');
  if (!jobId || !JOB_ID_PATTERN.test(jobId)) throw new APIError('定时任务不存在。', 404);
  // 编辑表单回填：返回解密后的来源/参数与主机集（不含任何凭据）。
  if (rest === jobId && request.method === 'GET') return jobDetail(env, accountId, jobId, cliToken);
  if (rest.endsWith('/toggle')) {
    if (request.method !== 'POST') throw new APIError('不支持此请求方法。', 405);
    return toggleJob(request, env, accountId, jobId, auditSource, now);
  }
  if (rest.endsWith('/run')) {
    if (request.method !== 'POST') throw new APIError('不支持此请求方法。', 405);
    return runJobNow(env, accountId, jobId, now);
  }
  if (request.method === 'PUT') return updateJob(request, env, accountId, jobId, auditSource, now);
  if (request.method === 'DELETE') return deleteJob(env, accountId, jobId, auditSource);
  throw new APIError('不支持此请求方法。', 405);
}

async function createJob(request: Request, env: Env, accountId: string, auditSource: string, now: number): Promise<Response> {
  const body = await readJSON(request, SCHEDULED_BODY_MAX_BYTES);
  const input = parseJobBody(body, false, now) as ScheduledJobInput;
  const jobId = crypto.randomUUID();
  const { plans, findings, commandName } = await buildPlans(env, accountId, input.source, input.params, input.selectors);
  const confirmed = await gateDangerousCommands(request, env, accountId, findings, input.confirmDangerous, jobId, auditSource);
  const nextRunAt = computeNextRunAt(input.schedule, now);
  if (nextRunAt === null) {
    throw new APIError(input.schedule.type === 'once'
      ? '一次性任务的执行时刻必须为未来时间。'
      : '调度表达式无法计算下一次触发时间。');
  }
  await env.DB.prepare(
    `INSERT INTO scheduled_jobs(id, account_id, name, command_name, schedule_type, interval_minutes, cron_expr, run_at,
       enabled, host_ids, encrypted_payload, concurrency, timeout_ms, task_timeout_ms, max_output_bytes,
       dangerous_confirmed, retry_count, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  ).bind(
    jobId,
    accountId,
    input.name,
    commandName,
    input.schedule.type,
    input.schedule.type === 'interval' ? input.schedule.minutes : null,
    input.schedule.type === 'cron' ? input.schedule.expr : null,
    input.schedule.type === 'once' ? input.schedule.runAt : null,
    input.enabled ? 1 : 0,
    JSON.stringify(plans.map((plan) => plan.hostId)),
    await encryptHost(payloadForStorage(input.source, input.params), env, accountId, scheduledJobPayloadContext(jobId)),
    input.concurrency,
    input.timeoutMs,
    input.taskTimeoutMs,
    input.maxOutputBytes,
    confirmed ? 1 : 0,
    input.enabled ? nextRunAt : null,
    now,
    now,
  ).run();
  await recordAudit(env, accountId, 'scheduled_job.create', 'scheduled', jobId, auditSource);
  return json({ jobId, nextRunAt: input.enabled ? nextRunAt : null }, 201);
}

async function updateJob(request: Request, env: Env, accountId: string, jobId: string, auditSource: string, now: number): Promise<Response> {
  const existing = await env.DB.prepare(
    `SELECT id, name, command_name, schedule_type, interval_minutes, cron_expr, run_at, enabled, host_ids,
       dangerous_confirmed, concurrency, timeout_ms, task_timeout_ms, max_output_bytes, encrypted_payload
     FROM scheduled_jobs WHERE id = ? AND account_id = ?`,
  ).bind(jobId, accountId).first<ScheduledJobListRow & { encrypted_payload: string }>();
  if (!existing) throw new APIError('定时任务不存在。', 404);
  const body = await readJSON(request, SCHEDULED_BODY_MAX_BYTES);
  const input = parseJobBody(body, true, now);
  const stored = await decryptScheduledPayload(env, accountId, jobId, existing.encrypted_payload);
  const source = input.source
    ?? (stored.command !== undefined ? { command: stored.command }
      : stored.runbookId !== undefined ? { runbookId: stored.runbookId } : undefined);
  if (!source) throw new APIError('定时任务缺少执行来源。', 500);
  const merged: ScheduledJobInput = {
    name: input.name ?? existing.name,
    selectors: input.selectors ?? parseHostIds(existing.host_ids),
    source,
    params: input.params ?? stored.params ?? {},
    schedule: input.schedule ?? resolveScheduleFromRow(existing),
    enabled: input.enabled ?? existing.enabled === 1,
    concurrency: input.concurrency ?? Number(existing.concurrency),
    timeoutMs: input.timeoutMs ?? Number(existing.timeout_ms),
    taskTimeoutMs: input.taskTimeoutMs ?? Number(existing.task_timeout_ms),
    maxOutputBytes: input.maxOutputBytes ?? Number(existing.max_output_bytes),
    confirmDangerous: input.confirmDangerous === true,
  };
  const { plans, findings, commandName } = await buildPlans(env, accountId, merged.source, merged.params, merged.selectors);
  const confirmed = await gateDangerousCommands(request, env, accountId, findings, merged.confirmDangerous, jobId, auditSource);
  const nextRunAt = computeNextRunAt(merged.schedule, now);
  if (nextRunAt === null) {
    throw new APIError(merged.schedule.type === 'once'
      ? '一次性任务的执行时刻必须为未来时间。'
      : '调度表达式无法计算下一次触发时间。');
  }
  await env.DB.prepare(
    `UPDATE scheduled_jobs SET name = ?, command_name = ?, schedule_type = ?, interval_minutes = ?, cron_expr = ?, run_at = ?,
       enabled = ?, host_ids = ?, encrypted_payload = ?, concurrency = ?, timeout_ms = ?, task_timeout_ms = ?,
       max_output_bytes = ?, dangerous_confirmed = ?, retry_count = 0, next_run_at = ?, updated_at = ?
     WHERE id = ? AND account_id = ?`,
  ).bind(
    merged.name,
    commandName,
    merged.schedule.type,
    merged.schedule.type === 'interval' ? merged.schedule.minutes : null,
    merged.schedule.type === 'cron' ? merged.schedule.expr : null,
    merged.schedule.type === 'once' ? merged.schedule.runAt : null,
    merged.enabled ? 1 : 0,
    JSON.stringify(plans.map((plan) => plan.hostId)),
    await encryptHost(payloadForStorage(merged.source, merged.params), env, accountId, scheduledJobPayloadContext(jobId)),
    merged.concurrency,
    merged.timeoutMs,
    merged.taskTimeoutMs,
    merged.maxOutputBytes,
    confirmed ? 1 : 0,
    merged.enabled ? nextRunAt : null,
    now,
    jobId,
    accountId,
  ).run();
  await recordAudit(env, accountId, 'scheduled_job.update', 'scheduled', jobId, auditSource);
  return json({ jobId, nextRunAt: merged.enabled ? nextRunAt : null });
}

async function toggleJob(request: Request, env: Env, accountId: string, jobId: string, auditSource: string, now: number): Promise<Response> {
  const body = await readJSON(request, SCHEDULED_BODY_MAX_BYTES);
  const enabled = boolField(body.enabled, 'enabled', true);
  const row = await env.DB.prepare(
    'SELECT id, schedule_type, interval_minutes, cron_expr, run_at, last_run_at FROM scheduled_jobs WHERE id = ? AND account_id = ?',
  ).bind(jobId, accountId).first<ScheduledJobListRow>();
  if (!row) throw new APIError('定时任务不存在。', 404);
  const schedule = resolveScheduleFromRow(row);
  const nextRunAt = enabled ? computeNextRunAt(schedule, now) : null;
  if (enabled && nextRunAt === null) {
    throw new APIError(schedule.type === 'once'
      ? '一次性任务已过执行时刻，无法重新启用。'
      : '调度表达式无法计算下一次触发时间。');
  }
  if (enabled && schedule.type === 'once' && row.last_run_at !== null && row.last_run_at !== undefined) {
    throw new APIError('一次性任务已过执行时刻，无法重新启用。');
  }
  await env.DB.prepare(
    'UPDATE scheduled_jobs SET enabled = ?, next_run_at = ?, retry_count = 0, updated_at = ? WHERE id = ? AND account_id = ?',
  ).bind(enabled ? 1 : 0, nextRunAt, now, jobId, accountId).run();
  await recordAudit(env, accountId, 'scheduled_job.update', 'scheduled', jobId, auditSource);
  return json({ jobId, enabled, nextRunAt });
}

async function deleteJob(env: Env, accountId: string, jobId: string, auditSource: string): Promise<Response> {
  const result = await env.DB.prepare(
    'DELETE FROM scheduled_jobs WHERE id = ? AND account_id = ?',
  ).bind(jobId, accountId).run();
  if (Number(result?.meta?.changes ?? 0) === 0) throw new APIError('定时任务不存在。', 404);
  await env.DB.prepare('DELETE FROM cron_state WHERE task = ?').bind(scheduledCronStateTask(jobId)).run();
  await recordAudit(env, accountId, 'scheduled_job.delete', 'scheduled', jobId, auditSource);
  return json({ deleted: jobId });
}

/** 手动立即执行：经 ScheduledJobsDO /run 同步执行（force 绕过 due 判定，仍受启用与危险命令门禁约束）。 */
async function runJobNow(env: Env, accountId: string, jobId: string, now: number): Promise<Response> {
  const row = await env.DB.prepare(
    'SELECT id FROM scheduled_jobs WHERE id = ? AND account_id = ?',
  ).bind(jobId, accountId).first<{ id: string }>();
  if (!row) throw new APIError('定时任务不存在。', 404);
  const namespace = env.SCHEDULED_JOBS;
  if (!namespace) throw new APIError('调度服务未配置，无法手动执行。', 503);
  const stub = namespace.get(namespace.idFromName(accountId));
  const response = await stub.fetch(new Request('https://scheduled-jobs.internal/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId, accountId, scheduledFor: now, force: true }),
  }));
  let summary: ScheduledRunSummary;
  try {
    summary = await response.json() as ScheduledRunSummary;
  } catch {
    throw new APIError('调度服务响应无效。', 502);
  }
  return json(summary);
}
