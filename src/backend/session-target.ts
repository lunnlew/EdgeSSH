import { MAX_JUMP_HOPS, type SSHConnectionConfig } from '../types';

export type SessionMode = 'connect' | 'exec' | 'sftp' | 'forward';
export const SESSION_MODES: readonly SessionMode[] = ['connect', 'exec', 'sftp', 'forward'];

export interface SessionTargetHop {
  host: string;
  port: number;
  username: string;
}

export interface SessionTargetBinding extends SessionTargetHop {
  jump: SessionTargetHop[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function isSessionMode(value: unknown): value is SessionMode {
  return typeof value === 'string' && (SESSION_MODES as readonly string[]).includes(value);
}

export function sessionModeForConfig(config: Pick<SSHConnectionConfig, 'mode'>): SessionMode {
  return config.mode ?? 'connect';
}

function normalizeHost(host: string): string {
  return host.trim().replace(/^\[|\]$/g, '').toLowerCase();
}

function validTargetCore(value: Record<string, unknown>): value is Record<string, unknown> & {
  host: string; port: number; username: string;
} {
  return typeof value.host === 'string' && value.host.trim().length > 0 && value.host.length <= 255
    && !/[\u0000-\u001f\u007f]/.test(value.host)
    && typeof value.port === 'number' && Number.isInteger(value.port) && value.port >= 1 && value.port <= 65535
    && typeof value.username === 'string' && value.username.length >= 1 && value.username.length <= 128
    && !/[\u0000\r\n]/.test(value.username);
}

/** 从已保存主机或连接报文提取标准化目标（忽略凭据、指纹等不影响授权目标的字段）。 */
export function sessionTargetBinding(value: unknown): SessionTargetBinding | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const root = value as Record<string, unknown>;
  if (!validTargetCore(root)) return null;
  const jump: SessionTargetHop[] = [];
  let next = root.jump;
  for (let depth = 0; next !== undefined; depth++) {
    if (depth >= MAX_JUMP_HOPS || !next || typeof next !== 'object' || Array.isArray(next)) return null;
    const hop = next as Record<string, unknown>;
    if (!validTargetCore(hop)) return null;
    jump.push({ host: normalizeHost(hop.host), port: hop.port, username: hop.username });
    next = hop.jump;
  }
  return { host: normalizeHost(root.host), port: root.port, username: root.username, jump };
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  try {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return toBase64Url(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}

export function encodeSessionTargetBinding(binding: SessionTargetBinding): string {
  return toBase64Url(encoder.encode(JSON.stringify(binding)));
}

function parseStoredBinding(parsed: unknown): SessionTargetBinding | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const jump = record.jump;
  if (!Array.isArray(jump) || jump.length > MAX_JUMP_HOPS) return null;
  if (Object.keys(record).some((key) => !['host', 'port', 'username', 'jump'].includes(key))) return null;
  for (const hop of jump) {
    if (!hop || typeof hop !== 'object' || Array.isArray(hop)) return null;
    const hopRecord = hop as Record<string, unknown>;
    if (Object.keys(hopRecord).some((key) => !['host', 'port', 'username'].includes(key))) return null;
    if (!validTargetCore(hopRecord)) return null;
    if (normalizeHost(hopRecord.host) !== hopRecord.host) return null;
  }
  if (!validTargetCore(record) || normalizeHost(record.host) !== record.host) return null;
  return {
    host: record.host,
    port: record.port,
    username: record.username,
    jump: jump.map((hop) => ({
      host: (hop as SessionTargetHop).host, port: (hop as SessionTargetHop).port, username: (hop as SessionTargetHop).username,
    })),
  };
}

export function isValidSessionTargetBinding(value: unknown): value is SessionTargetBinding {
  return parseStoredBinding(value) !== null;
}

export function decodeSessionTargetBinding(value: string): SessionTargetBinding | null {
  if (!value || value.length > 2048) return null;
  const bytes = fromBase64Url(value);
  if (!bytes) return null;
  try {
    return parseStoredBinding(JSON.parse(decoder.decode(bytes)));
  } catch {
    return null;
  }
}

function sameHop(a: SessionTargetHop, b: SessionTargetHop): boolean {
  return a.host === b.host && a.port === b.port && a.username === b.username;
}

export function sessionTargetMatches(config: SSHConnectionConfig, expected: SessionTargetBinding): boolean {
  const actual = sessionTargetBinding(config);
  if (!actual) return false;
  return sameHop(actual, expected)
    && actual.jump.length === expected.jump.length
    && actual.jump.every((hop, index) => sameHop(hop, expected.jump[index]));
}

/** 首次 connect 报文必须与签发票据时记录的会话模式和主机目标一致，防止替换目标或模式绕过令牌范围。 */
export function assertSessionAuthorized(
  config: SSHConnectionConfig,
  allowedMode?: SessionMode,
  binding?: SessionTargetBinding,
): void {
  if (allowedMode && sessionModeForConfig(config) !== allowedMode) {
    throw new Error('The session mode does not match the authorized CLI token scope');
  }
  if (binding && !sessionTargetMatches(config, binding)) {
    throw new Error('The connection target does not match the authorized CLI token host scope');
  }
}
