import type { Env, SSHConnectionConfig } from '../types';
import { parseConnectMessage } from '../types';
import { APIError } from '../accounts/http';
import { authProvider } from '../accounts/auth-provider';
import { workspaceState } from '../accounts/workspace';
import { auditRoute, recordAudit, requestAuditSource, AUDIT_MAX_OFFSET } from '../accounts/audit';
import {
  cliTokenAllows, cliTokenAllowsHost, verifyCliToken,
  type CliTokenAction, type CliTokenContext,
} from '../accounts/cli-tokens';
import { hostSessionContext } from '../accounts/session-placement';
import { listHostMetadata } from '../accounts/hosts';
import { batchRoute } from '../accounts/batch';
import {
  BATCH_HISTORY_TRUNCATION_MARKER, truncateHistoryOutput, type BatchJobDetail,
} from '../accounts/batch-history';
import { recordingRoute } from '../accounts/recording';
import { forwardRulesRoute } from '../accounts/forward-rules';
import { scheduledRoute } from '../schedule/scheduled-routes';
import { opsStatusRoute } from '../ops/ops-status';
import { backupsRoute } from '../backups/route';
import { hostHealthRoute } from '../health/host-health-route';
import { clientAddress } from '../backend/session-ticket';
import { enforceRateLimits, guardRateLimit, RATE_LIMIT_RULES } from '../rate-limit';
import { hostProbeTarget, probeHostTarget } from '../backend/host-status';
import { secureResponse } from '../http-security';
import type { SessionPlacementRegion, HostHealthRange } from '../shared/host-contracts';
import {
  MAX_EXEC_COMMAND_BYTES, MAX_EXEC_ENV_BYTES, MAX_EXEC_ENV_ENTRIES, MAX_EXEC_ENV_VALUE_BYTES,
  isValidExecEnvName,
} from '../exec-limits';
import { decodeBase64, encodeBase64 } from './encoding';
import {
  MCP_AUDIT_DEFAULT_LIMIT, MCP_AUDIT_MAX_ACTIONS, MCP_AUDIT_MAX_LIMIT, MCP_AUDIT_MAX_OFFSET,
  MCP_DEFAULT_EXEC_TIMEOUT_MS, MCP_DEFAULT_SFTP_TIMEOUT_MS, MCP_EXEC_MAX_OUTPUT_BYTES, MCP_EXEC_MAX_STDIN_BYTES,
  MCP_HISTORY_DEFAULT_LIMIT, MCP_HISTORY_DETAIL_MAX_BYTES, MCP_HISTORY_HOST_OUTPUT_BYTES, MCP_HISTORY_MAX_LIMIT,
  MCP_HISTORY_MAX_OFFSET, MCP_MAX_BODY_BYTES, MCP_MAX_HOSTS_PROBE, MCP_MAX_SESSION_AUDIT_LIMIT, MCP_MAX_TIMEOUT_MS,
  MCP_RUNBOOK_DEFAULT_CONCURRENCY, MCP_RUNBOOK_DEFAULT_OUTPUT_BYTES, MCP_RUNBOOK_DEFAULT_TASK_TIMEOUT_MS,
  MCP_RUNBOOK_DEFAULT_TOTAL_TIMEOUT_MS, MCP_RUNBOOK_MAX_CONCURRENCY, MCP_RUNBOOK_MAX_HOSTS,
  MCP_RUNBOOK_MAX_OUTPUT_BYTES, MCP_RUNBOOK_MAX_TASK_TIMEOUT_MS, MCP_RUNBOOK_MAX_TOTAL_TIMEOUT_MS,
  MCP_SFTP_MAX_FILE_BYTES,
} from './limits';
import {
  MCP_JSONRPC_ERRORS, MCP_PROTOCOL_VERSIONS, MCP_SERVER_INFO, MCP_TOOLS, MCP_TOOL_NAMES, rpcError, rpcResult,
  selectProtocolVersion, type JsonRpcId, type McpContent, type McpToolResult,
} from './protocol';

const encoder = new TextEncoder();
const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const ALLOWED_CONTENT_TYPES = new Set(['application/json', 'application/jsonrpc']);
const MCP_PATH = '/mcp';

const TOOL_ACTIONS: Record<string, CliTokenAction> = {
  exec: 'exec',
  runbook: 'exec',
  ls: 'sftp',
  read: 'sftp',
  get: 'sftp',
  put: 'sftp',
  forward: 'connect',
  hosts: 'read',
  health: 'read',
  recordings: 'read',
  audit: 'read',
  history: 'read',
  scheduled: 'read',
  scheduled_run: 'manage',
  ops: 'read',
  backups: 'read',
  session: 'manage',
};

const HEALTH_RANGES: readonly HostHealthRange[] = ['24h', '7d', '30d', '90d'];

class McpInvalidParams extends Error {}

type ToolArguments =
  | { tool: 'exec'; hostId: string; command: string; stdin?: string; timeoutMs: number; env?: Record<string, string> }
  | { tool: 'ls'; hostId: string; path: string; timeoutMs: number }
  | { tool: 'read'; hostId: string; path: string; timeoutMs: number }
  | { tool: 'get'; hostId: string; path: string; timeoutMs: number }
  | {
    tool: 'put'; hostId: string; path: string; content: string; encoding: 'utf8' | 'base64'; overwrite: boolean;
    timeoutMs: number;
  }
  | { tool: 'forward'; hostId: string; port: number; mode: 'trusted' | 'isolated'; name: string }
  | { tool: 'hosts'; hostId?: string; probe: boolean }
  | { tool: 'session'; limit: number }
  | {
    tool: 'runbook'; hostIds: string[]; command?: string; runbookId?: string; params: Record<string, string>;
    concurrency: number; timeoutMs: number; taskTimeoutMs: number; maxOutputBytes: number; confirmDangerous: boolean;
  }
  | { tool: 'health'; hostId: string; range: HostHealthRange }
  | { tool: 'recordings'; hostId?: string }
  | { tool: 'audit'; actions: string[]; from?: string; to?: string; limit: number; offset: number }
  | { tool: 'history'; jobId?: string; limit: number; offset: number }
  | { tool: 'scheduled'; jobId?: string; limit: number; offset: number }
  | { tool: 'scheduled_run'; jobId: string }
  | { tool: 'ops' }
  | { tool: 'backups' };

interface AuditRow {
  id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  created_at: number;
  source: string | null;
}

function rpcHttp(status: number, payload: unknown, headers?: Record<string, string>): Response {
  return secureResponse(Response.json(payload, {
    status,
    headers: { 'Cache-Control': 'no-store', ...headers },
  }));
}

