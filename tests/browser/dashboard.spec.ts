import { test, expect, type Page } from '@playwright/test';

const host = {
  id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 2222, username: 'deploy',
  group: '生产环境', authMethod: 'publickey', initialCommand: 'tmux attach', termType: 'xterm-256color',
  encoding: 'utf-8', fingerprint: `SHA256:${'A'.repeat(43)}`, system: null,
  location: { countryCode: 'JP', country: 'Japan', city: 'Tokyo', latitude: 35.68, longitude: 139.69 },
  hasCredential: true, updatedAt: Date.now(),
};

async function dashboardFixture(page: Page, options: {
  mesh?: boolean;
  session?: boolean;
  status?: Record<string, unknown> | ((hostId: string) => unknown);
  hosts?: (typeof host)[];
} = {}) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') {
      return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    }
    if (path === '/api/session' && options.session) {
      return route.fulfill({ json: { ticket: 'test-ticket', sessionId: 'test-session' } });
    }
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: options.hosts ?? [host] } });
    const hostMatch = /^\/api\/hosts\/([^/]+)$/.exec(path);
    if (hostMatch && route.request().method() === 'GET') {
      if (hostMatch[1] === host.id) return route.fulfill({ json: { host } });
      return route.fulfill({ status: 404, json: { error: '主机不存在。' } });
    }
    const statusMatch = /^\/api\/hosts\/([^/]+)\/status$/.exec(path);
    if (statusMatch) {
      const result = typeof options.status === 'function'
        ? options.status(statusMatch[1])
        : options.status?.[statusMatch[1]];
      return route.fulfill({ json: result ?? {} });
    }
    if (path === '/api/hosts/status' && route.request().method() === 'POST') {
      const ids = (route.request().postDataJSON() as { ids?: string[] } | null)?.ids ?? [];
      const results: Record<string, unknown> = {};
      for (const id of ids) {
        const result = typeof options.status === 'function' ? options.status(id) : options.status?.[id];
        if (result) results[id] = result;
      }
      return route.fulfill({ json: { results } });
    }
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/keychain') return route.fulfill({ json: { keys: [] } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { previewAvailable: false } });
    if (path === '/api/mesh/config') return route.fulfill({ json: { enabled: options.mesh ?? true } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
}

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`地球旋转按钮循环并遵循系统偏好：${reducedMotion}`, { tag: '@dashboard' }, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await dashboardFixture(page);
    const button = page.locator('#pause-globe');
    const canvas = page.locator('#host-globe canvas');
    await expect(canvas).toBeVisible();
    await button.scrollIntoViewIfNeeded();
    const snapshot = () => canvas.evaluate((el: HTMLCanvasElement) => el.toDataURL());
    const checkMotion = async (moving: boolean) => {
      const before = await snapshot();
      if (moving) {
        await expect.poll(async () => (await snapshot()) !== before).toBe(true);
      } else {
        // 跨多帧比较，防止暂停后调度器又启动旋转。
        await page.waitForTimeout(250);
        expect(await snapshot()).toBe(before);
      }
    };
    await expect(button).toHaveText('暂停旋转');
    await checkMotion(reducedMotion === 'no-preference');
    await button.click();
    await expect(button).toHaveText('继续旋转');
    await checkMotion(false);
    await button.click();
    await expect(button).toHaveText('强制旋转');
    await checkMotion(reducedMotion === 'no-preference');
    await button.click();
    await expect(button).toHaveText('暂停旋转');
    await canvas.hover();
    await checkMotion(true);
    const marker = page.locator('.globe-marker');
    await marker.focus();
    await checkMotion(false);
    await expect(marker).toBeFocused();
    await button.focus();
    await checkMotion(true);
    await button.click();
    await expect(button).toHaveText('继续旋转');
    await checkMotion(false);
  });
}

