import assert from 'node:assert/strict';
import test from 'node:test';
import { FileDirectoryController, type FileDirectoryDeps } from '../frontend/src/features/files/directory-controller.ts';
import { DirectoryListingCache } from '../frontend/src/features/files/directory-cache.ts';
import { FileRequestTracker } from '../frontend/src/features/files/request-tracker.ts';
import type { LocalizedText, SFTPEntry } from '../frontend/src/features/files/model.ts';

const flush = async (): Promise<void> => {
  for (let index = 0; index < 8; index++) await Promise.resolve();
};

const entry = (name: string, type: SFTPEntry['type'] = 'file'): SFTPEntry => ({
  name, type, size: 1, mtime: 1, permissions: '0644',
});

interface HarnessOptions {
  ready?: boolean;
  socketOpen?: boolean;
  confirmDiscard?: boolean;
}

function createHarness(options: HarnessOptions = {}) {
  let ready = options.ready ?? true;
  let socketOpen = options.socketOpen ?? true;
  let discard = options.confirmDiscard ?? true;
  let generation = 1;
  const tracker = new FileRequestTracker();
  const sent: Array<Record<string, any>> = [];
  const reportedErrors: Array<Record<string, unknown>> = [];
  const applied: Array<{ entries: SFTPEntry[]; isTruncated: boolean; directoryChanged: boolean }> = [];
  const statuses: LocalizedText[] = [];
  const errors: string[] = [];
  const elements = {
    path: { value: '' },
    loading: { hidden: true },
    empty: { hidden: true },
    error: { hidden: true },
  };
  const createdRequestIds: string[] = [];
  let cancelEditorRequest = 0;
  let controlsUpdated = 0;

  const deps: FileDirectoryDeps = {
    elements: elements as unknown as FileDirectoryDeps['elements'],
    localize: (copy) => copy.zh,
    isChinese: () => true,
    isReady: () => ready,
    isSocketOpen: () => socketOpen,
    generation: () => generation,
    createRequest: (operation, path, extra) => {
      const requestId = tracker.create(generation, operation, path, extra);
      createdRequestIds.push(requestId);
      return requestId;
    },
    getPending: (requestId) => tracker.get(requestId),
    isPending: (requestId, pending) => tracker.is(requestId, pending),
    deletePending: (requestId) => { tracker.delete(requestId); },
    allocateTreeRequestId: () => tracker.allocateTreeId(generation),
    send: (message) => { sent.push(message as unknown as Record<string, any>); },
    reportServerError: (message) => { reportedErrors.push(message); },
    confirmDiscard: async () => discard,
    cancelOpenEditorRequest: () => { cancelEditorRequest++; },
    sortedEntries: (entries) => entries,
    applyListing: (entries, isTruncated, directoryChanged) => {
      applied.push({ entries, isTruncated, directoryChanged });
      return { zh: '列表完成', en: 'listed' };
    },
    setStatus: (copy) => { statuses.push(copy); },
    showError: (message) => { errors.push(message); },
    updateControls: () => { controlsUpdated++; },
  };
  const controller = new FileDirectoryController(deps);
  return {
    controller,
    tracker,
    createdRequestIds,
    sent,
    reportedErrors,
    applied,
    statuses,
    errors,
    elements,
    get cancelEditorRequest() { return cancelEditorRequest; },
    get controlsUpdated() { return controlsUpdated; },
    setReady(value: boolean) { ready = value; },
    setSocketOpen(value: boolean) { socketOpen = value; },
    setDiscard(value: boolean) { discard = value; },
    bumpGeneration() { generation++; },
    pending(requestId: string) { return tracker.get(requestId); },
  };
}

function resolveListing(controller: FileDirectoryController, requestId: string, path: string, entries: SFTPEntry[] = []) {
  controller.handleListResult({ type: 'sftp_list_result', requestId, path, entries, isTruncated: false });
}

