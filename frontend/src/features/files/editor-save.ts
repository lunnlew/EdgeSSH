import { MAX_EDITOR_FILE_SIZE } from './language.ts';
import type { FileEditor } from './editor';
import type { EditorDocument, EditorSaveResult, EditorUploadRequest } from './editor-types';
import { expectedMtimeFor, nextMtimeBaseline } from './mtime.ts';
import type { LocalizedText } from './model';

export interface EditorSaveDeps {
  localize(copy: LocalizedText): string;
  confirmAction(message: string): boolean | Promise<boolean>;
  isReady(): boolean;
  isSocketOpen(): boolean;
  hasTransfer(): boolean;
  beginEditorUpload(request: EditorUploadRequest): void;
  showError(message: string): void;
}

export interface EditorSaveHost {
  readonly deps: EditorSaveDeps;
  editor(): FileEditor | null;
  document(): EditorDocument | null;
  close(): void;
  confirmLeave(): boolean;
  reloadEditor(editor: FileEditor): void;
}

/** 编辑器保存与关闭/断开前自动保存状态机。 */
export class EditorSaveController {
  private readonly host: EditorSaveHost;
  /** 正在进行的编辑器保存；关闭 / 断开前的 flush 用它等待结果。 */
  private activeEditorSave: { promise: Promise<boolean>; resolve: (completed: boolean) => void } | null = null;
  /** 冲突确认框正开着：关闭 / 断开不要在同一次交互里再弹第二个确认。 */
  private conflictPending = false;
  private disconnectPreparation: Promise<boolean> | null = null;

  constructor(host: EditorSaveHost) {
    this.host = host;
  }

