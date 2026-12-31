import { MAX_JUMP_HOPS, parseConnectMessage, type JumpConnectionConfig } from '../types';
import { isInternalTarget, isMeshAddress, isPrivateAddress } from '../backend/security';
import { APIError } from './http';
import type { CloudHost, CloudHostJump, HostLocation, HostSystemInfo, SessionPlacement } from '../shared/host-contracts';
import { isSessionPlacement } from './session-placement';
import { parseHostCaKey } from '../ssh/host-certificate';

export interface JumpPayload {
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  password?: string;
  privateKey?: string;
  certificate?: string;
  keychainId?: string;
  keyPassphrase?: string;
  fingerprint?: string;
  hostCaKey?: string;
  /** 可选的放置来源元数据：跳板机在载荷中通常只嵌套连接字段，旧数据/导入数据可能带有这些字段。 */
  hostId?: string;
  sessionPlacement?: SessionPlacement;
  location?: HostLocation | null;
  jump?: JumpPayload;
}

export interface HostPayload {
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  password?: string;
  privateKey?: string;
  certificate?: string;
  keychainId?: string;
  keyPassphrase?: string;
  initialCommand: string;
  termType: string;
  encoding: string;
  fingerprint: string;
  hostCaKey?: string;
  hostPublicKey?: string;
  location: HostLocation | null;
  sessionPlacement?: SessionPlacement;
  /** 可选的同账户主机 ID，仅用于会话放置位置推导（不参与 SSH 连接）。 */
  locationHostId?: string;
  locationHost?: string;
  locationCheckedAt?: number;
  system?: HostSystemInfo | null;
  tags?: string[];
  jump?: JumpPayload;
}
function safeJumpMetadata(jump: JumpPayload): CloudHostJump {
  return {
    host: jump.host, port: jump.port, username: jump.username, authMethod: jump.authMethod,
    ...(jump.keychainId ? { keychainId: jump.keychainId } : {}),
    ...(jump.certificate ? { certificate: jump.certificate } : {}),
    fingerprint: jump.fingerprint ?? '',
    ...(jump.hostCaKey ? { hostCaKey: jump.hostCaKey } : {}),
    hasCredential: jump.password !== undefined || Boolean(jump.privateKey) || Boolean(jump.keychainId),
    ...(jump.jump ? { jump: safeJumpMetadata(jump.jump) } : {}),
  };
}

export type HostDisplayMetadata = Omit<CloudHost, 'id' | 'updatedAt'>;

interface JumpReference { keychainId?: string; jump?: JumpReference }

/** 收集主机会明文元数据中的密钥链引用 ID（含跳板机链）；只含标识符，不含任何凭据。 */
export function collectKeychainRefs(payload: { keychainId?: string; jump?: JumpReference }): string[] {
  const refs = new Set<string>();
  for (let hop: JumpReference | undefined = payload; hop; hop = hop.jump) {
    if (typeof hop.keychainId === 'string' && hop.keychainId) refs.add(hop.keychainId);
  }
  return [...refs];
}

/** 列表/展示用的公开元数据；显式白名单字段，绝不包含密码、私钥、口令或跳板凭据。 */
export function publicHostMetadata(payload: HostPayload): HostDisplayMetadata {
  return {
    name: payload.name,
    group: payload.group,
    host: payload.host,
    port: payload.port,
    username: payload.username,
    authMethod: payload.authMethod,
    ...(payload.keychainId ? { keychainId: payload.keychainId } : {}),
    ...(payload.certificate ? { certificate: payload.certificate } : {}),
    initialCommand: payload.initialCommand,
    termType: payload.termType,
    encoding: payload.encoding,
    fingerprint: payload.fingerprint,
    ...(payload.hostCaKey ? { hostCaKey: payload.hostCaKey } : {}),
    ...(payload.hostPublicKey ? { hostPublicKey: payload.hostPublicKey } : {}),
    location: payload.location ?? null,
    sessionPlacement: payload.sessionPlacement ?? 'auto',
    ...(payload.locationHostId ? { locationHostId: payload.locationHostId } : {}),
    ...(payload.locationHost ? { locationHost: payload.locationHost } : {}),
    system: payload.system ?? null,
    ...(payload.tags?.length ? { tags: [...payload.tags] } : {}),
    ...(payload.jump ? { jump: safeJumpMetadata(payload.jump) } : {}),
    hasCredential: payload.password !== undefined || Boolean(payload.privateKey) || Boolean(payload.keychainId),
  };
}

