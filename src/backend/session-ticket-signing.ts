import { decodeProtectedHeader, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import type { SessionSigningKeyEnv } from '../accounts/crypto';
import { activeSessionSigningKey, resolveSessionSigningKey } from '../accounts/crypto';
import { isCliTokenId } from '../accounts/cli-tokens';
import { isSessionJti } from '../accounts/sessions';
import {
  isSessionMode, isValidSessionTargetBinding,
  type SessionMode, type SessionTargetBinding,
} from './session-target';

/**
 * 无状态会话票据（S17）：
 *  - 独立 HKDF 用途域 `session-ticket:v1`，与 Cookie (`github-oauth-cookie`)、
 *    step-up (`step-up-token`) 等签名用途派生的密钥互不复用；
 *  - 复用 S5 的会话签名密钥环与 `kid` 轮换（jose HS256）；
 *  - 载荷包含 DO 会话 id、账户、客户端 IP 哈希、可选主机/模式/目标绑定、jti、
 *    cliTokenId、serverResolved、唯一票据 id (`tid`) 与签发/过期时间；
 *  - 60 秒短 TTL；一次性由 DO storage 的 tid 已用标记保证（见 durable-object.ts）。
 */
export const SESSION_TICKET_SIGNING_INFO = 'session-ticket:v1';
export const SESSION_TICKET_ISSUER = 'edgessh';
export const SESSION_TICKET_AUDIENCE = 'edgessh:session-ticket:v1';
export const SESSION_TICKET_VERSION = 1;
export const SESSION_TICKET_TTL_MS = 60_000;

const TICKET_TTL_SECONDS = Math.round(SESSION_TICKET_TTL_MS / 1000);
const MAX_TICKET_LENGTH = 8192;
const MAX_ACCOUNT_ID_LENGTH = 256;
const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const TICKET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IP_HASH_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();

export interface SessionTicketInput {
  sessionId: string;
  accountId: string;
  clientIp: string;
  hostId?: string;
  mode?: SessionMode;
  binding?: SessionTargetBinding;
  sessionJti?: string | null;
  cliTokenId?: string;
  serverResolved?: boolean;
  authRevision?: number;
}

export interface VerifiedSessionTicket {
  version: 1;
  ticketId: string;
  sessionId: string;
  accountId: string;
  clientIpHash: string;
  hostId?: string;
  mode?: SessionMode;
  binding?: SessionTargetBinding;
  jti?: string;
  cliTokenId?: string;
  serverResolved?: boolean;
  authRevision?: number;
  issuedAt: number;
  expiresAt: number;
  kid: string;
}

export interface VerifySessionTicketOptions {
  /** 期望的 DO 会话 id；不一致时拒绝。 */
  sessionId?: string;
  /** 当前请求的归一化客户端地址；按签发时同一规则归一化后比对哈希。 */
  clientIp?: string;
  now?: number;
}

export async function sessionTicketClientIpHash(clientIp: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest(
    'SHA-256', encoder.encode(`edgessh:session-ticket:v1:ip:${clientIp.toLowerCase()}`),
  ));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function normalizedOptionalHostId(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !HOST_ID_PATTERN.test(value)) return null;
  return value.toLowerCase();
}

export async function signSessionTicket(
  env: SessionSigningKeyEnv, input: SessionTicketInput, now = Date.now(),
): Promise<{ ticket: string; expiresAt: number; ticketId: string }> {
  if (typeof input.sessionId !== 'string' || input.sessionId.length === 0 || input.sessionId.length > 128) {
    throw new Error('Invalid session identifier');
  }
  if (typeof input.accountId !== 'string' || input.accountId.length === 0 || input.accountId.length > MAX_ACCOUNT_ID_LENGTH) {
    throw new Error('Invalid account identifier');
  }
  if (typeof input.clientIp !== 'string' || input.clientIp.length === 0 || input.clientIp.length > 128) {
    throw new Error('Invalid client address');
  }
  const hostId = normalizedOptionalHostId(input.hostId);
  if (hostId === null) throw new Error('Invalid host identifier');
  if (input.mode !== undefined && !isSessionMode(input.mode)) throw new Error('Invalid session mode');
  if (input.binding !== undefined && !isValidSessionTargetBinding(input.binding)) throw new Error('Invalid session binding');
  if ((input.mode === undefined) !== (input.binding === undefined)) throw new Error('Invalid session scope');
  if (input.serverResolved && (!hostId || !input.mode || !input.binding)) throw new Error('Invalid session scope');
  const sessionJti = input.sessionJti ?? undefined;
  if (sessionJti !== undefined && !isSessionJti(sessionJti)) throw new Error('Invalid session jti');
  let cliTokenId: string | undefined;
  if (input.cliTokenId !== undefined) {
    if (!isCliTokenId(input.cliTokenId)) throw new Error('Invalid CLI token identifier');
    cliTokenId = input.cliTokenId.toLowerCase();
  }
  if (input.authRevision !== undefined
    && (!Number.isInteger(input.authRevision) || input.authRevision < 0 || !Number.isSafeInteger(input.authRevision))) {
    throw new Error('Invalid auth revision');
  }

  const issuedAt = Math.floor(now / 1000);
  const expiresAt = (issuedAt + TICKET_TTL_SECONDS) * 1000;
  const ticketId = crypto.randomUUID();
  const claims: JWTPayload = {
    ver: SESSION_TICKET_VERSION,
    tid: ticketId,
    did: input.sessionId,
    accountId: input.accountId,
    iph: await sessionTicketClientIpHash(input.clientIp),
    ...(hostId ? { hostId } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.binding ? { binding: input.binding } : {}),
    ...(sessionJti ? { jti: sessionJti } : {}),
    ...(cliTokenId ? { cliTokenId } : {}),
    ...(input.serverResolved ? { serverResolved: true } : {}),
    ...(input.authRevision !== undefined ? { rev: input.authRevision } : {}),
  };
  const { kid, key } = await activeSessionSigningKey(env, SESSION_TICKET_SIGNING_INFO);
  const ticket = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', kid })
    .setIssuer(SESSION_TICKET_ISSUER)
    .setAudience(SESSION_TICKET_AUDIENCE)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + TICKET_TTL_SECONDS)
    .sign(key);
  return { ticket, expiresAt, ticketId };
}

