import { ATTACH_TOKEN_PATTERN, type AuxiliaryAttachRegistry } from './attach-registry';
import { DOWNLOAD_REQUEST_ID_PATTERN, downloadContentDisposition } from './download-response';
import type { SessionMode, SessionTargetBinding } from './session-target';
import { logObservabilityEvent } from '../observability/log';
import { classifySftpError } from '../observability/classify';

export interface MainAttachment {
  role: 'main';
  phase: 'waiting' | 'connecting' | 'connected';
  allowedMode?: SessionMode;
  binding?: SessionTargetBinding;
  hostId?: string;
  jti?: string;
}
export interface SFTPAttachment { role: 'sftp'; phase: 'connected' }
export interface ProcessAttachment { role: 'process'; phase: 'connected' }
export type Attachment = MainAttachment | SFTPAttachment | ProcessAttachment;

/** Durable Object 中附着路由所需的最小状态面。 */
export interface AttachmentRouteContext {
  readonly id: { toString(): string };
  acceptWebSocket(webSocket: WebSocket): void;
}

export function isValidAttachUrl(
  value: string,
  token: string,
  pathname: '/api/sftp' | '/api/processes',
  sessionId: string,
): boolean {
  if (value.length > 2048) return false;
  try {
    const url = new URL(value, 'https://session.invalid');
    return value.startsWith(`${pathname}?`)
      && url.origin === 'https://session.invalid'
      && url.pathname === pathname
      && !url.hash
      && url.searchParams.get('token') === token
      && url.searchParams.get('session') === sessionId;
  } catch {
    return false;
  }
}

/** 浏览器原生下载：校验附着令牌后，把 SFTP 读取流直接作为 HTTP 响应返回。 */
export async function downloadSFTP(
  request: Request,
  attachments: AuxiliaryAttachRegistry,
): Promise<Response> {
  if (request.method !== 'GET') return Response.json({ error: 'Method not allowed' }, { status: 405 });
  const token = request.headers.get('x-sftp-attach-token');
  if (!token || !ATTACH_TOKEN_PATTERN.test(token)) {
    return Response.json({ error: 'Invalid SFTP attachment token' }, { status: 401 });
  }
  const attach = attachments.getValid(token);
  if (!attach) return Response.json({ error: 'Invalid SFTP attachment token' }, { status: 401 });
  if (!attach.session) return Response.json({ error: 'SSH session is still initializing' }, { status: 409 });
  const url = new URL(request.url);
  const path = url.searchParams.get('path') ?? '';
  const requestId = url.searchParams.get('requestId') ?? '';
  const kind = url.searchParams.get('kind');
  if (!path || !DOWNLOAD_REQUEST_ID_PATTERN.test(requestId) || (kind !== 'file' && kind !== 'folder')) {
    return Response.json({ error: 'Invalid download request' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  try {
    const download = await attach.session.openDownloadStream(requestId, kind, path);
    const headers = new Headers({
      'Content-Type': kind === 'folder' ? 'application/zip' : 'application/octet-stream',
      'Content-Disposition': downloadContentDisposition(download.filename),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (download.size !== null) headers.set('Content-Length', String(download.size));
    return new Response(download.stream, { status: 200, headers });
  } catch (error) {
    const classification = classifySftpError(error);
    logObservabilityEvent({
      event: 'sftp.download_failed',
      level: 'error',
      stage: 'sftp_http',
      operation: 'download',
      errorKind: classification.errorKind,
      errorCode: classification.errorCode,
      retryable: classification.retryable,
    });
    return Response.json(
      { error: error instanceof Error ? error.message : 'Download failed' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}

export function attachSFTP(
  request: Request,
  attachments: AuxiliaryAttachRegistry,
  ctx: AttachmentRouteContext,
): Response {
  if (request.method !== 'GET') return Response.json({ error: 'Method not allowed' }, { status: 405 });
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return Response.json({ error: 'WebSocket upgrade required' }, { status: 426 });
  }
  const token = request.headers.get('x-sftp-attach-token');
  if (!token || !ATTACH_TOKEN_PATTERN.test(token)) {
    return Response.json({ error: 'Invalid SFTP attachment token' }, { status: 401 });
  }
  const attach = attachments.getValid(token);
  if (!attach) return Response.json({ error: 'Invalid SFTP attachment token' }, { status: 401 });
  if (!attach.session) return Response.json({ error: 'SSH session is still initializing' }, { status: 409 });

  // Keep the token valid after attach so the client can auto-reconnect
  // the file manager after a transient connection drop (e.g. code 1006).
  // It is deleted in cleanup() when the main SSH session closes.
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  ctx.acceptWebSocket(server);
  server.serializeAttachment({ role: 'sftp', phase: 'connected' } satisfies SFTPAttachment);
  attachments.attachWebSocket(server, attach.session, attach.mainWebSocket);
  try {
    attach.session.attachSFTPWebSocket(server);
  } catch (error) {
    attachments.cleanupWebSocket(server);
    try { server.close(1011, 'Unable to attach SFTP channel'); } catch { /* already closed */ }
    const classification = classifySftpError(error);
    logObservabilityEvent({
      event: 'sftp.attach_failed',
      level: 'error',
      stage: 'sftp_attach',
      errorKind: classification.errorKind,
      errorCode: classification.errorCode,
      retryable: classification.retryable,
    });
    return Response.json({ error: 'Unable to attach SFTP channel' }, { status: 500 });
  }
  return new Response(null, { status: 101, webSocket: client });
}

export function attachProcesses(
  request: Request,
  attachments: AuxiliaryAttachRegistry,
  ctx: AttachmentRouteContext,
): Response {
  if (request.method !== 'GET') return Response.json({ error: 'Method not allowed' }, { status: 405 });
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return Response.json({ error: 'WebSocket upgrade required' }, { status: 426 });
  }
  const token = request.headers.get('x-process-attach-token');
  if (!token || !ATTACH_TOKEN_PATTERN.test(token)) {
    return Response.json({ error: 'Invalid process attachment token' }, { status: 401 });
  }
  const attach = attachments.getValid(token);
  if (!attach) return Response.json({ error: 'Invalid process attachment token' }, { status: 401 });
  if (!attach.session) return Response.json({ error: 'SSH session is still initializing' }, { status: 409 });
  // Keep the token valid after attach so the client can auto-reconnect the process monitor.
  // It is deleted in cleanup() when the main SSH session closes.
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  ctx.acceptWebSocket(server);
  server.serializeAttachment({ role: 'process', phase: 'connected' } satisfies ProcessAttachment);
  attachments.attachWebSocket(server, attach.session, attach.mainWebSocket);
  attach.session.attachProcessWebSocket(server);
  return new Response(null, { status: 101, webSocket: client });
}

export function isSFTPWebSocket(ws: WebSocket, attachments: AuxiliaryAttachRegistry): boolean {
  if (attachments.hasSession(ws)) return true;
  const attachment = ws.deserializeAttachment() as Attachment | null;
  return attachment?.role === 'sftp';
}

export function isProcessWebSocket(ws: WebSocket, attachments: AuxiliaryAttachRegistry): boolean {
  if (attachments.hasSession(ws)) return true;
  const attachment = ws.deserializeAttachment() as Attachment | null;
  return attachment?.role === 'process';
}
