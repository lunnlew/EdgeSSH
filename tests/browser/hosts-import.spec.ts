import { test, expect, type Page } from '@playwright/test';

interface FixtureHost {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'publickey' | 'password';
  tags?: string[];
  initialCommand?: string;
  termType?: string;
  encoding?: string;
  fingerprint?: string;
}

function host(id: string, name: string, group: string, tags?: string[]): FixtureHost {
  return {
    id, name, group, tags,
    host: `192.0.2.${10 + Number(id.slice(0, 2)) % 200}`, port: 2222, username: 'deploy', authMethod: 'publickey',
    initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
  };
}

const TAGGED_HOSTS: FixtureHost[] = [
  { ...host('10-alpha', 'Alpha prod web', '生产环境', ['prod', 'web']), id: 'alpha' },
  { ...host('20-beta', 'Beta prod db', '生产环境', ['prod', 'db']), id: 'beta' },
  { ...host('30-gamma', 'Gamma staging', '开发测试', ['staging']), id: 'gamma' },
  { ...host('40-delta', 'Delta untagged', '开发测试'), id: 'delta' },
];

async function dashboardFixture(page: Page, options: { hosts?: FixtureHost[] } = {}) {
  const list = options.hosts ?? TAGGED_HOSTS;
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') {
      return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    }
    if (path === '/api/hosts' && route.request().method() === 'GET') {
      return route.fulfill({ json: { hosts: list } });
    }
    if (path === '/api/hosts/status' && route.request().method() === 'POST') {
      return route.fulfill({ json: { results: {} } });
    }
    const statusMatch = /^\/api\/hosts\/([^/]+)\/status$/.exec(path);
    if (statusMatch) return route.fulfill({ json: {} });
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/keychain') return route.fulfill({ json: { keys: [] } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { previewAvailable: false } });
    if (path === '/api/mesh/config') return route.fulfill({ json: { enabled: true } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
}

const IMPORT_CSV = [
  'name,host,port,username,group,tags',
  'Imported One,203.0.113.90,22,ops,生产环境,"prod,web"',
  'Bad Port,203.0.113.91,70000,ops,生产环境,',
].join('\n');

test('导入向导：粘贴 CSV 预览、提交回执失败行并刷新列表', { tag: '@hosts-import' }, async ({ page }) => {
  const list: FixtureHost[] = [...TAGGED_HOSTS];
  let importBody: Record<string, unknown> | null = null;
  await dashboardFixture(page, { hosts: list });
  // Playwright 路由按注册逆序匹配：更具体的导入路由须在通用 fixture 之后注册。
  await page.route('**/api/hosts/import', async (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: {} });
    importBody = route.request().postDataJSON() as Record<string, unknown>;
    list.push({ ...host('50-imported', 'Imported One', '生产环境', ['prod', 'web']), id: 'imported' });
    return route.fulfill({
      json: { imported: 1, total: 2, failed: [{ line: 3, name: 'Bad Port', reason: '端口必须是 1–65535 的整数。' }] },
    });
  });
  await page.reload();

  await page.locator('#open-import-hosts').click();
  const wizard = page.getByRole('dialog', { name: '批量导入主机' });
  await expect(wizard).toBeVisible();
  await expect(wizard).toContainText('不含也不接受凭据列');

  await wizard.locator('#host-import-text').fill(IMPORT_CSV);
  await wizard.locator('#host-import-parse').click();
  await expect(wizard.locator('#host-import-preview-step')).toBeVisible();
  await expect(wizard.locator('#host-import-preview-summary')).toHaveText(
    '共 2 行 · 1 行可导入 · 1 行存在问题（最终以服务端校验结果为准）。');
  const rowTwo = wizard.locator('tr[data-import-line="2"]');
  await expect(rowTwo).toContainText('Imported One');
  await expect(rowTwo.locator('.host-import-status')).toHaveText('可导入');
  const rowThree = wizard.locator('tr[data-import-line="3"]');
  await expect(rowThree.locator('.host-import-status')).toContainText('端口必须是');

  await wizard.locator('#host-import-submit').click();
  await expect(wizard.locator('#host-import-receipt-step')).toBeVisible();
  await expect(wizard.locator('#host-import-receipt-summary')).toHaveText('成功导入 1 行，1 行失败（未写入）。');
  await expect(wizard.locator('#host-import-receipt-failures')).toContainText('第 3 行 · Bad Port：端口必须是 1–65535 的整数。');
  expect(importBody).not.toBeNull();
  expect((importBody as Record<string, unknown>).csv).toBe(IMPORT_CSV);

  await wizard.locator('#host-import-done').click();
  await expect(wizard).toBeHidden();
  await expect(page.locator('#host-list')).toContainText('Imported One');
});

