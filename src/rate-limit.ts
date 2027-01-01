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
  pushSubscribe: { name: 'push-subscribe', limit: 30, windowMs: 5 * 60_000 },
  // 告警渠道配置写操作（创建/更新/删除/事件路由）：账号 + IP 双维度，在解密/step-up 之前检查。
  alertChannelWrite: { name: 'alert-channel-write', limit: 120, windowMs: 60_000 },
  // 告警渠道测试发送（出站 HTTP）：账号 + IP 双维度独立限额，避免被用于放大外部请求。
  alertChannelTest: { name: 'alert-channel-test', limit: 20, windowMs: 60_000 },
  // 事件 Webhook 订阅写操作（创建/更新/删除/轮换密钥）：账号 + IP 双维度，在解密/step-up 之前检查。
  eventSubscriptionWrite: { name: 'event-subscription-write', limit: 120, windowMs: 60_000 },
  // 事件订阅测试发送（出站 HTTP）：账号 + IP 双维度独立限额，避免被用于放大外部请求。
  eventSubscriptionTest: { name: 'event-subscription-test', limit: 20, windowMs: 60_000 },
  batchExec: { name: 'batch-exec', limit: 20, windowMs: 60_000 },
  // Remote MCP 端点（/mcp）：独立命名空间，POST + CLI 令牌 Bearer 鉴权。
  // IP 维度在令牌校验前检查（保护 D1 校验与 DO 调用），账号维度在鉴权后检查。
  mcp: { name: 'mcp', limit: 120, windowMs: 60_000 },
  mcpToken: { name: 'mcp-token', limit: 60, windowMs: 60_000 },
  // 主机凭据读取（/api/hosts/:id/credentials、/jump-credentials）：账号 + IP 双维度。
  // 额度放行全量备份导出（最多 200 台主机 × 2 次读取/跳板逐跳），避免误伤正常使用。
  hostCredentialRead: { name: 'host-credential-read', limit: 600, windowMs: 60_000 },
  // 主机写操作（创建/更新/删除/批量/导入）：账号 + IP 双维度。
  // 额度放行备份恢复的顺序逐台创建（最多 200 台），避免误伤正常使用。
  hostWrite: { name: 'host-write', limit: 600, windowMs: 60_000 },
  // 云端快照恢复（C1）：破坏性替换整库数据，账号 + IP 双维度收紧，避免误触发或刷请求。
  backupRestore: { name: 'backup-restore', limit: 10, windowMs: 60_000 },
  // 批量状态探测（POST /api/hosts/status）：单次最多 50 台主机的 TCP 探测，
  // 账号 + IP 双维度独立限额，避免把批量入口变成高倍探测放大器。
  hostStatusBatch: { name: 'host-status-batch', limit: 60, windowMs: 60_000 },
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
 * 混合限流器：isolate 内存快速计数 + D1 共享计数聚合写。
 *
 * 设计目标：把每个受保护请求的 1 次 D1 写（原子 UPSERT）降为 ~1/F 次。
 * 每个 isolate 对每个 key/窗口维护一个内存桶 `{ shared, local }`：
 * - `shared`：最近一次观察到的 D1 共享计数（窗口内单调不减，仅作下界）；
 * - `local`：本 isolate 已放行但尚未聚合写入 D1 的增量（精确）。
 * 判定使用 `shared + local`，因此隔离区内精确；跨 isolate 的最坏超额为
 * 各 isolate 尚未 flush 的增量之和（每个 < F），即 ≤ (并发 isolate 数) × (F-1)。
 *
 * 写入时机：每个 key/窗口首次访问时读一次 D1（初始化 `shared`，廉价读配额），
 * 之后每累计 F 次请求做一次增量 UPSERT（`count = count + delta`，窗口变化时重置为
 * delta）刷新 `shared`。D1 的读配额（Free 约 500 万/日）远高于写配额（约 10 万/日），
 * 因此以「读多写少」换取写放大收敛。
 *
 * fail-open：D1 读/写异常时记录结构化错误日志并放行当前请求，不阻断认证/解密/
 * Durable Object 调用；init 读失败时不保留内存桶（下次重试），flush 失败时丢弃未
 * 落盘增量，保证故障期间不累积不可持久化的状态。
 */

