import { base64url, decodeProtectedHeader, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import type { Env } from '../types.ts';
import { APIError, json, readJSON } from './http.ts';
import { secureResponse } from '../http-security.ts';
import { authProvider } from './auth-provider.ts';
import { workspaceState, workspaceStateForSession } from './workspace.ts';
import { activeSessionSigningKey, resolveSessionSigningKey, SESSION_SIGNING_INFO } from './crypto.ts';
import {
  GITHUB_LOGIN_MFA_COOKIE, GITHUB_SESSION_COOKIE, SESSION_ABSOLUTE_SECONDS, isSessionJti, pruneRevokedSessions,
  sessionIdleTimeoutSeconds, sessionRefreshIntervalSeconds,
} from './sessions.ts';
import { createLoginMfaChallenge, verifyLoginPasskey, verifyLoginRecoveryCode, verifyLoginTotp } from './security.ts';
import { recordAudit } from './audit.ts';
import {
  CLI_TOKEN_ACTIONS, CLI_TOKEN_DEFAULT_DAYS, createCliToken, normalizeCliTokenName, verifyCliToken,
  type CliTokenContext,
} from './cli-tokens.ts';

export type WebLoginProvider = 'github' | 'oidc';

export const SESSION_COOKIE = GITHUB_SESSION_COOKIE;
export const LOGIN_MFA_COOKIE = GITHUB_LOGIN_MFA_COOKIE;
export const FLOW_COOKIE = '__Host-edgessh-oauth';
// Cookie 与签名令牌共享绝对期限（30 天），空闲超时由 verifyBrowserSession 另行校验。
export const SESSION_SECONDS = SESSION_ABSOLUTE_SECONDS;
export const FLOW_SECONDS = 10 * 60;
export const LOGIN_MFA_SECONDS = 5 * 60;
// 回环回调只携带短时授权码，CLI 在本地用 verifier 兑换长效令牌，避免令牌进入浏览器历史与日志。
export const CLI_CODE_SECONDS = 60;
const encoder = new TextEncoder();

export interface WebAuthConfig {
  provider: WebLoginProvider;
  env: Env;
  appOrigin: string;
  clientId: string;
  clientSecret: string;
  adminSub: string;
  issuer?: string;
}

export function webLoginLabel(provider: WebLoginProvider): string {
  return provider === 'github' ? 'GitHub' : 'OIDC';
}

export function isWebLoginProvider(provider: string): provider is WebLoginProvider {
  return provider === 'github' || provider === 'oidc';
}

/**
 * GitHub 与 OIDC 共享的网页登录/CLI 授权/MFA 配置。
 * 受众种子使用各自 provider 的 client id + 固定管理员 sub，两个模式签发的令牌互不通用。
 */
export function webAuthConfig(env: Env, provider: WebLoginProvider): WebAuthConfig {
  const label = webLoginLabel(provider);
  if (!env.APP_ORIGIN || !(env.ENCRYPTION_KEY || env.ENCRYPTION_KEYS)) {
    throw new APIError(`管理员尚未配置 ${label} 登录。`, 503);
  }
  if (provider === 'github') {
    if (!env.GH_CLIENT_ID || !env.GH_CLIENT_SECRET || !env.GH_ADMIN_ID) {
      throw new APIError('管理员尚未配置 GitHub 登录。', 503);
    }
    return {
      provider, env, appOrigin: env.APP_ORIGIN,
      clientId: env.GH_CLIENT_ID, clientSecret: env.GH_CLIENT_SECRET, adminSub: env.GH_ADMIN_ID,
    };
  }
  const issuer = env.OIDC_ISSUER?.trim().replace(/\/+$/, '');
  if (!issuer || !env.OIDC_CLIENT_ID || !env.OIDC_CLIENT_SECRET || !env.OIDC_ADMIN_SUB) {
    throw new APIError('管理员尚未配置 OIDC 登录。', 503);
  }
  return {
    provider, env, appOrigin: env.APP_ORIGIN,
    clientId: env.OIDC_CLIENT_ID, clientSecret: env.OIDC_CLIENT_SECRET, adminSub: env.OIDC_ADMIN_SUB,
    issuer,
  };
}

export function cookie(request: Request, name: string): string | undefined {
  return request.headers.get('Cookie')?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
}

export function setCookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

// 会话与 step-up 使用独立签名密钥（SESSION_SIGNING_KEYS/SESSION_SIGNING_KEY，未配置时回退 ENCRYPTION_KEY）；
// 仍经 HKDF 按用途隔离密钥，并保留旧的无 kid 令牌的 ENCRYPTION_KEY 派发回退验证。
export function audience(config: WebAuthConfig, purpose: string): string {
  return `edgessh:${purpose}:${config.clientId}:${config.adminSub}`;
}

export interface SessionLifetime {
  issuedAt: number;
  expiresAt: number;
}

export async function sign(
  config: WebAuthConfig, purpose: string, payload: JWTPayload, lifetime: number | SessionLifetime,
): Promise<string> {
  const { kid, key } = await activeSessionSigningKey(config.env, SESSION_SIGNING_INFO);
  const jwt = new SignJWT(payload).setProtectedHeader({ alg: 'HS256', kid }).setIssuer(config.appOrigin)
    .setAudience(audience(config, purpose));
  if (typeof lifetime === 'number') jwt.setIssuedAt().setExpirationTime(`${lifetime}s`);
  else jwt.setIssuedAt(lifetime.issuedAt).setExpirationTime(lifetime.expiresAt);
  return jwt.sign(key);
}

export async function sha256Base64url(value: string): Promise<string> {
  return base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
}

export async function verify(config: WebAuthConfig, purpose: string, token: string): Promise<JWTPayload> {
  let kid: unknown;
  try { kid = decodeProtectedHeader(token).kid; } catch { throw new Error('Invalid token header'); }
  if (kid !== undefined && typeof kid !== 'string') throw new Error('Invalid token key id');
  const key = await resolveSessionSigningKey(config.env, SESSION_SIGNING_INFO, kid);
  if (!key) throw new Error('Unknown signing key');
  const { payload } = await jwtVerify(token, key, {
    issuer: config.appOrigin, audience: audience(config, purpose), algorithms: ['HS256'], requiredClaims: ['exp', 'iat'],
  });
  return payload;
}

export function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const value of cookies) headers.append('Set-Cookie', value);
  return secureResponse(new Response(null, { status: 302, headers }));
}

