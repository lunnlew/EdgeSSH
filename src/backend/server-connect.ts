import { MAX_JUMP_HOPS, parseConnectMessage, type Env, type SSHConnectionConfig } from '../types';
import { decryptHost } from '../accounts/crypto';
import type { HostPayload, JumpPayload } from '../accounts/host-payload';

const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;

/**
 * 轻量 connect 报文（服务端解析凭据）：CLI 只发送主机引用与客户端选项，
 * 主机/跳板机凭据由 SSHSessionDO 按票据绑定的账户从 D1 读取并解密。
 */
export interface ServerConnectRequest {
  hostId?: string;
  host?: string;
  authMethod?: 'agent';
  agentPublicKey?: string;
  cols?: number;
  rows?: number;
  term?: string;
  expectedFingerprint?: string;
  jumpFingerprints?: Array<string | null>;
  mode?: 'forward' | 'exec' | 'sftp';
  command?: string;
  stdin?: boolean;
  maxOutputBytes?: number;
  maxStdinBytes?: number;
  env?: Record<string, string>;
  timeoutMs?: number;
  record?: boolean;
}

const SERVER_CONNECT_FIELDS = new Set([
  'type', 'hostId', 'host', 'authMethod', 'agentPublicKey', 'cols', 'rows', 'term',
  'expectedFingerprint', 'jumpFingerprints', 'mode', 'command', 'stdin', 'maxOutputBytes',
  'maxStdinBytes', 'env', 'timeoutMs', 'record',
]);

/**
 * 判断首个 connect 报文是否为轻量服务端解析形式。
 * 旧客户端/网页的报文必带 port/username/authMethod 与凭据字段且不含 hostId；
 * 轻量形式只带 hostId（或仅主机引用 host 且不带连接目标字段）。
 */
export function isServerResolvedConnectFrame(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  if (raw.type !== 'connect') return false;
  if (Object.prototype.hasOwnProperty.call(raw, 'hostId')) return true;
  return Object.prototype.hasOwnProperty.call(raw, 'host')
    && !Object.prototype.hasOwnProperty.call(raw, 'port')
    && !Object.prototype.hasOwnProperty.call(raw, 'username')
    && !Object.prototype.hasOwnProperty.call(raw, 'authMethod')
    && !Object.prototype.hasOwnProperty.call(raw, 'password')
    && !Object.prototype.hasOwnProperty.call(raw, 'privateKey')
    && !Object.prototype.hasOwnProperty.call(raw, 'keychainId')
    && !Object.prototype.hasOwnProperty.call(raw, 'jump');
}