/** 每累计多少次本地计数才向 D1 聚合写入一次（写放大 ≈ 1/F）。 */
export const RATE_LIMIT_FLUSH_EVERY = 8;
/** 每个 isolate 内存桶上限，超出后先清理过期窗口桶，避免无界增长。 */
export const RATE_LIMIT_MAX_BUCKETS = 4096;

interface RateLimitBucket {
  windowStart: number;
  /** 最近一次观察到的 D1 共享计数（本窗口，仅下界）。 */
  shared: number;
  /** 本 isolate 尚未聚合写入 D1 的本地计数（精确）。 */
  local: number;
}

/** 限流器隔离状态；测试可注入两个独立状态模拟两个 isolate 共享同一 fake D1。 */
export interface RateLimitState {
  buckets: Map<string, RateLimitBucket>;
}

export function createRateLimitState(): RateLimitState {
  return { buckets: new Map() };
}

const defaultState = createRateLimitState();

/** 测试隔离：清空默认内存桶并重置清理节流。 */
export function resetRateLimitForTests(): void {
  defaultState.buckets.clear();
  lastCleanupAt = 0;
}

let flushEvery = RATE_LIMIT_FLUSH_EVERY;

/** 测试注入 flush 阈值（1 时退化为每请求写，即旧语义）。 */
export function setFlushEveryForTests(value: number): void {
  flushEvery = Math.max(1, Math.floor(value));
}

/**
 * 增量聚合 UPSERT：同一窗口累加 delta；窗口变化时重置为 delta 并推进过期时间。
 * SQLite 的 SET 表达式读取更新前的行值，因此三个分支判断的都是旧 window_start。
 */
const FLUSH_SQL = `INSERT INTO rate_limits (key, window_start, count, expires_at)
VALUES (?, ?, ?, ?)
ON CONFLICT(key) DO UPDATE SET
  count = CASE WHEN rate_limits.window_start < excluded.window_start THEN excluded.count ELSE rate_limits.count + excluded.count END,
  window_start = CASE WHEN rate_limits.window_start < excluded.window_start THEN excluded.window_start ELSE rate_limits.window_start END,
  expires_at = CASE WHEN rate_limits.window_start < excluded.window_start THEN excluded.expires_at ELSE rate_limits.expires_at END
RETURNING count, window_start`;

const INIT_READ_SQL = 'SELECT count, window_start FROM rate_limits WHERE key = ?';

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

function logRateLimitFailure(): void {
  logObservabilityEvent({
    event: 'rate-limit.check_failed',
    level: 'error',
    stage: 'rate_limit',
    errorKind: 'storage',
    errorCode: 'fail_open',
    retryable: true,
  });
}

/** 初始化窗口时读取 D1 共享计数；无行或旧窗口视为 0（新窗口）。 */
async function readSharedCount(env: Pick<Env, 'DB'>, key: string, windowStart: number): Promise<number> {
  const row = await env.DB.prepare(INIT_READ_SQL).bind(key).first<RateLimitRow>();
  if (row && Number.isFinite(row.count) && Number.isFinite(row.window_start) && row.window_start === windowStart) {
    return row.count;
  }
  return 0;
}

/** 把本地增量聚合写入 D1，返回写入后的共享计数。 */
async function flushDelta(env: Pick<Env, 'DB'>, key: string, windowStart: number, windowMs: number, delta: number): Promise<number> {
  const expiresAt = windowStart + windowMs;
  const row = await env.DB.prepare(FLUSH_SQL).bind(key, windowStart, delta, expiresAt).first<RateLimitRow>();
  if (!row || !Number.isFinite(row.count) || !Number.isFinite(row.window_start)) {
    throw new Error('Rate limit storage returned an invalid row');
  }
  return row.count;
}

