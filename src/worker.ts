import type { Env } from './types';
import { SSHSessionDO } from './backend/durable-object';
import { AuditChainDO } from './backend/audit-chain-do';
import { corsPreflightResponse, corsResponse, hasValidWebSocketOrigin, httpsRedirect, isProductionHttp, jsonError, secureResponse } from './http-security';
import { currentAccount, type WorkspaceAccount } from './accounts/auth';
import { authRoute } from './accounts/auth-routes';
import { authProvider } from './accounts/auth-provider';
import { hostsRoute } from './accounts/hosts';
import { snippetsRoute, runbooksRoute } from './accounts/snippets';
import { batchRoute } from './accounts/batch';
import { keychainRoute } from './accounts/keychain';
import { backupsRoute } from './backups/route';
import { forwardRulesRoute } from './accounts/forward-rules';
import { meshRoute } from './accounts/mesh';
import { securityRoute } from './accounts/security';
import { auditRoute, requestAuditSource } from './accounts/audit';
import { recordingRoute } from './accounts/recording';
import { folderExportRoute } from './exports/folder-export';
import { assertCliTokenAction, assertCliTokenConnection, cliTokensRoute } from './accounts/cli-tokens';
import { apiFailure, json } from './accounts/http';
import { forwardingRoute, trustedForwardRoute } from './forwarding/routes';
import {
  clientAddress, issueSessionTicket, resolveConnectSession, verifySessionTicket, type VerifiedSessionTicket,
} from './backend/session-ticket';
import { DOWNLOAD_REQUEST_ID_PATTERN } from './backend/download-response';
import { authRateLimitRule, guardRateLimit, protectedRateLimit } from './rate-limit';
import { logObservabilityEvent, OBSERVABILITY_SAMPLE_EVERY } from './observability/log';
import { classifyWorkerError } from './observability/classify';
import { ApiTiming, attachServerTiming, withD1Timing } from './observability/timing';
import { mcpRoute } from './mcp/server';
import { MCP_DISCOVERY_PATHS, mcpDiscoveryRoute } from './mcp/discovery';
import { HostHealthDO } from './health/host-health-do';
import { hostHealthRoute } from './health/host-health-route';
import { opsStatusRoute } from './ops/ops-status';
import { runHostHealthCron } from './health/host-health-cron';
import { cronRoute, runCron } from './observability/cron';
import { ScheduledJobsDO } from './schedule/scheduled-jobs-do';
import { runScheduledDispatch } from './schedule/scheduled-cron';
import { scheduledRoute } from './schedule/scheduled-routes';
import { alertChannelsRoute } from './notifications/alert-channels';
import { eventSubscriptionsRoute, runEventOutbox } from './notifications/event-webhooks';

export { SSHSessionDO, HostHealthDO, AuditChainDO, ScheduledJobsDO };

interface SessionRefreshState {
  cookie?: string;
}

/**
 * 把滑动刷新后的会话 Cookie 附加到最终响应。不重建普通响应（保留现有 body/缓存头/CORS/Server-Timing），
 * WebSocket 101 升级响应必须原样透传，不能改写头部。
 */
