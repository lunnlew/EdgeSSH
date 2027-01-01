import assert from 'node:assert/strict';
import { setLanguage } from '../frontend/src/shared/i18n.ts';
import { test } from 'node:test';
import {
  buildDownloadProgressView, DownloadQueueState, finalDownloadStatus,
  MAX_INFLIGHT_DOWNLOADS, MAX_DOWNLOAD_QUEUE_LENGTH, taskPercent,
} from '../frontend/src/features/files/download-queue.ts';

function addTask(queue: DownloadQueueState, id: string, overrides: Partial<{
  name: string; kind: 'file' | 'folder'; folderRoot: string | null; expectedSize: number | null;
}> = {}) {
  return queue.add({
    requestId: id,
    path: `/root/${overrides.name ?? `${id}.txt`}`,
    name: overrides.name ?? `${id}.txt`,
    kind: overrides.kind ?? 'file',
    folderRoot: overrides.folderRoot ?? null,
    expectedSize: overrides.expectedSize === undefined ? 100 : overrides.expectedSize,
  });
}

setLanguage('zh-CN');

test('下载队列限制浏览器端并发派发数量并保持 FIFO 顺序', () => {
  const queue = new DownloadQueueState();
  assert.equal(MAX_DOWNLOAD_QUEUE_LENGTH, 3);
  assert.equal(MAX_INFLIGHT_DOWNLOADS, 4);
  for (const id of ['q1', 'q2', 'q3', 'q4', 'q5', 'q6']) addTask(queue, id);

  const dispatched: string[] = [];
  for (;;) {
    const task = queue.nextToDispatch();
    if (!task) break;
    queue.markDispatched(task.requestId);
    dispatched.push(task.requestId);
  }
  assert.deepEqual(dispatched, ['q1', 'q2', 'q3', 'q4']);
  assert.equal(queue.inflightCount(), 4);
  assert.equal(queue.nextToDispatch(), null);

  queue.markedDone('q2');
  assert.equal(queue.nextToDispatch()?.requestId, 'q5');
  queue.markDispatched('q5');
  assert.equal(queue.nextToDispatch(), null);
});

test('排队、激活、开始与进度状态按服务端事件更新并可聚合计数', () => {
  const queue = new DownloadQueueState();
  addTask(queue, 'q1', { expectedSize: 200 });
  addTask(queue, 'q2', { expectedSize: 50 });
  queue.markDispatched('q1');
  queue.markDispatched('q2');

  queue.markedQueued('q2', 1, 1);
  assert.equal(queue.find('q2')?.phase, 'queued');
  assert.equal(queue.find('q2')?.position, 1);
  queue.markedActive('q2');
  assert.equal(queue.find('q2')?.phase, 'active');
  queue.markedStarted('q2', 80);
  queue.markedProgress('q2', 40, 80);
  assert.equal(taskPercent(queue.find('q2')!), 50);
  assert.equal(queue.summary().percent, 50);

  queue.markedDone('q2');
  queue.markedStarted('q1', 200);
  queue.markedProgress('q1', 100, 200);
  const summary = queue.summary();
  assert.deepEqual(
    { total: summary.total, done: summary.done, live: summary.live, percent: summary.percent },
    { total: 2, done: 1, live: 1, percent: 50 },
  );
  queue.markedFailed('q1', 'boom');
  assert.deepEqual(
    {
      total: queue.summary().total,
      done: queue.summary().done,
      failed: queue.summary().failed,
      live: queue.summary().live,
    },
    { total: 2, done: 1, failed: 1, live: 0 },
  );
});

test('取消未派发任务立即生效，取消已排队任务等待服务端确认且进度不再推进', () => {
  const queue = new DownloadQueueState();
  addTask(queue, 'q1');
  addTask(queue, 'q2');
  queue.markDispatched('q1');
  queue.markDispatched('q2');
  queue.markedQueued('q1', 1, 2);
  queue.markedQueued('q2', 2, 2);

  const first = queue.requestCancel('q1');
  assert.equal(first?.immediate, false);
  assert.equal(queue.find('q1')?.cancelling, true);
  queue.markedProgress('q1', 50, 100);
  assert.equal(queue.find('q1')?.loaded, 0, 'cancelling tasks ignore late progress');
  queue.markedCancelled('q1');
  assert.equal(queue.find('q1')?.phase, 'cancelled');
  assert.equal(queue.find('q1')?.cancelling, false);

  const third = queue.add({ requestId: 'q3', path: '/root/c', name: 'c', kind: 'file', folderRoot: null, expectedSize: 1 });
  assert.equal(third.dispatched, false);
  const immediate = queue.requestCancel('q3');
  assert.equal(immediate?.immediate, true);
  assert.equal(queue.find('q3')?.phase, 'cancelled');
  assert.equal(queue.nextToDispatch()?.requestId, undefined);
});

test('上一批任务结束后新下载会重置批次', () => {
  const queue = new DownloadQueueState();
  addTask(queue, 'q1');
  queue.markDispatched('q1');
  queue.markedStarted('q1', 10);
  queue.markedDone('q1');
  addTask(queue, 'q2');
  assert.deepEqual(queue.all().map((task) => task.requestId), ['q2']);
  assert.equal(queue.summary().total, 1);
});