test('导入向导：凭据列被整体拒绝且不发起导入请求', { tag: '@hosts-import' }, async ({ page }) => {
  let importPosts = 0;
  await dashboardFixture(page);
  await page.route('**/api/hosts/import', async (route) => {
    if (route.request().method() === 'POST') importPosts += 1;
    return route.fulfill({ json: {} });
  });
  await page.reload();

  await page.locator('#open-import-hosts').click();
  const wizard = page.getByRole('dialog', { name: '批量导入主机' });
  const leaky = ['name,host,port,username,password', 'Leak,203.0.113.80,22,root,secret'].join('\n');
  await wizard.locator('#host-import-text').fill(leaky);
  await wizard.locator('#host-import-parse').click();
  await expect(wizard.locator('#host-import-error')).toContainText('凭据列');
  await expect(wizard.locator('#host-import-preview-step')).toBeHidden();
  await expect(wizard.locator('#host-import-submit')).toBeHidden();
  expect(importPosts).toBe(0);
});

test('主机列表按标签筛选：多标签任一/全部模式可配且不影响连接与编辑', { tag: '@hosts-import' }, async ({ page }) => {
  await dashboardFixture(page);

  const rows = page.locator('.host-row');
  await expect(rows).toHaveCount(4);
  await expect(page.locator('#host-tag-filters')).toBeVisible();
  for (const tag of ['prod', 'web', 'db', 'staging']) {
    await expect(page.locator(`.host-tag-chip[data-host-tag="${tag}"]`)).toHaveAttribute('aria-pressed', 'false');
  }
  await expect(page.locator('.host-row .host-tag-badge')).toHaveCount(5);

  // 默认「任一」：选中 prod → alpha、beta 可见。
  await page.locator('.host-tag-chip[data-host-tag="prod"]').click();
  await expect(page.locator('.host-tag-chip[data-host-tag="prod"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(rows).toHaveCount(2);
  await expect(page.locator('.host-row', { hasText: 'Alpha prod web' })).toBeVisible();
  await expect(page.locator('.host-row', { hasText: 'Beta prod db' })).toBeVisible();

  // 追加 web 且保持「任一」→ alpha、beta 仍可见（web 只命中 alpha，prod 命中两者）。
  await page.locator('.host-tag-chip[data-host-tag="web"]').click();
  await expect(rows).toHaveCount(2);

  // 切换到「全部」→ 同时拥有 prod 与 web 的只有 alpha。
  await page.locator('#host-tag-filters .host-tag-mode button', { hasText: '全部' }).click();
  await expect(rows).toHaveCount(1);
  await expect(page.locator('.host-row', { hasText: 'Alpha prod web' })).toBeVisible();

  // 过滤不影响行内连接与编辑操作。
  await expect(page.locator('.host-row', { hasText: 'Alpha prod web' }).getByRole('button', { name: '连接', exact: true })).toBeVisible();
  await page.locator('.host-row', { hasText: 'Alpha prod web' }).getByRole('button', { name: '编辑 Alpha prod web' }).click();
  const editor = page.getByRole('dialog', { name: '编辑主机' });
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel('名称')).toHaveValue('Alpha prod web');
  await editor.getByRole('button', { name: '取消' }).click();
  await expect(editor).toBeHidden();

  // 清除标签筛选后恢复全部主机。
  await page.locator('.host-tag-chip[data-host-tag="prod"]').click();
  await page.locator('.host-tag-chip[data-host-tag="web"]').click();
  await expect(rows).toHaveCount(4);
});

test('没有标签的主机不显示标签筛选条', { tag: '@hosts-import' }, async ({ page }) => {
  await dashboardFixture(page, { hosts: [host('60-plain', 'Plain host', '个人'), host('70-other', 'Other host', '个人')] });
  await expect(page.locator('#host-tag-filters')).toBeHidden();
  await expect(page.locator('.host-row .host-tag-badge')).toHaveCount(0);
});

test('主机编辑标签：回填、整体替换与留空清除', { tag: '@hosts-import' }, async ({ page }) => {
  const list = TAGGED_HOSTS.map((item) => ({ ...item, tags: item.tags ? [...item.tags] : undefined }));
  const puts: Array<Record<string, any>> = [];
  await dashboardFixture(page, { hosts: list });
  await page.route(/\/api\/hosts\/[^/]+$/, async (route) => {
    if (route.request().method() !== 'PUT') return route.fulfill({ json: {} });
    const id = new URL(route.request().url()).pathname.split('/').pop()!;
    const body = route.request().postDataJSON() as Record<string, any>;
    puts.push(body);
    const item = list.find((candidate) => candidate.id === id)!;
    item.tags = Array.isArray(body.tags) && body.tags.length > 0 ? [...body.tags] : undefined;
    return route.fulfill({ json: { host: { ...item } } });
  });
  await page.reload();

  const openEditor = async () => {
    await page.locator('.host-row', { hasText: 'Alpha prod web' }).getByRole('button', { name: '编辑 Alpha prod web' }).click();
    const editor = page.getByRole('dialog', { name: '编辑主机' });
    await expect(editor).toBeVisible();
  };
  const tagsInput = page.locator('#cloud-host-form input[name="tags"]');

  // 编辑回填当前标签，保存提交最终值（整体替换，而非并集）。
  await openEditor();
  await expect(tagsInput).toHaveValue('prod, web');
  await tagsInput.fill('db, ops');
  await page.locator('#save-cloud-host').click();
  await expect(page.locator('#host-editor-dialog')).toBeHidden();
  await expect(page.locator('.host-row', { hasText: 'Alpha prod web' }).locator('.host-tag-badge')).toHaveText(['db', 'ops']);
  expect(puts[0]!.tags).toEqual(['db', 'ops']);
  expect(puts[0]!.name).toBe('Alpha prod web');

  // 留空表示清除标签。
  await openEditor();
  await expect(tagsInput).toHaveValue('db, ops');
  await tagsInput.fill('');
  await page.locator('#save-cloud-host').click();
  await expect(page.locator('#host-editor-dialog')).toBeHidden();
  await expect(page.locator('.host-row', { hasText: 'Alpha prod web' }).locator('.host-tag-badge')).toHaveCount(0);
  expect(puts[1]!.tags).toEqual([]);

  // 超限标签在前端即拦截，不发起保存请求。
  await openEditor();
  await tagsInput.fill(Array.from({ length: 21 }, (_, index) => `t${index}`).join(','));
  await page.locator('#save-cloud-host').click();
  await expect(page.locator('#host-form-error')).toContainText('最多 20 个');
  await expect(page.locator('#host-editor-dialog')).toBeVisible();
  expect(puts.length).toBe(2);
});

test('批量操作：勾选主机批量打标签、改分组并经确认删除', { tag: '@hosts-import' }, async ({ page }) => {
  const list = TAGGED_HOSTS.map((item) => ({ ...item, tags: item.tags ? [...item.tags] : undefined }));
  const calls: Array<{ method: string; body: Record<string, any> }> = [];
  await dashboardFixture(page, { hosts: list });
  await page.route('**/api/hosts/bulk', async (route) => {
    const method = route.request().method();
    const body = route.request().postDataJSON() as Record<string, any>;
    calls.push({ method, body });
    const ids = body.ids as string[];
    if (method === 'PATCH') {
      for (const item of list) {
        if (!ids.includes(item.id)) continue;
        if (typeof body.group === 'string') item.group = body.group;
        if (Array.isArray(body.tags)) item.tags = [...new Set([...(item.tags ?? []), ...body.tags])];
      }
      return route.fulfill({ json: { updated: ids.length, total: ids.length, failed: [] } });
    }
    if (method === 'DELETE') {
      for (const id of ids) {
        const index = list.findIndex((item) => item.id === id);
        if (index >= 0) list.splice(index, 1);
      }
      return route.fulfill({ json: { deleted: ids.length, total: ids.length, failed: [] } });
    }
    return route.fulfill({ json: {} });
  });
  await page.reload();

  await page.locator('#toggle-host-bulk').click();
  await expect(page.locator('#host-bulk-bar')).toBeVisible();
  await expect(page.locator('#toggle-host-bulk')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.host-row .host-select')).toHaveCount(4);

  await page.locator('[data-bulk-select-all]').click();
  await expect(page.locator('[data-bulk-count]')).toHaveText('4');
  await page.locator('[data-bulk-select-none]').click();
  await expect(page.locator('[data-bulk-count]')).toHaveText('0');
  await expect(page.locator('[data-bulk-tag]')).toBeDisabled();

  await page.locator('.host-row[data-host-id="alpha"] .host-select').check();
  await page.locator('.host-row[data-host-id="beta"] .host-select').check();
  await expect(page.locator('[data-bulk-count]')).toHaveText('2');

  await page.locator('[data-bulk-tags]').fill('prod, web');
  await page.locator('[data-bulk-tag]').click();
  await expect(page.locator('#home-notice')).toContainText('已为 2 台主机添加标签');
  await expect(page.locator('.host-row[data-host-id="alpha"] .host-tag-badge', { hasText: 'web' })).toBeVisible();
  await expect(page.locator('.host-row[data-host-id="beta"] .host-tag-badge', { hasText: 'db' })).toBeVisible();
  expect(calls[0]).toEqual({ method: 'PATCH', body: { ids: ['alpha', 'beta'], tags: ['prod', 'web'] } });

  await page.locator('[data-bulk-group]').fill('核心');
  await page.locator('[data-bulk-group-apply]').click();
  await expect(page.locator('#home-notice')).toContainText('已将 2 台主机移动到分组「核心」');
  expect(calls[1]).toEqual({ method: 'PATCH', body: { ids: ['alpha', 'beta'], group: '核心' } });

  await page.locator('[data-bulk-select-none]').click();
  await page.locator('.host-row[data-host-id="gamma"] .host-select').check();
  await expect(page.locator('[data-bulk-count]')).toHaveText('1');
  page.on('dialog', (dialog) => { void dialog.accept(); });
  await page.locator('[data-bulk-delete]').click();
  await expect(page.locator('#home-notice')).toContainText('已删除 1 台主机');
  expect(calls[2]).toEqual({ method: 'DELETE', body: { ids: ['gamma'], confirm: true } });
  await expect(page.locator('#host-bulk-bar')).toBeHidden();
  await expect(page.locator('.host-row')).toHaveCount(3);
});

test('主机库导出：CSV 与 SSH config 按钮触发下载并带格式参数', { tag: '@hosts-import' }, async ({ page }) => {
  const formats: string[] = [];
  await dashboardFixture(page);
  await page.route(/\/api\/hosts\/export/, async (route) => {
    const format = new URL(route.request().url()).searchParams.get('format') ?? '';
    formats.push(format);
    if (format === 'ssh-config') {
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': 'attachment; filename="edgessh-hosts.sshconfig"',
        },
        body: 'Host Alpha\n  HostName 192.0.2.10\n',
      });
    }
    return route.fulfill({
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="edgessh-hosts.csv"',
      },
      body: 'name,host,port,username,group,tags\r\nAlpha prod web,192.0.2.10,2222,deploy,生产环境,"prod,web"\r\n',
    });
  });
  await page.reload();

  const csvDownloadPromise = page.waitForEvent('download');
  await page.locator('#export-hosts-csv').click();
  const csvDownload = await csvDownloadPromise;
  expect(csvDownload.suggestedFilename()).toBe('edgessh-hosts.csv');
  await expect(page.locator('#home-notice')).toContainText('已导出主机清单 CSV');

  const sshDownloadPromise = page.waitForEvent('download');
  await page.locator('#export-hosts-ssh').click();
  const sshDownload = await sshDownloadPromise;
  expect(sshDownload.suggestedFilename()).toBe('edgessh-hosts.sshconfig');
  await expect(page.locator('#home-notice')).toContainText('已导出 SSH config');
  expect(formats).toEqual(['csv', 'ssh-config']);
});