test('目录初始化、导航、后退与无效路径：提交历史并通知 cwd 监听器', async () => {
  const harness = createHarness();
  const changes: string[] = [];
  const detached: string[] = [];
  const detach = harness.controller.onCwdChange((cwd) => changes.push(cwd));
  harness.controller.onCwdChange(() => { throw new Error('listener failure'); });
  harness.controller.onCwdChange((cwd) => detached.push(cwd));
  harness.controller.onCwdChange(() => { throw new Error('second listener failure'); });

  harness.controller.initializeConnection('/root');
  assert.equal(harness.controller.cwd, '/root');
  assert.equal(harness.elements.path.value, '/root');
  assert.equal(harness.controller.canGoBack, false);
  assert.equal(harness.controller.canGoUp, true);
  assert.equal(harness.controller.atHome, true);
  assert.deepEqual(changes, ['/root']);

  harness.controller.navigate('/root/deploy');
  await flush();
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0]!.path, '/root/deploy');
  assert.equal(harness.sent[0]!.type, 'sftp_list');
  assert.equal(harness.elements.loading.hidden, false);
  assert.equal(harness.statuses.at(-1)!.zh, '正在读取 /root/deploy');

  resolveListing(harness.controller, harness.sent[0]!.requestId, '/root/deploy', [entry('app.conf')]);
  await flush();
  assert.equal(harness.controller.cwd, '/root/deploy');
  assert.equal(harness.elements.path.value, '/root/deploy');
  assert.equal(harness.elements.loading.hidden, true);
  assert.equal(harness.applied.length, 1);
  assert.equal(harness.applied[0]!.directoryChanged, true);
  assert.deepEqual(changes, ['/root', '/root/deploy']);
  assert.deepEqual(detached, ['/root', '/root/deploy']);
  assert.equal(harness.controlsUpdated, 1);

  detach();
  harness.controller.back();
  await flush();
  assert.equal(harness.sent.length, 2);
  assert.equal(harness.sent[1]!.path, '/root');
  assert.equal(harness.pending(harness.createdRequestIds.at(-1)!)!.historyMode, 'index');
  resolveListing(harness.controller, harness.sent[1]!.requestId, '/root', []);
  await flush();
  assert.equal(harness.controller.cwd, '/root');
  assert.equal(harness.controller.canGoBack, false);
  assert.deepEqual(changes, ['/root', '/root/deploy']);
  assert.deepEqual(detached, ['/root', '/root/deploy', '/root']);

  harness.controller.navigate('relative/path');
  await flush();
  assert.equal(harness.errors.length, 1);
  assert.equal(harness.sent.length, 2);
  assert.equal(harness.controller.cwd, '/root');
});

test('离开确认被拒绝或 SFTP 未就绪时不发起目录请求；断开连接拒掉在途请求', async () => {
  const harness = createHarness({ confirmDiscard: false });
  harness.controller.initializeConnection('/root');
  harness.controller.navigate('/root/deploy');
  await flush();
  assert.equal(harness.sent.length, 0);

  harness.setDiscard(true);
  harness.setReady(false);
  harness.controller.navigate('/root/deploy');
  await flush();
  assert.equal(harness.sent.length, 0);

  harness.setReady(true);
  harness.controller.list('/root');
  assert.equal(harness.sent.length, 1);
  const requestId = harness.createdRequestIds.at(-1)!;
  assert.equal(harness.controller.hasActiveListRequest(), true);
  harness.controller.handleConnectionLost();
  await flush();
  assert.equal(harness.controller.hasActiveListRequest(), false);
  assert.equal(harness.reportedErrors.length, 1);
  assert.equal(harness.reportedErrors[0]!.requestId, requestId);
  assert.match(String(harness.reportedErrors[0]!.message), /SFTP connection closed/);
  // 断开后的迟到响应不再触发列表应用。
  resolveListing(harness.controller, harness.sent[0]!.requestId, '/root', [entry('late.txt')]);
  await flush();
  assert.equal(harness.applied.length, 0);
});

