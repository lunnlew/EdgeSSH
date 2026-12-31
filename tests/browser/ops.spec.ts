import { test, expect, type Page } from '@playwright/test';

const HOSTS = [
  { id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 22, username: 'root', group: 'prod', authMethod: 'password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', location: null, system: null, hasCredential: true, updatedAt: 1_790_100_000_000 },
  { id: 'beta', name: 'Singapore backup', host: '192.0.2.20', port: 22, username: 'root', group: 'backup', authMethod: 'password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', location: null, system: null, hasCredential: true, updatedAt: 1_790_100_000_000 },
];

const base = 1_790_100_000_000;
const opsStatus = {
  hostHealthEnabled: true,
  cronEnabled: true,
  hosts: [
    { id: 'alpha', name: 'Tokyo production', group: 'prod', onlineRate: 98.2, samples: 60, offlineEvents: 1, offlineDurationMs: 240_000, status: 'online', lastCheckedAt: base - 60_000 },
    { id: 'beta', name: 'Singapore backup', group: 'backup', onlineRate: 40, samples: 48, offlineEvents: 3, offlineDurationMs: 3_600_000, status: 'offline', lastCheckedAt: base - 120_000 },
    { id: 'gamma', name: 'Frankfurt edge', group: 'edge', onlineRate: null, samples: 0, offlineEvents: 0, offlineDurationMs: 0, status: 'unknown', lastCheckedAt: 0 },
  ],
  offlineEvents: [
    { id: 'e-ongoing', hostId: 'beta', hostName: 'Singapore backup', startedAt: base - 3_600_000, endedAt: null, durationMs: 3_600_000, ongoing: true, samples: 4, detail: '连接超时' },
    { id: 'e-ended', hostId: 'alpha', hostName: 'Tokyo production', startedAt: base - 2 * 86_400_000, endedAt: base - 2 * 86_400_000 + 240_000, durationMs: 240_000, ongoing: false, samples: 2, detail: '连接被拒绝' },
  ],
  certificates: {
    checked: 3, expiring: 1, expired: 1, invalid: 0,
    flagged: [
      { id: 'alpha', name: 'Tokyo production', group: 'prod' },
      { id: 'beta', name: 'Singapore backup', group: 'backup' },
    ],
    hostCertificates: {
      checked: 2, expiring: 1, expired: 1,
      items: [
        { hostId: 'beta', hostName: 'Singapore backup', group: 'backup', keyType: 'ssh-ed25519', state: 'expired', validBeforeMs: base - 86_400_000, daysRemaining: 0, observedAt: base - 3_600_000 },
        { hostId: 'alpha', hostName: 'Tokyo production', group: 'prod', keyType: 'ecdsa-sha2-nistp256', state: 'expiring', validBeforeMs: base + 3 * 86_400_000, daysRemaining: 3, observedAt: base - 3_600_000 },
      ],
    },
  },
  storage: {
    d1: {
      approximate: true, truncated: false, rows: 124, estimatedBytes: 1_048_576,
      quotaBytes: 5 * 1024 * 1024 * 1024, ratio: 0.0002, warning: false,
    },
    r2: {
      objects: 5, bytes: 9 * 1024 * 1024 * 1024, truncated: false,
      buckets: [
        { bucket: 'RECORDINGS', configured: true, objects: 3, bytes: 1 * 1024 * 1024 * 1024, truncated: false, unavailable: false },
        { bucket: 'BACKUPS', configured: true, objects: 2, bytes: 8 * 1024 * 1024 * 1024, truncated: false, unavailable: false },
      ],
      quotaBytes: 10 * 1024 * 1024 * 1024, ratio: 0.9, warning: true,
    },
    warningRatio: 0.8, cached: false, cacheTtlMs: 60_000, measuredAt: base,
  },
  cronTasks: [
    { task: 'offline', lastRunAt: base - 3_600_000, lastStatus: 'ok', counts: { offline: 1, offlineCheckedAt: base - 60_000 } },
    { task: 'cert', lastRunAt: base - 3_600_000, lastStatus: 'ok', counts: { certChecked: 3, certExpiring: 1, certExpired: 1, hostCertChecked: 2, hostCertExpiring: 1, hostCertExpired: 1 } },
    { task: 'anomaly', lastRunAt: base - 3_600_000, lastStatus: 'failed' },
    { task: 'cleanup', lastRunAt: null, lastStatus: null },
  ],
  generatedAt: base,
};

