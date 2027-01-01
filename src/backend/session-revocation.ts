import type { Env } from '../types';
import { isSessionJti } from '../accounts/sessions';
import { isCliTokenId } from '../accounts/cli-tokens';
import { logObservabilityEvent } from '../observability/log';

/**
 * 已建立会话的吊销检查间隔（毫秒）。
 * 有活跃连接时 SSHSessionDO 通过 alarm 每 30 秒向 D1 点查一次
 * revoked_sessions；吊销延迟上界 = 间隔 + 一次 D1 往返（≈30–60s）。
 * 无活跃连接时不安排检查（不空转）；仅在首次连接建立与每次检查后重排。
 */
export const SESSION_REVOKE_CHECK_INTERVAL_MS = 30_000;

/** 会话被吊销时主动关闭 WebSocket 的关闭码（4xxx 应用私有区，前端按不可重连处理）。 */
export const SESSION_REVOKED_CLOSE_CODE = 4401;

/**
 * 浏览器会话 jti 是否已被吊销。
 * 只做单行主键点查（低频：每连接建立一次 + 每 30s 一次），不引入缓存，
 * 因此吊销后下一次检查立即生效。D1 不可用时抛错，由调用方决定 fail-open/fail-closed。
 */
export async function sessionRevokedInStore(
  env: Pick<Env, 'DB'>, jti: string, accountId: string, nowSeconds: number,
  expectedAuthRevision?: number,
): Promise<boolean> {
  if (!isSessionJti(jti)) return false;
  if (expectedAuthRevision === undefined) {
    const row = await env.DB.prepare(
      'SELECT 1 AS revoked FROM revoked_sessions WHERE jti = ? AND account_id = ? AND expires_at > ?',
    ).bind(jti, accountId, nowSeconds).first<{ revoked: number }>();
    return row !== null;
  }
  // 合并吊销表点查与 workspace_state.auth_revision 比对（S17 签名票据跳过 Worker 完整认证后，
  // 全量退出/提升 authRevision 仍在新连接建立时立即被拒）。D1 不可用时抛错由调用方 fail-closed。
  const row = await env.DB.prepare(
    `SELECT
       CASE WHEN EXISTS (
         SELECT 1 FROM revoked_sessions
         WHERE jti = ? AND account_id = ? AND expires_at > ?
       ) THEN 1 ELSE 0 END AS revoked,
       (SELECT auth_revision FROM workspace_state WHERE id = 1 AND account_id = ?) AS revision`,
  ).bind(jti, accountId, nowSeconds, accountId).first<{ revoked: number; revision: number | null }>();
  return !row || Boolean(row.revoked) || row.revision !== expectedAuthRevision;
}

/**
 * 旧版无 jti 浏览器 Cookie 票据的全量退出检查：仅比对当前 authRevision。
 * D1 不可用时抛错，由调用方 fail-closed。
 */
export async function workspaceAuthRevisionRevokedInStore(
  env: Pick<Env, 'DB'>, accountId: string, expectedAuthRevision: number,
): Promise<boolean> {
  const row = await env.DB.prepare(
    'SELECT auth_revision FROM workspace_state WHERE id = 1 AND account_id = ?',
  ).bind(accountId).first<{ auth_revision: number }>();
  return !row || row.auth_revision !== expectedAuthRevision;
}

/**
 * CLI 令牌是否已失效（撤销 / 过期 / authRevision 变更）。
 * 判定与 verifyCliToken 保持一致：令牌行仍存在、属于该账号、未过期（毫秒时间戳），
 * 且行的 auth_revision 等于当前 workspace_state.auth_revision；退出登录提升 authRevision
 * 或删除 cli_tokens 行后，下一次检查立即命中。只做单行主键点查（低频），D1 不可用时抛错，
 * 由调用方决定 fail-open/fail-closed。
 */
export async function cliTokenRevokedInStore(
  env: Pick<Env, 'DB'>, tokenId: string, accountId: string, nowMs: number,
): Promise<boolean> {
  if (!isCliTokenId(tokenId)) return true;
  const row = await env.DB.prepare(
    `SELECT 1 AS valid
     FROM cli_tokens t
     JOIN workspace_state w ON w.id = 1
     WHERE t.id = ? AND t.account_id = ? AND t.expires_at > ?
       AND t.auth_revision = w.auth_revision AND w.account_id = t.account_id
       AND w.auth_provider IN ('github', 'oidc')`,
  ).bind(tokenId.toLowerCase(), accountId, nowMs).first<{ valid: number }>();
  return row === null;
}

/** 仅用于日志：吊销检查失败时记录，不包含 jti / 令牌 id / Cookie / IP 等敏感字段。 */
export function logRevocationCheckFailure(error: unknown, operation?: string): void {
  logObservabilityEvent({
    event: 'session.revoke_check_error',
    level: 'warn',
    stage: 'session_revocation',
    errorKind: 'd1_unavailable',
    errorCode: 'revoke_check_error',
    retryable: true,
    ...(operation ? { operation } : {}),
  }, { enabled: true });
  console.error('[session] 吊销检查失败', error instanceof Error ? error.message : 'unknown');
}
