/**
 * 批量多主机运维 API（Worker 侧）：
 * - 解析主机选择器（ID/唯一名称）与 runbook / 单命令来源；
 * - 按主机完成参数替换、条件跳过与危险命令预检；
 * - 复用 step-up 或显式 confirmDangerous 二次确认，默认拒绝危险命令；
 * - 通过单个 Durable Object 的 /batch-exec 内部入口并行执行，D1 只聚合写入审计；
 * - 返回按主机聚合的 stdout/stderr/exitCode/durationMs；
 * - 结果校验后把任务摘要与每主机结果落库（C2 批量执行历史），
 *   并提供 GET /api/batch/history 分页查询与单任务详情；
 * - 来源解析、主机解析、DO 响应校验与危险命令摘要以导出函数形式供 C3
 *   定时调度 DO（src/schedule/scheduled-jobs-do.ts）复用：定时场景没有在线用户，
 *   危险命令仅在创建任务时显式确认后才可执行，无确认时默认拒绝并标记失败。
 */
import type { Env, SSHConnectionConfig, JumpConnectionConfig } from '../types.ts';
import type { HostPayload, JumpPayload } from './host-payload.ts';
import type { BatchHostPlan, BatchExecRequest, BatchExecResponse, BatchExecApiResponse, BatchStepResult, BatchHostResult } from '../shared/batch-contracts.ts';
import { APIError, json, readJSON } from './http.ts';
import { secureResponse } from '../http-security.ts';
import { decryptHost } from './crypto.ts';
import { ensureMetadataIndex } from './metadata-index.ts';
import { listSnippets } from './snippets.ts';
import { recordAudit, recordAuditBatch, requestAuditSource, type AuditBatchEntry } from './audit.ts';
import { mfaStatus, requireStepUp } from './security.ts';
import { assertCliTokenAction, cliTokenAllowsHost, type CliTokenContext } from './cli-tokens.ts';
import {
  getBatchJobDetail, parseBatchHistoryPagination, persistBatchJobHistory,
  queryBatchJobHistory, batchHistoryRetentionDays,
  batchHistoryCsv, queryBatchJobHistoryForExport,
} from './batch-history.ts';
import {
  BATCH_DEFAULT_CONCURRENCY, BATCH_DEFAULT_MAX_OUTPUT_BYTES, BATCH_DEFAULT_TASK_TIMEOUT_MS,
  BATCH_DEFAULT_TOTAL_TIMEOUT_MS, BATCH_MAX_CONCURRENCY, BATCH_MAX_HOSTS, BATCH_MAX_OUTPUT_BYTES,
  BATCH_MAX_TASK_TIMEOUT_MS, BATCH_MAX_TOTAL_TIMEOUT_MS, summarizeBatchResults,
} from '../backend/batch-exec.ts';
import {
  commandRunbook, parseRunbook, planRunbookForHost, validateRunbookParams,
  RunbookError, type DangerousCommandFinding, type RunbookDef, type RunbookHostContext,
} from './runbook.ts';

const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const BATCH_BODY_MAX_BYTES = 160 * 1024;
const ALLOWED_FIELDS = new Set([
  'hosts', 'hostIds', 'command', 'runbook', 'runbookId', 'runbookName', 'params',
  'concurrency', 'timeoutMs', 'taskTimeoutMs', 'maxOutputBytes', 'confirmDangerous',
]);

function toJumpConfig(jump: JumpPayload): JumpConnectionConfig {
  return {
    host: jump.host, port: jump.port, username: jump.username, authMethod: jump.authMethod,
    ...(jump.password !== undefined ? { password: jump.password } : {}),
    ...(jump.privateKey !== undefined ? { privateKey: jump.privateKey } : {}),
    ...(jump.certificate !== undefined ? { certificate: jump.certificate } : {}),
    ...(jump.keychainId !== undefined ? { keychainId: jump.keychainId } : {}),
    ...(jump.keyPassphrase !== undefined ? { keyPassphrase: jump.keyPassphrase } : {}),
    ...(jump.fingerprint ? { expectedFingerprint: jump.fingerprint } : {}),
    ...(jump.hostCaKey !== undefined ? { hostCaKey: jump.hostCaKey } : {}),
    ...(jump.jump ? { jump: toJumpConfig(jump.jump) } : {}),
  };
}

