import type { Env } from '../types.ts';
import { authProvider } from './auth-provider.ts';
import {
  githubAccountForRequest, githubCallback, githubLogin, githubLoginMfaOptions, githubLoginMfaVerify,
  clearGithubCookies, cliAuthPage, cliTokenExchange,
} from './github-auth.ts';
import {
  oidcAccountForRequest, oidcCallback, oidcLogin, oidcLoginMfaOptions, oidcLoginMfaVerify,
  oidcCliAuthPage, oidcCliTokenExchange,
} from './oidc-auth.ts';
import { APIError, json } from './http.ts';
import { currentAccount } from './auth.ts';
import { revokeWorkspaceSessions, workspaceState } from './workspace.ts';
import { GITHUB_LOGIN_MFA_COOKIE, revokeBrowserSession } from './sessions.ts';
import { recordAudit, requestAuditSource } from './audit.ts';

export async function authRoute(request: Request, env: Env): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!['/auth/login', '/auth/callback', '/api/auth/logout', '/api/auth/session', '/api/cli-token', '/cli-auth', '/api/auth/login/options', '/api/auth/login/verify'].includes(path)) return null;
  const provider = authProvider(env);
  const webLogin = provider === 'github' || provider === 'oidc';
  const label = provider === 'oidc' ? 'OIDC' : 'GitHub';
  if (path === '/api/auth/logout') {
    if (request.method !== 'POST') return json({ error: '请使用 POST 退出登录。' }, 405);
    const account = await currentAccount(request, env);
    if (account.cliToken) throw new APIError('CLI 令牌不能退出浏览器会话。', 403);
    const workspace = await workspaceState(env);
    await revokeWorkspaceSessions(env, workspace);
    await recordAudit(env, workspace.accountId, 'auth.logout', 'auth', provider, requestAuditSource(env, account.cliToken));
    const response = clearGithubCookies(json({ redirect: provider === 'cloudflare' ? '/cdn-cgi/access/logout' : '/' }));
    if (request.headers.get('Cookie')?.includes(`${GITHUB_LOGIN_MFA_COOKIE}=`)) {
      response.headers.append('Set-Cookie', `${GITHUB_LOGIN_MFA_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
    }
    return response;
  }
  if (path === '/api/auth/session') {
    if (request.method !== 'DELETE') return json({ error: 'Method not allowed' }, 405);
    if (!webLogin) {
      throw new APIError('当前登录方式不支持仅退出此设备，请使用退出登录。', 400);
    }
    const identity = provider === 'github'
      ? await githubAccountForRequest(request, env)
      : await oidcAccountForRequest(request, env);
    if (identity.cliToken) throw new APIError('CLI 令牌不能退出浏览器会话。', 403);
    if (!identity.session?.jti) {
      throw new APIError('当前会话为旧版登录凭据，无法单独吊销，请使用退出登录后重新登录。', 409);
    }
    await revokeBrowserSession(env, {
      jti: identity.session.jti, accountId: identity.accountId, expiresAt: identity.session.expiresAt,
    });
    await recordAudit(env, identity.accountId, 'auth.session_revoke', 'auth', provider, requestAuditSource(env, identity.cliToken));
    return clearGithubCookies(json({ ok: true, redirect: '/' }));
  }
  if (path === '/api/cli-token') {
    if (!webLogin) return json({ error: `当前未启用 ${label} 登录。` }, 404);
    // 只能用一次性授权码与 PKCE verifier 兑换 CLI 令牌；令牌创建与撤销由浏览器管理界面负责。
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    return provider === 'github' ? await cliTokenExchange(request, env) : await oidcCliTokenExchange(request, env);
  }
  if (path === '/api/auth/login/options' || path === '/api/auth/login/verify') {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    if (!webLogin) return json({ error: `当前未启用 ${label} 登录。` }, 404);
    if (path === '/api/auth/login/options') {
      return provider === 'github' ? await githubLoginMfaOptions(request, env) : await oidcLoginMfaOptions(request, env);
    }
    return provider === 'github' ? await githubLoginMfaVerify(request, env) : await oidcLoginMfaVerify(request, env);
  }
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
  if (webLogin) {
    if (provider === 'github') {
      if (path === '/cli-auth') return await cliAuthPage(request, env);
      return path === '/auth/login' ? await githubLogin(request, env) : await githubCallback(request, env);
    }
    if (path === '/cli-auth') return await oidcCliAuthPage(request, env);
    return path === '/auth/login' ? await oidcLogin(request, env) : await oidcCallback(request, env);
  }
  // Cloudflare 模式不接受 GitHub/OIDC 回调或会话；登录入口由域名前的 Access 网关处理。
  if (path === '/cli-auth') return json({ error: '当前未启用 GitHub 登录。' }, 404);
  return path === '/auth/login' ? new Response(null, { status: 302, headers: { Location: '/', 'Cache-Control': 'no-store' } })
    : json({ error: '当前未启用 GitHub 登录。' }, 404);
}
