import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { connectFiles, fileFixture } from './file-fixture';

test('独立入口、空状态与移动端布局', { tag: ['@files', '@critical'] }, async ({ page }, testInfo) => {
  await fileFixture(page, { noHosts: true });
  await expect(page.locator('#files-heading')).toBeVisible();
  await expect(page.locator('#rail-files')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#files-connect')).toBeDisabled();
  await expect(page.locator('#file-upload')).toBeDisabled();
  await expect(page.locator('#fullscreen-files')).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('files-empty.png'), fullPage: true });
  await page.locator('#rail-overview').click();
  await expect(page.locator('#hosts-heading')).toBeVisible();
});

test('文件管理全屏在独立页与工作台保留目录、选择和共享连接', { tag: '@files' }, async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const fixture = await fileFixture(page);
  await expect(page.locator('#fullscreen-files')).toBeDisabled();
  await connectFiles(page);
  await expect(page.locator('#file-manager-path')).toHaveValue('/root');
  await page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true }).click();

  for (const view of ['files', 'workspace']) {
    const panel = page.locator('#file-manager-panel');
    const before = await panel.boundingBox();
    await page.locator('#fullscreen-files').click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('file-manager-panel');
    await expect(page.locator('#fullscreen-files')).toBeHidden();
    await expect(page.locator('#exit-fullscreen-files')).toBeVisible();
    await expect(page.locator('#exit-fullscreen-files')).toBeFocused();
    const exitBounds = await page.locator('#exit-fullscreen-files').boundingBox();
    expect(exitBounds!.width).toBeGreaterThanOrEqual(44);
    expect(exitBounds!.height).toBeGreaterThanOrEqual(44);
    await expect(page.locator('#file-download')).toBeEnabled();
    await expect(page.locator('#file-manager-path')).toHaveValue('/root');
    const bounds = await panel.boundingBox();
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    expect(bounds!.x).toBe(0);
    expect(bounds!.y).toBe(0);
    expect(bounds!.width).toBe(viewport.width);
    expect(bounds!.height).toBe(viewport.height);
    expect(bounds!.height).toBeGreaterThan(before!.height);
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    const table = await panel.locator('.file-table-wrap').boundingBox();
    expect(table!.height).toBeGreaterThan(viewport.height / 2);
    await page.screenshot({ path: testInfo.outputPath(`files-fullscreen-${view}.png`) });
    await page.locator('#exit-fullscreen-files').click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
    await expect(page.locator('#fullscreen-files')).toBeFocused();
    await expect(page.locator('#exit-fullscreen-files')).toBeHidden();
    await expect(panel).toBeVisible();
    await expect(page.locator('body')).toHaveAttribute('data-route', view);
    if (view === 'files') {
      await expect(page.locator('#files-connection-state')).toHaveText('SSH 已连接');
      await page.locator('#files-terminal').click();
      await page.locator('#file-manager-tab').click();
    }
  }

  expect(fixture.sshSockets).toHaveLength(1);
  expect(fixture.sftpSockets).toHaveLength(1);
  expect(errors).toEqual([]);
  await page.getByRole('button', { name: '文件管理', exact: true }).click();
  await page.locator('#files-connect').click();
  await expect(page.locator('#fullscreen-files')).toBeDisabled();
});

