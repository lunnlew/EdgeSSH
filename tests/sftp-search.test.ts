import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: `
      export { SFTPHandler } from './src/backend/sftp-handler.ts';
      export { SftpDirectoryOperations, resolveSymlinkTarget, parseSymlinkTargetFromLongname } from './src/backend/sftp-directory-ops.ts';
      export { SFTPClient, SFTPStatusError, SFTP_PACKET_TYPES, SFTP_STATUS } from './src/ssh/sftp.ts';
      export { SFTPConflictError, SearchCancelledError, SearchTimeoutError } from './src/backend/sftp-errors.ts';
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  SFTPClient, SFTPHandler, SftpDirectoryOperations, resolveSymlinkTarget, parseSymlinkTargetFromLongname,
  SFTPStatusError, SFTP_PACKET_TYPES, SFTP_STATUS, SearchTimeoutError,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const frontendBundle = await build({
  stdin: {
    contents: `
      export { FileBrowserController } from './frontend/src/features/files/list-controller.ts';
      export { FileRequestTracker } from './frontend/src/features/files/request-tracker.ts';
      export { createSymlink, readlinkSelected } from './frontend/src/features/files/search-controller.ts';
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { FileBrowserController, FileRequestTracker, createSymlink, readlinkSelected } = await import(
  `data:text/javascript;base64,${Buffer.from(frontendBundle.outputFiles[0].text).toString('base64')}`
);

const uint32 = (value: number): Buffer => {
  const result = Buffer.alloc(4); result.writeUInt32BE(value); return result;
};
const text = (value: string): Buffer => {
  const bytes = Buffer.from(value); return Buffer.concat([uint32(bytes.length), bytes]);
};
const frame = (type: number, ...fields: Uint8Array[]): Buffer =>
  Buffer.concat([uint32(Buffer.concat([Buffer.from([type]), ...fields]).length), Buffer.from([type]), ...fields]);
const status = (id: number, code = 0, description = ''): Buffer =>
  frame(101, uint32(id), uint32(code), text(description), text(''));

async function wireFixture() {
  const sent: Buffer[] = [];
  const client = new SFTPClient((packet) => { sent.push(Buffer.from(packet)); });
  const initialized = client.initialize();
  client.feed(frame(2, uint32(3)));
  await initialized;
  sent.length = 0;
  return { client, sent };
}

const DIR = 0o040755;
const FILE = 0o100644;
const LINK = 0o120777;
const attrs = (permissions: number, extra: Record<string, unknown> = {}) => ({ flags: 4, permissions, ...extra });
const entry = (filename: string, permissions: number, longname = '', extra: Record<string, unknown> = {}) => ({
  filename, longname, attrs: attrs(permissions, extra),
});

test('SFTPClient readlink 发送 READLINK 并解析目标，状态错误保留 v3 code', async () => {
  const { client, sent } = await wireFixture();
  try {
    const reading = client.readlink('/home/user/link');
    assert.deepEqual(sent, [frame(19, uint32(1), text('/home/user/link'))]);
    client.feed(frame(104, uint32(1), uint32(1), text('/etc/hosts'), text(''), uint32(0)));
    assert.equal(await reading, '/etc/hosts');

    const missing = client.readlink('/home/user/missing');
    client.feed(status(2, SFTP_STATUS.NO_SUCH_FILE, 'No such link'));
    await assert.rejects(missing, (error: unknown) => error instanceof SFTPStatusError && error.code === 2);

    const unsupported = client.readlink('/home/user/link');
    client.feed(status(3, SFTP_STATUS.OP_UNSUPPORTED, 'readlink unsupported'));
    await assert.rejects(unsupported, (error: unknown) => error instanceof SFTPStatusError && error.code === 8);
  } finally { client.dispose(); }
});

test('SFTPClient symlink 按 v3 linkpath/targetpath 顺序发送，兼容 STATUS 与空 NAME 响应', async () => {
  const { client, sent } = await wireFixture();
  try {
    const creating = client.symlink('/home/user/link', '/etc/hosts');
    assert.deepEqual(sent, [frame(20, uint32(1), text('/home/user/link'), text('/etc/hosts'))]);
    client.feed(status(1));
    await creating;

    const nameReply = client.symlink('/home/user/link2', 'config');
    client.feed(frame(104, uint32(2), uint32(0)));
    await nameReply;

    const denied = client.symlink('/home/user/link3', 'config');
    client.feed(status(3, SFTP_STATUS.FAILURE, 'Operation unsupported'));
    await assert.rejects(denied, (error: unknown) => error instanceof SFTPStatusError && error.code === 4);
  } finally { client.dispose(); }
});

