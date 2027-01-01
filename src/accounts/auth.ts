import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Env } from '../types.ts';
import { accessToken } from './access-token.ts';
import { APIError } from './http.ts';
import { authProvider } from './auth-provider.ts';
import { githubAccountForRequest } from './github-auth.ts';
import { oidcAccountForRequest } from './oidc-auth.ts';
import { workspaceState, type WorkspaceState } from './workspace.ts';
import type { CliTokenContext } from './cli-tokens.ts';

export interface WorkspaceAccount {
  id: string; username: string; cliToken?: CliTokenContext;
  session?: { jti: string | null; expiresAt: number };
  /** 当前工作区 authRevision；随签名票据携带，供 DO 在连接建立时校验全量退出。 */
  authRevision?: number;
  /** 浏览器会话滑动刷新时由中间件写回的完整 Set-Cookie 值。 */
  sessionCookie?: string;
}
const resolvers = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export async function currentAccount(request: Request, env: Env): Promise<WorkspaceAccount> {
  const provider = authProvider(env);
  if (provider === 'github' || provider === 'oidc') {
    // GitHub / OIDC 模式在同一查询中同时校验 workspace_state 与吊销表。
    const identity = provider === 'github'
      ? await githubAccountForRequest(request, env)
      : await oidcAccountForRequest(request, env);
    return {
      id: identity.accountId, username: identity.username, authRevision: identity.authRevision,
      ...(identity.cliToken ? { cliToken: identity.cliToken } : {}),
      ...(identity.session ? { session: identity.session } : {}),
      ...(identity.sessionCookie ? { sessionCookie: identity.sessionCookie } : {}),
    };
  }
  const workspace = await workspaceState(env);
  if (workspace.authProvider !== provider) throw new APIError('登录方式切换尚未完成，请重新部署。', 503);
  const identity = await accessAccount(request, env, workspace);
  // 登录身份只用于展示；Cloudflare 模式固定校验管理员邮箱，GitHub/OIDC 模式固定校验管理员标识，均进入 D1 中同一个管理员工作区。
  return { id: workspace.accountId, username: identity.username };
}

async function accessAccount(request: Request, env: Env, workspace: WorkspaceState): Promise<{ username: string }> {
  if (!env.ACCESS_AUD || !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.ACCESS_TEAM_DOMAIN ?? '')) {
    throw new APIError('管理员尚未配置 Zero Trust Access。', 503);
  }
  const pinned = workspace.accessAdminEmail;
  if (!pinned) {
    throw new APIError('管理员尚未固定 Access 管理员邮箱，请设置 ADMIN_EMAIL 后重新部署。', 503);
  }
  const token = accessToken(request);
  if (!token) throw new APIError('请通过 Cloudflare Access 登录后访问。', 401);
  const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
  let keys = resolvers.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
    resolvers.set(issuer, keys);
  }
  let payload: Record<string, unknown>;
  try {
    // 不信任邮箱请求头：校验签名、有效期、团队与应用，防止绕过 Access 直连 Worker。
    ({ payload } = await jwtVerify(token, keys, {
      issuer, audience: env.ACCESS_AUD, algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'sub', 'email'],
    }));
  } catch {
    throw new APIError('Access 登录已失效，请重新登录。', 401);
  }
  if (typeof payload.sub !== 'string' || typeof payload.email !== 'string'
    || typeof payload.iat !== 'number' || payload.iat < workspace.accessNotBefore) {
    throw new APIError('Access 登录已失效，请重新登录。', 401);
  }
  // Access 策略若被放宽，Worker 仍只接受部署时固定的管理员邮箱，其余身份与 GitHub 模式的非管理员 ID 一样被拒绝。
  if (payload.email.trim().toLowerCase() !== pinned) {
    throw new APIError('此 Access 身份不是本实例固定的管理员。', 403);
  }
  return { username: payload.email };
}
