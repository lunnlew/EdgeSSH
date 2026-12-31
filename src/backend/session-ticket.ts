import type { Env } from '../types';
import type { SessionPlacementRegion } from '../shared/host-contracts';
import { jsonError, secureResponse } from '../http-security';
import { hostSessionContext, requestPlacementSource } from '../accounts/session-placement';
import { decryptHost } from '../accounts/crypto';
import { readMetadataIndex, type AccountMetadataIndex } from '../accounts/metadata-index';
import { hostMetadata, type HostPayload } from '../accounts/host-payload';
import { cliTokenAllows, cliTokenAllowsHost, isCliTokenId, type CliTokenContext } from '../accounts/cli-tokens';
import { recordAudit, requestAuditSource, shouldAuditSessionCreate } from '../accounts/audit';
import { requireStepUp } from '../accounts/security';
import {
  isSessionMode, sessionTargetBinding,
  type SessionMode, type SessionTargetBinding,
} from './session-target';
import { signSessionTicket } from './session-ticket-signing';

export {
  SESSION_TICKET_AUDIENCE, SESSION_TICKET_ISSUER, SESSION_TICKET_SIGNING_INFO, SESSION_TICKET_TTL_MS,
  SESSION_TICKET_VERSION, sessionTicketClientIpHash, signSessionTicket, verifySessionTicket,
  type SessionTicketInput, type VerifiedSessionTicket, type VerifySessionTicketOptions,
} from './session-ticket-signing';

const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const BODY_MAX_BYTES = 8192;

export function clientAddress(request: Request): string {
  const value = request.headers.get('CF-Connecting-IP') ?? 'local';
  return /^[0-9A-Fa-f:.]{2,64}$/.test(value) ? value.toLowerCase() : 'unknown';
}

async function readTicketBody(request: Request): Promise<Record<string, unknown> | Response> {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) return jsonError('Expected application/json', 415);
  const contentLength = Number(request.headers.get('Content-Length') ?? 0);
  if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > BODY_MAX_BYTES) return jsonError('Request body is too large', 413);
  try {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > BODY_MAX_BYTES) return jsonError('Request body is too large', 413);
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonError('Invalid JSON body', 400);
    return body as Record<string, unknown>;
  } catch {
    return jsonError('Invalid JSON body', 400);
  }
}

interface TicketRequestOptions {
  accountId: string;
  clientIp: string;
  locationHint?: SessionPlacementRegion;
  hostId?: string;
  mode?: SessionMode;
  binding?: SessionTargetBinding;
  sessionJti?: string | null;
  cliTokenId?: string;
  serverResolved?: boolean;
  authRevision?: number;
}

async function createSessionTicket(
  env: Env, options: TicketRequestOptions,
): Promise<{ sessionId: string; ticket: string; expiresAt: number } | Response> {
  const id = env.SSH_SESSIONS.newUniqueId();
  const sessionId = id.toString();
  // 这是该会话对象的首次 get()，locationHint 仅此时生效；实例创建后不能迁移机房。
  // S17：票据直接在 Worker 本地签名，不再为签票额外 fetch DO `/ticket`。
  env.SSH_SESSIONS.get(id, options.locationHint ? { locationHint: options.locationHint } : undefined);
  try {
    const signed = await signSessionTicket(env, {
      sessionId,
      accountId: options.accountId,
      clientIp: options.clientIp,
      ...(options.hostId ? { hostId: options.hostId } : {}),
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.binding ? { binding: options.binding } : {}),
      ...(options.sessionJti ? { sessionJti: options.sessionJti } : {}),
      ...(options.cliTokenId ? { cliTokenId: options.cliTokenId } : {}),
      ...(options.serverResolved ? { serverResolved: true } : {}),
      ...(options.authRevision !== undefined ? { authRevision: options.authRevision } : {}),
    });
    return { sessionId, ticket: signed.ticket, expiresAt: signed.expiresAt };
  } catch {
    return jsonError('Unable to create a session ticket', 503);
  }
}