export function hostMetadata(id: string, payload: HostPayload, updatedAt: number): CloudHost {
  return { ...publicHostMetadata(payload), id, updatedAt };
}

function text(body: Record<string, unknown>, key: string, max: number, fallback = ''): string {
  const value = body[key] ?? fallback;
  if (typeof value !== 'string' || value.length > max) throw new APIError(`${key} 格式无效。`);
  return value;
}

export const MAX_HOST_PUBLIC_KEY_BYTES = 8192;
const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/** 校验并规范化单行主机/CA 公钥；空字符串表示清除。 */
export function parseHostPublicKeyValue(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length > MAX_HOST_PUBLIC_KEY_BYTES || /[\r\n\0]/.test(trimmed)) {
    throw new APIError(`${label}格式无效，请填写单行 OpenSSH 公钥。`);
  }
  try {
    parseHostCaKey(trimmed);
  } catch {
    throw new APIError(`${label}格式无效，请填写单行 OpenSSH 公钥。`);
  }
  return trimmed;
}

export interface HostTrustUpdate {
  fingerprint?: string;
  hostCaKey?: string;
  hostPublicKey?: string;
}

/** 仅更新主机信任元数据（指纹 / CA 公钥 / 主机公钥），不触碰任何凭据。 */
export function validateHostTrustUpdate(body: Record<string, unknown>): HostTrustUpdate {
  const updates: HostTrustUpdate = {};
  if (body.fingerprint !== undefined) {
    if (typeof body.fingerprint !== 'string') throw new APIError('主机指纹必须使用 SHA256:base64 格式。');
    const fingerprint = body.fingerprint.trim();
    if (fingerprint && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) {
      throw new APIError('主机指纹必须使用 SHA256:base64 格式。');
    }
    updates.fingerprint = fingerprint;
  }
  if (body.hostCaKey !== undefined) {
    if (typeof body.hostCaKey !== 'string') throw new APIError('主机 CA 公钥格式无效。');
    updates.hostCaKey = parseHostPublicKeyValue(body.hostCaKey, '主机 CA 公钥');
  }
  if (body.hostPublicKey !== undefined) {
    if (typeof body.hostPublicKey !== 'string') throw new APIError('主机公钥格式无效。');
    updates.hostPublicKey = parseHostPublicKeyValue(body.hostPublicKey, '主机公钥');
  }
  if (Object.keys(updates).length === 0) throw new APIError('没有需要更新的主机密钥信息。');
  return updates;
}

export function systemInfo(body: Record<string, unknown>): HostSystemInfo {
  const family = body.family;
  if (!['linux', 'darwin', 'freebsd', 'windows', 'unknown'].includes(String(family))) throw new APIError('系统类型无效。');
  return {
    family: family as HostSystemInfo['family'],
    distribution: text(body, 'distribution', 40).toLowerCase(),
    name: text(body, 'name', 120),
    version: text(body, 'version', 80),
    architecture: text(body, 'architecture', 32),
  };
}

function toJumpPayload(jump: JumpConnectionConfig): JumpPayload {
  return {
    host: jump.host, port: jump.port, username: jump.username, authMethod: jump.authMethod,
    ...(jump.password !== undefined ? { password: jump.password } : {}),
    ...(jump.privateKey !== undefined ? { privateKey: jump.privateKey } : {}),
    ...(jump.certificate !== undefined ? { certificate: jump.certificate } : {}),
    ...(jump.keychainId !== undefined ? { keychainId: jump.keychainId } : {}),
    ...(jump.keyPassphrase !== undefined ? { keyPassphrase: jump.keyPassphrase } : {}),
    fingerprint: jump.expectedFingerprint ?? '',
    ...(jump.hostCaKey !== undefined ? { hostCaKey: jump.hostCaKey } : {}),
    ...(jump.jump ? { jump: toJumpPayload(jump.jump) } : {}),
  };
}

