import assert from 'node:assert/strict';
import test from 'node:test';
import { FileActionController, type FileActionDeps } from '../frontend/src/features/files/actions.ts';
import { fileManagerPanelTemplate } from '../frontend/src/features/files/view.ts';
import { fileMtimeSeconds } from '../frontend/src/features/files/single-upload-controller.ts';
import type { LocalizedText, SFTPEntry } from '../frontend/src/features/files/model.ts';

interface HarnessOptions {
  prompts?: Array<string | null>;
  ready?: boolean;
  transferring?: boolean;
  selected?: SFTPEntry | null;
}

function createHarness(options: HarnessOptions = {}) {
  let ready = options.ready ?? true;
  let transferring = options.transferring ?? false;
  let selected = options.selected ?? null;
  const prompts = [...(options.prompts ?? [])];
  const sent: Array<Record<string, any>> = [];
  const errors: string[] = [];
  const statuses: LocalizedText[] = [];
  const pending = new Map<string, { generation: number; operation: string }>();
  let generation = 1;
  let created = 0;
  let refreshes = 0;
  const deps: FileActionDeps = {
    localize: (copy) => copy.zh,
    confirmAction: () => true,
    promptAction: async () => (prompts.length > 0 ? prompts.shift() ?? null : null),
    isReady: () => ready,
    hasTransfer: () => transferring,
    cwd: () => '/root',
    generation: () => generation,
    selectedEntry: () => selected,
    createRequest: (operation, path) => {
      const requestId = `req-${++created}`;
      pending.set(requestId, { generation, operation });
      sent.push({ __requestId: requestId, operation, path });
      return requestId;
    },
    deletePending: (requestId) => { pending.delete(requestId); },
    pendingOperation: (requestId) => pending.get(requestId),
    send: (message) => { sent.push(message as unknown as Record<string, any>); },
    setStatus: (copy) => { statuses.push(copy); },
    showError: (message) => { errors.push(message); },
    refresh: () => { refreshes++; },
  };
  const controller = new FileActionController(deps);
  return {
    controller,
    prompts,
    sent,
    errors,
    statuses,
    pending,
    get refreshes() { return refreshes; },
    get lastRequestId() { return `req-${created}`; },
    setReady(value: boolean) { ready = value; },
    setTransferring(value: boolean) { transferring = value; },
    setSelected(value: SFTPEntry | null) { selected = value; },
    bumpGeneration() { generation++; },
  };
}

const fileEntry = (name: string, extra: Partial<SFTPEntry> = {}): SFTPEntry => ({
  name, type: 'file', size: 10, mtime: 1, permissions: '0644', permissionsRaw: 0o100644,
  uid: 1000, gid: 50, owner: 'alice', group: 'staff', ...extra,
});

test('chown prompts owner/group with current values, validates numeric ids and sends sftp_chown', async () => {
  const harness = createHarness({ prompts: ['2000', '75'], selected: fileEntry('file.txt') });
  await harness.controller.chownSelected();
  const message = harness.sent.find((item) => item.type === 'sftp_chown');
  assert.deepEqual(message, { type: 'sftp_chown', requestId: 'req-1', path: '/root/file.txt', uid: 2000, gid: 75 });
  assert.equal(harness.statuses.at(-1)!.zh, '正在修改属主…');
  assert.equal(harness.errors.length, 0);

  // 留空 GID 表示沿用当前组，请求中省略 gid 由服务端读取 lstat。
  const blankGid = createHarness({ prompts: ['0', '   '], selected: fileEntry('dir', { type: 'directory' }) });
  await blankGid.controller.chownSelected();
  assert.deepEqual(blankGid.sent.find((item) => item.type === 'sftp_chown'), {
    type: 'sftp_chown', requestId: 'req-1', path: '/root/dir', uid: 0,
  });
});

test('chown rejects invalid uid/gid and unsupported selections without sending requests', async () => {
  const badUid = createHarness({ prompts: ['abc'], selected: fileEntry('a.txt') });
  await badUid.controller.chownSelected();
  assert.match(badUid.errors.at(-1)!, /UID/);
  assert.equal(badUid.sent.some((item) => item.type === 'sftp_chown'), false);

  const overflow = createHarness({ prompts: ['4294967296', '1'], selected: fileEntry('a.txt') });
  await overflow.controller.chownSelected();
  assert.match(overflow.errors.at(-1)!, /4294967295/);
  assert.equal(overflow.sent.some((item) => item.type === 'sftp_chown'), false);

  const badGid = createHarness({ prompts: ['1000', 'x'], selected: fileEntry('a.txt') });
  await badGid.controller.chownSelected();
  assert.match(badGid.errors.at(-1)!, /GID/);
  assert.equal(badGid.sent.some((item) => item.type === 'sftp_chown'), false);

  const cancelled = createHarness({ prompts: [null], selected: fileEntry('a.txt') });
  await cancelled.controller.chownSelected();
  assert.equal(cancelled.sent.some((item) => item.type === 'sftp_chown'), false);

  const meta = createHarness({ prompts: ['1000'], selected: fileEntry('link', { type: 'symlink' }) });
  await meta.controller.chownSelected();
  assert.equal(meta.sent.some((item) => item.type === 'sftp_chown'), false);

  const busy = createHarness({ transferring: true, prompts: ['1000', '50'], selected: fileEntry('a.txt') });
  await busy.controller.chownSelected();
  assert.equal(busy.sent.some((item) => item.type === 'sftp_chown'), false);
});

