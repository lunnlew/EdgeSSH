import type { Env } from '../types.ts';
import { APIError, json } from './http.ts';

export const AUDIT_LIMIT = 200;
export const AUDIT_ACTIONS = [
  'auth.login',
  'auth.logout',
  'host.create',
  'host.update',
  'host.delete',
  'host.credentials.read',
  'host.jump_credentials.read',
  'keychain.create',
  'keychain.update',
  'keychain.delete',
  'keychain.private_key.export',
  'session.create',
  'security.otp.enable',
  'security.otp.disable',
] as const;
export type AuditAction = typeof AUDIT_ACTIONS[number];

interface AuditRow {
  id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  created_at: number;
}

/**
 * 仅记录敏感操作的类型与资源 ID；不记录凭据、命令内容、IP 或请求体。
 * 审计写入失败不应破坏已经完成的主操作，仅输出不含秘密的服务端日志。
 */
export async function recordAudit(
  env: Pick<Env, 'DB'>,
  accountId: string,
  action: AuditAction,
  targetType: string,
  targetId?: string,
): Promise<void> {
  const safeTargetId = typeof targetId === 'string' && targetId.length > 0 && targetId.length <= 128 ? targetId : null;
  try {
    await env.DB.prepare(
      'INSERT INTO audit_log(id, account_id, action, target_type, target_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(crypto.randomUUID(), accountId, action, targetType.slice(0, 32), safeTargetId, Date.now()).run();
    // 每个账户最多保留最近 200 条，避免免费 D1 存储与列表响应无限增长。
    await env.DB.prepare(
      `DELETE FROM audit_log WHERE account_id = ? AND id NOT IN (
         SELECT id FROM audit_log WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
       )`,
    ).bind(accountId, accountId, AUDIT_LIMIT).run();
  } catch (error) {
    console.error('[audit] 写入审计日志失败', action, error instanceof Error ? error.message : 'unknown');
  }
}

export async function listAudit(env: Pick<Env, 'DB'>, accountId: string): Promise<Array<{
  id: string; action: string; targetType: string; targetId: string | null; createdAt: number;
}>> {
  const rows = await env.DB.prepare(
    `SELECT id, action, target_type, target_id, created_at FROM audit_log
     WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  ).bind(accountId, AUDIT_LIMIT).all<AuditRow>();
  return rows.results.map((row) => ({
    id: row.id, action: row.action, targetType: row.target_type, targetId: row.target_id, createdAt: row.created_at,
  }));
}

export async function auditRoute(request: Request, env: Env, accountId: string, pathname: string): Promise<Response> {
  if (pathname !== '/api/audit') throw new APIError('接口不存在。', 404);
  if (request.method !== 'GET') throw new APIError('不支持的请求方法。', 405);
  return json({ entries: await listAudit(env, accountId), limit: AUDIT_LIMIT });
}
