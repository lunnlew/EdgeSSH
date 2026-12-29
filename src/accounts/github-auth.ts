import { base64url, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import type { Env } from '../types.ts';
import { APIError, apiFailure, json, readJSON } from './http.ts';
import { secureResponse } from '../http-security.ts';
import { authProvider } from './auth-provider.ts';
import { workspaceState, workspaceStateForSession } from './workspace.ts';
import { deriveSigningKey, signingSecret } from './crypto.ts';
import { GITHUB_LOGIN_MFA_COOKIE, GITHUB_SESSION_COOKIE, isSessionJti, pruneRevokedSessions } from './sessions.ts';
import { passkeyLoginRequired } from './webauthn-store.ts';
import { createLoginMfaChallenge, verifyLoginPasskey, verifyLoginRecoveryCode, verifyLoginTotp } from './security.ts';
import { recordAudit } from './audit.ts';
import {
  CLI_TOKEN_ACTIONS, CLI_TOKEN_DEFAULT_DAYS, createCliToken, normalizeCliTokenName, verifyCliToken,
  type CliTokenContext,
} from './cli-tokens.ts';

const sessionCookie = GITHUB_SESSION_COOKIE;
const flowCookie = '__Host-edgessh-oauth';
const loginCookie = GITHUB_LOGIN_MFA_COOKIE;

 export { GITHUB_SESSION_COOKIE };
// Cookie 与签名令牌共用 30 天期限，避免浏览器仍保留 Cookie 时服务端已判定过期。
const sessionSeconds = 30 * 24 * 60 * 60;
const flowSeconds = 10 * 60;
const loginMfaSeconds = 5 * 60;
// 回环回调只携带短时授权码，CLI 在本地用 verifier 兑换长效令牌，避免令牌进入浏览器历史与日志。
const cliCodeSeconds = 60;
const encoder = new TextEncoder();
type GitHubConfig = Env & Required<Pick<Env, 'APP_ORIGIN' | 'GH_CLIENT_ID' | 'GH_CLIENT_SECRET' | 'GH_ADMIN_ID'>>;

function config(env: Env): GitHubConfig {
  if (!env.APP_ORIGIN || !env.GH_CLIENT_ID || !env.GH_CLIENT_SECRET || !env.GH_ADMIN_ID || !(env.ENCRYPTION_KEY || env.ENCRYPTION_KEYS)) {
    throw new APIError('管理员尚未配置 GitHub 登录。', 503);
  }
  return env as GitHubConfig;
}

function cookie(request: Request, name: string): string | undefined {
  return request.headers.get('Cookie')?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
}

function setCookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

// 使用 HKDF 做用途隔离，不直接把资料加密密钥用于签名，也不新增用户需要维护的密钥。
// 派生与导入结果按源密钥内容缓存在 crypto.ts 中，每次请求不再重复 HKDF 派生与 importKey。
function signingKey(secret: string): Promise<CryptoKey> {
  // 部署生成的是标准 Base64（可能含 +、/），不是 OAuth/JWT 使用的 Base64URL。
  // 与资料加密共用解码，保留原始密钥字节，修复登录时无需轮换密钥或重加密数据。
  return deriveSigningKey(secret, 'github-oauth-cookie');
}

function audience(env: GitHubConfig, purpose: string): string {
  return `edgessh:${purpose}:${env.GH_CLIENT_ID}:${env.GH_ADMIN_ID}`;
}

async function sign(env: GitHubConfig, purpose: string, payload: JWTPayload, seconds: number): Promise<string> {
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer(env.APP_ORIGIN)
    .setAudience(audience(env, purpose)).setIssuedAt().setExpirationTime(`${seconds}s`)
    .sign(await signingKey(signingSecret(env)));
}

async function sha256Base64url(value: string): Promise<string> {
  return base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
}

async function verify(env: GitHubConfig, purpose: string, token: string): Promise<JWTPayload> {
  const { payload } = await jwtVerify(token, await signingKey(signingSecret(env)), {
    issuer: env.APP_ORIGIN, audience: audience(env, purpose), algorithms: ['HS256'], requiredClaims: ['exp', 'iat'],
  });
  return payload;
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const value of cookies) headers.append('Set-Cookie', value);
  return secureResponse(new Response(null, { status: 302, headers }));
}

