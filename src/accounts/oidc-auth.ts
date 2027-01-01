import { base64url, createRemoteJWKSet, customFetch, jwtVerify, type JWTPayload, type RemoteJWKSet } from 'jose';
import type { Env } from '../types.ts';
import { APIError, apiFailure } from './http.ts';
import { workspaceState } from './workspace.ts';
import { pruneRevokedSessions } from './sessions.ts';
import { passkeyLoginRequired } from './webauthn-store.ts';
import { recordAudit } from './audit.ts';
import {
  SESSION_COOKIE, FLOW_COOKIE, LOGIN_MFA_COOKIE, SESSION_SECONDS, FLOW_SECONDS, LOGIN_MFA_SECONDS,
  webAuthConfig, sign, verify, cookie, setCookie, redirect, accountForRequest, cliAuthPage as webCliAuthPage,
  cliTokenExchange as webCliTokenExchange, loginMfaOptions as webLoginMfaOptions,
  loginMfaVerify as webLoginMfaVerify, type WebAccountContext, type WebAuthConfig,
} from './web-session.ts';

const encoder = new TextEncoder();
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 10_000;
const TOKEN_TIMEOUT_MS = 10_000;
const OIDC_ALGORITHMS = [
  'RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA',
];

interface OidcConfig extends WebAuthConfig {
  issuer: string;
}

interface OidcDiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

interface OidcDiscoveryEntry {
  expiresAt: number;
  document: OidcDiscoveryDocument;
  jwks: RemoteJWKSet;
}

const discoveryCache = new Map<string, OidcDiscoveryEntry>();

/** 仅用于测试隔离：清空当前 isolate 内的 OIDC 发现文档/JWKS 缓存。 */
export function clearOidcDiscoveryCache(): void {
  discoveryCache.clear();
}

function config(env: Env): OidcConfig {
  return webAuthConfig(env, 'oidc') as OidcConfig;
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value) return false;
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
}