interface VerifiedSession {
  username: string;
  revision: number;
  jti: string | null;
  /** 上次活动时间（秒）；滑动刷新后重签为该时刻。 */
  issuedAt: number;
  expiresAt: number;
}

async function verifyBrowserSession(request: Request, config: WebAuthConfig): Promise<VerifiedSession> {
  const token = cookie(request, SESSION_COOKIE);
  if (!token) throw new APIError(`请先使用 ${webLoginLabel(config.provider)} 登录。`, 401);
  let verified: VerifiedSession;
  try {
    const payload = await verify(config, 'session', token);
    if (payload.sub !== config.adminSub || typeof payload.username !== 'string'
      || typeof payload.revision !== 'number' || typeof payload.exp !== 'number'
      || typeof payload.iat !== 'number') throw new Error('Invalid identity');
    // 兼容迁移前签发的旧 Cookie：没有 jti 时仍按 authRevision 校验，但不参与单会话吊销。
    const jti = payload.jti;
    if (jti !== undefined && !isSessionJti(jti)) throw new Error('Invalid session id');
    verified = {
      username: payload.username, revision: payload.revision, jti: jti ?? null,
      issuedAt: payload.iat, expiresAt: payload.exp,
    };
  } catch {
    throw new APIError('登录已过期，请重新登录。', 401);
  }
  if (Math.floor(Date.now() / 1000) - verified.issuedAt > sessionIdleTimeoutSeconds(config.env)) {
    throw new APIError('长时间未操作，登录已过期，请重新登录。', 401);
  }
  return verified;
}

export interface WebAccountContext {
  accountId: string;
  authRevision: number;
  username: string;
  cliToken?: CliTokenContext;
  session?: { jti: string | null; expiresAt: number };
  /** 活跃使用触发滑动刷新时需写回浏览器的完整 Set-Cookie 值（仅超过节流阈值才生成）。 */
  sessionCookie?: string;
}

