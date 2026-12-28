import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorSaveController, type EditorSaveHost } from '../frontend/src/features/files/editor-save.ts';
import type { EditorDocument, EditorUploadRequest } from '../frontend/src/features/files/editor-types.ts';
import type { FileEditor } from '../frontend/src/features/files/editor.ts';
import { MAX_EDITOR_FILE_SIZE } from '../frontend/src/features/files/language.ts';

const flush = async (): Promise<void> => {
  for (let index = 0; index < 8; index++) await Promise.resolve();
};

class FakeEditor {
  dirty = false;
  contentValue = '';
  saving = false;
  paused = false;
  keepDirtyOnSave = false;
  readonly failures: Array<{ message: string; keepPaused: boolean }> = [];
  readonly savedMtimes: Array<number | null> = [];

  isDirty(): boolean { return this.dirty; }
  content(): string { return this.contentValue; }
  isSaving(): boolean { return this.saving; }
  markSaving(): void { this.saving = true; }
  markSaved(mtime: number | null): void {
    this.saving = false;
    this.savedMtimes.push(mtime);
    if (!this.keepDirtyOnSave) this.dirty = false;
    this.paused = mtime === null;
  }
  markSaveFailed(message: string, keepPaused = false): void {
    this.saving = false;
    this.failures.push({ message, keepPaused });
    this.paused = keepPaused;
  }
  pauseAutosave(): void { this.paused = true; }
  isAutosavePaused(): boolean { return this.paused; }
}

function createHarness() {
  let editor: FakeEditor | null = new FakeEditor();
  const doc: EditorDocument = { path: '/root/README.md', name: 'README.md', content: 'remote', mtime: 100 };
  let ready = true;
  let socketOpen = true;
  let transferBusy = false;
  let confirmLeaveAnswer = true;
  let closed = 0;
  let confirmLeaveCalls = 0;
  const uploads: EditorUploadRequest[] = [];
  const errors: string[] = [];
  const confirmCalls: string[] = [];
  const confirmAnswers: Array<boolean | Promise<boolean>> = [];
  const reloaded: FakeEditor[] = [];

  const deps: EditorSaveHost['deps'] = {
    localize: (copy) => copy.zh,
    confirmAction: (message) => {
      confirmCalls.push(message);
      const answer = confirmAnswers.shift();
      return answer ?? false;
    },
    isReady: () => ready,
    isSocketOpen: () => socketOpen,
    hasTransfer: () => transferBusy,
    beginEditorUpload: (request) => { uploads.push(request); },
    showError: (message) => { errors.push(message); },
  };
  const host: EditorSaveHost = {
    deps,
    editor: () => editor as unknown as FileEditor | null,
    document: () => (editor ? doc : null),
    close: () => { closed++; },
    confirmLeave: () => { confirmLeaveCalls++; return confirmLeaveAnswer; },
    reloadEditor: (target) => { reloaded.push(target as unknown as FakeEditor); },
  };
  const controller = new EditorSaveController(host);
  return {
    controller,
    doc,
    uploads,
    errors,
    confirmCalls,
    confirmAnswers,
    reloaded,
    get editor() { return editor; },
    setEditor(value: FakeEditor | null) { editor = value; },
    get closed() { return closed; },
    get confirmLeaveCalls() { return confirmLeaveCalls; },
    setReady(value: boolean) { ready = value; },
    setSocketOpen(value: boolean) { socketOpen = value; },
    setTransferBusy(value: boolean) { transferBusy = value; },
    setConfirmLeaveAnswer(value: boolean) { confirmLeaveAnswer = value; },
  };
}

test('保存前置校验：未连接、通道占用、超限与未知基线分别返回失败/重试且不改远端', async () => {
  const harness = createHarness();
  harness.setEditor(null);
  assert.equal(harness.controller.save('x'), 'failed', '无编辑器直接失败');

  harness.setEditor(new FakeEditor());
  harness.setReady(false);
  assert.equal(harness.controller.save('x'), 'failed');
  assert.match(harness.editor!.failures.at(-1)!.message, /SFTP 连接已断开/);
  assert.equal(harness.uploads.length, 0);

  harness.setReady(true);
  harness.setSocketOpen(false);
  assert.equal(harness.controller.save('x'), 'failed');
  assert.equal(harness.uploads.length, 0);

  harness.setSocketOpen(true);
  harness.setTransferBusy(true);
  assert.equal(harness.controller.save('auto', undefined, 'auto'), 'retry');
  assert.equal(harness.uploads.length, 0);
  const failedManual = harness.controller.save('manual');
  assert.equal(failedManual, 'failed');
  assert.match(harness.editor!.failures.at(-1)!.message, /已有传输进行中/);
  harness.editor!.saving = true;
  assert.equal(harness.controller.save('manual-while-saving'), 'retry');
  harness.editor!.saving = false;
  harness.setTransferBusy(false);

  assert.equal(harness.controller.save('x'.repeat(MAX_EDITOR_FILE_SIZE + 1)), 'failed');
  assert.match(harness.editor!.failures.at(-1)!.message, /2 MiB/);
  assert.equal(harness.uploads.length, 0);

  // 未知基线（mtime = -1）：自动保存只暂停；手动保存弹出冲突确认。
  harness.doc.mtime = -1;
  assert.equal(harness.controller.save('auto-save', undefined, 'auto'), 'failed');
  assert.equal(harness.editor!.paused, true);
  assert.equal(harness.confirmCalls.length, 0);

  harness.editor!.paused = false;
  harness.confirmAnswers.push(false);
  assert.equal(harness.controller.save('manual-save'), 'failed');
  await flush();
  assert.equal(harness.confirmCalls.length, 1);
  assert.equal(harness.editor!.paused, true);
  assert.equal(harness.editor!.failures.at(-1)!.message, '保存已取消：远端版本较新。');
  assert.equal(harness.editor!.failures.at(-1)!.keepPaused, true);
  assert.equal(harness.uploads.length, 0);
});

