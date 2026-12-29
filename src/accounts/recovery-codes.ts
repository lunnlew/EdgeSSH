import { base64url } from 'jose';
import type { Env } from '../types.ts';
import { base32Encode } from './totp.ts';

/** 恢复码数量与熵：默认 10 个，每个 10 字节随机数（80 位熵，Base32 16 字符）。 */
export const RECOVERY_CODE_COUNT = 10;
const RECOVERY_CODE_BYTES = 10;
const RECOVERY_CODE_LENGTH = 16;
const RECOVERY_HASH_DOMAIN = 'edgessh:recovery-code:v1:';
const encoder = new TextEncoder();

export interface RecoveryCodeStatus {
  enabled: boolean;
  total: number;
  remaining: number;
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  if (!Number.isInteger(count) || count < 1 || count > 50) throw new Error('恢复码数量无效。');
  const codes = new Set<string>();
  while (codes.size < count) {
    const bytes = crypto.getRandomValues(new Uint8Array(RECOVERY_CODE_BYTES));
    const raw = base32Encode(bytes);
    codes.add(raw.match(/.{4}/g)!.join('-'));
  }
  return [...codes];
}

export function normalizeRecoveryCode(code: string): string {
  return code.trim().replace(/[\s-]/g, '').toUpperCase();
}

export function isValidRecoveryCodeFormat(code: string): boolean {
  return new RegExp(`^[A-Z2-7]{${RECOVERY_CODE_LENGTH}}$`).test(normalizeRecoveryCode(code));
}

export async function hashRecoveryCode(code: string): Promise<string> {
  const normalized = normalizeRecoveryCode(code);
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`${RECOVERY_HASH_DOMAIN}${normalized}`));
  return base64url.encode(new Uint8Array(digest));
}

export async function recoveryCodeStatus(env: Pick<Env, 'DB'>, accountId: string): Promise<RecoveryCodeStatus> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
       COALESCE(SUM(CASE WHEN used_at IS NULL THEN 1 ELSE 0 END), 0) AS remaining
     FROM recovery_codes WHERE account_id = ?`,
  ).bind(accountId).first<{ total?: number; remaining?: number }>();
  const total = Number(row?.total ?? 0);
  const remaining = Number(row?.remaining ?? 0);
  return { enabled: total > 0, total, remaining };
}

/** 生成并替换账号的全部恢复码；旧码立即作废。明文只在此返回值中出现一次。 */
export async function replaceRecoveryCodes(
  env: Pick<Env, 'DB'>, accountId: string, now = Date.now(), count = RECOVERY_CODE_COUNT,
): Promise<string[]> {
  const codes = generateRecoveryCodes(count);
  const hashes = await Promise.all(codes.map((code) => hashRecoveryCode(code)));
  await env.DB.prepare('DELETE FROM recovery_codes WHERE account_id = ?').bind(accountId).run();
  for (let index = 0; index < codes.length; index++) {
    await env.DB.prepare(
      'INSERT INTO recovery_codes (id, account_id, code_hash, created_at, used_at) VALUES (?, ?, ?, ?, NULL)',
    ).bind(crypto.randomUUID(), accountId, hashes[index], now).run();
  }
  return codes;
}

/** 单次使用：仅当摘要匹配且尚未使用时原子写入 used_at，成功返回 true。 */
export async function consumeRecoveryCode(
  env: Pick<Env, 'DB'>, accountId: string, code: string, now = Date.now(),
): Promise<boolean> {
  if (typeof code !== 'string' || !isValidRecoveryCodeFormat(code)) return false;
  const hash = await hashRecoveryCode(code);
  const result = await env.DB.prepare(
    'UPDATE recovery_codes SET used_at = ? WHERE account_id = ? AND code_hash = ? AND used_at IS NULL',
  ).bind(now, accountId, hash).run();
  return result.meta.changes === 1;
}

export async function clearRecoveryCodes(env: Pick<Env, 'DB'>, accountId: string): Promise<void> {
  await env.DB.prepare('DELETE FROM recovery_codes WHERE account_id = ?').bind(accountId).run();
}

export async function hasUnusedRecoveryCodes(env: Pick<Env, 'DB'>, accountId: string): Promise<boolean> {
  return (await recoveryCodeStatus(env, accountId)).remaining > 0;
}
