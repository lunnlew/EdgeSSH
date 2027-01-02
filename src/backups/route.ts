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
 * 云端加密备份（C5）路由：R2 云端备份已停用，仅保留只读列表返回不可用状态；
 * 手动触发、下载、一键恢复与预览恢复均在任何 D1/存储访问前返回明确的 409 停用错误。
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
  const disabled = (): never => {
    throw new APIError('云端加密备份功能已停用：部署不再使用 R2 存储；请使用网页「备份与恢复」或 CLI 在本地导出/导入加密备份。', 409, 'backup_disabled');
  };
  if (!id && request.method === 'POST') {
    assertCliTokenAction(cliToken, 'manage');
    return disabled();
  }
  if (id && action === 'download' && request.method === 'POST') {
    assertCliTokenAction(cliToken, 'manage');
    return disabled();
  }
  if (id && action === 'restore' && request.method === 'POST') {
    assertCliTokenAction(cliToken, 'manage');
    return disabled();
  }
  if (id && action === 'preview-restore' && request.method === 'GET') {
    assertCliTokenAction(cliToken, 'manage');
    return disabled();
  }
  throw new APIError('不支持此请求方法。', 405);
}
