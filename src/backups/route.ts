import type { Env } from '../types.ts';
import { secureResponse } from '../http-security.ts';
import { APIError, json } from '../accounts/http.ts';
import { assertCliTokenAction, type CliTokenContext } from '../accounts/cli-tokens.ts';
import { requireStepUp } from '../accounts/security.ts';
import { recordAudit, requestAuditSource } from '../accounts/audit.ts';
import {
  applyRestorePlan, backupEnabled, buildRestorePlan, listBackupJobs, readBackupSnapshot,
  restoreBackupSnapshot, runBackupSnapshot,
} from './snapshot.ts';

/**
 * 云端加密备份（C5）路由：
 * - GET  /api/backups                     → 开关/配置摘要 + 最近快照列表（含失败记录）；
 * - POST /api/backups                     → 手动触发一次快照（能力关闭或未绑定桶时 409，不写 D1）；
 * - POST /api/backups/:id/download        → 解密并下载快照数据文件（edgessh-backup-data），
 *   与读取凭据同属敏感操作：要求二次验证（未启用 MFA 时仅要求登录）；
 * - POST /api/backups/:id/restore         → 一键恢复：body `{ confirm: true, dryRun?: boolean }`，
 *   缺 confirm 返回 400；破坏性替换当前账户的快照覆盖表（审计/会话/令牌等绝不回滚），
 *   启用 MFA 时要求 step-up；dryRun 只返回各表增删改摘要，不写库；
 * - GET  /api/backups/:id/preview-restore → 等价 dryRun 的只读摘要（不写库、不要求 step-up）。
 *
 * CLI 令牌：列表需要 read；触发、下载、恢复与预览需要 manage。手动触发不接收请求体。
 */
const BACKUP_ROUTE = /^\/api\/backups(?:\/([a-f0-9-]{36})(?:\/(download|restore|preview-restore))?)?$/;

function snapshotFilename(createdAt: number): string {
  const iso = new Date(Number(createdAt) || Date.now()).toISOString();
  return `edgessh-backup-data-${iso.replace(/[:.]/g, '-')}.json`;
}

/** 读取恢复请求体：空请求体视为 {}（缺 confirm 返回 400），有内容时按 JSON 解析并有界（≤4 KiB）。 */
async function readRestoreBody(request: Request): Promise<Record<string, unknown>> {
  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 4096) {
      await reader.cancel();
      throw new APIError('请求内容过大。', 413);
    }
    chunks.push(value);
  }
  if (size === 0) return {};
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch {
    throw new APIError('JSON 格式无效。', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new APIError('请求格式无效。', 400);
  return body as Record<string, unknown>;
}

export async function backupsRoute(
  request: Request, env: Env, accountId: string, pathname: string, cliToken?: CliTokenContext,
): Promise<Response> {
  const match = BACKUP_ROUTE.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const [, id, action] = match;
  const auditSource = requestAuditSource(env, cliToken);
  if (!id && request.method === 'GET') {
    assertCliTokenAction(cliToken, 'read');
    return json(await listBackupJobs(env, accountId));
  }
  if (!id && request.method === 'POST') {
    assertCliTokenAction(cliToken, 'manage');
    if (!backupEnabled(env)) {
      throw new APIError('云端备份未启用：请配置 CRON_BACKUP_ENABLED 并绑定 BACKUPS R2 桶。', 409, 'backup_not_configured');
    }
    const result = await runBackupSnapshot(env, accountId, { trigger: 'manual' });
    if (result.status !== 'ok') {
      throw new APIError(result.error ? `备份失败：${result.error}` : '备份失败，请稍后重试。', 500, 'backup_failed');
    }
    await recordAudit(env, accountId, 'backup.create', 'backup', result.jobId, auditSource);
    return json({
      ok: true,
      backup: {
        id: result.jobId, trigger: 'manual', status: 'ok', sizeBytes: result.sizeBytes,
        hostCount: result.hostCount, keychainCount: result.keychainCount,
        snippetCount: result.snippetCount, forwardRuleCount: result.forwardRuleCount,
        scheduledJobCount: result.scheduledJobCount, alertChannelCount: result.alertChannelCount,
        createdAt: Date.now(),
      },
      deleted: result.deleted ?? 0,
    }, 201);
  }
  if (id && action === 'download' && request.method === 'POST') {
    assertCliTokenAction(cliToken, 'manage');
    // 下载即导出全部主机与密钥链凭据以及自动化资产（片段/转发规则/定时任务），与导出私钥同一 step-up 边界。
    await requireStepUp(request, env, accountId);
    const { job, data } = await readBackupSnapshot(env, accountId, id);
    await recordAudit(env, accountId, 'backup.download', 'backup', id, auditSource);
    const body = `${JSON.stringify(data, null, 2)}\n`;
    const headers = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${snapshotFilename(job.created_at)}"`,
    });
    return secureResponse(new Response(body, { status: 200, headers }));
  }
  if (id && action === 'restore' && request.method === 'POST') {
    assertCliTokenAction(cliToken, 'manage');
    const body = await readRestoreBody(request);
    for (const field of Object.keys(body)) {
      if (field !== 'confirm' && field !== 'dryRun') throw new APIError(`请求包含不支持的字段：${field}。`, 400);
    }
    if (body.confirm !== true) {
      throw new APIError('恢复是破坏性操作：将把主机、密钥链、片段/Runbook、转发规则、定时任务与告警渠道替换为快照状态，审计日志与登录会话不受影响。请显式传入 confirm: true 确认。', 400, 'backup_restore_confirmation_required');
    }
    const dryRun = body.dryRun === true;
    // 恢复会写入全部主机与密钥链凭据，与导出私钥/下载快照同级：启用 MFA 时要求二次验证。
    await requireStepUp(request, env, accountId);
    // 预检（读取快照、解密/完整性/版本校验、构建计划）失败时不写 D1、不写审计；
    // 只有通过校验后真正执行写入导致的失败才记录 backup.restore 失败审计。
    const { data } = await readBackupSnapshot(env, accountId, id);
    const now = Date.now();
    const plan = await buildRestorePlan(env, accountId, data, now);
    if (dryRun) {
      return json({ ok: true, dryRun: true, snapshotId: id, restoredAt: now, tables: plan.preview, applied: [] }, 200);
    }
    // 审计 details 记录快照 ID、结果与各表增删改计数（失败时附错误摘要），不包含任何凭据内容。
    const restoreAuditDetails = (ok: boolean, error?: unknown): string => JSON.stringify({
      ok,
      snapshotId: id,
      tables: plan.preview,
      ...(error === undefined ? {} : {
        error: (error instanceof Error ? error.message : 'restore_failed').slice(0, 200),
      }),
    });
    try {
      await applyRestorePlan(env, plan);
    } catch (error) {
      await recordAudit(env, accountId, 'backup.restore', 'backup', id, auditSource, restoreAuditDetails(false, error));
      throw error;
    }
    await recordAudit(env, accountId, 'backup.restore', 'backup', id, auditSource, restoreAuditDetails(true));
    return json({ ok: true, dryRun: false, snapshotId: id, restoredAt: now, tables: plan.preview, applied: plan.coveredTables }, 200);
  }
  if (id && action === 'preview-restore' && request.method === 'GET') {
    assertCliTokenAction(cliToken, 'manage');
    // 只读预览：返回各表增删改摘要，不写库；不要求 step-up（不暴露凭据内容，只含计数）。
    const result = await restoreBackupSnapshot(env, accountId, id, true);
    return json(result, 200);
  }
  throw new APIError('不支持此请求方法。', 405);
}
