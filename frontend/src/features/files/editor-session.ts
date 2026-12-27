import type { SftpClientMessage } from '../../../../src/shared/protocol';
import { TextReadBuffer } from './text-buffer';
import { MAX_EDITOR_FILE_SIZE, isEditableTextFile } from './language';
import type { FileEditor } from './editor';
import type { EditorDocument, EditorSaveResult } from './editor-types';
import { expectedMtimeFor, nextMtimeBaseline } from './mtime';
import {
  joinPath, normalizePath, numberValue, transferSize,
  type JsonRecord, type LocalizedText, type SFTPEntry,
} from './model';
import type { FileManagerElements } from './elements';

const EDITOR_LEAVE_COPY: LocalizedText = {
  zh: '编辑器中有未保存的修改，继续将丢失这些修改。仍要继续吗？',
  en: 'The editor has unsaved changes. Continue and lose them?',
};

export interface EditorUploadRequest {
  path: string;
  name: string;
  content: string;
  autoSave: boolean;
  expectedMtime: number | null;
  source: {
    name: string;
    size: number;
    slice(start: number, end: number): Promise<ArrayBuffer>;
  };
}

export interface FileEditorSessionDeps {
  elements: Pick<FileManagerElements, 'panel' | 'error'>;
  localize(copy: LocalizedText): string;
  confirmAction(message: string): boolean | Promise<boolean>;
  isReady(): boolean;
  isSocketOpen(): boolean;
  generation(): number;
  cwd(): string;
  hasTransfer(): boolean;
  selectedEntry(): SFTPEntry | null;
  createRequest(operation: string, path: string): string;
  deletePending(requestId: string): void;
  send(message: SftpClientMessage): void;
  reportServerError(message: JsonRecord): void;
  setStatus(copy: LocalizedText): void;
  showError(message: string): void;
  updateControls(): void;
  beginEditorUpload(request: EditorUploadRequest): void;
}

/** 在线编辑会话：打开、保存、冲突处理、关闭 / 断开前自动保存。 */
export class FileEditorSession {
  private readonly deps: FileEditorSessionDeps;
  private editor: FileEditor | null = null;
  private textRead: TextReadBuffer | null = null;
  private editorDocument: EditorDocument | null = null;
  /** 正在读取的文本文件请求；与 pending 里的 readText 对应。 */
  private editorRequest: { requestId: string; path: string; name: string } | null = null;
  /** 冲突后「以远端为准」的读取请求。 */
  private reloadRequest: { requestId: string; path: string } | null = null;
  /** 正在进行的编辑器保存；关闭 / 断开前的 flush 用它等待结果。 */
  private activeEditorSave: { promise: Promise<boolean>; resolve: (completed: boolean) => void } | null = null;
  /** 冲突确认框正开着：关闭 / 断开不要在同一次交互里再弹第二个确认。 */
  private conflictPending = false;
  private disconnectPreparation: Promise<boolean> | null = null;

  constructor(deps: FileEditorSessionDeps) {
    this.deps = deps;
  }

  hasUnsavedChanges(): boolean {
    return this.editor?.isDirty() === true || this.editor?.isSaving() === true;
  }

  hasSession(): boolean {
    return this.editor !== null;
  }

  hasPendingActivity(): boolean {
    return this.editorRequest !== null || this.reloadRequest !== null || this.textRead !== null;
  }

  setLanguage(): void {
    this.editor?.setLanguage();
  }

  cancelAutosave(): void {
    this.editor?.cancelAutosave();
  }

  /** 连接重建或关闭时丢弃在途的读取请求，但保留已经打开的编辑器。 */
  resetRequests(): void {
    this.editorRequest = null;
    this.reloadRequest = null;
    this.textRead = null;
  }

  /** 切目录后，还在途中的「打开编辑器」请求过期，避免迟到结果在新目录里弹出编辑器。 */
  cancelOpenRequest(): void {
    if (!this.editorRequest) return;
    this.deps.deletePending(this.editorRequest.requestId);
    this.editorRequest = null;
    this.deps.updateControls();
  }

