import { test, expect, type Page, type Route } from '@playwright/test';
import { detectDangerousCommand } from '../../src/accounts/dangerous-command.ts';
import type { Snippet } from '../../src/accounts/snippet-data.ts';

const hosts = [
  { id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 22, username: 'root', group: 'prod', authMethod: 'password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', location: null, system: null, hasCredential: true, updatedAt: 1_790_100_000_000 },
  { id: 'beta', name: 'Singapore backup', host: '192.0.2.20', port: 22, username: 'root', group: 'backup', authMethod: 'password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', location: null, system: null, hasCredential: true, updatedAt: 1_790_100_000_000 },
  { id: 'gamma', name: 'Frankfurt edge', host: '192.0.2.30', port: 22, username: 'deploy', group: 'edge', authMethod: 'password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', location: null, system: null, hasCredential: true, updatedAt: 1_790_100_000_000 },
];

const runbooks: Snippet[] = [
  {
    id: 'rb-service', name: '服务巡检', command: 'systemctl status {{service}}',
    runbook: `params:
  - name: service
    required: true
    description: 服务名称
  - name: log_path
    default: /var/log
steps:
  - id: check
    command: "echo {{service}} {{log_path}} {{host.name}}"
`,
    updatedAt: 1_790_100_000_000,
  },
  {
    id: 'rb-danger', name: '清理缓存', command: 'rm -rf /tmp/cache',
    updatedAt: 1_790_100_000_000,
  },
];

interface AuditEntry {
  id: string; action: string; targetType: string; targetId: string | null; createdAt: number; source: string;
}

interface BatchHistoryJobFixture {
  jobId: string; source: string; commandName: string;
  hostCount: number; okCount: number; failedCount: number; skippedCount: number;
  timedOut: boolean; durationMs: number; createdAt: number; expiresAt: number;
  results: Array<Record<string, any>>;
}

interface BatchFixture {
  calls: Array<{ body: Record<string, any>; stepUp: string | null }>;
  audit: AuditEntry[];
  history: BatchHistoryJobFixture[];
  setOtpEnabled: (enabled: boolean) => void;
}