export async function githubLogin(request: Request, env: Env): Promise<Response> {
  const settings = config(env);
  if (new URL(request.url).origin !== settings.APP_ORIGIN) throw new APIError('请从配置的正式入口登录。', 400);
  const state = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
  const url = new URL('https://github.com/login/oauth/authorize');
  // 只验证公开身份，不申请仓库、邮箱或组织权限。
  url.search = new URLSearchParams({
    client_id: settings.GH_CLIENT_ID, redirect_uri: `${settings.APP_ORIGIN}/auth/callback`,
    state, code_challenge: challenge, code_challenge_method: 'S256', scope: '',
  }).toString();
  const flow = await sign(settings, 'flow', { state, verifier }, flowSeconds);
  return redirect(url.toString(), [setCookie(flowCookie, flow, flowSeconds)]);
}

export async function githubCallback(request: Request, env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  let response: Response;
  try {
    const settings = config(env);
    const url = new URL(request.url);
    if (url.origin !== settings.APP_ORIGIN) throw new APIError('登录回调地址不匹配。', 400);
    const saved = cookie(request, flowCookie);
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
        client_id: settings.GH_CLIENT_ID, client_secret: settings.GH_CLIENT_SECRET,
        redirect_uri: `${settings.APP_ORIGIN}/auth/callback`, code, code_verifier: flow.verifier,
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
    if (!Number.isSafeInteger(user.id) || String(user.id) !== settings.GH_ADMIN_ID || typeof user.login !== 'string') {
      throw new APIError('此 GitHub 账号不是本实例的管理员。', 403);
    }
    const workspace = await workspaceState(env);
    if (workspace.authProvider !== 'github') throw new APIError('当前未启用 GitHub 登录。', 503);
    if (await passkeyLoginRequired(env, workspace.accountId)) {
      // 已注册 Passkey：GitHub 身份验证通过后进入短时待验证状态，必须再通过 Passkey / TOTP / 恢复码。
      const pending = await sign(settings, 'login-mfa', {
        sub: String(user.id), username: user.login, revision: workspace.authRevision, sessionJti: crypto.randomUUID(),
      }, loginMfaSeconds);
      response = redirect('/?login=mfa', [setCookie(loginCookie, pending, loginMfaSeconds)]);
    } else {
      const session = await sign(settings, 'session', {
        sub: String(user.id), username: user.login, revision: workspace.authRevision, jti: crypto.randomUUID(),
      }, sessionSeconds);
      // 登录时顺带清理过期吊销记录；失败不影响登录，也不引入后台任务。
      try { await pruneRevokedSessions(env); } catch (error) {
        console.error('[session] 清理过期吊销记录失败', error instanceof Error ? error.message : 'unknown');
      }
      // GitHub access_token 只在本次验证中使用，不写数据库、Cookie 或日志。
      await recordAudit(env, workspace.accountId, 'auth.login', 'auth', 'github', 'web');
      response = redirect('/', [setCookie(sessionCookie, session, sessionSeconds)]);
    }
  } catch (error) {
    response = apiFailure(error);
  }
  response.headers.append('Set-Cookie', setCookie(flowCookie, '', 0));
  return response;
}

interface VerifiedSession {
  username: string;
  revision: number;
  jti: string | null;
  expiresAt: number;
}

async function verifyBrowserSession(request: Request, env: Env): Promise<VerifiedSession> {
  const settings = config(env);
  const token = cookie(request, sessionCookie);
  if (!token) throw new APIError('请先使用 GitHub 登录。', 401);
  try {
    const payload = await verify(settings, 'session', token);
    if (payload.sub !== settings.GH_ADMIN_ID || typeof payload.username !== 'string'
      || typeof payload.revision !== 'number' || typeof payload.exp !== 'number') throw new Error('Invalid identity');
    // 兼容迁移前签发的旧 Cookie：没有 jti 时仍按 authRevision 校验，但不参与单会话吊销。
    const jti = payload.jti;
    if (jti !== undefined && !isSessionJti(jti)) throw new Error('Invalid session id');
    return { username: payload.username, revision: payload.revision, jti: jti ?? null, expiresAt: payload.exp };
  } catch {
    throw new APIError('登录已过期，请重新登录。', 401);
  }
}

