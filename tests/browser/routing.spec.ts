import { test, expect } from '@playwright/test';

test('未登录访问功能页会被保护并回到首页登录入口', { tag: ['@routing', '@critical'] }, async ({ page }) => {
  const requests: string[] = [];
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    requests.push(`${route.request().method()} ${path}`);
    if (path === '/api/auth/me') return route.fulfill({ status: 401, json: { error: '登录已过期，请重新登录。' } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/files');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('body')).toHaveAttribute('data-route', 'home');
  await expect(page.locator('#account-label')).toHaveText('未登录');
  await expect(page.locator('#account-action')).toHaveAttribute('href', '/auth/login');
  await expect(page.locator('.files-page')).toHaveCount(0);
  expect(requests.filter((item) => item === 'GET /api/auth/me')).toHaveLength(1);
  expect(requests).not.toContain('GET /api/hosts');
  expect(requests.some((item) => /\/api\/(snippets|keychain|forward)/.test(item))).toBe(false);
});

test('首页进入后后台预加载管理页，点击主导航不再加载页面模块', { tag: ['@routing', '@critical'] }, async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [] } });
    if (path === '/api/keychain') return route.fulfill({ json: { keys: [] } });
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { previewAvailable: false } });
    return route.fulfill({ json: {} });
  });
  const moduleRequested = (module: string) => requests.some((url) => url.includes(`/src/features/${module}`));
  const pageModules = [
    'workspace/runtime.ts', 'files/page.ts', 'files/list.ts', 'files/manager.ts', 'files/tree.ts',
    'snippets/page.ts', 'keychain/page.ts', 'forward/page.ts', 'agent-cli/page.ts',
  ];
  await page.goto('/');
  await expect(page.locator('.home-brand')).toBeVisible();
  await expect.poll(() => pageModules.every(moduleRequested)).toBe(true);

  await expect(page.locator('.files-page')).toBeHidden();
  await expect(page.locator('#snippets-page')).toBeHidden();
  await expect(page.locator('.keychain-page')).toBeHidden();
  await expect(page.locator('.forward-page')).toBeHidden();
  await expect(page.locator('.agent-cli-page')).toBeHidden();
  await expect(page.locator('#connection-panel')).toBeHidden();

  const beforeNavigation = requests.length;
  const moduleRequestsAfterClick = () => requests.slice(beforeNavigation)
    .filter((url) => url.includes('/src/features/') && /\/(?:page|list|manager|tree|runtime)\.ts/.test(url));
  await page.locator('#rail-files').click();
  await expect(page.locator('body')).toHaveAttribute('data-route', 'files');
  await expect(page.locator('.files-page')).toBeVisible();
  expect(moduleRequestsAfterClick()).toEqual([]);

  await page.locator('#rail-snippets').click();
  await expect(page.locator('body')).toHaveAttribute('data-route', 'snippets');
  await expect(page.locator('#snippets-page')).toBeVisible();
  await page.locator('#rail-keychain').click();
  await expect(page.locator('body')).toHaveAttribute('data-route', 'keychain');
  await expect(page.locator('.keychain-page')).toBeVisible();
  await page.locator('#rail-forward').click();
  await expect(page.locator('body')).toHaveAttribute('data-route', 'forward');
  await expect(page.locator('.forward-page')).toBeVisible();
  await page.locator('#rail-agent-cli').click();
  await expect(page.locator('body')).toHaveAttribute('data-route', 'agent-cli');
  await expect(page.locator('.agent-cli-page')).toBeVisible();
  expect(moduleRequestsAfterClick()).toEqual([]);
});

