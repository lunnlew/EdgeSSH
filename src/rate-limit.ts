import type { Env } from './types.ts';
import { corsResponse, jsonError } from './http-security.ts';
import { logObservabilityEvent } from './observability/log.ts';

export type RateLimitDimension = 'ip' | 'account';

export interface RateLimitRule {
  readonly name: string;
  readonly limit: number;
  readonly windowMs: number;
}

/** 受保护入口的默认限流策略：集中配置，便于审阅与调整。 */
export const RATE_LIMIT_RULES = {
  auth: { name: 'auth', limit: 20, windowMs: 5 * 60_000 },
  cliAuth: { name: 'cli-auth', limit: 10, windowMs: 5 * 60_000 },
  session: { name: 'session', limit: 60, windowMs: 60_000 },
  wsUpgrade: { name: 'ws-upgrade', limit: 60, windowMs: 60_000 },
  securityVerify: { name: 'security-verify', limit: 10, windowMs: 5 * 60_000 },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitRuleName = keyof typeof RATE_LIMIT_RULES;

export interface WindowSnapshot {
  windowStart: number;
  count: number;
}

export interface RateLimitCheck {
  rule: RateLimitRule;
  dimension: RateLimitDimension;
  value: string;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  count: number;
  windowStart: number;
  retryAfter: number;
}

export interface RateLimitOutcome {
  allowed: boolean;
  retryAfter: number;
}

export function windowStartFor(now: number, windowMs: number): number {
  return Math.floor(now / windowMs) * windowMs;
}

/** 固定窗口计数：同一窗口内累加，进入新窗口（或无记录）时重置为 1。 */
export function nextFixedWindow(previous: WindowSnapshot | null, now: number, windowMs: number): WindowSnapshot {
  const windowStart = windowStartFor(now, windowMs);
  if (previous && previous.windowStart >= windowStart) {
    return { windowStart: previous.windowStart, count: previous.count + 1 };
  }
  return { windowStart, count: 1 };
}

export function retryAfterSeconds(windowStart: number, windowMs: number, now: number): number {
  return Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
}

export function rateLimitKey(rule: RateLimitRule, dimension: RateLimitDimension, value: string): string {
  return `${rule.name}:${dimension}:${value}`;
}

export function rateLimitDecision(rule: RateLimitRule, count: number, windowStart: number, now: number): RateLimitDecision {
  const allowed = count <= rule.limit;
  return {
    allowed,
    limit: rule.limit,
    count,
    windowStart,
    retryAfter: allowed ? 0 : retryAfterSeconds(windowStart, rule.windowMs, now),
  };
}

/**
 * 原子 UPSERT：同一窗口累加，窗口变化时重置为 1 并更新过期时间。
 * SQLite 的 SET 表达式读取更新前的行值，因此三个分支判断的都是旧 window_start。
 */
const CONSUME_SQL = `INSERT INTO rate_limits (key, window_start, count, expires_at)
VALUES (?, ?, 1, ?)
ON CONFLICT(key) DO UPDATE SET
  count = CASE WHEN rate_limits.window_start < excluded.window_start THEN 1 ELSE rate_limits.count + 1 END,
  window_start = CASE WHEN rate_limits.window_start < excluded.window_start THEN excluded.window_start ELSE rate_limits.window_start END,
  expires_at = CASE WHEN rate_limits.window_start < excluded.window_start THEN excluded.expires_at ELSE rate_limits.expires_at END
RETURNING count, window_start`;

const CLEANUP_SQL = 'DELETE FROM rate_limits WHERE key IN (SELECT key FROM rate_limits WHERE expires_at <= ? LIMIT 100)';
const CLEANUP_INTERVAL_MS = 60_000;
let lastCleanupAt = 0;

async function maybeCleanupExpired(env: Pick<Env, 'DB'>, now: number): Promise<void> {
  // 低频、有界地清理过期行；每个 isolate 每分钟最多执行一次，失败不影响限流结果。
  if (now >= lastCleanupAt && now - lastCleanupAt < CLEANUP_INTERVAL_MS) return;
  lastCleanupAt = now;
  try {
    await env.DB.prepare(CLEANUP_SQL).bind(now).run();
  } catch { /* 清理是尽力而为 */ }
}

interface RateLimitRow {
  count: number;
  window_start: number;
}

export async function consumeRateLimit(
  env: Pick<Env, 'DB'>, rule: RateLimitRule, dimension: RateLimitDimension, value: string, now = Date.now(),
): Promise<RateLimitDecision> {
  const key = rateLimitKey(rule, dimension, value);
  const currentWindow = windowStartFor(now, rule.windowMs);
  const expiresAt = currentWindow + rule.windowMs;
  const row = await env.DB.prepare(CONSUME_SQL).bind(key, currentWindow, expiresAt).first<RateLimitRow>();
  if (!row || !Number.isFinite(row.count) || !Number.isFinite(row.window_start)) {
    throw new Error('Rate limit storage returned an invalid row');
  }
  await maybeCleanupExpired(env, now);
  return rateLimitDecision(rule, row.count, row.window_start, now);
}

/**
 * 依次检查多个维度，任一维度超限立即拒绝。
 * D1 不可用或限流状态异常时 fail-open：带外限流不应让认证与工作台整体不可用。
 */
export async function enforceRateLimits(
  env: Pick<Env, 'DB'>, checks: readonly RateLimitCheck[], now = Date.now(),
): Promise<RateLimitOutcome> {
  try {
    for (const check of checks) {
      const decision = await consumeRateLimit(env, check.rule, check.dimension, check.value, now);
      if (!decision.allowed) return { allowed: false, retryAfter: decision.retryAfter };
    }
  } catch {
    logObservabilityEvent({
      event: 'rate-limit.check_failed',
      level: 'error',
      stage: 'rate_limit',
      errorKind: 'storage',
      errorCode: 'fail_open',
      retryable: true,
    });
    return { allowed: true, retryAfter: 0 };
  }
  return { allowed: true, retryAfter: 0 };
}

export async function guardRateLimit(
  env: Pick<Env, 'DB'>, checks: readonly RateLimitCheck[],
  options: { cors?: boolean; now?: number } = {},
): Promise<Response | null> {
  if (!checks.length) return null;
  const outcome = await enforceRateLimits(env, checks, options.now);
  if (outcome.allowed) return null;
  const response = jsonError('请求过于频繁，请稍后再试。', 429, 'rate_limited');
  response.headers.set('Retry-After', String(outcome.retryAfter));
  return options.cors ? corsResponse(response) : response;
}

/** 未认证入口的 IP 限流：登录、GitHub 回调、CLI 授权与授权码兑换。 */
export function authRateLimitRule(method: string, pathname: string): RateLimitRule | null {
  if (method === 'GET' && (pathname === '/auth/login' || pathname === '/auth/callback')) return RATE_LIMIT_RULES.auth;
  if (method === 'GET' && pathname === '/cli-auth') return RATE_LIMIT_RULES.cliAuth;
  if (method === 'POST' && pathname === '/api/cli-token') return RATE_LIMIT_RULES.cliAuth;
  return null;
}

export interface ProtectedRateLimit {
  rule: RateLimitRule;
  dimensions: readonly RateLimitDimension[];
}

const UPGRADE_PATHS = new Set(['/api/ssh', '/api/sftp', '/api/processes', '/api/sftp-download']);
const SECURITY_VERIFY_PATHS = new Set(['/api/security/step-up', '/api/security/otp/enable', '/api/security/otp/disable']);

/** 需要账号建立后继续校验 account 维度的受保护入口。 */
export function protectedRateLimit(method: string, pathname: string): ProtectedRateLimit | null {
  if (method === 'POST' && pathname === '/api/session') {
    return { rule: RATE_LIMIT_RULES.session, dimensions: ['ip', 'account'] };
  }
  if (method === 'GET' && UPGRADE_PATHS.has(pathname)) {
    return { rule: RATE_LIMIT_RULES.wsUpgrade, dimensions: ['ip', 'account'] };
  }
  if (method === 'POST' && SECURITY_VERIFY_PATHS.has(pathname)) {
    return { rule: RATE_LIMIT_RULES.securityVerify, dimensions: ['account'] };
  }
  return null;
}
