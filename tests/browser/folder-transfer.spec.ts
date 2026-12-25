import { test, expect, type Page } from '@playwright/test';
import { connectFiles, fileFixture } from './file-fixture';

async function chooseFolder(page: Page, entries: Array<{ name: string; relative: string; content?: string; size?: number }>) {
  await page.evaluate((items) => {
    const files = items.map((item) => {
      const file = new File([item.content ?? ''], item.name, { type: 'application/octet-stream' });
      if (item.size !== undefined) Object.defineProperty(file, 'size', { value: item.size });
      Object.defineProperty(file, 'webkitRelativePath', { value: item.relative });
      return file;
    });
    const input = document.querySelector<HTMLInputElement>('#file-upload-folder-input')!;
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new Event('change'));
  }, entries);
}

interface ParsedZipEntry {
  name: string;
  data: Buffer;
  flags: number;
  method: number;
  crc: number;
  directory: boolean;
}

function parseZip(buf: Buffer): ParsedZipEntry[] {
  const entries: ParsedZipEntry[] = [];
  let offset = 0;
  while (offset + 4 <= buf.length) {
    const signature = buf.readUInt32LE(offset);
    if (signature === 0x02014b50) break;
    expect(signature).toBe(0x04034b50);
    const flags = buf.readUInt16LE(offset + 6);
    const method = buf.readUInt16LE(offset + 8);
    const crc = buf.readUInt32LE(offset + 14);
    const compressed = buf.readUInt32LE(offset + 18);
    const uncompressed = buf.readUInt32LE(offset + 22);
    const nameLength = buf.readUInt16LE(offset + 26);
    const extraLength = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const dataStart = offset + 30 + nameLength + extraLength;
    const data = buf.subarray(dataStart, dataStart + compressed);
    entries.push({ name, data, flags, method, crc, directory: name.endsWith('/') });
    expect(compressed).toBe(uncompressed);
    offset = dataStart + compressed;
  }
  // End of central directory follows the entries; check basic structure.
  const endOffset = buf.length - 22;
  expect(buf.readUInt32LE(endOffset)).toBe(0x06054b50);
  expect(buf.readUInt16LE(endOffset + 10)).toBe(entries.length);
  return entries;
}

test('网页上传目录保留层级、创建远端目录并在结束后刷新列表', async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page);
  await connectFiles(page);
  await expect(page.locator('#file-upload-folder')).toBeEnabled();
  await chooseFolder(page, [
    { name: 'a.txt', relative: 'folder/a.txt', content: 'alpha' },
    { name: 'b.txt', relative: 'folder/sub/b.txt', content: 'beta' },
  ]);
  await expect.poll(() => fixture.uploadedFiles.get('/root/folder/a.txt')?.toString()).toBe('alpha');
  await expect.poll(() => fixture.uploadedFiles.get('/root/folder/sub/b.txt')?.toString()).toBe('beta');
  const mkdirp = fixture.calls.filter((call) => call.type === 'sftp_mkdirp').map((call) => call.path);
  expect(mkdirp).toEqual(['/root/folder', '/root/folder/sub']);
  const starts = fixture.calls.filter((call) => call.type === 'sftp_upload_start');
  expect(starts.map((call) => [call.path, call.overwrite])).toEqual([
    ['/root/folder/a.txt', false],
    ['/root/folder/sub/b.txt', false],
  ]);
  expect(fixture.calls.filter((call) => call.type === 'sftp_upload_end')).toHaveLength(2);
  expect(fixture.directories.get('/root')!.some((item) => item.name === 'folder' && item.type === 'directory')).toBe(true);
  await expect(page.locator('#file-manager-progress')).toBeHidden();
  await expect(page.locator('#file-manager-status')).toContainText('已上传目录 folder（2 个文件）');
  await expect(page.locator('.files-list')).toContainText('folder');
});

