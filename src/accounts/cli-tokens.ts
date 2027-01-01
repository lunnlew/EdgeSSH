import { base64url } from 'jose';
import type { Env } from '../types.ts';
import { authProvider } from './auth-provider.ts';
import { recordAudit, requestAuditSource } from './audit.ts';
import { APIError, json, readJSON } from './http.ts';
import { workspaceState } from './workspace.ts';
import { logObservabilityEvent } from '../observability/log.ts';

export const CLI_TOKEN_ACTIONS = ['read', 'connect', 'exec', 'sftp', 'credentials', 'manage'] as const;
export type CliTokenAction = typeof CLI_TOKEN_ACTIONS[number];

export const CLI_TOKEN_PATTERN = /^edgessh_cli_[A-Za-z0-9_-]{43}$/;
/** CLI 令牌行 id（crypto.randomUUID 生成）；只在服务端内部头与会话元数据中传递，不含秘密。 */
export const CLI_TOKEN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CLI_TOKEN_MAX_ACTIVE = 50;
export const CLI_TOKEN_DEFAULT_DAYS = 30;
export const CLI_TOKEN_MAX_DAYS = 365;
/** 验证成功时 last_used_at 的最小写入间隔：窗口内只保留入口的一次读取，不追加 D1 写。 */
export const CLI_TOKEN_LAST_USED_THROTTLE_MS = 60_000;
const CLI_TOKEN_PREFIX = 'edgessh_cli_';
const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const encoder = new TextEncoder();

export interface CliTokenContext {
  id: string;
  name: string;
  actions: readonly CliTokenAction[];
  hostIds: readonly string[] | null;
  expiresAt: number;
  createdAt: number;
}

export type CliTokenMetadata = CliTokenContext;

export interface CliTokenListEntry extends CliTokenContext {
  lastUsedAt: number | null;
}

export interface CliTokenCreated extends CliTokenMetadata {
  token: string;
}

export interface VerifiedCliToken {
  username: string;
  token: CliTokenContext;
}

interface CliTokenRow {
  id: string;
  username: string;
  name: string;
  actions: string;
  host_ids: string | null;
  auth_revision: number;
  expires_at: number;
  created_at: number;
  last_used_at: number | null;
}

export interface CreateCliTokenInput {
  accountId: string;
  username: string;
  authRevision: number;
  name: string;
  actions: CliTokenAction[];
  hostIds: string[] | null;
  expiresInDays: number;
  now?: number;
}

export interface CreateCliTokenRequest {
  name: string;
  actions: CliTokenAction[];
  hostIds: string[] | null;
  expiresInDays: number;
}

export function cliTokenAllows(token: CliTokenContext | undefined, action: CliTokenAction): boolean {
  if (!token) return true;
  // manage 是工作区级高权限，仅允许全部主机范围；它同时覆盖连接、凭据读取等全部动作。
  return token.actions.includes('manage') || token.actions.includes(action);
}

export function isCliTokenId(value: unknown): value is string {
  return typeof value === 'string' && CLI_TOKEN_ID_PATTERN.test(value);
}

export function cliTokenAllowsConnection(token: CliTokenContext | undefined): boolean {
  return !token || cliTokenAllows(token, 'connect') || cliTokenAllows(token, 'exec') || cliTokenAllows(token, 'sftp');
}

export function cliTokenAllowsHost(token: CliTokenContext | undefined, hostId: string): boolean {
  if (!token || token.hostIds === null) return true;
  return token.hostIds.includes(hostId.toLowerCase());
}

export function assertCliTokenAction(
  token: CliTokenContext | undefined, action: CliTokenAction, message = 'CLI 令牌没有执行此操作的权限。',
): void {
  if (!cliTokenAllows(token, action)) throw new APIError(message, 403);
}