export async function verifySessionTicket(
  env: SessionSigningKeyEnv, ticket: string, options: VerifySessionTicketOptions = {},
): Promise<VerifiedSessionTicket | null> {
  if (typeof ticket !== 'string' || ticket.length < 32 || ticket.length > MAX_TICKET_LENGTH) return null;
  let kid: unknown;
  try {
    const header = decodeProtectedHeader(ticket);
    if (header.alg !== 'HS256') return null;
    kid = header.kid;
  } catch {
    return null;
  }
  // 新格式票据始终携带 kid；缺失时拒绝，不回落旧 ENCRYPTION_KEY 派生路径。
  if (typeof kid !== 'string' || kid.length === 0) return null;
  let key: CryptoKey | null;
  try {
    key = await resolveSessionSigningKey(env, SESSION_TICKET_SIGNING_INFO, kid);
  } catch {
    return null;
  }
  if (!key) return null;
  const now = options.now ?? Date.now();
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(ticket, key, {
      issuer: SESSION_TICKET_ISSUER,
      audience: SESSION_TICKET_AUDIENCE,
      algorithms: ['HS256'],
      requiredClaims: ['exp', 'iat', 'ver', 'tid', 'did', 'accountId', 'iph'],
      currentDate: new Date(now),
    }));
  } catch {
    return null;
  }
  if (payload.ver !== SESSION_TICKET_VERSION) return null;
  if (typeof payload.tid !== 'string' || !TICKET_ID_PATTERN.test(payload.tid)) return null;
  if (typeof payload.did !== 'string' || payload.did.length === 0 || payload.did.length > 128) return null;
  if (options.sessionId !== undefined && payload.did !== options.sessionId) return null;
  if (typeof payload.accountId !== 'string' || payload.accountId.length === 0
    || payload.accountId.length > MAX_ACCOUNT_ID_LENGTH) return null;
  if (typeof payload.iph !== 'string' || !IP_HASH_PATTERN.test(payload.iph)) return null;
  if (options.clientIp !== undefined) {
    let expectedHash: string;
    try {
      expectedHash = await sessionTicketClientIpHash(options.clientIp);
    } catch {
      return null;
    }
    if (payload.iph !== expectedHash) return null;
  }
  if (typeof payload.iat !== 'number' || typeof payload.exp !== 'number'
    || !Number.isInteger(payload.iat) || !Number.isInteger(payload.exp)) return null;
  const lifetime = payload.exp - payload.iat;
  if (lifetime < 1 || lifetime > TICKET_TTL_SECONDS + 5) return null;

  const hostId = normalizedOptionalHostId(payload.hostId);
  if (hostId === null) return null;
  let mode: SessionMode | undefined;
  if (payload.mode !== undefined) {
    if (!isSessionMode(payload.mode)) return null;
    mode = payload.mode;
  }
  let binding: SessionTargetBinding | undefined;
  if (payload.binding !== undefined) {
    if (!isValidSessionTargetBinding(payload.binding)) return null;
    binding = payload.binding;
  }
  if ((mode === undefined) !== (binding === undefined)) return null;
  let jti: string | undefined;
  if (payload.jti !== undefined) {
    if (!isSessionJti(payload.jti)) return null;
    jti = payload.jti;
  }
  let cliTokenId: string | undefined;
  if (payload.cliTokenId !== undefined) {
    if (!isCliTokenId(payload.cliTokenId)) return null;
    cliTokenId = payload.cliTokenId.toLowerCase();
  }
  if (payload.serverResolved !== undefined && typeof payload.serverResolved !== 'boolean') return null;
  if (payload.serverResolved === true && (!hostId || !mode || !binding)) return null;
  let authRevision: number | undefined;
  if (payload.rev !== undefined) {
    if (typeof payload.rev !== 'number' || !Number.isInteger(payload.rev) || payload.rev < 0
      || !Number.isSafeInteger(payload.rev)) return null;
    authRevision = payload.rev;
  }

  return {
    version: SESSION_TICKET_VERSION,
    ticketId: payload.tid,
    sessionId: payload.did,
    accountId: payload.accountId,
    clientIpHash: payload.iph,
    ...(hostId ? { hostId } : {}),
    ...(mode ? { mode } : {}),
    ...(binding ? { binding } : {}),
    ...(jti ? { jti } : {}),
    ...(cliTokenId ? { cliTokenId } : {}),
    ...(payload.serverResolved === true ? { serverResolved: true } : {}),
    ...(authRevision !== undefined ? { authRevision } : {}),
    issuedAt: payload.iat,
    expiresAt: payload.exp * 1000,
    kid,
  };
}
