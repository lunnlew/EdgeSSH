import { toWireJump } from '../../shared/jump.ts';
import type { ConnectionConfig, ConnectionParams, ReconnectParams } from './session-types';

export function buildConnectionConfig(params: ConnectionParams, cols: number, rows: number): ConnectionConfig {
  const config: ConnectionConfig = {
    type: 'connect',
    host: params.host,
    port: params.port,
    username: params.username,
    authMethod: params.authMethod,
    cols,
    rows,
    term: params.term,
  };
  if (params.authMethod === 'password') config.password = params.password;
  else if (params.keychainId) config.keychainId = params.keychainId;
  else config.privateKey = params.privateKey;
  if (params.authMethod === 'publickey' && params.certificate) config.certificate = params.certificate;
  // 重连时口令必须一并回传，否则加密私钥会在第二次握手上解不开。
  if (params.authMethod === 'publickey' && params.keyPassphrase) config.keyPassphrase = params.keyPassphrase;
  if (params.expectedFingerprint) config.expectedFingerprint = params.expectedFingerprint;
  if (params.hostCaKey) config.hostCaKey = params.hostCaKey;
  if (params.record) config.record = true;
  if (params.jump) config.jump = toWireJump(params.jump);
  return config;
}

export function createSshSocketUrl(ticket: string, sessionId: string): URL {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = new URL('/api/ssh', location.href);
  url.protocol = protocol;
  url.searchParams.set('ticket', ticket);
  url.searchParams.set('session', sessionId);
  return url;
}

export interface SshReconnectHost {
  params(): ReconnectParams | null;
  issueTicket(signal: AbortSignal, hostId?: string): Promise<{ ticket: string; sessionId: string }>;
  setCurrentSessionId(sessionId: string): void;
  nextGeneration(): number;
  prepareSocket(ws: WebSocket, params: ReconnectParams): void;
  onOpen(ws: WebSocket, params: ReconnectParams, generation: number): void;
  handleSocketData(data: string | ArrayBuffer | Blob, ws: WebSocket, generation: number): Promise<void>;
  onSocketError(ws: WebSocket): void;
}

/** Factory that builds a fresh SSH WebSocket for reconnection attempts. */
export function createSshReconnectFactory(host: SshReconnectHost): () => Promise<WebSocket> {
  return async (): Promise<WebSocket> => {
    const params = host.params();
    if (!params) throw new Error('No connection parameters available for reconnect');
    const abortController = new AbortController();
    const { ticket, sessionId } = await host.issueTicket(abortController.signal, params.hostId);
    host.setCurrentSessionId(sessionId);

    const generation = host.nextGeneration();
    const ws = new WebSocket(createSshSocketUrl(ticket, sessionId));
    ws.binaryType = 'arraybuffer';

    ws.addEventListener('open', () => host.onOpen(ws, params, generation), { once: true });
    ws.addEventListener('message', (socketEvent) => {
      void host.handleSocketData(socketEvent.data as string | ArrayBuffer | Blob, ws, generation);
    });
    ws.addEventListener('error', () => host.onSocketError(ws));

    host.prepareSocket(ws, params);
    return ws;
  };
}
