import { parseSSHCertificate } from './certificate.ts';

/**
 * OpenSSH 用户证书有效期解析与临期判定。
 * 复用 Worker 侧 SSHAuth 也在使用的 parseSSHCertificate，保持证书结构与有效期语义一致；
 * 这里只做展示提示，不改变连接/认证时的证书校验。
 */
export const CERTIFICATE_EXPIRY_WARNING_DAYS = 30;
export const CERTIFICATE_EXPIRY_WARNING_MS = CERTIFICATE_EXPIRY_WARNING_DAYS * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const UINT64_MAX = 0xffffffffffffffffn;
// 超过约 100 年的有效期（含 OpenSSH 的 forever 标记）不做天数换算，避免数值溢出。
const MAX_REPORTED_DAYS = 36_500;

export type CertificateValidityState = 'valid' | 'expiring' | 'expired' | 'not-yet-valid' | 'invalid';

export interface CertificateValidityInfo {
  state: CertificateValidityState;
  validAfterMs?: number;
  validBeforeMs?: number;
  /** 剩余天数（向上取整）；已过期时为 0；forever/超长有效期时不提供。 */
  daysRemaining?: number;
  keyId?: string;
  validPrincipals?: string[];
  error?: string;
}

export interface CertificateValidityWindow {
  state: CertificateValidityState;
  validAfterMs?: number;
  validBeforeMs?: number;
  /** 剩余天数（向上取整）；已过期时为 0；forever/超长有效期时不提供。 */
  daysRemaining?: number;
}

function toSafeMillis(seconds: bigint): number | undefined {
  if (seconds < 0n || seconds >= (1n << 64n)) return undefined;
  const millis = Number(seconds) * 1000;
  return Number.isFinite(millis) && millis <= Number.MAX_SAFE_INTEGER ? millis : undefined;
}

/** 解析主机证书表或观测数据中的 64 位秒数字符串；越界或格式非法返回 undefined。 */
export function parseCertificateSeconds(value: string | number | null | undefined): bigint | undefined {
  let text: string | undefined;
  if (typeof value === 'string') text = value.trim();
  else if (typeof value === 'number' && Number.isFinite(value)) text = String(Math.floor(value));
  if (text === undefined || !/^\d{1,20}$/.test(text)) return undefined;
  const parsed: bigint = BigInt(text);
  if (parsed > UINT64_MAX) return undefined;
  return parsed;
}

/** 通用有效期窗口判定：用户证书与主机证书观测共用同一临期/过期语义。 */
export function inspectCertificateValidityWindow(
  validAfter: bigint,
  validBefore: bigint,
  nowMs: number = Date.now(),
  warningMs: number = CERTIFICATE_EXPIRY_WARNING_MS,
): CertificateValidityWindow {
  const nowSec = BigInt(Math.floor(nowMs / 1000));
  const warningSeconds = BigInt(Math.max(0, Math.floor(warningMs / 1000)));
  const before = validBefore;
  const after = validAfter;
  const forever = before === UINT64_MAX;
  let state: CertificateValidityState;
  if (nowSec < after) state = 'not-yet-valid';
  else if (!forever && nowSec >= before) state = 'expired';
  else if (!forever && before - nowSec <= warningSeconds) state = 'expiring';
  else state = 'valid';

  let daysRemaining: number | undefined;
  if (!forever && before > nowSec) {
    const remainingSeconds = before - nowSec;
    if (remainingSeconds <= BigInt(MAX_REPORTED_DAYS) * 86_400n) {
      daysRemaining = Math.ceil((Number(remainingSeconds) * 1000) / DAY_MS);
    }
  } else if (!forever && state === 'expired') {
    daysRemaining = 0;
  }

  const validAfterMs = toSafeMillis(after);
  const validBeforeMs = forever ? undefined : toSafeMillis(before);
  return {
    state,
    ...(validAfterMs !== undefined ? { validAfterMs } : {}),
    ...(validBeforeMs !== undefined ? { validBeforeMs } : {}),
    ...(daysRemaining !== undefined ? { daysRemaining } : {}),
  };
}

export function inspectCertificate(
  certificate: string | undefined | null,
  nowMs: number = Date.now(),
  warningMs: number = CERTIFICATE_EXPIRY_WARNING_MS,
): CertificateValidityInfo | undefined {
  const trimmed = certificate?.trim();
  if (!trimmed) return undefined;
  let parsed: ReturnType<typeof parseSSHCertificate>;
  try {
    parsed = parseSSHCertificate(trimmed);
  } catch (error) {
    return { state: 'invalid', error: error instanceof Error ? error.message : 'Invalid certificate' };
  }
  return {
    ...inspectCertificateValidityWindow(parsed.validAfter, parsed.validBefore, nowMs, warningMs),
    keyId: parsed.keyId,
    validPrincipals: parsed.validPrincipals,
  };
}
