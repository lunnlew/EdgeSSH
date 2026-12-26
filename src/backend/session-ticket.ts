import type { Env } from '../types';
import { jsonError, secureResponse } from '../http-security';
import { hostSessionPlacementHint } from '../accounts/session-placement';
import type { SessionPlacementRegion } from '../shared/host-contracts';
import { recordAudit } from '../accounts/audit';

const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function clientAddress(request: Request): string {
  const value = request.headers.get('CF-Connecting-IP') ?? 'local';
  return /^[0-9A-Fa-f:.]{2,64}$/.test(value) ? value.toLowerCase() : 'unknown';
}

export async function issueSessionTicket(request: Request, env: Env, accountId: string): Promise<Response> {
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
  if (Object.keys(record).some((field) => field !== 'hostId')) return jsonError('Unsupported request field', 400);
  let hostId: string | undefined;
  if (record.hostId !== undefined) {
    if (typeof record.hostId !== 'string' || !HOST_ID_PATTERN.test(record.hostId)) return jsonError('Invalid host identifier', 400);
    hostId = record.hostId;
  }

  // 机房提示只优化新会话初始位置，未知主机或历史数据回退到 Cloudflare 默认放置，不阻断连接。
  let locationHint: SessionPlacementRegion | undefined;
  if (hostId) locationHint = await hostSessionPlacementHint(env, accountId, hostId);

  const id = env.SSH_SESSIONS.newUniqueId();
  // 这是该会话对象的首次 get()，locationHint 仅此时生效；实例创建后不能迁移机房。
  const stub = env.SSH_SESSIONS.get(id, locationHint ? { locationHint } : undefined);
  const response = await stub.fetch(new Request('https://session.internal/ticket', {
    method: 'POST',
    headers: { 'x-client-ip': clientAddress(request), 'x-account-id': accountId },
  }));
  if (!response.ok) return jsonError('Unable to create a session ticket', 503);
  const ticket = await response.json<{ ticket: string; expiresAt: number }>();
  await recordAudit(env, accountId, 'session.create', hostId ? 'host' : 'session', hostId);
  return secureResponse(Response.json({ ...ticket, sessionId: id.toString() }, { headers: { 'Cache-Control': 'no-store' } }));
}