export interface GithubAccountContext {
  accountId: string;
  authRevision: number;
  username: string;
  cliToken?: CliTokenContext;
  session?: { jti: string | null; expiresAt: number };
}

/**
 * 解析 GitHub 模式的请求身份。浏览器 Cookie 路径把会话 jti 检查合并进 workspace_state 的
 * 同一条 D1 查询（见 workspaceStateForSession），保持每请求一次 D1 SELECT；
 * 吊销表命中时立即返回 401，不缓存吊销状态。
 */
export async function githubAccountForRequest(request: Request, env: Env): Promise<GithubAccountContext> {
  config(env);
  const authorization = request.headers.get('Authorization');
  if (authorization) {
    const match = /^Bearer (edgessh_cli_[A-Za-z0-9_-]{43})$/.exec(authorization);
    if (!match) throw new APIError('CLI 令牌无效、已过期或已撤销，请重新运行 edgessh login。', 401);
    const workspace = await workspaceState(env);
    if (workspace.authProvider !== 'github') throw new APIError('登录方式切换尚未完成，请重新部署。', 503);
    const verified = await verifyCliToken(env, workspace.accountId, workspace.authRevision, match[1]);
    if (!verified) throw new APIError('CLI 令牌无效、已过期或已撤销，请重新运行 edgessh login。', 401);
    return {
      accountId: workspace.accountId, authRevision: workspace.authRevision, username: verified.username,
      cliToken: verified.token,
    };
  }
  const claims = await verifyBrowserSession(request, env);
  const workspace = await workspaceStateForSession(env, claims.jti, Math.floor(Date.now() / 1000));
  if (workspace.authProvider !== 'github') throw new APIError('登录方式切换尚未完成，请重新部署。', 503);
  if (workspace.sessionRevoked) throw new APIError('登录会话已被吊销，请重新登录。', 401);
  if (claims.revision !== workspace.authRevision) throw new APIError('登录已过期，请重新登录。', 401);
  return {
    accountId: workspace.accountId, authRevision: workspace.authRevision, username: claims.username,
    session: { jti: claims.jti, expiresAt: claims.expiresAt },
  };
}

// 浏览器授权页：只允许把短时一次性 CLI 授权码回传到本机回环回调地址，避免开放重定向。
export async function cliAuthPage(request: Request, env: Env): Promise<Response> {
  const settings = config(env);
  if (authProvider(env) !== 'github') throw new APIError('当前未启用 GitHub 登录。', 404);
  const url = new URL(request.url);
  if (url.origin !== settings.APP_ORIGIN) throw new APIError('请从配置的正式入口登录。', 400);
  const identity = await githubAccountForRequest(request, env);
  const redirect = url.searchParams.get('redirect') ?? '';
  const state = url.searchParams.get('state') ?? '';
  const challenge = url.searchParams.get('challenge') ?? '';
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})\/callback$/.exec(redirect);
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
  const code = await sign(settings, 'cli-code', {
    sub: String(settings.GH_ADMIN_ID), username: identity.username, revision: identity.authRevision, challenge,
    name: tokenName,
  }, cliCodeSeconds);
  const target = new URL(redirect);
  target.searchParams.set('state', state);
  target.searchParams.set('code', code);
  return secureResponse(new Response(null, {
    status: 302,
    headers: { Location: target.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  }));
}