function toJumpConnectInput(j: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'connect', host: j.host, port: j.port, username: j.username, authMethod: j.authMethod,
    ...(j.authMethod === 'publickey'
      ? {
        ...(j.keychainId !== undefined ? { keychainId: j.keychainId }
          : { privateKey: j.privateKey, ...(j.keyPassphrase !== undefined ? { keyPassphrase: j.keyPassphrase } : {}) }),
        ...(j.certificate !== undefined ? { certificate: j.certificate } : {}),
      }
      : { password: j.password, ...(j.certificate !== undefined ? { certificate: j.certificate } : {}) }),
    term: 'xterm-256color', expectedFingerprint: j.fingerprint || undefined,
    ...(j.hostCaKey !== undefined ? { hostCaKey: j.hostCaKey } : {}),
  };
}

function parseJumpChain(j: Record<string, unknown>, depth = 0): JumpConnectionConfig {
  if (depth >= MAX_JUMP_HOPS) throw new Error(`Too many jump hosts (max ${MAX_JUMP_HOPS})`);
  if (j.jump !== undefined && (!j.jump || typeof j.jump !== 'object' || Array.isArray(j.jump))) {
    throw new Error('Invalid jump host configuration');
  }
  const parsed = parseConnectMessage(toJumpConnectInput(j));
  if (parsed.authMethod === 'agent') throw new Error('SSH agent authentication is not supported with jump hosts');
  if (parsed.port === 25) throw new Error('Cloudflare Workers cannot connect to outbound TCP port 25');
  if (depth === 0) {
    if (isInternalTarget(parsed.host) || isMeshAddress(parsed.host)) throw new Error('The first jump host must be a public address');
  } else if (!isInternalTarget(parsed.host) || isMeshAddress(parsed.host)) {
    throw new Error('Nested jump hosts must be private internal targets');
  }
  const nested = j.jump !== undefined ? parseJumpChain(j.jump as Record<string, unknown>, depth + 1) : undefined;
  return {
    host: parsed.host, port: parsed.port, username: parsed.username,
    authMethod: parsed.authMethod as 'password' | 'publickey',
    ...(parsed.password !== undefined ? { password: parsed.password } : {}),
    ...(parsed.privateKey !== undefined ? { privateKey: parsed.privateKey } : {}),
    ...(parsed.certificate !== undefined ? { certificate: parsed.certificate } : {}),
    ...(parsed.keychainId !== undefined ? { keychainId: parsed.keychainId } : {}),
    ...(parsed.keyPassphrase !== undefined ? { keyPassphrase: parsed.keyPassphrase } : {}),
    ...(parsed.expectedFingerprint !== undefined ? { expectedFingerprint: parsed.expectedFingerprint } : {}),
    ...(parsed.hostCaKey !== undefined ? { hostCaKey: parsed.hostCaKey } : {}),
    ...(nested ? { jump: nested } : {}),
  };
}

export function connectionTrustSnapshot(payload: HostPayload | JumpPayload): string {
  return JSON.stringify({
    host: payload.host, port: payload.port, username: payload.username, authMethod: payload.authMethod,
    password: payload.password ?? null, privateKey: payload.privateKey ?? null,
    certificate: payload.certificate ?? null, keychainId: payload.keychainId ?? null,
    keyPassphrase: payload.keyPassphrase ?? null, fingerprint: payload.fingerprint ?? '',
    hostCaKey: payload.hostCaKey ?? null,
    jump: payload.jump ? JSON.parse(connectionTrustSnapshot(payload.jump)) : null,
  });
}

function parseJumpInput(value: unknown): JumpConnectionConfig | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new APIError('跳板机配置无效。');
  const j = value as Record<string, unknown>;
  try {
    return parseJumpChain(j);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.toLowerCase().includes('host ca key')) {
      throw new APIError('跳板机主机 CA 公钥格式无效，请填写单行 OpenSSH 公钥。');
    }
    if (message.includes('Nested jump hosts must be private internal targets')) {
      throw new APIError('上游跳板机必须是私网 IP 或内部域名。');
    }
    if (message.includes('Too many jump hosts')) throw new APIError('跳板机链最多支持 4 跳。');
    if (message.includes('Jump host chain contains a loop')) throw new APIError('跳板机链不能包含重复的主机和端口。');
    if (message.includes('The first jump host must be a public address')) {
      throw new APIError('第一跳跳板机必须是公网主机。');
    }
    throw new APIError('跳板机必须是公网主机，并请检查端口、用户名、凭据和指纹格式。');
  }
}