export async function consumeRateLimit(
  env: Pick<Env, 'DB'>, rule: RateLimitRule, dimension: RateLimitDimension, value: string,
  now = Date.now(), state: RateLimitState = defaultState,
): Promise<RateLimitDecision> {
  const key = rateLimitKey(rule, dimension, value);
  const windowStart = windowStartFor(now, rule.windowMs);
  let bucket = state.buckets.get(key);
  if (!bucket || bucket.windowStart !== windowStart) {
    // 新窗口（或首次）：重置桶并初始化 D1 共享计数。
    // 读失败时向上抛给 enforceRateLimits 统一 fail-open，且不缓存桶，下次重试。
    const shared = await readSharedCount(env, key, windowStart);
    bucket = { windowStart, shared, local: 0 };
    if (state.buckets.size >= RATE_LIMIT_MAX_BUCKETS) evictExpiredBuckets(state, windowStart);
    state.buckets.set(key, bucket);
  }
  bucket.local += 1;
  const count = bucket.shared + bucket.local;
  const allowed = count <= rule.limit;
  const retryAfter = allowed ? 0 : retryAfterSeconds(windowStart, rule.windowMs, now);
  if (bucket.local >= flushEvery) {
    try {
      bucket.shared = await flushDelta(env, key, windowStart, rule.windowMs, bucket.local);
      bucket.local = 0;
    } catch {
      // flush 失败只影响共享精度：丢弃未落盘增量（不累积不可持久化状态），当前请求已放行。
      logRateLimitFailure();
      bucket.local = 0;
    }
  }
  await maybeCleanupExpired(env, now);
  return { allowed, limit: rule.limit, count, windowStart, retryAfter };
}

/** 有界内存：优先淘汰已过期窗口的桶；仍超限时淘汰最旧插入的桶。 */
function evictExpiredBuckets(state: RateLimitState, currentWindowStart: number): void {
  for (const [key, bucket] of state.buckets) {
    if (state.buckets.size < RATE_LIMIT_MAX_BUCKETS) break;
    if (bucket.windowStart < currentWindowStart) state.buckets.delete(key);
  }
  while (state.buckets.size >= RATE_LIMIT_MAX_BUCKETS) {
    const oldest = state.buckets.keys().next();
    if (oldest.done) break;
    state.buckets.delete(oldest.value);
  }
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
    logRateLimitFailure();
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
  if (method === 'POST' && (pathname === '/api/auth/login/options' || pathname === '/api/auth/login/verify')) return RATE_LIMIT_RULES.auth;
  if (method === 'GET' && pathname === '/cli-auth') return RATE_LIMIT_RULES.cliAuth;
  if (method === 'POST' && pathname === '/api/cli-token') return RATE_LIMIT_RULES.cliAuth;
  return null;
}

export interface ProtectedRateLimit {
  rule: RateLimitRule;
  dimensions: readonly RateLimitDimension[];
}

const UPGRADE_PATHS = new Set(['/api/ssh', '/api/sftp', '/api/processes', '/api/sftp-download']);
const SECURITY_VERIFY_PATHS = new Set([
  '/api/security/step-up', '/api/security/step-up/passkey/options', '/api/security/otp/enable', '/api/security/otp/disable',
  '/api/security/passkeys', '/api/security/recovery-codes/generate',
]);
/** 主机凭据读取（含跳板机逐跳）路由：POST /api/hosts/<uuid>/credentials|jump-credentials。 */
const HOST_CREDENTIAL_READ_PATH = /^\/api\/hosts\/[a-f0-9-]{36}\/(credentials|jump-credentials)$/;

/** 云端快照恢复路由：POST /api/backups/<uuid>/restore（含 dryRun）与 GET preview-restore。 */
const BACKUP_RESTORE_PATH = /^\/api\/backups\/[a-f0-9-]{36}\/restore$/;
const BACKUP_PREVIEW_RESTORE_PATH = /^\/api\/backups\/[a-f0-9-]{36}\/preview-restore$/;

