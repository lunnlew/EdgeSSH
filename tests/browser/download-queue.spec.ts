import { test, expect, type Download } from '@playwright/test';
import { connectFiles, fileFixture } from './file-fixture';

test('多选批量下载展示队列，可取消排队任务并聚合结果', { tag: '@files' }, async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page, { holdDownload: true, queueDownloads: true });
  await connectFiles(page);
  const readme = page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true });
  const nginx = page.locator('.files-list').getByRole('treeitem', { name: 'nginx.conf', exact: true });
  await readme.click();
  await nginx.click({ modifiers: ['Control'] });
  await expect(readme).toHaveAttribute('aria-selected', 'true');
  await expect(nginx).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#file-download')).toBeEnabled();
  await expect(page.locator('#file-download')).toHaveAttribute('aria-label', '下载所选 2 项');

  await page.locator('#file-download').click();
  await expect.poll(() => fixture.nativeDownloads.length).toBe(2);
  expect(fixture.nativeDownloads.map((item) => item.path).sort()).toEqual(['/root/README.md', '/root/nginx.conf']);
  // 两个 iframe 请求并行发出，按到达服务端的先后确定活跃与排队任务。
  const [activeEntry, queuedEntry] = fixture.nativeDownloads;
  const activeName = activeEntry.path.split('/').pop()!;
  const queuedName = queuedEntry.path.split('/').pop()!;
  await expect.poll(() => fixture.pendingDownloads.has(activeEntry.requestId)).toBe(true);

  const progress = page.locator('#file-manager-progress');
  const queue = page.locator('#file-manager-download-queue');
  await expect(progress).toBeVisible();
  await expect(page.locator('#file-manager-progress-label')).toContainText(`下载 ${activeName}`);
  await expect(page.locator('#file-manager-progress-label')).toContainText('已完成 0/2');
  await expect(queue).toBeVisible();
  await expect(queue.locator('.file-download-queue-row')).toHaveCount(2);
  const queuedRow = queue.locator(`.file-download-queue-row[data-request-id="${queuedEntry.requestId}"]`);
  await expect(queuedRow.locator('.file-download-queue-status')).toHaveText('排队中 · 第 1 位');

  await page.getByRole('button', { name: `取消下载 ${queuedName}`, exact: true }).click();
  await expect.poll(() => fixture.calls.some((call) =>
    call.type === 'sftp_download_cancel' && call.requestId === queuedEntry.requestId)).toBe(true);
  await expect(queuedRow.locator('.file-download-queue-status')).toHaveText('已取消');
  await expect(queuedRow.locator('.file-download-queue-cancel')).toBeDisabled();
  await expect(page.locator('#file-manager-progress-label')).toContainText('已完成 0/2');

  const firstDownload = page.waitForEvent('download');
  fixture.pendingDownloads.get(activeEntry.requestId)!.release();
  const download = await firstDownload;
  expect(download.suggestedFilename()).toBe(activeName);
  await expect(page.locator('#file-manager-status')).toContainText('下载结束：已完成 1/2，已取消 1');
  await expect(progress).toBeHidden();
  await expect(queue).toBeHidden();
  expect(fixture.nativeDownloads).toHaveLength(2);
  expect(fixture.calls.filter((call) => call.type === 'sftp_download')).toHaveLength(0);
});

test('取消活跃下载后自动推进队列中的下一个任务', { tag: '@files' }, async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page, { holdDownload: true, queueDownloads: true });
  await connectFiles(page);
  const readme = page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true });
  const nginx = page.locator('.files-list').getByRole('treeitem', { name: 'nginx.conf', exact: true });
  await readme.click();
  await nginx.click({ modifiers: ['Shift'] });
  await expect(readme).toHaveAttribute('aria-selected', 'true');
  await expect(nginx).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#file-download')).toHaveAttribute('aria-label', '下载所选 2 项');

  await page.locator('#file-download').click();
  await expect.poll(() => fixture.nativeDownloads.length).toBe(2);
  const [activeEntry, nextEntry] = fixture.nativeDownloads;
  const nextName = nextEntry.path.split('/').pop()!;
  await expect.poll(() => fixture.pendingDownloads.has(activeEntry.requestId)).toBe(true);
  const queue = page.locator('#file-manager-download-queue');
  await expect(queue.locator(`.file-download-queue-row[data-request-id="${nextEntry.requestId}"] .file-download-queue-status`))
    .toHaveText('排队中 · 第 1 位');

  await page.locator('#file-manager-progress-cancel').click();
  await expect.poll(() => fixture.calls.some((call) =>
    call.type === 'sftp_download_cancel' && call.requestId === activeEntry.requestId)).toBe(true);
  await expect.poll(() => fixture.pendingDownloads.has(nextEntry.requestId)).toBe(true);
  await expect(queue.locator(`.file-download-queue-row[data-request-id="${activeEntry.requestId}"] .file-download-queue-status`))
    .toHaveText('已取消');
  await expect(page.locator('#file-manager-progress-label')).toContainText(`下载 ${nextName}`);
  await expect(queue.locator(`.file-download-queue-row[data-request-id="${nextEntry.requestId}"] .file-download-queue-status`))
    .toHaveText('下载中 0%');

  const secondDownload = page.waitForEvent('download');
  fixture.pendingDownloads.get(nextEntry.requestId)!.release();
  const download = await secondDownload;
  expect(download.suggestedFilename()).toBe(nextName);
  await expect(page.locator('#file-manager-status')).toContainText('下载结束：已完成 1/2，已取消 1');
  await expect(page.locator('#file-manager-progress')).toBeHidden();
  await expect(queue).toBeHidden();
});

test('多选顺序下载全部完成并显示批量聚合状态', { tag: '@files' }, async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page, { queueDownloads: true });
  const downloads: Download[] = [];
  page.on('download', (download) => downloads.push(download));
  await connectFiles(page);
  const readme = page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true });
  const nginx = page.locator('.files-list').getByRole('treeitem', { name: 'nginx.conf', exact: true });
  await readme.click();
  await nginx.click({ modifiers: ['Control'] });
  await page.locator('#file-download').click();
  await expect.poll(() => downloads.length).toBe(2);
  expect(downloads.map((download) => download.suggestedFilename()).sort()).toEqual(['README.md', 'nginx.conf']);
  await expect(page.locator('#file-manager-status')).toContainText('已下载 2/2 项');
  await expect(page.locator('#file-manager-progress')).toBeHidden();
  await expect(page.locator('#file-manager-download-queue')).toBeHidden();
});
