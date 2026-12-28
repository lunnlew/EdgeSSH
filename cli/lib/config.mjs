import { mkdir, readFile, writeFile, rename, rm, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { cliError, hasErrorKind, usageError, withErrorKind } from './errors.mjs';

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
export async function loadConfig() {
  try { return JSON.parse(await readFile(configPath(), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { knownHosts: {} };
    throw withErrorKind(error, 'usage');
  }
}
export async function saveConfig(config) {
  const path = configPath();
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
      if (process.platform !== 'win32') await chmod(path, 0o600);
    } finally { await rm(temporary, { force: true }); }
  } catch (error) {
    throw withErrorKind(error, 'usage');
  }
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
export async function accessToken(origin, signal) {
  const token = process.env.EDGESSH_ACCESS_TOKEN || await cloudflared(['token', `-app=${origin}`], 15_000, signal);
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw cliError('auth', 'Invalid Access token');
  return token;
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
    response = await fetch(`${origin}/api/health`, {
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
export async function cliToken(origin) {
  return cliTokenValue(process.env.EDGESSH_TOKEN || (await loadConfig()).tokens?.[origin], 'Run edgessh login --url <site> first');
}
export async function saveToken(origin, token) {
  const config = await loadConfig();
  await saveConfig({ ...config, origin, tokens: { ...config.tokens, [origin]: cliTokenValue(token, 'Invalid CLI token') } });
}
export async function authFor(origin, signal) {
  const { authProvider } = await health(origin, signal);
  if (authProvider === 'github') return { provider: 'github', mode: 'bearer', token: await cliToken(origin) };
  return { provider: 'cloudflare', mode: 'access', token: await accessToken(origin, signal) };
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
      const exchanged = await fetch(`${origin}/api/cli-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, verifier }),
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