/** 校验轻量 connect 报文字段；完整连接规则在解析已保存主机后由 parseConnectMessage 统一校验。 */
export function parseServerConnectMessage(value: unknown): ServerConnectRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid connect message');
  const raw = value as Record<string, unknown>;
  if (raw.type !== 'connect') throw new Error('The first message must be type "connect"');
  if (Object.keys(raw).some((field) => !SERVER_CONNECT_FIELDS.has(field))) throw new Error('Unsupported connection field');
  let hostId: string | undefined;
  if (raw.hostId !== undefined) {
    if (typeof raw.hostId !== 'string' || !HOST_ID_PATTERN.test(raw.hostId)) throw new Error('Invalid host identifier');
    hostId = raw.hostId.toLowerCase();
  }
  let host: string | undefined;
  if (raw.host !== undefined) {
    if (typeof raw.host !== 'string' || raw.host.length < 1 || raw.host.length > 255 || /[\u0000-\u001f\u007f]/.test(raw.host)) {
      throw new Error('Invalid host reference');
    }
    host = raw.host;
  }
  if (!hostId && !host) throw new Error('A host reference is required');
  if (raw.authMethod !== undefined && raw.authMethod !== 'agent') throw new Error('Invalid authentication method');
  const authMethod = raw.authMethod === 'agent' ? 'agent' as const : undefined;
  if (raw.agentPublicKey !== undefined) {
    if (typeof raw.agentPublicKey !== 'string') throw new Error('Invalid SSH agent public key');
    if (authMethod !== 'agent') throw new Error('An SSH agent public key requires agent authentication');
  }
  if (authMethod === 'agent' && raw.agentPublicKey === undefined) {
    throw new Error('SSH agent authentication requires an agent public key');
  }
  if (raw.expectedFingerprint !== undefined && (typeof raw.expectedFingerprint !== 'string' || !FINGERPRINT_PATTERN.test(raw.expectedFingerprint))) {
    throw new Error('Invalid host key fingerprint');
  }
  let jumpFingerprints: Array<string | null> | undefined;
  if (raw.jumpFingerprints !== undefined) {
    if (!Array.isArray(raw.jumpFingerprints) || raw.jumpFingerprints.length > MAX_JUMP_HOPS) {
      throw new Error('Invalid jump host key fingerprints');
    }
    jumpFingerprints = raw.jumpFingerprints.map((item) => {
      if (item === null) return null;
      if (typeof item !== 'string' || !FINGERPRINT_PATTERN.test(item)) throw new Error('Invalid jump host key fingerprint');
      return item;
    });
  }
  if (raw.mode !== undefined && (typeof raw.mode !== 'string' || !['forward', 'exec', 'sftp'].includes(raw.mode))) {
    throw new Error('Invalid connection mode');
  }
  return {
    ...(hostId ? { hostId } : {}),
    ...(host ? { host } : {}),
    ...(authMethod ? { authMethod } : {}),
    ...(typeof raw.agentPublicKey === 'string' ? { agentPublicKey: raw.agentPublicKey } : {}),
    ...(raw.cols !== undefined ? { cols: raw.cols as number } : {}),
    ...(raw.rows !== undefined ? { rows: raw.rows as number } : {}),
    ...(raw.term !== undefined ? { term: raw.term as string } : {}),
    ...(raw.expectedFingerprint !== undefined ? { expectedFingerprint: raw.expectedFingerprint as string } : {}),
    ...(jumpFingerprints ? { jumpFingerprints } : {}),
    ...(raw.mode !== undefined ? { mode: raw.mode as ServerConnectRequest['mode'] } : {}),
    ...(raw.command !== undefined ? { command: raw.command as string } : {}),
    ...(raw.stdin !== undefined ? { stdin: raw.stdin as boolean } : {}),
    ...(raw.maxOutputBytes !== undefined ? { maxOutputBytes: raw.maxOutputBytes as number } : {}),
    ...(raw.maxStdinBytes !== undefined ? { maxStdinBytes: raw.maxStdinBytes as number } : {}),
    ...(raw.env !== undefined ? { env: raw.env as Record<string, string> } : {}),
    ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs as number } : {}),
    ...(raw.record !== undefined ? { record: raw.record as boolean } : {}),
  };
}

function targetCredential(payload: HostPayload): Record<string, unknown> {
  if (payload.authMethod === 'publickey') {
    return {
      ...(payload.keychainId !== undefined ? { keychainId: payload.keychainId } : {}),
      ...(payload.privateKey !== undefined ? { privateKey: payload.privateKey } : {}),
      ...(payload.certificate !== undefined ? { certificate: payload.certificate } : {}),
      ...(payload.keyPassphrase !== undefined ? { keyPassphrase: payload.keyPassphrase } : {}),
    };
  }
  return {
    ...(payload.password !== undefined ? { password: payload.password } : {}),
    ...(payload.certificate !== undefined ? { certificate: payload.certificate } : {}),
  };
}