/** 把已保存主机载荷转换为连接配置（含凭据，仅经 Worker→DO 内部 binding 传输）。 */
export function hostConnectConfig(payload: HostPayload): SSHConnectionConfig {
  return {
    type: 'connect',
    host: payload.host,
    port: payload.port,
    username: payload.username,
    authMethod: payload.authMethod,
    ...(payload.password !== undefined ? { password: payload.password } : {}),
    ...(payload.privateKey !== undefined ? { privateKey: payload.privateKey } : {}),
    ...(payload.certificate !== undefined ? { certificate: payload.certificate } : {}),
    ...(payload.keychainId !== undefined ? { keychainId: payload.keychainId } : {}),
    ...(payload.keyPassphrase !== undefined ? { keyPassphrase: payload.keyPassphrase } : {}),
    ...(payload.fingerprint ? { expectedFingerprint: payload.fingerprint } : {}),
    ...(payload.hostCaKey !== undefined ? { hostCaKey: payload.hostCaKey } : {}),
    ...(payload.jump ? { jump: toJumpConfig(payload.jump) } : {}),
    cols: 120,
    rows: 40,
    term: 'xterm-256color',
  };
}

/** Runbook 计划上下文（Worker 路由与 C3 调度 DO 共用）。 */
export function hostContext(id: string, payload: HostPayload): RunbookHostContext {
  return {
    id,
    name: payload.name,
    group: payload.group,
    host: payload.host,
    port: payload.port,
    username: payload.username,
    authMethod: payload.authMethod,
    ...(payload.system?.family ? { family: payload.system.family } : {}),
    ...(payload.system?.distribution ? { distribution: payload.system.distribution } : {}),
    ...(payload.system?.name ? { systemName: payload.system.name } : {}),
    ...(payload.tags?.length ? { tags: payload.tags } : {}),
  };
}

/** 参数校验（Worker 路由与 C3 调度 DO 共用）。 */
export function positiveInt(value: unknown, field: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new APIError(`${field} 必须为 ${min}..${max} 的整数。`);
  }
  return value;
}

/** 主机选择器校验（Worker 路由与 C3 调度 DO 共用）。 */
export function parseHostSelectors(body: Record<string, unknown>): string[] {
  const raw = body.hosts ?? body.hostIds;
  if (raw === undefined) throw new APIError('请通过 hosts 指定至少一台主机。');
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > BATCH_MAX_HOSTS) {
    throw new APIError(`hosts 必须包含 1..${BATCH_MAX_HOSTS} 台主机。`);
  }
  const selectors: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new APIError('主机选择器必须是主机 ID 或名称。');
    const selector = item.trim();
    if (!selector || selector.length > 255 || /[\u0000-\u001f\u007f]/.test(selector)) {
      throw new APIError('主机选择器必须是主机 ID 或名称。');
    }
    selectors.push(selector);
  }
  return selectors;
}

/** 参数对象校验（Worker 路由与 C3 调度 DO 共用）。 */
export function parseParamsBody(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new APIError('params 必须是字符串键值对象。');
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 64) throw new APIError('params 参数过多。');
  const params: Record<string, string> = {};
  for (const [key, raw] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) {
      throw new APIError(`参数名无效：${key}。`);
    }
    if (typeof raw !== 'string') throw new APIError(`参数 ${key} 的值必须是字符串。`);
    if (raw.includes('\0') || new TextEncoder().encode(raw).length > 4096) throw new APIError(`参数 ${key} 的值无效。`);
    params[key] = raw;
  }
  return params;
}

/** 批量执行来源：影响历史摘要里展示的「命令 / Runbook 名」。 */
export type BatchSourceKind = 'command' | 'runbook' | 'runbookId' | 'runbookName';

export interface ResolvedRunbookSource {
  runbook: RunbookDef;
  source: BatchSourceKind;
  /** 历史摘要命令名：内联命令为单行命令摘要，runbook 为名称。 */
  commandName: string;
}