test('连续切目录只应用最新请求，旧请求被取消且迟到结果被忽略', async () => {
  const harness = createHarness();
  harness.controller.initializeConnection('/root');
  harness.controller.list('/root/a');
  const firstPendingId = harness.createdRequestIds[0]!;
  const firstSent = harness.sent[0]!;
  harness.controller.list('/root/b');
  const secondPendingId = harness.createdRequestIds[1]!;
  const secondSent = harness.sent[1]!;
  assert.notEqual(firstSent.requestId, secondSent.requestId);
  assert.equal(harness.pending(firstPendingId), undefined);
  assert.equal(harness.pending(secondPendingId)!.path, '/root/b');
  assert.equal(harness.cancelEditorRequest, 2);

  resolveListing(harness.controller, firstSent.requestId, '/root/a', [entry('stale.txt')]);
  await flush();
  assert.equal(harness.applied.length, 0);
  assert.equal(harness.controller.cwd, '/root');

  resolveListing(harness.controller, secondSent.requestId, '/root/b', [entry('fresh.txt')]);
  await flush();
  assert.equal(harness.applied.length, 1);
  assert.equal(harness.controller.cwd, '/root/b');
  assert.equal(harness.elements.path.value, '/root/b');
});

test('代际变化后旧连接的目录结果不会应用到新会话', async () => {
  const harness = createHarness();
  harness.controller.initializeConnection('/root');
  harness.controller.list('/root/a');
  const requestId = harness.sent[0]!.requestId;
  harness.bumpGeneration();
  resolveListing(harness.controller, requestId, '/root/a', [entry('stale.txt')]);
  await flush();
  assert.equal(harness.applied.length, 0);
  assert.equal(harness.controller.cwd, '/root');
});

test('列表错误：过期请求忽略，当前请求清理 loading，恢复目录失败回落 / 并提示', async () => {
  const harness = createHarness();
  harness.controller.initializeConnection('/root');
  harness.controller.list('/root/a');
  const firstRequestId = harness.createdRequestIds[0]!;
  const firstPending = harness.pending(firstRequestId)!;
  harness.controller.list('/root/b');
  const secondRequestId = harness.createdRequestIds[1]!;
  const secondPending = harness.pending(secondRequestId)!;

  assert.equal(harness.controller.handleListError(firstRequestId, firstPending), 'ignore');
  assert.equal(harness.elements.loading.hidden, false);

  assert.equal(harness.controller.handleListError(secondRequestId, secondPending), 'continue');
  assert.equal(harness.elements.loading.hidden, true);
  assert.equal(harness.controller.hasActiveListRequest(), false);

  // 恢复上次目录失败：记录提示并自动请求 /。
  const restoring = harness.controller as unknown as {
    requestList(path: string, mode: 'none', index?: number, restorePath?: boolean): string | null;
  };
  const restoreId = restoring.requestList('/remembered', 'none', undefined, true);
  assert.ok(restoreId);
  const restorePending = harness.pending(restoreId!);
  assert.equal(restorePending!.restorePath, true);
  assert.equal(harness.controller.handleListError(restoreId!, restorePending), 'handled');
  const fallback = harness.sent.at(-1)!;
  assert.equal(fallback.path, '/');
  const fallbackPending = harness.pending(harness.createdRequestIds.at(-1)!);
  assert.equal(fallbackPending!.restorePath, false);
  resolveListing(harness.controller, fallback.requestId, '/', []);
  await flush();
  assert.equal(harness.controller.cwd, '/');
  assert.equal(harness.statuses.at(-1)!.zh, '上次访问的目录已不可用，已回到 /。');
});

