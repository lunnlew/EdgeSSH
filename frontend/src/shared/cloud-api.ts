import { buildAuditQueryString, type AuditQueryFilters } from './audit-query';
import { bilingual } from './i18n';
import type { PasskeyCreationOptionsJSON, PasskeyRequestOptionsJSON } from './webauthn';
import { demoApiResult } from './demo-hosts';
import { cachedStepUpToken, clearStepUpToken, requestStepUpToken, STEP_UP_HEADER } from './step-up';

import type { CloudHost, CloudHostJump, HostHealthHistory, HostHealthRange, HostStatusResult, HostSystemInfo } from '../../../src/shared/host-contracts';
import type { KeychainDiagnosticsResult } from '../../../src/shared/keychain-diagnostics';
import type { JumpHostInput } from './jump';

export { jumpAtHop, jumpHopCount, toWireJump } from './jump';
export type { JumpHostInput } from './jump';

export interface Credentials { password?: string; privateKey?: string; certificate?: string; keychainId?: string; keyPassphrase?: string }
export type HostInput = Omit<CloudHost, 'id' | 'location' | 'system' | 'hasCredential' | 'updatedAt' | 'jump'> & Credentials & {
  locationHost?: string;
  jump?: JumpHostInput;
};

export class APIError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}

async function performRequest(
  path: string, method: string, body: unknown, withStepUp: boolean, extraHeaders?: Record<string, string>,
): Promise<Response> {
  const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const stepUpToken = withStepUp ? cachedStepUpToken() : null;
  if (stepUpToken) headers[STEP_UP_HEADER] = stepUpToken;
  return fetch(path, {
    method, credentials: 'same-origin',
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function readAPIResponse(response: Response): Promise<Record<string, unknown>> {
  if (!response.headers.get('Content-Type')?.includes('application/json')) {
    if (response.status === 401) {
      clearStepUpToken();
      window.dispatchEvent(new Event('auth-required'));
      throw new APIError(bilingual('登录已过期，请重新登录。', "Your sign-in has expired. Please sign in again."), 401);
    }
    throw new APIError(bilingual('请求失败，请重试。', "Request failed. Please try again."), response.status);
  }
  return await response.json() as Record<string, unknown>;
}

export interface ApiRequestOptions {
  /** 附加请求头（例如条件请求的 If-None-Match）。 */
  headers?: Record<string, string>;
}

export interface ApiResponse<T> {
  /** 200 等正常响应体；304 时为 null。 */
  data: T | null;
  /** 服务端返回 304 Not Modified（条件请求命中）。 */
  notModified: boolean;
  etag: string | null;
}

/**
 * 带自定义头与 304 识别的基础请求函数；常规调用方继续使用 `api<T>()`。
 * 304 不解析正文，返回 `{ notModified: true, etag }`。
 */
export async function apiRequest<T>(
  path: string, method = 'GET', body?: unknown, options: ApiRequestOptions = {},
): Promise<ApiResponse<T>> {
  if (import.meta.env.DEV && new URLSearchParams(location.search).has('demo')) {
    const result = demoApiResult(path, method, body);
    if (result !== undefined) return { data: result as T, notModified: false, etag: null };
  }
  const notModified = (response: Response): ApiResponse<T> => ({
    data: null, notModified: true, etag: response.headers.get('ETag'),
  });
  const send = () => performRequest(path, method, body, true, options.headers);
  let response = await send();
  if (response.status === 304) return notModified(response);
  let data = await readAPIResponse(response);
  if (response.status === 403 && (data.code === 'step_up_required' || data.stepUp === 'otp')) {
    const token = await requestStepUpToken();
    if (!token) throw new APIError(bilingual('已取消二次验证，请在需要时重试。', "Verification was cancelled. Try again when needed."), 403);
    response = await send();
    if (response.status === 304) return notModified(response);
    data = await readAPIResponse(response);
  }
  if (!response.ok) {
    if (response.status === 401) {
      clearStepUpToken();
      window.dispatchEvent(new Event('auth-required'));
    }
    throw new APIError(
      typeof data.error === 'string' ? data.error : bilingual('请求失败，请重试。', "Request failed. Please try again."),
      response.status,
      typeof data.code === 'string' ? data.code : undefined,
    );
  }
  return { data: data as T, notModified: false, etag: response.headers.get('ETag') };
}

export async function api<T>(
  path: string, method = 'GET', body?: unknown, options?: ApiRequestOptions,
): Promise<T> {
  const result = await apiRequest<T>(path, method, body, options);
  if (result.notModified || result.data === null) throw new APIError(bilingual('请求未修改。', "The request was not modified."), 304);
  return result.data;
}

interface HostListCache {
  etag: string;
  hosts: CloudHost[];
}
let hostListCache: HostListCache | null = null;

/** 测试隔离：清空主机列表的 ETag/数据缓存。 */
export function resetHostListCacheForTests(): void {
  hostListCache = null;
}

/**
 * 主机列表：保存上次 ETag 与数据，后续请求携带 If-None-Match；
 * 服务端返回 304 时复用内存中的旧列表（不闪屏、不重复解析 JSON），200 时更新缓存与 ETag。
 */
export const listHosts = async (): Promise<CloudHost[]> => {
  const cached = hostListCache;
  const headers = cached ? { 'If-None-Match': cached.etag } : undefined;
  const result = await apiRequest<{ hosts: CloudHost[] }>('/api/hosts', 'GET', undefined, headers ? { headers } : {});
  if (result.notModified) {
    if (cached) {
      if (result.etag) cached.etag = result.etag;
      return cached.hosts;
    }
    // 缓存丢失但服务端仍返回 304：退化为一次无条件拉取。
    return listHosts();
  }
  const data = result.data!;
  hostListCache = result.etag ? { etag: result.etag, hosts: data.hosts } : null;
  return data.hosts;
};
export const getHost = async (id: string): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(`/api/hosts/${encodeURIComponent(id)}`)).host;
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
  if (!isHostStatusResult(result)) throw new APIError(bilingual('在线状态检测暂不可用。', "Online status checks are temporarily unavailable."), 502);
  return result;
}

/**
 * 批量探测主机端口状态（调用方按单次上限 50 台分批）；实现放在按需加载的独立 chunk 中，
 * 结果以主机 ID（小写）为键，服务端省略的主机（不存在/无权/单台失败）不会出现在返回对象中。
 */
export async function probeHostStatusBatch(ids: readonly string[]): Promise<Record<string, HostStatusResult>> {
  return (await import('./host-status-batch')).probeHostStatusBatch(ids);
}

/** 读取主机健康历史（在线率、延迟分位、离线事件）；只读 D1 索引。 */
export const getHostHealth = (id: string, range: HostHealthRange): Promise<HostHealthHistory> =>
  api<HostHealthHistory>(`/api/host-health/${encodeURIComponent(id)}?range=${encodeURIComponent(range)}`);

/** 运维状态中心（C-4）只读汇总响应；账号隔离，不含 Webhook URL 等敏感配置。 */
export interface OpsHostStatus {
  id: string;
  name: string;
  group: string;
  onlineRate: number | null;
  samples: number;
  offlineEvents: number;
  offlineDurationMs: number;
  status: 'online' | 'offline' | 'unknown';
  lastCheckedAt: number;
}
export interface OpsOfflineEvent {
  id: string;
  hostId: string;
  hostName: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  ongoing: boolean;
  samples: number;
  detail?: string;
  scope?: 'target' | 'gateway' | 'mesh';
}
export interface OpsFlaggedHost { id: string; name: string; group: string }
export interface OpsHostCertificateItem {
  hostId: string;
  hostName: string | null;
  group: string | null;
  keyType: string;
  state: 'valid' | 'expiring' | 'expired' | 'not-yet-valid' | 'invalid';
  validBeforeMs?: number;
  daysRemaining?: number;
  observedAt: number;
}
export interface OpsHostCertificateSummary {
  checked: number;
  expiring: number;
  expired: number;
  items: OpsHostCertificateItem[];
}
export interface OpsCertificateSummary {
  checked: number;
  expiring: number;
  expired: number;
  invalid: number;
  flagged: OpsFlaggedHost[];
  hostCertificates: OpsHostCertificateSummary;
}
export interface OpsCronTaskCounts {
  offline?: number;
  offlineCheckedAt?: number;
  certChecked?: number;
  certExpiring?: number;
  certExpired?: number;
  hostCertChecked?: number;
  hostCertExpiring?: number;
  hostCertExpired?: number;
}
export interface OpsCronTaskState {
  task: 'offline' | 'cert' | 'anomaly' | 'cleanup';
  lastRunAt: number | null;
  lastStatus: 'ok' | 'failed' | null;
  counts?: OpsCronTaskCounts;
}
export interface OpsScheduledTaskState {
  task: string;
  jobId: string | null;
  name: string;
  lastRunAt: number | null;
  lastStatus: 'ok' | 'failed' | 'refused' | 'skipped' | 'missing' | null;
}
export interface OpsStorageD1Summary {
  approximate: true;
  truncated: boolean;
  rows: number;
  estimatedBytes: number;
  quotaBytes: number;
  ratio: number;
  warning: boolean;
}
export interface OpsStorageR2BucketUsage {
  bucket: 'RECORDINGS' | 'BACKUPS';
  configured: boolean;
  objects: number;
  bytes: number;
  truncated: boolean;
  unavailable: boolean;
}
export interface OpsStorageR2Summary {
  objects: number;
  bytes: number;
  truncated: boolean;
  buckets: OpsStorageR2BucketUsage[];
  quotaBytes: number;
  ratio: number;
  warning: boolean;
}
export interface OpsStorageSummary {
  d1: OpsStorageD1Summary;
  r2: OpsStorageR2Summary;
  warningRatio: number;
  cached: boolean;
  cacheTtlMs: number;
  measuredAt: number;
}
export interface OpsStatusResponse {
  hostHealthEnabled: boolean;
  cronEnabled: boolean;
  hosts: OpsHostStatus[];
  offlineEvents: OpsOfflineEvent[];
  certificates: OpsCertificateSummary;
  cronTasks: OpsCronTaskState[];
  scheduledTasks: OpsScheduledTaskState[];
  /** 存储水位（B3）；旧服务端响应可能缺省。 */
  storage?: OpsStorageSummary;
  generatedAt: number;
}
export const getOpsStatus = (): Promise<OpsStatusResponse> => api('/api/ops/status');
export const updateHostSystem = async (id: string, system: HostSystemInfo): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(`/api/hosts/${id}/system`, 'POST', system)).host;
export const saveHost = async (input: HostInput, id?: string): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(id ? `/api/hosts/${id}` : '/api/hosts', id ? 'PUT' : 'POST', input)).host;
export interface HostTrustInput { fingerprint?: string; hostCaKey?: string; hostPublicKey?: string }
/** 仅更新主机信任元数据（known_hosts 导入应用），不提交也不改动凭据。 */
export const updateHostTrust = async (id: string, input: HostTrustInput): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(`/api/hosts/${encodeURIComponent(id)}/host-key`, 'POST', input)).host;
export const removeHost = (id: string): Promise<{ ok: boolean }> => api(`/api/hosts/${id}`, 'DELETE');