export function assertCliTokenConnection(token: CliTokenContext | undefined): void {
  if (!cliTokenAllowsConnection(token)) throw new APIError('CLI 令牌没有建立 SSH 会话的权限。', 403);
}

export function normalizeCliTokenName(value: unknown): string {
  if (typeof value !== 'string') throw new APIError('CLI 令牌名称不能为空，且不能超过 80 个字符或包含控制字符。');
  const name = value.trim();
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new APIError('CLI 令牌名称不能为空，且不能超过 80 个字符或包含控制字符。');
  }
  return name;
}

function normalizeActions(value: unknown): CliTokenAction[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > CLI_TOKEN_ACTIONS.length) {
    throw new APIError('请至少选择一个 CLI 令牌权限。');
  }
  const selected = new Set<CliTokenAction>();
  for (const item of value) {
    if (typeof item !== 'string' || !(CLI_TOKEN_ACTIONS as readonly string[]).includes(item)) {
      throw new APIError('CLI 令牌包含无效权限。');
    }
    if (selected.has(item as CliTokenAction)) throw new APIError('CLI 令牌权限不能重复。');
    selected.add(item as CliTokenAction);
  }
  if ([...selected].some((action) => action !== 'read')) selected.add('read');
  return CLI_TOKEN_ACTIONS.filter((action) => selected.has(action));
}

function normalizeHostIds(value: unknown, actions: readonly CliTokenAction[]): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > 200) {
    throw new APIError('主机范围必须选择至少一台主机，且不超过 200 台。');
  }
  const hosts = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !HOST_ID_PATTERN.test(item)) throw new APIError('主机范围包含无效的主机 ID。');
    const id = item.toLowerCase();
    if (hosts.has(id)) throw new APIError('主机范围不能包含重复主机。');
    hosts.add(id);
  }
  if (actions.includes('manage')) throw new APIError('manage 权限只能用于全部主机范围。');
  return [...hosts];
}

function normalizeExpiryDays(value: unknown): number {
  if (value === undefined) return CLI_TOKEN_DEFAULT_DAYS;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > CLI_TOKEN_MAX_DAYS) {
    throw new APIError('CLI 令牌有效期必须为 1 到 365 天的整数。');
  }
  return value;
}

export function parseCreateCliTokenBody(body: Record<string, unknown>): CreateCliTokenRequest {
  for (const field of Object.keys(body)) {
    if (!['name', 'actions', 'hostIds', 'expiresInDays'].includes(field)) throw new APIError('请求包含不支持的字段。');
  }
  const name = normalizeCliTokenName(body.name);
  const actions = normalizeActions(body.actions);
  const hostIds = normalizeHostIds(body.hostIds, actions);
  const expiresInDays = normalizeExpiryDays(body.expiresInDays);
  return { name, actions, hostIds, expiresInDays };
}

async function tokenHash(raw: string): Promise<string> {
  return base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(raw))));
}

function parseStoredActions(value: string): CliTokenAction[] | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > CLI_TOKEN_ACTIONS.length) return null;
    const actions = new Set<CliTokenAction>();
    for (const item of parsed) {
      if (typeof item !== 'string' || !(CLI_TOKEN_ACTIONS as readonly string[]).includes(item)) return null;
      actions.add(item as CliTokenAction);
    }
    return CLI_TOKEN_ACTIONS.filter((action) => actions.has(action));
  } catch {
    return null;
  }
}

function parseStoredHostIds(value: string | null): string[] | null | undefined {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 200) return undefined;
    const hosts: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string' || !HOST_ID_PATTERN.test(item)) return undefined;
      hosts.push(item.toLowerCase());
    }
    return hosts;
  } catch {
    return undefined;
  }
}

