import type { Env } from '../types.ts';
import { APIError } from './http.ts';

export interface WorkspaceState {
  accountId: string;
  authProvider: 'cloudflare' | 'github';
  authRevision: number;
  accessNotBefore: number;
  accessAdminEmail?: string;
}

interface WorkspaceRow {
  account_id: string;
  auth_provider: string;
  auth_revision: number;
  access_not_before: number;
  access_admin_email: string | null;
}

interface SessionWorkspaceRow extends WorkspaceRow {
  session_revoked: number;
}

export interface SessionWorkspaceState extends WorkspaceState {
  sessionRevoked: boolean;
}

function workspaceFromRow(row: WorkspaceRow | null): WorkspaceState {
  if (!row || (row.auth_provider !== 'cloudflare' && row.auth_provider !== 'github')) {
    throw new APIError('管理员工作区尚未完成部署初始化。', 503);
  }
  return {
    accountId: row.account_id,
    authProvider: row.auth_provider,
    authRevision: row.auth_revision,
    accessNotBefore: row.access_not_before,
    ...(row.access_admin_email ? { accessAdminEmail: row.access_admin_email.trim().toLowerCase() } : {}),
  };
}

export async function workspaceState(env: Pick<Env, 'DB'>): Promise<WorkspaceState> {
  const row = await env.DB.prepare(
    'SELECT account_id, auth_provider, auth_revision, access_not_before, access_admin_email FROM workspace_state WHERE id = 1',
  ).first<WorkspaceRow>();
  return workspaceFromRow(row);
}

/**
 * 浏览器会话校验专用：把 revoked_sessions 的 jti 主键点查合并进现有 workspace_state 查询，
 * 每请求仍只有一次 D1 SELECT（不新增往返，也不做会导致吊销延迟的缓存）。
 * 旧版 Cookie 没有 jti 时传 null，仅受 authRevision 约束。
 */
export async function workspaceStateForSession(
  env: Pick<Env, 'DB'>, jti: string | null, nowSeconds: number,
): Promise<SessionWorkspaceState> {
  const row = await env.DB.prepare(
    `SELECT w.account_id, w.auth_provider, w.auth_revision, w.access_not_before, w.access_admin_email,
       CASE WHEN ? IS NOT NULL AND EXISTS (
         SELECT 1 FROM revoked_sessions r
         WHERE r.jti = ? AND r.account_id = w.account_id AND r.expires_at > ?
       ) THEN 1 ELSE 0 END AS session_revoked
     FROM workspace_state w WHERE w.id = 1`,
  ).bind(jti, jti, nowSeconds).first<SessionWorkspaceRow>();
  const state = workspaceFromRow(row);
  return { ...state, sessionRevoked: Boolean(row?.session_revoked) };
}

/**
 * 提升 authRevision 会连带作废该账号全部 CLI 令牌（verifyCliToken 逐行比对 authRevision）；
 * 调用方以 auth.logout 记录一次即可覆盖，不再单独写 cli_token.revoke_all，避免重复审计噪音。
 */
export async function revokeWorkspaceSessions(env: Pick<Env, 'DB'>, state: WorkspaceState): Promise<void> {
  const result = await env.DB.prepare(
    `UPDATE workspace_state
     SET auth_revision = auth_revision + 1, access_not_before = ?
     WHERE id = 1 AND auth_provider = ? AND auth_revision = ?`,
  ).bind(Math.floor(Date.now() / 1000) + 1, state.authProvider, state.authRevision).run();
  if (result.meta.changes !== 1) throw new APIError('登录状态已变化，请刷新页面后重试。', 409);
}
