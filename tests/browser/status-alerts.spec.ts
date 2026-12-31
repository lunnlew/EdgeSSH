import { test, expect, type Page } from '@playwright/test';

const host = {
  id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 2222, username: 'deploy',
  group: '生产环境', authMethod: 'publickey', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
  fingerprint: '', system: null, location: null, hasCredential: true, updatedAt: Date.now(),
};

interface NotificationRecord { title: string; body: string; tag: string }

async function fakeNotifications(page: Page, options: { permission?: string; requestResult?: string; supported?: boolean; stored?: string | null } = {}) {
  const permission = options.permission ?? 'granted';
  await page.addInitScript(({ permission, requestResult, supported, stored }) => {
    (window as any).__notifications = [] as Array<{ title: string; body: string; tag: string }>;
    (window as any).__notifyRequests = 0;
    if (stored !== undefined && stored !== null) localStorage.setItem('workers-webssh.statusAlerts', stored);
    if (!supported) {
      Object.defineProperty(window, 'Notification', { value: undefined, configurable: true, writable: true });
      return;
    }
    class FakeNotification {
      static get permission() { return permission; }
      static async requestPermission() { (window as any).__notifyRequests += 1; return requestResult ?? permission; }
      onclick: (() => void) | null = null;
      constructor(title: string, init?: NotificationOptions) {
        (window as any).__notifications.push({ title, body: init?.body ?? '', tag: init?.tag ?? '' });
      }
      close() {}
    }
    Object.defineProperty(window, 'Notification', { value: FakeNotification, configurable: true, writable: true });
  }, { permission, requestResult: options.requestResult ?? permission, supported: options.supported ?? true, stored: options.stored ?? null });
}

async function alertsFixture(page: Page, statusDetailForCall: (call: number) => Record<string, unknown>) {
  const requests: string[] = [];
  let statusCalls = 0;
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    requests.push(`${route.request().method()} ${path}`);
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [host] } });
    if (path === '/api/hosts/status' && route.request().method() === 'POST') {
      statusCalls += 1;
      const ids = (route.request().postDataJSON() as { ids?: string[] } | null)?.ids ?? [];
      const result = statusDetailForCall(statusCalls);
      return route.fulfill({ json: { results: Object.fromEntries(ids.map((id) => [id, result])) } });
    }
    if (path === `/api/hosts/${host.id}/status`) {
      statusCalls += 1;
      return route.fulfill({ json: statusDetailForCall(statusCalls) });
    }
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/keychain') return route.fulfill({ json: { keys: [] } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { previewAvailable: false } });
    if (path === '/api/mesh/config') return route.fulfill({ json: { enabled: false } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  await expect(page.locator('.host-row .host-status').first()).toContainText('在线');
  return { requests, statusCalls: () => statusCalls };
}

function statusResult(state: 'online' | 'offline', detail?: string): Record<string, unknown> {
  return {
    status: state, scope: 'target', host: host.host, port: host.port, checkedAt: Date.now(),
    ...(state === 'online' ? { latencyMs: 15 } : {}), ...(detail ? { detail } : {}),
  };
}

test('离线提醒复用现有按需探测：连续两次离线才通知、恢复通知、关闭后不再通知', { tag: '@status' }, async ({ page }) => {
  await fakeNotifications(page);
  const f = await alertsFixture(page, (call) => {
    if (call === 1) return statusResult('online');
    if (call === 2) return statusResult('offline', '连接超时 #2');
    if (call === 3) return statusResult('offline', '连接超时 #3');
    if (call === 4) return statusResult('offline', '连接超时 #4');
    if (call === 5) return statusResult('online', '端口恢复');
    return statusResult('offline', `连接超时 #${call}`);
  });
  const status = page.locator('.host-row .host-status').first();
  const toggle = page.locator('#status-alerts-toggle');
  await expect(toggle).toHaveText('离线提醒：关');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');

  const beforeToggle = f.requests.length;
  await toggle.click();
  await expect(toggle).toHaveText('离线提醒：开');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => localStorage.getItem('workers-webssh.statusAlerts'))).toBe('true');
  await page.waitForTimeout(100);
  expect(f.requests.length).toBe(beforeToggle);
  expect(await page.evaluate(() => (window as any).__notifications.length)).toBe(0);

  const refresh = async (detail: string) => {
    await page.locator('#refresh-hosts').click();
    await expect(status).toHaveAttribute('aria-label', new RegExp(detail));
  };
  await refresh('连接超时 #2');
  expect(await page.evaluate(() => (window as any).__notifications.length)).toBe(0);
  await refresh('连接超时 #3');
  const offline = await page.evaluate(() => (window as any).__notifications as NotificationRecord[]);
  expect(offline).toHaveLength(1);
  expect(offline[0]).toEqual({ title: 'EdgeSSH · 主机离线', body: 'Tokyo production：连接超时 #3', tag: 'edgessh-host-alpha' });
  await refresh('连接超时 #4');
  expect(await page.evaluate(() => (window as any).__notifications.length)).toBe(1);
  await refresh('端口恢复');
  const recovered = await page.evaluate(() => (window as any).__notifications as NotificationRecord[]);
  expect(recovered).toHaveLength(2);
  expect(recovered[1]).toEqual({ title: 'EdgeSSH · 主机恢复', body: 'Tokyo production：端口恢复', tag: 'edgessh-host-alpha' });

  const beforeDisable = f.requests.length;
  await toggle.click();
  await expect(toggle).toHaveText('离线提醒：关');
  expect(await page.evaluate(() => localStorage.getItem('workers-webssh.statusAlerts'))).toBe('false');
  await page.waitForTimeout(100);
  expect(f.requests.length).toBe(beforeDisable);
  await refresh('连接超时 #6');
  expect(await page.evaluate(() => (window as any).__notifications.length)).toBe(2);
});