export const MAX_HOST_TAGS = 20;
export const MAX_HOST_TAG_LENGTH = 32;

/** 规范化主机分组：与 validate 的分组规则一致（最长 40、裁剪空白、缺省「个人」）；批量修改复用同一规则。 */
export function normalizeHostGroup(value: unknown): string {
  const raw = value ?? '个人';
  if (typeof raw !== 'string' || raw.length > 40) throw new APIError('group 格式无效。');
  const group = raw.trim();
  return group || '个人';
}

/** 规范化主机标签：数组或逗号分隔字符串；去重、去空白，空值表示清除。 */
export function normalizeHostTags(value: unknown, fallback?: string[]): string[] | undefined {
  if (value === undefined) return fallback;
  if (value === null || value === '') return undefined;
  const raw = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(raw) || raw.length > MAX_HOST_TAGS) {
    throw new APIError(`主机标签最多 ${MAX_HOST_TAGS} 个，每个不超过 ${MAX_HOST_TAG_LENGTH} 个字符。`);
  }
  const tags: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new APIError('主机标签格式无效。');
    const tag = item.trim();
    if (!tag) continue;
    if (tag.length > MAX_HOST_TAG_LENGTH || /[\u0000-\u001f\u007f]/.test(tag)) {
      throw new APIError(`主机标签最多 ${MAX_HOST_TAGS} 个，每个不超过 ${MAX_HOST_TAG_LENGTH} 个字符。`);
    }
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags.length ? tags : undefined;
}