test('网页上传目录默认拒绝覆盖，确认后覆盖同名文件，取消则保留远端旧内容', async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page);
  const base = fixture.directories.get('/root')![2];
  fixture.directories.get('/root')!.push({ ...base, name: 'folder', type: 'directory', size: 0 });
  fixture.directories.set('/root/folder', [
    { ...base, name: 'a.txt', type: 'file', size: 3 },
    { ...base, name: 'b.txt', type: 'file', size: 3 },
  ]);
  await connectFiles(page);
  await expect(page.locator('#file-upload-folder')).toBeEnabled();

  const dialogs: string[] = [];
  const accepted = new Promise<void>((resolve) => {
    page.once('dialog', async (dialog) => {
      dialogs.push(dialog.message());
      await dialog.accept();
      resolve();
    });
  });
  await chooseFolder(page, [
    { name: 'a.txt', relative: 'folder/a.txt', content: 'newa' },
    { name: 'b.txt', relative: 'folder/b.txt', content: 'newb' },
  ]);
  await accepted;
  await expect.poll(() => fixture.uploadedFiles.get('/root/folder/a.txt')?.toString()).toBe('newa');
  await expect.poll(() => fixture.uploadedFiles.get('/root/folder/b.txt')?.toString()).toBe('newb');
  expect(dialogs).toHaveLength(1);
  expect(dialogs[0]).toContain('同名文件');
  const starts = fixture.calls.filter((call) => call.type === 'sftp_upload_start');
  expect(starts.map((call) => [call.path, call.overwrite])).toEqual([
    ['/root/folder/a.txt', false],
    ['/root/folder/a.txt', true],
    ['/root/folder/b.txt', true],
  ]);
  await expect(page.locator('#file-manager-status')).toContainText('已上传目录 folder');

  fixture.uploadedFiles.clear();
  const before = fixture.calls.filter((call) => call.type === 'sftp_upload_start').length;
  const dismissed = new Promise<void>((resolve) => {
    page.once('dialog', async (dialog) => {
      await dialog.dismiss();
      resolve();
    });
  });
  await chooseFolder(page, [
    { name: 'a.txt', relative: 'folder/a.txt', content: 'third' },
    { name: 'b.txt', relative: 'folder/b.txt', content: 'fourth' },
  ]);
  await dismissed;
  await expect(page.locator('#file-manager-progress')).toBeHidden();
  await expect(page.locator('#file-manager-status')).toContainText('已取消上传目录 folder');
  expect(fixture.uploadedFiles.size).toBe(0);
  expect(fixture.calls.filter((call) => call.type === 'sftp_upload_start')).toHaveLength(before + 1);
});

test('网页上传目录在本地校验层级和总大小限制，不发起远端请求', async ({ page }) => {
  test.setTimeout(15_000);
  const fixture = await fileFixture(page);
  await connectFiles(page);
  await expect(page.locator('#file-upload-folder')).toBeEnabled();
  const before = fixture.calls.length;
  const deep = `folder/${'d/'.repeat(65)}x.txt`;
  await chooseFolder(page, [{ name: 'x.txt', relative: deep, content: 'x' }]);
  await expect(page.locator('#file-manager-error')).toContainText('64 层');
  expect(fixture.calls.slice(before).some((call) => call.type === 'sftp_mkdirp' || call.type === 'sftp_upload_start')).toBe(false);
  await chooseFolder(page, [{ name: 'huge.bin', relative: 'big/huge.bin', size: 2 * 1024 * 1024 * 1024 + 1 }]);
  await expect(page.locator('#file-manager-error')).toContainText('2 GiB');
  expect(fixture.calls.slice(before).some((call) => call.type === 'sftp_upload_start')).toBe(false);
  await chooseFolder(page, [
    { name: 'a.bin', relative: 'big/a.bin', size: 1200 * 1024 * 1024 },
    { name: 'b.bin', relative: 'big/b.bin', size: 1200 * 1024 * 1024 },
  ]);
  await expect(page.locator('#file-manager-error')).toContainText('目录上传总大小不能超过 2 GiB');
  expect(fixture.calls.slice(before).some((call) => call.type === 'sftp_upload_start')).toBe(false);
});

test('网页下载目录打包为 ZIP，保留空目录并跳过符号链接', async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page);
  const base = fixture.directories.get('/root')![2];
  const appContent = Buffer.alloc(64, 0x61);
  const logContent = Buffer.alloc(128, 0x62);
  fixture.directories.get('/root')!.push({ ...base, name: 'deploy-dir', type: 'directory', size: 0 });
  fixture.directories.set('/root/deploy-dir', [
    { ...base, name: 'app.conf', type: 'file', size: appContent.length },
    { ...base, name: 'empty', type: 'directory', size: 0 },
    { ...base, name: 'link', type: 'symlink', size: 0 },
    { ...base, name: 'releases', type: 'directory', size: 0 },
  ]);
  fixture.directories.set('/root/deploy-dir/empty', []);
  fixture.directories.set('/root/deploy-dir/releases', [
    { ...base, name: 'v1.log', type: 'file', size: logContent.length },
  ]);
  fixture.downloadContents.set('/root/deploy-dir/app.conf', appContent);
  fixture.downloadContents.set('/root/deploy-dir/releases/v1.log', logContent);
  fixture.downloadMtimes.set('/root/deploy-dir/app.conf', 1_790_100_000);
  fixture.downloadMtimes.set('/root/deploy-dir/releases/v1.log', 1_790_100_000);
  await connectFiles(page);
  await page.locator('.files-list').getByRole('treeitem', { name: 'deploy-dir', exact: true }).click();
  await expect(page.locator('#file-download')).toBeEnabled();
  await expect(page.locator('#file-download')).toHaveAttribute('aria-label', '下载目录（打包为 ZIP）');
  const downloading = page.waitForEvent('download');
  await page.locator('#file-download').click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('deploy-dir.zip');
  const archive = await download.path();
  const entries = parseZip(await (await import('node:fs/promises')).readFile(archive));
  expect(entries.map((entry) => entry.name)).toEqual([
    'deploy-dir/',
    'deploy-dir/empty/',
    'deploy-dir/releases/',
    'deploy-dir/app.conf',
    'deploy-dir/releases/v1.log',
  ]);
  for (const entry of entries) {
    expect(entry.flags & 0x0800).toBe(0x0800);
    expect(entry.method).toBe(0);
  }
  expect(entries[0].directory).toBe(true);
  expect(entries[1].directory).toBe(true);
  expect(entries[2].directory).toBe(true);
  expect(entries[3].data.equals(appContent)).toBe(true);
  expect(entries[4].data.equals(logContent)).toBe(true);
  const requests = fixture.downloaded.map((request) => [request.path, request.expectedSize, request.expectedMtime]);
  expect(requests).toEqual([
    ['/root/deploy-dir/app.conf', 64, 1_790_100_000],
    ['/root/deploy-dir/releases/v1.log', 128, 1_790_100_000],
  ]);
  await expect(page.locator('#file-manager-status')).toContainText('已下载目录 deploy-dir');
  await expect(page.locator('#file-manager-progress')).toBeHidden();
});