test('直达工作台与转发页按路由加载，不执行首页后台预加载', { tag: ['@routing', '@critical'] }, async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [] } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { previewAvailable: false } });
    return route.fulfill({ json: {} });
  });
  const requested = (module: string) => requests.some((url) => url.includes(`/src/features/${module}`));
  await page.goto('/workspace?host=192.0.2.10&port=2222&username=deploy');
  await expect(page.locator('body')).toHaveAttribute('data-route', 'workspace');
  await expect(page.locator('#connection-panel')).toBeVisible();
  await expect(page.locator('#host')).toHaveValue('192.0.2.10');
  expect(requested('files/manager.ts')).toBe(false);
  expect(requested('files/tree.ts')).toBe(false);
  expect(requested('processes/manager.ts')).toBe(false);
  expect(requested('forward/page.ts')).toBe(false);
  expect(requested('keychain/page.ts')).toBe(false);
  expect(requested('agent-cli/page.ts')).toBe(false);

  await page.goto('/forward');
  await expect(page.locator('body')).toHaveAttribute('data-route', 'forward');
  await expect(page.locator('.forward-page')).toBeVisible();
  await expect(page.locator('#dashboard')).toBeVisible();
  await expect(page.locator('.keychain-page')).toHaveCount(0);
  await expect(page.locator('.files-page')).toHaveCount(0);
});

test('首页主机编辑、备份与安全对话框仅在首次打开时加载', { tag: '@routing' }, async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [] } });
    if (path === '/api/keychain') return route.fulfill({ json: { keys: [] } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  await expect(page.locator('.home-brand')).toBeVisible();
  await expect(page.locator('#host-editor-dialog')).toHaveCount(0);
  await expect(page.locator('#backup-dialog')).toHaveCount(0);
  const lazyDialogRequested = (module: string) => requests.some((url) => url.includes(`/src/features/${module}`));
  expect(lazyDialogRequested('hosts/editor.ts')).toBe(false);
  expect(lazyDialogRequested('hosts/backup/dialog.ts')).toBe(false);
  expect(lazyDialogRequested('security/dialog.ts')).toBe(false);
  // 密钥链属于主导航页面，会在首页后台预加载；安全中心对话框仍按需加载。
  await expect.poll(() => lazyDialogRequested('keychain/page.ts')).toBe(true);
  expect(lazyDialogRequested('security/dialog.ts')).toBe(false);

  await page.locator('#open-backup').click();
  await expect(page.locator('#backup-dialog')).toBeVisible();
  expect(lazyDialogRequested('hosts/backup/dialog.ts')).toBe(true);
  await page.locator('#close-backup-dialog').click();
  await expect(page.locator('#backup-dialog')).toBeHidden();

  await page.locator('#open-security').click();
  await expect(page.locator('#security-dialog')).toBeVisible();
  expect(lazyDialogRequested('security/dialog.ts')).toBe(true);
  expect(lazyDialogRequested('keychain/page.ts')).toBe(true);
  await page.locator('#close-security-dialog').click();
  await expect(page.locator('#security-dialog')).toBeHidden();

  await page.getByRole('button', { name: '＋ 添加主机', exact: true }).click();
  await expect(page.locator('#host-editor-dialog')).toBeVisible();
  expect(lazyDialogRequested('hosts/editor.ts')).toBe(true);
});

test('工作台与片段页不提前加载文件及进程管理器', { tag: '@routing' }, async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [] } });
    return route.fulfill({ json: {} });
  });
  const requested = (module: string) => requests.some((url) => url.includes(`/src/features/${module}`));
  await page.goto('/workspace?host=192.0.2.10&port=2222&username=deploy');
  await expect(page.locator('#connection-panel')).toBeVisible();
  expect(requested('workspace/runtime.ts')).toBe(true);
  expect(requested('files/manager.ts')).toBe(false);
  expect(requested('files/tree.ts')).toBe(false);
  expect(requested('processes/manager.ts')).toBe(false);

  await page.goto('/snippets');
  await expect(page.locator('#snippets-page')).toBeVisible();
  expect(requested('files/manager.ts')).toBe(false);
  expect(requested('processes/manager.ts')).toBe(false);
});