test('进度视图展示排队位置、聚合完成数与每个任务的取消按钮状态', () => {
  const queue = new DownloadQueueState();
  addTask(queue, 'q1', { name: 'alpha.txt', expectedSize: 100 });
  addTask(queue, 'q2', { name: 'beta.txt', expectedSize: 100 });
  addTask(queue, 'q3', { name: 'gamma.txt', expectedSize: 100 });
  for (const id of ['q1', 'q2', 'q3']) queue.markDispatched(id);
  queue.markedStarted('q1', 100);
  queue.markedProgress('q1', 25, 100);
  queue.markedQueued('q2', 1, 2);
  queue.markedQueued('q3', 2, 2);
  let view = buildDownloadProgressView(queue.all());
  assert.ok(view);
  assert.equal(view.name, 'alpha.txt');
  assert.equal(view.showQueue, true);
  assert.equal(view.percent, 25);
  assert.deepEqual(view.label, {
    zh: '下载 alpha.txt 25% · 已完成 0/3',
    en: 'Downloading alpha.txt 25% · 0/3 complete',
  });
  assert.deepEqual(view.rows.map((row) => [row.requestId, row.status.zh, row.canCancel]), [
    ['q1', '下载中 25%', true],
    ['q2', '排队中 · 第 1 位', true],
    ['q3', '排队中 · 第 2 位', true],
  ]);

  queue.markedProgress('q1', 100, 100);
  queue.markedDone('q1');
  queue.markedActive('q2');
  queue.requestCancel('q3');
  view = buildDownloadProgressView(queue.all());
  assert.ok(view);
  assert.equal(view.name, 'beta.txt');
  assert.deepEqual(view.label, {
    zh: '准备下载 beta.txt… · 已完成 1/3',
    en: 'Preparing to download beta.txt… · 1/3 complete',
  });
  assert.deepEqual(view.rows.map((row) => [row.requestId, row.status.zh, row.canCancel]), [
    ['q1', '已完成', false],
    ['q2', '准备中…', true],
    ['q3', '正在取消…', false],
  ]);

  queue.markedCancelled('q2');
  queue.markedCancelled('q3');
  assert.equal(buildDownloadProgressView(queue.all()), null);
});

test('单任务队列状态与取消中视图保持既有文案', () => {
  const queue = new DownloadQueueState();
  addTask(queue, 'q1', { name: 'big-dir.zip', kind: 'folder', folderRoot: 'big-dir', expectedSize: null });
  queue.markDispatched('q1');
  assert.deepEqual(buildDownloadProgressView(queue.all())?.label, {
    zh: '准备下载 big-dir.zip…', en: 'Preparing to download big-dir.zip…',
  });
  queue.markedQueued('q1', 2, 2);
  const queued = buildDownloadProgressView(queue.all());
  assert.equal(queued?.showQueue, false);
  assert.deepEqual(queued?.label, {
    zh: '排队中：big-dir.zip（第 2 位，共 2 个）',
    en: 'Queued: big-dir.zip (position 2 of 2)',
  });
  queue.requestCancel('q1');
  const cancelling = buildDownloadProgressView(queue.all());
  assert.equal(cancelling?.cancelling, true);
  assert.equal(cancelling?.cancelEnabled, false);
  assert.deepEqual(cancelling?.label, { zh: '正在取消 big-dir.zip…', en: 'Cancelling big-dir.zip…' });
});

test('批次结束文案区分单任务、全部成功与失败/取消聚合', () => {
  const queue = new DownloadQueueState();
  addTask(queue, 'q1', { name: 'app.conf' });
  addTask(queue, 'q2', { name: 'deploy-dir.zip', kind: 'folder', folderRoot: 'deploy-dir', expectedSize: null });
  queue.markDispatched('q1');
  queue.markedDone('q1');
  queue.markedCancelled('q2');
  assert.deepEqual(finalDownloadStatus(queue.all()), {
    zh: '下载结束：已完成 1/2，已取消 1',
    en: 'Downloads finished: 1/2 complete, 1 cancelled',
  });

  const single = new DownloadQueueState();
  addTask(single, 's1', { name: 'deploy-dir.zip', kind: 'folder', folderRoot: 'deploy-dir', expectedSize: null });
  single.markDispatched('s1');
  single.markedDone('s1');
  assert.deepEqual(finalDownloadStatus(single.all()), {
    zh: '已下载目录 deploy-dir（已打包为 ZIP）',
    en: 'Downloaded folder deploy-dir (packaged as ZIP)',
  });

  const cancelled = new DownloadQueueState();
  addTask(cancelled, 'c1', { name: 'app.conf' });
  cancelled.markDispatched('c1');
  cancelled.markedCancelled('c1');
  assert.deepEqual(finalDownloadStatus(cancelled.all()), { zh: '传输已取消', en: 'Transfer cancelled' });

  const failed = new DownloadQueueState();
  addTask(failed, 'f1', { name: 'app.conf' });
  failed.markDispatched('f1');
  failed.markedFailed('f1', 'disk full');
  assert.equal(finalDownloadStatus(failed.all()), null);
});