async function opsFixture(page: Page, overrides: Record<string, unknown> = {}) {
  const modules: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/src/features/ops/')) modules.push(request.url()); });
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: HOSTS } });
    if (path === '/api/hosts/status' && route.request().method() === 'POST') return route.fulfill({ json: { results: {} } });
    if (path === '/api/ops/status') return route.fulfill({ json: { ...opsStatus, ...overrides } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  return { modules };
}

test('运维状态中心按需加载并集中展示健康总览、离线事件、证书与巡检任务', { tag: ['@ops', '@critical'] }, async ({ page }, testInfo) => {
  const { modules } = await opsFixture(page);
  expect(modules).toEqual([]);

  await expect(page.locator('#rail-ops')).toBeVisible();
  await page.locator('#rail-ops').click();
  await expect(page).toHaveURL(/\/ops$/);
  await expect(page.locator('body')).toHaveAttribute('data-route', 'ops');
  await expect.poll(() => modules.some((url) => url.includes('/src/features/ops/page.ts'))).toBe(true);

  await expect(page.locator('.ops-page')).toBeVisible();
  await expect(page.locator('#ops-disabled-banner')).toBeHidden();

  // 健康总览：主机在线率、状态与汇总统计。
  await expect(page.locator('#ops-health-count')).toHaveText('3 台主机');
  await expect(page.locator('#ops-health-stats')).toContainText('7 天平均在线率');
  const alpha = page.locator('.ops-host-card[data-host-id="alpha"]');
  await expect(alpha).toContainText('Tokyo production');
  await expect(alpha).toContainText('在线率 98.2%');
  await expect(alpha.locator('.ops-host-status')).toHaveText('在线');
  const beta = page.locator('.ops-host-card[data-host-id="beta"]');
  await expect(beta.locator('.ops-host-status')).toHaveText('离线');
  await expect(beta).toContainText('离线事件 3 次');

  // 离线事件列表。
  await expect(page.locator('#ops-events-count')).toHaveText('最近 7 天 2 起');
  await expect(page.locator('#ops-event-list li[data-event-id="e-ongoing"]')).toContainText('Singapore backup');
  await expect(page.locator('#ops-event-list li[data-event-id="e-ongoing"]')).toContainText('至今');
  await expect(page.locator('#ops-event-list li[data-event-id="e-ongoing"]')).toContainText('连接超时');

  // 证书临期汇总。
  await expect(page.locator('#ops-cert-count')).toHaveText('2 台主机需关注');
  await expect(page.locator('#ops-cert-stats')).toContainText('临期');
  await expect(page.locator('#ops-cert-stats')).toContainText('过期');
  await expect(page.locator('#ops-cert-flagged')).toContainText('Tokyo production、Singapore backup');
  // 主机证书到期信息（B1）：计数与到期列表。
  await expect(page.locator('#ops-host-cert-count')).toContainText('2 项观测 · 2 项需关注');
  await expect(page.locator('#ops-host-cert-stats')).toContainText('主机证书临期');
  const hostCertList = page.locator('#ops-host-cert-list');
  await expect(hostCertList.locator('li[data-host-id="alpha"]')).toContainText('Tokyo production');
  await expect(hostCertList.locator('li[data-host-id="alpha"]')).toContainText('临期');
  await expect(hostCertList.locator('li[data-host-id="alpha"]')).toContainText('剩余 3 天');
  await expect(hostCertList.locator('li[data-host-id="beta"]')).toContainText('已过期');

  // 存储水位（B3）：D1 估算与 R2 两桶计数、配额占比与 80% 告警提示。
  await expect(page.locator('#ops-storage-count')).toContainText('接近配额');
  await expect(page.locator('#ops-storage-stats')).toContainText('D1 估算用量');
  await expect(page.locator('#ops-storage-stats')).toContainText('R2 配额占比');
  await expect(page.locator('#ops-storage-stats')).toContainText('90.0%');
  await expect(page.locator('.ops-storage-card[data-bucket="RECORDINGS"]')).toContainText('会话录制');
  await expect(page.locator('.ops-storage-card[data-bucket="RECORDINGS"]')).toContainText('3 个对象');
  await expect(page.locator('.ops-storage-card[data-bucket="BACKUPS"]')).toContainText('云端备份');
  await expect(page.locator('.ops-storage-card[data-bucket="BACKUPS"]')).toContainText('2 个对象');
  await expect(page.locator('#ops-storage-note')).toContainText('缓存 60 秒');

  // 四个巡检任务最近运行时间与状态。
  const cronCards = page.locator('.ops-cron-card');
  await expect(cronCards).toHaveCount(4);
  await expect(page.locator('.ops-cron-card[data-task="offline"]')).toContainText('主机离线探测');
  await expect(page.locator('.ops-cron-card[data-task="offline"] .ops-cron-status')).toHaveText('正常');
  await expect(page.locator('.ops-cron-card[data-task="offline"]')).toContainText('当前离线 1 台');
  await expect(page.locator('.ops-cron-card[data-task="cert"]')).toContainText('临期 1 · 过期 1');
  await expect(page.locator('.ops-cron-card[data-task="cert"]')).toContainText('主机证书 临期 1 · 过期 1');
  await expect(page.locator('.ops-cron-card[data-task="anomaly"] .ops-cron-status')).toHaveText('失败');
  await expect(page.locator('.ops-cron-card[data-task="cleanup"]')).toContainText('从未运行');

  // 不渲染接口中的未知/敏感字段（如 Webhook URL）。
  await page.route('**/api/ops/status', (route) => route.fulfill({
    json: { ...opsStatus, webhookUrl: 'https://hooks.example.com/secret-token' },
  }));
  await page.locator('#ops-refresh').click();
  await expect(page.locator('.ops-page')).toBeVisible();
  expect(await page.locator('.ops-page').innerText()).not.toContain('hooks.example.com');

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('ops-center.png'), fullPage: true });
});