/** 来源解析（Worker 路由与 C3 调度 DO 共用）：命令 / 内联 / 已保存 Runbook 三选一。 */
export async function resolveRunbook(
  env: Env, accountId: string, body: Record<string, unknown>, params: Record<string, string>,
): Promise<ResolvedRunbookSource> {  const paramNames = Object.keys(params);
  const sources: Array<[BatchSourceKind, unknown]> = [
    ['command', body.command],
    ['runbook', body.runbook],
    ['runbookId', body.runbookId],
    ['runbookName', body.runbookName],
  ];
  const present = sources.filter(([, value]) => value !== undefined && value !== null);
  if (present.length === 0) throw new APIError('请提供 command、runbook、runbookId 或 runbookName 之一。');
  if (present.length > 1) throw new APIError('command、runbook、runbookId 与 runbookName 只能提供一个。');
  const [source, rawValue] = present[0]!;
  try {
    if (source === 'command') {
      const command = rawValue as unknown;
      if (typeof command !== 'string' || !command.trim() || command.includes('\0')) {
        throw new APIError('命令不能为空或包含非法字符。');
      }
      if (new TextEncoder().encode(command).length > 4096) throw new APIError('命令超过 4096 字节上限。');
      return { runbook: commandRunbook(command, paramNames), source, commandName: command };
    }
    if (source === 'runbook') {
      const runbook = parseRunbook(rawValue);
      return {
        runbook,
        source,
        commandName: runbook.name?.trim() || '(内联 Runbook)',
      };
    }
    const snippets = await listSnippets(env, accountId);
    if (source === 'runbookId') {
      if (typeof rawValue !== 'string' || !HOST_ID_PATTERN.test(rawValue)) {
        throw new APIError('runbookId 无效。');
      }
      const snippet = snippets.find((item) => item.id === rawValue);
      if (!snippet) throw new APIError('runbook 不存在。', 404);
      const runbook = snippet.runbook ? parseRunbook(snippet.runbook) : commandRunbook(snippet.command, paramNames);
      return { runbook, source, commandName: snippet.name };
    }
    if (typeof rawValue !== 'string' || !rawValue.trim() || rawValue.length > 80) {
      throw new APIError('runbookName 无效。');
    }
    const matches = snippets.filter((item) => item.name === rawValue);
    if (matches.length === 0) throw new APIError('runbook 不存在。', 404);
    if (matches.length > 1) throw new APIError('runbook 名称不唯一，请使用 runbookId。', 409);
    const snippet = matches[0]!;
    const runbook = snippet.runbook ? parseRunbook(snippet.runbook) : commandRunbook(snippet.command, paramNames);
    return { runbook, source, commandName: snippet.name };
  } catch (error) {
    if (error instanceof RunbookError) throw new APIError(`runbook 格式无效：${error.message}`);
    throw error;
  }
}

/** 主机选择器解析与凭据解密（Worker 路由与 C3 调度 DO 共用）；CLI 令牌按主机范围过滤。 */
export async function resolveHosts(
  env: Env, accountId: string, selectors: string[], cliToken: CliTokenContext | undefined,
): Promise<Array<{ id: string; payload: HostPayload }>> {
  const index = await ensureMetadataIndex(env, accountId);
  const entries = Object.entries(index.hosts).filter(([id]) => cliTokenAllowsHost(cliToken, id));
  const resolved: string[] = [];
  for (const selector of selectors) {
    let id: string | undefined;
    const lower = selector.toLowerCase();
    if (HOST_ID_PATTERN.test(selector) && entries.some(([entryId]) => entryId === lower)) {
      id = lower;
    } else {
      const matches = entries.filter(([, entry]) => entry.metadata.name === selector);
      if (matches.length > 1) throw new APIError(`主机名称不唯一：${selector}，请使用主机 ID。`, 409);
      if (matches.length === 1) id = matches[0][0];
    }
    if (!id) throw new APIError(`主机不存在：${selector}`, 404);
    if (!resolved.includes(id)) resolved.push(id);
  }
  const placeholders = resolved.map(() => '?').join(', ');
  const rows = await env.DB.prepare(
    `SELECT id, encrypted_payload FROM hosts WHERE account_id = ? AND id IN (${placeholders})`,
  ).bind(accountId, ...resolved).all<{ id: string; encrypted_payload: string }>();
  const byId = new Map(rows.results.map((row) => [row.id, row.encrypted_payload]));
  const hosts: Array<{ id: string; payload: HostPayload }> = [];
  for (const id of resolved) {
    const encrypted = byId.get(id);
    if (!encrypted) throw new APIError(`主机不存在：${id}`, 404);
    const payload = await decryptHost<HostPayload>(encrypted, env, accountId, id);
    hosts.push({ id, payload });
  }
  return hosts;
}

/** 危险命令原因摘要（拒绝提示与审计说明共用）。 */
export function collectDangerousSummary(findings: readonly DangerousCommandFinding[]): string {
  const reasons = [...new Set(findings.flatMap((finding) => finding.reasons))];
  return reasons.join('、') || '危险命令';
}