test('保存启动上传并携带 mtime 基线；完成后回填基线并唤醒等待中的关闭/断开流程', async () => {
  const harness = createHarness();
  const editor = harness.editor!;
  editor.dirty = true;
  editor.contentValue = 'hello';

  assert.equal(harness.controller.save('hello'), 'started');
  assert.equal(editor.saving, true);
  assert.equal(harness.uploads.length, 1);
  const upload = harness.uploads[0]!;
  assert.equal(upload.path, '/root/README.md');
  assert.equal(upload.name, 'README.md');
  assert.equal(upload.content, 'hello');
  assert.equal(upload.autoSave, false);
  assert.equal(upload.expectedMtime, 100);
  assert.equal(upload.source.size, 5);
  assert.equal(new TextDecoder().decode(await upload.source.slice(0, 5)), 'hello');

  const prepared = harness.controller.prepareDisconnect();
  assert.strictEqual(harness.controller.prepareDisconnect(), prepared, '重复断开复用同一次保存');

  harness.controller.completeSave(250);
  assert.equal(await prepared, true);
  assert.equal(harness.doc.mtime, 250);
  assert.deepEqual(editor.savedMtimes, [250]);
  assert.equal(editor.isDirty(), false);

  // 保存返回空 mtime：基线标为未知，下一次自动保存交由冲突确认。
  assert.equal(harness.controller.save('again', undefined, 'auto'), 'started');
  harness.controller.completeSave(null);
  assert.equal(harness.doc.mtime, -1);
  assert.equal(editor.paused, true);
});

test('关闭编辑器：干净直接关、已保存后关、保存失败与确认流程按结果决定是否关闭', async () => {
  let harness = createHarness();
  harness.setEditor(null as unknown as FakeEditor);
  await harness.controller.requestCloseEditor();
  assert.equal(harness.closed, 0);

  harness = createHarness();
  harness.editor!.dirty = false;
  await harness.controller.requestCloseEditor();
  assert.equal(harness.closed, 1);
  assert.equal(harness.confirmCalls.length, 0);

  // 有未保存修改：flush 自动保存成功后关闭。
  harness = createHarness();
  harness.editor!.dirty = true;
  harness.editor!.contentValue = 'draft';
  const closing = harness.controller.requestCloseEditor();
  assert.equal(harness.uploads.length, 1);
  harness.controller.completeSave(300);
  await closing;
  assert.equal(harness.closed, 1);
  assert.equal(harness.doc.mtime, 300);

  // 通道不可用（未连接）且用户拒绝丢弃：保持打开。
  harness = createHarness();
  harness.editor!.dirty = true;
  harness.setReady(false);
  harness.confirmAnswers.push(false);
  await harness.controller.requestCloseEditor();
  assert.equal(harness.closed, 0);
  assert.equal(harness.confirmCalls.length, 1);
  assert.match(harness.confirmCalls[0]!, /未保存的修改/);

  // 同一场景用户确认关闭：执行关闭。
  harness.confirmAnswers.push(true);
  await harness.controller.requestCloseEditor();
  assert.equal(harness.closed, 1);

  // 保存过程中切换了编辑器：迟到结果不得关闭新编辑器。
  harness = createHarness();
  harness.editor!.dirty = true;
  const oldEditor = harness.editor!;
  const pendingClose = harness.controller.requestCloseEditor();
  const replacement = new FakeEditor();
  harness.setEditor(replacement);
  harness.controller.completeSave(400);
  await pendingClose;
  assert.notEqual(harness.editor, oldEditor);
  assert.equal(harness.closed, 0);
});