  close(): void {
    if (!this.editor) return;
    const editor = this.editor;
    // 关掉编辑器后迟到的「以远端为准」读取不再有意义，连 pending 一起丢掉，
    // 否则它的失败会被当成普通错误弹到已经关闭的页面上。
    if (this.reloadRequest) this.deps.deletePending(this.reloadRequest.requestId);
    this.reloadRequest = null;
    this.editor = null;
    this.editorDocument = null;
    // 先把「编辑」按钮恢复成可用，destroy() 才把焦点还得到打开编辑器前的元素上。
    this.deps.updateControls();
    editor.destroy();
  }

  canEdit(entry: SFTPEntry): boolean {
    if (entry.type !== 'file' || !isEditableTextFile(entry.name)) return false;
    const size = transferSize(entry.size);
    return size !== null && size <= MAX_EDITOR_FILE_SIZE;
  }

  editHint(entry: SFTPEntry | null): string {
    if (!entry || entry.type !== 'file') {
      return this.deps.localize({ zh: '仅文本文件支持在线编辑', en: 'Only text files can be edited online' });
    }
    if (!isEditableTextFile(entry.name)) {
      return this.deps.localize({ zh: '该类型不支持在线编辑，请下载后查看', en: 'This file type cannot be edited online; download it instead' });
    }
    return this.deps.localize({ zh: '文件超过 2 MiB，无法在线编辑', en: 'Files larger than 2 MiB cannot be edited online' });
  }

  editSelected(): void {
    const entry = this.deps.selectedEntry();
    if (!entry) return;
    if (!this.canEdit(entry)) {
      this.deps.showError(this.editHint(entry));
      return;
    }
    this.openEntry(entry);
  }

  openEntry(entry: SFTPEntry): void {
    void this.openEditor(entry);
  }

  async confirmDiscard(): Promise<boolean> {
    if (!this.editor?.isDirty()) return true;
    const answer = this.deps.confirmAction(this.deps.localize(EDITOR_LEAVE_COPY));
    return typeof answer === 'boolean' ? answer : await answer;
  }

  confirmLeave(): boolean {
    if (!this.editor?.isDirty()) return true;
    // confirmAction 默认是同步的 window.confirm；异步实现无法阻塞同步导航，按「停留」处理以避免丢改动。
    return this.deps.confirmAction(this.deps.localize(EDITOR_LEAVE_COPY)) === true;
  }

  startTextRead(requestId: string): void {
    this.textRead = new TextReadBuffer(requestId, MAX_EDITOR_FILE_SIZE);
  }

  discardTextRead(requestId: string): void {
    if (this.textRead?.requestId === requestId) this.textRead = null;
  }

  async handleTextResult(message: JsonRecord): Promise<void> {
    const read = this.textRead;
    if (!read || read.requestId !== message.requestId) return;
    this.textRead = null;
    try { message.content = read.finish(numberValue(message.size)); }
    catch (error) {
      this.deps.reportServerError({ type: 'sftp_error', requestId: message.requestId, message: String(error) });
      return;
    }
    if (this.reloadRequest && message.requestId === this.reloadRequest.requestId) {
      this.handleReloadResult(message);
      return;
    }
    await this.handleReadTextResult(message);
  }