/**
 * 解析网页登录模式的请求身份。浏览器 Cookie 路径把会话 jti 检查合并进 workspace_state 的
 * 同一条 D1 查询（见 workspaceStateForSession），保持每请求一次 D1 SELECT；
 * 吊销表命中时立即返回 401，不缓存吊销状态。活跃使用时按节流阈值重签 Cookie（保持原绝对到期）。
 */
export async function accountForRequest(request: Request, env: Env, provider: WebLoginProvider): Promise<WebAccountContext> {
  const config = webAuthConfig(env, provider);
  const authorization = request.headers.get('Authorization');
  if (authorization) {
    const match = /^Bearer (edgessh_cli_[A-Za-z0-9_-]{43})$/.exec(authorization);
    if (!match) throw new APIError('CLI 令牌无效、已过期或已撤销，请重新运行 edgessh login。', 401);
    const workspace = await workspaceState(env);
    if (workspace.authProvider !== provider) throw new APIError('登录方式切换尚未完成，请重新部署。', 503);
    const verified = await verifyCliToken(env, workspace.accountId, workspace.authRevision, match[1]);
    if (!verified) throw new APIError('CLI 令牌无效、已过期或已撤销，请重新运行 edgessh login。', 401);
    return {
      accountId: workspace.accountId, authRevision: workspace.authRevision, username: verified.username,
      cliToken: verified.token,
    };
  }
  const claims = await verifyBrowserSession(request, config);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const workspace = await workspaceStateForSession(env, claims.jti, nowSeconds);
  if (workspace.authProvider !== provider) throw new APIError('登录方式切换尚未完成，请重新部署。', 503);
  if (workspace.sessionRevoked) throw new APIError('登录会话已被吊销，请重新登录。', 401);
  if (claims.revision !== workspace.authRevision) throw new APIError('登录已过期，请重新登录。', 401);
  let sessionCookieValue: string | undefined;
  if (nowSeconds - claims.issuedAt >= sessionRefreshIntervalSeconds(sessionIdleTimeoutSeconds(env))
    && claims.expiresAt > nowSeconds) {
    const refreshed = await sign(config, 'session', {
      sub: config.adminSub, username: claims.username, revision: claims.revision,
      ...(claims.jti ? { jti: claims.jti } : {}),
    }, { issuedAt: nowSeconds, expiresAt: claims.expiresAt });
    sessionCookieValue = setCookie(SESSION_COOKIE, refreshed, claims.expiresAt - nowSeconds);
  }
  return {
    accountId: workspace.accountId, authRevision: workspace.authRevision, username: claims.username,
    session: { jti: claims.jti, expiresAt: claims.expiresAt },
    ...(sessionCookieValue ? { sessionCookie: sessionCookieValue } : {}),
  };
}

// 浏览器授权页：只允许把短时一次性 CLI 授权码回传到本机回环回调地址，避免开放重定向。
export async function cliAuthPage(request: Request, env: Env, provider: WebLoginProvider): Promise<Response> {
  const config = webAuthConfig(env, provider);
  if (authProvider(env) !== provider) throw new APIError(`当前未启用 ${webLoginLabel(provider)} 登录。`, 404);
  const url = new URL(request.url);
  if (url.origin !== config.appOrigin) throw new APIError('请从配置的正式入口登录。', 400);
  const identity = await accountForRequest(request, env, provider);
  const redirectTarget = url.searchParams.get('redirect') ?? '';
  const state = url.searchParams.get('state') ?? '';
  const challenge = url.searchParams.get('challenge') ?? '';
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})\/callback$/.exec(redirectTarget);
  let tokenName = 'CLI 登录';
  if (url.searchParams.has('name')) {
    try { tokenName = normalizeCliTokenName(url.searchParams.get('name')); } catch { tokenName = ''; }
  }
  if (!match || Number(match[1]) > 65535 || !/^[A-Za-z0-9_-]{16,128}$/.test(state)
    || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || !tokenName) {
    return secureResponse(new Response('<h1>CLI 授权链接无效</h1><p>请在终端重新运行 edgessh login 获取新链接。</p>', {
      status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    }));
  }
  const code = await sign(config, 'cli-code', {
    sub: config.adminSub, username: identity.username, revision: identity.authRevision, challenge,
    name: tokenName,
  }, CLI_CODE_SECONDS);
  const target = new URL(redirectTarget);
  target.searchParams.set('state', state);
  target.searchParams.set('code', code);
  return secureResponse(new Response(null, {
    status: 302,
    headers: { Location: target.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  }));
}