function applySessionRefresh(response: Response, cookie: string | undefined): Response {
  if (!cookie || response.status === 101 || response.webSocket) return response;
  try {
    response.headers.append('Set-Cookie', cookie);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.append('Set-Cookie', cookie);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}

/**
 * S17：`/api/ssh` 携带有效签名票据时直接在 Worker 本地验签得到账户，
 * 跳过重复的完整账号/CLI 令牌加载（省一次 D1 认证查询）；票据失效/缺失时回退原有认证。
 * 仅 GitHub 模式启用（Access 模式继续走完整 Access JWT 校验）；令牌撤销/过期与主机绑定
 * 仍由 DO 在连接建立时按票据中的 cliTokenId/jti/authRevision 点查校验。
 */
async function verifiedUpgradeTicket(request: Request, env: Env): Promise<WorkspaceAccount | null> {
  const provider = authProvider(env);
  if (provider !== 'github' && provider !== 'oidc') return null;
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return null;
  const url = new URL(request.url);
  const ticket = url.searchParams.get('ticket');
  const sessionId = url.searchParams.get('session');
  if (!ticket || !sessionId) return null;
  let id: DurableObjectId;
  try { id = env.SSH_SESSIONS.idFromString(sessionId); } catch { return null; }
  let verified: VerifiedSessionTicket | null;
  try {
    verified = await verifySessionTicket(env, ticket, { sessionId: id.toString(), clientIp: clientAddress(request) });
  } catch {
    return null;
  }
  if (!verified) return null;
  return { id: verified.accountId, username: '' };
}

async function sshUpgrade(request: Request, env: Env, accountId: string): Promise<Response> {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return jsonError('WebSocket upgrade required', 426);
  const url = new URL(request.url);
  if (!hasValidWebSocketOrigin(request)) return jsonError('WebSocket origin is not allowed', 403);
  const ticket = url.searchParams.get('ticket');
  const sessionId = url.searchParams.get('session');
  if (!ticket || !sessionId) return jsonError('Missing session ticket', 401);
  let id: DurableObjectId;
  try { id = env.SSH_SESSIONS.idFromString(sessionId); } catch { return jsonError('Invalid session identifier', 401); }
  const headers = new Headers(request.headers);
  headers.set('x-account-id', accountId);
  headers.delete('Cookie');
  headers.delete('Authorization');
  const sftpAttachToken = crypto.randomUUID();
  const processAttachToken = crypto.randomUUID();
  const sftpAttachUrl = new URL('/api/sftp', 'https://session.invalid');
  sftpAttachUrl.searchParams.set('session', id.toString());
  sftpAttachUrl.searchParams.set('token', sftpAttachToken);
  const processAttachUrl = new URL('/api/processes', 'https://session.invalid');
  processAttachUrl.searchParams.set('session', id.toString());
  processAttachUrl.searchParams.set('token', processAttachToken);
  headers.set('x-session-ticket', ticket);
  headers.set('x-client-ip', clientAddress(request));
  headers.set('x-sftp-attach-token', sftpAttachToken);
  headers.set('x-sftp-attach-url', `${sftpAttachUrl.pathname}${sftpAttachUrl.search}`);
  headers.set('x-process-attach-token', processAttachToken);
  headers.set('x-process-attach-url', `${processAttachUrl.pathname}${processAttachUrl.search}`);
  const response = await env.SSH_SESSIONS.get(id).fetch(new Request('https://session.internal/connect', { headers }));
  if (response.status === 401) return jsonError('Invalid, expired, or already used session ticket', 401);
  return response;
}

async function sftpUpgrade(request: Request, env: Env, accountId: string): Promise<Response> {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return jsonError('WebSocket upgrade required', 426);
  if (!hasValidWebSocketOrigin(request)) return jsonError('WebSocket origin is not allowed', 403);
  const url = new URL(request.url);
  const sessionId = url.searchParams.get('session');
  const token = url.searchParams.get('token');
  if (!sessionId || !token) return jsonError('Missing SFTP attachment authorization', 401);
  let id: DurableObjectId;
  try { id = env.SSH_SESSIONS.idFromString(sessionId); } catch { return jsonError('Invalid session identifier', 401); }
  const headers = new Headers(request.headers);
  headers.set('x-account-id', accountId);
  headers.delete('Cookie');
  headers.delete('Authorization');
  headers.delete('x-session-ticket');
  headers.delete('x-client-ip');
  headers.delete('x-sftp-attach-url');
  headers.set('x-sftp-attach-token', token);
  const response = await env.SSH_SESSIONS.get(id).fetch(new Request('https://session.internal/sftp', {
    method: 'GET',
    headers,
  }));
  if (response.status === 401) return jsonError('Invalid SFTP attachment token', 401);
  return response;
}

async function sftpDownload(request: Request, env: Env, accountId: string): Promise<Response> {
  if (request.method !== 'GET') return jsonError('Method not allowed', 405);
  const url = new URL(request.url);
  const sessionId = url.searchParams.get('session');
  const token = url.searchParams.get('token');
  const path = url.searchParams.get('path') ?? '';
  const requestId = url.searchParams.get('requestId') ?? '';
  const kind = url.searchParams.get('kind');
  if (!sessionId || !token) return jsonError('Missing SFTP attachment authorization', 401);
  if (!path || !DOWNLOAD_REQUEST_ID_PATTERN.test(requestId) || (kind !== 'file' && kind !== 'folder')) {
    return jsonError('Invalid download request', 400);
  }
  let id: DurableObjectId;
  try { id = env.SSH_SESSIONS.idFromString(sessionId); } catch { return jsonError('Invalid session identifier', 401); }
  const headers = new Headers();
  headers.set('x-account-id', accountId);
  headers.set('x-sftp-attach-token', token);
  const range = request.headers.get('Range');
  if (range) headers.set('Range', range);
  const internal = new URL('https://session.internal/sftp-download');
  internal.searchParams.set('path', path);
  internal.searchParams.set('requestId', requestId);
  internal.searchParams.set('kind', kind);
  for (const key of ['offset', 'expectedSize', 'expectedMtime']) {
    const value = url.searchParams.get(key);
    if (value !== null) internal.searchParams.set(key, value);
  }
  const response = await env.SSH_SESSIONS.get(id).fetch(new Request(internal, { method: 'GET', headers }));
  if (response.status === 401) return jsonError('Invalid SFTP attachment token', 401);
  return response;
}

async function processUpgrade(request: Request, env: Env, accountId: string): Promise<Response> {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return jsonError('WebSocket upgrade required', 426);
  if (!hasValidWebSocketOrigin(request)) return jsonError('WebSocket origin is not allowed', 403);
  const url = new URL(request.url);
  const sessionId = url.searchParams.get('session');
  const token = url.searchParams.get('token');
  if (!sessionId || !token) return jsonError('Missing process attachment authorization', 401);
  let id: DurableObjectId;
  try { id = env.SSH_SESSIONS.idFromString(sessionId); } catch { return jsonError('Invalid session identifier', 401); }
  const headers = new Headers(request.headers);
  headers.set('x-account-id', accountId);
  headers.delete('Cookie');
  headers.delete('Authorization');
  headers.delete('x-session-ticket');
  headers.delete('x-client-ip');
  headers.delete('x-process-attach-url');
  headers.set('x-process-attach-token', token);
  const response = await env.SSH_SESSIONS.get(id).fetch(new Request('https://session.internal/processes', {
    method: 'GET',
    headers,
  }));
  if (response.status === 401) return jsonError('Invalid process attachment token', 401);
  return response;
}

async function handleRequest(
  request: Request, env: Env, ctx: ExecutionContext | undefined, timing: ApiTiming, sessionRefresh: SessionRefreshState,
): Promise<Response> {
  const url = new URL(request.url);
  const isApiRequest = url.pathname.startsWith('/api/');
  const isForwardRequest = url.pathname.startsWith('/_forward/');
  const isMcpRequest = url.pathname === '/mcp';
  const isMcpDiscoveryRequest = MCP_DISCOVERY_PATHS.has(url.pathname);
  if (isProductionHttp(request)) {
    if (isApiRequest) return corsResponse(jsonError('HTTPS is required', 403));
    if (request.method === 'GET' || request.method === 'HEAD') return httpsRedirect(request);
    return jsonError('HTTPS is required', 403);
  }
  // 定时任务入口：仅接受 POST + cron 参数 + x-cron-secret（未配置 CRON_SECRET 时始终拒绝），
  // 不经过 Cookie/CLI 鉴权，也不作为普通页面或 API 路由暴露。
  if (url.pathname === '/__cron') return await cronRoute(request, env);
  // Cookie 认证只接受同源请求；写操作必须有 Origin，阻断跨站表单与 CSRF。
  // CLI 授权码兑换不依赖 Cookie，而是校验本地 PKCE verifier，允许无 Origin 的非浏览器客户端调用。
  const origin = request.headers.get('Origin');
  const cliCodeExchange = url.pathname === '/api/cli-token' && request.method === 'POST';
  if ((isApiRequest || isForwardRequest) && ((origin && origin !== url.origin)
    || (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && origin !== url.origin && !cliCodeExchange)
    || request.headers.get('Sec-Fetch-Site') === 'cross-site')) return jsonError('不允许跨站请求。', 403);
  if (isApiRequest && request.method === 'OPTIONS') {
    return corsResponse(corsPreflightResponse());
  }
  if (url.pathname === '/api/health' && request.method === 'GET') {
    timing.markAuthDone();
    return corsResponse(secureResponse(Response.json({ status: 'ok', runtime: 'cloudflare-workers', ssh: true, authProvider: authProvider(env) }, { headers: { 'Cache-Control': 'no-store' } })));
  }
  // Remote MCP 独立命名空间：POST + JSON-RPC，使用 CLI 令牌 Bearer 鉴权，不经过 Cookie / CORS 流程。
  if (isMcpRequest) return await mcpRoute(request, env);
  // RFC 9728 资源发现元数据（公开、无需账号认证）：与 /mcp 同属 MCP 命名空间，响应带安全头但无缓存。
  if (isMcpDiscoveryRequest) return await mcpDiscoveryRoute(request, env);
  const clientIp = clientAddress(request);
  const protectedLimit = protectedRateLimit(request.method, url.pathname);
  // 限流发生在鉴权、解密与 Durable Object 调用之前，避免被刷请求消耗昂贵资源。
  const authRule = authRateLimitRule(request.method, url.pathname);
  if (authRule) {
    const limited = await guardRateLimit(env, [{ rule: authRule, dimension: 'ip', value: clientIp }]);
    if (limited) return limited;
  }
  if (protectedLimit?.dimensions.includes('ip')) {
    const limited = await guardRateLimit(env, [{ rule: protectedLimit.rule, dimension: 'ip', value: clientIp }], { cors: isApiRequest });
    if (limited) return limited;
  }
  const authentication = await authRoute(request, env);
  if (authentication) {
    timing.markAuthDone();
    return secureResponse(authentication);
  }
  const upgradeTicket = isApiRequest && url.pathname === '/api/ssh' && request.method === 'GET'
    ? await verifiedUpgradeTicket(request, env) : null;
  const account = isApiRequest || isForwardRequest
    ? (upgradeTicket ?? await currentAccount(request, env))
    : null;
  if (account?.sessionCookie) {
    sessionRefresh.cookie = account.sessionCookie;
    // 刷新 Cookie 只通过响应头写回，不从 /api/auth/me 等 JSON 响应中暴露。
    delete account.sessionCookie;
  }
  if ((isApiRequest || isForwardRequest) && !account) return jsonError('请先登录。', 401);
  if (protectedLimit?.dimensions.includes('account') && account) {
    const limited = await guardRateLimit(env, [{ rule: protectedLimit.rule, dimension: 'account', value: account.id }], { cors: isApiRequest });
    if (limited) return limited;
  }
  // 认证（含限流/令牌/会话校验）完成后才开始计 handler 阶段。
  timing.markAuthDone();
  // 转发返回目标网站自己的 CSP，不套主应用 CSP；此路径仍必须先通过管理员认证。
  if (isForwardRequest) return await trustedForwardRoute(request, env, account!.id);
  if (url.pathname === '/api/auth/me' && request.method === 'GET') return json({ account, provider: authProvider(env) });
  const cliToken = account?.cliToken;
  if (url.pathname === '/api/cli-tokens' || url.pathname.startsWith('/api/cli-tokens/')) {
    return corsResponse(await cliTokensRoute(request, env, account!, url.pathname));
  }
  if (url.pathname.startsWith('/api/security/')) {
    // 二次验证兑换只要求有效令牌；其余安全设置只能由 manage 令牌或浏览器会话修改。
    if (url.pathname !== '/api/security/step-up' && url.pathname !== '/api/security/step-up/passkey/options') assertCliTokenAction(cliToken, 'manage');
    return corsResponse(await securityRoute(request, env, account!.id, url.pathname, requestAuditSource(env, cliToken)));
  }
  if (url.pathname === '/api/audit' || url.pathname === '/api/audit/export' || url.pathname === '/api/audit/verify'
    || url.pathname === '/api/audit/archives' || url.pathname.startsWith('/api/audit/archives/')) {
    assertCliTokenAction(cliToken, 'manage');
    return corsResponse(await auditRoute(request, env, account!.id, url.pathname, {
      auditSource: requestAuditSource(env, cliToken),
    }));
  }
  if (url.pathname === '/api/recordings' || url.pathname.startsWith('/api/recording/')) {
    return corsResponse(await recordingRoute(request, env, account!.id, url.pathname, cliToken));
  }
  if (url.pathname === '/api/alert-routes' || url.pathname.startsWith('/api/alert-channels')) {
    // 告警渠道（C7）：GET 需 read 令牌，写入/删除/测试/事件路由需 manage 令牌，写操作按敏感操作要求 step-up。
    return corsResponse(await alertChannelsRoute(request, env, account!.id, url.pathname, cliToken));
  }
  if (url.pathname === '/api/event-subscriptions' || url.pathname.startsWith('/api/event-subscriptions/')) {
    // 事件 Webhook 订阅（D2）：GET 需 read 令牌，其余写操作需 manage 令牌并要求 step-up（在路由函数内检查）。
    return corsResponse(await eventSubscriptionsRoute(request, env, account!.id, url.pathname, cliToken));
  }
  if (url.pathname.startsWith('/api/hosts')) return await hostsRoute(request, env, account!.id, url.pathname, cliToken, ctx);
  if (url.pathname.startsWith('/api/host-health/')) {
    return await hostHealthRoute(request, env, account!.id, url.pathname, cliToken);
  }
  if (url.pathname === '/api/ops/status') {
    // 运维状态中心（C-4）：只读汇总，账号隔离，不暴露敏感配置。
    return await opsStatusRoute(request, env, account!.id, cliToken);
  }
  if (url.pathname.startsWith('/api/snippets')) {
    // 只读查询（列表/单条）只需 read；创建/修改/删除仍要求 manage。
    if (request.method === 'GET') assertCliTokenAction(cliToken, 'read');
    else assertCliTokenAction(cliToken, 'manage');
    return await snippetsRoute(request, env, account!.id, url.pathname);
  }
  if (url.pathname === '/api/batch/exec' || url.pathname === '/api/batch/history'
    || url.pathname.startsWith('/api/batch/history/')) {
    return await batchRoute(request, env, account!.id, url.pathname, cliToken);
  }
  if (url.pathname === '/api/scheduled/jobs' || url.pathname.startsWith('/api/scheduled/jobs/')) {
    // 定时批量任务（C3）：创建/编辑涉及自动化凭据使用，统一要求 manage 令牌。
    assertCliTokenAction(cliToken, 'manage');
    return await scheduledRoute(request, env, account!.id, url.pathname, cliToken);
  }
  if (url.pathname === '/api/runbooks' || url.pathname.startsWith('/api/runbooks/')) {
    if (request.method === 'GET') assertCliTokenAction(cliToken, 'read');
    else assertCliTokenAction(cliToken, 'manage');
    return await runbooksRoute(request, env, account!.id, url.pathname);
  }
  if (url.pathname.startsWith('/api/keychain')) {
    assertCliTokenAction(cliToken, 'manage');
    return await keychainRoute(request, env, account!.id, url.pathname, requestAuditSource(env, cliToken));
  }
  if (url.pathname === '/api/folder-exports' || url.pathname.startsWith('/api/folder-exports/')) {
    // 大目录后台导出（B2）：创建/下载/取消/重试要求 sftp 权限，列表/状态要求 read，按主机范围过滤。
    return await folderExportRoute(request, env, account!.id, url.pathname, cliToken);
  }
  if (url.pathname === '/api/backups' || url.pathname.startsWith('/api/backups/')) {
    return await backupsRoute(request, env, account!.id, url.pathname, cliToken);
  }
  if (url.pathname.startsWith('/api/forward-rules')) {
    // 转发规则列表仅含 name/hostId/port/mode/updatedAt 元数据（无凭据），只读放宽为 read 令牌，
    // 与 C6 `edgessh forward-rules list` 只读命令一致；创建/更新/删除/导入仍要求 manage。
    if (url.pathname !== '/api/forward-rules/import' && request.method === 'GET') {
      assertCliTokenAction(cliToken, 'read');
    } else {
      assertCliTokenAction(cliToken, 'manage');
    }
    return await forwardRulesRoute(request, env, account!.id, url.pathname);
  }
  if (url.pathname.startsWith('/api/mesh/')) {
    assertCliTokenAction(cliToken, 'manage');
    return corsResponse(await meshRoute(request, env, url.pathname));
  }
  if (url.pathname === '/api/forwarding') {
    assertCliTokenAction(cliToken, 'manage');
    return await forwardingRoute(request, env, account!.id);
  }
  if (url.pathname === '/api/connect') {
    if (request.method !== 'POST') return corsResponse(jsonError('Method not allowed', 405));
    return corsResponse(await resolveConnectSession(
      request, env, account!.id, cliToken, account?.session?.jti, account?.authRevision,
    ));
  }
  if (url.pathname === '/api/session') {
    if (request.method !== 'POST') return corsResponse(jsonError('Method not allowed', 405));
    return corsResponse(await issueSessionTicket(
      request, env, account!.id, cliToken, account?.session?.jti, account?.authRevision,
    ));
  }
  if (url.pathname === '/api/ssh') {
    if (request.method !== 'GET') return corsResponse(jsonError('Method not allowed', 405));
    // 有效签名票据已在签票时完成令牌动作/主机范围校验，跳过 Worker 侧二次令牌加载；
    // 回退完整认证路径时保持原有动作门控。
    if (!upgradeTicket) assertCliTokenConnection(cliToken);
    // 成功时 sshUpgrade 返回 101 WebSocket 升级响应，corsResponse 内部会原样
    // 放行（不重新包装）；失败时返回 JSON 错误，正常附加 CORS 头。
    return corsResponse(await sshUpgrade(request, env, account!.id));
  }
  if (url.pathname === '/api/sftp') {
    if (request.method !== 'GET') return corsResponse(jsonError('Method not allowed', 405));
    assertCliTokenAction(cliToken, 'sftp');
    return corsResponse(await sftpUpgrade(request, env, account!.id));
  }
  if (url.pathname === '/api/sftp-download') {
    if (request.method !== 'GET') return jsonError('Method not allowed', 405);
    assertCliTokenAction(cliToken, 'sftp');
    return await sftpDownload(request, env, account!.id);
  }
  if (url.pathname === '/api/processes') {
    if (request.method !== 'GET') return corsResponse(jsonError('Method not allowed', 405));
    assertCliTokenAction(cliToken, 'manage');
    return corsResponse(await processUpgrade(request, env, account!.id));
  }
  if (isApiRequest) return corsResponse(jsonError('Not found', 404));
  if (!env.ASSETS) return jsonError('Static assets binding is not configured', 503);
  return secureResponse(await env.ASSETS.fetch(request));
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const startedAt = Date.now();
    const url = new URL(request.url);
    const isApiRequest = url.pathname.startsWith('/api/');
    const isForwardRequest = url.pathname.startsWith('/_forward/');
    const isMcpRequest = url.pathname === '/mcp';
    const timing = new ApiTiming();
    const requestEnv = isApiRequest ? withD1Timing(env, timing) : env;
    const sessionRefresh: SessionRefreshState = {};
    try {
      const response = await handleRequest(request, requestEnv, ctx, timing, sessionRefresh);
      const finalResponse = isApiRequest ? attachServerTiming(response, timing.snapshot()) : response;
      return applySessionRefresh(finalResponse, sessionRefresh.cookie);
    } catch (error) {
      const failure = classifyWorkerError(error);
      const unexpected = failure.statusCode >= 500;
      const authFailure = failure.statusCode === 401 || failure.statusCode === 403;
      logObservabilityEvent({
        event: unexpected ? 'worker.request_failed' : authFailure ? 'auth.request_rejected' : 'worker.request_rejected',
        level: unexpected ? 'error' : 'warn',
        stage: 'worker_fetch',
        errorKind: failure.errorKind,
        errorCode: failure.errorCode,
        retryable: failure.retryable,
        statusCode: failure.statusCode,
        route: isApiRequest ? 'api' : isForwardRequest ? 'forward' : isMcpRequest ? 'mcp' : 'asset',
        durationMs: Date.now() - startedAt,
      }, authFailure ? { sampleEvery: OBSERVABILITY_SAMPLE_EVERY.authFailure, sampleKey: 'auth.request_rejected' } : undefined);
      const response = apiFailure(error);
      const finalResponse = isApiRequest ? corsResponse(response) : response;
      const timedResponse = isApiRequest ? attachServerTiming(finalResponse, timing.snapshot()) : finalResponse;
      return applySessionRefresh(timedResponse, sessionRefresh.cookie);
    }
  },

  async scheduled(event: { cron?: string; scheduledTime?: number }, env: Env): Promise<void> {
    if (!event?.cron) return;
    // Workers 按 cron 表达式分别触发：5 分钟触发器执行主机健康采样（N-6）与定时批量任务派发（C3，
    // 只读 due 任务并投递到调度 DO，批量执行在 DO alarm 内完成）；每小时触发器执行 N-1 定时任务。
    if (event.cron === '*/5 * * * *') {
      try {
        await runHostHealthCron(env);
      } catch {
        logObservabilityEvent({
          event: 'host_health.cron_failed',
          level: 'error',
          stage: 'host_health',
          errorKind: 'cron',
          retryable: true,
        });
      }
      try {
        await runScheduledDispatch(env, { now: event.scheduledTime ?? Date.now() });
      } catch (error) {
        const failure = classifyWorkerError(error);
        logObservabilityEvent({
          event: 'scheduled.dispatch_failed',
          level: 'error',
          stage: 'scheduled',
          errorKind: failure.errorKind,
          errorCode: failure.errorCode,
          retryable: failure.retryable,
        });
      }
      // 事件 Webhook 出箱（D2）：即使 CRON_ENABLED=false 也排空到期出箱行，失败只记受控日志。
      try {
        await runEventOutbox(env, { now: event.scheduledTime ?? Date.now() });
      } catch (error) {
        const failure = classifyWorkerError(error);
        logObservabilityEvent({
          event: 'event_outbox.drain_failed',
          level: 'error',
          stage: 'event_outbox',
          errorKind: failure.errorKind,
          errorCode: failure.errorCode,
          retryable: failure.retryable,
        });
      }
      return;
    }
    try {
      await runCron(env, { cron: event.cron, now: event.scheduledTime ?? Date.now() });
    } catch (error) {
      const failure = classifyWorkerError(error);
      logObservabilityEvent({
        event: 'cron.run_failed',
        level: 'error',
        stage: 'cron',
        errorKind: failure.errorKind,
        errorCode: failure.errorCode,
        retryable: failure.retryable,
      });
    }
  },
};