export async function issueSessionTicket(
  request: Request, env: Env, accountId: string, cliToken?: CliTokenContext, sessionJti?: string | null,
  authRevision?: number,
): Promise<Response> {
  const parsed = await readTicketBody(request);
  if (parsed instanceof Response) return parsed;
  const record = parsed;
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
    const context = await hostSessionContext(env, accountId, hostId, requestPlacementSource(request));
    if (cliToken && !context) return jsonError('主机不存在。', 404);
    locationHint = context?.placementHint;
    if (cliToken) {
      const targetBinding = sessionTargetBinding(context!.payload);
      if (!targetBinding) return jsonError('主机配置不完整，无法授权会话。', 500);
      binding = targetBinding;
    }
  }

  if (cliToken && !isCliTokenId(cliToken.id)) return jsonError('Unable to create a session ticket', 503);
  const created = await createSessionTicket(env, {
    accountId, clientIp: clientAddress(request),
    ...(locationHint ? { locationHint } : {}),
    ...(hostId ? { hostId } : {}),
    ...(cliToken && mode ? { mode } : {}),
    ...(cliToken && binding ? { binding } : {}),
    ...(cliToken ? { cliTokenId: cliToken.id.toLowerCase() } : {}),
    sessionJti,
    ...(authRevision !== undefined ? { authRevision } : {}),
  });
  if (created instanceof Response) return created;
  if (shouldAuditSessionCreate(env)) {
    await recordAudit(env, accountId, 'session.create', hostId ? 'host' : 'session', hostId, requestAuditSource(env, cliToken));
  }
  return secureResponse(Response.json(created, { headers: { 'Cache-Control': 'no-store' } }));
}

interface HostListRow { id: string; updated_at: number }

/**
 * 按名称解析主机 ID（只返回名称匹配的 ID，不返回凭据）。
 * 优先使用加密元数据索引；索引缺失/过期时回退解密该主机载荷取名称（调用方已通过 step-up）。
 */
async function resolveHostIdByName(
  env: Env, accountId: string, allowedHosts: readonly string[] | null, selector: string,
): Promise<{ id: string } | Response> {
  const rows: HostListRow[] = [];
  if (allowedHosts === null) {
    const page = await env.DB.prepare('SELECT id, updated_at FROM hosts WHERE account_id = ? ORDER BY updated_at DESC')
      .bind(accountId).all<HostListRow>();
    rows.push(...page.results);
  } else {
    for (let offset = 0; offset < allowedHosts.length; offset += 90) {
      const chunk = allowedHosts.slice(offset, offset + 90);
      const placeholders = chunk.map(() => '?').join(', ');
      const page = await env.DB.prepare(
        `SELECT id, updated_at FROM hosts WHERE account_id = ? AND id IN (${placeholders}) ORDER BY updated_at DESC`,
      ).bind(accountId, ...chunk).all<HostListRow>();
      rows.push(...page.results);
    }
  }
  let index: AccountMetadataIndex | null = null;
  try {
    index = await readMetadataIndex(env, accountId);
  } catch {
    index = null;
  }
  const matches: string[] = [];
  for (const row of rows) {
    let name: string | undefined;
    const entry = index?.hosts[row.id];
    if (entry && entry.updatedAt === row.updated_at) {
      name = entry.metadata.name;
    } else {
      try {
        const payloadRow = await env.DB.prepare('SELECT encrypted_payload FROM hosts WHERE id = ? AND account_id = ?')
          .bind(row.id, accountId).first<{ encrypted_payload: string }>();
        if (!payloadRow) continue;
        const payload = await decryptHost<HostPayload>(payloadRow.encrypted_payload, env, accountId, row.id);
        name = payload.name;
      } catch {
        continue;
      }
    }
    if (name === selector) matches.push(row.id.toLowerCase());
  }
  if (matches.length === 0) return jsonError('主机不存在。', 404);
  if (matches.length > 1) return jsonError('主机名不唯一，请使用主机 ID。', 400);
  return { id: matches[0] };
}

/**
 * POST /api/connect：CLI 单次往返建立连接。校验令牌动作/主机范围/模式，按读取凭据同等要求
 * 执行 step-up 与审计，由服务端解析主机与跳板链目标并签发绑定票据；响应只含公开主机元数据，
 * 绝不返回密码、私钥或口令。实际凭据解密在 SSHSessionDO 收到轻量 connect 报文后按票据账户执行。
 */