test('未开启健康巡检与定时任务时页面明确提示', { tag: ['@ops'] }, async ({ page }) => {
  await opsFixture(page, { hostHealthEnabled: false, cronEnabled: false });
  await page.locator('#rail-ops').click();
  await expect(page.locator('body')).toHaveAttribute('data-route', 'ops');
  const banner = page.locator('#ops-disabled-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('HOST_HEALTH_ENABLED');
  await expect(banner).toContainText('CRON_ENABLED');
  // 历史数据仍展示。
  await expect(page.locator('.ops-host-card[data-host-id="alpha"]')).toContainText('Tokyo production');
});

test('未登录访问 /ops 被保护并回到首页登录入口', { tag: ['@ops'] }, async ({ page }) => {
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ status: 401, json: { error: '登录已过期，请重新登录。' } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/ops');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('body')).toHaveAttribute('data-route', 'home');
  await expect(page.locator('#account-label')).toHaveText('未登录');
  await expect(page.locator('.ops-page')).toHaveCount(0);
});

test('直达 /ops 路由加载页面并隐藏其他管理页', { tag: ['@ops'] }, async ({ page }) => {
  await opsFixture(page);
  await page.goto('http://127.0.0.1:5173/ops');
  await expect(page.locator('body')).toHaveAttribute('data-route', 'ops');
  await expect(page.locator('.ops-page')).toBeVisible();
  await expect(page.locator('.files-page')).toHaveCount(0);
  await expect(page.locator('.batch-page')).toHaveCount(0);
  await page.locator('#rail-overview').click();
  await expect(page.locator('body')).toHaveAttribute('data-route', 'home');
  await expect(page.locator('.ops-page')).toBeHidden();
});
