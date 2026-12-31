import { test, expect, type Page } from '@playwright/test';
import { createHmac } from 'node:crypto';

const secret = 'JBSWY3DPEHPK3PXP';
const keyId = 'key-old';
const key = { id: keyId, name: 'Production Ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEdgeSSHTestOnly', fingerprint: `SHA256:${'A'.repeat(43)}`, updatedAt: 1792340000000 };
const host = {
  id: 'alpha', name: 'Alpha host', host: '192.0.2.10', port: 2222, username: 'deploy', group: '生产环境',
  authMethod: 'publickey', keychainId: keyId, initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
  fingerprint: '', system: null, location: null, hasCredential: true, updatedAt: Date.now(),
};

interface AuditRecord { id: string; action: string; targetType: string; targetId: string | null; createdAt: number; source?: string | null }
interface CliTokenRecord {
  id: string;
  name: string;
  actions: string[];
  hostIds: string[] | null;
  expiresAt: number;
  createdAt: number;
  lastUsedAt: number | null;
}
interface FixtureOptions {
  otpEnabled?: boolean;
  audit?: AuditRecord[];
  provider?: 'cloudflare' | 'github';
  tokens?: CliTokenRecord[];
}

function decodeBase32(value: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of value.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  const bytes: number[] = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) bytes.push(parseInt(bits.slice(index, index + 8), 2));
  return Buffer.from(bytes);
}

