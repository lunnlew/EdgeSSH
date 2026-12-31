import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ASSET_CACHE,
  CACHE_PREFIX,
  CORE_PATHS,
  MAX_RUNTIME_ASSETS,
  SHELL_CACHE,
  SHELL_VERSION,
  PRECACHE_MANIFEST,
  extractShellAssets,
  isBypassedPath,
  isCacheableResponse,
  isStaticAssetPath,
  parsePrecacheManifest,
} from '../frontend/public/pwa-sw-policy.js';
import {
  bytesToBase64Url, pushEndpointHash, pushSupported, setupServiceWorker, urlBase64ToUint8Array,
} from '../frontend/src/app/pwa.ts';

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

function pngSize(relative: string): { width: number; height: number } {
  const bytes = readFileSync(new URL(relative, import.meta.url));
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(bytes.subarray(12, 16).toString('ascii'), 'IHDR');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

test('manifest 声明独立窗口、稳定入口与可安装图标，且引用的 PNG 尺寸一致', () => {
  const manifest = JSON.parse(read('../frontend/public/manifest.webmanifest'));
  assert.equal(manifest.name, 'EdgeSSH · Private workspace');
  assert.equal(manifest.short_name, 'EdgeSSH');
  assert.equal(manifest.id, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.background_color, '#080b10');
  assert.equal(manifest.theme_color, '#080b10');
  assert.equal(manifest.prefer_related_applications, false);
  assert.ok(manifest.icons.length >= 3);
  const declared = new Map<string, { sizes: string; purpose?: string }>();
  for (const icon of manifest.icons) {
    assert.equal(icon.type, 'image/png');
    const [width, height] = icon.sizes.split('x').map(Number);
    assert.deepEqual(pngSize(`../frontend/public${icon.src}`), { width, height });
    declared.set(icon.src, icon);
  }
  assert.equal(declared.get('/icons/icon-192.png')?.sizes, '192x192');
  assert.equal(declared.get('/icons/icon-512.png')?.sizes, '512x512');
  assert.equal(declared.get('/icons/icon-maskable-512.png')?.purpose, 'maskable');
  assert.deepEqual(pngSize('../frontend/public/icons/apple-touch-icon.png'), { width: 180, height: 180 });
  // 预缓存核心列表覆盖 manifest、apple 图标与 favicon，避免安装后漏掉离线所需资源。
  for (const path of ['/manifest.webmanifest', '/favicon.svg', '/icons/apple-touch-icon.png', ...declared.keys()]) {
    assert.ok(CORE_PATHS.includes(path), `CORE_PATHS 缺少 ${path}`);
  }
});

test('index.html 提供 PWA 元数据、安装/更新入口与离线横幅，主题色与 manifest 一致', () => {
  const html = read('../frontend/index.html');
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest" \/>/);
  assert.match(html, /<link rel="apple-touch-icon" href="\/icons\/apple-touch-icon\.png" \/>/);
  assert.match(html, /<meta name="theme-color" content="#080b10" \/>/);
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes" \/>/);
  assert.match(html, /<meta name="mobile-web-app-capable" content="yes" \/>/);
  assert.match(html, /<meta name="apple-mobile-web-app-title" content="EdgeSSH" \/>/);
  assert.match(html, /id="install-app"[^>]*data-pwa-install[^>]*hidden/);
  assert.match(html, /id="app-update"[^>]*data-pwa-update[^>]*hidden/);
  assert.match(html, /id="network-banner"[^>]*role="status"[^>]*hidden/);
  assert.match(html, /data-i18n-zh="离线模式[^"]+" data-i18n-en="Offline: only the cached app shell/);
  // 首页自带独立顶栏，也需要同样的安装/更新入口。
  const dashboardTemplate = read('../frontend/src/features/home/view.ts');
  assert.match(dashboardTemplate, /data-pwa-install hidden/);
  assert.match(dashboardTemplate, /data-pwa-update hidden/);
});