/** CSV 批量导入主机元数据（不含凭据）：成功计数 + 失败行回执（行号、名称、原因）。 */
export interface HostImportFailedRow { line: number; name: string; reason: string }
export interface HostImportResult { imported: number; total: number; failed: HostImportFailedRow[] }
export const importHosts = (csv: string): Promise<HostImportResult> => api('/api/hosts/import', 'POST', { csv });

export interface KeychainKey { id: string; name: string; publicKey: string; fingerprint: string; certificate?: string; updatedAt: number }
export interface KeychainInput { name: string; privateKey?: string; publicKey?: string; generate?: boolean; passphrase?: string; certificate?: string }
export const listKeychain = async (): Promise<KeychainKey[]> => (await api<{ keys: KeychainKey[] }>('/api/keychain')).keys;
export const saveKeychainKey = async (input: KeychainInput, id?: string): Promise<KeychainKey> =>
  (await api<{ key: KeychainKey }>(id ? `/api/keychain/${id}` : '/api/keychain', id ? 'PUT' : 'POST', input)).key;
export const removeKeychainKey = (id: string): Promise<{ ok: boolean }> => api(`/api/keychain/${id}`, 'DELETE');
/** 导出私钥：加密私钥会附带口令，否则下载的文件无法使用。 */
export const exportKeychainKey = (id: string): Promise<{ privateKey: string; passphrase?: string; certificate?: string }> => api(`/api/keychain/${id}/private-key`, 'POST');
export const generateKeychainKey = (): Promise<{ privateKey: string; publicKey: string }> => api('/api/keychain/generate', 'POST', {});
/** 密钥链一键体检：返回类型/位数/指纹、证书状态与引用主机，不含私钥或口令。 */
export const diagnoseKeychain = (): Promise<KeychainDiagnosticsResult> => api('/api/keychain/diagnostics');