function normalizeIssuer(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

async function loadDiscovery(settings: OidcConfig, fetcher: typeof fetch): Promise<OidcDiscoveryEntry> {
  const cached = discoveryCache.get(settings.issuer);
  if (cached && cached.expiresAt > Date.now()) return cached;
  const discoveryUrl = `${settings.issuer}/.well-known/openid-configuration`;
  let response: Response;
  try {
    response = await fetcher(discoveryUrl, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch {
    throw new APIError('OIDC 登录服务暂时不可用，请重试。', 502);
  }
  if (!response.ok) throw new APIError('OIDC 登录服务暂时不可用，请重试。', 502);
  let raw: unknown;
  try { raw = await response.json(); } catch { throw new APIError('OIDC 登录服务返回无效配置，请重试。', 502); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new APIError('OIDC 登录服务返回无效配置，请重试。', 502);
  }
  const document = raw as Record<string, unknown>;
  if (typeof document.issuer !== 'string' || normalizeIssuer(document.issuer) !== settings.issuer) {
    throw new APIError('OIDC 登录服务配置与预期 Issuer 不一致。', 502);
  }
  if (!isHttpsUrl(document.authorization_endpoint) || !isHttpsUrl(document.token_endpoint)
    || !isHttpsUrl(document.jwks_uri)) {
    throw new APIError('OIDC 登录服务端点必须使用 https。', 502);
  }
  const discovery: OidcDiscoveryDocument = {
    issuer: normalizeIssuer(document.issuer),
    authorization_endpoint: document.authorization_endpoint,
    token_endpoint: document.token_endpoint,
    jwks_uri: document.jwks_uri,
  };
  const jwks = createRemoteJWKSet(new URL(discovery.jwks_uri), {
    timeoutDuration: DISCOVERY_TIMEOUT_MS,
    cacheMaxAge: DISCOVERY_TTL_MS,
    [customFetch]: (url, options) => fetcher(url, {
      method: options.method, headers: options.headers, redirect: options.redirect, signal: options.signal,
    }),
  });
  const entry = { expiresAt: Date.now() + DISCOVERY_TTL_MS, document: discovery, jwks };
  discoveryCache.set(settings.issuer, entry);
  return entry;
}

export async function oidcLogin(request: Request, env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  const settings = config(env);
  if (new URL(request.url).origin !== settings.appOrigin) throw new APIError('请从配置的正式入口登录。', 400);
  const discovery = await loadDiscovery(settings, fetcher);
  const state = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const nonce = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
  const url = new URL(discovery.document.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: 'code',
    scope: 'openid profile email',
    client_id: settings.clientId,
    redirect_uri: `${settings.appOrigin}/auth/callback`,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  const flow = await sign(settings, 'flow', { state, nonce, verifier }, FLOW_SECONDS);
  return redirect(url.toString(), [setCookie(FLOW_COOKIE, flow, FLOW_SECONDS)]);
}

function oidcUsername(payload: JWTPayload): string {
  for (const field of ['preferred_username', 'email', 'name']) {
    const value = payload[field];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 128);
  }
  return String(payload.sub);
}

export async function oidcCallback(request: Request, env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  let response: Response;
  try {
    const settings = config(env);
    const url = new URL(request.url);
    if (url.origin !== settings.appOrigin) throw new APIError('登录回调地址不匹配。', 400);
    const saved = cookie(request, FLOW_COOKIE);
    const code = url.searchParams.get('code');
    if (!saved || !code || url.searchParams.has('error')) throw new APIError('OIDC 登录已取消或过期，请重新登录。', 401);
    let flow: JWTPayload;
    try { flow = await verify(settings, 'flow', saved); }
    catch { throw new APIError('登录请求已过期，请重新登录。', 401); }
    if (typeof flow.state !== 'string' || flow.state !== url.searchParams.get('state')
      || typeof flow.verifier !== 'string' || typeof flow.nonce !== 'string') {
      throw new APIError('登录请求不匹配，请重新登录。', 401);
    }
    const discovery = await loadDiscovery(settings, fetcher);
    let tokenResponse: Response;
    try {
      tokenResponse = await fetcher(discovery.document.token_endpoint, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code,
          redirect_uri: `${settings.appOrigin}/auth/callback`,
          client_id: settings.clientId, client_secret: settings.clientSecret,
          code_verifier: flow.verifier,
        }),
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      });
    } catch {
      throw new APIError('OIDC 登录服务暂时不可用，请重试。', 502);
    }
    if (!tokenResponse.ok) throw new APIError('OIDC 登录服务暂时不可用，请重试。', 502);
    let token: unknown;
    try { token = await tokenResponse.json(); }
    catch { throw new APIError('OIDC 登录服务返回无效响应，请重试。', 502); }
    if (!token || typeof token !== 'object' || Array.isArray(token)) {
      throw new APIError('OIDC 登录服务返回无效响应，请重试。', 502);
    }
    const rawIdToken = (token as { id_token?: unknown }).id_token;
    if (typeof rawIdToken !== 'string' || !rawIdToken) {
      throw new APIError('OIDC 授权码无效或已使用，请重新登录。', 401);
    }
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(rawIdToken, discovery.jwks, {
        issuer: settings.issuer,
        audience: settings.clientId,
        algorithms: OIDC_ALGORITHMS,
        requiredClaims: ['exp', 'iat', 'sub'],
      }));
    } catch {
      throw new APIError('OIDC 身份校验失败，请重新登录。', 401);
    }
    if (typeof payload.nonce !== 'string' || payload.nonce !== flow.nonce) {
      throw new APIError('OIDC 身份校验失败，请重新登录。', 401);
    }
    if (typeof payload.sub !== 'string' || !payload.sub) {
      throw new APIError('OIDC 身份校验失败，请重新登录。', 401);
    }
    const workspace = await workspaceState(env);
    if (workspace.authProvider !== 'oidc') throw new APIError('当前未启用 OIDC 登录。', 503);
    // 单管理员固定身份：sub 与 issuer 都在部署时写入 D1，其他 OIDC 身份即使签名有效也拒绝。
    if (!workspace.oidcAdminSub || payload.sub !== workspace.oidcAdminSub || workspace.oidcIssuer !== settings.issuer) {
      throw new APIError('此 OIDC 身份不是本实例固定的管理员。', 403);
    }
    const username = oidcUsername(payload);
    if (await passkeyLoginRequired(env, workspace.accountId)) {
      const pending = await sign(settings, 'login-mfa', {
        sub: settings.adminSub, username, revision: workspace.authRevision, sessionJti: crypto.randomUUID(),
      }, LOGIN_MFA_SECONDS);
      response = redirect('/?login=mfa', [setCookie(LOGIN_MFA_COOKIE, pending, LOGIN_MFA_SECONDS)]);
    } else {
      const session = await sign(settings, 'session', {
        sub: settings.adminSub, username, revision: workspace.authRevision, jti: crypto.randomUUID(),
      }, SESSION_SECONDS);
      try { await pruneRevokedSessions(env); } catch (error) {
        console.error('[session] 清理过期吊销记录失败', error instanceof Error ? error.message : 'unknown');
      }
      // id_token 与 client secret 只在本次验证中使用，不写数据库、Cookie 或日志。
      await recordAudit(env, workspace.accountId, 'auth.login', 'auth', 'oidc', 'web');
      response = redirect('/', [setCookie(SESSION_COOKIE, session, SESSION_SECONDS)]);
    }
  } catch (error) {
    response = apiFailure(error);
  }
  response.headers.append('Set-Cookie', setCookie(FLOW_COOKIE, '', 0));
  return response;
}

export async function oidcAccountForRequest(request: Request, env: Env): Promise<WebAccountContext> {
  return accountForRequest(request, env, 'oidc');
}

export async function oidcCliAuthPage(request: Request, env: Env): Promise<Response> {
  return webCliAuthPage(request, env, 'oidc');
}

export async function oidcCliTokenExchange(request: Request, env: Env): Promise<Response> {
  return webCliTokenExchange(request, env, 'oidc');
}

export async function oidcLoginMfaOptions(request: Request, env: Env): Promise<Response> {
  return webLoginMfaOptions(request, env, 'oidc');
}

export async function oidcLoginMfaVerify(request: Request, env: Env): Promise<Response> {
  return webLoginMfaVerify(request, env, 'oidc');
}
