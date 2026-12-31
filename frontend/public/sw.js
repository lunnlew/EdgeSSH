import {
  ASSET_CACHE,
  CACHE_PREFIX,
  CORE_PATHS,
  MAX_RUNTIME_ASSETS,
  PRECACHE_MANIFEST,
  SHELL_CACHE,
  extractShellAssets,
  isBypassedPath,
  isCacheableResponse,
  isStaticAssetPath,
  parsePrecacheManifest,
} from './pwa-sw-policy.js';

// 以 ES Module 注册（register('/sw.js', { type: 'module' })）。
// 只缓存同源静态外壳：/api、/auth、/cli-auth、/_forward 与 WebSocket 请求从不进入缓存。
const scope = typeof self !== 'undefined' ? self : null;

function offlineFallback() {
  return new Response(`<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>EdgeSSH · Offline</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #080b10; color: #e9f0f3; font: 14px/1.7 system-ui, sans-serif; }
      main { max-width: 420px; padding: 24px; }
      h1 { color: #69e6b4; font: 700 20px/1.2 ui-monospace, monospace; }
      p { margin: 12px 0 0; color: #8496a3; }
    </style>
  </head>
  <body>
    <main>
      <h1>&gt;_ EdgeSSH</h1>
      <p>离线外壳尚未缓存，请恢复网络后重新打开。</p>
      <p lang="en">The offline shell is not cached yet. Reconnect and reopen EdgeSSH.</p>
    </main>
  </body>
</html>`, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

async function precacheShell() {
  const cache = await caches.open(SHELL_CACHE);
  const shellResponse = await fetch(new Request('/', { cache: 'reload' }));
  if (!isCacheableResponse(shellResponse)) throw new Error('App shell unavailable');
  const html = await shellResponse.clone().text();
  await cache.put('/', shellResponse);
  const paths = new Set([...CORE_PATHS, ...extractShellAssets(html)]);
  try {
    const manifestResponse = await fetch(new Request(PRECACHE_MANIFEST, { cache: 'reload' }));
    if (isCacheableResponse(manifestResponse)) {
      for (const asset of parsePrecacheManifest(await manifestResponse.json())) paths.add(asset);
    }
  } catch {
    // 清单缺失时仍预缓存 HTML 壳直接引用的入口资源。
  }
  await Promise.all([...paths].map(async (path) => {
    if (path === '/') return;
    try {
      const response = await fetch(new Request(path, { cache: 'reload' }));
      if (isCacheableResponse(response)) await cache.put(path, response);
    } catch {
      // 可选静态资源缺失不应让整个安装失败；离线时对应资源仅暂不可用。
    }
  }));
}

async function activateShell() {
  const names = await caches.keys();
  await Promise.all(names
    .filter((name) => name.startsWith(CACHE_PREFIX) && name !== SHELL_CACHE && name !== ASSET_CACHE)
    .map((name) => caches.delete(name)));
  await scope.clients.claim();
}

async function putRuntimeAsset(cache, request, response) {
  try {
    await cache.put(request, response);
    const keys = await cache.keys();
    for (let index = 0; index < keys.length - MAX_RUNTIME_ASSETS; index += 1) {
      await cache.delete(keys[index]);
    }
  } catch {
    // 存储配额不足或被禁用时仍返回网络响应，不影响在线使用。
  }
}

async function cacheFirstAsset(request) {
  const shell = await caches.open(SHELL_CACHE);
  const runtime = await caches.open(ASSET_CACHE);
  // 构建后的 module 脚本/样式带 crossorigin，请求与预缓存请求的 Origin 头不同；
  // 静态资源按 URL 命中即可，忽略 Vary 头避免离线时误判未缓存。
  const cached = await runtime.match(request, { ignoreVary: true })
    ?? await shell.match(request, { ignoreVary: true });
  if (cached) return cached;
  const response = await fetch(request);
  if (isCacheableResponse(response)) await putRuntimeAsset(runtime, request, response.clone());
  return response;
}

async function networkFirstNavigation(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request);
    const contentType = response.headers.get('Content-Type') ?? '';
    if (isCacheableResponse(response) && contentType.includes('text/html')) {
      const finalUrl = new URL(response.url);
      if (finalUrl.origin === scope.location.origin && !isBypassedPath(finalUrl.pathname)) {
        await cache.put('/', response.clone());
      }
    }
    return response;
  } catch {
    const cached = await cache.match('/', { ignoreVary: true });
    return cached ?? offlineFallback();
  }
}

function handleFetch(event) {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== scope.location.origin) return;
  if (isBypassedPath(url.pathname)) return;
  if (request.headers.has('Authorization') || request.headers.has('Range')) return;
  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request));
    return;
  }
  if (!isStaticAssetPath(url.pathname)) return;
  event.respondWith(cacheFirstAsset(request));
}

function parsePushPayload(event) {
  const fallback = { title: 'EdgeSSH 告警', body: '', url: '/', tag: 'edgessh-alert' };
  const raw = event.data ? event.data.text() : '';
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ...fallback, body: typeof raw === 'string' ? raw.slice(0, 2000) : '' };
  }
  const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim().slice(0, 120) : fallback.title;
  const body = typeof data.body === 'string' ? data.body.slice(0, 2000) : '';
  const url = typeof data.url === 'string' && data.url.startsWith('/') && !data.url.startsWith('//') ? data.url : '/';
  const tag = typeof data.tag === 'string' && data.tag ? data.tag.slice(0, 64) : fallback.tag;
  return { title, body, url, tag };
}

async function focusOrOpenApp(target) {
  const windows = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of windows) {
    if ('focus' in client) {
      await client.focus();
      return;
    }
  }
  if (scope.clients.openWindow) await scope.clients.openWindow(target);
}

if (scope) {
  scope.addEventListener('install', (event) => {
    // 不自动 skipWaiting：已打开页面由用户点击「更新」后切换新版本，避免后台刷新打断会话。
    event.waitUntil(precacheShell());
  });
  scope.addEventListener('activate', (event) => event.waitUntil(activateShell()));
  scope.addEventListener('message', (event) => {
    if (event.data?.type === 'SKIP_WAITING') void scope.skipWaiting();
  });
  scope.addEventListener('fetch', handleFetch);
  scope.addEventListener('push', (event) => {
    if (!scope.registration) return;
    const payload = parsePushPayload(event);
    event.waitUntil(scope.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: payload.tag,
      data: { url: payload.url },
    }));
  });
  scope.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const data = event.notification.data ?? {};
    const target = typeof data.url === 'string' && data.url.startsWith('/') && !data.url.startsWith('//') ? data.url : '/';
    event.waitUntil(focusOrOpenApp(target));
  });
}
