import type { Env } from '../types.ts';
import { secureResponse } from '../http-security.ts';
import { APIError, json } from '../accounts/http.ts';
import { assertCliTokenAction, type CliTokenContext } from '../accounts/cli-tokens.ts';
import { requireStepUp } from '../accounts/security.ts';
import { recordAudit, requestAuditSource } from '../accounts/audit.ts';
import { backupEnabled, listBackupJobs, readBackupSnapshot, runBackupSnapshot } from './snapshot.ts';

/**
 * 云端加密备份（C5）路由：
 * - GET  /api/backups                     → 开关/配置摘要 + 最近快照列表（含失败记录）；
 * - POST /api/backups                     → 手动触发一次快照（能力关闭或未绑定桶时 409，不写 D1）；
 * - POST /api/backups/:id/download        → 解密并下载快照数据文件（edgessh-backup-data），
 *   与读取凭据同属敏感操作：要求二次验证（未启用 MFA 时仅要求登录）。
 *
 * CLI 令牌：列表需要 read；触发与下载需要 manage。手动触发不接收请求体。
 */
const BACKUP_ROUTE = /^\/api\/backups(?:\/([a-f0-9-]{36})(?:\/(download))?)?$/;

function snapshotFilename(createdAt: number): string {
  const iso = new Date(Number(createdAt) || Date.now()).toISOString();
  return `edgessh-backup-data-${iso.replace(/[:.]/g, '-')}.json`;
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
        scheduledJobCount: result.scheduledJobCount, createdAt: Date.now(),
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
  throw new APIError('不支持此请求方法。', 405);
}
