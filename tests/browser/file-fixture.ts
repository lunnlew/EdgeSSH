import { expect, type Page, type Route, type WebSocketRoute } from '@playwright/test';
import { zipArchiveChunks, zipArchiveSize, type ZipStreamEntry } from '../../src/backend/zip-stream.ts';
import { downloadContentDisposition } from '../../src/backend/download-response.ts';

const fingerprint = `SHA256:${'A'.repeat(43)}`;
const host = (id: string, name: string, address: string) => ({
  id, name, host: address, port: 22, username: 'root', group: '测试主机',
  authMethod: 'password', initialCommand: 'echo should-not-run-in-files',
  termType: 'xterm-256color', encoding: 'utf-8', fingerprint,
  location: null, system: null, hasCredential: true, updatedAt: Date.now(),
});
const entry = (name: string, type = 'file', size = 12) => ({
  name, type, size, mtime: 1_790_100_000, permissions: type === 'directory' ? '0755' : '0644',
  permissionsRaw: type === 'directory' ? 0o040755 : 0o100644, owner: 'root', group: 'root',
});

// 只在测试浏览器内模拟 API/协议，不访问真实主机、不增加生产认证绕过。
export async function fileFixture(page: Page, options: { firstSeen?: boolean; credentialError?: boolean; noHosts?: boolean; holdUpload?: boolean; omitUploadMtime?: boolean; saveError?: boolean; readError?: boolean; uploadWindow?: number; holdUploadAcks?: boolean; discardUploadBody?: boolean; holdDownload?: boolean; queueDownloads?: boolean; processAttach?: boolean; fsAccess?: boolean; resumeDownload?: boolean } = {}) {
  const hosts = options.noHosts ? [] : [host('alpha', 'Tokyo production', '192.0.2.10'), host('beta', 'Singapore backup', '192.0.2.20')];
  const directories = new Map([
    ['/', [entry('root', 'directory')]],
    ['/root', [entry('backups', 'directory'), entry('deploy', 'directory'), entry('README.md'), entry('nginx.conf', 'file', 2480)]],
    ['/root/backups', []],
    ['/root/deploy', [entry('app.conf', 'file', 64), entry('releases', 'directory')]],
    ['/root/deploy/releases', [entry('v1.log', 'file', 128)]],
  ]);
  const calls: Array<Record<string, any>> = [];
  const sshSockets: WebSocketRoute[] = [];
  const sftpSockets: WebSocketRoute[] = [];
  const processSockets: WebSocketRoute[] = [];
  const nativeDownloads: Array<{ kind: string; path: string; requestId: string; range: string | null; offset: string | null; expectedSize: string | null; expectedMtime: string | null }> = [];
  const pendingDownloads = new Map<string, { cancel: () => void; release: () => void }>();
  const downloadAttempts = new Map<string, number>();
  const streamingRequests = new Set<string>();
  // 默认屏蔽 File System Access API，保证既有原生下载用例走 iframe 回退路径；
  // 需要断点续传的用例显式开启 fsAccess，用可检查的假句柄捕获写入字节。
  await page.addInitScript(({ fsAccess }) => {
    const windowAny = window as unknown as Record<string, unknown>;
    if (!fsAccess) {
      windowAny.showSaveFilePicker = undefined;
      return;
    }
    const records: Array<Record<string, unknown>> = [];
    (windowAny as unknown as { __downloadMock: { records: Array<Record<string, unknown>> } }).__downloadMock = { records };
    windowAny.showSaveFilePicker = async (options: { suggestedName?: string } = {}) => {
      const record: Record<string, unknown> = { suggestedName: options.suggestedName, writes: [], aborted: false, closed: false, removed: false };
      const writes = record.writes as Uint8Array[];
      const writable = {
        writes,
        async write(data: Uint8Array) { writes.push(new Uint8Array(data)); },
        async close() { record.closed = true; },
        async abort() { record.aborted = true; },
        async truncate() { writes.length = 0; },
      };
      const handle = {
        writable,
        async createWritable() { return writable; },
        async remove() { record.removed = true; },
      };
      record.writable = writable;
      record.handle = handle;
      records.push(record);
      return handle;
    };
  }, { fsAccess: options.fsAccess === true });
  type QueuedDownloadEntry = {
    route: Route; requestId: string; kind: string; filename: string; size: number; mtime: number | null; data: Buffer;
  };
  let activeQueuedDownload: QueuedDownloadEntry | null = null;
  const waitingQueuedDownloads: QueuedDownloadEntry[] = [];
  const announceWaitingDownloads = (): void => {
    waitingQueuedDownloads.forEach((entry, index) => {
      sendDownloadMessage({
        type: 'sftp_download_queued', requestId: entry.requestId,
        position: index + 1, queueLength: waitingQueuedDownloads.length,
      });
    });
  };
  const promoteQueuedDownload = (): void => {
    const next = waitingQueuedDownloads.shift();
    if (!next) return;
    sendDownloadMessage({ type: 'sftp_download_active', requestId: next.requestId });
    announceWaitingDownloads();
    void runQueuedDownload(next);
  };
  const runQueuedDownload = async (entry: QueuedDownloadEntry): Promise<void> => {
    sendDownloadMessage({
      type: 'sftp_download_start', requestId: entry.requestId, filename: entry.filename, offset: 0, size: entry.size,
      ...(entry.mtime === null ? {} : { mtime: entry.mtime }),
    });
    const headers = { ...downloadHeaders(entry.filename, entry.kind === 'folder'), 'Content-Length': String(entry.size) };
    if (!options.holdDownload) {
      await entry.route.fulfill({ status: 200, headers, body: entry.data }).catch(() => undefined);
      sendDownloadMessage({ type: 'sftp_download_progress', requestId: entry.requestId, loaded: entry.size, total: entry.size });
      sendDownloadMessage({ type: 'sftp_download_done', requestId: entry.requestId, filename: entry.filename, size: entry.size });
      if (activeQueuedDownload === entry) activeQueuedDownload = null;
      promoteQueuedDownload();
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (cancelled: boolean): void => {
        if (settled) return;
        settled = true;
        pendingDownloads.delete(entry.requestId);
        const settle = (): void => {
          if (activeQueuedDownload === entry) activeQueuedDownload = null;
          promoteQueuedDownload();
          resolve();
        };
        if (cancelled) {
          sendDownloadMessage({ type: 'sftp_download_cancelled', requestId: entry.requestId });
          entry.route.abort().catch(() => undefined).finally(settle);
        } else {
          entry.route.fulfill({ status: 200, headers, body: entry.data }).then(() => {
            sendDownloadMessage({ type: 'sftp_download_progress', requestId: entry.requestId, loaded: entry.size, total: entry.size });
            sendDownloadMessage({ type: 'sftp_download_done', requestId: entry.requestId, filename: entry.filename, size: entry.size });
          }).catch(() => undefined).finally(settle);
        }
      };
      pendingDownloads.set(entry.requestId, { cancel: () => finish(true), release: () => finish(false) });
    });
  };
  const uploadedFiles = new Map<string, Buffer>();
  const downloadContents = new Map<string, Buffer>();
  const downloadMtimes = new Map<string, number>();
  let upload: { requestId: string; path: string; size: number; uploadId?: string; overwrite?: boolean; resume?: boolean } | undefined;
  const uploaded: Buffer[] = [];
  const uploadStats = { bytes: 0, chunks: 0, maxChunk: 0 };
  // 在线编辑器读取/保存的远端文本文件；mtime 用于冲突校验，测试可直接改它模拟他人修改。
  const textFiles = new Map([
    ['/root/README.md', { content: '# Edge SSH\n\n<script>window.__xss = 1</script>\n\n[bad](javascript:alert(1))\n', mtime: 1_790_100_000 }],
    ['/root/nginx.conf', { content: 'server {\n  listen 80;\n}\n', mtime: 1_790_100_000 }],
  ]);
  const sendDownloadMessage = (message: Record<string, unknown>) => {
    sftpSockets.at(-1)?.send(JSON.stringify(message));
  };
  const downloadHeaders = (filename: string, zip: boolean): Record<string, string> => ({
    'Content-Type': zip ? 'application/zip' : 'application/octet-stream',
    'Content-Disposition': downloadContentDisposition(filename),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  async function handleNativeDownload(route: Route): Promise<void> {
    const url = new URL(route.request().url());
    const kind = url.searchParams.get('kind') ?? '';
    const path = url.searchParams.get('path') ?? '';
    const requestId = url.searchParams.get('requestId') ?? '';
    const requestHeaders = route.request().headers();
    nativeDownloads.push({
      kind, path, requestId,
      range: requestHeaders.range ?? requestHeaders.Range ?? null,
      offset: url.searchParams.get('offset'),
      expectedSize: url.searchParams.get('expectedSize'),
      expectedMtime: url.searchParams.get('expectedMtime'),
    });
    const slash = path.lastIndexOf('/');
    const parent = slash >= 0 ? path.slice(0, slash) || '/' : '/';
    const name = path.slice(slash + 1);
    let data: Buffer;
    let filename: string;
    let size: number;
    let mtime: number | null = null;
    if (kind === 'folder') {
      const rootPath = path.replace(/\/+$/, '') || '/';
      if (!directories.has(rootPath)) {
        sendDownloadMessage({ type: 'sftp_error', requestId, operation: 'download', message: 'No such folder' });
        return route.fulfill({ status: 404, json: { error: 'No such folder' } });
      }
      const zipDirectories: string[] = [];
      const zipFiles: Array<{ relative: string; remotePath: string; size: number; mtime: number; content: Buffer }> = [];
      const walk = (directoryPath: string, relative: string): void => {
        for (const child of directories.get(directoryPath) ?? []) {
          const childRelative = relative ? `${relative}/${child.name}` : child.name;
          const childPath = directoryPath === '/' ? `/${child.name}` : `${directoryPath}/${child.name}`;
          if (child.type === 'directory') {
            zipDirectories.push(childRelative);
            walk(childPath, childRelative);
          } else if (child.type === 'file') {
            const content = downloadContents.get(childPath) ?? Buffer.from('hello files\n');
            zipFiles.push({
              relative: childRelative, remotePath: childPath, size: content.length,
              mtime: downloadMtimes.get(childPath) ?? Number(child.mtime ?? 1_790_100_000), content,
            });
          }
        }
      };
      walk(rootPath, '');
      zipDirectories.sort((left, right) => {
        const depth = left.split('/').length - right.split('/').length;
        return depth || (left < right ? -1 : left > right ? 1 : 0);
      });
      zipFiles.sort((left, right) => (left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0));
      const entries: ZipStreamEntry[] = [
        { name: `${name}/`, directory: true, size: 0 },
        ...zipDirectories.map((relative): ZipStreamEntry => ({ name: `${name}/${relative}/`, directory: true, size: 0 })),
        ...zipFiles.map((file): ZipStreamEntry => ({
          name: `${name}/${file.relative}`, mtime: file.mtime, size: file.size,
          open: async function* () { yield file.content; },
        })),
      ];
      const parts: Uint8Array[] = [];
      for await (const chunk of zipArchiveChunks(entries)) parts.push(chunk);
      data = Buffer.concat(parts.map((part) => Buffer.from(part)));
      filename = `${name}.zip`;
      size = zipArchiveSize(entries);
      if (data.length !== size) throw new Error('ZIP size preview mismatch');
      mtime = null;
    } else {
      data = downloadContents.get(path) ?? Buffer.from('hello files\n');
      filename = name;
      size = data.length;
      mtime = downloadMtimes.get(path) ?? 1_790_100_000;
    }
    if (options.fsAccess && options.resumeDownload && kind === 'file') {
      const attempts = downloadAttempts.get(path) ?? 0;
      downloadAttempts.set(path, attempts + 1);
      if (attempts === 0) {
        // 首次请求只交付前半段：浏览器写入后流提前结束，进入「已中断，等待续传」。
        const partial = Math.max(1, Math.floor(size / 2));
        streamingRequests.add(requestId);
        sendDownloadMessage({ type: 'sftp_download_start', requestId, filename, offset: 0, size, ...(mtime === null ? {} : { mtime }) });
        await route.fulfill({
          status: 200,
          headers: { ...downloadHeaders(filename, false), 'Content-Length': String(partial) },
          body: data.subarray(0, partial),
        });
        sendDownloadMessage({ type: 'sftp_download_progress', requestId, loaded: partial, total: size });
        return;
      }
      // 续传请求：按 Range 头 / offset 查询参数交付剩余字节，并校验 expected 参数。
      const requestHeaders = route.request().headers();
      const rangeHeader = requestHeaders.range ?? requestHeaders.Range ?? null;
      const offsetQuery = url.searchParams.get('offset');
      let start = 0;
      if (rangeHeader) {
        const match = /^bytes=(\d+)-/i.exec(rangeHeader);
        if (match) start = Number(match[1]);
      } else if (offsetQuery !== null) {
        start = Number(offsetQuery);
      }
      const expectedSize = url.searchParams.get('expectedSize');
      const expectedMtime = url.searchParams.get('expectedMtime');
      if ((expectedSize !== null && Number(expectedSize) !== size)
        || (expectedMtime !== null && Number(expectedMtime) !== mtime)) {
        sendDownloadMessage({
          type: 'sftp_error', requestId, operation: 'download', conflict: true,
          message: 'The remote file size changed since the download started',
        });
        return route.fulfill({ status: 409, json: { error: 'The remote file changed since the download started' } });
      }
      const remaining = data.subarray(start);
      sendDownloadMessage({ type: 'sftp_download_start', requestId, filename, offset: start, size, ...(mtime === null ? {} : { mtime }) });
      await route.fulfill({
        status: 206,
        headers: {
          ...downloadHeaders(filename, false),
          'Content-Range': `bytes ${start}-${size - 1}/${size}`,
          'Content-Length': String(remaining.length),
        },
        body: remaining,
      });
      sendDownloadMessage({ type: 'sftp_download_progress', requestId, loaded: size, total: size });
      sendDownloadMessage({ type: 'sftp_download_done', requestId, filename, size });
      return;
    }
    if (options.queueDownloads) {
      const entry: QueuedDownloadEntry = {
        route, requestId, kind, filename, size, mtime, data,
      };
      if (activeQueuedDownload) {
        waitingQueuedDownloads.push(entry);
        announceWaitingDownloads();
        return;
      }
      activeQueuedDownload = entry;
      await runQueuedDownload(entry);
      return;
    }
    sendDownloadMessage({
      type: 'sftp_download_start', requestId, filename, offset: 0, size,
      ...(mtime === null ? {} : { mtime }),
    });
    if (options.holdDownload) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (cancelled: boolean): void => {
          if (settled) return;
          settled = true;
          pendingDownloads.delete(requestId);
          if (cancelled) {
            sendDownloadMessage({ type: 'sftp_download_cancelled', requestId });
            route.abort().catch(() => undefined).finally(resolve);
          } else {
            route.fulfill({
              status: 200,
              headers: { ...downloadHeaders(filename, kind === 'folder'), 'Content-Length': String(size) },
              body: data,
            }).then(() => {
              sendDownloadMessage({ type: 'sftp_download_progress', requestId, loaded: size, total: size });
              sendDownloadMessage({ type: 'sftp_download_done', requestId, filename, size });
            }).catch(() => undefined).finally(resolve);
          }
        };
        pendingDownloads.set(requestId, { cancel: () => finish(true), release: () => finish(false) });
      });
      return;
    }
    await route.fulfill({
      status: 200,
      headers: { ...downloadHeaders(filename, kind === 'folder'), 'Content-Length': String(size) },
      body: data,
    });
    sendDownloadMessage({ type: 'sftp_download_progress', requestId, loaded: size, total: size });
    sendDownloadMessage({ type: 'sftp_download_done', requestId, filename, size });
  }
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/sftp-download') return handleNativeDownload(route);
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/session') return route.fulfill({ json: { ticket: 'test-ticket', sessionId: crypto.randomUUID() } });
    if (path.endsWith('/credentials')) {
      return route.fulfill(options.credentialError
        ? { status: 500, json: { error: '读取凭据失败，请重试。' } }
        : { json: { password: 'test-only-password' } });
    }
    if (path === '/api/hosts') return route.fulfill({ json: { hosts } });
    if (path === '/api/hosts/status' && route.request().method() === 'POST') return route.fulfill({ json: { results: {} } });
    if (path === '/api/folder-exports') return route.fulfill({ json: { exports: [] } });
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    return route.fulfill({ json: { host: hosts.find((item) => path.includes(item.id)) ?? hosts[0] } });
  });
  await page.routeWebSocket('**/api/ssh?*', (ws) => {
    sshSockets.push(ws);
    const ready = () => {
      ws.send(JSON.stringify({ type: 'ready' }));
      ws.send(JSON.stringify({ type: 'sftp_attach', url: '/api/sftp?session=test&token=test' }));
      if (options.processAttach) ws.send(JSON.stringify({ type: 'process_attach', url: '/api/processes?session=test&token=test' }));
    };
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') { calls.push({ type: 'terminal-input', data: raw.toString() }); return; }
      const message = JSON.parse(raw);
      calls.push(message);
      if (message.type === 'connect') {
        if (options.firstSeen) {
          // 返回变化指纹，确保仍需真实 UI 确认，而不是由测试直接放行。
          ws.send(JSON.stringify({ type: 'host_key', fingerprint: `SHA256:${'B'.repeat(43)}`, expectedFingerprint: fingerprint, keyType: 'ssh-ed25519', trusted: false }));
        } else ready();
      }
      if (message.type === 'host_key_decision' && message.accept) ready();
    });
  });
  if (options.processAttach) {
    await page.routeWebSocket('**/api/processes?*', (ws) => {
      processSockets.push(ws);
      const send = (data: object) => ws.send(JSON.stringify(data));
      send({ type: 'process_ready' });
      ws.onMessage((raw) => {
        if (typeof raw !== 'string') return;
        const message = JSON.parse(raw);
        calls.push(message);
        if (message.type === 'process_start') {
          send({
            type: 'process_snapshot',
            timestamp: 1_790_100_000_000,
            metrics: {
              cpuPercent: 12.5,
              loadAverage: [0.1, 0.2, 0.3],
              memory: { usedBytes: 256 * 1024 * 1024, totalBytes: 1024 * 1024 * 1024, percent: 25 },
              swap: { usedBytes: 0, totalBytes: 512 * 1024 * 1024, percent: 0 },
              network: null,
            },
            processes: [
              { pid: 4242, user: 'root', memoryBytes: 64 * 1024 * 1024, memoryPercent: 6.25, cpuPercent: 4.5, state: 'R', time: '0:01', command: 'node demo-service --port 8080' },
            ],
          });
        }
      });
    });
  }
  await page.routeWebSocket('**/api/sftp?*', (ws) => {
    sftpSockets.push(ws);
    const send = (data: object) => ws.send(JSON.stringify(data));
    const parent = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
    const name = (path: string) => path.slice(path.lastIndexOf('/') + 1);
    const ensureDirectory = (path: string) => {
      if (directories.has(path)) return;
      const upper = parent(path);
      ensureDirectory(upper);
      const dirName = name(path);
      const list = directories.get(upper)!;
      if (!list.some((item) => item.name === dirName)) list.push(entry(dirName, 'directory'));
      directories.set(path, []);
    };
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') {
        uploadStats.bytes += raw.length;
        uploadStats.chunks++;
        uploadStats.maxChunk = Math.max(uploadStats.maxChunk, raw.length);
        if (!options.discardUploadBody) uploaded.push(Buffer.from(raw));
        if (!options.holdUploadAcks) send({ type: 'sftp_upload_progress', requestId: upload!.requestId, loaded: uploadStats.bytes });
        return;
      }
      const message = JSON.parse(raw);
      calls.push(message);
      const { type, requestId, path } = message;
      if (type === 'sftp_init') send({ type: 'sftp_ready', cwd: '/root', version: 3 });
      if (type === 'sftp_list') {
        if (path === '/forbidden') send({ type: 'sftp_error', requestId, message: 'Permission denied' });
        else send({ type: 'sftp_list_result', requestId, path, entries: directories.get(path) ?? [] });
      }
      if (type === 'sftp_mkdir') {
        const directory = parent(path);
        const dirName = name(path);
        if (!directories.get(directory)!.some((item) => item.name === dirName)) {
          directories.get(directory)!.push(entry(dirName, 'directory'));
        }
        if (!directories.has(path)) directories.set(path, []);
      }
      if (type === 'sftp_mkdirp') {
        if (message.path === '/forbidden') send({ type: 'sftp_error', requestId, message: 'Permission denied' });
        else ensureDirectory(path);
      }
      if (type === 'sftp_chmod') {
        const target = directories.get(parent(path))?.find((item) => item.name === name(path));
        if (!target) send({ type: 'sftp_error', requestId, operation: 'chmod', message: 'No such file' });
        else {
          target.permissionsRaw = (Number(target.permissionsRaw ?? (target.type === 'directory' ? 0o040755 : 0o100644)) & ~0o7777) | Number(message.mode);
          target.permissions = (Number(message.mode) & 0o7777).toString(8).padStart(4, '0');
        }
      }
      if (type === 'sftp_rename') {
        directories.get(parent(message.oldPath))!.find((item) => item.name === name(message.oldPath))!.name = name(message.newPath);
      }
      if (type === 'sftp_delete' || type === 'sftp_rmdir') {
        directories.set(parent(path), directories.get(parent(path))!.filter((item) => item.name !== name(path)));
      }
      if (type === 'sftp_rmtree') {
        const removeTree = (target: string) => {
          for (const child of directories.get(target) ?? []) {
            if (child.type === 'directory') removeTree(`${target === '/' ? '' : target}/${child.name}`);
          }
          directories.delete(target);
        };
        removeTree(path);
        directories.set(parent(path), (directories.get(parent(path)) ?? []).filter((item) => item.name !== name(path)));
      }
      if (['sftp_mkdir', 'sftp_rename', 'sftp_delete', 'sftp_rmdir', 'sftp_rmtree', 'sftp_mkdirp', 'sftp_chmod'].includes(type)) {
        send({ type: `${type}_result`, requestId });
      }
      if (type === 'sftp_read_text') {
        const file = textFiles.get(path);
        if (!file) send({ type: 'sftp_error', requestId, operation: 'read', message: 'No such file' });
        else {
          const bytes = Buffer.from(file.content);
          send({ type: 'sftp_read_text_start', requestId, path });
          for (let offset = 0; offset < bytes.length; offset += 64 * 1024) ws.send(bytes.subarray(offset, offset + 64 * 1024));
          if (options.readError) { send({ type: 'sftp_error', requestId, operation: 'read', message: 'Read interrupted' }); return; }
          send({ type: 'sftp_read_text_result', requestId, path, size: bytes.length, mtime: file.mtime });
        }
      }
      if (type === 'sftp_upload_start') {
        if (options.saveError) { send({ type: 'sftp_error', requestId, operation: 'upload', message: 'Permission denied' }); return; }
        const target = textFiles.get(path);
        if (typeof message.expectedMtime === 'number' && (!target || target.mtime !== message.expectedMtime)) {
          send({ type: 'sftp_error', requestId, operation: 'upload', conflict: true, message: 'The remote file changed since it was opened' });
          return;
        }
        if (message.overwrite !== true && directories.get(parent(path))?.some((item) => item.name === name(path))) {
          send({ type: 'sftp_error', requestId, operation: 'upload', conflict: true, message: 'The destination file already exists' });
          return;
        }
        const resuming = message.resume === true && upload !== undefined
          && upload.requestId === requestId && upload.path === path && upload.size === message.size;
        if (resuming) upload = { ...upload, ...message };
        else {
          upload = message;
          uploaded.length = 0;
          Object.assign(uploadStats, { bytes: 0, chunks: 0, maxChunk: 0 });
        }
        if (!options.holdUpload) {
          send({
            type: 'sftp_upload_ready', requestId, maxInFlightChunks: options.uploadWindow,
            offset: resuming ? uploadStats.bytes : 0,
          });
        }
      }
      if (type === 'sftp_upload_cancel') send({ type: 'sftp_upload_cancelled', requestId });
      if (type === 'sftp_upload_end') {
        const directory = parent(upload!.path);
        ensureDirectory(directory);
        const list = directories.get(directory)!;
        const existing = list.find((item) => item.name === name(upload!.path));
        if (existing) existing.size = upload!.size;
        else list.push(entry(name(upload!.path), 'file', upload!.size));
        uploadedFiles.set(upload!.path, Buffer.concat(uploaded));
        const target = textFiles.get(upload!.path);
        if (target) {
          target.content = Buffer.concat(uploaded).toString('utf8');
          target.mtime += 1;
        }
        // omitUploadMtime 模拟后端 finishUpload 的 stat 失败：结果里没有 mtime。
        send({
          type: 'sftp_upload_complete', requestId, size: upload!.size,
          ...(options.omitUploadMtime ? {} : { mtime: target?.mtime }),
        });
      }
      if (type === 'sftp_download_cancel') {
        if (streamingRequests.delete(requestId)) {
          sendDownloadMessage({ type: 'sftp_download_cancelled', requestId });
          return;
        }
        const activeCancel = pendingDownloads.get(requestId);
        if (activeCancel) activeCancel.cancel();
        else {
          const index = waitingQueuedDownloads.findIndex((entry) => entry.requestId === requestId);
          if (index >= 0) {
            const [entry] = waitingQueuedDownloads.splice(index, 1);
            sendDownloadMessage({ type: 'sftp_download_cancelled', requestId });
            void entry.route.fulfill({ status: 400, json: { error: 'Download cancelled' } }).catch(() => undefined);
            announceWaitingDownloads();
          }
        }
      }
    });
  });
  await page.goto('/');
  // 等待 /api/auth/me 完成后再点击侧栏，避免认证前的导航被路由守卫忽略。
  await expect(page.locator('#account-action')).toHaveAttribute('href', '/api/auth/logout');
  await page.locator('#rail-files').click();
  return {
    hosts, calls, sshSockets, sftpSockets, processSockets, nativeDownloads, pendingDownloads, uploaded, uploadedFiles, uploadStats,
    directories, textFiles, downloadContents, downloadMtimes,
  };
}

export async function connectFiles(page: Page, id = 'alpha') {
  await page.locator('#files-host').selectOption(id);
  await page.locator('#files-connect').click();
}