function totpAt(time: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / 30_000)));
  const digest = createHmac('sha1', decodeBase32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = ((digest[offset] & 0x7f) << 24) | ((digest[offset + 1] & 0xff) << 16) | ((digest[offset + 2] & 0xff) << 8) | (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}
function validTotp(): string { return totpAt(Date.now()); }
function invalidTotp(): string { const valid = validTotp(); return valid === '000000' ? '111111' : '000000'; }
function matchesTotp(code: string): boolean {
  const now = Date.now();
  return [-1, 0, 1].some((offset) => totpAt(now + offset * 30_000) === code);
}

interface SecurityFixture {
  requests: string[];
  writes: Array<{ path: string; body: Record<string, unknown> | null }>;
  state: {
    otpEnabled: boolean;
    stepUpSuccesses: number;
    sensitiveAttempts: number;
    sensitiveWithHeader: number;
    audit: AuditRecord[];
    auditRequests: string[];
  };
}

async function securityFixture(page: Page, options: FixtureOptions = {}): Promise<SecurityFixture> {
  const audit: AuditRecord[] = options.audit ?? [
    { id: 'audit-1', action: 'auth.login', targetType: 'auth', targetId: 'cloudflare', createdAt: Date.now() - 60_000, source: 'access' },
    { id: 'audit-2', action: 'host.update', targetType: 'host', targetId: host.id, createdAt: Date.now() - 30_000, source: 'web' },
  ];
  const state = {
    otpEnabled: options.otpEnabled ?? false,
    stepUpSuccesses: 0,
    sensitiveAttempts: 0,
    sensitiveWithHeader: 0,
    audit,
    auditRequests: [] as string[],
  };
  const requests: string[] = [];
  const writes: Array<{ path: string; body: Record<string, unknown> | null }> = [];
  let enabledAt: number | null = state.otpEnabled ? Date.now() - 3_600_000 : null;
  const addAudit = (action: string, targetType: string, targetId: string | null) => {
    audit.unshift({ id: `audit-${audit.length + 1}`, action, targetType, targetId, createdAt: Date.now(), source: 'web' });
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    requests.push(`${method} ${path}`);
    let body: Record<string, unknown> | null = null;
    if (method !== 'GET' && method !== 'HEAD' && path !== '/api/hosts/status') {
      try { body = request.postDataJSON() as Record<string, unknown>; } catch { body = null; }
      writes.push({ path, body });
    }
    if (path === '/api/auth/me') {
      return route.fulfill({ json: { account: { username: 'Administrator' }, provider: options.provider ?? 'cloudflare' } });
    }
    if (path === '/api/auth/session' && method === 'DELETE') return route.fulfill({ json: { ok: true, redirect: '/' } });
    if (path === '/api/cli-tokens' && method === 'GET') {
      return route.fulfill({ json: { tokens: options.tokens ?? [] } });
    }
    if (path === '/api/hosts' && method === 'GET') return route.fulfill({ json: { hosts: [host] } });
    if (path === `/api/hosts/${host.id}/status`) return route.fulfill({ json: { status: 'online', scope: 'target', host: host.host, port: host.port, checkedAt: Date.now(), latencyMs: 12 } });
    if (path === '/api/hosts/status' && method === 'POST') {
      const ids = (request.postDataJSON() as { ids?: string[] } | null)?.ids ?? [];
      const status = { status: 'online', scope: 'target', host: host.host, port: host.port, checkedAt: Date.now(), latencyMs: 12 };
      return route.fulfill({ json: { results: Object.fromEntries(ids.map((id) => [id, status])) } });
    }
    if (path === '/api/keychain' && method === 'GET') return route.fulfill({ json: { keys: [key] } });
    if (path === '/api/keychain/old-key/private-key' || path === `/api/keychain/${keyId}/private-key`) {
      state.sensitiveAttempts++;
      const header = request.headers()['x-step-up-token'];
      if (header === 'browser-step-token') state.sensitiveWithHeader++;
      if (state.otpEnabled && header !== 'browser-step-token') {
        return route.fulfill({ status: 403, json: { error: '此操作需要二次验证码。', code: 'step_up_required', stepUp: 'otp' } });
      }
      addAudit('keychain.private_key.export', 'keychain', keyId);
      return route.fulfill({ json: { privateKey: 'fixture-private-key-value\n', passphrase: 'fixture-key-pass' } });
    }
    if (path === '/api/security/otp' && method === 'GET') {
      return route.fulfill({ json: { enabled: state.otpEnabled, ...(state.otpEnabled && enabledAt ? { enabledAt } : {}) } });
    }
    if (path === '/api/security/otp/setup' && method === 'POST') {
      return route.fulfill({ json: { secret, uri: `otpauth://totp/EdgeSSH%3Aadmin?secret=${secret}&issuer=EdgeSSH` } });
    }
    if (path === '/api/security/otp/enable' && method === 'POST') {
      if (body?.secret !== secret || typeof body.code !== 'string' || !matchesTotp(body.code)) {
        return route.fulfill({ status: 400, json: { error: '二次验证码无效。' } });
      }
      state.otpEnabled = true; enabledAt = Date.now();
      addAudit('security.otp.enable', 'security', null);
      return route.fulfill({ json: { enabled: true, enabledAt } });
    }
    if (path === '/api/security/otp/disable' && method === 'POST') {
      if (typeof body?.code !== 'string' || !matchesTotp(body.code)) {
        return route.fulfill({ status: 400, json: { error: '二次验证码无效。' } });
      }
      state.otpEnabled = false; enabledAt = null;
      addAudit('security.otp.disable', 'security', null);
      return route.fulfill({ json: { enabled: false } });
    }
    if (path === '/api/security/step-up' && method === 'POST') {
      if (!state.otpEnabled) return route.fulfill({ status: 400, json: { error: '尚未启用二次验证。' } });
      if (typeof body?.code !== 'string' || !matchesTotp(body.code)) {
        return route.fulfill({ status: 400, json: { error: '二次验证码无效。' } });
      }
      state.stepUpSuccesses++;
      return route.fulfill({ json: { token: 'browser-step-token', expiresIn: 300 } });
    }
    if (path === '/api/audit' && method === 'GET') {
      state.auditRequests.push(url.search);
      const actions = (url.searchParams.get('action') ?? '').split(',').map((value) => value.trim()).filter(Boolean);
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      const fromMs = from ? Date.parse(from) : null;
      const toMs = to ? Date.parse(to) : null;
      const filtered = audit.filter((entry) =>
        (actions.length === 0 || actions.includes(entry.action))
        && (fromMs === null || entry.createdAt >= fromMs)
        && (toMs === null || entry.createdAt <= toMs));
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const page = filtered.slice(offset, offset + limit);
      const nextOffset = offset + page.length < filtered.length ? offset + page.length : null;
      return route.fulfill({
        json: {
          entries: page, limit: 200, pageSize: limit, offset, total: filtered.length,
          hasMore: nextOffset !== null, nextOffset,
        },
      });
    }
    if (path === '/api/audit/export' && method === 'GET') {
      state.auditRequests.push(url.search);
      const format = url.searchParams.get('format') ?? 'json';
      if (format === 'csv') {
        return route.fulfill({
          status: 200,
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="edgessh-audit.csv"',
          },
          body: `id,createdAt,action,targetType,targetId,source\r\n${audit.map((entry) =>
            `${entry.id},${entry.createdAt},${entry.action},${entry.targetType},${entry.targetId ?? ''},${entry.source ?? ''}`).join('\r\n')}\r\n`,
        });
      }
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="edgessh-audit.json"',
        },
        body: JSON.stringify({ count: audit.length, entries: audit }),
      });
    }
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { previewAvailable: false } });
    if (path === '/api/mesh/config') return route.fulfill({ json: { enabled: false } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  await expect(page.locator('#host-list')).toContainText(host.name);
  return { requests, writes, state };
}

test('安全面板按需加载：设置 TOTP、启用后触发二次验证并缓存令牌、查看审计与关闭', { tag: '@security' }, async ({ page }) => {
  const fixture = await securityFixture(page);
  expect(fixture.requests.some((line) => line.includes('/api/security') || line.includes('/api/audit'))).toBe(false);

  await page.locator('#open-security').click();
  const dialog = page.getByRole('dialog', { name: '安全与审计' });
  await expect(dialog).toBeVisible();
  await expect(page.locator('#session-revoke-access')).toBeVisible();
  await expect(page.locator('#session-revoke-github')).toBeHidden();
  await expect(page.locator('#security-otp-status')).toContainText('未启用');
  await expect(page.locator('#audit-list')).toContainText('修改主机');
  await expect(page.locator('#audit-list')).toContainText('主机 · Alpha host');
  expect(fixture.requests.filter((line) => line.includes('/api/security') || line.includes('/api/audit'))).toEqual([
    'GET /api/security/otp', 'GET /api/audit', 'GET /api/security/push',
  ]);

  await page.locator('#security-otp-setup-button').click();
  await expect(page.locator('#security-otp-setup')).toBeVisible();
  await expect(page.locator('#security-otp-secret')).toHaveText(secret);
  await expect(page.locator('#security-otp-uri')).toContainText(`secret=${secret}`);
  await page.locator('#security-otp-enable-code').fill(validTotp());
  await page.locator('#security-otp-enable-button').click();
  await expect(page.locator('#security-otp-status')).toContainText('已启用');
  await expect(page.locator('#security-otp-enabled')).toBeVisible();
  await expect(page.locator('#security-otp-setup')).toBeHidden();
  await expect(page.locator('#security-otp-secret')).toHaveText('');
  await expect(page.locator('#security-otp-message')).toContainText('二次验证已启用');
  await expect(page.locator('#audit-list')).toContainText('启用二次验证');
  expect(fixture.writes.find((write) => write.path === '/api/security/otp/enable')?.body?.secret).toBe(secret);

  await page.locator('#close-security-dialog').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#security-otp-secret')).toHaveText('');

  await page.locator('#rail-keychain').click();
  await expect(page.locator('.keychain-row')).toContainText(key.name);
  page.once('dialog', (confirm) => void confirm.accept());
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: `下载私钥 ${key.name}`, exact: true }).click();
  const stepUp = page.getByRole('dialog', { name: '二次验证' });
  await expect(stepUp).toBeVisible();
  await expect(page.locator('#step-up-code')).toBeFocused();
  await page.locator('#step-up-code').fill(invalidTotp());
  await page.locator('#step-up-submit').click();
  await expect(page.locator('#step-up-error')).toContainText('二次验证码无效。');
  await expect(stepUp).toBeVisible();
  expect(fixture.state.stepUpSuccesses).toBe(0);
  await page.locator('#step-up-code').fill(validTotp());
  await page.locator('#step-up-submit').click();
  await expect(stepUp).toBeHidden();
  expect((await downloaded).suggestedFilename()).toBe('Production_Ed25519.key');
  expect(fixture.state.stepUpSuccesses).toBe(1);
  expect(fixture.state.sensitiveAttempts).toBe(2);
  expect(fixture.state.sensitiveWithHeader).toBe(1);

  // 5 分钟令牌缓存在页面内存：第二次敏感操作不再弹窗。
  page.once('dialog', (confirm) => void confirm.accept());
  const secondDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: `下载私钥 ${key.name}`, exact: true }).click();
  expect((await secondDownload).suggestedFilename()).toBe('Production_Ed25519.key');
  await expect(stepUp).toBeHidden();
  expect(fixture.state.stepUpSuccesses).toBe(1);
  expect(fixture.state.sensitiveAttempts).toBe(3);
  expect(fixture.state.sensitiveWithHeader).toBe(2);

  await page.locator('#rail-overview').click();
  await page.locator('#open-security').click();
  await expect(dialog).toBeVisible();
  const exportEntry = page.locator('#audit-list .audit-entry[data-action="keychain.private_key.export"]').first();
  await expect(exportEntry).toContainText('导出私钥');
  await expect(exportEntry).toContainText('密钥 · Production Ed25519');
  await expect(page.locator('#audit-list')).not.toContainText('fixture-private-key-value');
  await page.locator('#security-otp-disable-code').fill(validTotp());
  await page.locator('#security-otp-disable-button').click();
  await expect(page.locator('#security-otp-status')).toContainText('未启用');
  await expect(page.locator('#security-otp-disabled')).toBeVisible();
  await expect(page.locator('#security-otp-enabled')).toBeHidden();
  await expect(page.locator('#security-otp-message')).toContainText('二次验证已关闭');
  await expect(page.locator('#audit-list')).toContainText('关闭二次验证');
  expect(fixture.state.otpEnabled).toBe(false);
});

