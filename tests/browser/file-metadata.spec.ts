import { test, expect } from '@playwright/test';
import { connectFiles, fileFixture } from './file-fixture';

test('文件管理器可通过权限对话框修改八进制权限并刷新列表', { tag: '@files' }, async ({ page }) => {
  const fixture = await fileFixture(page);
  await connectFiles(page);
  await expect(page.locator('#file-chmod')).toBeDisabled();
  await page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true }).click();
  await expect(page.locator('#file-chmod')).toBeEnabled();
  let defaultValue = '';
  const answering = new Promise<void>((resolve) => {
    page.once('dialog', async (dialog) => {
      defaultValue = dialog.defaultValue();
      await dialog.accept('600');
      resolve();
    });
  });
  await page.locator('#file-chmod').click();
  await answering;
  await expect.poll(() => fixture.calls.find((call) => call.type === 'sftp_chmod')).toBeTruthy();
  const call = fixture.calls.find((call) => call.type === 'sftp_chmod')!;
  expect(defaultValue).toBe('644');
  expect(call.path).toBe('/root/README.md');
  expect(call.mode).toBe(0o600);
  await expect(page.locator('.files-list')).toContainText('0600');
  expect(fixture.directories.get('/root')!.find((item) => item.name === 'README.md')!.permissionsRaw).toBe(0o100600);
});

test('权限输入拒绝非法八进制并向用户显示错误，符号链接不提供权限操作', { tag: '@files' }, async ({ page }) => {
  const fixture = await fileFixture(page);
  const base = fixture.directories.get('/root')![2];
  fixture.directories.get('/root')!.push({ ...base, name: 'link', type: 'symlink', size: 0 });
  await connectFiles(page);
  await page.locator('.files-list').getByRole('treeitem', { name: 'link', exact: true }).click();
  await expect(page.locator('#file-chmod')).toBeDisabled();
  await page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true }).click();
  const before = fixture.calls.filter((call) => call.type === 'sftp_chmod').length;
  const answering = new Promise<void>((resolve) => {
    page.once('dialog', async (dialog) => {
      await dialog.accept('999');
      resolve();
    });
  });
  await page.locator('#file-chmod').click();
  await answering;
  await expect(page.locator('#file-manager-error')).toContainText('八进制');
  expect(fixture.calls.filter((call) => call.type === 'sftp_chmod')).toHaveLength(before);
});