  /**
   * 编辑器保存：复用上传通道（临时文件 + rename）。expectedMtime 为打开时的
   * 远端 mtime，null 表示用户已确认强制覆盖。
   */
  save(
    content: string,
    expectedMtime?: number | null,
    origin: 'manual' | 'auto' = 'manual',
  ): EditorSaveResult {
    const editor = this.host.editor();
    const document = this.host.document();
    if (!editor || !document) return 'failed';
    const reject = (message: string): EditorSaveResult => {
      editor.markSaveFailed(message);
      return 'failed';
    };
    if (!this.host.deps.isReady() || !this.host.deps.isSocketOpen()) {
      return reject(this.host.deps.localize({ zh: '保存失败：SFTP 连接已断开。', en: 'Save failed: the SFTP connection is closed.' }));
    }
    if (this.host.deps.hasTransfer()) {
      // 自动保存遇到其他传输：通道忙，稍后重试；编辑器保存进行中的重复请求交给合并逻辑。
      if (origin === 'auto' || editor.isSaving()) return 'retry';
      return reject(this.host.deps.localize({ zh: '保存失败：已有传输进行中，请稍后再试。', en: 'Save failed: another transfer is in progress. Try again shortly.' }));
    }
    if (expectedMtime === undefined && expectedMtimeFor(document.mtime) === null) {
      editor.pauseAutosave();
      if (origin === 'manual') void this.handleEditorConflict(false);
      return 'failed';
    }
    const bytes = new TextEncoder().encode(content);
    if (bytes.length > MAX_EDITOR_FILE_SIZE) {
      return reject(this.host.deps.localize({ zh: '保存失败：内容超过 2 MiB 限制。', en: 'Save failed: the content exceeds the 2 MiB limit.' }));
    }
    // A null version is only allowed after the user explicitly confirms an overwrite.
    const mtimeCheck = expectedMtime === undefined ? expectedMtimeFor(document.mtime) : expectedMtime;
    let resolveSave: (completed: boolean) => void = () => undefined;
    const promise = new Promise<boolean>((resolve) => { resolveSave = resolve; });
    this.activeEditorSave = { promise, resolve: resolveSave };
    editor.markSaving();
    this.host.deps.beginEditorUpload({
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
  /**
   * 关闭 / 断开前把未保存内容存掉。返回：
   * - saved：已保存（或本来就没有改动）
   * - paused：自动保存因冲突暂停，交由调用方走现有确认流程
   * - failed：尝试保存但失败（错误已提示），调用方必须阻止关闭 / 断开
   * - unavailable：连接或通道不可用，无法自动保存
   */
  private async flushEditor(): Promise<'saved' | 'paused' | 'failed' | 'unavailable'> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const editor = this.host.editor();
      if (!editor) return 'saved';
      const pendingSave = this.activeEditorSave;
      if (pendingSave) {
        const completed = await pendingSave.promise;
        if (!completed) return editor.isAutosavePaused() ? 'paused' : 'failed';
        continue;
      }
      if (!editor.isDirty()) return 'saved';
      if (editor.isAutosavePaused()) return 'paused';
      if (!this.host.deps.isReady() || !this.host.deps.isSocketOpen()) return 'unavailable';
      if (this.host.deps.hasTransfer()) return 'unavailable';
      const content = editor.content();
      const result = this.save(content, undefined, 'manual');
      if (result !== 'started') return editor.isAutosavePaused() ? 'paused' : 'failed';
      const active = this.activeEditorSave;
      if (!active) return 'failed';
      const completed = await active.promise;
      if (!completed) return editor.isAutosavePaused() ? 'paused' : 'failed';
    }
    return this.host.editor()?.isDirty() === false ? 'saved' : 'failed';
  }

  private async runPrepareDisconnect(): Promise<boolean> {
    const result = await this.flushEditor();
    if (result === 'saved') return true;
    if (result === 'paused' || result === 'unavailable') return this.host.confirmLeave();
    return false;
  }
  async requestCloseEditor(): Promise<void> {
    const editor = this.host.editor();
    if (!editor) return;
    if (!editor.isDirty() && !editor.isSaving()) {
      this.host.close();
      return;
    }
    const result = await this.flushEditor();
    if (this.host.editor() !== editor) return;
    if (result === 'saved') {
      this.host.close();
      return;
    }
    // 保存失败或冲突确认还没结束：错误通道已提示，保持编辑器打开。
    if (result === 'failed' || (result === 'paused' && this.conflictPending)) return;
    const answer = this.host.deps.confirmAction(this.host.deps.localize({
      zh: '编辑器中有未保存的修改，关闭将丢失这些修改。仍要关闭吗？',
      en: 'The editor has unsaved changes. Close and lose them?',
    }));
    const allowed = typeof answer === 'boolean' ? answer : await answer;
    if (allowed) this.host.close();
  }
  /**
   * mtime 冲突：绝不静默覆盖。自动保存触发的冲突会暂停自动保存；
   * 选「放弃我的修改」时自动保存场景改为重新读取远端版本（手动保存保留草稿）。
   */
  private async handleEditorConflict(fromAutosave: boolean): Promise<void> {
    const editor = this.host.editor();
    if (!editor) return;
    editor.pauseAutosave();
    this.host.deps.showError(this.host.deps.localize({
      zh: '远端文件在你打开之后已被修改，已阻止覆盖。',
      en: 'The remote file changed after you opened it; the save was blocked.',
    }));
    this.conflictPending = true;
    let overwrite = false;
    try {
      const answer = this.host.deps.confirmAction(this.host.deps.localize({
        zh: '远端文件在你打开之后已被修改。你是要保留自己的版本（覆盖远端），还是放弃修改、以远端为准？',
        en: 'The remote file changed after you opened it. Keep your version (overwrite the remote), or discard your changes and reload the remote version?',
      }));
      overwrite = typeof answer === 'boolean' ? answer : await answer;
    } finally {
      this.conflictPending = false;
    }
    if (this.host.editor() !== editor) return;
    if (overwrite) {
      this.save(editor.content(), null, fromAutosave ? 'auto' : 'manual');
      return;
    }
    if (!fromAutosave) {
      // 手动保存取消：保留草稿，自动保存继续暂停（一期行为，避免丢改动）。
      editor.markSaveFailed(this.host.deps.localize({ zh: '保存已取消：远端版本较新。', en: 'Save cancelled: the remote version is newer.' }), true);
      return;
    }
    this.host.reloadEditor(editor);
  }

  /** 保存完成：更新本地 mtime 基线并唤醒等待者。 */
  completeSave(mtime: number | null): void {
    const editor = this.host.editor();
    const document = this.host.document();
    if (editor && document) {
      // An unavailable post-save version pauses automatic writes until explicitly resolved.
      document.mtime = nextMtimeBaseline(mtime);
      editor.markSaved(mtime);
    }
    this.completeEditorSave(true);
  }

  handleSaveError(conflict: boolean, fromAutosave: boolean, serverMessage: string): void {
    if (conflict) {
      void this.handleEditorConflict(fromAutosave);
      return;
    }
    this.host.editor()?.markSaveFailed(serverMessage);
    this.host.deps.showError(serverMessage);
  }

  handleTransferAborted(): void {
    this.host.editor()?.markSaveFailed(this.host.deps.localize({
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
    const editor = this.host.editor();
    if (!editor || (!editor.isDirty() && !editor.isSaving())) return Promise.resolve(true);
    if (this.conflictPending) return Promise.resolve(false);
    // 连点断开按钮时复用同一次保存，避免两次 flush 互相抢通道。
    this.disconnectPreparation ??= this.runPrepareDisconnect().finally(() => {
      this.disconnectPreparation = null;
    });
    return this.disconnectPreparation;
  }

  /** 结束一次编辑器保存：唤醒 flush 等待者。 */
  private completeEditorSave(completed: boolean): void {
    const active = this.activeEditorSave;
    this.activeEditorSave = null;
    active?.resolve(completed);
  }

}