// CLI 用回环回调收到的一次性授权码与本地 PKCE verifier 兑换 CLI 令牌。
export async function cliTokenExchange(request: Request, env: Env): Promise<Response> {
  const settings = config(env);
  if (authProvider(env) !== 'github') throw new APIError('当前未启用 GitHub 登录。', 404);
  if (new URL(request.url).origin !== settings.APP_ORIGIN) throw new APIError('请从配置的正式入口登录。', 400);
  const body = await readJSON(request, 4 * 1024);
  const code = body.code;
  const verifier = body.verifier;
  if (typeof code !== 'string' || typeof verifier !== 'string'
    || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(code)
    || !/^[A-Za-z0-9_-]{43}$/.test(verifier)) {
    throw new APIError('CLI 授权请求无效，请重新运行 edgessh login。', 400);
  }
  const workspace = await workspaceState(env);
  if (workspace.authProvider !== 'github') throw new APIError('当前未启用 GitHub 登录。', 503);
  let payload: JWTPayload;
  try { payload = await verify(settings, 'cli-code', code); }
  catch { throw new APIError('CLI 授权码无效或已过期，请重新运行 edgessh login。', 401); }
  if (payload.sub !== settings.GH_ADMIN_ID || typeof payload.username !== 'string'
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
  ).bind(codeHash, workspace.accountId, now + cliCodeSeconds).run();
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
  await recordAudit(env, workspace.accountId, 'auth.login', 'auth', 'github-cli', 'cli');
  return json({ token: created.token, username: payload.username, expiresIn: CLI_TOKEN_DEFAULT_DAYS * 24 * 60 * 60 });
}

interface PendingLogin {
  settings: GitHubConfig;
  accountId: string;
  username: string;
  revision: number;
  sessionJti: string;
}

async function readPendingLogin(request: Request, env: Env): Promise<PendingLogin> {
  const settings = config(env);
  const url = new URL(request.url);
  if (url.origin !== settings.APP_ORIGIN) throw new APIError('登录验证地址不匹配。', 400);
  const token = cookie(request, loginCookie);
  if (!token) throw new APIError('登录验证已过期，请重新登录。', 401);
  let payload: JWTPayload;
  try { payload = await verify(settings, 'login-mfa', token); }
  catch { throw new APIError('登录验证已过期，请重新登录。', 401); }
  if (payload.sub !== settings.GH_ADMIN_ID || typeof payload.username !== 'string'
    || typeof payload.revision !== 'number' || !isSessionJti(payload.sessionJti)) {
    throw new APIError('登录验证已失效，请重新登录。', 401);
  }
  const workspace = await workspaceState(env);
  if (workspace.authProvider !== 'github') throw new APIError('当前未启用 GitHub 登录。', 503);
  if (payload.revision !== workspace.authRevision) throw new APIError('登录已过期，请重新登录。', 401);
  return {
    settings, accountId: workspace.accountId, username: payload.username,
    revision: workspace.authRevision, sessionJti: payload.sessionJti,
  };
}

/** 登录二次验证：返回可用的因子与 Passkey challenge（若已注册 Passkey）。 */
export async function githubLoginMfaOptions(request: Request, env: Env): Promise<Response> {
  if (authProvider(env) !== 'github') throw new APIError('当前未启用 GitHub 登录。', 404);
  const pending = await readPendingLogin(request, env);
  const origin = pending.settings.APP_ORIGIN;
  const rpId = new URL(origin).hostname;
  return json(await createLoginMfaChallenge(env, pending.accountId, rpId, Date.now()));
}

/** 登录二次验证：校验 Passkey 断言、TOTP 或恢复码，成功后签发正式会话 Cookie。 */
export async function githubLoginMfaVerify(request: Request, env: Env): Promise<Response> {
  if (authProvider(env) !== 'github') throw new APIError('当前未启用 GitHub 登录。', 404);
  const pending = await readPendingLogin(request, env);
  const body = await readJSON(request, 32 * 1024);
  const now = Date.now();
  const origin = pending.settings.APP_ORIGIN;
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
  const session = await sign(pending.settings, 'session', {
    sub: String(pending.settings.GH_ADMIN_ID), username: pending.username,
    revision: pending.revision, jti: pending.sessionJti,
  }, sessionSeconds);
  try { await pruneRevokedSessions(env); } catch (error) {
    console.error('[session] 清理过期吊销记录失败', error instanceof Error ? error.message : 'unknown');
  }
  await recordAudit(env, pending.accountId, 'auth.login', 'auth', 'github', 'web');
  const response = json({ ok: true, redirect: '/' });
  response.headers.append('Set-Cookie', setCookie(sessionCookie, session, sessionSeconds));
  response.headers.append('Set-Cookie', setCookie(loginCookie, '', 0));
  return response;
}

export function clearGithubCookies(response: Response): Response {
  response.headers.append('Set-Cookie', setCookie(sessionCookie, '', 0));
  response.headers.append('Set-Cookie', setCookie(flowCookie, '', 0));
  return response;
}