function authFailure(message: string): Response {
  return rpcHttp(401, rpcError(null, MCP_JSONRPC_ERRORS.unauthorized, message), {
    'WWW-Authenticate': 'Bearer realm="edgessh-mcp"',
  });
}

function mapApiError(id: JsonRpcId | null, error: APIError): Response {
  if (error.status === 401) return rpcHttp(401, rpcError(id, MCP_JSONRPC_ERRORS.unauthorized, error.message));
  if (error.status === 403) return rpcHttp(403, rpcError(id, MCP_JSONRPC_ERRORS.forbidden, error.message));
  if (error.status === 404) return rpcHttp(404, rpcError(id, MCP_JSONRPC_ERRORS.notFound, error.message));
  if (error.status === 429) {
    return rpcHttp(429, rpcError(id, -32000, error.message), { 'Retry-After': '60' });
  }
  if (error.status === 400 || error.status === 413 || error.status === 415) {
    return rpcHttp(200, rpcError(id, MCP_JSONRPC_ERRORS.invalidParams, error.message));
  }
  if (error.status === 503) return rpcHttp(503, rpcError(id, MCP_JSONRPC_ERRORS.internalError, error.message));
  return rpcHttp(200, rpcError(id, -32000, error.message));
}

/** MCP 端点级限流 429：按 HTTP/MCP 约定返回 JSON-RPC error + Retry-After。 */
function rateLimitResponse(retryAfter: number): Response {
  return rpcHttp(429, rpcError(null, -32000, '请求过于频繁，请稍后再试。'), { 'Retry-After': String(retryAfter) });
}

function mediaType(request: Request): string {
  return (request.headers.get('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase();
}

function extractBearer(request: Request): string | null {
  const candidates = [request.headers.get('Authorization'), request.headers.get('X-MCP-Authorization')];
  for (const value of candidates) {
    if (!value) continue;
    const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
    if (match) return match[1]!;
  }
  return null;
}

async function readMcpBody(request: Request): Promise<unknown> {
  if (!request.body) throw new McpInvalidParams('请求内容不能为空。');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MCP_MAX_BODY_BYTES) {
      await reader.cancel();
      throw new McpBodyTooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new McpParseError();
  }
}

class McpBodyTooLarge extends Error {}
class McpParseError extends Error {}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new McpInvalidParams(`${label} 必须是 JSON 对象。`);
  }
  return value as Record<string, unknown>;
}

function ensureAllowed(record: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new McpInvalidParams(`不支持的参数：${key}`);
  }
}

function readString(
  record: Record<string, unknown>,
  key: string,
  options: {
    required?: boolean; allowEmpty?: boolean; maxLength?: number; maxBytes?: number;
  } = {},
): string | undefined {
  const value = record[key];
  if (value === undefined) {
    if (options.required) throw new McpInvalidParams(`${key} 不能为空。`);
    return undefined;
  }
  if (typeof value !== 'string') throw new McpInvalidParams(`${key} 必须是字符串。`);
  if (!options.allowEmpty && value.length === 0) throw new McpInvalidParams(`${key} 不能为空。`);
  if (value.includes('\0')) throw new McpInvalidParams(`${key} 不能包含 NUL 字符。`);
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    throw new McpInvalidParams(`${key} 超过长度限制。`);
  }
  if (options.maxBytes !== undefined && encoder.encode(value).byteLength > options.maxBytes) {
    throw new McpInvalidParams(`${key} 超过大小限制。`);
  }
  return value;
}

function readHostId(record: Record<string, unknown>, required: boolean): string | undefined {
  const value = record.hostId;
  if (value === undefined) {
    if (required) throw new McpInvalidParams('hostId 不能为空。');
    return undefined;
  }
  if (typeof value !== 'string' || !HOST_ID_PATTERN.test(value)) {
    throw new McpInvalidParams('hostId 必须是已保存主机的 UUID。');
  }
  return value.toLowerCase();
}

function readJobId(record: Record<string, unknown>, required: boolean): string | undefined {
  const value = record.jobId;
  if (value === undefined) {
    if (required) throw new McpInvalidParams('jobId 不能为空。');
    return undefined;
  }
  if (typeof value !== 'string' || !HOST_ID_PATTERN.test(value)) {
    throw new McpInvalidParams('jobId 必须是任务 UUID。');
  }
  return value.toLowerCase();
}

function readInteger(
  record: Record<string, unknown>, key: string, min: number, max: number, required = false,
): number | undefined {
  const value = record[key];
  if (value === undefined) {
    if (required) throw new McpInvalidParams(`${key} 不能为空。`);
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new McpInvalidParams(`${key} 必须是 ${min} 到 ${max} 的整数。`);
  }
  return value;
}

function readBoolean(record: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = record[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new McpInvalidParams(`${key} 必须是布尔值。`);
  return value;
}

function readPath(record: Record<string, unknown>, required: boolean, fallback?: string): string {
  const value = record.path;
  if (value === undefined) {
    if (!required) return fallback ?? '.';
    throw new McpInvalidParams('path 不能为空。');
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || value.includes('\0')) {
    throw new McpInvalidParams('path 必须是 1 到 4096 个字符的远程路径。');
  }
  return value;
}

function readExecEnv(record: Record<string, unknown>): Record<string, string> | undefined {
  if (record.env === undefined) return undefined;
  const raw = asRecord(record.env, 'env');
  const entries = Object.entries(raw);
  if (entries.length > MAX_EXEC_ENV_ENTRIES) throw new McpInvalidParams('env 条目过多。');
  const env: Record<string, string> = {};
  let totalBytes = 0;
  for (const [key, value] of entries) {
    if (!isValidExecEnvName(key)) throw new McpInvalidParams(`env 变量名无效：${key}`);
    if (typeof value !== 'string' || value.includes('\0')) throw new McpInvalidParams(`env 变量值无效：${key}`);
    const valueBytes = encoder.encode(value).byteLength;
    if (valueBytes > MAX_EXEC_ENV_VALUE_BYTES) throw new McpInvalidParams(`env 变量值过大：${key}`);
    totalBytes += encoder.encode(key).byteLength + valueBytes;
    if (totalBytes > MAX_EXEC_ENV_BYTES) throw new McpInvalidParams('env 超过大小限制。');
    env[key] = value;
  }
  return entries.length > 0 ? env : undefined;
}

/** runbook 主机选择器：与 /api/batch/exec 的 hosts 语义一致（ID 或唯一名称）。 */
function readHostSelectors(record: Record<string, unknown>): string[] {
  const raw = record.hostIds;
  if (raw === undefined) throw new McpInvalidParams('hostIds 不能为空。');
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MCP_RUNBOOK_MAX_HOSTS) {
    throw new McpInvalidParams(`hostIds 必须包含 1 到 ${MCP_RUNBOOK_MAX_HOSTS} 台主机。`);
  }
  const selectors: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new McpInvalidParams('hostIds 必须是主机 ID 或唯一名称的数组。');
    const selector = item.trim();
    if (!selector || selector.length > 255 || /[\u0000-\u001f\u007f]/.test(selector)) {
      throw new McpInvalidParams('hostIds 必须是主机 ID 或唯一名称的数组。');
    }
    selectors.push(selector);
  }
  return selectors;
}