export async function resolveConnectSession(
  request: Request, env: Env, accountId: string, cliToken?: CliTokenContext, sessionJti?: string | null,
  authRevision?: number,
): Promise<Response> {
  const parsed = await readTicketBody(request);
  if (parsed instanceof Response) return parsed;
  const record = parsed;
  if (Object.keys(record).some((field) => field !== 'hostId' && field !== 'host' && field !== 'mode')) {
    return jsonError('Unsupported request field', 400);
  }
  if ((record.hostId === undefined) === (record.host === undefined)) {
    return jsonError('Expected either hostId or host', 400);
  }
  let requestedHostId: string | undefined;
  if (record.hostId !== undefined) {
    if (typeof record.hostId !== 'string' || !HOST_ID_PATTERN.test(record.hostId)) return jsonError('Invalid host identifier', 400);
    requestedHostId = record.hostId.toLowerCase();
  }
  let hostSelector: string | undefined;
  if (record.host !== undefined) {
    if (typeof record.host !== 'string' || record.host.length < 1 || record.host.length > 255 || /[\u0000-\u001f\u007f]/.test(record.host)) {
      return jsonError('Invalid host selector', 400);
    }
    hostSelector = record.host;
    if (requestedHostId === undefined && HOST_ID_PATTERN.test(hostSelector.trim())) {
      requestedHostId = hostSelector.trim().toLowerCase();
      hostSelector = undefined;
    }
  }
  const mode = record.mode;
  if (!isSessionMode(mode)) return jsonError('Invalid session mode', 400);

  if (cliToken) {
    const action = mode === 'connect' || mode === 'forward' ? 'connect' : mode;
    if (!cliTokenAllows(cliToken, action)) return jsonError('CLI 令牌没有执行此操作的权限。', 403);
    if (requestedHostId && !cliTokenAllowsHost(cliToken, requestedHostId)) return jsonError('CLI 令牌无权连接此主机。', 403);
  }

  let hostId = requestedHostId;
  if (!hostId) {
    // 按名称选择时只在令牌主机范围内匹配（与受限令牌的 GET /api/hosts 列表一致）。
    // 名称解析可能解密主机载荷，因此先要求 step-up。
    await requireStepUp(request, env, accountId);
    const resolved = await resolveHostIdByName(env, accountId, cliToken?.hostIds ?? null, hostSelector!);
    if (resolved instanceof Response) return resolved;
    hostId = resolved.id;
    if (cliToken && !cliTokenAllowsHost(cliToken, hostId)) return jsonError('CLI 令牌无权连接此主机。', 403);
  } else {
    const existing = await env.DB.prepare('SELECT id FROM hosts WHERE id = ? AND account_id = ?')
      .bind(hostId, accountId).first<{ id: string }>();
    if (!existing) return jsonError('主机不存在。', 404);
    // 解密主机/跳板机凭据与 /credentials 同级敏感：启用任意 MFA 因子时先验证 step-up。
    await requireStepUp(request, env, accountId);
  }
  const context = await hostSessionContext(env, accountId, hostId, requestPlacementSource(request));
  if (!context) return jsonError('主机不存在。', 404);
  const binding = sessionTargetBinding(context.payload);
  if (!binding) return jsonError('主机配置不完整，无法授权会话。', 500);

  const auditSource = requestAuditSource(env, cliToken);
  await recordAudit(env, accountId, 'host.credentials.read', 'host', hostId, auditSource);
  if (context.payload.jump) {
    await recordAudit(env, accountId, 'host.jump_credentials.read', 'host', hostId, auditSource);
  }

  if (cliToken && !isCliTokenId(cliToken.id)) return jsonError('Unable to create a session ticket', 503);
  const created = await createSessionTicket(env, {
    accountId, clientIp: clientAddress(request),
    ...(context.placementHint ? { locationHint: context.placementHint } : {}),
    hostId, mode, binding, sessionJti, serverResolved: true,
    ...(cliToken ? { cliTokenId: cliToken.id.toLowerCase() } : {}),
    ...(authRevision !== undefined ? { authRevision } : {}),
  });
  if (created instanceof Response) return created;
  if (shouldAuditSessionCreate(env)) {
    await recordAudit(env, accountId, 'session.create', 'host', hostId, auditSource);
  }
  const host = hostMetadata(hostId, context.payload as unknown as HostPayload, context.updatedAt);
  return secureResponse(Response.json({ ...created, mode, host }, { headers: { 'Cache-Control': 'no-store' } }));
}