export async function createCliToken(
  env: Pick<Env, 'DB'>, input: CreateCliTokenInput,
): Promise<CliTokenCreated> {
  const now = input.now ?? Date.now();
  const raw = `${CLI_TOKEN_PREFIX}${base64url.encode(crypto.getRandomValues(new Uint8Array(32)))}`;
  const hash = await tokenHash(raw);
  const id = crypto.randomUUID();
  const expiresAt = now + input.expiresInDays * 24 * 60 * 60 * 1000;
  // 过期或属于旧登录版本的行在创建时清理；验证请求本身只读，不产生逐请求写入。
  await env.DB.prepare(
    'DELETE FROM cli_tokens WHERE account_id = ? AND (expires_at <= ? OR auth_revision != ?)',
  ).bind(input.accountId, now, input.authRevision).run();
  const result = await env.DB.prepare(
    `INSERT INTO cli_tokens
      (token_hash, id, account_id, username, name, actions, host_ids, auth_revision, expires_at, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM cli_tokens WHERE account_id = ?) < ?`,
  ).bind(
    hash, id, input.accountId, input.username, input.name, JSON.stringify(input.actions),
    input.hostIds === null ? null : JSON.stringify(input.hostIds),
    input.authRevision, expiresAt, now, input.accountId, CLI_TOKEN_MAX_ACTIVE,
  ).run();
  if (result.meta.changes !== 1) {
    throw new APIError(`每个账户最多同时保留 ${CLI_TOKEN_MAX_ACTIVE} 个有效 CLI 令牌，请先撤销不再使用的令牌。`, 409);
  }
  return {
    token: raw, id, name: input.name, actions: input.actions, hostIds: input.hostIds, expiresAt, createdAt: now,
  };
}

/**
 * 验证成功时低频记录最后使用时间：仅当行内为空或已超过节流窗口才执行条件 UPDATE，
 * 窗口内保持入口只有一次读取。条件 SQL 让多个 isolate 并发时也不会重复高频写入；
 * 写入失败只影响展示字段，不影响鉴权结果。
 */
async function touchCliTokenLastUsed(
  env: Pick<Env, 'DB'>, accountId: string, id: string, lastUsedAt: number | null | undefined, now: number,
): Promise<void> {
  const lastUsed = typeof lastUsedAt === 'number' && Number.isFinite(lastUsedAt) ? lastUsedAt : null;
  const threshold = now - CLI_TOKEN_LAST_USED_THROTTLE_MS;
  if (lastUsed !== null && lastUsed > threshold) return;
  try {
    await env.DB.prepare(
      `UPDATE cli_tokens SET last_used_at = ?
       WHERE id = ? AND account_id = ? AND (last_used_at IS NULL OR last_used_at <= ?)`,
    ).bind(now, id, accountId, threshold).run();
  } catch {
    logObservabilityEvent({
      event: 'cli-token.usage_update_failed',
      level: 'error',
      stage: 'cli_token',
      errorKind: 'storage',
      errorCode: 'usage_update_failed',
      retryable: true,
    });
  }
}

export async function verifyCliToken(
  env: Pick<Env, 'DB'>, accountId: string, authRevision: number, raw: string, now = Date.now(),
): Promise<VerifiedCliToken | null> {
  if (!CLI_TOKEN_PATTERN.test(raw)) return null;
  const row = await env.DB.prepare(
    `SELECT id, username, name, actions, host_ids, auth_revision, expires_at, created_at, last_used_at
     FROM cli_tokens WHERE token_hash = ? AND account_id = ?`,
  ).bind(await tokenHash(raw), accountId).first<CliTokenRow>();
  if (!row || !Number.isInteger(row.auth_revision) || row.auth_revision !== authRevision) return null;
  if (typeof row.expires_at !== 'number' || !Number.isFinite(row.expires_at) || row.expires_at <= now) return null;
  if (typeof row.id !== 'string' || typeof row.name !== 'string' || typeof row.username !== 'string'
    || !row.username || typeof row.created_at !== 'number') return null;
  const actions = parseStoredActions(row.actions);
  if (!actions) return null;
  const hostIds = parseStoredHostIds(row.host_ids);
  if (hostIds === undefined) return null;
  await touchCliTokenLastUsed(env, accountId, row.id, row.last_used_at, now);
  return {
    username: row.username,
    token: { id: row.id, name: row.name, actions, hostIds, expiresAt: row.expires_at, createdAt: row.created_at },
  };
}