/** DO 响应校验（Worker 路由与 C3 调度 DO 共用），非法结构抛出 APIError(502)。 */
export function validateDoResponse(value: unknown): BatchExecResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new APIError('批量执行结果无效。', 502);
  const raw = value as Partial<BatchExecResponse>;
  if (!Array.isArray(raw.results)) throw new APIError('批量执行结果无效。', 502);
  const results: BatchHostResult[] = raw.results.map((result) => {
    if (!result || typeof result !== 'object' || typeof result.hostId !== 'string') {
      throw new APIError('批量执行结果无效。', 502);
    }
    const steps: BatchStepResult[] = Array.isArray(result.steps) ? result.steps : [];
    return {
      hostId: result.hostId,
      name: typeof result.name === 'string' ? result.name : result.hostId,
      ok: result.ok === true,
      exitCode: typeof result.exitCode === 'number' ? result.exitCode : null,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '',
      durationMs: typeof result.durationMs === 'number' ? result.durationMs : 0,
      steps,
      skipped: Array.isArray(result.skipped) ? result.skipped : [],
      ...(result.timedOut ? { timedOut: true } : {}),
      ...(typeof result.error === 'string' ? { error: result.error } : {}),
    };
  });
  return {
    results,
    timedOut: raw.timedOut === true,
    durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : 0,
  };
}

