import { base64url, type JWTPayload } from 'jose';
import type { Env } from '../types.ts';
import { APIError, apiFailure } from './http.ts';
import { authProvider } from './auth-provider.ts';
import { workspaceState } from './workspace.ts';
import { pruneRevokedSessions } from './sessions.ts';
import { passkeyLoginRequired } from './webauthn-store.ts';
import { recordAudit } from './audit.ts';
import { GITHUB_SESSION_COOKIE } from './sessions.ts';
import {
  SESSION_COOKIE, FLOW_COOKIE, LOGIN_MFA_COOKIE, SESSION_SECONDS, FLOW_SECONDS, LOGIN_MFA_SECONDS,
  webAuthConfig, sign, verify, cookie, setCookie, redirect, accountForRequest, cliAuthPage as webCliAuthPage,
  cliTokenExchange as webCliTokenExchange, loginMfaOptions as webLoginMfaOptions,
  loginMfaVerify as webLoginMfaVerify, clearWebCookies, type WebAccountContext, type WebAuthConfig,
} from './web-session.ts';

export { GITHUB_SESSION_COOKIE };
const encoder = new TextEncoder();
type GitHubConfig = WebAuthConfig;

function config(env: Env): GitHubConfig {
  return webAuthConfig(env, 'github');
}

export async function githubLogin(request: Request, env: Env): Promise<Response> {
  const settings = config(env);
  if (new URL(request.url).origin !== settings.appOrigin) throw new APIError('请从配置的正式入口登录。', 400);
  const state = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
  const url = new URL('https://github.com/login/oauth/authorize');
  // 只验证公开身份，不申请仓库、邮箱或组织权限。
  url.search = new URLSearchParams({
    client_id: settings.clientId, redirect_uri: `${settings.appOrigin}/auth/callback`,
    state, code_challenge: challenge, code_challenge_method: 'S256', scope: '',
  }).toString();
  const flow = await sign(settings, 'flow', { state, verifier }, FLOW_SECONDS);
  return redirect(url.toString(), [setCookie(FLOW_COOKIE, flow, FLOW_SECONDS)]);
}

export async function githubCallback(request: Request, env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  let response: Response;
  try {
    const settings = config(env);
    const url = new URL(request.url);
    if (url.origin !== settings.appOrigin) throw new APIError('登录回调地址不匹配。', 400);
    const saved = cookie(request, FLOW_COOKIE);
    const code = url.searchParams.get('code');
    if (!saved || !code || url.searchParams.has('error')) throw new APIError('GitHub 登录已取消或过期，请重新登录。', 401);
    let flow: JWTPayload;
    try { flow = await verify(settings, 'flow', saved); }
    catch { throw new APIError('登录请求已过期，请重新登录。', 401); }
    if (typeof flow.state !== 'string' || flow.state !== url.searchParams.get('state') || typeof flow.verifier !== 'string') {
      throw new APIError('登录请求不匹配，请重新登录。', 401);
    }
    const tokenResponse = await fetcher('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: settings.clientId, client_secret: settings.clientSecret,
        redirect_uri: `${settings.appOrigin}/auth/callback`, code, code_verifier: flow.verifier,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!tokenResponse.ok) throw new APIError('GitHub 登录服务暂时不可用，请重试。', 502);
    const token = await tokenResponse.json() as { access_token?: string };
    if (!token.access_token) throw new APIError('GitHub 授权码无效或已使用，请重新登录。', 401);
    const userResponse = await fetcher('https://api.github.com/user', {
      headers: { Authorization: `Bearer ${token.access_token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'EdgeSSH' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!userResponse.ok) throw new APIError('无法验证 GitHub 身份，请重试。', 502);
    const user = await userResponse.json() as { id: number; login: string };
    // 以数字 ID 授权，不信任可改名的用户名，也不把任意 GitHub 用户视为管理员。
    if (!Number.isSafeInteger(user.id) || String(user.id) !== settings.adminSub || typeof user.login !== 'string') {
      throw new APIError('此 GitHub 账号不是本实例的管理员。', 403);
    }
    const workspace = await workspaceState(env);
    if (workspace.authProvider !== 'github') throw new APIError('当前未启用 GitHub 登录。', 503);
    if (await passkeyLoginRequired(env, workspace.accountId)) {
      // 已注册 Passkey：GitHub 身份验证通过后进入短时待验证状态，必须再通过 Passkey / TOTP / 恢复码。
      const pending = await sign(settings, 'login-mfa', {
        sub: settings.adminSub, username: user.login, revision: workspace.authRevision, sessionJti: crypto.randomUUID(),
      }, LOGIN_MFA_SECONDS);
      response = redirect('/?login=mfa', [setCookie(LOGIN_MFA_COOKIE, pending, LOGIN_MFA_SECONDS)]);
    } else {
      const session = await sign(settings, 'session', {
        sub: settings.adminSub, username: user.login, revision: workspace.authRevision, jti: crypto.randomUUID(),
      }, SESSION_SECONDS);
      // 登录时顺带清理过期吊销记录；失败不影响登录，也不引入后台任务。
      try { await pruneRevokedSessions(env); } catch (error) {
        console.error('[session] 清理过期吊销记录失败', error instanceof Error ? error.message : 'unknown');
      }
      // GitHub access_token 只在本次验证中使用，不写数据库、Cookie 或日志。
      await recordAudit(env, workspace.accountId, 'auth.login', 'auth', 'github', 'web');
      response = redirect('/', [setCookie(SESSION_COOKIE, session, SESSION_SECONDS)]);
    }
  } catch (error) {
    response = apiFailure(error);
  }
  response.headers.append('Set-Cookie', setCookie(FLOW_COOKIE, '', 0));
  return response;
}

export type GithubAccountContext = WebAccountContext;

export async function githubAccountForRequest(request: Request, env: Env): Promise<GithubAccountContext> {
  return accountForRequest(request, env, 'github');
}

export async function cliAuthPage(request: Request, env: Env): Promise<Response> {
  return webCliAuthPage(request, env, 'github');
}

export async function cliTokenExchange(request: Request, env: Env): Promise<Response> {
  return webCliTokenExchange(request, env, 'github');
}

export async function githubLoginMfaOptions(request: Request, env: Env): Promise<Response> {
  if (authProvider(env) !== 'github') throw new APIError('当前未启用 GitHub 登录。', 404);
  return webLoginMfaOptions(request, env, 'github');
}

export async function githubLoginMfaVerify(request: Request, env: Env): Promise<Response> {
  if (authProvider(env) !== 'github') throw new APIError('当前未启用 GitHub 登录。', 404);
  return webLoginMfaVerify(request, env, 'github');
}

export function clearGithubCookies(response: Response): Response {
  return clearWebCookies(response);
}