async function batchFixture(page: Page, options: { otpEnabled?: boolean; outcome?: 'mixed' | 'success' } = {}): Promise<BatchFixture> {
  let otpEnabled = options.otpEnabled ?? false;
  const outcome = options.outcome ?? 'mixed';
  const calls: Array<{ body: Record<string, any>; stepUp: string | null }> = [];
  const audit: AuditEntry[] = [];
  const history: BatchHistoryJobFixture[] = [];
  let seq = 0;
  const addAudit = (action: string, targetType: string, targetId: string | null) => {
    audit.push({ id: `a-${++seq}`, action, targetType, targetId, createdAt: Date.now(), source: 'web' });
  };

  const fulfillBatch = async (route: Route, body: Record<string, any>) => {
    const stepUp = route.request().headers()['x-step-up-token'] ?? null;
    calls.push({ body, stepUp });
    const jobId = `job-${calls.length}-abcd`;
    const command = typeof body.command === 'string' ? body.command : '';
    const runbook = runbooks.find((item) => item.id === body.runbookId);
    const text = command || runbook?.runbook || runbook?.command || '';
    const dangerous = detectDangerousCommand(text).length > 0;
    if (dangerous && otpEnabled && stepUp !== 'step-token') {
      addAudit('dangerous_command', 'batch', jobId);
      return route.fulfill({ status: 403, json: { error: '此操作需要二次验证码。', code: 'step_up_required' } });
    }
    if (dangerous && !otpEnabled && body.confirmDangerous !== true) {
      addAudit('dangerous_command', 'batch', jobId);
      return route.fulfill({
        status: 403,
        json: {
          error: '检测到危险命令（rm -rf），需要二次确认：启用 TOTP 或 Passkey 后使用 step-up 验证，或显式传入 confirmDangerous: true。',
          code: 'dangerous_command_confirmation_required',
        },
      });
    }
    if (dangerous) addAudit('dangerous_command', 'batch', jobId);
    const selected: string[] = Array.isArray(body.hosts) ? body.hosts : [];
    const results = selected.map((hostId, index) => {
      const host = hosts.find((item) => item.id === hostId)!;
      const isFailure = outcome === 'mixed' && index === 1;
      return {
        hostId, name: host.name, ok: !isFailure, exitCode: isFailure ? 1 : 0,
        stdout: isFailure ? 'partial output before failure' : `Linux ${host.name} 6.1.0\n`,
        stderr: isFailure ? 'Permission denied' : '',
        durationMs: isFailure ? 3400 : 128 + index * 10,
        timedOut: isFailure, error: isFailure ? 'Command timed out' : undefined,
        skipped: isFailure ? [{ id: 'step-2', name: '条件步骤', reason: 'condition' }] : [],
        steps: [{
          id: 'step-1', name: '执行命令', kind: 'command', command: text, ok: !isFailure,
          exitCode: isFailure ? 1 : 0, stdout: isFailure ? 'partial output before failure' : `Linux ${host.name} 6.1.0\n`,
          stderr: isFailure ? 'Permission denied' : '', durationMs: isFailure ? 3400 : 128 + index * 10,
          timedOut: isFailure, truncated: isFailure, error: isFailure ? 'Command timed out' : undefined,
        }],
      };
    });
    const failed = results.filter((result) => !result.ok).length;
    addAudit('batch.exec', 'batch', jobId);
    for (const result of results) addAudit(result.ok ? 'batch.exec.host_ok' : 'batch.exec.host_failed', 'host', result.hostId);
    history.push({
      jobId,
      source: typeof body.command === 'string' ? 'command' : 'runbookId',
      commandName: typeof body.command === 'string'
        ? body.command
        : (runbooks.find((item) => item.id === body.runbookId)?.name ?? 'Runbook'),
      hostCount: results.length,
      okCount: results.length - failed,
      failedCount: failed,
      skippedCount: outcome === 'mixed' ? 1 : 0,
      timedOut: outcome === 'mixed' && failed > 0,
      durationMs: 3528,
      createdAt: Date.now(),
      expiresAt: Date.now() + 30 * 86_400_000,
      results,
    });
    return route.fulfill({
      json: {
        jobId, results, timedOut: outcome === 'mixed' && failed > 0, durationMs: 3528,
        summary: { total: results.length, ok: results.length - failed, failed, skipped: outcome === 'mixed' ? 1 : 0 },
      },
    });
  };

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts } });
    if (path === '/api/hosts/status' && method === 'POST') return route.fulfill({ json: { results: {} } });
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/runbooks') return route.fulfill({ json: { runbooks } });
    if (path === '/api/security/otp') return route.fulfill({ json: { enabled: otpEnabled } });
    if (path === '/api/security/step-up' && method === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      if (body.code !== '123456') return route.fulfill({ status: 400, json: { error: '二次验证码无效。' } });
      return route.fulfill({ json: { token: 'step-token', expiresIn: 300 } });
    }
    if (path === '/api/batch/exec' && method === 'POST') {
      return fulfillBatch(route, request.postDataJSON() as Record<string, any>);
    }
    if (path === '/api/audit' && method === 'GET') {
      const url = new URL(request.url());
      const actions = (url.searchParams.get('action') ?? '').split(',').filter(Boolean);
      const entries = audit.filter((entry) => actions.includes(entry.action));
      return route.fulfill({ json: { entries, limit: 200, total: entries.length, hasMore: false } });
    }
    if (path === '/api/batch/history' && method === 'GET') {
      const url = new URL(request.url());
      const limit = Number(url.searchParams.get('limit') ?? '20');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const page = history.slice(offset, offset + limit);
      const hasMore = offset + page.length < history.length;
      return route.fulfill({
        json: {
          jobs: page.map(({ results: _results, ...job }) => job),
          total: history.length, limit, offset,
          hasMore, nextOffset: hasMore ? offset + page.length : null,
          retentionDays: 30,
        },
      });
    }
    if (path.startsWith('/api/batch/history/') && method === 'GET') {
      const jobId = decodeURIComponent(path.slice('/api/batch/history/'.length));
      const entry = history.find((item) => item.jobId === jobId);
      if (!entry) return route.fulfill({ status: 404, json: { error: '批量任务不存在。' } });
      const { results, ...job } = entry;
      return route.fulfill({
        json: {
          job,
          hosts: results.map((result: Record<string, any>) => ({
            hostId: result.hostId, name: result.name, ok: result.ok, exitCode: result.exitCode,
            durationMs: result.durationMs, error: result.error ?? null, stdout: result.stdout,
            stderr: result.stderr, truncated: result.steps?.[0]?.truncated ?? false,
            skipped: result.skipped ?? [], timedOut: result.timedOut ?? false,
          })),
        },
      });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  return { calls, audit, history, setOtpEnabled: (enabled: boolean) => { otpEnabled = enabled; } };
}