// CLI 用回环回调收到的一次性授权码与本地 PKCE verifier 兑换 CLI 令牌。
export async function cliTokenExchange(request: Request, env: Env, provider: WebLoginProvider): Promise<Response> {
  const config = webAuthConfig(env, provider);
  if (authProvider(env) !== provider) throw new APIError(`当前未启用 ${webLoginLabel(provider)} 登录。`, 404);
  if (new URL(request.url).origin !== config.appOrigin) throw new APIError('请从配置的正式入口登录。', 400);
  const body = await readJSON(request, 4 * 1024);
  const code = body.code;
  const verifier = body.verifier;
  if (typeof code !== 'string' || typeof verifier !== 'string'
    || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(code)
    || !/^[A-Za-z0-9_-]{43}$/.test(verifier)) {
    throw new APIError('CLI 授权请求无效，请重新运行 edgessh login。', 400);
  }
  const workspace = await workspaceState(env);
  if (workspace.authProvider !== provider) throw new APIError(`当前未启用 ${webLoginLabel(provider)} 登录。`, 503);
  let payload: JWTPayload;
  try { payload = await verify(config, 'cli-code', code); }
  catch { throw new APIError('CLI 授权码无效或已过期，请重新运行 edgessh login。', 401); }
  if (payload.sub !== config.adminSub || typeof payload.username !== 'string'
    || payload.revision !== workspace.authRevision || typeof payload.challenge !== 'string') {
    throw new APIError('CLI 授权已失效，请重新运行 edgessh login。', 401);
  }
  if (payload.challenge !== await sha256Base64url(verifier)) {
    throw new APIError('CLI 授权校验失败，请重新运行 edgessh login。', 401);
  }
  const now = Math.floor(Date.now() / 1000);
  const codeHash = await sha256Base64url(code);
  await env.DB.prepare('DELETE FROM cli_auth_codes WHERE expires_at <= ?').bind(now).run();
  const stored = await env.DB.prepare(
    'INSERT OR IGNORE INTO cli_auth_codes (code_hash, account_id, expires_at) VALUES (?, ?, ?)',
  ).bind(codeHash, workspace.accountId, now + CLI_CODE_SECONDS).run();
  if (stored.meta.changes !== 1) throw new APIError('CLI 授权码已使用，请重新运行 edgessh login。', 401);
  let name = 'CLI 登录';
  if (payload.name !== undefined) {
    try { name = normalizeCliTokenName(payload.name); }
    catch { throw new APIError('CLI 授权已失效，请重新运行 edgessh login。', 401); }
  }
  const created = await createCliToken(env, {
    accountId: workspace.accountId, username: payload.username, authRevision: workspace.authRevision,
    name, actions: [...CLI_TOKEN_ACTIONS], hostIds: null, expiresInDays: CLI_TOKEN_DEFAULT_DAYS,
  });
  // CLI 授权码登录创建的默认令牌由 auth.login 覆盖，不重复记录 cli_token.create。
  await recordAudit(env, workspace.accountId, 'auth.login', 'auth', `${provider}-cli`, 'cli');
  return json({ token: created.token, username: payload.username, expiresIn: CLI_TOKEN_DEFAULT_DAYS * 24 * 60 * 60 });
}

interface PendingLogin {
  config: WebAuthConfig;
  accountId: string;
  username: string;
  revision: number;
  sessionJti: string;
}