interface CliTokenListRow {
  id: string;
  name: string;
  actions: string;
  host_ids: string | null;
  expires_at: number;
  created_at: number;
  last_used_at: number | null;
}

export async function listCliTokens(
  env: Pick<Env, 'DB'>, accountId: string, authRevision: number, now = Date.now(),
): Promise<CliTokenListEntry[]> {
  const rows = await env.DB.prepare(
    `SELECT id, name, actions, host_ids, expires_at, created_at, last_used_at
     FROM cli_tokens
     WHERE account_id = ? AND auth_revision = ? AND expires_at > ?
     ORDER BY created_at DESC, id`,
  ).bind(accountId, authRevision, now).all<CliTokenListRow>();
  const tokens: CliTokenListEntry[] = [];
  for (const row of rows.results) {
    const actions = parseStoredActions(row.actions);
    const hostIds = parseStoredHostIds(row.host_ids);
    if (!actions || hostIds === undefined) continue;
    const lastUsedAt = typeof row.last_used_at === 'number' && Number.isFinite(row.last_used_at)
      ? row.last_used_at : null;
    tokens.push({
      id: row.id, name: row.name, actions, hostIds, expiresAt: row.expires_at, createdAt: row.created_at, lastUsedAt,
    });
  }
  return tokens;
}

export async function revokeCliToken(env: Pick<Env, 'DB'>, accountId: string, id: string): Promise<boolean> {
  const result = await env.DB.prepare('DELETE FROM cli_tokens WHERE id = ? AND account_id = ?').bind(id, accountId).run();
  return result.meta.changes === 1;
}

interface CliTokenAccount {
  id: string;
  username: string;
  cliToken?: CliTokenContext;
}

export async function cliTokensRoute(
  request: Request, env: Env, account: CliTokenAccount, pathname: string,
): Promise<Response> {
  const provider = authProvider(env);
  if (provider !== 'github' && provider !== 'oidc') throw new APIError('当前未启用 GitHub 登录。', 404);
  if (account.cliToken) throw new APIError('CLI 令牌不能管理 CLI 令牌。', 403);
  const auditSource = requestAuditSource(env, account.cliToken);
  const match = /^\/api\/cli-tokens(?:\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}))?$/.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const id = match[1];
  const workspace = await workspaceState(env);
  if (workspace.authProvider !== 'github' && workspace.authProvider !== 'oidc') {
    throw new APIError(`当前未启用 ${provider === 'oidc' ? 'OIDC' : 'GitHub'} 登录。`, 503);
  }
  if (!id && request.method === 'GET') {
    return json({ tokens: await listCliTokens(env, workspace.accountId, workspace.authRevision) });
  }
  if (!id && request.method === 'POST') {
    const input = parseCreateCliTokenBody(await readJSON(request, 8 * 1024));
    const created = await createCliToken(env, {
      accountId: workspace.accountId, username: account.username, authRevision: workspace.authRevision, ...input,
    });
    // 仅记录令牌 ID；不写入明文令牌、摘要、名称或具体主机范围。
    await recordAudit(env, workspace.accountId, 'cli_token.create', 'cli_token', created.id, auditSource);
    return json(created, 201);
  }
  if (id && request.method === 'DELETE') {
    if (!await revokeCliToken(env, workspace.accountId, id)) throw new APIError('CLI 令牌不存在或已撤销。', 404);
    await recordAudit(env, workspace.accountId, 'cli_token.revoke', 'cli_token', id, auditSource);
    return json({ ok: true });
  }
  throw new APIError('不支持此请求方法。', 405);
}
