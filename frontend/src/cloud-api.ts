import { demoApiResult } from './demo-hosts';

import type { CloudHost, CloudHostJump, HostStatusResult, HostSystemInfo } from '../../src/shared/host-contracts';

export interface JumpHostInput {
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
  jump?: JumpHostInput;
}

/** 前端表单字段与 Worker 的 SSH 连接报文字段对齐。 */
export function toWireJump(jump: JumpHostInput): Record<string, unknown> {
  return {
    host: jump.host, port: jump.port, username: jump.username, authMethod: jump.authMethod,
    ...(jump.password !== undefined ? { password: jump.password } : {}),
    ...(jump.privateKey !== undefined ? { privateKey: jump.privateKey } : {}),
    ...(jump.certificate !== undefined ? { certificate: jump.certificate } : {}),
    ...(jump.keychainId !== undefined ? { keychainId: jump.keychainId } : {}),
    ...(jump.keyPassphrase !== undefined ? { keyPassphrase: jump.keyPassphrase } : {}),
    ...(jump.fingerprint ? { expectedFingerprint: jump.fingerprint } : {}),
    ...(jump.hostCaKey ? { hostCaKey: jump.hostCaKey } : {}),
    ...(jump.jump ? { jump: toWireJump(jump.jump) } : {}),
  };
}

export interface Credentials { password?: string; privateKey?: string; certificate?: string; keychainId?: string; keyPassphrase?: string }
export type HostInput = Omit<CloudHost, 'id' | 'location' | 'system' | 'hasCredential' | 'updatedAt' | 'jump'> & Credentials & {
  locationHost?: string;
  jump?: JumpHostInput;
};

export class APIError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  if (import.meta.env.DEV && new URLSearchParams(location.search).has('demo')) {
    const result = demoApiResult(path, method);
    if (result !== undefined) return result as T;
  }
  const response = await fetch(path, {
    method, credentials: 'same-origin', headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.headers.get('Content-Type')?.includes('application/json')) {
    window.dispatchEvent(new Event('auth-required'));
    throw new APIError('登录已过期，请重新登录。', 401);
  }
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event('auth-required'));
    throw new APIError(typeof data.error === 'string' ? data.error : '请求失败，请重试。', response.status);
  }
  return data as T;
}

export const listHosts = async (): Promise<CloudHost[]> => (await api<{ hosts: CloudHost[] }>('/api/hosts')).hosts;
export const hostCredentials = (id: string): Promise<Credentials> => api(`/api/hosts/${id}/credentials`, 'POST');
export const hostJumpCredentials = (id: string, hop = 0): Promise<Credentials> => api(`/api/hosts/${id}/jump-credentials${hop > 0 ? `?hop=${hop}` : ''}`, 'POST');

/** 读取指定跳板机（0 为第一跳）的加密凭据并与主机元数据合并为连接/表单输入。 */
export async function resolveJumpHostInput(id: string, jump: CloudHostJump, hop = 0): Promise<JumpHostInput> {
  const saved = await hostJumpCredentials(id, hop);
  return {
    host: jump.host, port: jump.port, username: jump.username,
    authMethod: jump.keychainId ? 'publickey' : jump.authMethod,
    ...(jump.keychainId ? { keychainId: jump.keychainId } : {}),
    ...(saved.password !== undefined ? { password: saved.password } : {}),
    ...(saved.privateKey !== undefined ? { privateKey: saved.privateKey } : {}),
    ...(saved.certificate !== undefined ? { certificate: saved.certificate } : {}),
    ...(saved.keyPassphrase !== undefined ? { keyPassphrase: saved.keyPassphrase } : {}),
    ...(jump.fingerprint ? { fingerprint: jump.fingerprint } : {}),
    ...(jump.hostCaKey ? { hostCaKey: jump.hostCaKey } : {}),
    ...(jump.jump ? { jump: await resolveJumpHostInput(id, jump.jump, hop + 1) } : {}),
  };
}

