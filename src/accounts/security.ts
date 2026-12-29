import { decodeJwt, jwtVerify, SignJWT } from 'jose';
import type { Env } from '../types.ts';
import { APIError, json, readJSON } from './http.ts';
import { decryptHost, deriveSigningKey, encryptHost, signingSecret } from './crypto.ts';
import { recordAudit, requestAuditSource } from './audit.ts';
import { base32Decode, generateTotpSecret, totpUri, verifyTotpCode } from './totp.ts';
import { authProvider } from './auth-provider.ts';
import { isSessionJti } from './sessions.ts';
import { GITHUB_SESSION_COOKIE } from './github-auth.ts';

const STEP_UP_SECONDS = 300;
const MAX_OTP_FAILURES = 5;
const OTP_LOCK_MS = 5 * 60_000;
const OTP_ISSUER = 'EdgeSSH';
const OTP_LABEL = 'admin';

interface SecurityPayload {
  otpSecret?: string;
  otpEnabledAt?: number;
  lastUsedStep?: number;
  otpEpoch?: string;
  failedAttempts?: number;
  lockedUntil?: number;
}

// 与资料加密共用源密钥，经 HKDF 做用途隔离；派生结果按源密钥内容缓存于 crypto.ts。
function signingKey(env: Pick<Env, 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>): Promise<CryptoKey> {
  return deriveSigningKey(signingSecret(env), 'step-up-token');
}

function stepUpAudience(accountId: string): string {
  return `edgessh:step-up:${accountId}`;
}

interface StepUpClaims {
  jti: string;
  exp: number;
}