export async function batchRoute(
  request: Request, env: Env, accountId: string, pathname: string, cliToken?: CliTokenContext,
  options: { purgeExpiredHistory?: boolean } = {},
): Promise<Response> {
  if (pathname === '/api/batch/history' || pathname.startsWith('/api/batch/history/')) {
    if (request.method !== 'GET') throw new APIError('不支持此请求方法。', 405);
    assertCliTokenAction(cliToken, 'read');
    if (pathname === '/api/batch/history') {
      const params = new URL(request.url).searchParams;
      const pagination = parseBatchHistoryPagination(params);
      const page = await queryBatchJobHistory(env, accountId, pagination, cliToken, {
        purgeExpired: options.purgeExpiredHistory,
      });
      return json({
        jobs: page.jobs,
        total: page.total,
        limit: page.limit,
        offset: page.offset,
        hasMore: page.hasMore,
        nextOffset: page.nextOffset,
        retentionDays: batchHistoryRetentionDays(env),
      });
    }
    if (pathname === '/api/batch/history/export') {
      const params = new URL(request.url).searchParams;
      const format = params.get('format') ?? 'csv';
      if (format !== 'csv') throw new APIError('导出格式仅支持 csv。', 400);
      const entries = await queryBatchJobHistoryForExport(env, accountId, cliToken, {
        purgeExpired: options.purgeExpiredHistory,
      });
      if (entries.some((entry) => entry.corrupted)) {
        throw new APIError('批量历史解密失败：密钥不匹配或数据已损坏。', 500, 'batch_history_decrypt_failed');
      }
      return secureResponse(new Response(batchHistoryCsv(entries), {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="edgessh-batch-history.csv"',
        },
      }));
    }
    const jobId = pathname.slice('/api/batch/history/'.length);
    const detail = await getBatchJobDetail(env, accountId, jobId, cliToken, {
      purgeExpired: options.purgeExpiredHistory,
    });
    return json(detail);
  }
  if (pathname !== '/api/batch/exec') throw new APIError('接口不存在。', 404);
  if (request.method !== 'POST') throw new APIError('不支持此请求方法。', 405);
  assertCliTokenAction(cliToken, 'exec');
  const auditSource = requestAuditSource(env, cliToken);
  const body = await readJSON(request, BATCH_BODY_MAX_BYTES);
  for (const field of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(field)) throw new APIError(`请求包含不支持的字段：${field}。`);
  }
  if (body.confirmDangerous !== undefined && typeof body.confirmDangerous !== 'boolean') {
    throw new APIError('confirmDangerous 必须是布尔值。');
  }
  const selectors = parseHostSelectors(body);
  const params = parseParamsBody(body.params);
  const concurrency = positiveInt(body.concurrency, 'concurrency', 1, BATCH_MAX_CONCURRENCY, BATCH_DEFAULT_CONCURRENCY);
  const timeoutMs = positiveInt(body.timeoutMs, 'timeoutMs', 1_000, BATCH_MAX_TOTAL_TIMEOUT_MS, BATCH_DEFAULT_TOTAL_TIMEOUT_MS);
  const taskTimeoutMs = positiveInt(body.taskTimeoutMs, 'taskTimeoutMs', 1_000, BATCH_MAX_TASK_TIMEOUT_MS, BATCH_DEFAULT_TASK_TIMEOUT_MS);
  const maxOutputBytes = positiveInt(body.maxOutputBytes, 'maxOutputBytes', 1, BATCH_MAX_OUTPUT_BYTES, BATCH_DEFAULT_MAX_OUTPUT_BYTES);

  const resolvedSource = await resolveRunbook(env, accountId, body, params);
  const runbook = resolvedSource.runbook;
  try { validateRunbookParams(runbook, params); }
  catch (error) {
    if (error instanceof RunbookError) throw new APIError(error.message);
    throw error;
  }
  const hosts = await resolveHosts(env, accountId, selectors, cliToken);
  const jobId = crypto.randomUUID();
  const dangerous: DangerousCommandFinding[] = [];
  const plans: BatchHostPlan[] = [];
  for (const { id, payload } of hosts) {
    let plan;
    try {
      plan = planRunbookForHost(runbook, hostContext(id, payload), params);
    } catch (error) {
      if (error instanceof RunbookError) throw new APIError(error.message);
      throw error;
    }
    dangerous.push(...plan.dangerous);
    plans.push({
      hostId: id,
      name: payload.name,
      config: hostConnectConfig(payload),
      steps: plan.steps,
      skipped: plan.skipped,
    });
  }

  if (dangerous.length > 0) {
    const mfa = await mfaStatus(env, accountId);
    if (mfa.enabled) {
      try {
        await requireStepUp(request, env, accountId);
      } catch (error) {
        await recordAudit(env, accountId, 'dangerous_command', 'batch', jobId, auditSource);
        throw error;
      }
    } else if (body.confirmDangerous !== true) {
      await recordAudit(env, accountId, 'dangerous_command', 'batch', jobId, auditSource);
      throw new APIError(
        `检测到危险命令（${collectDangerousSummary(dangerous)}），需要二次确认：启用 TOTP 或 Passkey 后使用 step-up 验证，或显式传入 confirmDangerous: true。`,
        403,
        'dangerous_command_confirmation_required',
      );
    }
    // 危险命令确认/拒绝均写入审计（拒绝路径上面已写入）。
    await recordAudit(env, accountId, 'dangerous_command', 'batch', jobId, auditSource);
  }

  const batchRequest: BatchExecRequest = {
    jobId, concurrency, timeoutMs, taskTimeoutMs, maxOutputBytes, hosts: plans,
  };
  let result: BatchExecResponse;
  try {
    const id = env.SSH_SESSIONS.newUniqueId();
    const response = await env.SSH_SESSIONS.get(id).fetch(new Request('https://session.internal/batch-exec', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-account-id': accountId },
      body: JSON.stringify(batchRequest),
    }));
    if (!response.ok) {
      let message = `批量执行服务暂时不可用（HTTP ${response.status}）。`;
      try {
        const errorBody = await response.json<{ error?: string }>();
        if (typeof errorBody?.error === 'string' && errorBody.error) message = errorBody.error;
      } catch { /* ignore */ }
      throw new APIError(message, response.status === 400 ? 400 : 502);
    }
    result = validateDoResponse(await response.json());
  } catch (error) {
    if (error instanceof APIError) throw error;
    throw new APIError('批量执行服务暂时不可用，请稍后重试。', 502);
  }

  const auditEntries: AuditBatchEntry[] = [
    { action: 'batch.exec', targetType: 'batch', targetId: jobId },
    ...result.results.map((hostResult): AuditBatchEntry => ({
      action: hostResult.ok ? 'batch.exec.host_ok' : 'batch.exec.host_failed',
      targetType: 'host',
      targetId: hostResult.hostId,
    })),
  ];
  await recordAuditBatch(env, accountId, auditEntries, auditSource);
  // 批量执行历史（C2）：与审计同路径聚合落库，失败不影响已完成的执行结果。
  await persistBatchJobHistory(env, {
    jobId,
    accountId,
    source: resolvedSource.source,
    commandName: resolvedSource.commandName,
    response: result,
    retentionDays: batchHistoryRetentionDays(env),
  });

  const payload: BatchExecApiResponse = {
    jobId,
    ...result,
    summary: summarizeBatchResults(result.results),
  };
  return json(payload);
}
