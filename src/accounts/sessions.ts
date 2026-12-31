import type { Env } from '../types.ts';

/** GitHub 浏览器会话 Cookie 名（HttpOnly/Secure/SameSite=Lax）。 */
export const GITHUB_SESSION_COOKIE = '__Host-edgessh-session';
/** 登录二次验证（Passkey/TOTP/恢复码）待完成状态 Cookie 名，短时有效。 */
export const GITHUB_LOGIN_MFA_COOKIE = '__Host-edgessh-login';

/** 浏览器会话绝对有效期上限：登录后 30 天；滑动刷新只更新活动时间，不延长绝对到期。 */
export const SESSION_ABSOLUTE_SECONDS = 30 * 24 * 60 * 60;
/** 默认空闲超时：24 小时（可由 SESSION_IDLE_TIMEOUT_MINUTES 调整）。 */
export const SESSION_IDLE_TIMEOUT_DEFAULT_MINUTES = 24 * 60;
/** 空闲超时配置范围（分钟）：5 分钟–30 天；超出范围或非法值在运行时回退默认 24h、部署时拒绝。 */
export const SESSION_IDLE_TIMEOUT_MIN_MINUTES = 5;
export const SESSION_IDLE_TIMEOUT_MAX_MINUTES = 30 * 24 * 60;
/** 滑动刷新节流阈值：默认至少间隔 10 分钟才重签并 Set-Cookie（空闲超时更短时自动收敛到 idle/2）。 */
export const SESSION_REFRESH_THROTTLE_SECONDS = 10 * 60;

/** 解析浏览器会话空闲超时（秒）；未配置或非法值回退默认 24 小时，避免误关空闲保护。 */
export function sessionIdleTimeoutSeconds(env: Pick<Env, 'SESSION_IDLE_TIMEOUT_MINUTES'>): number {
  const raw = env.SESSION_IDLE_TIMEOUT_MINUTES?.trim();
  const fallback = SESSION_IDLE_TIMEOUT_DEFAULT_MINUTES * 60;
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) return fallback;
  const minutes = Number(raw);
  if (!Number.isSafeInteger(minutes) || minutes < SESSION_IDLE_TIMEOUT_MIN_MINUTES || minutes > SESSION_IDLE_TIMEOUT_MAX_MINUTES) {
    return fallback;
  }
  return minutes * 60;
}

/** 滑动刷新最小间隔（秒）：不超过空闲窗口的一半，保证即使空闲超时配置得很短，活跃会话也能持续续期。 */
export function sessionRefreshIntervalSeconds(idleSeconds: number): number {
  return Math.max(1, Math.min(SESSION_REFRESH_THROTTLE_SECONDS, Math.floor(idleSeconds / 2)));
}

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