function sessionCookieValue(request: Request): string | undefined {
  return request.headers.get('Cookie')?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${GITHUB_SESSION_COOKIE}=`))?.slice(GITHUB_SESSION_COOKIE.length + 1);
}

/**
 * 当前请求的 step-up 绑定会话标识：GitHub 浏览器会话取 JWT 的 jti；
 * 无 jti 的旧 Cookie、CLI 令牌或 Cloudflare Access 路径返回 null（按 claim 缺省匹配）。
 * Cookie 已在请求鉴权阶段验签，这里只做 sid 提取与格式校验。
 */
export function requestStepUpSid(request: Request, env: Pick<Env, 'AUTH_PROVIDER'>): string | null {
  if (authProvider(env) !== 'github') return null;
  const token = sessionCookieValue(request);
  if (!token) return null;
  try {
    const payload = decodeJwt(token);
    return isSessionJti(payload.jti) ? payload.jti : null;
  } catch {
    return null;
  }
}

async function signStepUpToken(
  env: Pick<Env, 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, epoch: string, now = Date.now(),
  sid: string | null = null,
): Promise<string> {
  const issuedAt = Math.floor(now / 1000);
  return new SignJWT({ purpose: 'step-up', epoch, ...(sid ? { sid } : {}) })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('edgessh')
    .setAudience(stepUpAudience(accountId))
    .setSubject(accountId)
    .setJti(crypto.randomUUID())
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + STEP_UP_SECONDS)
    .sign(await signingKey(env));
}

async function verifyStepUpToken(
  env: Pick<Env, 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, token: string, epoch: string | undefined,
  expectedSid: string | null,
): Promise<StepUpClaims | null> {
  if (!epoch) return null;
  try {
    const { payload } = await jwtVerify(token, await signingKey(env), {
      issuer: 'edgessh', audience: stepUpAudience(accountId), algorithms: ['HS256'],
      requiredClaims: ['exp', 'iat', 'sub', 'jti'],
    });
    if (payload.sub !== accountId || payload.purpose !== 'step-up' || payload.epoch !== epoch) return null;
    // 绑定会话：令牌签发时的 sid 必须与本次请求的会话 sid 一致（无 jti 路径双方均为 null）。
    const tokenSid = typeof payload.sid === 'string' ? payload.sid : null;
    if (tokenSid !== expectedSid) return null;
    if (typeof payload.jti !== 'string' || payload.jti.length === 0 || typeof payload.exp !== 'number') return null;
    return { jti: payload.jti, exp: payload.exp };
  } catch {
    return null;
  }
}

/** 单次使用记录：同一 step-up 令牌第二次使用时拒绝；D1 不可用时安全优先，按拒绝处理。 */
async function consumeStepUpJti(
  env: Pick<Env, 'DB'>, accountId: string, claims: StepUpClaims,
): Promise<void> {
  let changes: number;
  try {
    const result = await env.DB.prepare(
      'INSERT INTO step_up_uses (jti, account_id, expires_at) VALUES (?, ?, ?) ON CONFLICT(jti) DO NOTHING',
    ).bind(claims.jti, accountId, claims.exp).run();
    changes = result.meta.changes;
  } catch {
    throw new APIError('二次验证状态暂不可用，请稍后重试。', 503, 'step_up_store_unavailable');
  }
  if (changes !== 1) throw new APIError('此二次验证令牌已使用，请重新验证。', 403, 'step_up_reused');
}

async function pruneStepUpUses(env: Pick<Env, 'DB'>, now = Date.now()): Promise<void> {
  try {
    await env.DB.prepare('DELETE FROM step_up_uses WHERE expires_at <= ?').bind(Math.floor(now / 1000)).run();
  } catch (error) {
    console.error('[security] 清理过期 step-up 使用记录失败', error instanceof Error ? error.message : 'unknown');
  }
}

async function readSecurityPayload(env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string): Promise<SecurityPayload | null> {
  const row = await env.DB.prepare('SELECT encrypted_payload FROM workspace_security WHERE account_id = ?')
    .bind(accountId).first<{ encrypted_payload: string }>();
  if (!row) return null;
  try {
    return await decryptHost<SecurityPayload>(row.encrypted_payload, env, accountId, `security:${accountId}`);
  } catch {
    throw new APIError('二次验证设置读取失败，请重新配置。', 500);
  }
}

async function writeSecurityPayload(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, payload: SecurityPayload, now = Date.now(),
): Promise<void> {
  const encrypted = await encryptHost(payload, env, accountId, `security:${accountId}`);
  await env.DB.prepare(
    `INSERT INTO workspace_security(account_id, encrypted_payload, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET encrypted_payload = excluded.encrypted_payload, updated_at = excluded.updated_at`,
  ).bind(accountId, encrypted, now).run();
}

async function deleteSecurityPayload(env: Pick<Env, 'DB'>, accountId: string): Promise<void> {
  await env.DB.prepare('DELETE FROM workspace_security WHERE account_id = ?').bind(accountId).run();
}

export async function otpStatus(env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string): Promise<{
  enabled: boolean; enabledAt?: number;
}> {
  const payload = await readSecurityPayload(env, accountId);
  return payload?.otpSecret
    ? { enabled: true, ...(payload.otpEnabledAt ? { enabledAt: payload.otpEnabledAt } : {}) }
    : { enabled: false };
}

export function createOtpSetup(): { secret: string; uri: string } {
  const secret = generateTotpSecret();
  return { secret, uri: totpUri(secret, OTP_LABEL, OTP_ISSUER) };
}

async function verifyOtpOrRecordFailure(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, payload: SecurityPayload, code: string, now: number,
): Promise<number> {
  if (payload.lockedUntil !== undefined && payload.lockedUntil > now) {
    throw new APIError('验证码尝试次数过多，请 5 分钟后再试。', 429);
  }
  const secret = payload.otpSecret;
  if (!secret) throw new APIError('尚未启用二次验证。', 409);
  const matched = await verifyTotpCode(secret, code, now);
  if (!matched) {
    const attempts = (payload.failedAttempts ?? 0) + 1;
    if (attempts >= MAX_OTP_FAILURES) {
      payload.failedAttempts = 0;
      payload.lockedUntil = now + OTP_LOCK_MS;
      await writeSecurityPayload(env, accountId, payload, now);
      throw new APIError('验证码尝试次数过多，请 5 分钟后再试。', 429);
    }
    payload.failedAttempts = attempts;
    await writeSecurityPayload(env, accountId, payload, now);
    throw new APIError('二次验证码无效。', 400);
  }
  // 每个 TOTP 时间步的验证码只能成功使用一次，防止被截获的验证码在 ±1 时间窗内重放。
  if (payload.lastUsedStep !== undefined && matched.step <= payload.lastUsedStep) {
    throw new APIError('验证码已使用，请等待下一个验证码。', 400);
  }
  return matched.step;
}

export async function enableOtp(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, secret: string, code: string, now = Date.now(),
  source?: string | null,
): Promise<{ enabled: true; enabledAt: number }> {
  if (typeof secret !== 'string') throw new APIError('二次验证密钥无效。', 400);
  const normalized = secret.trim().replace(/[\s-]/g, '').toUpperCase();
  if (normalized.length < 16 || normalized.length > 128) throw new APIError('二次验证密钥无效。', 400);
  try { base32Decode(normalized); } catch { throw new APIError('二次验证密钥无效。', 400); }
  if ((await readSecurityPayload(env, accountId))?.otpSecret) {
    throw new APIError('二次验证已启用，请先关闭后再重新设置。', 409);
  }
  const matched = await verifyTotpCode(normalized, code, now);
  if (!matched) throw new APIError('二次验证码无效，请检查身份验证器时间与密钥。', 400);
  const enabledAt = now;
  const payload: SecurityPayload = {
    otpSecret: normalized,
    otpEnabledAt: enabledAt, lastUsedStep: matched.step, otpEpoch: crypto.randomUUID(), failedAttempts: 0, lockedUntil: 0,
  };
  await writeSecurityPayload(env, accountId, payload, now);
  await recordAudit(env, accountId, 'security.otp.enable', 'security', 'otp', source);
  return { enabled: true, enabledAt };
}

export async function disableOtp(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, code: string, now = Date.now(),
  source?: string | null,
): Promise<{ enabled: false }> {
  const payload = await readSecurityPayload(env, accountId);
  if (!payload?.otpSecret) throw new APIError('二次验证未启用。', 409);
  await verifyOtpOrRecordFailure(env, accountId, payload, code, now);
  await deleteSecurityPayload(env, accountId);
  await recordAudit(env, accountId, 'security.otp.disable', 'security', 'otp', source);
  return { enabled: false };
}

export async function issueStepUpToken(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, code: string, now = Date.now(),
  sid: string | null = null,
): Promise<{ token: string; expiresIn: number }> {
  const payload = await readSecurityPayload(env, accountId);
  if (!payload?.otpSecret || !payload.otpEpoch) throw new APIError('尚未启用二次验证。', 409);
  const step = await verifyOtpOrRecordFailure(env, accountId, payload, code, now);
  payload.lastUsedStep = step;
  payload.failedAttempts = 0;
  payload.lockedUntil = 0;
  await writeSecurityPayload(env, accountId, payload, now);
  await pruneStepUpUses(env, now);
  return { token: await signStepUpToken(env, accountId, payload.otpEpoch, now, sid), expiresIn: STEP_UP_SECONDS };
}

/** 未启用 TOTP 时不拦截；启用后敏感操作必须携带有效的短期二次验证令牌。 */
export async function requireStepUp(
  request: Request, env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS' | 'AUTH_PROVIDER'>, accountId: string,
): Promise<void> {
  const payload = await readSecurityPayload(env, accountId);
  if (!payload?.otpSecret) return;
  const sid = requestStepUpSid(request, env);
  const token = request.headers.get('X-Step-Up-Token');
  const claims = token ? await verifyStepUpToken(env, accountId, token, payload.otpEpoch, sid) : null;
  if (!claims) {
    throw new APIError('此操作需要二次验证码。', 403, 'step_up_required');
  }
  // 记录单次使用：同一令牌第二次使用即拒绝。
  await consumeStepUpJti(env, accountId, claims);
}

export async function securityRoute(
  request: Request, env: Env, accountId: string, pathname: string, source?: string | null,
): Promise<Response> {
  const auditSource = source ?? requestAuditSource(env);
  if (pathname === '/api/security/otp') {
    if (request.method !== 'GET') throw new APIError('不支持的请求方法。', 405);
    return json(await otpStatus(env, accountId));
  }
  if (pathname === '/api/security/otp/setup') {
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    const body = await readJSON(request, 1024);
    if (Object.keys(body).length) throw new APIError('生成二次验证密钥的请求必须为空对象。', 400);
    return json(createOtpSetup());
  }
  if (pathname === '/api/security/otp/enable') {
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    const body = await readJSON(request, 2048);
    if (typeof body.secret !== 'string' || typeof body.code !== 'string') throw new APIError('请提供密钥与验证码。', 400);
    return json(await enableOtp(env, accountId, body.secret, body.code.trim(), Date.now(), auditSource));
  }
  if (pathname === '/api/security/otp/disable') {
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    const body = await readJSON(request, 1024);
    if (typeof body.code !== 'string') throw new APIError('请输入当前验证码。', 400);
    return json(await disableOtp(env, accountId, body.code.trim(), Date.now(), auditSource));
  }
  if (pathname === '/api/security/step-up') {
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    const body = await readJSON(request, 1024);
    if (typeof body.code !== 'string') throw new APIError('请输入验证码。', 400);
    return json(await issueStepUpToken(env, accountId, body.code.trim(), Date.now(), requestStepUpSid(request, env)));
  }
  throw new APIError('接口不存在。', 404);
}