function jumpCredential(hop: JumpPayload): Record<string, unknown> {
  if (hop.authMethod === 'publickey') {
    return {
      ...(hop.keychainId !== undefined ? { keychainId: hop.keychainId } : {}),
      ...(hop.privateKey !== undefined ? { privateKey: hop.privateKey } : {}),
      ...(hop.certificate !== undefined ? { certificate: hop.certificate } : {}),
      ...(hop.keyPassphrase !== undefined ? { keyPassphrase: hop.keyPassphrase } : {}),
    };
  }
  return {
    ...(hop.password !== undefined ? { password: hop.password } : {}),
    ...(hop.certificate !== undefined ? { certificate: hop.certificate } : {}),
  };
}

function buildJump(khop: JumpPayload, index: number, overrides?: Array<string | null>): Record<string, unknown> {
  const override = overrides?.[index];
  const fingerprint = typeof override === 'string' && override ? override : (khop.fingerprint || undefined);
  const nested = khop.jump ? buildJump(khop.jump, index + 1, overrides) : undefined;
  return {
    host: khop.host, port: khop.port, username: khop.username, authMethod: khop.authMethod,
    ...jumpCredential(khop),
    ...(fingerprint ? { expectedFingerprint: fingerprint } : {}),
    ...(khop.hostCaKey ? { hostCaKey: khop.hostCaKey } : {}),
    ...(nested ? { jump: nested } : {}),
  };
}

/**
 * 按票据绑定的账户与主机 ID 解密已保存主机配置并构造 SSHConnectionConfig。
 * 凭据只在 Worker/DO 内使用，绝不回传客户端；客户端只能覆盖连接选项与 --agent 目标公钥。
 */
export async function resolveStoredHostConnection(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>,
  accountId: string,
  hostId: string,
  request: ServerConnectRequest,
): Promise<SSHConnectionConfig> {
  const normalizedHostId = hostId.toLowerCase();
  if (request.hostId !== undefined && request.hostId !== normalizedHostId) {
    throw new Error('The connection host does not match the session ticket');
  }
  const row = await env.DB.prepare('SELECT encrypted_payload FROM hosts WHERE id = ? AND account_id = ?')
    .bind(normalizedHostId, accountId).first<{ encrypted_payload: string }>();
  if (!row) throw new Error('主机不存在。');
  let payload: HostPayload;
  try {
    payload = await decryptHost<HostPayload>(row.encrypted_payload, env, accountId, normalizedHostId);
  } catch {
    throw new Error('主机配置解密失败。');
  }
  if (request.host !== undefined) {
    const reference = request.host.trim();
    if (reference.toLowerCase() !== normalizedHostId && reference !== payload.host && reference !== payload.name) {
      throw new Error('The connection host does not match the session ticket');
    }
  }
  const useAgent = request.authMethod === 'agent';
  const expectedFingerprint = request.expectedFingerprint
    ?? (payload.fingerprint ? payload.fingerprint : undefined);
  const rawConfig: Record<string, unknown> = {
    type: 'connect', host: payload.host, port: payload.port, username: payload.username,
    authMethod: useAgent ? 'agent' : payload.authMethod,
    ...(useAgent ? { agentPublicKey: request.agentPublicKey } : targetCredential(payload)),
    cols: request.cols ?? 120, rows: request.rows ?? 40,
    term: request.term ?? (payload.termType || 'xterm-256color'),
    ...(expectedFingerprint ? { expectedFingerprint } : {}),
    ...(payload.hostCaKey ? { hostCaKey: payload.hostCaKey } : {}),
    ...(payload.jump ? { jump: buildJump(payload.jump, 0, request.jumpFingerprints) } : {}),
    ...(request.mode !== undefined ? { mode: request.mode } : {}),
    ...(request.command !== undefined ? { command: request.command } : {}),
    ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
    ...(request.maxOutputBytes !== undefined ? { maxOutputBytes: request.maxOutputBytes } : {}),
    ...(request.maxStdinBytes !== undefined ? { maxStdinBytes: request.maxStdinBytes } : {}),
    ...(request.env !== undefined ? { env: request.env } : {}),
    ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
    ...(request.record !== undefined ? { record: request.record } : {}),
  };
  return parseConnectMessage(rawConfig);
}