test('侧栏仅保留总览主机入口，切换后仍可搜索和添加主机', { tag: ['@dashboard', '@critical'] }, async ({ page }) => {
  await dashboardFixture(page);

  const navigation = page.getByRole('navigation', { name: '主导航' });
  const overview = navigation.getByRole('button', { name: '总览', exact: true });
  await expect(overview).toHaveCount(1);
  await expect(navigation.getByRole('button', { name: '主机', exact: true })).toHaveCount(0);
  await expect(page.locator('#rail-hosts')).toHaveCount(0);
  await expect(overview).toHaveAttribute('aria-current', 'page');

  await navigation.getByRole('button', { name: '文件管理', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-route', 'files');
  await overview.click();
  await expect(page.locator('body')).toHaveAttribute('data-route', 'home');
  await expect(overview).toHaveAttribute('aria-current', 'page');
  await expect(navigation.locator('[aria-current="page"]')).toHaveCount(1);
  await expect(page.locator('#host-list')).toContainText(host.name);

  const search = page.getByRole('searchbox', { name: '搜索主机' });
  await search.fill('no-matching-host');
  await expect(page.locator('#host-list')).toContainText('没有匹配的主机');
  await search.fill('Tokyo');
  await expect(page.locator('#host-list')).toContainText(host.name);
  await page.getByRole('button', { name: '＋ 添加主机', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '添加主机' })).toBeVisible();
});

test('主机列表与地球圆点同步显示 TCP 端口状态，手动刷新会重新检测', { tag: '@dashboard' }, async ({ page }) => {
  let statusCalls = 0;
  await dashboardFixture(page, {
    status: (hostId) => {
      statusCalls += 1;
      const online = statusCalls === 1;
      return {
        status: online ? 'online' : 'offline', scope: 'target', host: host.host, port: host.port,
        checkedAt: Date.now(), ...(online ? { latencyMs: 18 } : { detail: '连接超时' }),
      };
    },
  });

  const status = page.locator('.host-row .host-status').first();
  const marker = page.locator('.globe-marker[data-host-id="alpha"]');
  await expect(status).toHaveClass(/\bonline\b/);
  await expect(status).toContainText('在线');
  await expect(status).toHaveAttribute('title', /目标主机 TCP 端口可连接 · 18 ms/);
  await expect(status).toHaveAttribute('aria-label', '在线状态：在线');
  await expect(marker).toHaveClass(/\bstatus-online\b/);
  await expect(marker).toHaveAttribute('aria-label', /端口可达/);
  expect(statusCalls).toBe(1);

  await page.locator('#refresh-hosts').click();
  await expect.poll(() => statusCalls).toBeGreaterThan(1);
  await expect(page.locator('.host-row .host-status').first()).toHaveClass(/\boffline\b/);
  await expect(page.locator('.host-row .host-status').first()).toContainText('离线');
  await expect(page.locator('.globe-marker[data-host-id="alpha"]')).toHaveClass(/\bstatus-offline\b/);
  await expect(page.locator('.globe-marker[data-host-id="alpha"]')).toHaveAttribute('aria-label', /端口不可达/);
});

test('主机收藏仅保存在浏览器，命令面板支持键盘搜索与快捷操作', { tag: '@dashboard' }, async ({ page }) => {
  await dashboardFixture(page);
  const favorite = page.getByRole('button', { name: '收藏 Tokyo production' });
  await expect(favorite).toHaveAttribute('aria-pressed', 'false');
  await favorite.click();
  await expect(page.getByRole('button', { name: '取消收藏 Tokyo production' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.host-group-heading').first()).toHaveText('★ 收藏 · 1');
  expect(await page.evaluate(() => localStorage.getItem('workers-webssh.favoriteHostIds'))).toBe('["alpha"]');

  await page.reload();
  await expect(page.getByRole('button', { name: '取消收藏 Tokyo production' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.host-group-heading').first()).toHaveText('★ 收藏 · 1');

  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '命令面板' });
  const input = palette.getByRole('combobox', { name: '搜索主机和操作' });
  await expect(palette).toBeVisible();
  await expect(input).toBeFocused();
  await expect(palette.getByRole('group', { name: '主机' })).toContainText('Tokyo production');
  await expect(palette.getByRole('group', { name: '快捷操作' })).toContainText('打开文件管理');

  await input.fill('文件');
  await expect(palette.getByRole('option')).toHaveCount(1);
  await expect(palette.getByRole('option')).toContainText('打开文件管理');
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-route', 'files');
  await expect(palette).toBeHidden();

  await page.locator('#rail-overview').click();
  await expect(page.locator('body')).toHaveAttribute('data-route', 'home');
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  await input.fill('新建');
  await expect(palette.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: '添加主机' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();

  await page.keyboard.press('Control+k');
  await input.fill('no-such-target');
  await expect(palette.getByText('没有匹配的主机或操作')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();

  await page.getByRole('button', { name: '取消收藏 Tokyo production' }).click();
  await expect(page.locator('.host-group-heading').first()).toHaveText('生产环境 · 1');
  expect(await page.evaluate(() => localStorage.getItem('workers-webssh.favoriteHostIds'))).toBe('[]');
});

test('连接过的主机在命令面板中优先显示为最近连接', { tag: '@dashboard' }, async ({ page }) => {
  await dashboardFixture(page, { session: true });
  await page.locator('.connect-host').click();
  await expect(page).toHaveURL(/\/workspace$/);
  await expect(page.locator('body')).toHaveAttribute('data-route', 'workspace');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('workers-webssh.recentHosts') ?? '[]')))
    .toEqual([expect.objectContaining({ id: 'alpha', at: expect.any(Number) })]);

  await page.reload();
  await expect(page.locator('#host-list')).toContainText(host.name);
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '命令面板' });
  await expect(palette.getByRole('group', { name: '最近连接' })).toContainText(host.name);
  await expect(palette.getByRole('group', { name: '主机' })).toHaveCount(0);
});

test('主机列表编辑打开正确弹窗并回填资料', { tag: '@dashboard' }, async ({ page }) => {
  await dashboardFixture(page);

  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();

  const editor = page.getByRole('dialog', { name: '编辑主机' });
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel('名称')).toHaveValue(host.name);
  await expect(editor.getByLabel('主机地址')).toHaveValue(host.host);
  await expect(editor.getByLabel('SSH 用户名')).toHaveValue(host.username);
  await expect(editor.getByLabel('端口', { exact: true })).toHaveValue(String(host.port));
  await expect(editor.locator('select[name="authMethod"]')).toHaveValue(host.authMethod);
  await expect(editor.locator('select[name="sessionPlacement"]')).toHaveValue('auto');
  await expect(editor.locator('textarea[name="privateKey"]')).toHaveValue('');
  await expect(page.locator('dialog[aria-labelledby="forward-key-heading"][open]')).toHaveCount(0);

  await editor.getByRole('button', { name: '取消' }).click();
  await expect(editor).toBeHidden();
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  await expect(editor).toBeVisible();
});

test('未选首页配色时沿用浅色终端偏好，手动选择后独立记忆', { tag: '@dashboard' }, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('workers-webssh.theme', 'light'));
  await dashboardFixture(page);
  const body = page.locator('body');
  await expect(body).toHaveAttribute('data-dashboard-palette', 'white');
  await page.locator('#dashboard-theme').click();
  await page.getByRole('menuitemradio', { name: '薄荷黑' }).click();
  await page.reload();
  await expect(body).toHaveAttribute('data-dashboard-palette', 'mint');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('首页配色按钮弹出色标菜单，支持手动切换、键盘操作与刷新持久化', { tag: '@dashboard' }, async ({ page }) => {
  await dashboardFixture(page);
  const toggle = page.getByRole('button', { name: '切换首页配色' });
  const menu = page.getByRole('menu', { name: '选择首页配色' });
  const canvas = page.locator('#host-globe canvas');
  const terminalTheme = await page.locator('html').getAttribute('data-theme');
  const background = () => page.locator('#dashboard').evaluate(el => getComputedStyle(el).backgroundColor);
  const globe = () => canvas.evaluate((el: HTMLCanvasElement) => el.toDataURL());

  await expect(toggle).toHaveText('');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(menu).toBeHidden();
  await expect(canvas).toBeVisible();
  expect(await background()).toBe('rgb(8, 11, 16)');

  // 弹出菜单展示全部 4 套配色与双色圆点标识，且不造成视口横向溢出。
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitemradio')).toHaveCount(4);
  await expect(menu.getByRole('menuitemradio', { name: '薄荷黑' })).toHaveAttribute('aria-checked', 'true');
  const swatches = await menu.locator('.palette-swatch').evaluateAll(nodes =>
    nodes.map(node => getComputedStyle(node).backgroundImage));
  expect(swatches.every(image => image.includes('linear-gradient'))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  // 点击菜单外部收起且不改变当前配色。
  await page.locator('#hosts-heading').click();
  await expect(menu).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(await background()).toBe('rgb(8, 11, 16)');

  // 暂停地球后手动切换到炭黑橙，地球颜色同步更新且仍保持暂停。
  await page.locator('#pause-globe').click();
  const before = await globe();
  await toggle.click();
  await menu.getByRole('menuitemradio', { name: '炭黑橙' }).click();
  await expect(menu).toBeHidden();
  expect(await background()).toBe('rgb(16, 16, 17)');
  expect(await globe()).not.toBe(before);
  await expect(page.locator('#pause-globe')).toHaveAttribute('aria-pressed', 'true');

  // 直接跳选深海蓝并刷新，确认选中态与配色持久保留。
  await toggle.click();
  await menu.getByRole('menuitemradio', { name: '深海蓝' }).click();
  await page.reload();
  await expect(toggle).toBeVisible();
  expect(await background()).toBe('rgb(9, 15, 30)');

  // 键盘打开并按方向键切换到浅白橙，再按 Escape 验证关闭回焦。
  await toggle.focus();
  await page.keyboard.press('ArrowDown');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitemradio', { name: '深海蓝' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitemradio', { name: '浅白橙' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  expect(await background()).toBe('rgb(250, 251, 253)');

  await toggle.click();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(toggle).toBeFocused();

  // 直接切回薄荷黑，终端自身明暗主题不受影响。
  await toggle.click();
  await menu.getByRole('menuitemradio', { name: '薄荷黑' }).click();
  expect(await background()).toBe('rgb(8, 11, 16)');
  expect(await page.locator('html').getAttribute('data-theme')).toBe(terminalTheme);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

for (const [palette, background, surface] of [
  ['white', 'rgb(250, 251, 253)', 'rgb(255, 255, 255)'],
  ['mint', 'rgb(8, 11, 16)', 'rgb(17, 24, 32)'],
  ['orange', 'rgb(16, 16, 17)', 'rgb(25, 25, 27)'],
  ['blue', 'rgb(9, 15, 30)', 'rgb(17, 28, 49)'],
]) {
  test(`管理页和弹窗沿用总览配色，终端保持独立：${palette}`, { tag: '@dashboard' }, async ({ page }) => {
    const scheme = palette === 'white' ? 'light' : 'dark';
    const terminal = scheme === 'light' ? 'dark' : 'light';
    await page.addInitScript(({ palette, terminal }) => {
      localStorage.setItem('workers-webssh.dashboardPalette', palette);
      localStorage.setItem('workers-webssh.theme', terminal);
    }, { palette, terminal });
    await dashboardFixture(page);
    const dashboard = page.locator('#dashboard');
    const toggle = page.locator('#dashboard-theme');
    await expect(dashboard).toHaveCSS('background-color', background);

    for (const [view, panel, create] of [
      ['files', '.files-browser'],
      ['snippets', '.snippet-page .snippet-search', '.snippet-page [data-new]'],
      ['keychain', '.keychain-toolbar input', '.keychain-page [data-new]'],
      ['forward', '.forward-empty', '[data-new-rule]'],
      ['agent-cli', '.agent-cli-command'],
    ]) {
      await page.locator(`#rail-${view}`).click();
      await expect(page.locator('body')).toHaveAttribute('data-route', view);
      await expect(dashboard).toHaveCSS('background-color', background);
      await expect(toggle).toBeVisible();
      const card = page.locator(panel).first();
      await expect(card).toBeVisible();
      await expect(card).toHaveCSS('background-color', surface);
      await expect(card).toHaveCSS('color-scheme', scheme);
      if (view === 'forward') {
        const track = page.locator('.forward-switch');
        const line = await track.evaluate(el => getComputedStyle(el).borderTopColor);
        await expect(track).toHaveCSS('background-color', line);
      }
      if (create) {
        await page.locator(create).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toHaveCSS('color-scheme', scheme);
        await expect(dialog).toHaveCSS('background-color', view === 'snippets' ? background : surface);
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
      }
    }

    await toggle.click();
    await page.getByRole('menuitemradio', { name: palette === 'mint' ? '炭黑橙' : '薄荷黑' }).click();
    await expect(dashboard).not.toHaveCSS('background-color', background);
    await page.locator('#quick-connect').click();
    await expect(page.locator('#connection-panel')).toHaveClass(/\bopen\b/);
    await expect(page.locator('html')).toHaveAttribute('data-theme', terminal);
    await expect(page.locator('#terminal-card')).toHaveCSS('background-color',
      terminal === 'light' ? 'rgb(255, 255, 255)' : 'rgb(8, 13, 18)');
  });
}

test('Mesh 节点命令框沿用表单网格与输入框样式', { tag: '@dashboard' }, async ({ page }) => {
  const nodeId = '11111111-2222-3333-4444-555555555555';
  await dashboardFixture(page);
  await page.route('**/api/mesh/nodes', route => {
    if (route.request().method() === 'POST') {
      return route.fulfill({ json: { id: nodeId, token: 'test-token', command: 'sudo apt-get update -qq && sudo warp-cli --accept-tos connect' } });
    }
    return route.fulfill({ json: {} });
  });
  let deleted = 0;
  await page.route(`**/api/mesh/nodes/${nodeId}`, route => {
    if (route.request().method() === 'DELETE') {
      deleted += 1;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: { status: 'down', meshIp: null } });
  });

  await page.locator('.home-section-heading [data-add]').click();
  await page.locator('select[name="onboardingMode"]').selectOption('mesh');
  await page.locator('#cloud-host-form input[name="name"]').fill('mesh-probe');
  await page.locator('input[name="meshNodeName"]').fill('mesh-probe');
  await page.locator('#create-mesh-node').click();

  const field = page.locator('#mesh-command-field');
  const textarea = page.locator('#mesh-command');
  await expect(field).toBeVisible();
  await expect(field).toHaveCSS('display', 'flex');
  await expect(field).toHaveCSS('flex-direction', 'column');
  await expect(textarea).toHaveCSS('border-radius', '6px');
  const box = await textarea.boundingBox();
  const fieldBox = await field.boundingBox();
  expect(box).not.toBeNull();
  expect(fieldBox).not.toBeNull();
  expect(box!.width).toBeCloseTo(fieldBox!.width, 0);
  expect(box!.height).toBeGreaterThan(90);

  await page.locator('#cleanup-mesh-node').click();
  await expect(page.locator('#mesh-status')).toHaveText('Mesh 节点已清理。');
  await expect(field).toBeHidden();
  await expect(page.locator('#create-mesh-node')).toBeVisible();
  expect(deleted).toBe(1);
});

test('Mesh 节点保存时携带公网出口 IP 用于位置解析', { tag: '@dashboard' }, async ({ page }) => {
  const nodeId = '22222222-3333-4444-5555-666666666666';
  await dashboardFixture(page);
  await page.route('**/api/mesh/nodes', route => route.fulfill({ json: { id: nodeId, token: 'test-token', command: 'set -e' } }));
  await page.route(`**/api/mesh/nodes/${nodeId}`, route => route.fulfill({
    json: { status: 'healthy', meshIp: '100.96.0.9', originIp: '8.8.8.8', coloName: 'FRA' },
  }));
  let saved: Record<string, unknown> | null = null;
  await page.route('**/api/hosts', route => {
    if (route.request().method() === 'POST') {
      saved = route.request().postDataJSON() as Record<string, unknown>;
      return route.fulfill({ json: { id: 'new-host', ...saved, location: null, system: null, hasCredential: true, updatedAt: Date.now() } });
    }
    return route.fulfill({ json: { hosts: [] } });
  });

  await page.locator('.home-section-heading [data-add]').click();
  await page.locator('select[name="onboardingMode"]').selectOption('mesh');
  await page.locator('#cloud-host-form input[name="name"]').fill('mesh-located');
  await page.locator('input[name="meshNodeName"]').fill('mesh-located');
  await page.locator('#create-mesh-node').click();
  await expect(page.locator('#mesh-status')).toContainText('出口 IP：8.8.8.8');

  await page.locator('select[name="authMethod"]').selectOption('publickey');
  await page.locator('#cloud-host-form textarea[name="privateKey"]').fill('-----BEGIN OPENSSH PRIVATE KEY-----\nAAA\n-----END OPENSSH PRIVATE KEY-----');
  await page.locator('#cloud-host-form details.host-advanced summary').click();
  await page.locator('#cloud-host-form select[name="sessionPlacement"]').selectOption('apac-ne');
  await page.evaluate(() => {
    const el = document.querySelector('#cloud-host-form input[name="fingerprint"]') as HTMLInputElement;
    el.value = `SHA256:${'A'.repeat(43)}`;
  });
  await page.locator('#save-cloud-host').click();
  await expect.poll(() => saved).not.toBeNull();
  expect(saved!.host).toBe('100.96.0.9');
  expect(saved!.locationHost).toBe('8.8.8.8');
  expect(saved!.sessionPlacement).toBe('apac-ne');
});

test('编辑常规主机时可切换为跳板机模式并要求填写新的跳板机凭据', { tag: '@dashboard' }, async ({ page }) => {
  await dashboardFixture(page);
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑主机', exact: true });
  const mode = dialog.locator('select[name="onboardingMode"]');
  await expect(mode).toBeVisible();
  await expect(mode.locator('option[value="mesh"]')).toHaveAttribute('disabled', '');
  await mode.selectOption('jump');
  await expect(dialog.locator('#jump-onboarding')).toBeVisible();
  await expect(dialog.locator('[name="jumpHost"]')).toHaveAttribute('required', '');
  await expect(dialog.locator('[name="jumpPrivateKey"]')).toHaveAttribute('required', '');
  await dialog.locator('[name="jumpAuthMethod"]').selectOption('password');
  await expect(dialog.locator('[name="jumpPassword"]')).toHaveAttribute('required', '');
});

test('未启用 Mesh 时添加主机仍可选择公网跳板机模式', { tag: '@dashboard' }, async ({ page }) => {
  await dashboardFixture(page, { mesh: false });
  await page.locator('.home-section-heading [data-add]').click();
  const mode = page.locator('#cloud-host-form select[name="onboardingMode"]');
  await expect(mode).toBeVisible();
  await expect(mode.locator('option[value="mesh"]')).toHaveAttribute('disabled', '');
  await mode.selectOption('jump');
  await expect(page.locator('#jump-onboarding')).toBeVisible();
  await expect(page.locator('#jump-chain-route')).toContainText('Worker');
  await expect(page.locator('#jump-chain-route')).toContainText('#1 公网');
  await expect(page.locator('#jump-chain-route')).toContainText('内网目标');
});

test('公网跳板机模式收集两层凭据并保存跳板机配置', { tag: '@dashboard' }, async ({ page }) => {
  await dashboardFixture(page);
  let saved: Record<string, any> | null = null;
  await page.route('**/api/hosts', route => {
    if (route.request().method() === 'POST') {
      saved = route.request().postDataJSON() as Record<string, any>;
      return route.fulfill({ json: { id: 'new-host', ...saved, location: null, system: null, hasCredential: true, updatedAt: Date.now() } });
    }
    return route.fulfill({ json: { hosts: [] } });
  });

  await page.locator('.home-section-heading [data-add]').click();
  await page.locator('select[name="onboardingMode"]').selectOption('jump');
  await page.locator('#cloud-host-form input[name="name"]').fill('home-nas');
  await page.locator('#cloud-host-form input[name="host"]').fill('10.0.0.5');
  await page.locator('#cloud-host-form input[name="port"]').fill('2200');
  await page.locator('#cloud-host-form select[name="authMethod"]').selectOption('publickey');
  await page.locator('#cloud-host-form textarea[name="privateKey"]').fill('-----BEGIN OPENSSH PRIVATE KEY-----\nAAA\n-----END OPENSSH PRIVATE KEY-----');
  await expect(page.locator('#jump-onboarding')).toBeVisible();
  await page.locator('#jump-onboarding input[name="jumpHost"]').fill('jump.example.com');
  await page.locator('#jump-onboarding input[name="jumpPort"]').fill('2222');
  await page.locator('#jump-onboarding input[name="jumpUsername"]').fill('ops');
  await page.locator('#jump-onboarding select[name="jumpAuthMethod"]').selectOption('password');
  await expect(page.locator('#jump-password-field')).toBeVisible();
  await page.locator('#jump-onboarding input[name="jumpPassword"]').fill('jump-secret');
  await page.locator('#jump-onboarding input[name="jumpFingerprint"]').fill(`SHA256:${'A'.repeat(43)}`);
  await page.locator('#save-cloud-host').click();

  await expect.poll(() => saved).not.toBeNull();
  expect(saved!.host).toBe('10.0.0.5');
  expect(saved!.port).toBe(2200);
  expect(saved!.jump).toMatchObject({
    host: 'jump.example.com', port: 2222, username: 'ops', authMethod: 'password',
    password: 'jump-secret', fingerprint: `SHA256:${'A'.repeat(43)}`,
  });
});

test('从 SSH 配置本地解析并填入主机表单，不发送网络请求', { tag: '@dashboard' }, async ({ page }) => {
  await dashboardFixture(page);
  const writes: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/') && request.method() !== 'GET' && url.pathname !== '/api/hosts/status') writes.push(`${request.method()} ${url.pathname}`);
  });

  await page.locator('.home-section-heading [data-add]').click();
  const importPanel = page.locator('#ssh-config-import');
  await importPanel.locator('summary').click();
  await page.locator('#ssh-config-text').fill(`
Host bastion
  HostName 203.0.113.10
  User ops
  Port 2222

Host app
  HostName 10.0.0.5
  User deploy
  Port 2200
  IdentityFile "~/.ssh/app key"
  ProxyJump bastion
`);
  await page.locator('#parse-ssh-config').click();
  await expect(page.locator('#ssh-config-status')).toHaveText('已解析 2 个主机（仅本地预览，尚未保存）。');
  const select = page.locator('#ssh-config-alias');
  await expect(select.locator('option')).toHaveCount(2);
  await select.selectOption({ label: 'app · deploy@10.0.0.5:2200' });
  const summary = page.locator('#ssh-config-summary');
  await expect(summary).toContainText('目标：deploy@10.0.0.5:2200');
  await expect(summary).toContainText('跳板机链：ops@203.0.113.10:2222');
  await expect(summary).toContainText('IdentityFile：~/.ssh/app key');

  await page.locator('#apply-ssh-config').click();
  expect(writes).toEqual([]);
  await expect(page.locator('#cloud-host-form input[name="name"]')).toHaveValue('app');
  await expect(page.locator('#cloud-host-form input[name="host"]')).toHaveValue('10.0.0.5');
  await expect(page.locator('#cloud-host-form input[name="port"]')).toHaveValue('2200');
  await expect(page.locator('#cloud-host-form input[name="username"]')).toHaveValue('deploy');
  await expect(page.locator('#cloud-host-form select[name="authMethod"]')).toHaveValue('publickey');
  await expect(page.locator('#cloud-host-form select[name="onboardingMode"]')).toHaveValue('jump');
  await expect(page.locator('#jump-onboarding input[name="jumpHost"]')).toHaveValue('203.0.113.10');
  await expect(page.locator('#jump-onboarding input[name="jumpPort"]')).toHaveValue('2222');
  await expect(page.locator('#jump-onboarding input[name="jumpUsername"]')).toHaveValue('ops');
  await expect(page.locator('#host-form-error')).toContainText('已填入 app 的连接元数据');
  await expect(importPanel).not.toHaveAttribute('open');
  await expect(page.locator('#cloud-host-form textarea[name="privateKey"]')).toBeFocused();
  expect(writes).toEqual([]);
});

test('主机可复制/打开独立标签页路径链接，并自动连接且进入工作台路由', { tag: ['@dashboard', '@critical'] }, async ({ page }) => {
  await dashboardFixture(page, { session: true });
  const link = page.getByRole('link', { name: `在新标签页打开 ${host.name}` });
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener');
  const href = await link.getAttribute('href');
  expect(href).toBe('http://127.0.0.1:5173/connect/alpha');
  expect(href).not.toContain('password');
  const directRequests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) directRequests.push(`${request.method()} ${url.pathname}`);
  });
  await page.goto(href!);
  await expect(page.locator('body')).toHaveAttribute('data-route', 'workspace');
  await expect(page).toHaveURL(/\/workspace$/);
  expect(directRequests).toContain('GET /api/hosts/alpha');
  expect(directRequests).not.toContain('GET /api/hosts');
  expect(directRequests).not.toContain('GET /api/hosts/alpha/status');
  // 直达路由首次记录最近连接时会动态加载偏好模块，localStorage 写入是异步的。
  await expect.poll(() => page.evaluate(() => {
    const entries = JSON.parse(localStorage.getItem('workers-webssh.recentHosts') ?? '[]') as Array<{ id?: unknown; at?: unknown }>;
    return Array.isArray(entries) ? entries.map((entry) => ({ id: entry.id, hasAt: typeof entry.at === 'number' })) : [];
  })).toEqual([{ id: 'alpha', hasAt: true }]);

  await page.goto('http://127.0.0.1:5173/connect/missing-host');
  await expect(page.locator('#host-list')).toContainText(host.name);
  await expect(page.locator('#home-notice')).toHaveText('链接中的主机不存在或已删除。');
  await expect(page).toHaveURL(/\/$/);

  await page.goto('http://127.0.0.1:5173/?hostId=alpha');
  await expect(page.locator('body')).toHaveAttribute('data-route', 'home');
  await expect(page.locator('#host-list')).toContainText(host.name);
});

