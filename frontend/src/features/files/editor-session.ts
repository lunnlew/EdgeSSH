import type { SftpClientMessage } from '../../../../src/shared/protocol';
import { TextReadBuffer } from './text-buffer';
import { MAX_EDITOR_FILE_SIZE, isEditableTextFile } from './language';
import type { FileEditor } from './editor';
import type { EditorDocument, EditorUploadRequest } from './editor-types';
import { EditorSaveController } from './editor-save';
import { nextMtimeBaseline } from './mtime';
import {
  joinPath, normalizePath, numberValue, transferSize,
  type JsonRecord, type LocalizedText, type SFTPEntry,
} from './model';
import type { FileManagerElements } from './elements';

const EDITOR_LEAVE_COPY: LocalizedText = {
  zh: '编辑器中有未保存的修改，继续将丢失这些修改。仍要继续吗？',
  en: 'The editor has unsaved changes. Continue and lose them?',
};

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
  private readonly saver: EditorSaveController;
  private editor: FileEditor | null = null;
  private textRead: TextReadBuffer | null = null;
  private editorDocument: EditorDocument | null = null;
  /** 正在读取的文本文件请求；与 pending 里的 readText 对应。 */
  private editorRequest: { requestId: string; path: string; name: string } | null = null;
  /** 冲突后「以远端为准」的读取请求。 */
  private reloadRequest: { requestId: string; path: string } | null = null;

  constructor(deps: FileEditorSessionDeps) {
    this.deps = deps;
    this.saver = new EditorSaveController({
      deps,
      editor: () => this.editor,
      document: () => this.editorDocument,
      close: () => this.close(),
      confirmLeave: () => this.confirmLeave(),
      reloadEditor: (editor) => this.reloadEditorContent(editor),
    });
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
    this.saver.handleSaveError(conflict, fromAutosave, serverMessage);
  }

  completeSave(mtime: number | null): void {
    this.saver.completeSave(mtime);
  }

  handleTransferAborted(): void {
    this.saver.handleTransferAborted();
  }

  /** 断开 / 切换主机前自动保存未提交修改。 */
  prepareDisconnect(): Promise<boolean> {
    return this.saver.prepareDisconnect();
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
          requestClose: () => void this.saver.requestCloseEditor(),
          requestSave: (value, origin) => this.saver.save(value, undefined, origin),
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
