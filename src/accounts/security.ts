import { base64url, decodeJwt, decodeProtectedHeader, jwtVerify, SignJWT } from 'jose';
import type { Env } from '../types.ts';
import { APIError, json, readJSON } from './http.ts';
import { activeSessionSigningKey, decryptHost, encryptHost, resolveSessionSigningKey, STEP_UP_SIGNING_INFO } from './crypto.ts';
import { recordAudit, requestAuditSource } from './audit.ts';
import { base32Decode, generateTotpSecret, totpUri, verifyTotpCode } from './totp.ts';
import { authProvider } from './auth-provider.ts';
import { GITHUB_SESSION_COOKIE, isSessionJti } from './sessions.ts';
import {
  CHALLENGE_TTL_MS, WEBAUTHN_SUPPORTED_ALGORITHMS, assertionCredentialId, verifyAuthentication, verifyRegistration,
} from './webauthn.ts';
import {
  clearRecoveryCodes, consumeRecoveryCode, hasUnusedRecoveryCodes, recoveryCodeStatus, replaceRecoveryCodes,
  type RecoveryCodeStatus,
} from './recovery-codes.ts';
import {
  consumeChallenge, countPasskeys, createChallenge, deletePasskey, getPasskey, insertPasskey, listPasskeys,
  updatePasskeyCounter,
} from './webauthn-store.ts';
import { pushSecurityRoute } from '../notifications/push-subscriptions.ts';

const STEP_UP_SECONDS = 300;
const MAX_OTP_FAILURES = 5;
const OTP_LOCK_MS = 5 * 60_000;
const OTP_ISSUER = 'EdgeSSH';
const OTP_LABEL = 'admin';
const MAX_PASSKEYS = 10;
const MAX_PASSKEY_NAME = 80;
const PASSKEY_ID_PATTERN = /^[A-Za-z0-9_-]{16,1400}$/;
const encoder = new TextEncoder();

interface SecurityPayload {
  otpSecret?: string;
  otpEnabledAt?: number;
  lastUsedStep?: number;
  otpEpoch?: string;
  failedAttempts?: number;
  lockedUntil?: number;
  /** 至少注册了一个 Passkey：同时启用登录二次因子与 step-up。 */
  passkeyMfa?: boolean;
}

export interface PasskeyMetadata {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface SecurityOverview {
  enabled: boolean;
  enabledAt?: number;
  passkeys: PasskeyMetadata[];
  recoveryCodes: RecoveryCodeStatus;
}

type StepUpSigningEnv = Pick<Env, 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS' | 'SESSION_SIGNING_KEY' | 'SESSION_SIGNING_KEYS'>;
type StepUpEnv = Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS' | 'SESSION_SIGNING_KEY' | 'SESSION_SIGNING_KEYS'>;
type StepUpAuthEnv = Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS' | 'SESSION_SIGNING_KEY' | 'SESSION_SIGNING_KEYS' | 'AUTH_PROVIDER'>;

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
  const provider = authProvider(env);
  if (provider !== 'github' && provider !== 'oidc') return null;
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
  env: StepUpSigningEnv, accountId: string, epoch: string, now = Date.now(),
  sid: string | null = null,
): Promise<string> {
  const issuedAt = Math.floor(now / 1000);
  const { kid, key } = await activeSessionSigningKey(env, STEP_UP_SIGNING_INFO);
  return new SignJWT({ purpose: 'step-up', epoch, ...(sid ? { sid } : {}) })
    .setProtectedHeader({ alg: 'HS256', kid })
    .setIssuer('edgessh')
    .setAudience(stepUpAudience(accountId))
    .setSubject(accountId)
    .setJti(crypto.randomUUID())
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + STEP_UP_SECONDS)
    .sign(key);
}

