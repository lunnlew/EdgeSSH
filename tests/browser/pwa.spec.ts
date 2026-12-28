import { test, expect, type Page } from '@playwright/test';

const host = {
  id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 2222, username: 'deploy',
  group: '生产环境', authMethod: 'publickey', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
  fingerprint: '', system: null, location: null, hasCredential: true, updatedAt: Date.now(),
};

async function mockApi(page: Page) {
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [host] } });
    if (path === `/api/hosts/${host.id}/status`) return route.fulfill({ json: { status: 'online', scope: 'target', host: host.host, port: host.port, latencyMs: 12, checkedAt: Date.now() } });
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/keychain') return route.fulfill({ json: { keys: [] } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { previewAvailable: false } });
    if (path === '/api/mesh/config') return route.fulfill({ json: { enabled: false } });
    return route.fulfill({ json: {} });
  });
}

test('PWA 元数据可读取，安装提示与离线横幅在首页和工作台均可触达', { tag: '@pwa' }, async ({ page, context }) => {
  await mockApi(page);
  await page.goto('/');
  await expect(page.locator('.home-brand')).toBeVisible();

  const manifest = await page.evaluate(async () => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    const response = await fetch(link!.href);
    return { href: link!.href, contentType: response.headers.get('content-type') ?? '', body: await response.json() };
  });
  expect(manifest.href).toBe('http://127.0.0.1:5173/manifest.webmanifest');
  expect(manifest.contentType).toMatch(/manifest/);
  expect(manifest.body.name).toBe('EdgeSSH · Private workspace');
  expect(manifest.body.display).toBe('standalone');
  expect(manifest.body.start_url).toBe('/');
  expect(manifest.body.icons.map((icon: { sizes: string }) => icon.sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
  for (const icon of manifest.body.icons as Array<{ src: string }>) {
    const response = await page.evaluate(async (src) => {
      const result = await fetch(src);
      return { status: result.status, contentType: result.headers.get('content-type') ?? '' };
    }, icon.src);
    expect(response.status).toBe(200);
    expect(response.contentType).toContain('image/png');
  }
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#080b10');
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute('href', '/icons/apple-touch-icon.png');
  await expect(page.locator('link[rel="icon"][sizes="192x192"]')).toHaveAttribute('href', '/icons/icon-192.png');

  const dashboardInstall = page.locator('#dashboard [data-pwa-install]');
  const workspaceInstall = page.locator('#app [data-pwa-install]');
  await expect(dashboardInstall).toBeHidden();
  await expect(workspaceInstall).toBeHidden();
  await page.evaluate(() => {
    (window as any).__installPromptCalls = 0;
    const event = new Event('beforeinstallprompt', { cancelable: true });
    Object.defineProperty(event, 'prompt', {
      value: () => { (window as any).__installPromptCalls += 1; return Promise.resolve(); },
    });
    Object.defineProperty(event, 'userChoice', { value: Promise.resolve({ outcome: 'accepted', platform: 'web' }) });
    window.dispatchEvent(event);
  });
  await expect(dashboardInstall).toBeVisible();
  expect(await workspaceInstall.evaluate((element) => (element as HTMLButtonElement).hidden)).toBe(false);
  await dashboardInstall.click();
  expect(await page.evaluate(() => (window as any).__installPromptCalls)).toBe(1);
  await expect(dashboardInstall).toBeHidden();
  await expect(page.locator('#toast-region')).toContainText('EdgeSSH 已安装到桌面。');

  await context.setOffline(true);
  await expect(page.locator('#network-banner')).toBeVisible();
  await expect(page.locator('#network-banner')).toContainText('离线模式：仅显示已缓存的界面外壳');
  await context.setOffline(false);
  await expect(page.locator('#network-banner')).toBeHidden();
  await expect(page.locator('#toast-region')).toContainText('网络已恢复。');
});

test.describe('PWA 离线外壳（生产构建）', () => {
  test.use({ baseURL: 'http://127.0.0.1:4173' });

  test('生产构建注册 Service Worker 并预缓存外壳，离线重载仍能展示界面且 API 不进入缓存', { tag: ['@pwa', '@critical'] }, async ({ page, context }) => {
    await mockApi(page);
    await page.goto('/');
    await expect(page.locator('.home-brand')).toBeVisible();
    await page.waitForFunction(() => navigator.serviceWorker?.controller !== null, undefined, { timeout: 20_000 });

    const cacheState = await page.evaluate(async () => {
      const names = await caches.keys();
      const shellName = names.find((name) => name.startsWith('edgessh-pwa-shell-'));
      const assetName = names.find((name) => name.startsWith('edgessh-pwa-assets-'));
      const readKeys = async (name?: string) => {
        if (!name) return [] as string[];
        const cache = await caches.open(name);
        return (await cache.keys()).map((request) => new URL(request.url).pathname);
      };
      return {
        names,
        shellKeys: await readKeys(shellName),
        assetKeys: await readKeys(assetName),
        controller: Boolean(navigator.serviceWorker.controller),
      };
    });
    expect(cacheState.names.some((name) => name.startsWith('edgessh-pwa-shell-v'))).toBe(true);
    expect(cacheState.controller).toBe(true);
    expect(cacheState.shellKeys).toEqual(expect.arrayContaining([
      '/', '/manifest.webmanifest', '/favicon.svg', '/icons/icon-192.png', '/icons/icon-512.png',
      '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png',
    ]));
    expect(cacheState.shellKeys.some((path) => path.startsWith('/assets/') && path.endsWith('.js'))).toBe(true);
    expect(cacheState.shellKeys.some((path) => path.endsWith('.css'))).toBe(true);
    expect([...cacheState.shellKeys, ...cacheState.assetKeys].some((path) => path.startsWith('/api'))).toBe(false);
    expect(cacheState.shellKeys).not.toContain('/sw.js');
    expect(cacheState.shellKeys).not.toContain('/pwa-sw-policy.js');

    const precache = await page.evaluate(async () => (await fetch('/pwa-precache-manifest.json')).json() as Promise<string[]>);
    expect(precache.some((path) => path.includes('/home-page-'))).toBe(true);
    expect(precache.some((path) => path.includes('/xterm-'))).toBe(false);
    expect(precache.some((path) => path.includes('/editor-'))).toBe(false);

    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.home-brand')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#network-banner')).toBeVisible();
    await expect(page.locator('#network-banner')).toContainText('离线模式');
    await context.setOffline(false);
    await expect(page.locator('#network-banner')).toBeHidden();
  });
});