test('批量控制台按需加载，按主机展示输出/退出码/耗时/状态与告警，导出 CSV/JSON 并关联审计', { tag: ['@batch', '@critical'] }, async ({ page }, testInfo) => {
  const modules: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/src/features/batch/')) modules.push(request.url()); });
  const fixture = await batchFixture(page);
  expect(modules).toEqual([]);

  await expect(page.locator('#rail-batch')).toBeVisible();
  await page.locator('#rail-batch').click();
  await expect(page).toHaveURL(/\/batch$/);
  await expect(page.locator('body')).toHaveAttribute('data-route', 'batch');
  await expect.poll(() => modules.some((url) => url.includes('/src/features/batch/page.ts'))).toBe(true);

  await page.locator('#batch-host-list input[value="alpha"]').check();
  await page.locator('#batch-host-list input[value="beta"]').check();
  await expect(page.locator('#batch-host-count')).toHaveText('2 / 20');
  await page.locator('#batch-command').fill('uname -a');
  await page.locator('#batch-concurrency').fill('3');
  await page.locator('#batch-timeout').fill('45');
  await page.locator('#batch-max-output').fill('32');
  await page.locator('#batch-run').click();

  await expect(page.locator('#batch-summary')).toContainText('共 2 台 · 成功 1 · 失败 1');
  const first = page.locator('.batch-result-card[data-host-id="alpha"]');
  const second = page.locator('.batch-result-card[data-host-id="beta"]');
  await expect(first).toHaveAttribute('data-status', 'ok');
  await expect(first.locator('.batch-exit')).toHaveText('退出码 0');
  await expect(first.locator('.batch-duration')).toHaveText('耗时 128 ms');
  await expect(first.locator('.batch-stdout')).toContainText('Linux Tokyo production');
  await expect(second).toHaveAttribute('data-status', 'timeout');
  await expect(second).toHaveAttribute('data-truncated', 'true');
  await expect(second.locator('.batch-truncated-badge')).toHaveText('输出已截断');
  await expect(second.locator('.batch-result-timeout')).toBeVisible();
  await expect(second.locator('.batch-stderr')).toHaveText('Permission denied');
  await expect(page.locator('#batch-alerts')).toContainText('总超时');
  await expect(page.locator('#batch-alerts')).toContainText('输出达到上限并已截断');
  await expect(page.locator('#batch-alerts')).toContainText('条件跳过');
  await expect(page.locator('#batch-audit-summary')).toContainText('审计记录（3 条）');
  await page.locator('#batch-audit summary').click();
  await expect(page.locator('#batch-audit-list li[data-action="batch.exec"]')).toBeVisible();

  const body = fixture.calls[0]!.body;
  expect(body.hosts).toEqual(['alpha', 'beta']);
  expect(body.command).toBe('uname -a');
  expect(body.concurrency).toBe(3);
  expect(body.timeoutMs).toBe(45_000);
  expect(body.maxOutputBytes).toBe(32 * 1024);

  const csvDownload = page.waitForEvent('download');
  await page.locator('#batch-export-csv').click();
  const csv = await csvDownload;
  expect(csv.suggestedFilename()).toMatch(/^edgessh-batch-.*\.csv$/);
  const csvPath = (await csv.path())!;
  const { readFileSync } = await import('node:fs');
  const csvText = readFileSync(csvPath, 'utf8');
  expect(csvText).toContain('Tokyo production');
  expect(csvText).toContain('Permission denied');
  expect(csvText).toContain('Singapore backup');

  const jsonDownload = page.waitForEvent('download');
  await page.locator('#batch-export-json').click();
  const json = await jsonDownload;
  expect(json.suggestedFilename()).toMatch(/^edgessh-batch-.*\.json$/);
  const parsed = JSON.parse(readFileSync((await json.path())!, 'utf8'));
  expect(parsed.results).toHaveLength(2);
  expect(parsed.results[1].steps[0].truncated).toBe(true);

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('batch-console.png'), fullPage: true });
});

