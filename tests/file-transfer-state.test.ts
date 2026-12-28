import assert from 'node:assert/strict';
import test from 'node:test';
import { SingleUploadController } from '../frontend/src/features/files/single-upload-controller.ts';
import type { FileTransferDeps, TransferHost } from '../frontend/src/features/files/transfer-types.ts';
import { MAX_SFTP_UPLOAD_SIZE, SFTP_UPLOAD_CHUNK_SIZE, type SFTPEntry } from '../frontend/src/features/files/model.ts';

function fakeFile(name: string, content: Uint8Array): File {
  return {
    name,
    size: content.length,
    slice(start: number, end: number) {
      const part = content.slice(start, end);
      return {
        async arrayBuffer() {
          return part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength);
        },
      };
    },
  } as unknown as File;
}

function createHarness() {
  let ready = true;
  let socketOpen = true;
  let generation = 1;
  let busy = false;
  let existing: SFTPEntry | null = null;
  let confirmResult: boolean | Promise<boolean> = true;
  let confirmError: Error | null = null;
  let folderRoot: string | null = null;
  const sent: Array<Record<string, any>> = [];
  const binaries: ArrayBuffer[] = [];
  const errors: string[] = [];
  const statuses: string[] = [];
  const deleted: string[] = [];
  const aborted: boolean[] = [];
  const failed: string[] = [];
  const progress: Array<{ operation: string; name: string; percent: number }> = [];
  const requests: string[] = [];
  let controlsUpdated = 0;
  let progressLanguageUpdated = 0;

  const deps: FileTransferDeps = {
    localize: (copy) => copy.zh,
    confirmAction: async () => {
      if (confirmError) throw confirmError;
      return confirmResult;
    },
    isReady: () => ready,
    isSocketOpen: () => socketOpen,
    generation: () => generation,
    cwd: () => '/root',
    hasEditorActivity: () => false,
    selectedEntry: () => null,
    findListedEntry: (path) => (existing && `/root/${existing.name}` === path ? existing : null),
    updateListedEntry: () => undefined,
    refresh: () => undefined,
    setListNotice: () => undefined,
    hasActiveListRequest: () => false,
    createRequest: (operation, path) => {
      const requestId = `${generation}-${requests.length + 1}-${operation}`;
      requests.push(`${operation}:${path}`);
      return requestId;
    },
    deletePending: (requestId) => { deleted.push(requestId); },
    send: (message) => { sent.push(message as unknown as Record<string, any>); },
    sendBinary: (buffer) => { binaries.push(buffer); },
    showError: (message) => { errors.push(message); },
    setStatus: (copy) => { statuses.push(copy.zh); },
    updateControls: () => { controlsUpdated++; },
    showProgress: (operation, name, percent) => { progress.push({ operation, name, percent }); },
    hideProgress: () => undefined,
    updateProgressLanguage: () => { progressLanguageUpdated++; },
    downloadUrl: () => null,
    openDownload: () => undefined,
    completeEditorSave: () => undefined,
    abortEditorSave: () => undefined,
    handleEditorSaveError: () => undefined,
  };
  let controller!: SingleUploadController;
  const host: TransferHost = {
    isBusy: () => busy,
    abort: (updateControls) => { aborted.push(updateControls); controller.abort(); },
    failTransfer: (message) => { failed.push(message); },
  };
  controller = new SingleUploadController(deps, host, () => folderRoot);
  return {
    controller,
    sent,
    binaries,
    errors,
    statuses,
    deleted,
    aborted,
    failed,
    progress,
    requests,
    get controlsUpdated() { return controlsUpdated; },
    get progressLanguageUpdated() { return progressLanguageUpdated; },
    setReady(value: boolean) { ready = value; },
    setSocketOpen(value: boolean) { socketOpen = value; },
    setBusy(value: boolean) { busy = value; },
    setExisting(value: SFTPEntry | null) { existing = value; },
    setConfirmResult(value: boolean | Promise<boolean>) { confirmResult = value; },
    setConfirmError(value: Error | null) { confirmError = value; },
    setFolderRoot(value: string | null) { folderRoot = value; },
    bumpGeneration() { generation++; },
  };
}