function readRunbookParams(record: Record<string, unknown>): Record<string, string> {
  if (record.params === undefined) return {};
  const raw = asRecord(record.params, 'params');
  const entries = Object.entries(raw);
  if (entries.length > 64) throw new McpInvalidParams('params 参数过多。');
  const params: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (typeof value !== 'string') throw new McpInvalidParams(`参数 ${key} 的值必须是字符串。`);
    if (value.includes('\0')) throw new McpInvalidParams(`参数 ${key} 的值无效。`);
    params[key] = value;
  }
  return params;
}

function parseToolArguments(name: string, raw: Record<string, unknown>): ToolArguments {
  if (name === 'exec') {
    ensureAllowed(raw, ['hostId', 'command', 'stdin', 'timeoutMs', 'env']);
    const hostId = readHostId(raw, true)!;
    const command = readString(raw, 'command', {
      required: true, maxLength: 4096, maxBytes: MAX_EXEC_COMMAND_BYTES,
    })!;
    const stdin = readString(raw, 'stdin', { allowEmpty: true, maxBytes: MCP_EXEC_MAX_STDIN_BYTES });
    const timeoutMs = readInteger(raw, 'timeoutMs', 1000, MCP_MAX_TIMEOUT_MS) ?? MCP_DEFAULT_EXEC_TIMEOUT_MS;
    const env = readExecEnv(raw);
    return { tool: 'exec', hostId, command, timeoutMs, ...(stdin !== undefined ? { stdin } : {}), ...(env ? { env } : {}) };
  }
  if (name === 'ls' || name === 'read' || name === 'get') {
    ensureAllowed(raw, ['hostId', 'path', 'timeoutMs']);
    const hostId = readHostId(raw, true)!;
    const path = readPath(raw, name !== 'ls');
    const timeoutMs = readInteger(raw, 'timeoutMs', 1000, MCP_MAX_TIMEOUT_MS) ?? MCP_DEFAULT_SFTP_TIMEOUT_MS;
    return { tool: name, hostId, path, timeoutMs };
  }
  if (name === 'put') {
    ensureAllowed(raw, ['hostId', 'path', 'content', 'encoding', 'overwrite', 'timeoutMs']);
    const hostId = readHostId(raw, true)!;
    const path = readPath(raw, true);
    const content = readString(raw, 'content', { required: true, allowEmpty: true })!;
    const encodingRaw = raw.encoding ?? 'utf8';
    if (encodingRaw !== 'utf8' && encodingRaw !== 'base64') {
      throw new McpInvalidParams('encoding 仅支持 utf8 或 base64。');
    }
    const overwrite = readBoolean(raw, 'overwrite', false);
    const timeoutMs = readInteger(raw, 'timeoutMs', 1000, MCP_MAX_TIMEOUT_MS) ?? MCP_DEFAULT_SFTP_TIMEOUT_MS;
    return { tool: 'put', hostId, path, content, encoding: encodingRaw, overwrite, timeoutMs };
  }
  if (name === 'forward') {
    ensureAllowed(raw, ['hostId', 'port', 'mode', 'name']);
    const hostId = readHostId(raw, true)!;
    const port = readInteger(raw, 'port', 1, 65535, true)!;
    const modeRaw = raw.mode ?? 'isolated';
    if (modeRaw !== 'trusted' && modeRaw !== 'isolated') {
      throw new McpInvalidParams('mode 仅支持 trusted 或 isolated。');
    }
    const nameRaw = readString(raw, 'name', { maxLength: 80 });
    const name = nameRaw === undefined ? `MCP 转发 ${port}` : nameRaw.trim();
    if (!name || /[\u0000-\u001f\u007f]/.test(name)) throw new McpInvalidParams('name 格式无效。');
    return { tool: 'forward', hostId, port, mode: modeRaw, name };
  }
  if (name === 'hosts') {
    ensureAllowed(raw, ['hostId', 'probe']);
    const hostId = readHostId(raw, false);
    const probe = readBoolean(raw, 'probe', false);
    return { tool: 'hosts', probe, ...(hostId !== undefined ? { hostId } : {}) };
  }
  if (name === 'session') {
    ensureAllowed(raw, ['limit']);
    const limit = readInteger(raw, 'limit', 1, MCP_MAX_SESSION_AUDIT_LIMIT) ?? 20;
    return { tool: 'session', limit };
  }
  if (name === 'runbook') {
    ensureAllowed(raw, [
      'hostIds', 'command', 'runbookId', 'params', 'concurrency', 'timeoutMs', 'taskTimeoutMs',
      'maxOutputBytes', 'confirmDangerous',
    ]);
    const hostIds = readHostSelectors(raw);
    const command = readString(raw, 'command', { maxLength: 4096 });
    const runbookId = readString(raw, 'runbookId', { maxLength: 64 });
    if ((command === undefined) === (runbookId === undefined)) {
      throw new McpInvalidParams('command 与 runbookId 必须二选一。');
    }
    if (runbookId !== undefined && !HOST_ID_PATTERN.test(runbookId)) {
      throw new McpInvalidParams('runbookId 必须是已保存 runbook 的 UUID。');
    }
    const params = readRunbookParams(raw);
    const concurrency = readInteger(raw, 'concurrency', 1, MCP_RUNBOOK_MAX_CONCURRENCY) ?? MCP_RUNBOOK_DEFAULT_CONCURRENCY;
    const timeoutMs = readInteger(raw, 'timeoutMs', 1000, MCP_RUNBOOK_MAX_TOTAL_TIMEOUT_MS) ?? MCP_RUNBOOK_DEFAULT_TOTAL_TIMEOUT_MS;
    const taskTimeoutMs = readInteger(raw, 'taskTimeoutMs', 1000, MCP_RUNBOOK_MAX_TASK_TIMEOUT_MS) ?? MCP_RUNBOOK_DEFAULT_TASK_TIMEOUT_MS;
    const maxOutputBytes = readInteger(raw, 'maxOutputBytes', 1, MCP_RUNBOOK_MAX_OUTPUT_BYTES) ?? MCP_RUNBOOK_DEFAULT_OUTPUT_BYTES;
    const confirmDangerous = readBoolean(raw, 'confirmDangerous', false);
    return {
      tool: 'runbook', hostIds, params, concurrency, timeoutMs, taskTimeoutMs, maxOutputBytes, confirmDangerous,
      ...(command !== undefined ? { command } : {}),
      ...(runbookId !== undefined ? { runbookId } : {}),
    };
  }
  if (name === 'health') {
    ensureAllowed(raw, ['hostId', 'range']);
    const hostId = readHostId(raw, true)!;
    const rangeRaw = raw.range ?? '7d';
    if (typeof rangeRaw !== 'string' || !(HEALTH_RANGES as readonly string[]).includes(rangeRaw)) {
      throw new McpInvalidParams('range 仅支持 24h、7d、30d、90d。');
    }
    return { tool: 'health', hostId, range: rangeRaw as HostHealthRange };
  }
  if (name === 'recordings') {
    ensureAllowed(raw, ['hostId']);
    const hostId = readHostId(raw, false);
    return { tool: 'recordings', ...(hostId !== undefined ? { hostId } : {}) };
  }
  if (name === 'audit') {
    ensureAllowed(raw, ['actions', 'from', 'to', 'limit', 'offset']);
    const actions: string[] = [];
    if (raw.actions !== undefined) {
      if (!Array.isArray(raw.actions) || raw.actions.length === 0 || raw.actions.length > MCP_AUDIT_MAX_ACTIONS) {
        throw new McpInvalidParams(`actions 必须包含 1 到 ${MCP_AUDIT_MAX_ACTIONS} 个审计动作。`);
      }
      for (const item of raw.actions) {
        if (typeof item !== 'string' || !item.trim() || item.length > 64) {
          throw new McpInvalidParams('actions 包含无效的审计动作。');
        }
        actions.push(item.trim());
      }
    }
    const from = readString(raw, 'from', { maxLength: 40 });
    const to = readString(raw, 'to', { maxLength: 40 });
    const limit = readInteger(raw, 'limit', 1, MCP_AUDIT_MAX_LIMIT) ?? MCP_AUDIT_DEFAULT_LIMIT;
    const offset = readInteger(raw, 'offset', 0, MCP_AUDIT_MAX_OFFSET) ?? 0;
    return {
      tool: 'audit', actions, limit, offset,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    };
  }
  if (name === 'history' || name === 'scheduled') {
    ensureAllowed(raw, ['jobId', 'limit', 'offset']);
    const jobId = readJobId(raw, false);
    const limit = readInteger(raw, 'limit', 1, MCP_HISTORY_MAX_LIMIT) ?? MCP_HISTORY_DEFAULT_LIMIT;
    const offset = readInteger(raw, 'offset', 0, MCP_HISTORY_MAX_OFFSET) ?? 0;
    if (jobId !== undefined && (raw.limit !== undefined || raw.offset !== undefined)) {
      throw new McpInvalidParams('提供 jobId 查询详情时不能同时传入 limit 或 offset。');
    }
    return { tool: name, limit, offset, ...(jobId !== undefined ? { jobId } : {}) };
  }
  if (name === 'scheduled_run') {
    ensureAllowed(raw, ['jobId']);
    return { tool: 'scheduled_run', jobId: readJobId(raw, true)! };
  }
  if (name === 'ops' || name === 'backups') {
    ensureAllowed(raw, []);
    return { tool: name };
  }
  throw new McpInvalidParams(`未知工具：${name}`);
}