/** 需要账号建立后继续校验 account 维度的受保护入口。 */
export function protectedRateLimit(method: string, pathname: string): ProtectedRateLimit | null {
  if (method === 'POST' && (pathname === '/api/session' || pathname === '/api/connect')) {
    return { rule: RATE_LIMIT_RULES.session, dimensions: ['ip', 'account'] };
  }
  if (method === 'POST' && pathname === '/api/batch/exec') {
    return { rule: RATE_LIMIT_RULES.batchExec, dimensions: ['ip', 'account'] };
  }
  if (method === 'GET' && UPGRADE_PATHS.has(pathname)) {
    return { rule: RATE_LIMIT_RULES.wsUpgrade, dimensions: ['ip', 'account'] };
  }
  // 主机凭据读取（含跳板机逐跳）：账号 + IP 双维度，在解密/step-up/审计之前检查。
  if (method === 'POST' && HOST_CREDENTIAL_READ_PATH.test(pathname)) {
    return { rule: RATE_LIMIT_RULES.hostCredentialRead, dimensions: ['ip', 'account'] };
  }
  // 云端快照恢复（含 dryRun 预览）：账号 + IP 双维度，在解密/step-up/审计之前检查。
  if (method === 'POST' && BACKUP_RESTORE_PATH.test(pathname)) {
    return { rule: RATE_LIMIT_RULES.backupRestore, dimensions: ['ip', 'account'] };
  }
  if (method === 'GET' && BACKUP_PREVIEW_RESTORE_PATH.test(pathname)) {
    return { rule: RATE_LIMIT_RULES.backupRestore, dimensions: ['ip', 'account'] };
  }
  // 批量状态探测：独立于主机写规则（否则会共享 hostWrite 的 600 次/分钟额度）。
  if (method === 'POST' && pathname === '/api/hosts/status') {
    return { rule: RATE_LIMIT_RULES.hostStatusBatch, dimensions: ['ip', 'account'] };
  }
  // 告警渠道测试发送：独立限额，优先于写规则匹配。
  if (method === 'POST' && /^\/api\/alert-channels\/[a-f0-9-]{36}\/test$/.test(pathname)) {
    return { rule: RATE_LIMIT_RULES.alertChannelTest, dimensions: ['ip', 'account'] };
  }
  // 告警渠道写操作与事件路由更新：账号 + IP 双维度。
  if ((method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')
    && (pathname.startsWith('/api/alert-channels') || pathname === '/api/alert-routes')) {
    return { rule: RATE_LIMIT_RULES.alertChannelWrite, dimensions: ['ip', 'account'] };
  }
  // 事件订阅测试发送：独立限额，优先于写规则匹配。
  if (method === 'POST' && /^\/api\/event-subscriptions\/[a-f0-9-]{36}\/test$/.test(pathname)) {
    return { rule: RATE_LIMIT_RULES.eventSubscriptionTest, dimensions: ['ip', 'account'] };
  }
  // 事件订阅写操作（创建/更新/删除/轮换密钥）：账号 + IP 双维度。
  if ((method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')
    && pathname.startsWith('/api/event-subscriptions')) {
    return { rule: RATE_LIMIT_RULES.eventSubscriptionWrite, dimensions: ['ip', 'account'] };
  }
  // 主机写操作（创建/更新/删除/批量/导入）：账号 + IP 双维度，在 D1 写/加密之前检查。
  if ((method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') && pathname.startsWith('/api/hosts')) {
    return { rule: RATE_LIMIT_RULES.hostWrite, dimensions: ['ip', 'account'] };
  }
  if (method === 'POST' && SECURITY_VERIFY_PATHS.has(pathname)) {
    return { rule: RATE_LIMIT_RULES.securityVerify, dimensions: ['account'] };
  }
  if ((method === 'POST' && pathname === '/api/security/push/subscriptions')
    || (method === 'DELETE' && pathname.startsWith('/api/security/push/subscriptions/'))) {
    return { rule: RATE_LIMIT_RULES.pushSubscribe, dimensions: ['account'] };
  }
  return null;
}