test('GitHub 会话可从安全面板仅退出此设备', { tag: '@security' }, async ({ page }) => {
  const fixture = await securityFixture(page, { provider: 'github' });
  await page.locator('#open-security').click();
  await expect(page.locator('#session-revoke-github')).toBeVisible();
  await expect(page.locator('#session-revoke-access')).toBeHidden();
  page.once('dialog', (confirm) => void confirm.accept());
  await page.locator('#session-revoke-button').click();
  await expect(page.locator('#security-dialog')).toBeHidden();
  await expect(page.locator('#account-label')).toHaveText('未登录');
  expect(fixture.writes.some((write) => write.path === '/api/auth/session')).toBe(true);
});

test('CLI 令牌列表展示最后使用时间，从未使用时明确标注', { tag: '@security' }, async ({ page }) => {
  const createdAt = Date.UTC(2026, 5, 1, 4, 0, 0);
  const expiresAt = Date.UTC(2026, 11, 1, 4, 0, 0);
  await securityFixture(page, {
    provider: 'github',
    tokens: [
      {
        id: 'token-used', name: 'Agent CI', actions: ['read', 'exec'], hostIds: null,
        createdAt, expiresAt, lastUsedAt: Date.UTC(2026, 5, 15, 12, 0, 0),
      },
      {
        id: 'token-new', name: 'Fresh token', actions: ['read'], hostIds: null,
        createdAt, expiresAt, lastUsedAt: null,
      },
    ],
  });
  await page.locator('#open-security').click();
  const dialog = page.getByRole('dialog', { name: '安全与审计' });
  await expect(dialog).toBeVisible();
  const used = page.locator('.cli-token-entry[data-id="token-used"]');
  const fresh = page.locator('.cli-token-entry[data-id="token-new"]');
  await expect(used).toContainText('最后使用：');
  await expect(used.locator('.cli-token-entry-used')).not.toHaveText('最后使用：从未使用');
  await expect(fresh.locator('.cli-token-entry-used')).toHaveText('最后使用：从未使用');
});