function assertHostScope(token: CliTokenContext, hostId: string): void {
  if (!cliTokenAllowsHost(token, hostId)) throw new APIError('CLI 令牌无权访问此主机。', 403);
}

function storedJumpToConnect(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const jump = value as Record<string, unknown>;
  const nested = storedJumpToConnect(jump.jump);
  return {
    host: jump.host, port: jump.port, username: jump.username, authMethod: jump.authMethod,
    ...(typeof jump.password === 'string' ? { password: jump.password } : {}),
    ...(typeof jump.privateKey === 'string' ? { privateKey: jump.privateKey } : {}),
    ...(typeof jump.certificate === 'string' ? { certificate: jump.certificate } : {}),
    ...(typeof jump.keychainId === 'string' ? { keychainId: jump.keychainId } : {}),
    ...(typeof jump.keyPassphrase === 'string' ? { keyPassphrase: jump.keyPassphrase } : {}),
    ...(typeof jump.fingerprint === 'string' && jump.fingerprint ? { expectedFingerprint: jump.fingerprint } : {}),
    ...(typeof jump.hostCaKey === 'string' && jump.hostCaKey ? { hostCaKey: jump.hostCaKey } : {}),
    ...(nested ? { jump: nested } : {}),
  };
}

function buildConnectConfig(payload: Record<string, unknown>, options: {
  mode: 'exec' | 'sftp'; command?: string; stdin?: string; env?: Record<string, string>; timeoutMs: number;
}): SSHConnectionConfig {
  const jump = storedJumpToConnect(payload.jump);
  const raw: Record<string, unknown> = {
    type: 'connect',
    host: payload.host,
    port: payload.port,
    username: payload.username,
    authMethod: payload.authMethod,
    ...(typeof payload.password === 'string' ? { password: payload.password } : {}),
    ...(typeof payload.privateKey === 'string' ? { privateKey: payload.privateKey } : {}),
    ...(typeof payload.certificate === 'string' ? { certificate: payload.certificate } : {}),
    ...(typeof payload.keychainId === 'string' ? { keychainId: payload.keychainId } : {}),
    ...(typeof payload.keyPassphrase === 'string' ? { keyPassphrase: payload.keyPassphrase } : {}),
    ...(typeof payload.fingerprint === 'string' && payload.fingerprint
      ? { expectedFingerprint: payload.fingerprint } : {}),
    ...(typeof payload.hostCaKey === 'string' && payload.hostCaKey ? { hostCaKey: payload.hostCaKey } : {}),
    ...(jump ? { jump } : {}),
    cols: 120,
    rows: 40,
    term: 'xterm-256color',
    mode: options.mode,
    timeoutMs: options.timeoutMs,
    ...(options.mode === 'exec'
      ? {
        command: options.command,
        maxOutputBytes: MCP_EXEC_MAX_OUTPUT_BYTES,
        ...(options.stdin !== undefined ? { stdin: true, maxStdinBytes: MCP_EXEC_MAX_STDIN_BYTES } : {}),
        ...(options.env ? { env: options.env } : {}),
      }
      : {}),
  };
  try {
    return parseConnectMessage(raw);
  } catch {
    throw new APIError('主机配置不完整，无法建立连接。', 500);
  }
}