test('extract prompts target folder, resolves relative subfolders and rejects invalid targets', async () => {
  const harness = createHarness({ prompts: ['sub/dir'], selected: fileEntry('archive.ZIP') });
  await harness.controller.extractSelected();
  assert.deepEqual(harness.sent.find((item) => item.type === 'sftp_extract'), {
    type: 'sftp_extract', requestId: 'req-1', path: '/root/archive.ZIP', targetDir: '/root/sub/dir',
  });
  assert.equal(harness.statuses.at(-1)!.zh, '正在解压…');

  const absolute = createHarness({ prompts: ['/tmp/out'], selected: fileEntry('a.zip') });
  await absolute.controller.extractSelected();
  assert.equal(absolute.sent.find((item) => item.type === 'sftp_extract')!.targetDir, '/tmp/out');

  const invalid = createHarness({ prompts: ['../escape'], selected: fileEntry('a.zip') });
  await invalid.controller.extractSelected();
  assert.match(invalid.errors.at(-1)!, /解压目标目录无效/);
  assert.equal(invalid.sent.some((item) => item.type === 'sftp_extract'), false);

  const nonZip = createHarness({ prompts: ['/root'], selected: fileEntry('notes.txt') });
  await nonZip.controller.extractSelected();
  assert.equal(nonZip.sent.some((item) => item.type === 'sftp_extract'), false);

  const directory = createHarness({ prompts: ['/root'], selected: fileEntry('folder.zip', { type: 'directory' }) });
  await directory.controller.extractSelected();
  assert.equal(directory.sent.some((item) => item.type === 'sftp_extract'), false);
});

test('extract progress and mutation results update status/refresh only for matching pending requests', async () => {
  const harness = createHarness({ prompts: ['/root'], selected: fileEntry('a.zip') });
  await harness.controller.extractSelected();
  const requestId = harness.lastRequestId;
  harness.controller.handleExtractProgress({ type: 'sftp_extract_progress', requestId, processed: 2, total: 5 });
  assert.equal(harness.statuses.at(-1)!.zh, '正在解压（2/5）…');
  harness.controller.handleExtractProgress({ type: 'sftp_extract_progress', requestId: 'other', processed: 1, total: 9 });
  assert.equal(harness.statuses.at(-1)!.zh, '正在解压（2/5）…');
  harness.controller.handleMutationResult({ type: 'sftp_extract_result', requestId });
  assert.equal(harness.pending.size, 0);
  assert.equal(harness.refreshes, 1);
  assert.equal(harness.statuses.at(-1)!.zh, '操作完成');

  // stale generation result ignored.
  const stale = createHarness({ prompts: ['1000', '50'], selected: fileEntry('a.txt') });
  await stale.controller.chownSelected();
  const staleId = stale.lastRequestId;
  stale.bumpGeneration();
  stale.controller.handleMutationResult({ type: 'sftp_chown_result', requestId: staleId });
  assert.equal(stale.refreshes, 0);
  assert.equal(stale.pending.size, 1);
});

test('file view exposes chown and extract buttons with localized labels; mtime helper validates timestamps', () => {
  const template = fileManagerPanelTemplate();
  assert.match(template, /id="file-chown"[^>]*data-i18n-zh="修改属主"[^>]*data-i18n-en="Owner"/);
  assert.match(template, /id="file-extract"[^>]*data-i18n-zh="解压"[^>]*data-i18n-en="Extract"/);
  assert.equal(fileMtimeSeconds(1_700_000_000_000), 1_700_000_000);
  assert.equal(fileMtimeSeconds(0), undefined);
  assert.equal(fileMtimeSeconds(undefined), undefined);
  assert.equal(fileMtimeSeconds('x'), undefined);
  assert.equal(fileMtimeSeconds(0xffffffff * 1000 + 999), 0xffffffff);
  assert.equal(fileMtimeSeconds((0xffffffff + 1) * 1000), undefined);
});