test('上传前置校验：未就绪/忙/超限/无效文件名不发起请求，确认覆盖与代际竞态生效', async () => {
  let harness = createHarness();
  harness.setReady(false);
  await harness.controller.upload(fakeFile('a.txt', new Uint8Array([1])));
  assert.equal(harness.sent.length, 0);

  harness = createHarness();
  harness.setBusy(true);
  await harness.controller.upload(fakeFile('a.txt', new Uint8Array([1])));
  assert.equal(harness.sent.length, 0);

  harness = createHarness();
  const huge = { name: 'huge.bin', size: MAX_SFTP_UPLOAD_SIZE + 1, slice: () => { throw new Error('must not slice'); } } as unknown as File;
  await harness.controller.upload(huge);
  assert.match(harness.errors.at(-1)!, /2 GiB/);
  assert.equal(harness.sent.length, 0);

  harness = createHarness();
  await harness.controller.upload({ ...fakeFile('a.txt', new Uint8Array([1])), name: '../escape' } as File, 'relative/bad');
  assert.match(harness.errors.at(-1)!, /文件名无效/);
  assert.equal(harness.sent.length, 0);

  // 已存在同名文件：拒绝覆盖则不上传。
  harness = createHarness();
  harness.setExisting({ name: 'a.txt', type: 'file', size: 1, mtime: 1, permissions: '0644' });
  harness.setConfirmResult(false);
  await harness.controller.upload(fakeFile('a.txt', new Uint8Array([1])));
  assert.equal(harness.sent.length, 0);
  assert.equal(harness.controller.hasWork(), false);

  // 确认覆盖。
  harness.setConfirmResult(true);
  await harness.controller.upload(fakeFile('a.txt', new Uint8Array([1])));
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0]!.type, 'sftp_upload_start');
  assert.equal(harness.sent[0]!.overwrite, true);
  assert.equal(harness.sent[0]!.path, '/root/a.txt');

  // 确认失败提示错误并清理确认标记。
  harness = createHarness();
  harness.setExisting({ name: 'a.txt', type: 'file', size: 1, mtime: 1, permissions: '0644' });
  harness.setConfirmError(new Error('dialog failed'));
  await harness.controller.upload(fakeFile('a.txt', new Uint8Array([1])));
  assert.match(harness.errors.at(-1)!, /无法确认是否覆盖/);
  assert.equal(harness.controller.isConfirmationPending(), false);
  assert.equal(harness.sent.length, 0);

  // 确认对话框打开期间切换了连接代际：旧请求不得继续上传。
  harness = createHarness();
  harness.setExisting({ name: 'a.txt', type: 'file', size: 1, mtime: 1, permissions: '0644' });
  let resolveConfirm!: (value: boolean) => void;
  harness.setConfirmResult(new Promise<boolean>((resolve) => { resolveConfirm = resolve; }));
  const pending = harness.controller.upload(fakeFile('a.txt', new Uint8Array([1])));
  assert.equal(harness.controller.isConfirmationPending(), true);
  harness.bumpGeneration();
  resolveConfirm(true);
  await pending;
  assert.equal(harness.sent.length, 0);
});

test('上传状态机：就绪后分块发送、确认进度匹配才提交结束，错序 ACK 立即取消', async () => {
  const harness = createHarness();
  const content = new Uint8Array(SFTP_UPLOAD_CHUNK_SIZE + 4);
  content.fill(7);
  await harness.controller.upload(fakeFile('big.bin', content), '/root/big.bin');
  const start = harness.sent[0]!;
  assert.equal(start.type, 'sftp_upload_start');
  assert.equal(start.size, content.length);
  const requestId = start.requestId;
  assert.equal(harness.controller.requestId(), requestId);
  assert.equal(harness.progress.at(-1)!.percent, 0);

  await harness.controller.handleUploadReady({ requestId, offset: 0, maxInFlightChunks: 1 });
  assert.equal(harness.binaries.length, 1);
  assert.equal(harness.binaries[0]!.byteLength, SFTP_UPLOAD_CHUNK_SIZE);
  assert.equal(harness.sent.some((message) => message.type === 'sftp_upload_end'), false);

  await harness.controller.handleUploadProgress({ requestId, loaded: SFTP_UPLOAD_CHUNK_SIZE });
  assert.equal(harness.binaries.length, 2);
  assert.equal(harness.binaries[1]!.byteLength, 4);
  assert.ok(harness.progress.at(-1)!.percent > 99);
  assert.equal(harness.controller.isEndSent(), false);

  await harness.controller.handleUploadProgress({ requestId, loaded: content.length });
  assert.equal(harness.sent.filter((message) => message.type === 'sftp_upload_end').length, 1);
  assert.equal(harness.controller.isEndSent(), true);

  // 错序 ACK：取消并失败，不再发送后续数据。
  const mismatch = createHarness();
  await mismatch.controller.upload(fakeFile('big.bin', content), '/root/big.bin');
  const mismatchId = mismatch.sent[0]!.requestId;
  await mismatch.controller.handleUploadReady({ requestId: mismatchId, offset: 0, maxInFlightChunks: 1 });
  await mismatch.controller.handleUploadProgress({ requestId: mismatchId, loaded: 12 });
  assert.equal(mismatch.sent.at(-1)!.type, 'sftp_upload_cancel');
  assert.match(mismatch.failed.at(-1)!, /上传确认进度不匹配/);
  assert.equal(mismatch.controller.current()!.cancelSent, true);
});