async function loadHost(
  env: Env, accountId: string, hostId: string,
): Promise<{ payload: Record<string, unknown>; placementHint?: SessionPlacementRegion }> {
  const context = await hostSessionContext(env, accountId, hostId);
  if (!context) throw new APIError('主机不存在。', 404);
  return {
    payload: context.payload,
    ...(context.placementHint ? { placementHint: context.placementHint } : {}),
  };
}

async function runDoSession(
  env: Env,
  accountId: string,
  hostId: string,
  placementHint: SessionPlacementRegion | undefined,
  path: '/mcp-exec' | '/mcp-sftp',
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = env.SSH_SESSIONS.newUniqueId();
  const stub = env.SSH_SESSIONS.get(id, placementHint ? { locationHint: placementHint } : undefined);
  const response = await stub.fetch(new Request(`https://session.internal${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-account-id': accountId,
      'x-host-id': hostId,
    },
    body: JSON.stringify(body),
  }));
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const message = parsed && typeof parsed === 'object'
      && typeof (parsed as Record<string, unknown>).error === 'string'
      ? String((parsed as Record<string, unknown>).error)
      : `SSH 会话请求失败（${response.status}）。`;
    if (response.status === 403) throw new APIError(message, 403);
    throw new Error(message);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('SSH 会话返回了无效响应。');
  }
  return parsed as Record<string, unknown>;
}

function textResult(value: unknown): McpToolResult {
  return {
    content: [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    }],
  };
}

function mimeTypeFor(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.txt') || lower.endsWith('.log') || lower.endsWith('.md') || lower.endsWith('.conf')
    || lower.endsWith('.ini') || lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'text/plain';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

function resourceUri(hostId: string, path: string): string {
  const encoded = path.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  return `edgessh://host/${hostId}/file${encoded.startsWith('/') ? '' : '/'}${encoded}`;
}

async function runHostsTool(
  env: Env, accountId: string, token: CliTokenContext, args: Extract<ToolArguments, { tool: 'hosts' }>,
): Promise<McpToolResult> {
  if (args.hostId) assertHostScope(token, args.hostId);
  const hosts = await listHostMetadata(env, accountId, args.hostId ? [args.hostId] : token.hostIds, { syncIndex: false });
  if (args.hostId && hosts.length === 0) throw new APIError('主机不存在。', 404);
  if (!args.probe) return textResult({ hosts, total: hosts.length });
  const probeCount = Math.min(hosts.length, MCP_MAX_HOSTS_PROBE);
  const probed = await Promise.all(hosts.slice(0, probeCount).map(async (host) => ({
    ...host,
    status: await probeHostTarget(env, hostProbeTarget({
      host: host.host,
      port: host.port,
      ...(host.jump ? { jump: { host: host.jump.host, port: host.jump.port } } : {}),
    })),
  })));
  return textResult({
    hosts: [...probed, ...hosts.slice(probeCount)],
    total: hosts.length,
    probed: probeCount,
  });
}

async function runSessionTool(
  env: Env, accountId: string, token: CliTokenContext, args: Extract<ToolArguments, { tool: 'session' }>,
): Promise<McpToolResult> {
  const rows = await env.DB.prepare(
    `SELECT id, action, target_type, target_id, created_at, source FROM audit_log
     WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  ).bind(accountId, args.limit).all<AuditRow>();
  const audit = rows.results.map((row) => ({
    id: row.id,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    createdAt: row.created_at,
    source: row.source ?? null,
  }));
  return textResult({
    token: {
      id: token.id,
      name: token.name,
      actions: token.actions,
      hostIds: token.hostIds,
      expiresAt: token.expiresAt,
      createdAt: token.createdAt,
    },
    source: requestAuditSource(env, token),
    activeSessions: [],
    recentSessions: audit.filter((entry) => entry.action === 'session.create').slice(0, 10),
    audit,
    note: 'Remote MCP 为无状态模式：每次 exec/SFTP 调用按需创建一次性 SSH 会话并记录 mcp.tool.call 审计。',
  });
}

/**
 * runbook 工具：复用 /api/batch/exec 的授权、危险命令预检、step-up 与聚合审计路径。
 * - 令牌范围外的主机 ID 显式 403（名称选择器仅在令牌范围内解析，未知名称保持 404，不泄露存在性）；
 * - 危险命令在无 step-up 且未显式 confirmDangerous 时拒绝为 MCP isError 结果（不静默执行），
 *   与 /api/batch/exec 一样写入 dangerous_command 审计；
 * - 限流复用 batch-exec 规则（20 次/分钟，ip + account 维度），由 mcpRoute 在调用前检查。
 */
async function runRunbookTool(
  env: Env, accountId: string, token: CliTokenContext, args: Extract<ToolArguments, { tool: 'runbook' }>,
): Promise<McpToolResult> {
  for (const selector of args.hostIds) {
    if (
      HOST_ID_PATTERN.test(selector) && token.hostIds !== null
      && !cliTokenAllowsHost(token, selector.toLowerCase())
    ) {
      throw new APIError('CLI 令牌无权访问此主机。', 403);
    }
  }
  const body: Record<string, unknown> = {
    hostIds: args.hostIds,
    params: args.params,
    concurrency: args.concurrency,
    timeoutMs: args.timeoutMs,
    taskTimeoutMs: args.taskTimeoutMs,
    maxOutputBytes: args.maxOutputBytes,
    confirmDangerous: args.confirmDangerous,
  };
  if (args.command !== undefined) body.command = args.command;
  if (args.runbookId !== undefined) body.runbookId = args.runbookId;
  let response: Response;
  try {
    response = await batchRoute(new Request('https://edgessh.internal/api/batch/exec', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }), env, accountId, '/api/batch/exec', token);
  } catch (error) {
    if (error instanceof APIError) {
      // 危险命令拒绝（含已启用 TOTP 或 Passkey 时的 step-up 缺失）以 isError 结果返回，而不是 JSON-RPC 错误。
      if (error.status === 403 && (error.code === 'dangerous_command_confirmation_required' || error.code === 'step_up_required')) {
        return { content: [{ type: 'text', text: error.message }], isError: true };
      }
      if (error.status === 400) throw new McpInvalidParams(error.message);
    }
    throw error;
  }
  return textResult(await response.json());
}

/** health 工具：只读复用 GET /api/host-health/<hostId> 的范围校验、range 解析与历史聚合查询。 */
async function runHealthTool(
  env: Env, accountId: string, token: CliTokenContext, args: Extract<ToolArguments, { tool: 'health' }>,
): Promise<McpToolResult> {
  assertHostScope(token, args.hostId);
  const pathname = `/api/host-health/${args.hostId}`;
  const response = await hostHealthRoute(
    new Request(`https://edgessh.internal${pathname}?range=${args.range}`),
    env, accountId, pathname, token,
  );
  return textResult(await response.json());
}

/** recordings 工具：只读复用 /api/recordings 列表路由（令牌范围过滤在路由内完成），支持按主机过滤。 */
async function runRecordingsTool(
  env: Env, accountId: string, token: CliTokenContext, args: Extract<ToolArguments, { tool: 'recordings' }>,
): Promise<McpToolResult> {
  if (args.hostId) assertHostScope(token, args.hostId);
  const response = await recordingRoute(
    new Request('https://edgessh.internal/api/recordings'), env, accountId, '/api/recordings', token,
    { purgeExpired: false },
  );
  const data = await response.json() as { recordings?: Array<{ hostId?: string | null }> };
  const recordings = Array.isArray(data.recordings) ? data.recordings : [];
  const filtered = args.hostId ? recordings.filter((item) => item.hostId === args.hostId) : recordings;
  return textResult({ recordings: filtered, total: filtered.length });
}

/** audit 工具：只读复用 GET /api/audit 的过滤、时间窗与分页语义（动作/时间合法性由既有解析器校验）。 */
async function runAuditTool(
  env: Env, accountId: string, args: Extract<ToolArguments, { tool: 'audit' }>,
): Promise<McpToolResult> {
  const query = new URLSearchParams();
  for (const action of args.actions) query.append('action', action);
  if (args.from !== undefined) query.set('from', args.from);
  if (args.to !== undefined) query.set('to', args.to);
  query.set('limit', String(args.limit));
  if (args.offset > 0) query.set('offset', String(args.offset));
  const response = await auditRoute(
    new Request(`https://edgessh.internal/api/audit?${query.toString()}`), env, accountId, '/api/audit',
    { syncRetention: false },
  );
  return textResult(await response.json());
}

function toolResultBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value, null, 2)).byteLength;
}