test('resolveSymlinkTarget 校验相对/绝对目标边界并拒绝越界、自指与控制字符', () => {
  assert.equal(resolveSymlinkTarget('/home/user/link', '/etc/hosts'), '/etc/hosts');
  assert.equal(resolveSymlinkTarget('/home/user/link', 'docs/../config.json'), '/home/user/config.json');
  assert.equal(resolveSymlinkTarget('/home/user/sub/link', 'sub/../config.json'), '/home/user/sub/config.json');
  assert.throws(() => resolveSymlinkTarget('/home/user/sub/link', '../config.json'), /escapes its allowed directory/);
  assert.equal(resolveSymlinkTarget('sub/link', 'target.txt'), 'sub/target.txt');
  assert.throws(() => resolveSymlinkTarget('/home/user/link', '../../etc/passwd'), /escapes its allowed directory/);
  assert.throws(() => resolveSymlinkTarget('link', '../outside'), /escapes its allowed directory/);
  assert.throws(() => resolveSymlinkTarget('/home/user/link', 'link'), /must not point to itself/);
  assert.throws(() => resolveSymlinkTarget('/home/user/link', '/home/user/./link'), /must not point to itself/);
  assert.throws(() => resolveSymlinkTarget('/home/user/link', '/tmp/a\0b'), /Invalid symbolic link target/);
  assert.throws(() => resolveSymlinkTarget('/home/user/link', 'a'.repeat(4097)), /exceeds the maximum length/);
  assert.equal(parseSymlinkTargetFromLongname('lrwxrwxrwx 1 root root 10 Jan 1 00:00 link -> /etc/hosts'), '/etc/hosts');
  assert.equal(parseSymlinkTargetFromLongname('-rw-r--r-- 1 root root 10 Jan 1 00:00 link'), undefined);
});

