import type { Env } from '../types.ts';

/** GitHub 浏览器会话 Cookie 名（HttpOnly/Secure/SameSite=Lax）。 */
export const GITHUB_SESSION_COOKIE = '__Host-edgessh-session';
/** 登录二次验证（Passkey/TOTP/恢复码）待完成状态 Cookie 名，短时有效。 */
export const GITHUB_LOGIN_MFA_COOKIE = '__Host-edgessh-login';

/** 浏览器会话 JWT 的 jti 使用 crypto.randomUUID()，限制字符集防止异常值写入 D1。 */
export const SESSION_JTI_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export function isSessionJti(value: unknown): value is string {
  return typeof value === 'string' && SESSION_JTI_PATTERN.test(value);
}

/** 清理已过期的吊销记录；仅在低频写路径（吊销、登录）调用，不产生逐请求写入。 */
export async function pruneRevokedSessions(
  env: Pick<Env, 'DB'>, nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<number> {
  const result = await env.DB.prepare('DELETE FROM revoked_sessions WHERE expires_at <= ?').bind(nowSeconds).run();
  return result.meta.changes;
}

/**
 * 吊销单个浏览器会话：写入 jti 墓碑直到原 Cookie 到期。
 * 校验时在同一查询内按主键点查；不缓存吊销状态，因此下一次请求立即生效。
 */
export async function revokeBrowserSession(
  env: Pick<Env, 'DB'>,
  input: { jti: string; accountId: string; expiresAt: number; nowSeconds?: number },
): Promise<void> {
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!isSessionJti(input.jti)) throw new Error('Invalid session jti');
  if (!Number.isInteger(input.expiresAt) || input.expiresAt <= 0) throw new Error('Invalid session expiry');
  try { await pruneRevokedSessions(env, nowSeconds); } catch (error) {
    console.error('[session] 清理过期吊销记录失败', error instanceof Error ? error.message : 'unknown');
  }
  await env.DB.prepare(
    `INSERT INTO revoked_sessions (jti, account_id, expires_at, revoked_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(jti) DO UPDATE SET
       account_id = excluded.account_id, expires_at = excluded.expires_at, revoked_at = excluded.revoked_at`,
  ).bind(input.jti, input.accountId, input.expiresAt, nowSeconds).run();
}