/**
 * history 详情：C2 已把每主机输出截为持久化摘要；MCP 再限制每流与整个序列化响应。
 * 原 truncated 字段继续表示 C2 存储截断，mcpTruncated / mcpResponse.truncated 仅表示 MCP 额外限幅。
 */
function historyDetailResult(detail: BatchJobDetail): McpToolResult {
  let outputBytes = MCP_HISTORY_HOST_OUTPUT_BYTES;
  const markerBytes = encoder.encode(BATCH_HISTORY_TRUNCATION_MARKER).byteLength;
  for (;;) {
    // 截断标记计入每流上限，保证返回的 stdout/stderr 不超过声明的 hostOutputBytes。
    const contentBytes = Math.max(0, outputBytes - markerBytes);
    let truncated = false;
    const hosts = detail.hosts.map((host) => {
      const stdout = truncateHistoryOutput(host.stdout, contentBytes);
      const stderr = truncateHistoryOutput(host.stderr, contentBytes);
      const mcpTruncated = stdout !== host.stdout || stderr !== host.stderr;
      if (mcpTruncated) truncated = true;
      return { ...host, stdout, stderr, mcpTruncated };
    });
    const result = {
      job: detail.job,
      hosts,
      mcpResponse: {
        maxBytes: MCP_HISTORY_DETAIL_MAX_BYTES,
        hostOutputBytes: outputBytes,
        truncated,
      },
    };
    if (toolResultBytes(result) <= MCP_HISTORY_DETAIL_MAX_BYTES) return textResult(result);
    if (outputBytes === 0) {
      // 极端情况下元数据本身超限：不返回不完整的主机数组，而是显式声明已省略并给出任务摘要。
      const omitted = {
        job: detail.job,
        hosts: [],
        mcpResponse: {
          maxBytes: MCP_HISTORY_DETAIL_MAX_BYTES,
          hostOutputBytes: 0,
          truncated: true,
          omittedHosts: detail.hosts.length,
          reason: 'response_limit',
        },
      };
      if (toolResultBytes(omitted) <= MCP_HISTORY_DETAIL_MAX_BYTES) return textResult(omitted);
      throw new Error('历史任务摘要超过 MCP 响应上限。');
    }
    outputBytes = Math.floor(outputBytes / 2);
  }
}

/** history 工具：复用 batchRoute 的列表/详情语义，但关闭读取时过期清理，保证工具只读。 */
async function runHistoryTool(
  env: Env, accountId: string, token: CliTokenContext, args: Extract<ToolArguments, { tool: 'history' }>,
): Promise<McpToolResult> {
  const query = new URLSearchParams();
  if (args.jobId === undefined) {
    query.set('limit', String(args.limit));
    if (args.offset > 0) query.set('offset', String(args.offset));
  }
  const pathname = args.jobId === undefined ? '/api/batch/history' : `/api/batch/history/${args.jobId}`;
  const response = await batchRoute(
    new Request(`https://edgessh.internal${pathname}${query.size > 0 ? `?${query.toString()}` : ''}`),
    env, accountId, pathname, token, { purgeExpiredHistory: false },
  );
  const data = await response.json();
  return args.jobId === undefined ? textResult(data) : historyDetailResult(data as BatchJobDetail);
}

/** scheduled 工具：只读复用定时任务列表/详情；令牌主机范围过滤与详情越权由路由内统一处理。 */
async function runScheduledTool(
  env: Env, accountId: string, token: CliTokenContext, args: Extract<ToolArguments, { tool: 'scheduled' }>,
): Promise<McpToolResult> {
  const query = new URLSearchParams();
  if (args.jobId === undefined) {
    query.set('limit', String(args.limit));
    if (args.offset > 0) query.set('offset', String(args.offset));
  }
  const pathname = args.jobId === undefined ? '/api/scheduled/jobs' : `/api/scheduled/jobs/${args.jobId}`;
  const response = await scheduledRoute(
    new Request(`https://edgessh.internal${pathname}${query.size > 0 ? `?${query.toString()}` : ''}`),
    env, accountId, pathname, token,
  );
  return textResult(await response.json());
}

/** scheduled_run 工具：复用 REST 的手动立即执行入口；manage 权限由 MCP 令牌动作检查保证。 */
async function runScheduledRunTool(
  env: Env, accountId: string, token: CliTokenContext, args: Extract<ToolArguments, { tool: 'scheduled_run' }>,
): Promise<McpToolResult> {
  const pathname = `/api/scheduled/jobs/${args.jobId}/run`;
  const response = await scheduledRoute(
    new Request(`https://edgessh.internal${pathname}`, { method: 'POST' }), env, accountId, pathname, token,
  );
  return textResult(await response.json());
}

async function runOpsTool(
  env: Env, accountId: string, token: CliTokenContext,
): Promise<McpToolResult> {
  const response = await opsStatusRoute(
    new Request('https://edgessh.internal/api/ops/status'), env, accountId, token,
  );
  return textResult(await response.json());
}