interface FakeClient {
  lstat(path: string): Promise<{ flags: number; permissions: number; size?: number; mtime?: number }>;
  realpath(path: string): Promise<string>;
  openDir(path: string): Promise<Uint8Array>;
  readDir(handle: Uint8Array): Promise<Array<ReturnType<typeof entry>> | null>;
  closeHandle(handle: Uint8Array): Promise<void>;
  removeFile(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  readlink(path: string): Promise<string>;
  symlink(linkPath: string, target: string): Promise<void>;
  lstatCalls: string[];
  removed: string[];
  rmdirs: string[];
  symlinkCalls: Array<[string, string]>;
}

function createTreeClient(tree: Record<string, Array<ReturnType<typeof entry>>>, nodes: Record<string, number> = {}) {
  const handles = new Map<string, number>();
  let nextHandle = 1;
  const client: FakeClient = {
    lstatCalls: [], removed: [], rmdirs: [], symlinkCalls: [],
    async lstat(path: string) {
      client.lstatCalls.push(path);
      const permissions = nodes[path];
      if (permissions === undefined) throw new SFTPStatusError(SFTP_STATUS.NO_SUCH_FILE, 1, 'No such file', '');
      return attrs(permissions);
    },
    async realpath(path: string) { return path; },
    async openDir(path: string) {
      const handle = new Uint8Array([nextHandle]);
      handles.set(String(nextHandle++), path);
      return handle;
    },
    async readDir(handle: Uint8Array) {
      const path = handles.get(String(handle[0])) ?? '';
      const batch = tree[path];
      if (!batch || batch.length === 0) return null;
      delete tree[path];
      return batch;
    },
    async closeHandle() {},
    async removeFile(path: string) { client.removed.push(path); },
    async rmdir(path: string) { client.rmdirs.push(path); },
    async mkdir() {},
    async readlink() {
      throw new SFTPStatusError(SFTP_STATUS.FAILURE, 1, 'Not a link', '');
    },
    async symlink(linkPath: string, target: string) { client.symlinkCalls.push([linkPath, target]); },
  };
  return client;
}

function setupHandler(client: FakeClient) {
  const messages: Array<Record<string, any>> = [];
  const handler = new SFTPHandler({} as any, async () => {}, (message: Record<string, any>) => messages.push(message), () => {});
  (handler as any).client = client;
  (handler as any).ready = true;
  return { handler, messages };
}

const lastError = (messages: Array<Record<string, any>>): Record<string, any> => {
  const error = messages.at(-1);
  assert.equal(error?.type, 'sftp_error');
  return error!;
};

test('有界递归搜索命中嵌套文件、跳过软链目录并上报进度与软链目标', async () => {
  const link = entry('alias', LINK, '/etc/hosts');
  const tree: Record<string, Array<ReturnType<typeof entry>>> = {
    '/root': [
      entry('.', DIR), entry('..', DIR),
      entry('app.conf', FILE, '', { size: 12, mtime: 100 }),
      entry('logs', DIR),
      entry('loop', LINK, '/root'),
    ],
    '/root/logs': [
      entry('app.log', FILE, '', { size: 24, mtime: 200 }),
      entry('app-alias', LINK, '/var/log/app.log'),
    ],
  };
  const client = createTreeClient(tree, { '/root': DIR, '/root/logs': DIR });
  const originalReadlink = client.readlink;
  client.readlink = async (path: string) => path === '/root/logs/app-alias' ? '/var/log/app.log' : originalReadlink(path);
  const { handler, messages } = setupHandler(client);

  await handler.search('s1', '/root', 'app');
  const progress = messages.filter((message) => message.type === 'sftp_search_progress');
  assert.ok(progress.length >= 2);
  assert.equal(progress[0].maxDepth, 12);
  assert.equal(progress[0].maxResults, 500);
  assert.equal(progress[0].maxDurationMs, 15_000);
  const result = messages.at(-1);
  assert.equal(result.type, 'sftp_search_result');
  assert.equal(result.requestId, 's1');
  assert.equal(result.path, '/root');
  assert.equal(result.query, 'app');
  assert.deepEqual(result.matches, [
    { name: 'app.conf', path: '/root/app.conf', type: 'file', size: 12, mtime: 100 },
    { name: 'logs/app-alias', path: '/root/logs/app-alias', type: 'symlink', target: '/var/log/app.log' },
    { name: 'logs/app.log', path: '/root/logs/app.log', type: 'file', size: 24, mtime: 200 },
  ]);
  assert.equal(result.visited, 5);
  // 软链目录 loop 与命中软链 alias 均未递归打开。
  assert.equal(tree['/root/loop'], undefined);
  assert.equal(tree['/root/logs/app-alias'], undefined);
});

test('搜索超出深度上限时明确报错而不卡死', async () => {
  const tree: Record<string, Array<ReturnType<typeof entry>>> = {};
  const nodes: Record<string, number> = {};
  let path = '/root';
  nodes[path] = DIR;
  tree[path] = [entry('d1', DIR)];
  for (let depth = 1; depth <= 13; depth++) {
    const next = `${path}/d${depth}`;
    nodes[next] = DIR;
    tree[path].push(entry(`d${depth}`, DIR));
    tree[next] = [];
    path = next;
  }
  const { handler, messages } = setupHandler(createTreeClient(tree, nodes));
  await handler.search('s2', '/root', 'nomatch');
  assert.match(lastError(messages).message, /exceeded the maximum depth of 12 levels/);
  assert.equal(messages.filter((message) => message.type === 'sftp_search_result').length, 0);
});

test('搜索超出命中条数与总条目上限时明确报错', async () => {
  {
    const many = Array.from({ length: 501 }, (_, index) => entry(`match-${index}.txt`, FILE));
    const { handler, messages } = setupHandler(createTreeClient({ '/root': many }, { '/root': DIR }));
    await handler.search('s3', '/root', 'match');
    assert.match(lastError(messages).message, /exceeded 500 matches/);
  }
  {
    const many = Array.from({ length: 5001 }, (_, index) => entry(`f-${index}`, FILE));
    const { handler, messages } = setupHandler(createTreeClient({ '/root': many }, { '/root': DIR }));
    await handler.search('s4', '/root', 'nomatch');
    assert.match(lastError(messages).message, /exceeded 5000 entries/);
  }
});

test('搜索超出时间上限时通过虚拟时钟明确报错', async () => {
  let clock = 1_000;
  const client = createTreeClient({ '/root': [entry('a.txt', FILE), entry('sub', DIR)], '/root/sub': [] }, {
    '/root': DIR, '/root/sub': DIR,
  });
  const messages: Array<Record<string, any>> = [];
  const ops = new SftpDirectoryOperations({
    client: () => client as any,
    assertReady: () => {},
    validatePath: () => {},
    reportError: (operation, error, requestId) => messages.push({
      type: 'sftp_error', operation, requestId, message: error instanceof Error ? error.message : String(error),
    }),
    sendJSON: (message) => messages.push(message as Record<string, any>),
  });
  await assert.rejects(
    ops.search('s5', '/root', 'a', new AbortController().signal, {
      now: () => { clock += 8_000; return clock; },
      progressIntervalMs: 0,
    }),
    SearchTimeoutError,
  );
  assert.match(clock.toString(), /\d+/);
});

test('搜索可取消：收到取消请求后立即停止并发送取消回执', async () => {
  let releaseRead: (() => void) | null = null;
  const client = createTreeClient({ '/root': [entry('a.txt', FILE)] }, { '/root': DIR });
  client.readDir = async () => new Promise((resolve) => {
    releaseRead = () => resolve([entry('a.txt', FILE)]);
  });
  const { handler, messages } = setupHandler(client);
  const pending = handler.search('s6', '/root', 'a');
  await Promise.resolve();
  handler.cancelSearch('s6');
  releaseRead?.();
  await pending;
  assert.equal(messages.at(-1)?.type, 'sftp_search_cancelled');
  assert.equal(messages.at(-1)?.requestId, 's6');
  assert.equal(messages.some((message) => message.type === 'sftp_search_result'), false);
});

test('搜索拒绝非法查询、非目录根与非法文件名', async () => {
  {
    const { handler, messages } = setupHandler(createTreeClient({}, { '/root': DIR }));
    await handler.search('bad1', '/root', '   ');
    assert.match(lastError(messages).message, /Invalid search query/);
  }
  {
    const { handler, messages } = setupHandler(createTreeClient({}, { '/root': FILE }));
    await handler.search('bad2', '/root', 'a');
    assert.match(lastError(messages).message, /must be a directory/);
  }
  {
    const { handler, messages } = setupHandler(createTreeClient({ '/root': [entry('../escape', FILE)] }, { '/root': DIR }));
    await handler.search('bad3', '/root', 'escape');
    assert.match(lastError(messages).message, /invalid filename/);
  }
  {
    const { handler, messages } = setupHandler(createTreeClient({}, { '/root': DIR }));
    await handler.search('bad4', '/root/../etc', 'a');
    assert.match(lastError(messages).message, /Invalid remote path for search/);
  }
});

test('readlink 校验条目类型、目标合法性与 v3 状态码差异', async () => {
  const client = createTreeClient({}, { '/root/link': LINK, '/root/file': FILE });
  client.readlink = async () => '/etc/hosts';
  const { handler, messages } = setupHandler(client);
  await handler.readlink('r1', '/root/link');
  assert.deepEqual(messages.at(-1), { type: 'sftp_readlink_result', requestId: 'r1', path: '/root/link', target: '/etc/hosts' });

  await handler.readlink('r2', '/root/file');
  assert.equal(lastError(messages).code, SFTP_STATUS.FAILURE);
  assert.match(lastError(messages).message, /not a symbolic link/);

  client.readlink = async () => '';
  await handler.readlink('r3', '/root/link');
  assert.match(lastError(messages).message, /invalid symbolic link target/);

  client.readlink = async () => { throw new SFTPStatusError(SFTP_STATUS.OP_UNSUPPORTED, 1, 'unsupported', ''); };
  await handler.readlink('r4', '/root/link');
  assert.equal(lastError(messages).code, SFTP_STATUS.OP_UNSUPPORTED);
  assert.match(lastError(messages).message, /does not support symbolic link operations/);
});

test('symlink 创建校验目标边界、已存在路径和软链祖先，并兼容 v3 失败状态', async () => {
  const client = createTreeClient({}, { '/root': DIR, '/root/existing': LINK });
  const { handler, messages } = setupHandler(client);

  await handler.symlink('y1', '/root/link', 'docs/../config');
  assert.deepEqual(messages.at(-1), {
    type: 'sftp_symlink_result', requestId: 'y1', linkPath: '/root/link',
    target: 'docs/../config', resolvedTarget: '/root/config', success: true,
  });
  assert.deepEqual(client.symlinkCalls, [['/root/link', 'docs/../config']]);

  await handler.symlink('y2', '/root/link', '../../etc/passwd');
  assert.match(lastError(messages).message, /escapes its allowed directory/);
  assert.equal(client.symlinkCalls.length, 1);

  await handler.symlink('y3', '/root/existing', '/etc/hosts');
  assert.equal(lastError(messages).conflict, true);
  assert.match(lastError(messages).message, /already exists/);

  // 祖先路径是软链时拒绝创建，防止借软链父目录逃逸。
  (client as any).lstat = async (path: string) => attrs(path === '/root/escape' ? LINK : DIR);
  await handler.symlink('y4', '/root/escape/link', '/etc/hosts');
  assert.equal(lastError(messages).code, SFTP_STATUS.PERMISSION_DENIED);
  assert.match(lastError(messages).message, /symbolic link in the remote path/);
  assert.equal(client.symlinkCalls.length, 1);

  (client as any).lstat = async (path: string) => {
    if (path === '/root/link') throw new SFTPStatusError(SFTP_STATUS.NO_SUCH_FILE, 1, 'No such file', '');
    return attrs(DIR);
  };
  client.symlink = async () => { throw new SFTPStatusError(SFTP_STATUS.OP_UNSUPPORTED, 1, 'unsupported', ''); };
  await handler.symlink('y5', '/root/link', '/etc/hosts');
  assert.equal(lastError(messages).code, SFTP_STATUS.OP_UNSUPPORTED);
  assert.match(lastError(messages).message, /does not support symbolic link operations/);
});

test('删除与递归删除拒绝经过软链祖先，避免逃逸到链接目标目录', async () => {
  const client = createTreeClient({}, { '/root': DIR });
  (client as any).lstat = async (path: string) => attrs(path === '/root/linkdir' ? LINK : DIR);
  const { handler, messages } = setupHandler(client);

  await handler.remove('d1', '/root/linkdir/file', false);
  assert.equal(lastError(messages).code, SFTP_STATUS.PERMISSION_DENIED);
  assert.deepEqual(client.removed, []);

  await handler.rmtree('d2', '/root/linkdir/sub');
  assert.equal(lastError(messages).code, SFTP_STATUS.PERMISSION_DENIED);
  assert.deepEqual(client.rmdirs, []);

  await handler.mkdir('d3', '/root/linkdir/new');
  assert.equal(lastError(messages).code, SFTP_STATUS.PERMISSION_DENIED);
});

test('列目录结果从 longname 提取符号链接目标', async () => {
  const client = createTreeClient({
    '/root': [entry('config', LINK, 'lrwxrwxrwx 1 root root 11 Jan 1 00:00 config -> /etc/hosts')],
  }, { '/root': DIR });
  const { handler, messages } = setupHandler(client);
  await handler.list('l1', '/root');
  assert.equal(messages.at(-1)?.entries[0]?.target, '/etc/hosts');
});

test('前端搜索进度、取消、结果与链接目标展示', async () => {
  const sent: Array<Record<string, any>> = [];
  const statuses: Array<{ zh: string; en: string }> = [];
  const progress: Array<{ operation: string; label: string; percent: number }> = [];
  const tracker = new FileRequestTracker();
  const elements: Record<string, any> = {
    filter: { value: 'app', addEventListener() {} },
    search: { addEventListener() {} },
    loading: { hidden: true },
    empty: { hidden: true, dataset: {} },
    error: { hidden: true },
    status: { dataset: {}, textContent: '' },
    tableWrap: { querySelector: () => null, scrollTop: 0 },
    tableBody: { addEventListener() {}, querySelectorAll: () => [], replaceChildren() {} },
  };
  const deps = {
    elements,
    getLanguage: () => 'zh-CN',
    isReady: () => true,
    hasTransfer: () => false,
    cwd: () => '/root',
    generation: () => 1,
    createRequest: (operation: string, path: string) => tracker.create(1, operation, path),
    deletePending: (requestId: string) => tracker.delete(requestId),
    pendingOperation: (requestId: string) => tracker.get(requestId),
    send: (message: Record<string, any>) => sent.push(message),
    setStatus: (copy: { zh: string; en: string }) => statuses.push(copy),
    updateStatusText: (copy: { zh: string; en: string }) => statuses.push(copy),
    showError: () => {},
    showProgress: (operation: string, label: string, percent: number) => progress.push({ operation, label, percent }),
    hideProgress: () => progress.push({ operation: 'hidden', label: '', percent: 0 }),
    updateProgressLanguage: () => {},
    updateControls: () => {},
    activate: () => {},
  };
  const browser = new FileBrowserController(deps as any);
  browser.setListView({ render() {}, setSelection() {} });
  await browser.startRemoteSearch();
  assert.equal(sent[0].type, 'sftp_search');
  assert.equal(sent[0].path, '/root');
  assert.equal(sent[0].query, 'app');
  const requestId = sent[0].requestId;
  assert.equal(browser.searchActive, true);

  browser.handleSearchProgress({ requestId, visited: 120, matches: 3, maxResults: 500 });
  assert.equal(progress.at(-1)?.operation, 'search');
  assert.match(progress.at(-1)?.label ?? '', /已扫描 120 项，匹配 3 项/);
  assert.ok((progress.at(-1)?.percent ?? 0) > 0);

  browser.handleSearchResult({
    requestId, path: '/root', query: 'app', visited: 120, durationMs: 30,
    matches: [
      { name: 'logs/app.log', path: '/root/logs/app.log', type: 'file', size: 10 },
      { name: 'link', path: '/root/link', type: 'symlink', target: '/etc/hosts' },
    ],
  });
  assert.equal(browser.searchActive, false);
  assert.equal(browser.entries.length, 2);
  const linkEntry = browser.entries.find((item) => item.name === 'link')!;
  assert.equal(linkEntry.target, '/etc/hosts');
  assert.equal(linkEntry.path, '/root/link');
  assert.match(statuses.at(-1)?.zh ?? '', /匹配 2 项/);

  browser.startRemoteSearch('target');
  const cancelId = sent.at(-1)?.requestId;
  browser.cancelRemoteSearch();
  assert.equal(sent.at(-1)?.type, 'sftp_search_cancel');
  assert.equal(sent.at(-1)?.requestId, cancelId);
  assert.equal(browser.searchActive, false);
  assert.equal(progress.at(-1)?.operation, 'hidden');

  browser.handleSearchError('stale-id');
  assert.equal(progress.at(-1)?.operation, 'hidden');
});

test('前端创建与查看符号链接：本地校验名称/目标并发送对称请求', async () => {
  const sent: Array<Record<string, any>> = [];
  const errors: string[] = [];
  const statuses: Array<{ zh: string; en: string }> = [];
  let requests = 0;
  const deps = {
    localize: (copy: { zh: string; en: string }) => copy.zh,
    promptAction: async () => '',
    isReady: () => true,
    hasTransfer: () => false,
    cwd: () => '/root',
    selectedEntry: () => null as any,
    createRequest: () => `req-${++requests}`,
    send: (message: Record<string, any>) => sent.push(message),
    setStatus: (copy: { zh: string; en: string }) => statuses.push(copy),
    showError: (message: string) => errors.push(message),
  };

  let answers: Array<string | null> = ['alias', 'docs/../config'];
  (deps as any).promptAction = async () => answers.shift() ?? null;
  await createSymlink(deps as any);
  assert.deepEqual(sent.at(-1), {
    type: 'sftp_symlink', requestId: 'req-1', linkPath: '/root/alias', target: 'docs/../config',
  });
  assert.match(statuses.at(-1)?.zh ?? '', /正在创建符号链接/);

  const sentBefore = sent.length;
  answers = ['../escape', '/etc/hosts'];
  await createSymlink(deps as any);
  assert.equal(sent.length, sentBefore);
  assert.match(errors.at(-1) ?? '', /符号链接名称无效/);

  answers = ['ok', 'bad\0target'];
  await createSymlink(deps as any);
  assert.equal(sent.length, sentBefore);
  assert.match(errors.at(-1) ?? '', /符号链接目标无效/);

  // 取消输入时不发送任何请求。
  answers = ['cancel', null];
  await createSymlink(deps as any);
  assert.equal(sent.length, sentBefore);

  (deps as any).selectedEntry = () => ({ name: 'link', type: 'symlink' });
  readlinkSelected(deps as any);
  assert.deepEqual(sent.at(-1), { type: 'sftp_readlink', requestId: 'req-2', path: '/root/link' });
  assert.match(statuses.at(-1)?.zh ?? '', /正在读取链接目标/);

  const sentReadlink = sent.length;
  (deps as any).selectedEntry = () => ({ name: 'file', type: 'file' });
  readlinkSelected(deps as any);
  assert.equal(sent.length, sentReadlink);
});