test('网页目录下载中途断线后自动重连续传当前文件并完成 ZIP', async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page, { dropDownloadAt: 0 });
  const base = fixture.directories.get('/root')![2];
  const content = Buffer.alloc(150_000);
  for (let index = 0; index < content.length; index++) content[index] = index % 251;
  fixture.directories.get('/root')!.push({ ...base, name: 'big-dir', type: 'directory', size: 0 });
  fixture.directories.set('/root/big-dir', [{ ...base, name: 'chunk.bin', type: 'file', size: content.length }]);
  fixture.downloadContents.set('/root/big-dir/chunk.bin', content);
  fixture.downloadMtimes.set('/root/big-dir/chunk.bin', 1_790_100_000);
  await connectFiles(page);
  await page.locator('.files-list').getByRole('treeitem', { name: 'big-dir', exact: true }).click();
  const downloading = page.waitForEvent('download');
  await page.locator('#file-download').click();
  await expect.poll(() => fixture.sftpSockets.length, { timeout: 10_000 }).toBe(2);
  const download = await downloading;
  const entries = parseZip(await (await import('node:fs/promises')).readFile(await download.path()));
  expect(entries.map((entry) => entry.name)).toEqual(['big-dir/', 'big-dir/chunk.bin']);
  expect(entries[1].data.equals(content)).toBe(true);
  const requests = fixture.downloaded.map((request) => [request.path, request.offset]);
  expect(requests).toEqual([
    ['/root/big-dir/chunk.bin', 0],
    ['/root/big-dir/chunk.bin', 75_000],
  ]);
  expect(fixture.downloaded[1].expectedSize).toBe(content.length);
  expect(fixture.downloaded[1].expectedMtime).toBe(1_790_100_000);
  await expect(page.locator('#file-manager-status')).toContainText('已下载目录 big-dir');
});

test('网页上传目录中途断线后续传当前文件并继续剩余文件', async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await fileFixture(page, { holdUploadAcks: true });
  await connectFiles(page);
  await expect(page.locator('#file-upload-folder')).toBeEnabled();
  await chooseFolder(page, [
    { name: 'a.txt', relative: 'resume-folder/a.txt', content: 'alpha' },
    { name: 'b.txt', relative: 'resume-folder/b.txt', content: 'beta' },
  ]);
  await expect.poll(() => fixture.calls.filter((call) => call.type === 'sftp_upload_start').length).toBe(1);
  const first = fixture.calls.find((call) => call.type === 'sftp_upload_start')!;
  expect(first.path).toBe('/root/resume-folder/a.txt');
  fixture.sftpSockets[0].send(JSON.stringify({ type: 'sftp_upload_progress', requestId: first.requestId, loaded: 5 }));
  await expect.poll(() => fixture.calls.filter((call) => call.type === 'sftp_upload_start').length).toBe(2);
  await expect.poll(() => fixture.uploadStats.chunks).toBe(1);
  const starts = fixture.calls.filter((call) => call.type === 'sftp_upload_start');
  expect(starts[1].path).toBe('/root/resume-folder/b.txt');
  expect(fixture.uploadStats.bytes).toBe(4);
  await fixture.sftpSockets[0].close({ code: 1011, reason: 'network drop' });
  await expect.poll(() => fixture.sftpSockets.length, { timeout: 10_000 }).toBe(2);
  await expect.poll(() => fixture.calls.filter((call) => call.type === 'sftp_upload_start').length).toBe(3);
  const resumed = fixture.calls.filter((call) => call.type === 'sftp_upload_start')[2];
  expect(resumed.path).toBe('/root/resume-folder/b.txt');
  expect(resumed.resume).toBe(true);
  expect(resumed.uploadId).toBe(starts[1].uploadId);
  await expect.poll(() => fixture.uploadedFiles.get('/root/resume-folder/b.txt')?.toString()).toBe('beta');
  expect(fixture.uploadedFiles.get('/root/resume-folder/a.txt')?.toString()).toBe('alpha');
  await expect(page.locator('#file-manager-progress')).toBeHidden();
  await expect(page.locator('#file-manager-status')).toContainText('已上传目录 resume-folder（2 个文件）');
});