/** backups 工具固定只调用 GET 列表；触发与下载留在 REST/网页的 manage + step-up 边界。 */
async function runBackupsTool(
  env: Env, accountId: string, token: CliTokenContext,
): Promise<McpToolResult> {
  const response = await backupsRoute(
    new Request('https://edgessh.internal/api/backups'), env, accountId, '/api/backups', token,
  );
  return textResult(await response.json());
}

async function runTool(
  args: ToolArguments, env: Env, accountId: string, token: CliTokenContext,
): Promise<McpToolResult> {
  if (args.tool === 'hosts') return await runHostsTool(env, accountId, token, args);
  if (args.tool === 'session') return await runSessionTool(env, accountId, token, args);
  if (args.tool === 'runbook') return await runRunbookTool(env, accountId, token, args);
  if (args.tool === 'health') return await runHealthTool(env, accountId, token, args);
  if (args.tool === 'recordings') return await runRecordingsTool(env, accountId, token, args);
  if (args.tool === 'audit') return await runAuditTool(env, accountId, args);
  if (args.tool === 'history') return await runHistoryTool(env, accountId, token, args);
  if (args.tool === 'scheduled') return await runScheduledTool(env, accountId, token, args);
  if (args.tool === 'scheduled_run') return await runScheduledRunTool(env, accountId, token, args);
  if (args.tool === 'ops') return await runOpsTool(env, accountId, token);
  if (args.tool === 'backups') return await runBackupsTool(env, accountId, token);

  assertHostScope(token, args.hostId);

  if (args.tool === 'forward') {
    let response: Response;
    try {
      response = await forwardRulesRoute(new Request('https://edgessh.internal/api/forward-rules', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: args.name, hostId: args.hostId, port: args.port, mode: args.mode }),
      }), env, accountId, '/api/forward-rules');
    } catch (error) {
      if (error instanceof APIError) {
        if (error.status === 400) throw new McpInvalidParams(error.message);
        if (error.status === 404) throw error;
        throw new Error(error.message);
      }
      throw error;
    }
    let data: { rule?: unknown } = {};
    try {
      data = await response.json<{ rule?: unknown }>();
    } catch {
      data = {};
    }
    return textResult({ rule: data.rule });
  }

  const { payload, placementHint } = await loadHost(env, accountId, args.hostId);

  if (args.tool === 'exec') {
    const config = buildConnectConfig(payload, {
      mode: 'exec',
      command: args.command,
      timeoutMs: args.timeoutMs,
      ...(args.stdin !== undefined ? { stdin: args.stdin } : {}),
      ...(args.env ? { env: args.env } : {}),
    });
    const result = await runDoSession(env, accountId, args.hostId, placementHint, '/mcp-exec', {
      config,
      ...(args.stdin !== undefined ? { stdin: args.stdin } : {}),
    });
    return textResult({
      hostId: args.hostId,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '',
      exitCode: typeof result.exitCode === 'number' ? result.exitCode : null,
      signal: typeof result.signal === 'string' ? result.signal : null,
    });
  }

  if (args.tool === 'put') {
    let contentBytes: Uint8Array;
    try {
      contentBytes = args.encoding === 'base64' ? decodeBase64(args.content) : encoder.encode(args.content);
    } catch {
      throw new McpInvalidParams('content 不是有效的 base64 内容。');
    }
    if (contentBytes.byteLength > MCP_SFTP_MAX_FILE_BYTES) {
      throw new McpInvalidParams('content 超过 MCP 传输大小限制。');
    }
    const config = buildConnectConfig(payload, { mode: 'sftp', timeoutMs: args.timeoutMs });
    const result = await runDoSession(env, accountId, args.hostId, placementHint, '/mcp-sftp', {
      config,
      operation: {
        type: 'put', path: args.path, contentBase64: encodeBase64(contentBytes), overwrite: args.overwrite,
      },
    });
    return textResult({
      hostId: args.hostId,
      path: typeof result.path === 'string' ? result.path : args.path,
      size: typeof result.size === 'number' ? result.size : contentBytes.byteLength,
    });
  }

  const config = buildConnectConfig(payload, { mode: 'sftp', timeoutMs: args.timeoutMs });
  const result = await runDoSession(env, accountId, args.hostId, placementHint, '/mcp-sftp', {
    config,
    operation: { type: args.tool, path: args.path },
  });

  if (args.tool === 'ls') {
    return textResult({
      hostId: args.hostId,
      path: typeof result.path === 'string' ? result.path : args.path,
      isTruncated: result.isTruncated === true,
      entries: Array.isArray(result.entries) ? result.entries : [],
    });
  }

  if (args.tool === 'read') {
    return textResult(typeof result.content === 'string' ? result.content : '');
  }

  if (typeof result.base64 !== 'string') throw new Error('SFTP 下载返回了无效响应。');
  const content: McpContent = {
    type: 'resource',
    resource: {
      uri: resourceUri(args.hostId, args.path),
      mimeType: mimeTypeFor(args.path),
      blob: result.base64,
    },
  };
  return { content: [content] };
}

async function executeTool(
  args: ToolArguments, env: Env, accountId: string, token: CliTokenContext,
): Promise<McpToolResult> {
  try {
    return await runTool(args, env, accountId, token);
  } catch (error) {
    if (error instanceof APIError || error instanceof McpInvalidParams) throw error;
    return {
      content: [{ type: 'text', text: error instanceof Error && error.message ? error.message : '工具执行失败。' }],
      isError: true,
    };
  }
}

function initializeResult(params: unknown): Record<string, unknown> {
  const record = params === undefined ? {} : asRecord(params, 'params');
  return {
    protocolVersion: selectProtocolVersion(record.protocolVersion),
    capabilities: { tools: { listChanged: false } },
    serverInfo: MCP_SERVER_INFO,
    instructions: 'EdgeSSH Remote MCP：使用 CLI 令牌（Authorization: Bearer <token>）调用 exec、runbook、ls、read、get、put、forward、hosts、health、recordings、audit、history、scheduled、ops、backups、session；scheduled_run 需要 manage。runbook 复用批量执行通道（受令牌主机范围约束，危险命令需显式确认），history/scheduled/ops/backups 为只读查询，history 详情额外受 MCP 响应限幅；每次调用写入 mcp.tool.call 审计。',
  };
}