export function validate(body: Record<string, unknown>, previous?: HostPayload, hostId?: string): HostPayload {
  const authMethod = body.authMethod;
  const credential = authMethod === 'publickey'
    ? body.keychainId !== undefined ? { keychainId: body.keychainId, ...(body.privateKey !== undefined ? { privateKey: body.privateKey } : {}) }
      : body.privateKey !== undefined ? { privateKey: body.privateKey }
        : previous?.keychainId ? { keychainId: previous.keychainId } : { privateKey: previous?.privateKey }
    : { password: body.password ?? (previous && previous.authMethod === authMethod ? previous.password : undefined) };
  // 只有沿用同一私钥或密钥引用时才保留旧口令；更换凭据后不能把旧口令套给新密钥。
  const sameCredential = previous?.authMethod === 'publickey'
    && ('keychainId' in credential ? credential.keychainId === previous.keychainId
      : !previous.keychainId && credential.privateKey === previous.privateKey);
  const keyPassphrase = authMethod === 'publickey'
    ? ((typeof body.keyPassphrase === 'string' ? body.keyPassphrase : sameCredential ? previous?.keyPassphrase : undefined) || undefined)
    : undefined;
  if (body.certificate !== undefined && typeof body.certificate !== 'string') throw new APIError('SSH 证书格式无效。');
  const submittedCertificate = typeof body.certificate === 'string' ? body.certificate.trim() || undefined : undefined;
  if (authMethod === 'password' && submittedCertificate !== undefined) throw new APIError('SSH 证书只能用于公钥认证。');
  const certificate = authMethod === 'publickey'
    ? (typeof body.certificate === 'string' ? submittedCertificate : sameCredential ? previous?.certificate : undefined)
    : undefined;
  if (body.hostCaKey !== undefined && typeof body.hostCaKey !== 'string') throw new APIError('主机 CA 公钥格式无效。');
  const submittedHostCaKey = typeof body.hostCaKey === 'string' ? body.hostCaKey.trim() || undefined : undefined;
  const hostCaKey = typeof body.hostCaKey === 'string' ? submittedHostCaKey : previous?.hostCaKey;
  if (body.hostPublicKey !== undefined && typeof body.hostPublicKey !== 'string') throw new APIError('主机公钥格式无效。');
  const hostPublicKey = body.hostPublicKey === undefined
    ? previous?.hostPublicKey
    : parseHostPublicKeyValue(body.hostPublicKey, '主机公钥') || undefined;
  const jumpConfig = parseJumpInput(body.jump);
  let connection;
  try {
    connection = parseConnectMessage({
      type: 'connect', host: body.host, port: body.port, username: body.username, authMethod, ...credential,
      ...(certificate !== undefined ? { certificate } : {}),
      ...(keyPassphrase !== undefined ? { keyPassphrase } : {}),
      term: body.termType, expectedFingerprint: body.fingerprint || undefined,
      ...(hostCaKey !== undefined ? { hostCaKey } : {}),
      ...(jumpConfig ? { jump: jumpConfig } : {}),
    });
  } catch (error) {
    if (jumpConfig && error instanceof Error && error.message.includes('private internal target')) {
      throw new APIError('使用跳板机时，内网主机必须是私网 IP 或内部域名。');
    }
    if (error instanceof Error && error.message.toLowerCase().includes('host ca key')) {
      throw new APIError('主机 CA 公钥格式无效，请填写单行 OpenSSH 公钥。');
    }
    if (error instanceof Error && error.message.toLowerCase().includes('certificate')) {
      throw new APIError('SSH 证书格式无效，请填写用户证书公钥行。');
    }
    throw new APIError('请检查主机地址、端口、用户名、凭据和指纹格式。');
  }
  if (connection.port === 25 || connection.jump?.port === 25) throw new APIError('不支持端口 25。');
  const encoding = text(body, 'encoding', 20, 'utf-8');
  if (!['utf-8', 'gb18030', 'big5'].includes(encoding.toLowerCase())) throw new APIError('不支持此终端编码。');
  const requestedLocationHost = typeof body.locationHost === 'string' ? body.locationHost.trim() : '';
  const locationHost = requestedLocationHost && requestedLocationHost.length <= 253 && !isPrivateAddress(requestedLocationHost)
    ? requestedLocationHost
    : jumpConfig?.host ?? (previous?.host === connection.host ? previous?.locationHost : undefined);
  let sessionPlacement: SessionPlacement = previous?.sessionPlacement ?? 'auto';
  if (body.sessionPlacement !== undefined) {
    if (!isSessionPlacement(body.sessionPlacement)) throw new APIError('会话机房设置无效。');
    sessionPlacement = body.sessionPlacement;
  }
  let locationHostId = previous?.locationHostId;
  if (body.locationHostId !== undefined) {
    if (body.locationHostId === null || body.locationHostId === '') {
      locationHostId = undefined;
    } else if (typeof body.locationHostId !== 'string' || !HOST_ID_PATTERN.test(body.locationHostId.trim())) {
      throw new APIError('放置参考主机 ID 格式无效。');
    } else {
      locationHostId = body.locationHostId.trim().toLowerCase();
    }
  }
  if (locationHostId && hostId && locationHostId === hostId.toLowerCase()) {
    throw new APIError('放置参考主机不能指向当前主机自身。');
  }
  const tags = normalizeHostTags(body.tags, previous?.tags);
  return {
    name: text(body, 'name', 80, connection.host).trim() || connection.host,
    group: normalizeHostGroup(body.group),
    host: connection.host, port: connection.port, username: connection.username,
    authMethod: connection.authMethod as 'password' | 'publickey', password: connection.password, privateKey: connection.privateKey,
    certificate: connection.certificate,
    keychainId: connection.keychainId,
    keyPassphrase: connection.keyPassphrase,
    initialCommand: text(body, 'initialCommand', 4096), termType: connection.term,
    encoding, fingerprint: connection.expectedFingerprint ?? '',
    ...(hostCaKey !== undefined ? { hostCaKey } : {}),
    ...(hostPublicKey !== undefined ? { hostPublicKey } : {}),
    location: previous?.location ?? null,
    sessionPlacement,
    ...(locationHostId ? { locationHostId } : {}),
    ...(locationHost ? { locationHost } : {}),
    locationCheckedAt: previous?.locationCheckedAt,
    system: previous?.host === connection.host ? previous.system ?? null : null,
    ...(tags ? { tags } : {}),
    ...(connection.jump ? { jump: toJumpPayload(connection.jump) } : {}),
  };
}

