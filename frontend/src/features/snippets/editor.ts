import { SnippetStore } from './store';
import { bilingual } from '../../shared/i18n.ts';
import type { Snippet } from '../../../../src/accounts/snippet-data';

export class SnippetEditor {
  private readonly dialog = document.createElement('dialog');
  private readonly form: HTMLFormElement;
  private editing?: Snippet;
  private busy = false;
  private returnFocus?: HTMLElement;

  constructor(private readonly store: SnippetStore) {
    this.dialog.className = 'snippet-dialog snippet-surface';
    this.dialog.setAttribute('aria-labelledby', 'snippet-editor-title');
    this.dialog.innerHTML = `<form autocomplete="off">
      <header><span class="snippet-symbol" aria-hidden="true">{ }</span><h2 id="snippet-editor-title"><span data-i18n-zh="新建代码片段" data-i18n-en="New snippet">新建代码片段</span></h2></header>
      <label><span data-i18n-zh="名称" data-i18n-en="Name">名称</span><input name="name" maxlength="80" required placeholder="例如：查看磁盘空间" data-i18n-placeholder-zh="例如：查看磁盘空间" data-i18n-placeholder-en="e.g. check disk space"></label>
      <label><span data-i18n-zh="命令" data-i18n-en="Command">命令</span><textarea name="command" rows="7" maxlength="8192" required spellcheck="false" placeholder="df -h"></textarea></label>
      <p class="snippet-hint"><span data-i18n-zh="支持多行命令。使用时先填入命令编辑器，确认后再发送。" data-i18n-en="Multi-line commands are supported. When used, they are inserted into the command editor and sent only after confirmation.">支持多行命令。使用时先填入命令编辑器，确认后再发送。</span></p>
      <p class="snippet-editor-error" role="alert" hidden></p>
      <footer><button type="button" data-cancel><span data-i18n-zh="取消" data-i18n-en="Cancel">取消</span></button><button type="submit" class="snippet-primary"><span data-i18n-zh="保存片段" data-i18n-en="Save snippet">保存片段</span></button></footer>
    </form>`;
    document.body.append(this.dialog);
    this.form = this.dialog.querySelector('form')!;
    this.form.addEventListener('submit', (event) => { event.preventDefault(); void this.save(); });
    this.dialog.querySelector('[data-cancel]')!.addEventListener('click', () => this.close());
    this.dialog.addEventListener('cancel', (event) => { event.preventDefault(); this.close(); });
    this.dialog.addEventListener('close', () => this.returnFocus?.focus());
    window.addEventListener('auth-required', () => { this.dialog.close(); this.form.reset(); this.editing = undefined; });
  }

  private field(name: string): HTMLInputElement | HTMLTextAreaElement {
    return this.form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement;
  }

  open(snippet?: Snippet): void {
    this.editing = snippet;
    this.returnFocus = document.activeElement as HTMLElement;
    this.form.reset();
    this.field('name').value = snippet?.name ?? '';
    this.field('command').value = snippet?.command ?? '';
    this.dialog.querySelector('h2')!.textContent = snippet ? bilingual('编辑代码片段', "Edit snippet") : bilingual('新建代码片段', "New snippet");
    this.dialog.querySelector<HTMLElement>('.snippet-editor-error')!.hidden = true;
    this.dialog.showModal();
    this.field('name').focus();
  }

  private close(): void {
    if (this.busy) return;
    const changed = this.field('name').value !== (this.editing?.name ?? '') || this.field('command').value !== (this.editing?.command ?? '');
    if (changed && !confirm(bilingual('放弃尚未保存的片段修改？', "Discard unsaved snippet changes?"))) return;
    this.dialog.close();
  }

  private async save(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    this.busy = true;
    const buttons = this.form.querySelectorAll<HTMLButtonElement>('button');
    buttons.forEach((button) => { button.disabled = true; });
    const error = this.dialog.querySelector<HTMLElement>('.snippet-editor-error')!;
    error.hidden = true;
    try {
      await this.store.save({ name: this.field('name').value, command: this.field('command').value }, this.editing?.id);
      this.dialog.close();
    } catch (cause) {
      error.textContent = cause instanceof Error ? cause.message : bilingual('保存失败，请重试。', "Save failed. Please try again.");
      error.hidden = false;
    } finally {
      this.busy = false;
      buttons.forEach((button) => { button.disabled = false; });
    }
  }
}
