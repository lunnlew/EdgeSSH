// Service Worker 与 Node 测试共用的缓存策略（纯函数，不访问浏览器状态）。
export const CACHE_PREFIX = 'edgessh-pwa-';
// 调整缓存策略或预缓存列表时递增，激活阶段会清掉旧版本缓存。
export const SHELL_VERSION = 'v3';
export const SHELL_CACHE = `${CACHE_PREFIX}shell-${SHELL_VERSION}`;
export const ASSET_CACHE = `${CACHE_PREFIX}assets-${SHELL_VERSION}`;
export const MAX_RUNTIME_ASSETS = 120;
export const PRECACHE_MANIFEST = '/pwa-precache-manifest.json';

export const CORE_PATHS = Object.freeze([
  '/',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
]);

// 认证、API 与端口转发请求由浏览器直接发往网络，既不经 SW 缓存也不离线回退。
const BYPASS_PREFIXES = ['/api/', '/auth/', '/_forward/'];
const BYPASS_PATHS = new Set(['/api', '/auth', '/cli-auth', '/sw.js', '/pwa-sw-policy.js']);

export function isBypassedPath(pathname) {
  if (BYPASS_PATHS.has(pathname)) return true;
  return BYPASS_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export function isStaticAssetPath(pathname) {
  if (pathname === '/' || pathname === '/index.html') return false;
  return !isBypassedPath(pathname);
}

/** 构建产物清单只接受 /assets/ 下的同源静态脚本与样式，避免把任意路径写入预缓存。 */
export function parsePrecacheManifest(value) {
  if (!Array.isArray(value)) return [];
  const assets = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !item.startsWith('/assets/') || item.includes('..')) continue;
    if (!isStaticAssetPath(item)) continue;
    assets.add(item);
  }
  return [...assets];
}

export function isCacheableResponse(response) {
  if (!response || response.status !== 200 || response.type !== 'basic') return false;
  // 带 Cookie 的响应可能包含会话边界，不进入离线缓存。
  return !response.headers.has('set-cookie') && !response.headers.has('set-cookie2');
}

/**
 * 从 HTML 壳中收集同源静态资源（Vite 构建后的入口脚本、样式与 modulepreload）。
 * 不收集外链、data:/blob:、认证/API 路径，避免把运行时数据带入离线缓存。
 */
export function extractShellAssets(html) {
  const assets = new Set();
  const pattern = /<(?:script|link)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  for (const match of html.matchAll(pattern)) {
    const value = match[1].trim();
    if (!value || value.startsWith('data:') || value.startsWith('blob:') || value.startsWith('//')) continue;
    let url;
    try { url = new URL(value, 'https://shell.invalid/'); } catch { continue; }
    if (url.origin !== 'https://shell.invalid') continue;
    if (url.pathname === '/' || isBypassedPath(url.pathname)) continue;
    assets.add(url.pathname + url.search);
  }
  return [...assets];
}