async function verifyStepUpToken(
  env: StepUpSigningEnv, accountId: string, token: string, epoch: string | undefined,
  expectedSid: string | null,
): Promise<StepUpClaims | null> {
  if (!epoch) return null;
  try {
    const header = decodeProtectedHeader(token);
    if (header.kid !== undefined && typeof header.kid !== 'string') return null;
    const key = await resolveSessionSigningKey(env, STEP_UP_SIGNING_INFO, header.kid);
    if (!key) return null;
    const { payload } = await jwtVerify(token, key, {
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

function mfaEnabled(payload: SecurityPayload | null | undefined): boolean {
  return Boolean(payload?.otpSecret || payload?.passkeyMfa);
}

function ensureEpoch(payload: SecurityPayload): string {
  if (!payload.otpEpoch) payload.otpEpoch = crypto.randomUUID();
  return payload.otpEpoch;
}

function assertNotLocked(payload: SecurityPayload, now: number): void {
  if (payload.lockedUntil !== undefined && payload.lockedUntil > now) {
    throw new APIError('验证尝试次数过多，请 5 分钟后再试。', 429);
  }
}

async function recordMfaFailure(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, payload: SecurityPayload, now: number,
): Promise<boolean> {
  const attempts = (payload.failedAttempts ?? 0) + 1;
  if (attempts >= MAX_OTP_FAILURES) {
    payload.failedAttempts = 0;
    payload.lockedUntil = now + OTP_LOCK_MS;
    await writeSecurityPayload(env, accountId, payload, now);
    return true;
  }
  payload.failedAttempts = attempts;
  await writeSecurityPayload(env, accountId, payload, now);
  return false;
}

function resetFailures(payload: SecurityPayload): void {
  payload.failedAttempts = 0;
  payload.lockedUntil = 0;
}

export async function otpStatus(env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string): Promise<{
  enabled: boolean; enabledAt?: number;
}> {
  const payload = await readSecurityPayload(env, accountId);
  return payload?.otpSecret
    ? { enabled: true, ...(payload.otpEnabledAt ? { enabledAt: payload.otpEnabledAt } : {}) }
    : { enabled: false };
}

/** 账号级 MFA 启用状态：TOTP 或 Passkey 任一启用即视为已启用 MFA（覆盖危险命令门禁等任何因子判断）。 */
export async function mfaStatus(env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string): Promise<{
  enabled: boolean; totp: boolean; passkey: boolean;
}> {
  const payload = await readSecurityPayload(env, accountId);
  const totp = Boolean(payload?.otpSecret);
  const passkey = Boolean(payload?.passkeyMfa);
  return { enabled: totp || passkey, totp, passkey };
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
  const existing = await readSecurityPayload(env, accountId);
  if (existing?.otpSecret) {
    throw new APIError('二次验证已启用，请先关闭后再重新设置。', 409);
  }
  const matched = await verifyTotpCode(normalized, code, now);
  if (!matched) throw new APIError('二次验证码无效，请检查身份验证器时间与密钥。', 400);
  const enabledAt = now;
  // 保留可能存在的其它 MFA 因子（如 passkeyMfa），避免启用 TOTP 时被静默丢弃；
  // 已启用任意因子时，路由层会先通过 assertOtpEnrollStepUp 要求 step-up。
  const payload: SecurityPayload = {
    ...(existing ?? {}),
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
  if (payload.passkeyMfa) {
    // 仍有 Passkey 作为第二因子：保留加密状态与其它因子，清理 TOTP 字段并轮换 epoch，使旧 step-up 令牌失效。
    const retained: SecurityPayload = {
      ...payload, otpEpoch: crypto.randomUUID(), failedAttempts: 0, lockedUntil: 0,
    };
    delete retained.otpSecret;
    delete retained.otpEnabledAt;
    delete retained.lastUsedStep;
    await writeSecurityPayload(env, accountId, retained, now);
  } else {
    await deleteSecurityPayload(env, accountId);
    await clearRecoveryCodes(env, accountId);
  }
  await recordAudit(env, accountId, 'security.otp.disable', 'security', 'otp', source);
  return { enabled: false };
}

export async function issueStepUpToken(
  env: StepUpEnv, accountId: string, code: string, now = Date.now(),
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

async function finishStepUp(
  env: StepUpEnv, accountId: string, payload: SecurityPayload, now: number,
  sid: string | null,
): Promise<{ token: string; expiresIn: number }> {
  const epoch = ensureEpoch(payload);
  resetFailures(payload);
  await writeSecurityPayload(env, accountId, payload, now);
  await pruneStepUpUses(env, now);
  return { token: await signStepUpToken(env, accountId, epoch, now, sid), expiresIn: STEP_UP_SECONDS };
}

export async function issueStepUpTokenWithRecoveryCode(
  env: StepUpEnv, accountId: string, recoveryCode: string, now = Date.now(),
  sid: string | null = null, source?: string | null,
): Promise<{ token: string; expiresIn: number }> {
  const payload = await readSecurityPayload(env, accountId);
  if (!mfaEnabled(payload)) throw new APIError('尚未启用二次验证。', 409);
  const current = payload!;
  assertNotLocked(current, now);
  const consumed = await consumeRecoveryCode(env, accountId, recoveryCode, now);
  if (!consumed) {
    const locked = await recordMfaFailure(env, accountId, current, now);
    if (locked) throw new APIError('验证尝试次数过多，请 5 分钟后再试。', 429);
    throw new APIError('恢复码无效或已使用。', 400);
  }
  await recordAudit(env, accountId, 'security.recovery.use', 'security', 'recovery', source);
  return finishStepUp(env, accountId, current, now, sid);
}

export async function issueStepUpTokenWithPasskey(
  env: StepUpEnv, accountId: string, challengeId: unknown, credential: unknown,
  origin: string, rpId: string, now = Date.now(), sid: string | null = null,
): Promise<{ token: string; expiresIn: number }> {
  const payload = await readSecurityPayload(env, accountId);
  if (!mfaEnabled(payload)) throw new APIError('尚未启用二次验证。', 409);
  const current = payload!;
  assertNotLocked(current, now);
  const challenge = await consumeChallenge(env, accountId, challengeId, 'step-up', now);
  if (!challenge) throw new APIError('验证请求已过期，请重新获取。', 400);
  let passkeyId: string | null = null;
  try { passkeyId = assertionCredentialId(credential); } catch { passkeyId = null; }
  const passkey = passkeyId ? await getPasskey(env, accountId, passkeyId) : null;
  try {
    if (!passkey) throw new Error('Passkey not found');
    const verified = await verifyAuthentication({
      credential, expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId,
      credentialId: passkey.id, publicKey: passkey.publicKey, alg: passkey.alg, counter: passkey.counter,
    });
    if (!(await updatePasskeyCounter(env, accountId, passkey.id, passkey.counter, verified.counter, now))) {
      throw new Error('Passkey counter conflict');
    }
  } catch {
    const locked = await recordMfaFailure(env, accountId, current, now);
    if (locked) throw new APIError('验证尝试次数过多，请 5 分钟后再试。', 429);
    throw new APIError('Passkey 验证失败，请重试。', 400);
  }
  return finishStepUp(env, accountId, current, now, sid);
}

export async function createStepUpPasskeyOptions(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, rpId: string, now = Date.now(),
): Promise<{ challengeId: string; publicKey: Record<string, unknown> }> {
  const payload = await readSecurityPayload(env, accountId);
  if (!mfaEnabled(payload)) throw new APIError('尚未启用二次验证。', 409);
  assertNotLocked(payload!, now);
  const passkeys = await listPasskeys(env, accountId);
  if (!passkeys.length) throw new APIError('尚未注册 Passkey。', 409);
  const challenge = await createChallenge(env, accountId, 'step-up', now);
  return {
    challengeId: challenge.id,
    publicKey: {
      challenge: challenge.challenge,
      rpId,
      allowCredentials: passkeys.map((passkey) => ({
        id: passkey.id, type: 'public-key', ...(passkey.transports.length ? { transports: passkey.transports } : {}),
      })),
      timeout: CHALLENGE_TTL_MS,
      userVerification: 'required',
    },
  };
}

function normalizePasskeyName(value: unknown): string {
  if (typeof value !== 'string') throw new APIError('请输入 Passkey 名称。', 400);
  const name = value.trim();
  if (!name || name.length > MAX_PASSKEY_NAME || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new APIError('Passkey 名称需为 1–80 个可见字符。', 400);
  }
  return name;
}

export async function listPasskeyMetadata(env: Pick<Env, 'DB'>, accountId: string): Promise<PasskeyMetadata[]> {
  const passkeys = await listPasskeys(env, accountId);
  return passkeys.map((passkey) => ({
    id: passkey.id, name: passkey.name, createdAt: passkey.createdAt, lastUsedAt: passkey.lastUsedAt,
  }));
}

export async function securityOverview(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string,
): Promise<SecurityOverview> {
  const status = await otpStatus(env, accountId);
  return {
    ...status,
    passkeys: await listPasskeyMetadata(env, accountId),
    recoveryCodes: await recoveryCodeStatus(env, accountId),
  };
}

export async function createPasskeyRegistrationOptions(
  env: Pick<Env, 'DB'>, accountId: string, rpId: string, now = Date.now(),
): Promise<{ challengeId: string; publicKey: Record<string, unknown> }> {
  const passkeys = await listPasskeys(env, accountId);
  if (passkeys.length >= MAX_PASSKEYS) throw new APIError(`最多注册 ${MAX_PASSKEYS} 个 Passkey。`, 409);
  const challenge = await createChallenge(env, accountId, 'register', now);
  return {
    challengeId: challenge.id,
    publicKey: {
      challenge: challenge.challenge,
      rp: { id: rpId, name: 'EdgeSSH' },
      user: {
        id: base64url.encode(encoder.encode(accountId)), name: accountId, displayName: accountId,
      },
      pubKeyCredParams: WEBAUTHN_SUPPORTED_ALGORITHMS.map((alg) => ({ type: 'public-key', alg })),
      timeout: CHALLENGE_TTL_MS,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      excludeCredentials: passkeys.map((passkey) => ({
        id: passkey.id, type: 'public-key', ...(passkey.transports.length ? { transports: passkey.transports } : {}),
      })),
    },
  };
}

export async function registerPasskey(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string,
  input: { name: unknown; challengeId: unknown; credential: unknown }, origin: string, rpId: string,
  now = Date.now(), source?: string | null,
): Promise<PasskeyMetadata> {
  const name = normalizePasskeyName(input.name);
  if ((await countPasskeys(env, accountId)) >= MAX_PASSKEYS) {
    throw new APIError(`最多注册 ${MAX_PASSKEYS} 个 Passkey。`, 409);
  }
  const challenge = await consumeChallenge(env, accountId, input.challengeId, 'register', now);
  if (!challenge) throw new APIError('注册请求已过期，请重新开始。', 400);
  let verified;
  try {
    verified = await verifyRegistration({
      credential: input.credential, expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId,
    });
  } catch {
    throw new APIError('Passkey 注册验证失败，请重试。', 400);
  }
  try {
    await insertPasskey(env, {
      id: verified.credentialId, accountId, publicKey: verified.publicKey, alg: verified.alg, counter: verified.counter,
      name, ...(verified.transports ? { transports: verified.transports } : {}), createdAt: now,
    });
  } catch {
    throw new APIError('该 Passkey 已注册或暂时无法保存，请重试。', 409);
  }
  const payload = (await readSecurityPayload(env, accountId)) ?? { failedAttempts: 0, lockedUntil: 0 };
  payload.passkeyMfa = true;
  ensureEpoch(payload);
  await writeSecurityPayload(env, accountId, payload, now);
  await recordAudit(env, accountId, 'security.passkey.add', 'security', verified.credentialId, source);
  return { id: verified.credentialId, name, createdAt: now, lastUsedAt: null };
}

export async function removePasskey(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, id: string,
  now = Date.now(), source?: string | null,
): Promise<{ ok: true; remaining: number }> {
  if (!PASSKEY_ID_PATTERN.test(id)) throw new APIError('Passkey 标识无效。', 400);
  if (!(await deletePasskey(env, accountId, id))) throw new APIError('Passkey 不存在。', 404);
  const remaining = await countPasskeys(env, accountId);
  const payload = await readSecurityPayload(env, accountId);
  if (remaining === 0 && payload) {
    if (payload.otpSecret) {
      await writeSecurityPayload(env, accountId, {
        ...payload, passkeyMfa: false, otpEpoch: crypto.randomUUID(), failedAttempts: 0, lockedUntil: 0,
      }, now);
    } else {
      await deleteSecurityPayload(env, accountId);
      await clearRecoveryCodes(env, accountId);
    }
  }
  await recordAudit(env, accountId, 'security.passkey.remove', 'security', id, source);
  return { ok: true, remaining };
}

export async function generateRecoveryCodesForAccount(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, now = Date.now(),
  source?: string | null,
): Promise<{ codes: string[]; remaining: number }> {
  const payload = await readSecurityPayload(env, accountId);
  if (!mfaEnabled(payload)) throw new APIError('请先启用 TOTP 或注册 Passkey。', 409);
  const codes = await replaceRecoveryCodes(env, accountId, now);
  await recordAudit(env, accountId, 'security.recovery.generate', 'security', 'recovery', source);
  return { codes, remaining: codes.length };
}

export async function createLoginMfaChallenge(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, rpId: string, now = Date.now(),
): Promise<{
  methods: { passkey: boolean; totp: boolean; recovery: boolean };
  challengeId?: string;
  publicKey?: Record<string, unknown>;
}> {
  const payload = await readSecurityPayload(env, accountId);
  if (payload) assertNotLocked(payload, now);
  const passkeys = await listPasskeys(env, accountId);
  let recovery = false;
  try { recovery = await hasUnusedRecoveryCodes(env, accountId); } catch { recovery = false; }
  const methods = { passkey: passkeys.length > 0, totp: Boolean(payload?.otpSecret), recovery };
  if (!passkeys.length) return { methods };
  const challenge = await createChallenge(env, accountId, 'login', now);
  return {
    methods,
    challengeId: challenge.id,
    publicKey: {
      challenge: challenge.challenge,
      rpId,
      allowCredentials: passkeys.map((passkey) => ({
        id: passkey.id, type: 'public-key', ...(passkey.transports.length ? { transports: passkey.transports } : {}),
      })),
      timeout: CHALLENGE_TTL_MS,
      userVerification: 'required',
    },
  };
}

export async function verifyLoginTotp(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, code: string, now = Date.now(),
): Promise<void> {
  const payload = await readSecurityPayload(env, accountId);
  if (!payload?.otpSecret) throw new APIError('尚未启用 TOTP 验证。', 400);
  let step: number;
  try {
    step = await verifyOtpOrRecordFailure(env, accountId, payload, code, now);
  } catch (error) {
    if (error instanceof APIError && error.status === 400) throw new APIError(error.message, 401, error.code);
    throw error;
  }
  payload.lastUsedStep = step;
  resetFailures(payload);
  await writeSecurityPayload(env, accountId, payload, now);
}

export async function verifyLoginRecoveryCode(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, recoveryCode: string,
  now = Date.now(), source?: string | null,
): Promise<void> {
  const payload = await readSecurityPayload(env, accountId);
  if (!mfaEnabled(payload)) throw new APIError('尚未启用二次验证。', 409);
  const current = payload!;
  assertNotLocked(current, now);
  const consumed = await consumeRecoveryCode(env, accountId, recoveryCode, now);
  if (!consumed) {
    const locked = await recordMfaFailure(env, accountId, current, now);
    if (locked) throw new APIError('验证尝试次数过多，请 5 分钟后再试。', 429);
    throw new APIError('恢复码无效或已使用。', 401);
  }
  await recordAudit(env, accountId, 'security.recovery.use', 'security', 'recovery', source);
  resetFailures(current);
  ensureEpoch(current);
  await writeSecurityPayload(env, accountId, current, now);
}

export async function verifyLoginPasskey(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>, accountId: string, challengeId: unknown, credential: unknown,
  origin: string, rpId: string, now = Date.now(),
): Promise<void> {
  const payload = (await readSecurityPayload(env, accountId)) ?? { passkeyMfa: true, failedAttempts: 0, lockedUntil: 0 };
  assertNotLocked(payload, now);
  const challenge = await consumeChallenge(env, accountId, challengeId, 'login', now);
  if (!challenge) throw new APIError('验证请求已过期，请重新获取。', 400);
  let passkeyId: string | null = null;
  try { passkeyId = assertionCredentialId(credential); } catch { passkeyId = null; }
  const passkey = passkeyId ? await getPasskey(env, accountId, passkeyId) : null;
  try {
    if (!passkey) throw new Error('Passkey not found');
    const verified = await verifyAuthentication({
      credential, expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId,
      credentialId: passkey.id, publicKey: passkey.publicKey, alg: passkey.alg, counter: passkey.counter,
    });
    if (!(await updatePasskeyCounter(env, accountId, passkey.id, passkey.counter, verified.counter, now))) {
      throw new Error('Passkey counter conflict');
    }
  } catch {
    const locked = await recordMfaFailure(env, accountId, payload, now);
    if (locked) throw new APIError('验证尝试次数过多，请 5 分钟后再试。', 429);
    throw new APIError('Passkey 验证失败，请重试。', 401);
  }
  payload.passkeyMfa = true;
  ensureEpoch(payload);
  resetFailures(payload);
  await writeSecurityPayload(env, accountId, payload, now);
}

/** 未启用 TOTP / Passkey 时不拦截；启用后敏感操作必须携带有效的短期二次验证令牌。 */
export async function requireStepUp(
  request: Request, env: StepUpAuthEnv, accountId: string,
): Promise<void> {
  const payload = await readSecurityPayload(env, accountId);
  if (!mfaEnabled(payload)) return;
  const sid = requestStepUpSid(request, env);
  const token = request.headers.get('X-Step-Up-Token');
  const claims = token ? await verifyStepUpToken(env, accountId, token, payload!.otpEpoch, sid) : null;
  if (!claims) {
    throw new APIError('此操作需要二次验证码。', 403, 'step_up_required');
  }
  // 记录单次使用：同一令牌第二次使用即拒绝。
  await consumeStepUpJti(env, accountId, claims);
}

/**
 * TOTP 注册/替换的 step-up 门槛：
 * - 账号完全没有 MFA 因子时允许首次注册（自举），否则用户名下的新 TOTP 无法启用；
 * - 已启用 Passkey 或将来其它 MFA 因子时，必须携带有效的 step-up 令牌（支持 TOTP/Passkey/恢复码），
 *   防止被盗会话在原有因子之外加装攻击者的 TOTP 并绕过原因子；
 * - 已有 TOTP 时交给 enableOtp 按既有语义返回 409（要求先关闭再重设），不改变既有错误行为。
 * disableOtp 已要求当前 TOTP 验证码；关闭后若仍有其它因子，再次启用仍会经过本门槛。
 */
export async function assertOtpEnrollStepUp(
  request: Request, env: StepUpAuthEnv, accountId: string,
): Promise<void> {
  const payload = await readSecurityPayload(env, accountId);
  if (!mfaEnabled(payload) || payload?.otpSecret) return;
  await requireStepUp(request, env, accountId);
}

function requestOrigin(request: Request, env: Pick<Env, 'APP_ORIGIN'>): string {
  const configured = env.APP_ORIGIN?.trim();
  if (configured) {
    try { return new URL(configured).origin; } catch { /* 回退到请求来源。 */ }
  }
  return new URL(request.url).origin;
}

export async function securityRoute(
  request: Request, env: Env, accountId: string, pathname: string, source?: string | null,
): Promise<Response> {
  const auditSource = source ?? requestAuditSource(env);
  const now = Date.now();
  const origin = requestOrigin(request, env);
  const rpId = new URL(origin).hostname;
  if (pathname === '/api/security/push' || pathname.startsWith('/api/security/push/')) {
    return pushSecurityRoute(request, env, accountId, pathname, auditSource, now);
  }
  if (pathname === '/api/security/otp') {
    if (request.method !== 'GET') throw new APIError('不支持的请求方法。', 405);
    if (new URL(request.url).searchParams.get('full') === '1') return json(await securityOverview(env, accountId));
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
    await assertOtpEnrollStepUp(request, env, accountId);
    return json(await enableOtp(env, accountId, body.secret, body.code.trim(), now, auditSource));
  }
  if (pathname === '/api/security/otp/disable') {
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    const body = await readJSON(request, 1024);
    if (typeof body.code !== 'string') throw new APIError('请输入当前验证码。', 400);
    return json(await disableOtp(env, accountId, body.code.trim(), now, auditSource));
  }
  if (pathname === '/api/security/passkeys') {
    if (request.method === 'GET') return json({ passkeys: await listPasskeyMetadata(env, accountId) });
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    const body = await readJSON(request, 32 * 1024);
    if (typeof body.challengeId !== 'string' || typeof body.name !== 'string' || !body.credential || typeof body.credential !== 'object') {
      throw new APIError('请提供 Passkey 名称与注册响应。', 400);
    }
    await requireStepUp(request, env, accountId);
    return json({
      passkey: await registerPasskey(
        env, accountId, { name: body.name, challengeId: body.challengeId, credential: body.credential },
        origin, rpId, now, auditSource,
      ),
    });
  }
  if (pathname === '/api/security/passkeys/options') {
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    const body = await readJSON(request, 1024);
    if (Object.keys(body).length) throw new APIError('生成 Passkey 注册选项的请求必须为空对象。', 400);
    return json(await createPasskeyRegistrationOptions(env, accountId, rpId, now));
  }
  if (pathname.startsWith('/api/security/passkeys/')) {
    if (request.method !== 'DELETE') throw new APIError('不支持的请求方法。', 405);
    let id: string;
    try { id = decodeURIComponent(pathname.slice('/api/security/passkeys/'.length)); }
    catch { throw new APIError('Passkey 标识无效。', 400); }
    await requireStepUp(request, env, accountId);
    return json(await removePasskey(env, accountId, id, now, auditSource));
  }
  if (pathname === '/api/security/recovery-codes') {
    if (request.method !== 'GET') throw new APIError('不支持的请求方法。', 405);
    return json(await recoveryCodeStatus(env, accountId));
  }
  if (pathname === '/api/security/recovery-codes/generate') {
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    const body = await readJSON(request, 1024);
    if (Object.keys(body).length) throw new APIError('生成恢复码的请求必须为空对象。', 400);
    await requireStepUp(request, env, accountId);
    return json(await generateRecoveryCodesForAccount(env, accountId, now, auditSource));
  }
  if (pathname === '/api/security/step-up/passkey/options') {
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    const body = await readJSON(request, 1024);
    if (Object.keys(body).length) throw new APIError('生成 step-up 选项的请求必须为空对象。', 400);
    return json(await createStepUpPasskeyOptions(env, accountId, rpId, now));
  }
  if (pathname === '/api/security/step-up') {
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    const body = await readJSON(request, 4096);
    const sid = requestStepUpSid(request, env);
    if (typeof body.recoveryCode === 'string') {
      return json(await issueStepUpTokenWithRecoveryCode(env, accountId, body.recoveryCode.trim(), now, sid, auditSource));
    }
    if (typeof body.challengeId === 'string' || (body.credential && typeof body.credential === 'object')) {
      if (typeof body.challengeId !== 'string' || !body.credential || typeof body.credential !== 'object') {
        throw new APIError('Passkey 验证请求无效。', 400);
      }
      return json(await issueStepUpTokenWithPasskey(
        env, accountId, body.challengeId, body.credential, origin, rpId, now, sid,
      ));
    }
    if (typeof body.code !== 'string') throw new APIError('请输入验证码。', 400);
    return json(await issueStepUpToken(env, accountId, body.code.trim(), now, sid));
  }
  throw new APIError('接口不存在。', 404);
}