test('连接、目录导航与共享终端会话不重复附着', { tag: ['@files', '@critical'] }, async ({ page }, testInfo) => {
  const fixture = await fileFixture(page);
  await connectFiles(page);
  await expect(page.locator('#file-manager-path')).toHaveValue('/root');
  await expect(page.locator('.files-list')).toContainText('README.md');
  await expect(page.locator('#files-host')).toBeDisabled();
  await expect(page.locator('#files-connection-state')).toHaveText('SSH 已连接');
  await expect(page.locator('.header-add')).toBeHidden();
  await page.locator('.files-footer').scrollIntoViewIfNeeded();
  await expect(page.locator('.files-footer')).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.locator('#toast-region .toast')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('files-connected.png'), fullPage: true });
  await page.locator('.files-list [role="treeitem"]').filter({ hasText: 'backups' }).dblclick();
  await expect(page.locator('#file-manager-path')).toHaveValue('/root/backups');
  await page.locator('#file-up').click();
  await expect(page.locator('#file-manager-path')).toHaveValue('/root');
  await page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true }).click();
  await page.locator('#files-terminal').click();
  await expect(page.locator('#terminal-card')).toBeVisible();
  await page.locator('#file-manager-tab').click();
  await expect(page.locator('#app #file-manager-panel')).toBeVisible();
  await expect(page.locator('.files-list')).toHaveCount(0);
  await expect(page.locator('#file-table-body')).toContainText('README.md');
  await expect(page.locator('#file-table-body tr').filter({ hasText: 'README.md' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: '文件管理', exact: true }).click();
  await expect(page.locator('.files-page #file-manager-panel')).toBeVisible();
  await expect(page.locator('#file-manager-path')).toHaveValue('/root');
  await expect(page.locator('.files-list [role="tree"]')).toBeVisible();
  await expect(page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true })).toHaveAttribute('aria-selected', 'true');
  expect(fixture.sshSockets).toHaveLength(1);
  expect(fixture.sftpSockets).toHaveLength(1);
  expect(fixture.calls.filter((call) => call.type === 'terminal-input')).toHaveLength(0);
  await page.locator('#files-terminal').click();
  await expect(page.locator('#app #file-manager-panel')).toBeVisible();
  await expect(page.locator('#file-manager-tab')).toHaveAttribute('aria-selected', 'true');
});

test('常用文件图标、键盘选择和 Enter 导航', { tag: '@files' }, async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const fixture = await fileFixture(page);
  const base = fixture.directories.get('/root')![2];
  fixture.directories.get('/root')!.push(
    ...['backup.tar.gz', 'deploy.sh', '.env', 'unknown.bin'].map((name) => ({ ...base, name })),
    { ...base, name: 'current', type: 'symlink' },
  );
  await connectFiles(page);
  const list = page.locator('.files-list');
  const cases = { backups: 'folder', 'backup.tar.gz': 'archive', 'README.md': 'document', 'deploy.sh': 'script', '.env': 'config', 'unknown.bin': 'file', current: 'link' };
  for (const [name, kind] of Object.entries(cases)) {
    const row = list.getByRole('treeitem', { name, exact: true });
    // 虚拟列表只挂载可见行，用键盘搜索定位，不依赖一次性渲染所有文件。
    await list.getByRole('tree').focus();
    await list.getByRole('tree').press('Home');
    await page.keyboard.type(name);
    await expect(row.locator('svg')).toHaveAttribute('data-file-kind', kind);
    await page.waitForTimeout(650);
  }
  await list.getByRole('treeitem', { name: 'backups', exact: true }).click();
  await expect(page.locator('#file-download')).toBeEnabled();
  await expect(page.locator('#file-download')).toHaveAttribute('aria-label', '下载目录（打包为 ZIP）');
  await expect(page.locator('#file-rename')).toBeEnabled();
  await page.keyboard.press('Enter');
  await expect(page.locator('#file-manager-path')).toHaveValue('/root/backups');
  await expect(page.locator('#file-manager-empty')).toBeVisible();
  await page.locator('#file-up').click();
  await list.getByRole('treeitem', { name: 'README.md', exact: true }).click();
  await expect(page.locator('#file-download')).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('files-list-icons.png'), fullPage: true });
  await page.locator('#files-connect').click();
  await expect(list.getByRole('treeitem')).toHaveCount(0);
  await expect(page.locator('#file-download')).toBeDisabled();
  expect(errors).toEqual([]);
});