test('mtime 冲突：手动/自动保存均暂停并确认，覆盖强制写 null 基线，取消按来源保留或重载', async () => {
  // 手动保存冲突 -> 覆盖。
  let harness = createHarness();
  harness.editor!.dirty = true;
  harness.editor!.contentValue = 'local';
  harness.confirmAnswers.push(true);
  harness.controller.handleSaveError(true, false, 'conflict');
  await flush();
  assert.equal(harness.errors.length, 1);
  assert.equal(harness.uploads.length, 1);
  assert.equal(harness.uploads[0]!.expectedMtime, null);
  assert.equal(harness.uploads[0]!.autoSave, false);

  // 手动保存冲突 -> 取消：保留草稿，自动保存保持暂停。
  harness = createHarness();
  harness.editor!.dirty = true;
  harness.confirmAnswers.push(false);
  harness.controller.handleSaveError(true, false, 'conflict');
  await flush();
  assert.equal(harness.uploads.length, 0);
  assert.equal(harness.editor!.paused, true);
  assert.equal(harness.editor!.failures.at(-1)!.keepPaused, true);

  // 自动保存冲突 -> 覆盖：以自动保存来源重试。
  harness = createHarness();
  harness.confirmAnswers.push(true);
  harness.controller.handleSaveError(true, true, 'conflict');
  await flush();
  assert.equal(harness.uploads.length, 1);
  assert.equal(harness.uploads[0]!.expectedMtime, null);
  assert.equal(harness.uploads[0]!.autoSave, true);

  // 自动保存冲突 -> 以远端为准：重新载入编辑器且不再上传。
  harness = createHarness();
  harness.confirmAnswers.push(false);
  harness.controller.handleSaveError(true, true, 'conflict');
  await flush();
  assert.equal(harness.uploads.length, 0);
  assert.equal(harness.reloaded.length, 1);

  // 非冲突错误：提示并标记保存失败，不弹冲突确认。
  harness = createHarness();
  harness.controller.handleSaveError(false, false, 'disk full');
  assert.equal(harness.errors.at(-1), 'disk full');
  assert.equal(harness.editor!.failures.at(-1)!.message, 'disk full');
  assert.equal(harness.confirmCalls.length, 0);
  assert.equal(harness.uploads.length, 0);
});

test('断开前准备：干净直接通过，保存失败阻止断开，冲突暂停/不可用走离开确认', async () => {
  let harness = createHarness();
  harness.setEditor(null as unknown as FakeEditor);
  assert.equal(await harness.controller.prepareDisconnect(), true);

  harness = createHarness();
  assert.equal(await harness.controller.prepareDisconnect(), true);
  assert.equal(harness.confirmLeaveCalls, 0);

  // 保存失败（传输被中断）必须阻止断开。
  harness = createHarness();
  harness.editor!.dirty = true;
  harness.editor!.contentValue = 'unsaved';
  const failed = harness.controller.prepareDisconnect();
  assert.equal(harness.uploads.length, 1);
  harness.controller.handleTransferAborted();
  assert.equal(await failed, false);
  assert.equal(harness.confirmLeaveCalls, 0);
  assert.match(harness.editor!.failures.at(-1)!.message, /保存未完成/);

  // 连接不可用：不能自动保存，交由离开确认。
  harness = createHarness();
  harness.editor!.dirty = true;
  harness.setReady(false);
  harness.setConfirmLeaveAnswer(false);
  assert.equal(await harness.controller.prepareDisconnect(), false);
  assert.equal(harness.confirmLeaveCalls, 1);
  harness.setConfirmLeaveAnswer(true);
  assert.equal(await harness.controller.prepareDisconnect(), true);

  // 冲突暂停：同样走离开确认。
  harness = createHarness();
  harness.editor!.dirty = true;
  harness.editor!.paused = true;
  harness.setConfirmLeaveAnswer(true);
  assert.equal(await harness.controller.prepareDisconnect(), true);
  assert.equal(harness.confirmLeaveCalls, 1);
  assert.equal(harness.uploads.length, 0);

  // 冲突确认框仍打开时直接拒绝断开，避免叠加第二个确认框。
  harness = createHarness();
  harness.editor!.dirty = true;
  let resolveConflict!: (value: boolean) => void;
  harness.confirmAnswers.push(new Promise<boolean>((resolve) => { resolveConflict = resolve; }));
  harness.controller.handleSaveError(true, false, 'conflict');
  assert.equal(await harness.controller.prepareDisconnect(), false);
  assert.equal(harness.confirmLeaveCalls, 0);
  resolveConflict(false);
  await flush();
});

test('保存完成前编辑器仍未干净时 flush 会继续提交下一轮保存，直到干净或达到上限', async () => {
  const harness = createHarness();
  const editor = harness.editor!;
  editor.dirty = true;
  editor.contentValue = 'merged edit';
  editor.keepDirtyOnSave = true;

  assert.equal(harness.controller.save('merged edit', undefined, 'auto'), 'started');
  const prepared = harness.controller.prepareDisconnect();
  harness.controller.completeSave(500);
  await flush();
  // 第一次保存期间仍有未保存输入：flush 发现仍 dirty，立即再保存一次。
  assert.equal(harness.uploads.length, 2);
  editor.keepDirtyOnSave = false;
  editor.contentValue = 'final';
  harness.controller.completeSave(501);
  assert.equal(await prepared, true);
  assert.equal(harness.uploads.length, 2);
  assert.equal(editor.isDirty(), false);
  assert.equal(harness.doc.mtime, 501);
});
