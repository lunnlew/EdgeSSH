import { createElement, SquareTerminal, Copy, Pencil, Trash2 } from 'lucide';
import { bilingual } from '../../shared/i18n.ts';
import { SnippetStore } from './store';
import type { Snippet } from '../../../../src/accounts/snippet-data';
import { SnippetEditor } from './editor';

interface SnippetListOptions {
  compact?: boolean;
  use?(snippet: Snippet): void;
}

const ACTION_ICONS = {
  use: SquareTerminal,
  copy: Copy,
  edit: Pencil,
  delete: Trash2,
};

export class SnippetList {
  readonly root = document.createElement('div');
  private readonly search: HTMLInputElement;
  private readonly list: HTMLElement;
  private readonly status: HTMLElement;

  constructor(private readonly store: SnippetStore, private readonly editor: SnippetEditor, private readonly options: SnippetListOptions = {}) {
    this.root.className = `snippet-library${options.compact ? ' compact' : ''}`;
    this.root.innerHTML = `<div class="snippet-toolbar">
      <label class="snippet-search"><span aria-hidden="true">⌕</span><input type="search" aria-label="搜索代码片段" data-i18n-aria-label-zh="搜索代码片段" data-i18n-aria-label-en="Search snippets" placeholder="搜索名称或命令" data-i18n-placeholder-zh="搜索名称或命令" data-i18n-placeholder-en="Search name or command"></label>
      <button type="button" class="snippet-primary" data-new><span data-i18n-zh="＋ 新建片段" data-i18n-en="＋ New snippet">＋ 新建片段</span></button>
      <button type="button" data-refresh aria-label="刷新代码片段" data-i18n-aria-label-zh="刷新代码片段" data-i18n-aria-label-en="Refresh snippets" title="刷新代码片段" data-i18n-title-zh="刷新代码片段" data-i18n-title-en="Refresh snippets">↻</button>
    </div><p class="snippet-status" role="status"></p><div class="snippet-list"></div>`;
    this.search = this.root.querySelector('input')!;
    this.list = this.root.querySelector('.snippet-list')!;
    this.status = this.root.querySelector('.snippet-status')!;
    this.search.addEventListener('input', () => this.render());
    this.root.querySelector('[data-new]')!.addEventListener('click', () => editor.open());
    this.root.querySelector('[data-refresh]')!.addEventListener('click', () => void store.load(true));
    store.addEventListener('change', () => this.render());
    this.render();
  }

  private action(label: string, title: string, callback: (button: HTMLButtonElement) => void, icon: keyof typeof ACTION_ICONS): HTMLButtonElement {
    const button = document.createElement('button'); button.type = 'button';
    // 浮窗省去文字以缩短列表；保留可访问名称和悬停提示，管理页仍显示文字按钮。
    if (this.options.compact) {
      button.append(createElement(ACTION_ICONS[icon], { 'aria-hidden': 'true', focusable: 'false', 'stroke-width': '1.7' }));
    } else {
      button.textContent = label;
    }
    button.title = icon === 'use' ? `${label} · ${title}` : title; button.setAttribute('aria-label', title);
    button.addEventListener('click', () => callback(button));
    return button;
  }

  private render(): void {
    const query = this.search.value.trim().toLowerCase();
    const items = this.store.items.filter((item) => `${item.name}\n${item.command}`.toLowerCase().includes(query));
    this.status.textContent = this.store.loading ? bilingual('正在加载片段…', "Loading snippets…") : this.store.error || bilingual(`${items.length} 条片段 · 云端加密保存`, `${items.length} snippet${items.length === 1 ? '' : 's'} · encrypted in the cloud`);
    this.root.querySelector<HTMLButtonElement>('[data-new]')!.disabled = !this.store.loaded;
    this.root.querySelector<HTMLButtonElement>('[data-refresh]')!.disabled = this.store.loading;
    this.list.replaceChildren();
    if (!items.length && this.store.loaded) {
      const empty = document.createElement('div'); empty.className = 'snippet-empty';
      empty.innerHTML = '<span class="snippet-symbol" aria-hidden="true">{ }</span><strong></strong><p></p>';
      empty.querySelector('strong')!.textContent = query ? bilingual('没有匹配的片段', "No matching snippets") : bilingual('把常用命令留在手边', "Keep common commands handy");
      empty.querySelector('p')!.textContent = query
        ? bilingual('试试其他名称或命令。', "Try another name or command.")
        : bilingual('新建一个片段，下次连接时直接使用。', "Create a snippet and use it directly on your next connection.");
      this.list.append(empty);
    }
    for (const snippet of items) {
      const row = document.createElement('article'); row.className = 'snippet-card';
      const name = document.createElement('h3'); name.textContent = snippet.name; name.title = snippet.name;
      const command = document.createElement('pre'); command.textContent = snippet.command;
      command.title = snippet.command;
      const actions = document.createElement('div'); actions.className = 'snippet-actions';
      if (this.options.use) {
        const use = this.action(bilingual('填入编辑器', "Insert into editor"), bilingual(`使用 ${snippet.name}`, `Use ${snippet.name}`), () => this.options.use!(snippet), 'use');
        use.className = 'snippet-use'; actions.append(use);
      }
      actions.append(this.action(bilingual('复制', "Copy"), bilingual(`复制 ${snippet.name}`, `Copy ${snippet.name}`), async () => {
        try { await navigator.clipboard.writeText(snippet.command); this.status.textContent = bilingual('命令已复制。', "Command copied."); }
        catch { this.status.textContent = bilingual('无法访问剪贴板，请选中命令手动复制。', "Clipboard unavailable. Select the command and copy it manually."); }
      }, 'copy'));
      actions.append(this.action(bilingual('编辑', "Edit"), bilingual(`编辑 ${snippet.name}`, `Edit ${snippet.name}`), () => this.editor.open(snippet), 'edit'));
      const remove = this.action(bilingual('删除', "Delete"), bilingual(`删除 ${snippet.name}`, `Delete ${snippet.name}`), async (button) => {
        if (!confirm(bilingual(`删除片段「${snippet.name}」？删除后不会自动恢复。`, `Delete snippet "${snippet.name}"? It cannot be restored automatically.`))) return;
        button.disabled = true;
        try { await this.store.remove(snippet.id); }
        catch (error) { this.status.textContent = error instanceof Error ? error.message : bilingual('删除失败，请重试。', "Delete failed. Please try again."); button.disabled = false; }
      }, 'delete');
      remove.className = 'snippet-delete'; actions.append(remove);
      // 浮窗将操作并入名称行，给下一行命令保留完整宽度，不再额外占一行按钮。
      row.append(...(this.options.compact ? [name, actions, command] : [name, command, actions]));
      this.list.append(row);
    }
  }
}