test('大目录虚拟化、首尾键盘导航与滚动选择', { tag: '@files' }, async ({ page }) => {
  const fixture = await fileFixture(page);
  const base = fixture.directories.get('/root')![2];
  fixture.directories.set('/root', Array.from({ length: 2000 }, (_, index) => ({
    ...base, name: `server-${String(index).padStart(4, '0')}.log`,
  })));
  await connectFiles(page);
  const list = page.locator('.files-list');
  await expect(list.getByRole('treeitem', { name: 'server-0000.log', exact: true })).toBeVisible();
  expect(await list.getByRole('treeitem').count()).toBeLessThan(30);
  // 独立页不在隐藏表格里再生成一份完整 DOM。
  await expect(page.locator('#file-table-body tr')).toHaveCount(0);
  await list.getByRole('tree').focus();
  await page.keyboard.press('End');
  const last = list.getByRole('treeitem', { name: 'server-1999.log', exact: true });
  await expect(last).toBeVisible();
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#file-download')).toBeEnabled();
  await page.keyboard.press('ArrowUp');
  await expect(list.getByRole('treeitem', { name: 'server-1998.log', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Home');
  await expect(list.getByRole('treeitem', { name: 'server-0000.log', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('独立文件页不加载终端引擎，打开终端后才装载', { tag: '@files' }, async ({ page }) => {
  const xtermRequests: string[] = [];
  page.on('request', (request) => {
    if (/xterm/i.test(request.url())) xtermRequests.push(request.url());
  });
  await fileFixture(page);
  await connectFiles(page);
  await expect(page.locator('.files-list')).toContainText('README.md');
  expect(xtermRequests).toEqual([]);
  await page.locator('#files-terminal').click();
  await expect(page.locator('#terminal-card')).toBeVisible();
  await expect.poll(() => xtermRequests.length).toBeGreaterThan(0);
});

test('复用新建文件夹、重命名和删除协议', { tag: '@files' }, async ({ page }) => {
  const fixture = await fileFixture(page);
  await connectFiles(page);
  await expect(page.locator('#file-mkdir')).toBeEnabled();
  page.once('dialog', (dialog) => dialog.accept('test-folder'));
  await page.locator('#file-mkdir').click();
  const folder = page.locator('.files-list [role="treeitem"]').filter({ hasText: 'test-folder' });
  await expect(folder).toBeVisible();
  await folder.click();
  page.once('dialog', (dialog) => dialog.accept('renamed-folder'));
  await page.locator('#file-rename').click();
  const renamed = page.locator('.files-list [role="treeitem"]').filter({ hasText: 'renamed-folder' });
  await expect(renamed).toBeVisible();
  await renamed.click();
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.locator('#file-delete').click();
  await expect(renamed).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#file-delete').click();
  await expect(renamed).toHaveCount(0);
  await page.locator('.files-list [role="treeitem"]').filter({ hasText: 'README.md' }).click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#file-delete').click();
  await expect(page.locator('.files-list')).not.toContainText('README.md');
  await page.locator('.files-list [role="treeitem"]').filter({ hasText: 'deploy' }).click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#file-delete').click();
  await expect(page.locator('.files-list')).not.toContainText('deploy');
  expect(fixture.directories.has('/root/deploy')).toBe(false);
  expect(fixture.directories.has('/root/deploy/releases')).toBe(false);
  expect(fixture.calls).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'sftp_mkdir', path: '/root/test-folder' }),
    expect.objectContaining({ type: 'sftp_rename', oldPath: '/root/test-folder', newPath: '/root/renamed-folder' }),
    expect.objectContaining({ type: 'sftp_rmtree', path: '/root/renamed-folder' }),
    expect.objectContaining({ type: 'sftp_delete', path: '/root/README.md' }),
    expect.objectContaining({ type: 'sftp_rmtree', path: '/root/deploy' }),
  ]));
});

test('新建文件夹支持多级路径并拒绝上跳段', { tag: '@files' }, async ({ page }) => {
  const fixture = await fileFixture(page);
  await connectFiles(page);
  page.once('dialog', (dialog) => dialog.accept('nested/a/b'));
  await page.locator('#file-mkdir').click();
  await expect(page.locator('.files-list').getByRole('treeitem', { name: 'nested', exact: true })).toBeVisible();
  expect(fixture.directories.has('/root/nested/a/b')).toBe(true);
  expect(fixture.calls).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'sftp_mkdirp', path: '/root/nested/a/b' }),
  ]));
  page.once('dialog', (dialog) => dialog.accept('/root/absolute/c'));
  await page.locator('#file-mkdir').click();
  await expect(page.locator('.files-list').getByRole('treeitem', { name: 'absolute', exact: true })).toBeVisible();
  expect(fixture.directories.has('/root/absolute/c')).toBe(true);
  expect(fixture.calls).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'sftp_mkdirp', path: '/root/absolute/c' }),
  ]));
  const before = fixture.calls.length;
  page.once('dialog', (dialog) => dialog.accept('nested/../../escape'));
  await page.locator('#file-mkdir').click();
  await expect(page.locator('#file-manager-error')).toBeVisible();
  await expect(page.locator('#file-manager-error')).toContainText('文件夹路径无效');
  expect(fixture.calls.slice(before).some((call) => call.type === 'sftp_mkdir' || call.type === 'sftp_mkdirp')).toBe(false);
  expect(fixture.directories.has('/root/escape')).toBe(false);
  await page.locator('#file-home').click();
  await expect(page.locator('#file-manager-error')).toBeHidden();
});

