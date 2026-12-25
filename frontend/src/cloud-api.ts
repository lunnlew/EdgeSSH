import { demoApiResult } from './demo-hosts';

export interface HostLocation {
  ip?: string; city: string; region?: string; country: string; countryCode: string; latitude: number; longitude: number;
}

export interface HostSystemInfo {
  family: 'linux' | 'darwin' | 'freebsd' | 'windows' | 'unknown';
  distribution: string;
  name: string;
  version: string;
  architecture: string;
}

export interface CloudHostJump {
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  keychainId?: string;
  certificate?: string;
  fingerprint: string;
  hostCaKey?: string;
  hasCredential: boolean;
}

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
}

export interface CloudHost {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  keychainId?: string;
  certificate?: string;
  initialCommand: string;
  termType: string;
  encoding: string;
  fingerprint: string;
  hostCaKey?: string;
  location: HostLocation | null;
  system: HostSystemInfo | null;
  hasCredential: boolean;
  jump?: CloudHostJump;
  updatedAt: number;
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
export const hostJumpCredentials = (id: string): Promise<Credentials> => api(`/api/hosts/${id}/jump-credentials`, 'POST');
export const refreshHostLocation = async (id: string): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(`/api/hosts/${id}/location`, 'POST')).host;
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