export async function mcpRoute(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return rpcHttp(405, rpcError(null, MCP_JSONRPC_ERRORS.invalidRequest, 'MCP 端点只接受 POST 请求。'), {
      Allow: 'POST',
    });
  }
  if (!ALLOWED_CONTENT_TYPES.has(mediaType(request))) {
    return rpcHttp(415, rpcError(
      null, MCP_JSONRPC_ERRORS.invalidRequest, 'Content-Type 必须为 application/json 或 application/jsonrpc。',
    ));
  }
  // IP 维度限流：在令牌校验与 JSON-RPC 处理之前，保护 D1 令牌校验与后续 DO 调用。
  const ipOutcome = await enforceRateLimits(env, [
    { rule: RATE_LIMIT_RULES.mcp, dimension: 'ip', value: clientAddress(request) },
  ]);
  if (!ipOutcome.allowed) return rateLimitResponse(ipOutcome.retryAfter);
  const rawToken = extractBearer(request);
  if (!rawToken) return authFailure('缺少 Authorization: Bearer CLI 令牌。');
  let provider: 'cloudflare' | 'github';
  try {
    provider = authProvider(env);
  } catch (error) {
    const message = error instanceof APIError ? error.message : '登录方式配置无效。';
    return rpcHttp(503, rpcError(null, MCP_JSONRPC_ERRORS.internalError, message));
  }
  if (provider !== 'github') return authFailure('Remote MCP 仅在 GitHub 登录模式下可用。');
  let workspace: Awaited<ReturnType<typeof workspaceState>>;
  try {
    workspace = await workspaceState(env);
  } catch (error) {
    const message = error instanceof APIError ? error.message : '工作区状态不可用。';
    return rpcHttp(error instanceof APIError ? error.status : 500, rpcError(null, MCP_JSONRPC_ERRORS.internalError, message));
  }
  let verified: Awaited<ReturnType<typeof verifyCliToken>>;
  try {
    verified = await verifyCliToken(env, workspace.accountId, workspace.authRevision, rawToken);
  } catch {
    return rpcHttp(500, rpcError(null, MCP_JSONRPC_ERRORS.internalError, 'CLI 令牌校验失败。'));
  }
  if (!verified) return authFailure('CLI 令牌无效、已过期或已撤销。');

  // 鉴权后的令牌/账号维度限流：不存明文令牌，按账号（单管理员工作区）维度计数，
  // 在 JSON-RPC 处理（含请求体读取）之前检查，超限返回 429 + Retry-After。
  const accountOutcome = await enforceRateLimits(env, [
    { rule: RATE_LIMIT_RULES.mcpToken, dimension: 'account', value: workspace.accountId },
  ]);
  if (!accountOutcome.allowed) return rateLimitResponse(accountOutcome.retryAfter);

  let body: unknown;
  try {
    body = await readMcpBody(request);
  } catch (error) {
    if (error instanceof McpBodyTooLarge) {
      return rpcHttp(413, rpcError(null, MCP_JSONRPC_ERRORS.invalidRequest, '请求内容过大。'));
    }
    if (error instanceof McpParseError) {
      return rpcHttp(400, rpcError(null, MCP_JSONRPC_ERRORS.parseError, 'JSON 格式无效。'));
    }
    return rpcHttp(400, rpcError(null, MCP_JSONRPC_ERRORS.invalidRequest, '无法读取请求内容。'));
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return rpcHttp(400, rpcError(null, MCP_JSONRPC_ERRORS.invalidRequest, '无效的 JSON-RPC 请求。'));
  }
  const record = body as Record<string, unknown>;
  if (record.jsonrpc !== '2.0' || typeof record.method !== 'string' || record.method.length === 0) {
    return rpcHttp(400, rpcError(null, MCP_JSONRPC_ERRORS.invalidRequest, '无效的 JSON-RPC 请求。'));
  }
  const hasId = Object.prototype.hasOwnProperty.call(record, 'id') && record.id !== undefined;
  let id: JsonRpcId | null = null;
  if (hasId) {
    if (typeof record.id !== 'string' && typeof record.id !== 'number') {
      return rpcHttp(400, rpcError(null, MCP_JSONRPC_ERRORS.invalidRequest, '无效的 JSON-RPC id。'));
    }
    id = record.id;
  }
  // JSON-RPC 通知（例如 notifications/initialized）不返回响应体。
  if (!hasId) {
    return secureResponse(new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store' } }));
  }

  try {
    if (record.method === 'initialize') {
      return rpcHttp(200, rpcResult(id, initializeResult(record.params)));
    }
    if (record.method === 'ping') {
      return rpcHttp(200, rpcResult(id, {}));
    }
    if (record.method === 'tools/list') {
      return rpcHttp(200, rpcResult(id, { tools: MCP_TOOLS }));
    }
    if (record.method === 'tools/call') {
      const params = asRecord(record.params, 'params');
      ensureAllowed(params, ['name', 'arguments', '_meta']);
      const name = readString(params, 'name', { required: true, maxLength: 64 })!;
      if (!MCP_TOOL_NAMES.has(name)) throw new McpInvalidParams(`未知工具：${name}`);
      const rawArgs = params.arguments === undefined ? {} : asRecord(params.arguments, 'arguments');
      const args = parseToolArguments(name, rawArgs);
      // runbook 复用 batch-exec 限流规则（20 次/分钟）：在写审计与调用 DO 之前完成检查。
      if (name === 'runbook') {
        const limited = await guardRateLimit(env, [
          { rule: RATE_LIMIT_RULES.batchExec, dimension: 'ip', value: clientAddress(request) },
          { rule: RATE_LIMIT_RULES.batchExec, dimension: 'account', value: workspace.accountId },
        ]);
        if (limited) {
          throw new APIError('请求过于频繁，runbook 批量执行请稍后再试。', 429, 'rate_limited');
        }
      }
      await recordAudit(
        env, workspace.accountId, 'mcp.tool.call', 'mcp', name, requestAuditSource(env, verified.token),
      );
      const action = TOOL_ACTIONS[name]!;
      if (!cliTokenAllows(verified.token, action)) {
        throw new APIError('CLI 令牌没有执行此操作的权限。', 403);
      }
      const result = await executeTool(args, env, workspace.accountId, verified.token);
      return rpcHttp(200, rpcResult(id, result));
    }
    return rpcHttp(200, rpcError(id, MCP_JSONRPC_ERRORS.methodNotFound, `不支持的方法：${record.method}`));
  } catch (error) {
    if (error instanceof McpInvalidParams) {
      return rpcHttp(200, rpcError(id, MCP_JSONRPC_ERRORS.invalidParams, error.message));
    }
    if (error instanceof APIError) return mapApiError(id, error);
    return rpcHttp(200, rpcError(id, MCP_JSONRPC_ERRORS.internalError, 'MCP 工具执行失败。'));
  }
}

export const MCP_ROUTE_PATH = MCP_PATH;
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = MCP_PROTOCOL_VERSIONS;
