import { base64url } from 'jose';
import type { Env } from '../types.ts';
import { CHALLENGE_TTL_MS } from './webauthn.ts';

export type ChallengePurpose = 'register' | 'login' | 'step-up';

export interface StoredPasskey {
  id: string;
  accountId: string;
  publicKey: string;
  alg: number;
  counter: number;
  name: string;
  transports: string[];
  createdAt: number;
  lastUsedAt: number | null;
}

interface PasskeyRow {
  id: string;
  account_id: string;
  public_key: string;
  alg: number;
  counter: number;
  name: string;
  transports: string | null;
  created_at: number;
  last_used_at: number | null;
}

function parseTransports(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function passkeyFromRow(row: PasskeyRow): StoredPasskey {
  return {
    id: row.id,
    accountId: row.account_id,
    publicKey: row.public_key,
    alg: Number(row.alg),
    counter: Number(row.counter),
    name: row.name,
    transports: parseTransports(row.transports),
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at),
  };
}

const PASSKEY_COLUMNS = 'id, account_id, public_key, alg, counter, name, transports, created_at, last_used_at';

export async function listPasskeys(env: Pick<Env, 'DB'>, accountId: string): Promise<StoredPasskey[]> {
  const result = await env.DB.prepare(
    `SELECT ${PASSKEY_COLUMNS} FROM webauthn_credentials WHERE account_id = ? ORDER BY created_at ASC, id ASC`,
  ).bind(accountId).all<PasskeyRow>();
  return (result.results ?? []).map(passkeyFromRow);
}

export async function getPasskey(env: Pick<Env, 'DB'>, accountId: string, id: string): Promise<StoredPasskey | null> {
  const row = await env.DB.prepare(
    `SELECT ${PASSKEY_COLUMNS} FROM webauthn_credentials WHERE id = ? AND account_id = ?`,
  ).bind(id, accountId).first<PasskeyRow>();
  return row ? passkeyFromRow(row) : null;
}

export async function countPasskeys(env: Pick<Env, 'DB'>, accountId: string): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS count FROM webauthn_credentials WHERE account_id = ?',
  ).bind(accountId).first<{ count?: number }>();
  const count = Number(row?.count ?? 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

/** 登录是否需要二次验证：注册过 Passkey 的账号启用登录二次因子。查询失败时回退原有登录流程。 */
export async function passkeyLoginRequired(env: Pick<Env, 'DB'>, accountId: string): Promise<boolean> {
  try {
    return (await countPasskeys(env, accountId)) > 0;
  } catch {
    return false;
  }
}

export async function insertPasskey(
  env: Pick<Env, 'DB'>,
  input: {
    id: string; accountId: string; publicKey: string; alg: number; counter: number;
    name: string; transports?: string[]; createdAt: number;
  },
): Promise<StoredPasskey> {
  await env.DB.prepare(
    `INSERT INTO webauthn_credentials
       (id, account_id, public_key, alg, counter, name, transports, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).bind(
    input.id, input.accountId, input.publicKey, input.alg, input.counter, input.name,
    input.transports?.length ? JSON.stringify(input.transports) : null, input.createdAt,
  ).run();
  return {
    id: input.id, accountId: input.accountId, publicKey: input.publicKey, alg: input.alg,
    counter: input.counter, name: input.name, transports: input.transports ?? [],
    createdAt: input.createdAt, lastUsedAt: null,
  };
}

/** 乐观更新计数器：仅当数据库中的 counter 仍等于期望值时写入，避免并发重放。 */
export async function updatePasskeyCounter(
  env: Pick<Env, 'DB'>, accountId: string, id: string, expectedCounter: number, newCounter: number, now = Date.now(),
): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE webauthn_credentials SET counter = ?, last_used_at = ?
     WHERE id = ? AND account_id = ? AND counter = ?`,
  ).bind(newCounter, now, id, accountId, expectedCounter).run();
  return result.meta.changes === 1;
}

export async function deletePasskey(env: Pick<Env, 'DB'>, accountId: string, id: string): Promise<boolean> {
  const result = await env.DB.prepare(
    'DELETE FROM webauthn_credentials WHERE id = ? AND account_id = ?',
  ).bind(id, accountId).run();
  return result.meta.changes === 1;
}

export async function createChallenge(
  env: Pick<Env, 'DB'>, accountId: string, purpose: ChallengePurpose, now = Date.now(),
): Promise<{ id: string; challenge: string; expiresAt: number }> {
  const challenge = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const id = crypto.randomUUID();
  const expiresAt = now + CHALLENGE_TTL_MS;
  try {
    await env.DB.prepare('DELETE FROM webauthn_challenges WHERE expires_at <= ?').bind(now).run();
  } catch {
    // 清理失败不影响新 challenge 创建。
  }
  await env.DB.prepare(
    'INSERT INTO webauthn_challenges (id, account_id, challenge, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(id, accountId, challenge, purpose, expiresAt, now).run();
  return { id, challenge, expiresAt };
}

/** 单次消费 challenge：校验账号、用途与有效期后原子删除，任何失败都返回 null。 */
export async function consumeChallenge(
  env: Pick<Env, 'DB'>, accountId: string, id: unknown, purpose: ChallengePurpose, now = Date.now(),
): Promise<string | null> {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(id)) return null;
  const row = await env.DB.prepare(
    'SELECT challenge, account_id, purpose, expires_at FROM webauthn_challenges WHERE id = ?',
  ).bind(id).first<{ challenge: string; account_id: string; purpose: string; expires_at: number }>();
  if (!row) return null;
  const claimed = await env.DB.prepare(
    'DELETE FROM webauthn_challenges WHERE id = ? AND account_id = ?',
  ).bind(id, accountId).run();
  if (claimed.meta.changes !== 1) return null;
  if (row.account_id !== accountId || row.purpose !== purpose || Number(row.expires_at) <= now) return null;
  if (typeof row.challenge !== 'string' || row.challenge.length === 0) return null;
  return row.challenge;
}