async function readPendingLogin(request: Request, env: Env, provider: WebLoginProvider): Promise<PendingLogin> {
  const config = webAuthConfig(env, provider);
  const url = new URL(request.url);
  if (url.origin !== config.appOrigin) throw new APIError('登录验证地址不匹配。', 400);
  const token = cookie(request, LOGIN_MFA_COOKIE);
  if (!token) throw new APIError('登录验证已过期，请重新登录。', 401);
  let payload: JWTPayload;
  try { payload = await verify(config, 'login-mfa', token); }
  catch { throw new APIError('登录验证已过期，请重新登录。', 401); }
  if (payload.sub !== config.adminSub || typeof payload.username !== 'string'
    || typeof payload.revision !== 'number' || !isSessionJti(payload.sessionJti)) {
    throw new APIError('登录验证已失效，请重新登录。', 401);
  }
  const workspace = await workspaceState(env);
  if (workspace.authProvider !== provider) throw new APIError(`当前未启用 ${webLoginLabel(provider)} 登录。`, 503);
  if (payload.revision !== workspace.authRevision) throw new APIError('登录已过期，请重新登录。', 401);
  return {
    config, accountId: workspace.accountId, username: payload.username,
    revision: workspace.authRevision, sessionJti: payload.sessionJti,
  };
}

/** 登录二次验证：返回可用的因子与 Passkey challenge（若已注册 Passkey）。 */
export async function loginMfaOptions(request: Request, env: Env, provider: WebLoginProvider): Promise<Response> {
  if (authProvider(env) !== provider) throw new APIError(`当前未启用 ${webLoginLabel(provider)} 登录。`, 404);
  const pending = await readPendingLogin(request, env, provider);
  const origin = pending.config.appOrigin;
  const rpId = new URL(origin).hostname;
  return json(await createLoginMfaChallenge(env, pending.accountId, rpId, Date.now()));
}

/** 登录二次验证：校验 Passkey 断言、TOTP 或恢复码，成功后签发正式会话 Cookie。 */
export async function loginMfaVerify(request: Request, env: Env, provider: WebLoginProvider): Promise<Response> {
  if (authProvider(env) !== provider) throw new APIError(`当前未启用 ${webLoginLabel(provider)} 登录。`, 404);
  const pending = await readPendingLogin(request, env, provider);
  const body = await readJSON(request, 32 * 1024);
  const now = Date.now();
  const origin = pending.config.appOrigin;
  const rpId = new URL(origin).hostname;
  if (body.challengeId !== undefined || body.credential !== undefined) {
    if (typeof body.challengeId !== 'string' || !body.credential || typeof body.credential !== 'object') {
      throw new APIError('Passkey 验证请求无效。', 400);
    }
    await verifyLoginPasskey(env, pending.accountId, body.challengeId, body.credential, origin, rpId, now);
  } else if (typeof body.recoveryCode === 'string') {
    await verifyLoginRecoveryCode(env, pending.accountId, body.recoveryCode.trim(), now, 'web');
  } else if (typeof body.code === 'string') {
    await verifyLoginTotp(env, pending.accountId, body.code.trim(), now);
  } else {
    throw new APIError('请提供验证码、恢复码或 Passkey。', 400);
  }
  const session = await sign(pending.config, 'session', {
    sub: pending.config.adminSub, username: pending.username,
    revision: pending.revision, jti: pending.sessionJti,
  }, SESSION_SECONDS);
  try { await pruneRevokedSessions(env); } catch (error) {
    console.error('[session] 清理过期吊销记录失败', error instanceof Error ? error.message : 'unknown');
  }
  await recordAudit(env, pending.accountId, 'auth.login', 'auth', provider, 'web');
  const response = json({ ok: true, redirect: '/' });
  response.headers.append('Set-Cookie', setCookie(SESSION_COOKIE, session, SESSION_SECONDS));
  response.headers.append('Set-Cookie', setCookie(LOGIN_MFA_COOKIE, '', 0));
  return response;
}

export function clearWebCookies(response: Response): Response {
  response.headers.append('Set-Cookie', setCookie(SESSION_COOKIE, '', 0));
  response.headers.append('Set-Cookie', setCookie(FLOW_COOKIE, '', 0));
  return response;
}
