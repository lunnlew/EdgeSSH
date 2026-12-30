import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { connectFiles, fileFixture } from './file-fixture';

const chunkSize = 64 * 1024;

test('上传中断后 SFTP 自动重连并从服务端已落盘偏移续传', { tag: '@files' }, async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page, { holdUploadAcks: true });
  await connectFiles(page);
  await expect(page.locator('#file-upload')).toBeEnabled();
  const size = 2 * chunkSize + 10;
  const payload = Buffer.alloc(size);
  for (let index = 0; index < size; index++) payload[index] = (index * 29 + 7) & 0xff;
  await page.locator('#file-upload-input').setInputFiles({
    name: 'resume.bin', mimeType: 'application/octet-stream', buffer: payload,
  });
  await expect.poll(() => fixture.uploadStats.chunks).toBe(1);
  const start = fixture.calls.find((call) => call.type === 'sftp_upload_start')!;
  expect(start.uploadId).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
  expect(start.resume).toBeUndefined();
  // 第一块确认后客户端发送第二块；第二块尚未确认时连接断开，服务端已落盘前两块。
  fixture.sftpSockets[0].send(JSON.stringify({ type: 'sftp_upload_progress', requestId: start.requestId, loaded: chunkSize }));
  await expect.poll(() => fixture.uploadStats.chunks).toBe(2);
  await fixture.sftpSockets[0].close({ code: 1011, reason: 'network drop' });

  await expect.poll(() => fixture.sftpSockets.length, { timeout: 10_000 }).toBe(2);
  await expect.poll(() => fixture.calls.filter((call) => call.type === 'sftp_upload_start').length).toBe(2);
  const starts = fixture.calls.filter((call) => call.type === 'sftp_upload_start');
  expect(starts[1].requestId).toBe(start.requestId);
  expect(starts[1].uploadId).toBe(start.uploadId);
  expect(starts[1].resume).toBe(true);

  await expect.poll(() => fixture.uploadStats.chunks).toBe(3);
  expect(fixture.uploadStats.bytes).toBe(size);
  fixture.sftpSockets[1].send(JSON.stringify({
    type: 'sftp_upload_progress', requestId: start.requestId, loaded: fixture.uploadStats.bytes,
  }));
  await expect(page.locator('#file-manager-progress')).toBeHidden();
  expect(Buffer.concat(fixture.uploaded).equals(payload)).toBe(true);
  expect(fixture.calls.filter((call) => call.type === 'sftp_upload_end')).toHaveLength(1);
  await expect(page.locator('.files-list')).toContainText('resume.bin');
});

test('浏览器原生下载不随 SFTP 断线续传，重连后需重新发起', { tag: '@files' }, async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page, { holdDownload: true });
  await connectFiles(page);
  await page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true }).click();
  await expect(page.locator('#file-download')).toBeEnabled();
  await page.locator('#file-download').click();
  await expect.poll(() => fixture.nativeDownloads.length).toBe(1);
  await expect(page.locator('#file-manager-progress')).toBeVisible();
  // 不支持 File System Access API 时回退原生下载并给出清晰提示。
  await expect(page.locator('#file-manager-status')).toContainText('原生下载');
  fixture.sftpSockets[0].close({ code: 1011, reason: 'network drop' });
  await expect(page.locator('#file-manager-error')).toContainText('连接中断，下载未能完成，请重新发起。', { timeout: 800 });
  await expect(page.locator('#file-manager-progress')).toBeHidden();
  await expect.poll(() => fixture.sftpSockets.length, { timeout: 10_000 }).toBe(2);
  expect(fixture.nativeDownloads).toHaveLength(1);
  expect(fixture.calls.filter((call) => call.type === 'sftp_download')).toHaveLength(0);
  fixture.pendingDownloads.forEach((pending) => pending.cancel());
});