test('服务端偏移异常、断线续传与恢复：错误偏移失败，resume 重新协商并保留偏移', async () => {
  const harness = createHarness();
  await harness.controller.upload(fakeFile('a.txt', new Uint8Array(10)), '/root/a.txt');
  const start = harness.sent[0]!;
  await harness.controller.handleUploadReady({ requestId: start.requestId, offset: 99, maxInFlightChunks: 1 });
  assert.equal(harness.sent.at(-1)!.type, 'sftp_upload_cancel');
  assert.match(harness.failed.at(-1)!, /半文件与本地文件大小不一致/);
  assert.equal(harness.controller.current()!.readyForData, true);

  // 正常续传：resume 清空发送状态并发送带 resume 标记的 start。
  const resumed = createHarness();
  await resumed.controller.upload(fakeFile('a.txt', new Uint8Array(10)), '/root/a.txt');
  const resumedStart = resumed.sent[0]!;
  await resumed.controller.handleUploadReady({ requestId: resumedStart.requestId, offset: 0, maxInFlightChunks: 1 });
  const state = resumed.controller.current()!;
  state.acknowledged = 5;
  state.sent = 10;
  state.pendingEnds = [10];
  state.endSent = true;
  resumed.bumpGeneration();
  assert.equal(resumed.controller.matchUpload({ requestId: resumedStart.requestId }), null, '旧代际消息不匹配');
  assert.equal(resumed.controller.resume(), true);
  const resumeStart = resumed.sent.at(-1)!;
  assert.equal(resumeStart.type, 'sftp_upload_start');
  assert.equal(resumeStart.resume, true);
  assert.equal(state.generation, 2);
  assert.equal(state.sent, 10);
  assert.equal(state.acknowledged, 5);
  assert.equal(state.endSent, false);
  assert.equal(state.readyForData, false);
  assert.match(resumed.statuses.at(-1)!, /正在续传/);
  assert.ok(resumed.progressLanguageUpdated > 0);

  // 连接重置不保留传输时只清理确认标记，保留传输时把状态挂到新代际。
  const reset = createHarness();
  await reset.controller.upload(fakeFile('a.txt', new Uint8Array(1)), '/root/a.txt');
  reset.bumpGeneration();
  reset.controller.handleConnectionReset(true);
  assert.equal(reset.controller.current()!.generation, 2);
  reset.controller.handleConnectionReset(false);
  assert.equal(reset.controller.current()!.generation, 2);
});

test('编辑器保存复用上传通道：携带 expectedMtime/autoSave，取消与中断正确收尾', async () => {
  const harness = createHarness();
  harness.controller.beginEditorUpload({
    path: '/root/README.md',
    name: 'README.md',
    content: 'hello',
    autoSave: true,
    expectedMtime: 123,
    source: { name: 'README.md', size: 5, slice: async () => new Uint8Array([104, 101, 108, 108, 111]).buffer },
  });
  const start = harness.sent[0]!;
  assert.equal(start.type, 'sftp_upload_start');
  assert.equal(start.expectedMtime, 123);
  assert.equal(start.overwrite, true);
  assert.equal(harness.controller.current()!.editorContent, 'hello');
  assert.equal(harness.controller.current()!.autoSave, true);
  assert.equal(harness.progress.at(-1)!.name, 'README.md');

  // 用户取消：cancelling 标记下等待服务端确认后统一 abort 并清理。
  harness.controller.current()!.cancelling = true;
  harness.controller.current()!.readyForData = true;
  assert.equal(harness.controller.cancelling(), true);
  harness.controller.handleTransferCancelled({ requestId: start.requestId });
  assert.deepEqual(harness.deleted, [start.requestId]);
  assert.deepEqual(harness.aborted, [true]);
  assert.deepEqual(harness.statuses, ['传输已取消']);
  assert.equal(harness.controller.hasWork(), false);

  // 非取消状态收到 transfer_cancelled 不清理。
  const stale = createHarness();
  stale.controller.beginEditorUpload({
    path: '/root/a.txt', name: 'a.txt', content: 'x', autoSave: false, expectedMtime: null,
    source: { name: 'a.txt', size: 1, slice: async () => new Uint8Array([120]).buffer },
  });
  const staleId = stale.sent[0]!.requestId;
  stale.controller.handleTransferCancelled({ requestId: staleId });
  assert.equal(stale.controller.hasWork(), true);
  assert.deepEqual(stale.aborted, []);

  // abort 返回是否中断了编辑器保存。
  assert.equal(stale.controller.abort(), true);
  assert.equal(stale.controller.hasWork(), false);
  const plain = createHarness();
  assert.equal(plain.controller.abort(), false);
});