test('参数化 Runbook 传参执行，危险命令在缺少 TOTP 时要求显式确认，取消不执行', { tag: ['@batch'] }, async ({ page }) => {
  const fixture = await batchFixture(page, { outcome: 'success' });
  await page.locator('#rail-batch').click();
  await expect(page.locator('#batch-results')).toBeHidden();
  await page.locator('#batch-host-list input[value="alpha"]').check();
  await page.locator('input[name="batch-source"][value="runbook"]').check();
  await expect(page.locator('#batch-command-panel')).toBeHidden();
  await page.locator('#batch-runbook-select').selectOption('rb-service');
  await expect(page.locator('#batch-params input[data-param-name="service"]')).toBeVisible();
  await expect(page.locator('#batch-params input[data-param-name="log_path"]')).toHaveValue('/var/log');
  await page.locator('#batch-params input[data-param-name="service"]').fill('nginx');
  await page.locator('#batch-run').click();
  await expect(page.locator('#batch-summary')).toContainText('共 1 台 · 成功 1 · 失败 0');
  expect(fixture.calls[0]!.body).toMatchObject({ runbookId: 'rb-service', params: { service: 'nginx', log_path: '/var/log' } });
  expect(fixture.calls[0]!.body.command).toBeUndefined();

  await page.locator('input[name="batch-source"][value="command"]').check();
  await page.locator('#batch-command').fill('rm -rf /tmp/cache');
  await expect(page.locator('#batch-danger-warning')).toContainText('rm -rf');
  await page.locator('#batch-run').click();
  const dialog = page.locator('#batch-danger-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#batch-status')).toContainText('危险命令需要显式确认');
  expect(fixture.calls).toHaveLength(1);
  await page.locator('#batch-danger-cancel').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#batch-status')).toContainText('已取消危险命令确认');
  expect(fixture.calls).toHaveLength(1);

  await page.locator('#batch-run').click();
  await expect(dialog).toBeVisible();
  await page.locator('#batch-danger-ack').check();
  await page.locator('#batch-danger-confirm').click();
  await expect(page.locator('#batch-summary')).toContainText('共 1 台 · 成功 1');
  expect(fixture.calls).toHaveLength(2);
  expect(fixture.calls[1]!.body.confirmDangerous).toBe(true);
  await expect(page.locator('#batch-audit-list li[data-action="dangerous_command"]')).toHaveCount(1);
});

test('启用 TOTP 时危险命令走 step-up 二次验证，中断与成功路径清晰', { tag: ['@batch'] }, async ({ page }) => {
  const fixture = await batchFixture(page, { otpEnabled: true, outcome: 'success' });
  await page.locator('#rail-batch').click();
  await expect(page.locator('#batch-security-hint')).toContainText('step-up 二次验证');
  await page.locator('#batch-host-list input[value="beta"]').check();
  await page.locator('#batch-command').fill('reboot');
  await page.locator('#batch-run').click();

  const stepUp = page.locator('#step-up-dialog');
  await expect(stepUp).toBeVisible();
  await page.locator('#step-up-cancel').click();
  await expect(stepUp).toBeHidden();
  await expect(page.locator('#batch-status')).toContainText('已取消二次验证（step-up 中断）');
  await expect(page.locator('#batch-status')).toHaveAttribute('data-step-up', 'cancelled');
  expect(fixture.calls).toHaveLength(0);

  await page.locator('#batch-run').click();
  await expect(stepUp).toBeVisible();
  await page.locator('#step-up-code').fill('123456');
  await page.locator('#step-up-submit').click();
  await expect(page.locator('#batch-summary')).toContainText('共 1 台 · 成功 1');
  expect(fixture.calls).toHaveLength(1);
  expect(fixture.calls[0]!.stepUp).toBe('step-token');
  await expect(page.locator('#batch-audit-list li[data-action="dangerous_command"]')).toHaveCount(1);
});