test('功能页可通过地址直达，侧栏切换与浏览器前进后退同步视图', { tag: '@dashboard' }, async ({ page }) => {
  await dashboardFixture(page);
  await page.goto('http://127.0.0.1:5173/forward');
  await expect(page.locator('body')).toHaveAttribute('data-route', 'forward');
  await expect(page.locator('.forward-page')).toBeVisible();

  await page.goto('http://127.0.0.1:5173/files');
  await expect(page.locator('body')).toHaveAttribute('data-route', 'files');
  await expect(page.locator('.files-page')).toBeVisible();
  await page.locator('#rail-overview').click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('body')).toHaveAttribute('data-route', 'home');
  await page.goBack();
  await expect(page).toHaveURL(/\/files$/);
  await expect(page.locator('body')).toHaveAttribute('data-route', 'files');
  await page.goForward();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('body')).toHaveAttribute('data-route', 'home');

  await page.goto('http://127.0.0.1:5173/unknown/path');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('body')).toHaveAttribute('data-route', 'home');
});

test('主机的操作系统图标数据按需加载并补全列表图标', { tag: '@dashboard' }, async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await dashboardFixture(page, {
    hosts: [{
      ...host,
      system: { family: 'linux', distribution: 'ubuntu', name: 'Ubuntu', version: '24.04', architecture: 'x86_64' },
    }],
  });
  const symbol = page.locator('.host-row .host-symbol').first();
  await expect(symbol).toHaveAttribute('title', 'Ubuntu · 24.04 · x86_64');
  await expect(symbol.locator('.host-os-tile')).toBeVisible();
  expect(requests.some((url) => url.includes('/src/features/hosts/os-icon-data.ts'))).toBe(true);
});

test('未探测到系统信息的主机不请求操作系统图标数据', { tag: '@dashboard' }, async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await dashboardFixture(page);
  await expect(page.locator('.host-row .host-symbol').first()).toBeVisible();
  await expect(page.locator('.host-os-tile')).toHaveCount(0);
  expect(requests.some((url) => url.includes('/src/features/hosts/os-icon-data.ts'))).toBe(false);
});
