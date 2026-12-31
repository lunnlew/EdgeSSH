import type { Env } from '../types';
import type { SessionPlacementRegion } from '../shared/host-contracts';
import { jsonError, secureResponse } from '../http-security';
import { hostSessionContext } from '../accounts/session-placement';
import { cliTokenAllows, cliTokenAllowsHost, isCliTokenId, type CliTokenContext } from '../accounts/cli-tokens';
import { recordAudit, requestAuditSource, shouldAuditSessionCreate } from '../accounts/audit';
import { isSessionJti } from '../accounts/sessions';
import {
  encodeSessionTargetBinding, isSessionMode, sessionTargetBinding,
  type SessionMode, type SessionTargetBinding,
} from './session-target';

const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function clientAddress(request: Request): string {
  const value = request.headers.get('CF-Connecting-IP') ?? 'local';
  return /^[0-9A-Fa-f:.]{2,64}$/.test(value) ? value.toLowerCase() : 'unknown';
}

export async function issueSessionTicket(
  request: Request, env: Env, accountId: string, cliToken?: CliTokenContext, sessionJti?: string | null,
): Promise<Response> {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) return jsonError('Expected application/json', 415);
  const contentLength = Number(request.headers.get('Content-Length') ?? 0);
  if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > 8192) return jsonError('Request body is too large', 413);
  let body: unknown;
  try {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > 8192) return jsonError('Request body is too large', 413);
    body = JSON.parse(text);
  } catch { return jsonError('Invalid JSON body', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonError('Invalid JSON body', 400);
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((field) => field !== 'hostId' && field !== 'mode')) {
    return jsonError('Unsupported request field', 400);
  }
  let hostId: string | undefined;
  if (record.hostId !== undefined) {
    if (typeof record.hostId !== 'string' || !HOST_ID_PATTERN.test(record.hostId)) return jsonError('Invalid host identifier', 400);
    hostId = record.hostId;
  }
  let mode: SessionMode | undefined;
  if (record.mode !== undefined) {
    if (!isSessionMode(record.mode)) return jsonError('Invalid session mode', 400);
    mode = record.mode;
  }

  if (cliToken) {
    if (!hostId) return jsonError('CLI tokens require a saved host', 400);
    if (!mode) return jsonError('CLI tokens require a session mode', 400);
    const action = mode === 'connect' || mode === 'forward' ? 'connect' : mode;
    if (!cliTokenAllows(cliToken, action)) return jsonError('CLI 令牌没有执行此操作的权限。', 403);
    if (!cliTokenAllowsHost(cliToken, hostId)) return jsonError('CLI 令牌无权连接此主机。', 403);
  }

  // 机房提示只优化新会话初始位置，未知主机或历史数据回退到 Cloudflare 默认放置，不阻断连接。
  // CLI 令牌还必须把票据绑定到保存主机的实际目标与跳板机链，稍后由 DO 核对首个 connect 报文。
  let locationHint: SessionPlacementRegion | undefined;
  let binding: SessionTargetBinding | undefined;
  if (hostId) {
    const context = await hostSessionContext(env, accountId, hostId);
    if (cliToken && !context) return jsonError('主机不存在。', 404);
    locationHint = context?.placementHint;
    if (cliToken) {
      const targetBinding = sessionTargetBinding(context!.payload);
      if (!targetBinding) return jsonError('主机配置不完整，无法授权会话。', 500);
      binding = targetBinding;
    }
  }

  const id = env.SSH_SESSIONS.newUniqueId();
  // 这是该会话对象的首次 get()，locationHint 仅此时生效；实例创建后不能迁移机房。
  const stub = env.SSH_SESSIONS.get(id, locationHint ? { locationHint } : undefined);
  const headers: Record<string, string> = { 'x-client-ip': clientAddress(request), 'x-account-id': accountId };
  // 仅用于可观测性日志的主机标识哈希，不参与授权校验。
  if (hostId) headers['x-host-id'] = hostId;
  if (cliToken) {
    // 只传令牌行 id（不含明文令牌或摘要），供 DO 在连接建立与已建立会话的周期检查中核对有效性。
    if (!isCliTokenId(cliToken.id)) return jsonError('Unable to create a session ticket', 503);
    headers['x-session-mode'] = mode!;
    headers['x-session-binding'] = encodeSessionTargetBinding(binding!);
    headers['x-cli-token-id'] = cliToken.id.toLowerCase();
  }
  // 浏览器会话 jti 贯穿到 DO，供连接建立与已建立连接的定时吊销检查。
  if (sessionJti && isSessionJti(sessionJti)) headers['x-session-jti'] = sessionJti;
  const response = await stub.fetch(new Request('https://session.internal/ticket', {
    method: 'POST',
    headers,
  }));
  if (!response.ok) return jsonError('Unable to create a session ticket', 503);
  const ticket = await response.json<{ ticket: string; expiresAt: number }>();
  if (shouldAuditSessionCreate(env)) {
    await recordAudit(env, accountId, 'session.create', hostId ? 'host' : 'session', hostId, requestAuditSource(env, cliToken));
  }
  return secureResponse(Response.json({ ...ticket, sessionId: id.toString() }, { headers: { 'Cache-Control': 'no-store' } }));
}