export function jumpAtHop<T extends { jump?: T }>(jump: T | undefined, hopIndex = 1): T | undefined {
  if (!Number.isInteger(hopIndex) || hopIndex < 1) return undefined;
  let current = jump;
  for (let index = 1; current && index < hopIndex; index++) current = current.jump;
  return current;
}

export function jumpHopCount(jump?: CloudHostJump): number {
  let count = 0;
  for (let hop = jump; hop; hop = hop.jump) count++;
  return count;
}

export const refreshHostLocation = async (id: string): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(`/api/hosts/${id}/location`, 'POST')).host;

export function isHostStatusResult(value: unknown): value is HostStatusResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return ['online', 'offline', 'unknown'].includes(result.status as string)
    && ['target', 'gateway', 'mesh'].includes(result.scope as string)
    && typeof result.host === 'string' && Number.isInteger(result.port)
    && (result.port as number) >= 1 && (result.port as number) <= 65535
    && typeof result.checkedAt === 'number' && Number.isFinite(result.checkedAt)
    && (result.latencyMs === undefined || (typeof result.latencyMs === 'number' && Number.isFinite(result.latencyMs) && result.latencyMs >= 0))
    && (result.detail === undefined || typeof result.detail === 'string');
}

export async function probeHostStatus(id: string): Promise<HostStatusResult> {
  const result = await api<unknown>(`/api/hosts/${id}/status`);
  if (!isHostStatusResult(result)) throw new APIError('在线状态检测暂不可用。', 502);
  return result;
}
export const updateHostSystem = async (id: string, system: HostSystemInfo): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(`/api/hosts/${id}/system`, 'POST', system)).host;
export const saveHost = async (input: HostInput, id?: string): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(id ? `/api/hosts/${id}` : '/api/hosts', id ? 'PUT' : 'POST', input)).host;
export const removeHost = (id: string): Promise<{ ok: boolean }> => api(`/api/hosts/${id}`, 'DELETE');

export interface KeychainKey { id: string; name: string; publicKey: string; fingerprint: string; certificate?: string; updatedAt: number }
export interface KeychainInput { name: string; privateKey?: string; publicKey?: string; generate?: boolean; passphrase?: string; certificate?: string }
export const listKeychain = async (): Promise<KeychainKey[]> => (await api<{ keys: KeychainKey[] }>('/api/keychain')).keys;
export const saveKeychainKey = async (input: KeychainInput, id?: string): Promise<KeychainKey> =>
  (await api<{ key: KeychainKey }>(id ? `/api/keychain/${id}` : '/api/keychain', id ? 'PUT' : 'POST', input)).key;
export const removeKeychainKey = (id: string): Promise<{ ok: boolean }> => api(`/api/keychain/${id}`, 'DELETE');
/** 导出私钥：加密私钥会附带口令，否则下载的文件无法使用。 */
export const exportKeychainKey = (id: string): Promise<{ privateKey: string; passphrase?: string; certificate?: string }> => api(`/api/keychain/${id}/private-key`, 'POST');
export const generateKeychainKey = (): Promise<{ privateKey: string; publicKey: string }> => api('/api/keychain/generate', 'POST', {});

export interface MeshNodeCreated { id: string; token: string; command: string }
export interface MeshNodeStatus { status: string; meshIp: string | null; originIp: string | null; coloName: string | null }
export const meshConfig = (): Promise<{ enabled: boolean }> => api('/api/mesh/config');
export const createMeshNode = (name: string): Promise<MeshNodeCreated> => api('/api/mesh/nodes', 'POST', { name });
export const getMeshNodeStatus = (id: string): Promise<MeshNodeStatus> => api(`/api/mesh/nodes/${id}`);
export const deleteMeshNode = (id: string): Promise<{ ok: boolean }> => api(`/api/mesh/nodes/${id}`, 'DELETE');
