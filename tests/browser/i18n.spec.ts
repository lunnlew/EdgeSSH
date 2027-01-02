import { test, expect, type Page } from '@playwright/test';

const HOSTS = [
  { id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 22, username: 'root', group: 'prod', authMethod: 'password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', location: null, system: null, hasCredential: true, updatedAt: 1_790_100_000_000 },
];

const opsStatus = {
  hostHealthEnabled: true,
  cronEnabled: true,
  hosts: [],
  offlineEvents: [],
  certificates: { checked: 0, expiring: 0, expired: 0, invalid: 0, flagged: [], hostCertificates: { checked: 0, expiring: 0, expired: 0, items: [] } },
  cronTasks: [],
  scheduledTasks: [],
  generatedAt: 1_790_100_000_000,
};

async function toggleLanguage(page: Page) {
  // The shared topbar toggle is hidden on dashboard routes; trigger the same
  // click handler that the visible workspace button uses.
  await page.evaluate(() => document.getElementById('language-toggle')?.click());
}

async function i18nFixture(page: Page) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: HOSTS } });
    if (path === '/api/hosts/status') return route.fulfill({ json: { results: {} } });
    if (path === '/api/ops/status') return route.fulfill({ json: opsStatus });
    if (path === '/api/keychain') return route.fulfill({ json: { keys: [] } });
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/runbooks') return route.fulfill({ json: { runbooks: [] } });
    if (path === '/api/recordings') return route.fulfill({ json: { recordings: [] } });
    if (path === '/api/batch/history') return route.fulfill({ json: { jobs: [], total: 0, retentionDays: 30, pageSize: 20 } });
    if (path === '/api/scheduled/jobs') return route.fulfill({ json: { jobs: [] } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  // 等待 /api/auth/me 完成后再操作侧栏，避免认证前的导航被路由守卫忽略。
  await expect(page.locator('#account-action')).toHaveAttribute('href', '/api/auth/logout');
}

test('英文界面下管理页使用英文文案，切换语言后关键文本随界面语言变化', { tag: '@i18n' }, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('workers-webssh.language', 'en'));
  await i18nFixture(page);
  // Topbar shortcut buttons are created dynamically and must follow the language toggle as well.
  await expect(page.locator('#app .topbar-actions')).toContainText('Files');

  // Ops status page: static headings and dynamic section labels render in English.
  await page.locator('#rail-ops').click();
  await expect(page.locator('body')).toHaveAttribute('data-route', 'ops');
  await expect(page.locator('#ops-health-heading')).toHaveText('Health overview');
  await expect(page.locator('#ops-events-heading')).toHaveText('Offline events');
  await expect(page.locator('#ops-health-count')).toHaveText('0 hosts');

  // Toggle to Chinese while the page is visible: static data-i18n nodes and
  // dynamically rendered labels both update.
  await toggleLanguage(page);
  await expect(page.locator('#app .topbar-actions')).toContainText('文件管理');
  await expect(page.locator('#app .topbar-actions')).toContainText('端口转发');
  await expect(page.locator('#app .topbar-actions')).toContainText('← 主机总览');
  await expect(page.locator('#ops-health-heading')).toHaveText('健康总览');
  await expect(page.locator('#ops-events-heading')).toHaveText('离线事件');
  await expect(page.locator('#ops-health-count')).toHaveText('0 台主机');
  await expect(page.locator('#ops-refresh')).toHaveText('刷新 ↻');

  // Batch execution page: template labels and dynamic host list labels.
  await page.locator('#rail-batch').click();
  await expect(page.locator('#batch-heading')).toHaveText('批量执行与 Runbook');
  await expect(page.locator('#batch-tab-exec')).toHaveText('执行');
  await toggleLanguage(page);
  await expect(page.locator('#batch-heading')).toHaveText('Batch execution & Runbook');
  await expect(page.locator('#batch-tab-exec')).toHaveText('Run');
  await expect(page.locator('#batch-tab-history')).toHaveText('History');

  // Scheduled tasks page: static labels + form options.
  await page.locator('#rail-scheduled').click();
  await expect(page.locator('#scheduled-heading')).toHaveText('Scheduled tasks');
  await expect(page.locator('#sched-form .batch-source-options').getByText('Inline command', { exact: true })).toBeVisible();

  // Snippets, keychain, recordings and files pages expose English headings.
  await page.locator('#rail-snippets').click();
  await expect(page.locator('#snippets-heading')).toHaveText('Snippets');
  await page.locator('#rail-keychain').click();
  await expect(page.locator('.keychain-heading h1')).toHaveText('Keychain');
  await expect(page.locator('.keychain-toolbar input[type="search"]')).toHaveAttribute('placeholder', 'Search name or fingerprint');
  await page.locator('#rail-files').click();
  await expect(page.locator('#files-heading')).toHaveText('Files');
  await expect(page.locator('#files-connect')).toHaveText('Connect host');
  await page.locator('#rail-recordings').click();
  await expect(page.locator('#recordings-heading')).toHaveText('Recordings');
  await expect(page.locator('#recording-play')).toHaveText('Play');
});

test('中文默认界面保持原中文文案不变', { tag: '@i18n' }, async ({ page }) => {
  await i18nFixture(page);
  await page.locator('#rail-batch').click();
  await expect(page.locator('#batch-heading')).toHaveText('批量执行与 Runbook');
  await expect(page.locator('#batch-tab-history')).toHaveText('历史');
  await page.locator('#rail-ops').click();
  await expect(page.locator('#ops-health-heading')).toHaveText('健康总览');
});
