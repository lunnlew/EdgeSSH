import { mkdir, readFile, writeFile, rename, rm, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';

export function siteOrigin(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Use the site origin, e.g. https://ssh.example.com');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('HTTPS is required except for localhost development');
  return url.origin;
}
export function configPath() {
  return process.env.EDGESSH_CONFIG || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'edgessh', 'config.json');
}
export async function loadConfig() {
  try { return JSON.parse(await readFile(configPath(), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { knownHosts: {} }; throw error; }
}
export async function saveConfig(config) {
  const path = configPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
    if (process.platform !== 'win32') await chmod(path, 0o600);
  } finally { await rm(temporary, { force: true }); }
}
export function cloudflared(args, timeout = 15_000, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn('cloudflared', ['access', ...args], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, signal });
    let output = '';
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      if (output.length > 128 * 1024) child.kill();
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(new Error(error.code === 'ENOENT' ? 'Install cloudflared first: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/' : 'cloudflared was interrupted'));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error('Access authentication failed or expired. Run edgessh login --url <site>'));
      const token = output.match(/(?:^|\s)([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?:\s|$)/)?.[1];
      if (!token) return reject(new Error('cloudflared did not return an Access token. Run edgessh login again'));
      resolve(token);
    });
  });
}
export async function accessToken(origin, signal) {
  const token = process.env.EDGESSH_ACCESS_TOKEN || await cloudflared(['token', `-app=${origin}`], 15_000, signal);
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw new Error('Invalid Access token');
  return token;
}
function jwtToken(value, message) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) throw new Error(message);
  return value;
}
export async function health(origin, signal) {
  try {
    const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]) });
    if (!response.ok) return { authProvider: 'cloudflare' };
    const value = await response.json();
    return value && typeof value === 'object' ? value : { authProvider: 'cloudflare' };
  } catch { return { authProvider: 'cloudflare' }; }
}
export async function cliToken(origin) {
  return jwtToken(process.env.EDGESSH_TOKEN || (await loadConfig()).tokens?.[origin], 'Run edgessh login --url <site> first');
}
export async function saveToken(origin, token) {
  const config = await loadConfig();
  await saveConfig({ ...config, origin, tokens: { ...config.tokens, [origin]: jwtToken(token, 'Invalid CLI token') } });
}
export async function authFor(origin, signal) {
  const { authProvider } = await health(origin, signal);
  if (authProvider === 'github') return { provider: 'github', mode: 'bearer', token: await cliToken(origin) };
  return { provider: 'cloudflare', mode: 'access', token: await accessToken(origin, signal) };
}
// GitHub OAuth 模式：在本机回环端口接收管理员浏览器授权后签发的 CLI 令牌，令牌不经过任何第三方服务。
export async function githubBrowserLogin(origin, signal, timeout = 300_000) {
  const state = randomBytes(24).toString('base64url');
  let settled = false;
  let resolveToken, rejectToken;
  const result = new Promise((resolve, reject) => { resolveToken = resolve; rejectToken = reject; });
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) {
      response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Invalid CLI login callback');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end('<h1>EdgeSSH CLI 登录完成</h1><p>可以关闭此页面，回到终端继续操作。</p>');
    finish(url.searchParams.get('token') ?? '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const redirect = `http://127.0.0.1:${server.address().port}/callback`;
  const authUrl = `${origin}/cli-auth?redirect=${encodeURIComponent(redirect)}&state=${encodeURIComponent(state)}`;
  const finish = (token) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    server.closeAllConnections?.();
    server.close();
    if (token) resolveToken(token);
    else rejectToken(new Error('CLI 登录已取消或超时'));
  };
  const onAbort = () => finish('');
  const timer = setTimeout(() => finish(''), timeout);
  signal?.addEventListener('abort', onAbort, { once: true });
  process.stderr.write(`在已登录 ${origin} 的浏览器中打开：\n${authUrl}\n`);
  if (process.platform !== 'win32') {
    const child = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [authUrl], { stdio: 'ignore', detached: true });
    child.once('error', () => {});
    child.unref();
  }
  try { return jwtToken(await result, 'CLI 登录未返回有效令牌'); }
  finally { finish(''); }
}