test('Service Worker 策略只缓存同源静态资源，跳过 API、认证、转发与自身脚本', () => {
  assert.equal(SHELL_CACHE, `${CACHE_PREFIX}shell-${SHELL_VERSION}`);
  assert.equal(ASSET_CACHE, `${CACHE_PREFIX}assets-${SHELL_VERSION}`);
  assert.equal(MAX_RUNTIME_ASSETS, 120);
  for (const path of ['/api', '/api/hosts', '/auth', '/auth/login', '/auth/callback', '/cli-auth', '/_forward/preview', '/sw.js', '/pwa-sw-policy.js']) {
    assert.equal(isBypassedPath(path), true, path);
    assert.equal(isStaticAssetPath(path), false, path);
  }
  for (const path of ['/apiary', '/author', '/assets/index-abc.js', '/icons/icon-512.png', '/manifest.webmanifest', '/favicon.svg']) {
    assert.equal(isBypassedPath(path), false, path);
    assert.equal(isStaticAssetPath(path), true, path);
  }
  assert.equal(isStaticAssetPath('/'), false);
  assert.equal(isStaticAssetPath('/index.html'), false);

  const basic = (status: number, type: string, headers: Record<string, string> = {}) => ({
    status, type, headers: new Headers(headers),
  });
  assert.equal(isCacheableResponse(basic(200, 'basic')), true);
  assert.equal(isCacheableResponse(basic(206, 'basic')), false);
  assert.equal(isCacheableResponse(basic(404, 'basic')), false);
  assert.equal(isCacheableResponse(basic(200, 'cors')), false);
  assert.equal(isCacheableResponse(basic(200, 'opaque')), false);
  assert.equal(isCacheableResponse(basic(200, 'basic', { 'set-cookie': 'sid=secret' })), false);
  assert.equal(isCacheableResponse(null), false);

  const html = `<!doctype html><html><head>
    <link rel="manifest" href="/manifest.webmanifest">
    <link rel="stylesheet" crossorigin href="/assets/index-abc.css">
    <link rel="modulepreload" crossorigin href="/assets/chunk-def.js">
    <link rel="icon" href="/favicon.svg">
    <link rel="icon" href="https://cdn.example.com/x.png">
  </head><body>
    <script type="module" crossorigin src="/assets/index-abc.js"></script>
    <script src="data:text/javascript,console.log(1)"></script>
    <script src="//cdn.example.com/x.js"></script>
    <script src="https://cdn.example.com/y.js"></script>
    <a href="/docs">docs</a>
  </body></html>`;
  assert.deepEqual(new Set(extractShellAssets(html)), new Set([
    '/manifest.webmanifest', '/assets/index-abc.css', '/assets/chunk-def.js', '/favicon.svg', '/assets/index-abc.js',
  ]));
  assert.deepEqual(extractShellAssets('<!doctype html><script src="/auth/login"></script>'), []);

  assert.equal(PRECACHE_MANIFEST, '/pwa-precache-manifest.json');
  assert.deepEqual(parsePrecacheManifest([
    '/assets/index-abc.js', '/assets/index-abc.css', '/assets/index-abc.js',
    '/api/hosts', '/assets/../api/hosts', 'https://cdn.example.com/x.js', 42,
  ]), ['/assets/index-abc.js', '/assets/index-abc.css']);
  assert.deepEqual(parsePrecacheManifest({}), []);

  const sw = read('../frontend/public/sw.js');
  assert.match(sw, /from '\.\/pwa-sw-policy\.js'/);
  assert.match(sw, /addEventListener\('install'/);
  assert.match(sw, /addEventListener\('activate'/);
  assert.match(sw, /addEventListener\('fetch'/);
  assert.match(sw, /SKIP_WAITING/);
  assert.match(sw, /isBypassedPath\(url\.pathname\)/);
  assert.match(sw, /request\.headers\.has\('Authorization'\)/);
  assert.match(sw, /request\.headers\.has\('Range'\)/);
  assert.doesNotMatch(sw, /\/api\/|\/api'/);
  // Web Push 事件：展示系统通知并支持点击聚焦应用；不改变 /api 绕过缓存的 fetch 边界。
  assert.match(sw, /addEventListener\('push'/);
  assert.match(sw, /addEventListener\('notificationclick'/);
  assert.match(sw, /showNotification\(/);
  assert.match(sw, /notification\.close\(\)/);
  assert.match(sw, /clients\.matchAll/);
  assert.match(sw, /openWindow\(/);
  assert.match(sw, /data\.url\.startsWith\('\/'\)/);
  assert.match(sw, /isBypassedPath\(url\.pathname\)/);
});

test('Web Push 客户端辅助：VAPID 公钥解码、base64url 编码与 endpoint 摘要稳定', async () => {
  const bytes = new Uint8Array([0x04, 0xfb, 0xff, 0x10, 0x00, 0x7f]);
  const encoded = bytesToBase64Url(bytes);
  assert.equal(encoded, 'BPv_EAB_');
  assert.deepEqual([...urlBase64ToUint8Array(encoded)], [...bytes]);
  assert.deepEqual([...urlBase64ToUint8Array('AQI')], [1, 2]);
  assert.deepEqual([...urlBase64ToUint8Array('AQI=')], [1, 2]);
  assert.throws(() => urlBase64ToUint8Array('not base64!'));
  const hash = await pushEndpointHash('https://fcm.googleapis.com/fcm/send/abc');
  assert.match(hash, /^[a-f0-9]{16}$/);
  assert.equal(hash, await pushEndpointHash('https://fcm.googleapis.com/fcm/send/abc'));
  assert.notEqual(hash, await pushEndpointHash('https://fcm.googleapis.com/fcm/send/def'));
  // Node 环境无浏览器 Service Worker / 通知 API：需报告不支持而非抛错。
  assert.equal(pushSupported(), false);
});

class FakeButton extends EventTarget {
  hidden = true;
  disabled = false;
}

class FakeWorker extends EventTarget {
  state = 'installing';
  readonly messages: unknown[] = [];
  postMessage(message: unknown): void { this.messages.push(message); }
}

class FakeRegistration extends EventTarget {
  waiting: FakeWorker | null = null;
  installing: FakeWorker | null = null;
}

class FakeContainer extends EventTarget {
  controller: FakeWorker | null = null;
  readonly registration = new FakeRegistration();
  registerArgs?: unknown[];
  register(...args: unknown[]): Promise<FakeRegistration> {
    this.registerArgs = args;
    return Promise.resolve(this.registration);
  }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('Service Worker 首次安装不显示更新按钮，有新版本等待且已有控制器时才提示', async () => {
  const container = new FakeContainer();
  const buttons = [new FakeButton(), new FakeButton()];
  setupServiceWorker(container as unknown as ServiceWorkerContainer, buttons as unknown as HTMLButtonElement[], () => {});
  await flush();
  assert.deepEqual(container.registerArgs, ['/sw.js', { scope: '/', type: 'module' }]);
  assert.equal(buttons.every((button) => button.hidden), true);

  const first = new FakeWorker();
  container.registration.installing = first;
  container.registration.dispatchEvent(new Event('updatefound'));
  first.state = 'installed';
  first.dispatchEvent(new Event('statechange'));
  assert.equal(buttons.every((button) => button.hidden), true, '首次安装不应提示更新');

  const next = new FakeWorker();
  container.controller = new FakeWorker();
  container.registration.installing = next;
  container.registration.dispatchEvent(new Event('updatefound'));
  next.state = 'installed';
  container.registration.waiting = next;
  next.dispatchEvent(new Event('statechange'));
  assert.equal(buttons.every((button) => !button.hidden), true, '有新版本等待且旧页面受控时应显示更新按钮');
});

test('点击更新按钮发送 SKIP_WAITING，controllerchange 后只重载一次', async () => {
  const container = new FakeContainer();
  const controller = new FakeWorker();
  container.controller = controller;
  const waiting = new FakeWorker();
  container.registration.waiting = waiting;
  const buttons = [new FakeButton()];
  let reloads = 0;
  setupServiceWorker(container as unknown as ServiceWorkerContainer, buttons as unknown as HTMLButtonElement[], () => { reloads += 1; });
  await flush();
  assert.equal(buttons[0].hidden, false);

  buttons[0].dispatchEvent(new Event('click'));
  assert.deepEqual(waiting.messages, [{ type: 'SKIP_WAITING' }]);
  assert.equal(buttons[0].disabled, true);
  container.dispatchEvent(new Event('controllerchange'));
  container.dispatchEvent(new Event('controllerchange'));
  assert.equal(reloads, 1);
});

test('没有等待中的新版本时点击更新只隐藏按钮，不重载也不要求刷新', async () => {
  const container = new FakeContainer();
  container.controller = new FakeWorker();
  const buttons = [new FakeButton()];
  let reloads = 0;
  setupServiceWorker(container as unknown as ServiceWorkerContainer, buttons as unknown as HTMLButtonElement[], () => { reloads += 1; });
  await flush();
  buttons[0].hidden = false;
  buttons[0].dispatchEvent(new Event('click'));
  assert.equal(buttons[0].hidden, true);
  assert.equal(reloads, 0);
});