test('File System Access API 下载断线后从已接收字节续传并带 Range 请求', { tag: '@files' }, async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page, { fsAccess: true, resumeDownload: true });
  await connectFiles(page);
  const size = 2 * chunkSize + 10;
  const payload = Buffer.alloc(size);
  for (let index = 0; index < size; index++) payload[index] = (index * 29 + 7) & 0xff;
  fixture.downloadContents.set('/root/README.md', payload);
  fixture.downloadMtimes.set('/root/README.md', 1_790_100_000);

  await page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true }).click();
  await expect(page.locator('#file-download')).toBeEnabled();
  await page.locator('#file-download').click();
  await expect.poll(() => fixture.nativeDownloads.length).toBe(1);
  await expect(page.locator('#file-manager-progress')).toBeVisible();
  // 首次请求只交付前半段：浏览器写入后进入「已中断，等待续传」。
  await expect(page.locator('#file-manager-progress-label')).toContainText('已中断', { timeout: 8_000 });

  // 断线并重连：自动重连后从已接收偏移续传。
  fixture.sftpSockets[0].close({ code: 1011, reason: 'network drop' });
  await expect.poll(() => fixture.sftpSockets.length, { timeout: 10_000 }).toBe(2);
  await expect.poll(() => fixture.nativeDownloads.length).toBe(2);
  const resume = fixture.nativeDownloads[1]!;
  const partial = Math.floor(size / 2);
  expect(resume.range).toMatch(/^bytes=\d+-$/);
  expect(Number(resume.range!.slice(6, -1))).toBe(partial);
  expect(resume.offset).toBe(String(partial));
  expect(resume.expectedSize).toBe(String(size));
  expect(resume.expectedMtime).toBe(String(1_790_100_000));

  await expect(page.locator('#file-manager-progress')).toBeHidden({ timeout: 8_000 });
  const record = await page.evaluate(() => (window as any).__downloadMock.records[0] as {
    writes: Uint8Array[]; closed: boolean; aborted: boolean; removed: boolean;
  });
  const written = Buffer.concat(record.writes.map((chunk) => Buffer.from(chunk)));
  expect(written.equals(payload)).toBe(true);
  expect(record.closed).toBe(true);
  expect(record.aborted).toBe(false);
});

test('续传前远端已变化时提示并从头重新下载', { tag: '@files' }, async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page, { fsAccess: true, resumeDownload: true });
  await connectFiles(page);
  const size = 2 * chunkSize + 10;
  const payload = Buffer.alloc(size);
  for (let index = 0; index < size; index++) payload[index] = (index * 13 + 5) & 0xff;
  fixture.downloadContents.set('/root/README.md', payload);
  fixture.downloadMtimes.set('/root/README.md', 1_790_100_000);

  await page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true }).click();
  await expect(page.locator('#file-download')).toBeEnabled();
  await page.locator('#file-download').click();
  await expect.poll(() => fixture.nativeDownloads.length).toBe(1);
  await expect(page.locator('#file-manager-progress-label')).toContainText('已中断', { timeout: 8_000 });

  // 远端在断线期间被修改：续传请求返回 409，前端提示后重新下载。
  fixture.downloadMtimes.set('/root/README.md', 1_790_100_001);
  page.once('dialog', (dialog) => dialog.accept());
  fixture.sftpSockets[0].close({ code: 1011, reason: 'network drop' });
  await expect.poll(() => fixture.sftpSockets.length, { timeout: 10_000 }).toBe(2);
  await expect.poll(() => fixture.nativeDownloads.length).toBe(3);
  const redownload = fixture.nativeDownloads[2]!;
  expect(redownload.range).toBeNull();
  expect(redownload.offset).toBeNull();

  await expect(page.locator('#file-manager-progress')).toBeHidden({ timeout: 8_000 });
  const record = await page.evaluate(() => (window as any).__downloadMock.records[0] as {
    writes: Uint8Array[]; closed: boolean;
  });
  const written = Buffer.concat(record.writes.map((chunk) => Buffer.from(chunk)));
  expect(written.equals(payload)).toBe(true);
  expect(record.closed).toBe(true);
});

test('取消中断的流式下载清理句柄与临时文件，不泄漏资源', { tag: '@files' }, async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page, { fsAccess: true, resumeDownload: true });
  await connectFiles(page);
  const size = 2 * chunkSize + 10;
  const payload = Buffer.alloc(size);
  for (let index = 0; index < size; index++) payload[index] = (index * 7 + 3) & 0xff;
  fixture.downloadContents.set('/root/README.md', payload);
  fixture.downloadMtimes.set('/root/README.md', 1_790_100_000);

  await page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true }).click();
  await expect(page.locator('#file-download')).toBeEnabled();
  await page.locator('#file-download').click();
  await expect.poll(() => fixture.nativeDownloads.length).toBe(1);
  await expect(page.locator('#file-manager-progress-label')).toContainText('已中断', { timeout: 8_000 });

  await page.locator('#file-manager-progress-cancel').click();
  await expect.poll(() => fixture.calls.some((call) =>
    call.type === 'sftp_download_cancel')).toBe(true);
  await expect(page.locator('#file-manager-progress')).toBeHidden({ timeout: 8_000 });
  const record = await page.evaluate(() => (window as any).__downloadMock.records[0] as {
    closed: boolean; aborted: boolean; removed: boolean;
  });
  expect(record.aborted).toBe(true);
  expect(record.removed).toBe(true);
});
