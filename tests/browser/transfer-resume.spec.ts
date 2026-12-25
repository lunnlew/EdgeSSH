import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { connectFiles, fileFixture } from './file-fixture';

const chunkSize = 64 * 1024;

test('上传中断后 SFTP 自动重连并从服务端已落盘偏移续传', async ({ page }) => {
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

test('下载中断后 SFTP 自动重连并按已收字节偏移续传，最终文件完整', async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page, { holdDownload: true });
  await connectFiles(page);
  await page.locator('.files-list').getByRole('treeitem', { name: 'README.md', exact: true }).click();
  await expect(page.locator('#file-download')).toBeEnabled();
  await page.locator('#file-download').click();
  await expect.poll(() => fixture.downloaded.length).toBe(1);
  const first = fixture.downloaded[0];
  expect(first.offset ?? 0).toBe(0);
  const content = 'hello files\n';
  const mtime = 1_790_100_000;
  fixture.sftpSockets[0].send(JSON.stringify({
    type: 'sftp_download_start', requestId: first.requestId, filename: 'README.md',
    size: content.length, offset: 0, mtime,
  }));
  await fixture.sftpSockets[0].send(Buffer.from(content.slice(0, 5)));
  fixture.sftpSockets[0].send(JSON.stringify({
    type: 'sftp_download_progress', requestId: first.requestId, loaded: 5, total: content.length,
  }));
  await fixture.sftpSockets[0].close({ code: 1011, reason: 'network drop' });

  await expect.poll(() => fixture.sftpSockets.length, { timeout: 10_000 }).toBe(2);
  await expect.poll(() => fixture.downloaded.length).toBe(2);
  const resumed = fixture.downloaded[1];
  expect(resumed.requestId).toBe(first.requestId);
  expect(resumed.offset).toBe(5);
  expect(resumed.expectedSize).toBe(content.length);
  expect(resumed.expectedMtime).toBe(mtime);

  fixture.sftpSockets[1].send(JSON.stringify({
    type: 'sftp_download_start', requestId: resumed.requestId, filename: 'README.md',
    size: content.length, offset: 5, mtime,
  }));
  await fixture.sftpSockets[1].send(Buffer.from(content.slice(5)));
  fixture.sftpSockets[1].send(JSON.stringify({
    type: 'sftp_download_progress', requestId: resumed.requestId, loaded: content.length, total: content.length,
  }));
  const downloading = page.waitForEvent('download');
  fixture.sftpSockets[1].send(JSON.stringify({
    type: 'sftp_download_done', requestId: resumed.requestId, filename: 'README.md', size: content.length,
  }));
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('README.md');
  expect(await readFile((await download.path())!, 'utf8')).toBe(content);
  await expect(page.locator('#file-manager-status')).toContainText('已下载 README.md');
  await expect(page.locator('#file-manager-progress')).toBeHidden();
});