test('提醒偏好只存当前浏览器，重新加载后保留且不额外请求权限', { tag: '@status' }, async ({ page }) => {
  await fakeNotifications(page);
  await alertsFixture(page, () => statusResult('online'));
  const toggle = page.locator('#status-alerts-toggle');
  await expect(toggle).toHaveText('离线提醒：关');
  await toggle.click();
  await expect(toggle).toHaveText('离线提醒：开');
  await page.reload();
  await expect(page.locator('.host-row .host-status').first()).toContainText('在线');
  await expect(page.locator('#status-alerts-toggle')).toHaveText('离线提醒：开');
  await expect(page.locator('#status-alerts-toggle')).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => (window as any).__notifyRequests)).toBe(0);
});

test('通知权限未授予时不启用提醒，浏览器不支持通知时给出提示', { tag: '@status' }, async ({ page }) => {
  await fakeNotifications(page, { permission: 'default', requestResult: 'denied' });
  await alertsFixture(page, () => statusResult('online'));
  const toggle = page.locator('#status-alerts-toggle');
  await toggle.click();
  await expect(page.locator('#home-notice')).toContainText('浏览器已拒绝通知权限');
  await expect(toggle).toHaveText('离线提醒：关');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  expect(await page.evaluate(() => localStorage.getItem('workers-webssh.statusAlerts'))).not.toBe('true');
  expect(await page.evaluate(() => (window as any).__notifyRequests)).toBe(1);

  // 用新的页面验证：已保存偏好但浏览器不支持通知时自动回退为关闭。
  const page2 = await page.context().newPage();
  await fakeNotifications(page2, { supported: false, stored: 'true' });
  await alertsFixture(page2, () => statusResult('online'));
  await expect(page2.locator('#status-alerts-toggle')).toHaveText('离线提醒：关');
  await expect(page2.locator('#status-alerts-toggle')).toHaveAttribute('aria-pressed', 'false');
  expect(await page2.evaluate(() => localStorage.getItem('workers-webssh.statusAlerts'))).toBe('false');
  await page2.locator('#status-alerts-toggle').click();
  await expect(page2.locator('#home-notice')).toContainText('当前浏览器不支持系统通知');
  await page2.close();
});