test('表单边界校验阻止非法并发、空主机与缺参执行', { tag: ['@batch'] }, async ({ page }) => {
  const fixture = await batchFixture(page, { outcome: 'success' });
  await page.locator('#rail-batch').click();
  await page.locator('#batch-run').click();
  await expect(page.locator('#batch-status')).toContainText('请选择 1..20 台主机');
  expect(fixture.calls).toHaveLength(0);

  await page.locator('#batch-host-list input[value="alpha"]').check();
  await page.locator('#batch-concurrency').fill('6');
  await page.locator('#batch-run').click();
  await expect(page.locator('#batch-status')).toContainText('并发数');
  expect(fixture.calls).toHaveLength(0);

  await page.locator('#batch-concurrency').fill('2');
  await page.locator('#batch-command').fill('echo {{target}}');
  await expect(page.locator('#batch-params input[data-param-name="target"]')).toBeVisible();
  await page.locator('#batch-run').click();
  await expect(page.locator('#batch-status')).toContainText('请填写必填参数：target');
  expect(fixture.calls).toHaveLength(0);

  await page.locator('#batch-host-search').fill('Singapore');
  await expect(page.locator('#batch-host-list .batch-host-option')).toHaveCount(1);
  await page.locator('#batch-select-all').click();
  await expect(page.locator('#batch-host-count')).toHaveText('2 / 20');
});

test('批量历史标签：执行后落历史，列表展开单任务复用结果卡片并可收起', { tag: ['@batch'] }, async ({ page }) => {
  const fixture = await batchFixture(page, { outcome: 'success' });
  await page.locator('#rail-batch').click();
  await expect(page.locator('#batch-history-view')).toBeHidden();
  await page.locator('#batch-host-list input[value="alpha"]').check();
  await page.locator('#batch-host-list input[value="beta"]').check();
  await page.locator('#batch-command').fill('uname -a');
  await page.locator('#batch-run').click();
  await expect(page.locator('#batch-summary')).toContainText('共 2 台 · 成功 2 · 失败 0');

  // 历史标签按需加载：执行视图隐藏，任务摘要行包含命令名、状态与计数。
  await page.locator('#batch-tab-history').click();
  await expect(page.locator('#batch-history-view')).toBeVisible();
  await expect(page.locator('#batch-exec-view')).toBeHidden();
  const item = page.locator('.batch-history-item');
  await expect(item).toHaveCount(1);
  await expect(item.locator('.batch-history-name')).toHaveText('uname -a');
  await expect(item.locator('.batch-history-id')).toContainText('内联命令');
  await expect(item.locator('.batch-status-badge')).toHaveText('成功');
  await expect(item.locator('.batch-history-counts')).toContainText('共 2 台 · 成功 2 · 失败 0');
  await expect(item.locator('.batch-history-detail')).toBeHidden();
  await expect(page.locator('#batch-history-more')).toBeHidden();
  await expect(page.locator('#batch-history-summary')).toContainText('共 1 条任务 · 保留期 30 天');

  // 展开单任务：复用现有结果卡片渲染每主机输出、退出码与耗时。
  await item.locator('button[data-history-job]').click();
  const detail = item.locator('.batch-history-detail');
  await expect(detail.locator('.batch-summary')).toContainText('任务 job-1-abcd');
  const alpha = detail.locator('.batch-result-card[data-host-id="alpha"]');
  await expect(alpha).toBeVisible();
  await expect(alpha).toHaveAttribute('data-status', 'ok');
  await expect(alpha.locator('.batch-stdout')).toContainText('Linux Tokyo production');
  await expect(alpha.locator('.batch-duration')).toHaveText('耗时 128 ms');
  await expect(detail.locator('.batch-result-card[data-host-id="beta"] .batch-stdout')).toContainText('Linux Singapore backup');

  // 收起后再次展开重新拉取详情；历史数据来自刚完成的执行。
  await item.locator('button[data-history-job]').click();
  await expect(detail).toBeHidden();
  await item.locator('button[data-history-job]').click();
  await expect(detail.locator('.batch-result-card[data-host-id="alpha"]')).toBeVisible();
  expect(fixture.history).toHaveLength(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