  async handleBinary(
    data: ArrayBuffer | ArrayBufferView | Blob,
    generation: number,
  ): Promise<boolean> {
    const read = this.textRead;
    if (!read) return false;
    const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer())
      : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
    if (generation !== this.deps.generation() || read !== this.textRead) return true;
    try { read.append(bytes); }
    catch (error) {
      this.deps.send({ type: 'sftp_download_cancel', requestId: read.requestId });
      this.deps.reportServerError({ type: 'sftp_error', requestId: read.requestId, message: String(error) });
    }
    return true;
  }

  /** 打开编辑器 / 读取文本失败：清掉请求并提示可读原因。 */
  handleReadError(requestId: string, operation: string | undefined, message: JsonRecord): boolean {
    const matches = operation === 'readText'
      || (requestId !== '' && this.editorRequest?.requestId === requestId);
    if (!matches) return false;
    if (requestId) this.deps.deletePending(requestId);
    this.editorRequest = null;
    this.deps.showError(this.textErrorCopy(message));
    this.deps.updateControls();
    return true;
  }

  /** 冲突后「以远端为准」的重新读取失败：保留草稿与暂停状态，只报错。 */
  handleReloadError(requestId: string, message: JsonRecord): boolean {
    if (!this.reloadRequest || requestId !== this.reloadRequest.requestId) return false;
    if (requestId) this.deps.deletePending(requestId);
    this.reloadRequest = null;
    const reason = typeof message.message === 'string' && message.message
      ? message.message
      : this.deps.localize({ zh: '无法读取远端版本。', en: 'Could not read the remote version.' });
    this.editor?.markSaveFailed(reason, true);
    this.deps.showError(reason);
    return true;
  }

  handleSaveError(conflict: boolean, fromAutosave: boolean, serverMessage: string): void {
    if (conflict) {
      void this.handleEditorConflict(fromAutosave);
      return;
    }
    this.editor?.markSaveFailed(serverMessage);
    this.deps.showError(serverMessage);
  }

  completeSave(mtime: number | null): void {
    if (this.editor && this.editorDocument) {
      // An unavailable post-save version pauses automatic writes until explicitly resolved.
      this.editorDocument.mtime = nextMtimeBaseline(mtime);
      this.editor.markSaved(mtime);
    }
    this.completeEditorSave(true);
  }

  handleTransferAborted(): void {
    this.editor?.markSaveFailed(this.deps.localize({
      zh: '保存未完成，连接或传输已中断。',
      en: 'The save did not complete: the connection or transfer was interrupted.',
    }));
    this.completeEditorSave(false);
  }

  /**
   * 断开 / 切换主机前调用：有未保存改动先自动保存。
   * 自动保存因冲突暂停时沿用一期的确认流程；真正保存失败则阻止断开。
   */
  prepareDisconnect(): Promise<boolean> {
    const editor = this.editor;
    if (!editor || (!editor.isDirty() && !editor.isSaving())) return Promise.resolve(true);
    if (this.conflictPending) return Promise.resolve(false);
    // 连点断开按钮时复用同一次保存，避免两次 flush 互相抢通道。
    this.disconnectPreparation ??= this.runPrepareDisconnect().finally(() => {
      this.disconnectPreparation = null;
    });
    return this.disconnectPreparation;
  }

  private async openEditor(entry: SFTPEntry): Promise<void> {
    if (!this.deps.isReady() || this.deps.hasTransfer() || this.editorRequest || this.editor) return;
    if (!this.deps.isSocketOpen()) return;
    let path: string;
    try {
      path = normalizePath(joinPath(this.deps.cwd(), entry.name));
    } catch {
      this.deps.showError(this.deps.localize({ zh: '文件名无效。', en: 'The file name is invalid.' }));
      return;
    }
    this.deps.elements.error.hidden = true;
    const requestId = this.deps.createRequest('readText', path);
    this.editorRequest = { requestId, path, name: entry.name };
    this.deps.setStatus({ zh: `正在读取 ${entry.name}`, en: `Opening ${entry.name}` });
    this.deps.updateControls();
    this.deps.send({ type: 'sftp_read_text', requestId, path });
  }

  private async handleReadTextResult(message: JsonRecord): Promise<void> {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const request = this.editorRequest;
    if (!request || request.requestId !== requestId) return;
    try {
      this.deps.deletePending(requestId);
      const generation = this.deps.generation();
      let path: string;
      try {
        path = normalizePath(typeof message.path === 'string' ? message.path : request.path);
      } catch {
        path = request.path;
      }
      const content = message.content;
      const size = numberValue(message.size);
      const mtime = numberValue(message.mtime);
      if (typeof content !== 'string' || size === null) {
        this.deps.showError(this.deps.localize({ zh: '文件服务返回了无法识别的文本内容。', en: 'The file service returned unreadable text content.' }));
        this.deps.updateControls();
        return;
      }
      if (size > MAX_EDITOR_FILE_SIZE) {
        this.deps.showError(this.deps.localize({ zh: '文件超过 2 MiB，无法在线编辑。', en: 'Files larger than 2 MiB cannot be edited online.' }));
        this.deps.updateControls();
        return;
      }
      let module: typeof import('./editor');
      try {
        module = await import('./editor');
      } catch {
        this.deps.showError(this.deps.localize({ zh: '编辑器组件加载失败，请刷新页面重试。', en: 'The editor failed to load. Refresh the page and try again.' }));
        this.deps.updateControls();
        return;
      }
      if (generation !== this.deps.generation() || !this.deps.isReady() || this.editorRequest !== request) return;
      const document: EditorDocument = {
        path,
        name: request.name,
        content,
        mtime: nextMtimeBaseline(mtime),
      };
      let editor: FileEditor;
      try {
        editor = await module.FileEditor.create({
          localize: (copy) => this.deps.localize(copy),
          requestClose: () => void this.requestCloseEditor(),
          requestSave: (value, origin) => this.saveEditor(value, undefined, origin),
        }, document);
      } catch {
        this.deps.showError(this.deps.localize({ zh: '编辑器初始化失败。', en: 'The editor could not be initialized.' }));
        this.deps.updateControls();
        return;
      }
      if (generation !== this.deps.generation() || this.editorRequest !== request) {
        editor.destroy();
        return;
      }
      this.editor = editor;
      if (mtime === null) editor.pauseAutosave();
      this.editorDocument = document;
      this.deps.elements.panel.append(editor.element);
      editor.focus();
      this.deps.setStatus({ zh: `正在编辑 ${request.name}`, en: `Editing ${request.name}` });
      this.deps.updateControls();
    } finally {
      if (this.editorRequest === request) this.editorRequest = null;
      this.deps.updateControls();
    }
  }

  /**
   * 编辑器保存：复用上传通道（临时文件 + rename）。expectedMtime 为打开时的
   * 远端 mtime，null 表示用户已确认强制覆盖。
   */
  private saveEditor(
    content: string,
    expectedMtime?: number | null,
    origin: 'manual' | 'auto' = 'manual',
  ): EditorSaveResult {
    const editor = this.editor;
    const document = this.editorDocument;
    if (!editor || !document) return 'failed';
    const reject = (message: string): EditorSaveResult => {
      editor.markSaveFailed(message);
      return 'failed';
    };
    if (!this.deps.isReady() || !this.deps.isSocketOpen()) {
      return reject(this.deps.localize({ zh: '保存失败：SFTP 连接已断开。', en: 'Save failed: the SFTP connection is closed.' }));
    }
    if (this.deps.hasTransfer()) {
      // 自动保存遇到其他传输：通道忙，稍后重试；编辑器保存进行中的重复请求交给合并逻辑。
      if (origin === 'auto' || editor.isSaving()) return 'retry';
      return reject(this.deps.localize({ zh: '保存失败：已有传输进行中，请稍后再试。', en: 'Save failed: another transfer is in progress. Try again shortly.' }));
    }
    if (expectedMtime === undefined && expectedMtimeFor(document.mtime) === null) {
      editor.pauseAutosave();
      if (origin === 'manual') void this.handleEditorConflict(false);
      return 'failed';
    }
    const bytes = new TextEncoder().encode(content);
    if (bytes.length > MAX_EDITOR_FILE_SIZE) {
      return reject(this.deps.localize({ zh: '保存失败：内容超过 2 MiB 限制。', en: 'Save failed: the content exceeds the 2 MiB limit.' }));
    }
    // A null version is only allowed after the user explicitly confirms an overwrite.
    const mtimeCheck = expectedMtime === undefined ? expectedMtimeFor(document.mtime) : expectedMtime;
    let resolveSave: (completed: boolean) => void = () => undefined;
    const promise = new Promise<boolean>((resolve) => { resolveSave = resolve; });
    this.activeEditorSave = { promise, resolve: resolveSave };
    editor.markSaving();
    this.deps.beginEditorUpload({
      path: document.path,
      name: document.name,
      content,
      autoSave: origin === 'auto',
      expectedMtime: mtimeCheck,
      source: {
        name: document.name,
        size: bytes.length,
        slice: (start, end) => Promise.resolve(bytes.slice(start, end).buffer as ArrayBuffer),
      },
    });
    return 'started';
  }

  /** 结束一次编辑器保存：唤醒 flush 等待者。 */
  private completeEditorSave(completed: boolean): void {
    const active = this.activeEditorSave;
    this.activeEditorSave = null;
    active?.resolve(completed);
  }

  /**
   * 关闭 / 断开前把未保存内容存掉。返回：
   * - saved：已保存（或本来就没有改动）
   * - paused：自动保存因冲突暂停，交由调用方走现有确认流程
   * - failed：尝试保存但失败（错误已提示），调用方必须阻止关闭 / 断开
   * - unavailable：连接或通道不可用，无法自动保存
   */
  private async flushEditor(): Promise<'saved' | 'paused' | 'failed' | 'unavailable'> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const editor = this.editor;
      if (!editor) return 'saved';
      const pendingSave = this.activeEditorSave;
      if (pendingSave) {
        const completed = await pendingSave.promise;
        if (!completed) return editor.isAutosavePaused() ? 'paused' : 'failed';
        continue;
      }
      if (!editor.isDirty()) return 'saved';
      if (editor.isAutosavePaused()) return 'paused';
      if (!this.deps.isReady() || !this.deps.isSocketOpen()) return 'unavailable';
      if (this.deps.hasTransfer()) return 'unavailable';
      const content = editor.content();
      const result = this.saveEditor(content, undefined, 'manual');
      if (result !== 'started') return editor.isAutosavePaused() ? 'paused' : 'failed';
      const active = this.activeEditorSave;
      if (!active) return 'failed';
      const completed = await active.promise;
      if (!completed) return editor.isAutosavePaused() ? 'paused' : 'failed';
    }
    return this.editor?.isDirty() === false ? 'saved' : 'failed';
  }

  private async runPrepareDisconnect(): Promise<boolean> {
    const result = await this.flushEditor();
    if (result === 'saved') return true;
    if (result === 'paused' || result === 'unavailable') return this.confirmLeave();
    return false;
  }

  private async requestCloseEditor(): Promise<void> {
    const editor = this.editor;
    if (!editor) return;
    if (!editor.isDirty() && !editor.isSaving()) {
      this.close();
      return;
    }
    const result = await this.flushEditor();
    if (this.editor !== editor) return;
    if (result === 'saved') {
      this.close();
      return;
    }
    // 保存失败或冲突确认还没结束：错误通道已提示，保持编辑器打开。
    if (result === 'failed' || (result === 'paused' && this.conflictPending)) return;
    const answer = this.deps.confirmAction(this.deps.localize({
      zh: '编辑器中有未保存的修改，关闭将丢失这些修改。仍要关闭吗？',
      en: 'The editor has unsaved changes. Close and lose them?',
    }));
    const allowed = typeof answer === 'boolean' ? answer : await answer;
    if (allowed) this.close();
  }

  /**
   * mtime 冲突：绝不静默覆盖。自动保存触发的冲突会暂停自动保存；
   * 选「放弃我的修改」时自动保存场景改为重新读取远端版本（手动保存保留草稿）。
   */
  private async handleEditorConflict(fromAutosave: boolean): Promise<void> {
    const editor = this.editor;
    if (!editor) return;
    editor.pauseAutosave();
    this.deps.showError(this.deps.localize({
      zh: '远端文件在你打开之后已被修改，已阻止覆盖。',
      en: 'The remote file changed after you opened it; the save was blocked.',
    }));
    this.conflictPending = true;
    let overwrite = false;
    try {
      const answer = this.deps.confirmAction(this.deps.localize({
        zh: '远端文件在你打开之后已被修改。你是要保留自己的版本（覆盖远端），还是放弃修改、以远端为准？',
        en: 'The remote file changed after you opened it. Keep your version (overwrite the remote), or discard your changes and reload the remote version?',
      }));
      overwrite = typeof answer === 'boolean' ? answer : await answer;
    } finally {
      this.conflictPending = false;
    }
    if (this.editor !== editor) return;
    if (overwrite) {
      this.saveEditor(editor.content(), null, fromAutosave ? 'auto' : 'manual');
      return;
    }
    if (!fromAutosave) {
      // 手动保存取消：保留草稿，自动保存继续暂停（一期行为，避免丢改动）。
      editor.markSaveFailed(this.deps.localize({ zh: '保存已取消：远端版本较新。', en: 'Save cancelled: the remote version is newer.' }), true);
      return;
    }
    this.reloadEditorContent(editor);
  }

  /** 冲突后以远端为准：重新 sftp_read_text，成功后替换正文并恢复自动保存。 */
  private reloadEditorContent(editor: FileEditor): void {
    const document = this.editorDocument;
    if (this.editor !== editor || !document) return;
    if (!this.deps.isReady() || !this.deps.isSocketOpen() || this.deps.hasTransfer()) {
      editor.markSaveFailed(this.deps.localize({ zh: '无法读取远端版本：连接或传输不可用。', en: 'Could not read the remote version: the connection or transfer is unavailable.' }), true);
      return;
    }
    const requestId = this.deps.createRequest('reloadEditor', document.path);
    this.reloadRequest = { requestId, path: document.path };
    this.deps.send({ type: 'sftp_read_text', requestId, path: document.path });
    this.deps.setStatus({ zh: '正在读取远端版本…', en: 'Reading the remote version…' });
  }

  private handleReloadResult(message: JsonRecord): void {
    const request = this.reloadRequest;
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    if (!request || request.requestId !== requestId) return;
    this.reloadRequest = null;
    this.deps.deletePending(requestId);
    const editor = this.editor;
    const document = this.editorDocument;
    if (!editor || !document) return;
    const content = message.content;
    const mtime = numberValue(message.mtime);
    if (typeof content !== 'string' || mtime === null) {
      const copy = this.deps.localize({ zh: '文件服务返回了无法识别的文本内容。', en: 'The file service returned unreadable text content.' });
      editor.markSaveFailed(copy, true);
      this.deps.showError(copy);
      return;
    }
    editor.applyRemoteContent(content, mtime);
    document.mtime = mtime;
    this.deps.elements.error.hidden = true;
    this.deps.setStatus({ zh: '已按远端版本重新载入', en: 'Reloaded the remote version' });
    this.deps.updateControls();
  }

  private textErrorCopy(message: JsonRecord): string {
    const reason = message.reason;
    if (reason === 'too-large') {
      return this.deps.localize({ zh: '文件超过 2 MiB，无法在线编辑。', en: 'Files larger than 2 MiB cannot be edited online.' });
    }
    if (reason === 'binary') {
      return this.deps.localize({ zh: '文件包含二进制内容，无法在线编辑。', en: 'This file contains binary data and cannot be edited online.' });
    }
    if (reason === 'encoding') {
      return this.deps.localize({ zh: '文件不是有效的 UTF-8 文本，无法在线编辑。', en: 'This file is not valid UTF-8 text and cannot be edited online.' });
    }
    return typeof message.message === 'string' && message.message
      ? message.message
      : this.deps.localize({ zh: '无法打开该文件。', en: 'The file could not be opened.' });
  }
}