export interface MeshNodeCreated { id: string; token: string; command: string }
export interface MeshNodeStatus { status: string; meshIp: string | null; originIp: string | null; coloName: string | null }
export const meshConfig = (): Promise<{ enabled: boolean }> => api('/api/mesh/config');
export const createMeshNode = (name: string): Promise<MeshNodeCreated> => api('/api/mesh/nodes', 'POST', { name });
export const getMeshNodeStatus = (id: string): Promise<MeshNodeStatus> => api(`/api/mesh/nodes/${id}`);
export const deleteMeshNode = (id: string): Promise<{ ok: boolean }> => api(`/api/mesh/nodes/${id}`, 'DELETE');

export interface SecurityPasskey { id: string; name: string; createdAt: number; lastUsedAt: number | null }
export interface SecurityRecoveryCodeStatus { enabled: boolean; total: number; remaining: number }
export interface SecurityOtpStatus {
  enabled: boolean;
  enabledAt?: number;
  passkeys?: SecurityPasskey[];
  recoveryCodes?: SecurityRecoveryCodeStatus;
}
export interface SecurityOtpSetup { secret: string; uri: string }
export const securityOtpStatus = (): Promise<SecurityOtpStatus> => api('/api/security/otp?full=1');
export const startSecurityOtpSetup = (): Promise<SecurityOtpSetup> => api('/api/security/otp/setup', 'POST', {});
export const enableSecurityOtp = (secret: string, code: string): Promise<SecurityOtpStatus> => api('/api/security/otp/enable', 'POST', { secret, code });
export const disableSecurityOtp = (code: string): Promise<SecurityOtpStatus> => api('/api/security/otp/disable', 'POST', { code });

