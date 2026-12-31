import { mkdir, readFile, writeFile, rename, rm, chmod, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { cliError, hasErrorKind, usageError, withErrorKind } from './errors.mjs';
import { request as httpRequest } from './transport.mjs';

export const AUTH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const AUTH_CACHE_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const ACCESS_TOKEN_DEFAULT_TTL_SECONDS = 300;
export const ACCESS_TOKEN_MAX_TTL_SECONDS = 3600;
export const ACCESS_TOKEN_EXPIRY_MARGIN_MS = 30_000;
const accessTokenPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function siteOrigin(value) {
  let url;
  try { url = new URL(value); }
  catch (error) { throw withErrorKind(error, 'usage'); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw usageError('Use the site origin, e.g. https://ssh.example.com');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw usageError('HTTPS is required except for localhost development');
  return url.origin;
}
export function configPath() {
  return process.env.EDGESSH_CONFIG || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'edgessh', 'config.json');
}
function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}
function validAuthProvider(value) {
  return value === 'github' || value === 'cloudflare' ? value : null;
}
let configCache = null;
async function configFileStamp(path) {
  try {
    const info = await stat(path);
    return `${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }
}
async function writeSecureJSON(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
    if (process.platform !== 'win32') await chmod(path, 0o600);
  } finally { await rm(temporary, { force: true }); }
}
export async function loadConfig() {
  const path = configPath();
  try {
    const stamp = await configFileStamp(path);
    if (configCache && configCache.path === path && configCache.stamp === stamp) return structuredClone(configCache.value);
    if (stamp === 'missing') {
      configCache = { path, stamp, value: { knownHosts: {} } };
      return structuredClone(configCache.value);
    }
    const value = JSON.parse(await readFile(path, 'utf8'));
    configCache = { path, stamp, value };
    return structuredClone(value);
  } catch (error) {
    if (error.code === 'ENOENT') {
      configCache = { path, stamp: 'missing', value: { knownHosts: {} } };
      return structuredClone(configCache.value);
    }
    throw withErrorKind(error, 'usage');
  }
}
export async function saveConfig(config) {
  const path = configPath();
  try {
    await writeSecureJSON(path, config);
    try { configCache = { path, stamp: await configFileStamp(path), value: structuredClone(config) }; }
    catch { configCache = null; }
  } catch (error) {
    throw withErrorKind(error, 'usage');
  }
}
export function cachedAuthProvider(config, origin, now = Date.now()) {
  const cache = plainObject(config?.authCache);
  if (!cache || !Object.hasOwn(cache, origin)) return null;
  const entry = plainObject(cache[origin]);
  const provider = entry ? validAuthProvider(entry.provider) : null;
  if (!provider) return null;
  if (typeof entry.checkedAt !== 'number' || !Number.isFinite(entry.checkedAt)) return null;
  if (entry.checkedAt > now + AUTH_CACHE_CLOCK_SKEW_MS) return null;
  if (now - entry.checkedAt >= AUTH_CACHE_TTL_MS) return null;
  return provider;
}
export function updateAuthCache(config, origin, provider, now = Date.now()) {
  if (!validAuthProvider(provider)) throw new Error(`Invalid auth provider: ${provider}`);
  const base = plainObject(config) ?? { knownHosts: {} };
  const cache = plainObject(base.authCache) ?? {};
  return { ...base, authCache: { ...cache, [origin]: { provider, checkedAt: now } } };
}
export function removeAuthCache(config, origin) {
  const base = plainObject(config);
  const cache = plainObject(base?.authCache);
  if (!base || !cache || !Object.hasOwn(cache, origin)) return config;
  const nextCache = { ...cache };
  delete nextCache[origin];
  return { ...base, authCache: nextCache };
}
export function accessTokenCachePath() {
  return `${configPath()}.access-token-cache.json`;
}
export function accessTokenCacheTtlMs(env = process.env) {
  const raw = env.EDGESSH_ACCESS_TOKEN_TTL_SECONDS;
  if (raw === undefined || raw === '') return ACCESS_TOKEN_DEFAULT_TTL_SECONDS * 1000;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > ACCESS_TOKEN_MAX_TTL_SECONDS) {
    return ACCESS_TOKEN_DEFAULT_TTL_SECONDS * 1000;
  }
  return seconds * 1000;
}
const accessTokenMemory = new Map();
const accessTokenPending = new Map();
function accessTokenValue(value) {
  if (typeof value !== 'string' || !accessTokenPattern.test(value)) throw cliError('auth', 'Invalid Access token');
  return value;
}
function accessTokenExpiryAt(token, now, maxTtlMs) {
  if (maxTtlMs <= 0) return now;
  let expiresAt = now + maxTtlMs;
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    if (claims && typeof claims === 'object' && typeof claims.exp === 'number' && Number.isFinite(claims.exp)) {
      const expMs = claims.exp * 1000;
      if (expMs <= now + ACCESS_TOKEN_EXPIRY_MARGIN_MS) return now;
      expiresAt = Math.min(expiresAt, expMs - ACCESS_TOKEN_EXPIRY_MARGIN_MS);
    }
  } catch { /* 非 JWT 载荷或缺少 exp：使用保守最大 TTL */ }
  return expiresAt;
}
function accessTokenCacheOrigins(parsed) {
  return plainObject(plainObject(parsed)?.origins) ?? {};
}
async function readAccessTokenCache(origin, now = Date.now()) {
  let parsed;
  try { parsed = JSON.parse(await readFile(accessTokenCachePath(), 'utf8')); }
  catch { return null; }
  const origins = accessTokenCacheOrigins(parsed);
  if (!Object.hasOwn(origins, origin)) return null;
  const entry = plainObject(origins[origin]);
  if (!entry || typeof entry.token !== 'string' || !accessTokenPattern.test(entry.token)) return null;
  if (typeof entry.expiresAt !== 'number' || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) return null;
  return { token: entry.token, expiresAt: entry.expiresAt };
}
async function writeAccessTokenCache(origin, entry) {
  let existing = {};
  try { existing = accessTokenCacheOrigins(JSON.parse(await readFile(accessTokenCachePath(), 'utf8'))); }
  catch { /* 缓存损坏时重建 */ }
  const now = Date.now();
  const origins = {};
  for (const [key, value] of Object.entries(existing)) {
    if (key === origin) continue;
    const item = plainObject(value);
    if (item && typeof item.token === 'string' && accessTokenPattern.test(item.token)
      && typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) && item.expiresAt > now) {
      origins[key] = { token: item.token, expiresAt: item.expiresAt };
    }
  }
  origins[origin] = { token: entry.token, expiresAt: entry.expiresAt };
  await writeSecureJSON(accessTokenCachePath(), { version: 1, origins });
}
export async function clearAccessTokenCache(origin) {
  if (origin === undefined) accessTokenMemory.clear();
  else accessTokenMemory.delete(origin);
  const path = accessTokenCachePath();
  try {
    if (origin === undefined) {
      await rm(path, { force: true });
      return;
    }
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    const origins = accessTokenCacheOrigins(parsed);
    if (!Object.hasOwn(origins, origin)) return;
    const next = { ...origins };
    delete next[origin];
    if (Object.keys(next).length === 0) await rm(path, { force: true });
    else await writeSecureJSON(path, { version: 1, origins: next });
  } catch { /* 缓存清理尽力而为 */ }
}
export function cloudflared(args, timeout = 15_000, signal) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('cloudflared', ['access', ...args], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, signal });
    } catch (error) {
      reject(withErrorKind(error, 'auth'));
      return;
    }
    let output = '';
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      if (output.length > 128 * 1024) child.kill();
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(cliError('auth', error.code === 'ENOENT' ? 'Install cloudflared first: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/' : 'cloudflared was interrupted'));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(cliError('auth', 'Access authentication failed or expired. Run edgessh login --url <site>'));
      const token = output.match(/(?:^|\s)([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?:\s|$)/)?.[1];
      if (!token) return reject(cliError('auth', 'cloudflared did not return an Access token. Run edgessh login again'));
      resolve(token);
    });
  });
}
export async function accessToken(origin, signal, options = {}) {
  const env = options.env ?? process.env;
  if (env.EDGESSH_ACCESS_TOKEN) return accessTokenValue(env.EDGESSH_ACCESS_TOKEN);
  const maxTtlMs = accessTokenCacheTtlMs(env);
  if (maxTtlMs > 0) {
    const memory = accessTokenMemory.get(origin);
    if (memory && memory.expiresAt > Date.now()) return memory.token;
    const persisted = await readAccessTokenCache(origin);
    if (persisted) {
      accessTokenMemory.set(origin, persisted);
      return persisted.token;
    }
  }
  const pending = accessTokenPending.get(origin);
  if (pending) return (await pending).token;
  const runCloudflared = options.runCloudflared ?? cloudflared;
  const fetching = (async () => {
    const token = accessTokenValue(await runCloudflared(['token', `-app=${origin}`], 15_000, signal));
    const now = Date.now();
    const expiresAt = accessTokenExpiryAt(token, now, maxTtlMs);
    const entry = { token, expiresAt };
    if (expiresAt > now) {
      accessTokenMemory.set(origin, entry);
      try { await writeAccessTokenCache(origin, entry); } catch { /* 缓存写入失败时仅本进程复用 */ }
    }
    return entry;
  })();
  accessTokenPending.set(origin, fetching);
  try {
    const entry = await fetching;
    return entry.token;
  } finally {
    accessTokenPending.delete(origin);
  }
}
const cliTokenPattern = /^edgessh_cli_[A-Za-z0-9_-]{43}$/;
function cliTokenValue(value, message) {
  if (typeof value !== 'string' || !cliTokenPattern.test(value)) throw cliError('auth', message);
  return value;
}
const HEALTH_TIMEOUT_MS = 15_000;
export async function health(origin, signal) {
  const timeout = AbortSignal.timeout(HEALTH_TIMEOUT_MS);
  let response;
  try {
    response = await httpRequest(origin, {
      path: '/api/health',
      method: 'GET',
      redirect: 'follow',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted) throw withErrorKind(signal.reason || error, 'remote');
    if (timeout.aborted) throw cliError('remote', `Health check timed out: ${origin}/api/health`);
    const detail = error instanceof Error ? error.message : String(error);
    throw cliError('remote', `Unable to reach ${origin}/api/health: ${detail}`);
  }
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    await response.body?.cancel().catch(() => {});
    // Cloudflare Access 会把未认证的 /api/health 重定向到 Access 登录页（HTML 或 401/403）。
    // 其他 HTML 响应（例如边缘 5xx 错误页）不能当作 Access 模式，否则会误调用 cloudflared。
    if (response.redirected || response.status === 401 || response.status === 403) return { authProvider: 'cloudflare' };
    throw cliError('remote', `Unexpected health response (HTTP ${response.status}): ${origin}/api/health`);
  }
  let value;
  try {
    value = await response.json();
  } catch (error) {
    throw withErrorKind(error, 'remote');
  }
  if (!response.ok) throw cliError('remote', `Health check failed (HTTP ${response.status}): ${origin}/api/health`);
  const authProvider = value && typeof value === 'object' ? value.authProvider : undefined;
  if (authProvider !== 'github' && authProvider !== 'cloudflare') {
    throw cliError('remote', `Invalid auth provider in health response: ${origin}/api/health`);
  }
  return value;
}
export async function cliToken(origin, options = {}) {
  const env = options.env ?? process.env;
  const config = options.config ?? await loadConfig();
  return cliTokenValue(env.EDGESSH_TOKEN || config.tokens?.[origin], 'Run edgessh login --url <site> first');
}
export async function saveToken(origin, token, baseConfig) {
  const config = baseConfig ?? await loadConfig();
  await saveConfig({ ...config, origin, tokens: { ...config.tokens, [origin]: cliTokenValue(token, 'Invalid CLI token') } });
}
function tokenAuth(provider, token) {
  return provider === 'github'
    ? { provider: 'github', mode: 'bearer', token }
    : { provider: 'cloudflare', mode: 'access', token };
}
export async function authFor(origin, signal, options = {}) {
  const env = options.env ?? process.env;
  const forceProbe = options.forceProbe === true;
  let config = options.config ?? await loadConfig();
  const now = Date.now();
  let provider = null;
  let probed = false;
  const hasEnvToken = Boolean(env.EDGESSH_TOKEN || env.EDGESSH_ACCESS_TOKEN);
  if (!forceProbe) {
    if (env.EDGESSH_TOKEN && !env.EDGESSH_ACCESS_TOKEN) provider = 'github';
    else if (env.EDGESSH_ACCESS_TOKEN && !env.EDGESSH_TOKEN) provider = 'cloudflare';
    else if (!hasEnvToken) provider = cachedAuthProvider(config, origin, now);
  }
  if (!provider) {
    const previous = cachedAuthProvider(config, origin, now);
    ({ authProvider: provider } = await health(origin, signal));
    config = updateAuthCache(config, origin, provider, Date.now());
    try { await saveConfig(config); } catch { /* 缓存写入失败不阻断命令 */ }
    if (provider === 'github' || (previous && previous !== provider)) await clearAccessTokenCache(origin);
    probed = true;
  }
  if (provider === 'github') {
    try {
      return tokenAuth(provider, await cliToken(origin, { config, env }));
    } catch (error) {
      if (probed || forceProbe) throw error;
      // 缓存模式可能已过期（例如站点从 GitHub 模式切换为 Access）：清除缓存并重新探测一次。
      try { return await refreshAuthFor(origin, signal, options); }
      catch { throw error; }
    }
  }
  return tokenAuth(provider, await accessToken(origin, signal, { env, runCloudflared: options.runCloudflared }));
}
export async function refreshAuthFor(origin, signal, options = {}) {
  const env = options.env ?? process.env;
  const config = await loadConfig();
  const cleared = removeAuthCache(config, origin);
  await clearAccessTokenCache(origin);
  let provider;
  try {
    ({ authProvider: provider } = await health(origin, signal));
  } catch (error) {
    if (cleared !== config) {
      try { await saveConfig(cleared); } catch { /* 缓存清理尽力而为 */ }
    }
    throw error;
  }
  const nextConfig = updateAuthCache(cleared, origin, provider, Date.now());
  try { await saveConfig(nextConfig); } catch { /* 缓存写入失败不阻断命令 */ }
  if (provider === 'github') return tokenAuth(provider, await cliToken(origin, { config: nextConfig, env }));
  return tokenAuth(provider, await accessToken(origin, signal, { env, runCloudflared: options.runCloudflared }));
}
export async function openAuthSession(origin, signal, options = {}) {
  let current = await authFor(origin, signal, options);
  let pending = null;
  const refreshAuth = () => {
    if (!pending) {
      pending = (async () => {
        let next;
        try { next = await refreshAuthFor(origin, signal, options); }
        catch { return null; }
        if (next.provider === current.provider && next.mode === current.mode && next.token === current.token) return null;
        current = next;
        return next;
      })().finally(() => { pending = null; });
    }
    return pending;
  };
  return { auth: current, refreshAuth };
}
// GitHub OAuth 模式：在本机回环端口接收管理员浏览器授权下发的一次性授权码，
// 再用本地 PKCE verifier 兑换 CLI 令牌；长效令牌不经过 URL 或第三方服务。
export async function githubBrowserLogin(origin, signal, timeout = 300_000, name) {
  const state = randomBytes(24).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  let settled = false;
  let resolveToken, rejectToken;
  const result = new Promise((resolve, reject) => { resolveToken = resolve; rejectToken = reject; });
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) {
      response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Invalid CLI login callback');
      return;
    }
    const code = url.searchParams.get('code') ?? '';
    if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(code)) {
      response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Invalid CLI login callback');
      finish(cliError('auth', 'CLI 登录未返回有效授权码'));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end('<h1>EdgeSSH CLI 登录完成</h1><p>可以关闭此页面，回到终端继续操作。</p>');
    try {
      const exchanged = await httpRequest(origin, {
        path: '/api/cli-token',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, verifier }),
        redirect: 'follow',
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15_000)]),
      });
      if (!exchanged.ok) throw cliError('auth', 'CLI 登录换取令牌失败，请在终端重新运行 edgessh login');
      const value = await exchanged.json();
      finish(null, cliTokenValue(value?.token, 'CLI 登录未返回有效令牌'));
    } catch (error) {
      finish(hasErrorKind(error) ? error : cliError('auth', 'CLI 登录换取令牌失败，请在终端重新运行 edgessh login'));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const redirect = `http://127.0.0.1:${server.address().port}/callback`;
  const authUrl = `${origin}/cli-auth?redirect=${encodeURIComponent(redirect)}&state=${encodeURIComponent(state)}&challenge=${encodeURIComponent(challenge)}${name ? `&name=${encodeURIComponent(name)}` : ''}`;
  const finish = (error, token) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    server.closeAllConnections?.();
    server.close();
    if (error) rejectToken(error);
    else resolveToken(token);
  };
  const onAbort = () => finish(cliError('auth', 'CLI 登录已取消或超时'));
  const timer = setTimeout(() => finish(cliError('auth', 'CLI 登录已取消或超时')), timeout);
  signal?.addEventListener('abort', onAbort, { once: true });
  process.stderr.write(`在已登录 ${origin} 的浏览器中打开：\n${authUrl}\n`);
  if (process.platform !== 'win32') {
    const child = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [authUrl], { stdio: 'ignore', detached: true });
    child.once('error', () => {});
    child.unref();
  }
  try { return cliTokenValue(await result, 'CLI 登录未返回有效令牌'); }
  finally { finish(cliError('auth', 'CLI 登录已取消或超时')); }
}