test('取消二次验证会中止敏感操作并显示提示，不重试原请求', { tag: '@security' }, async ({ page }) => {
  const fixture = await securityFixture(page, { otpEnabled: true });
  await page.locator('#rail-keychain').click();
  await expect(page.locator('.keychain-row')).toContainText(key.name);
  page.once('dialog', (confirm) => void confirm.accept());
  await page.getByRole('button', { name: `下载私钥 ${key.name}`, exact: true }).click();
  const stepUp = page.getByRole('dialog', { name: '二次验证' });
  await expect(stepUp).toBeVisible();
  await page.locator('#step-up-cancel').click();
  await expect(stepUp).toBeHidden();
  await expect(page.locator('.keychain-status')).toContainText('已取消二次验证');
  expect(fixture.state.sensitiveAttempts).toBe(1);
  expect(fixture.state.sensitiveWithHeader).toBe(0);
  expect(fixture.state.stepUpSuccesses).toBe(0);
});

test('审计面板支持动作筛选、来源展示、分页加载与导出 CSV', async ({ page }) => {
  const now = Date.now();
  const records: AuditRecord[] = Array.from({ length: 55 }, (_, index) => ({
    id: `bulk-${index}`,
    action: index === 0 ? 'host.delete' : 'host.update',
    targetType: 'host',
    targetId: index === 0 ? 'deleted-host' : host.id,
    createdAt: now - index * 1000,
    source: index === 0 ? 'cli:Agent CI' : 'web',
  }));
  const fixture = await securityFixture(page, { audit: records });
  await page.locator('#open-security').click();
  const dialog = page.getByRole('dialog', { name: '安全与审计' });
  await expect(dialog).toBeVisible();
  await expect(page.locator('#audit-list .audit-entry')).toHaveCount(50);
  await expect(page.locator('#audit-status')).toContainText('显示 50 / 55 条记录');
  const deleted = page.locator('#audit-list .audit-entry[data-action="host.delete"]');
  await expect(deleted.locator('.audit-entry-source')).toHaveText('CLI · Agent CI');
  await expect(page.locator('#audit-list .audit-entry[data-action="host.update"] .audit-entry-source').first()).toHaveText('Web');

  await page.locator('#audit-load-more').click();
  await expect(page.locator('#audit-list .audit-entry')).toHaveCount(55);
  await expect(page.locator('#audit-load-more')).toBeHidden();

  await page.locator('#audit-filter-action').selectOption('host.delete');
  await expect(page.locator('#audit-list .audit-entry')).toHaveCount(1);
  await expect(page.locator('#audit-list')).toContainText('删除主机');
  await expect(page.locator('#audit-list')).not.toContainText('修改主机');
  expect(fixture.state.auditRequests.at(-1)).toContain('action=host.delete');

  const downloaded = page.waitForEvent('download');
  await page.locator('#audit-export-csv').click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe('edgessh-audit.csv');
  expect(fixture.state.auditRequests.at(-1)).toContain('format=csv');
  await expect(page.locator('#audit-status')).toContainText('已导出审计记录（CSV）');

  await page.locator('#audit-filter-range').selectOption('custom');
  await expect(page.locator('#audit-custom-from-wrap')).toBeVisible();
  await expect(page.locator('#audit-custom-to-wrap')).toBeVisible();
  await page.locator('#audit-filter-from').fill('2026-06-10');
  await page.locator('#audit-filter-to').fill('2026-06-01');
  await expect(page.locator('#audit-status')).toContainText('开始日期不能晚于结束日期');
});