export const startSecurityPasskeyRegistration = (): Promise<{ challengeId: string; publicKey: PasskeyCreationOptionsJSON }> =>
  api('/api/security/passkeys/options', 'POST', {});
export const registerSecurityPasskey = (input: { challengeId: string; name: string; credential: unknown }): Promise<{ passkey: SecurityPasskey }> =>
  api('/api/security/passkeys', 'POST', input);
export const removeSecurityPasskey = (id: string): Promise<{ ok: true; remaining: number }> =>
  api(`/api/security/passkeys/${encodeURIComponent(id)}`, 'DELETE');
export const securityRecoveryCodeStatus = (): Promise<SecurityRecoveryCodeStatus> => api('/api/security/recovery-codes');
export const generateSecurityRecoveryCodes = (): Promise<{ codes: string[]; remaining: number }> =>
  api('/api/security/recovery-codes/generate', 'POST', {});
export const requestSecurityStepUpPasskeyOptions = (): Promise<{ challengeId: string; publicKey: PasskeyRequestOptionsJSON }> =>
  api('/api/security/step-up/passkey/options', 'POST', {});
export const submitSecurityStepUp = (body: Record<string, unknown>): Promise<{ token: string; expiresIn: number }> =>
  api('/api/security/step-up', 'POST', body);