test('目录树共享缓存：并发请求合并、结果解析排序、失败拒绝与非法响应提示', async () => {
  const harness = createHarness();
  harness.controller.initializeConnection('/root');

  const first = harness.controller.fetchDirectoryEntries('/root/deploy');
  const second = harness.controller.fetchDirectoryEntries('/root/deploy');
  assert.equal(harness.sent.length, 1);
  resolveListing(harness.controller, harness.sent[0]!.requestId, '/root/deploy', [
    entry('v1.log'), entry('releases', 'directory'), entry('app.conf'),
  ]);
  const [left, right] = await Promise.all([first, second]);
  assert.deepEqual(left.entries.map((item) => item.name), ['releases', 'app.conf', 'v1.log']);
  assert.equal(right.path, '/root/deploy');

  // 命中缓存，不再发起新的 sftp_list。
  await harness.controller.fetchDirectoryEntries('/root/deploy');
  assert.equal(harness.sent.length, 1);

  // 非法路径在请求前直接拒绝。
  await assert.rejects(harness.controller.fetchDirectoryEntries('not-absolute'), /路径无效/);

  const malformed = harness.controller.fetchDirectoryEntries('/root/bad');
  resolveListing(harness.controller, harness.sent.at(-1)!.requestId, 'bad-path', []);
  await assert.rejects(malformed, /目录列表数据异常/);

  const rejected = harness.controller.fetchDirectoryEntries('/root/secret');
  const rejectedId = harness.sent.at(-1)!.requestId;
  harness.controller.rejectTreeList({ type: 'sftp_error', requestId: rejectedId, message: 'Permission denied' }, rejectedId);
  await assert.rejects(rejected, /Permission denied/);
});

test('恢复上次目录按主机记忆，导航发生后迟到的恢复结果被丢弃', async (t) => {
  const store = new Map<string, string>([
    ['edgessh.file-path.v1:alpha', JSON.stringify({ directory: '/srv/app', updatedAt: 1 })],
  ]);
  const originalStorage = (globalThis as any).localStorage;
  (globalThis as any).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
  t.after(() => { (globalThis as any).localStorage = originalStorage; });

  const harness = createHarness();
  harness.controller.pathMemory.setHostId('alpha');
  harness.controller.initializeConnection('/home');
  await harness.controller.restoreRememberedDirectory('/home');
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0]!.path, '/srv/app');
  assert.equal(harness.pending(harness.createdRequestIds.at(-1)!)!.restorePath, true);

  // 恢复读取期间用户已经开始导航：迟到的恢复结果不覆盖当前目录。
  const racing = createHarness();
  racing.controller.pathMemory.setHostId('alpha');
  racing.controller.initializeConnection('/home');
  const pendingRestore = racing.controller.restoreRememberedDirectory('/home');
  racing.controller.markPathInput();
  await pendingRestore;
  assert.equal(racing.sent.length, 0);
  assert.equal(racing.controller.cwd, '/home');
});

test('目录缓存 rejectAll 拒掉所有在途请求，clear 递增版本后旧结果不再写缓存', async () => {
  const generation = 1;
  let revision = 0;
  const requests: string[] = [];
  const cache = new DirectoryListingCache({
    generation: () => generation,
    allocateTreeRequestId: () => `tree-${++revision}`,
    send: (message) => { requests.push((message as { requestId: string }).requestId); },
  });
  const pending = cache.fetch('/root');
  const duplicate = cache.fetch('/root');
  assert.equal(requests.length, 1);
  cache.clear();
  cache.rejectAll(new Error('reset'));
  await assert.rejects(pending, /reset/);
  await assert.rejects(duplicate, /reset/);

  const afterReset = cache.fetch('/root');
  assert.equal(requests.length, 2);
  cache.resolve(requests[1]!, () => ({ path: '/root', entries: [], isTruncated: false }));
  await afterReset;
  assert.equal(requests.length, 2);
  // 命中缓存。
  await cache.fetch('/root');
  assert.equal(requests.length, 2);
});