test('当前目录筛选保留可见选择、键盘与空结果', { tag: '@files' }, async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const fixture = await fileFixture(page);
  const base = fixture.directories.get('/root')![2];
  fixture.directories.get('/root')!.push(
    ...['alpha.log', 'beta.txt', 'Alpha-2.log'].map((name) => ({ ...base, name })),
  );
  await connectFiles(page);
  const list = page.locator('.files-list');
  const filter = page.locator('#file-filter');
  await expect(filter).toBeEnabled();
  await expect(filter).toHaveAttribute('placeholder', '筛选当前目录，回车递归搜索…');
  await expect(filter).toHaveAttribute('aria-label', '按名称筛选当前目录或回车递归搜索');

  await list.getByRole('treeitem', { name: 'README.md', exact: true }).click();
  await filter.fill('readme');
  await expect(list.getByRole('treeitem')).toHaveCount(1);
  await expect(list.getByRole('treeitem', { name: 'README.md', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#file-manager-status')).toHaveText('匹配 1 / 7 个项目');
  await expect(page.locator('#file-download')).toBeEnabled();

  await filter.fill('alpha');
  await expect(list.getByRole('treeitem')).toHaveCount(2);
  await expect(list.getByRole('treeitem', { name: 'README.md', exact: true })).toHaveCount(0);
  await expect(page.locator('#file-download')).toBeDisabled();
  await expect(page.locator('#file-manager-status')).toHaveText('匹配 2 / 7 个项目');
  const tree = list.getByRole('tree');
  await tree.focus();
  await tree.press('Home');
  const first = list.getByRole('treeitem', { name: 'Alpha-2.log', exact: true });
  const second = list.getByRole('treeitem', { name: 'alpha.log', exact: true });
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await tree.press('ArrowDown');
  await expect(second).toHaveAttribute('aria-selected', 'true');
  await expect(first).toHaveAttribute('aria-selected', 'false');

  await page.locator('#file-refresh').click();
  await expect(filter).toHaveValue('alpha');
  await expect(list.getByRole('treeitem')).toHaveCount(2);

  await filter.fill('does-not-exist');
  await expect(list.getByRole('treeitem')).toHaveCount(0);
  await expect(page.locator('#file-manager-empty')).toBeVisible();
  await expect(page.locator('#file-manager-empty')).toHaveText('没有匹配的项目');
  await expect(page.locator('#file-manager-status')).toHaveText('匹配 0 / 7 个项目');
  await expect(page.locator('#file-download')).toBeDisabled();

  await filter.press('Escape');
  await expect(filter).toHaveValue('');
  await expect(page.locator('#file-manager-empty')).toBeHidden();
  await expect(list.getByRole('treeitem')).toHaveCount(7);
  await filter.fill('deploy');
  await expect(list.getByRole('treeitem')).toHaveCount(1);
  await list.getByRole('treeitem', { name: 'deploy', exact: true }).dblclick();
  await expect(page.locator('#file-manager-path')).toHaveValue('/root/deploy');
  await expect(filter).toHaveValue('');
  await expect(list.getByRole('treeitem', { name: 'app.conf', exact: true })).toBeVisible();
  await expect(page.locator('#file-manager-empty')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('英文界面筛选占位、状态与空结果同步本地化', { tag: '@files' }, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('workers-webssh.language', 'en'));
  await fileFixture(page);
  await connectFiles(page);
  const filter = page.locator('#file-filter');
  await expect(filter).toHaveAttribute('placeholder', 'Filter folder, Enter to search recursively…');
  await expect(filter).toHaveAttribute('aria-label', 'Filter current folder or press Enter to search recursively');
  await filter.fill('missing');
  await expect(page.locator('#file-manager-empty')).toHaveText('No matching items');
  await expect(page.locator('#file-manager-status')).toHaveText('0 of 4 items match');
});

test('工作台表格筛选支持可见行键盘导航与选择', { tag: '@files' }, async ({ page }) => {
  const fixture = await fileFixture(page);
  const base = fixture.directories.get('/root')![2];
  fixture.directories.get('/root')!.push(
    ...['alpha.log', 'beta.txt', 'Alpha-2.log'].map((name) => ({ ...base, name })),
  );
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('#terminal-card')).toBeVisible();
  await page.locator('#file-manager-tab').click();
  await expect(page.locator('#app #file-manager-panel')).toBeVisible();
  const table = page.locator('#file-table-body');
  await expect(table).toContainText('README.md');
  const filter = page.locator('#file-filter');
  await expect(filter).toBeEnabled();
  await filter.fill('alpha');
  const rows = table.locator('tr');
  await expect(rows).toHaveCount(2);
  await expect(page.locator('#file-manager-status')).toHaveText('匹配 2 / 7 个项目');
  await rows.filter({ hasText: 'Alpha-2.log' }).click();
  await expect(rows.filter({ hasText: 'Alpha-2.log' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowDown');
  const second = rows.filter({ hasText: 'alpha.log' });
  await expect(second).toHaveAttribute('aria-selected', 'true');
  await expect(second).toBeFocused();
  await page.keyboard.press('Home');
  await expect(rows.filter({ hasText: 'Alpha-2.log' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('End');
  await expect(second).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(second).toHaveAttribute('aria-selected', 'true');

  await filter.fill('alpha.log');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#file-download')).toBeEnabled();
  await filter.fill('beta');
  await expect(rows).toHaveCount(1);
  await expect(page.locator('#file-download')).toBeDisabled();
  await expect(page.locator('#file-rename')).toBeDisabled();
  await filter.fill('   ');
  await expect(rows).toHaveCount(7);
  await expect(page.locator('#file-manager-status')).toHaveText('7 个项目');
  await filter.fill('zzz');
  await expect(rows).toHaveCount(0);
  await expect(page.locator('#file-manager-empty')).toBeVisible();
  await expect(page.locator('#file-manager-empty')).toHaveText('没有匹配的项目');
});

test('上传与下载校验实际字节', { tag: ['@files', '@critical'] }, async ({ page }) => {
  const fixture = await fileFixture(page);
  await connectFiles(page);
  await expect(page.locator('#file-upload')).toBeEnabled();
  const payload = Buffer.from('file manager upload regression\n');
  await page.locator('#file-upload-input').setInputFiles({ name: 'upload.txt', mimeType: 'text/plain', buffer: payload });
  await expect(page.locator('.files-list')).toContainText('upload.txt');
  expect(Buffer.concat(fixture.uploaded)).toEqual(payload);
  await page.locator('.files-list [role="treeitem"]').filter({ hasText: 'README.md' }).click();
  const downloading = page.waitForEvent('download');
  await page.locator('#file-download').click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('README.md');
  expect(await readFile((await download.path())!, 'utf8')).toBe('hello files\n');
});

test('更换主机清理旧会话，文件页继续可操作', { tag: ['@files', '@critical'] }, async ({ page }) => {
  const fixture = await fileFixture(page);
  await connectFiles(page);
  await expect(page.locator('#file-upload')).toBeEnabled();
  await page.locator('#files-connect').click();
  await expect(page.locator('#file-upload')).toBeDisabled();
  await expect(page.locator('#files-host')).toBeEnabled();
  await connectFiles(page, 'beta');
  await expect(page.locator('#file-upload')).toBeEnabled();
  expect(fixture.calls.filter((call) => call.type === 'connect').map((call) => call.host)).toEqual(['192.0.2.10', '192.0.2.20']);
  expect(fixture.calls.filter((call) => call.type === 'sftp_close')).toHaveLength(1);
});

test('文件页仍需指纹确认', { tag: '@files' }, async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('workers-webssh.dashboardPalette', 'blue');
    localStorage.setItem('workers-webssh.theme', 'light');
  });
  const fixture = await fileFixture(page, { firstSeen: true });
  await connectFiles(page);
  await expect(page.locator('#host-key-dialog')).toBeVisible();
  await expect(page.locator('#host-key-dialog')).toHaveCSS('background-color', 'rgb(17, 28, 49)');
  await expect(page.locator('#host-key-dialog')).toHaveCSS('color-scheme', 'dark');
  await expect(page.locator('#file-upload')).toBeDisabled();
  expect(fixture.sftpSockets).toHaveLength(0);
  await page.locator('#accept-host-key').click();
  await expect(page.locator('#file-upload')).toBeEnabled();
});

test('凭据和目录错误显示在文件页', { tag: '@files' }, async ({ page }) => {
  await fileFixture(page, { credentialError: true });
  await connectFiles(page);
  await expect(page.locator('#files-notice')).toContainText('读取凭据失败');
  await expect(page.locator('#files-connect')).toBeEnabled();
});

test('目录权限错误可恢复', { tag: '@files' }, async ({ page }) => {
  await fileFixture(page);
  await connectFiles(page);
  await expect(page.locator('#file-upload')).toBeEnabled();
  await expect(page.locator('#file-manager-path')).toHaveValue('/root');
  await expect(page.locator('.files-list')).toContainText('README.md');
  await page.locator('#file-manager-path').fill('/forbidden');
  await page.locator('#file-manager-path').press('Enter');
  await expect(page.locator('#file-manager-error')).toBeVisible();
  await page.locator('#file-home').click();
  await expect(page.locator('.files-list')).toContainText('README.md');
  await expect(page.locator('#file-manager-error')).toBeHidden();
});

test('传输时离开需确认，切换终端不打断传输', { tag: '@files' }, async ({ page }) => {
  const fixture = await fileFixture(page, { holdUpload: true });
  await connectFiles(page);
  await expect(page.locator('#file-upload')).toBeEnabled();
  await page.locator('#file-upload-input').setInputFiles({ name: 'pending.txt', mimeType: 'text/plain', buffer: Buffer.from('pending') });
  await expect(page.locator('#file-manager-progress')).toBeVisible();
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.locator('#rail-overview').click();
  await expect(page.locator('#files-heading')).toBeVisible();
  await page.locator('#files-terminal').click();
  await page.getByRole('button', { name: '文件管理', exact: true }).click();
  await expect(page.locator('#file-manager-progress')).toBeVisible();
  expect(fixture.sftpSockets).toHaveLength(1);
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#files-connect').click();
  await expect(page.locator('#file-manager-progress')).toBeHidden();
});

test('读取凭据期间禁止切换终端，避免无反馈取消连接', { tag: '@files' }, async ({ page }) => {
  await fileFixture(page);
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  await page.route('**/api/hosts/alpha/credentials', async (route) => {
    await pending;
    await route.fulfill({ json: { password: 'test-only' } });
  });
  await connectFiles(page);
  await expect(page.locator('#files-connect')).toHaveText('读取凭据中…');
  await expect(page.locator('#files-terminal')).toBeDisabled();
  finish();
  await expect(page.locator('#file-upload')).toBeEnabled();
  await expect(page.locator('#files-terminal')).toBeEnabled();
});

test('离开再返回文件页，迟到的凭据不会启动已取消会话', { tag: '@files' }, async ({ page }) => {
  const fixture = await fileFixture(page);
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  await page.route('**/api/hosts/alpha/credentials', async (route) => {
    await pending;
    await route.fulfill({ json: { password: 'test-only' } });
  });
  await connectFiles(page);
  await expect(page.locator('#files-connect')).toHaveText('读取凭据中…');
  await page.locator('#rail-overview').click();
  await expect(page.locator('#hosts-heading')).toBeVisible();
  await page.locator('#rail-files').click();
  finish();
  await expect(page.locator('#files-connect')).toHaveText('连接主机');
  expect(fixture.sshSockets).toHaveLength(0);
});

test('会话授权失败后可重试，文件操作保持禁用', { tag: '@files' }, async ({ page }) => {
  await fileFixture(page);
  await page.route('**/api/session', (route) => route.fulfill({ status: 403, json: { error: '会话授权失败，请重新登录。' } }));
  await connectFiles(page);
  await expect(page.locator('#files-notice')).toContainText('会话授权失败');
  await expect(page.locator('#files-connection-state')).toHaveText('连接失败');
  await expect(page.locator('#files-connect')).toBeEnabled();
  await expect(page.locator('#file-upload')).toBeDisabled();
  await expect(page.locator('#files-host')).toBeEnabled();
});

test('面板导航与目录树共享目录请求，祖先预取不重复也不串行', { tag: ['@files', '@critical'] }, async ({ page }) => {
  const fixture = await fileFixture(page);
  await connectFiles(page);
  await expect(page.locator('#file-manager-path')).toHaveValue('/root');
  await expect(page.locator('.files-list')).toContainText('README.md');
  const listed = () => fixture.calls.filter((call) => call.type === 'sftp_list').map((call) => call.path);
  // 初始连接：目录树与面板共享 /\ 与 /root，各只请求一次。
  expect(listed()).toEqual(['/', '/root']);

  const deepBefore = listed().length;
  await page.locator('#file-manager-path').fill('/root/deploy/releases');
  await page.locator('#file-manager-path').press('Enter');
  await expect(page.locator('.files-list')).toContainText('v1.log');
  expect(listed().slice(deepBefore)).toEqual(['/root/deploy/releases', '/root/deploy']);

  // 独立文件页在移动端隐藏左侧目录树，仅在桌面视口验证树点击与面板共享同一请求。
  if ((page.viewportSize()?.width ?? 0) > 760) {
    const clickBefore = listed().length;
    await page.locator('#file-tree [role="treeitem"]').filter({ hasText: 'backups' }).click();
    await expect(page.locator('#file-manager-path')).toHaveValue('/root/backups');
    await expect(page.locator('#file-manager-empty')).toBeVisible();
    expect(listed().slice(clickBefore)).toEqual(['/root/backups']);
  }
});

test('工作台原生表格大目录只渲染视口附近的行并支持首尾键盘导航', { tag: '@files' }, async ({ page }) => {
  const fixture = await fileFixture(page);
  const base = fixture.directories.get('/root')![2];
  fixture.directories.set('/root', Array.from({ length: 2000 }, (_, index) => ({
    ...base, name: `server-${String(index).padStart(4, '0')}.log`,
  })));
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await page.locator('#file-manager-tab').click();
  const table = page.locator('#file-table-body');
  await expect(table).toContainText('server-0000.log');
  const renderedRows = table.locator('tr[data-index]');
  expect(await renderedRows.count()).toBeLessThan(120);
  await expect(renderedRows.filter({ hasText: 'server-1999.log' })).toHaveCount(0);

  await page.locator('#file-table-wrap').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const last = renderedRows.filter({ hasText: 'server-1999.log' });
  await expect(last).toBeVisible();
  await last.click();
  await expect(last).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('Home');
  const first = renderedRows.filter({ hasText: 'server-0000.log' });
  await expect(first).toBeVisible();
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect(first).toBeFocused();
  await page.keyboard.press('End');
  await expect(last).toBeVisible();
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(last).toBeFocused();
  expect(await renderedRows.count()).toBeLessThan(120);

  await page.locator('#file-filter').fill('server-1999');
  await expect(renderedRows).toHaveCount(1);
  await expect(renderedRows).toContainText('server-1999.log');
  await expect(page.locator('#file-manager-status')).toHaveText('匹配 1 / 2000 个项目');
});

test('文件列表本地排序在独立页与工作台同步并记忆偏好', { tag: '@files' }, async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const fixture = await fileFixture(page);
  const rootEntries = fixture.directories.get('/root')!;
  const byName = new Map(rootEntries.map((item) => [item.name, item]));
  byName.get('README.md')!.mtime = 100;
  byName.get('nginx.conf')!.mtime = 300;
  byName.get('backups')!.mtime = 200;
  byName.get('deploy')!.mtime = 400;
  await connectFiles(page);

  const listNames = () => page.locator('.files-list .files-list-name > span').allTextContents();
  const nativeNames = () => page.locator('#file-table-body .file-name-cell > span:last-child').allTextContents();
  await expect.poll(listNames).toEqual(['backups', 'deploy', 'nginx.conf', 'README.md']);
  await expect(page.locator('.files-list-header th[data-column="name"]')).toHaveCount(0);
  await expect(page.locator('.files-list-header button[data-sort-key="name"]').locator('..')).toHaveAttribute('aria-sort', 'ascending');
  const sftpCallsBefore = fixture.calls.filter((call) => call.type === 'sftp_list').length;

  const sizeHeader = page.locator('.files-list-header button[data-sort-key="size"]');
  await sizeHeader.click();
  await expect.poll(listNames).toEqual(['backups', 'deploy', 'nginx.conf', 'README.md']);
  await expect(sizeHeader.locator('..')).toHaveAttribute('aria-sort', 'descending');
  await sizeHeader.click();
  await expect.poll(listNames).toEqual(['backups', 'deploy', 'README.md', 'nginx.conf']);
  await expect(sizeHeader.locator('..')).toHaveAttribute('aria-sort', 'ascending');

  const mtimeHeader = page.locator('.files-list-header button[data-sort-key="mtime"]');
  await mtimeHeader.click();
  await expect.poll(listNames).toEqual(['deploy', 'backups', 'nginx.conf', 'README.md']);
  await expect(mtimeHeader.locator('..')).toHaveAttribute('aria-sort', 'descending');
  await expect(page.evaluate(() => localStorage.getItem('workers-webssh.fileSort'))).resolves.toBe('{"key":"mtime","direction":"desc"}');

  await page.locator('#files-terminal').click();
  await page.locator('#file-manager-tab').click();
  await expect(page.locator('.file-table th[data-column="mtime"]')).toHaveAttribute('aria-sort', 'descending');
  await expect(page.locator('.file-table th[data-column="size"]')).toHaveAttribute('aria-sort', 'none');
  await expect.poll(nativeNames).toEqual(['deploy', 'backups', 'nginx.conf', 'README.md']);

  await page.locator('.file-table button[data-sort-key="size"]').click();
  await expect(page.locator('.file-table th[data-column="size"]')).toHaveAttribute('aria-sort', 'descending');
  await expect(page.locator('.file-table th[data-column="mtime"]')).toHaveAttribute('aria-sort', 'none');
  await expect.poll(nativeNames).toEqual(['backups', 'deploy', 'nginx.conf', 'README.md']);
  await expect(page.evaluate(() => localStorage.getItem('workers-webssh.fileSort'))).resolves.toBe('{"key":"size","direction":"desc"}');
  await page.locator('.file-table button[data-sort-key="name"]').click();
  await expect.poll(nativeNames).toEqual(['backups', 'deploy', 'nginx.conf', 'README.md']);
  await page.locator('.file-table button[data-sort-key="name"]').click();
  await expect.poll(nativeNames).toEqual(['deploy', 'backups', 'README.md', 'nginx.conf']);

  expect(fixture.calls.filter((call) => call.type === 'sftp_list')).toHaveLength(sftpCallsBefore);
  expect(errors).toEqual([]);
});

test('进程监控管理器和面板在进程通道附着时按需加载', { tag: '@files' }, async ({ page }) => {
  const processRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/src/features/processes/manager.ts')) processRequests.push(request.url());
  });
  const fixture = await fileFixture(page, { processAttach: true });
  expect(processRequests).toEqual([]);
  await connectFiles(page);
  await expect.poll(() => processRequests.length).toBeGreaterThan(0);
  await page.locator('#files-terminal').click();
  await expect(page.locator('#terminal-card')).toBeVisible();
  await page.locator('#process-manager-tab').click();
  await expect(page.locator('#process-manager-panel')).toBeVisible();
  const row = page.locator('#process-table-body tr').filter({ hasText: '4242' });
  await expect(row).toBeVisible();
  await expect(row).toContainText('node demo-service --port 8080');
  await expect(page.locator('#resource-cpu-value')).toHaveText('13%');
  expect(fixture.processSockets).toHaveLength(1);
});