export interface AuditEntry {
  id: string;
  action: string;
  targetType: string;
  targetId: string | null;
  createdAt: number;
  source: string | null;
  /** 可选结构化摘要（C5，例如云端快照恢复各表计数与结果）。 */
  details?: string | null;
}
export interface AuditListResponse {
  entries: AuditEntry[];
  limit: number;
  pageSize?: number;
  offset?: number;
  total?: number;
  hasMore?: boolean;
  nextOffset?: number | null;
}
export interface AuditListOptions extends AuditQueryFilters {
  actions?: string[];
}
export const AUDIT_PAGE_SIZE = 50;
export const listAudit = (options: AuditListOptions = {}): Promise<AuditListResponse> => {
  const query = buildAuditQueryString({
    ...options,
    limit: options.limit ?? AUDIT_PAGE_SIZE,
    offset: options.offset ?? 0,
  });
  return api(`/api/audit${query}`);
};
export function auditExportPath(format: 'json' | 'csv', filters: AuditQueryFilters = {}): string {
  const query = buildAuditQueryString(filters);
  return `/api/audit/export${query}${query ? '&' : '?'}format=${format}`;
}
export async function fetchAuditExport(
  format: 'json' | 'csv', filters: AuditQueryFilters = {},
): Promise<{ filename: string; blob: Blob }> {
  const response = await fetch(auditExportPath(format, filters), { credentials: 'same-origin' });
  if (!response.ok) {
    let message = bilingual('导出审计记录失败，请重试。', "Failed to export audit entries. Please try again.");
    try {
      const data = await response.json() as { error?: string };
      if (typeof data.error === 'string' && data.error) message = data.error;
    } catch { /* 非 JSON 错误响应沿用默认文案。 */ }
    if (response.status === 401) {
      clearStepUpToken();
      window.dispatchEvent(new Event('auth-required'));
    }
    throw new APIError(message, response.status);
  }
  const disposition = response.headers.get('Content-Disposition') ?? '';
  const match = /filename="([^"]+)"/.exec(disposition);
  return {
    filename: match?.[1] ?? `edgessh-audit.${format}`,
    blob: await response.blob(),
  };
}

/** 云端加密备份（C5）的 API 客户端在 features/security/backup-api.ts：只有懒加载的安全面板使用，
 *  放在本模块会随入口 chunk 分发；这里导出底层请求工具供其复用。 */
export { performRequest };

export interface RecordingMetadata {
  id: string;
  hostId: string | null;
  sessionId: string | null;
  mode: 'terminal' | 'exec';
  storage: 'r2' | 'd1';
  status: 'complete' | 'truncated' | 'failed';
  sizeBytes: number;
  chunkCount: number;
  startedAt: number;
  endedAt: number;
  expiresAt: number;
  redactedCount: number;
  truncated: boolean;
}
export interface RecordingEvent { t: number; s: 't' | 'o' | 'e'; d: string }
export interface RecordingDetail { recording: RecordingMetadata; events: RecordingEvent[]; truncated: boolean }
export const listRecordings = (): Promise<{ recordings: RecordingMetadata[] }> => api('/api/recordings');
export const getRecording = (id: string): Promise<RecordingDetail> => api(`/api/recording/${encodeURIComponent(id)}`);

export type CliTokenAction = 'read' | 'connect' | 'exec' | 'sftp' | 'credentials' | 'manage';
export interface CliToken {
  id: string;
  name: string;
  actions: CliTokenAction[];
  hostIds: string[] | null;
  expiresAt: number;
  createdAt: number;
  lastUsedAt: number | null;
}
export interface CliTokenCreated extends CliToken { token: string }
export interface CreateCliTokenInput {
  name: string;
  actions: CliTokenAction[];
  hostIds: string[] | null;
  expiresInDays: number;
}
export const listCliTokens = async (): Promise<CliToken[]> =>
  (await api<{ tokens: CliToken[] }>('/api/cli-tokens')).tokens;
export const createCliToken = (input: CreateCliTokenInput): Promise<CliTokenCreated> =>
  api('/api/cli-tokens', 'POST', input);
export const revokeCliToken = (id: string): Promise<{ ok: boolean }> =>
  api(`/api/cli-tokens/${encodeURIComponent(id)}`, 'DELETE');
export const revokeCurrentSession = (): Promise<{ ok: boolean; redirect?: string }> =>
  api('/api/auth/session', 'DELETE');
