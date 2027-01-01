import { bilingual } from '../../shared/i18n.ts';
export interface CommandPaletteItem {
  id: string;
  group: string;
  label: string;
  description?: string;
  hint?: string;
  icon?: string;
  keywords?: string;
  run(): void;
}

export function commandPaletteMatches(item: CommandPaletteItem, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const haystack = [item.label, item.description ?? '', item.hint ?? '', item.group, item.keywords ?? '']
    .join(' ')
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function filterCommandPaletteItems(items: readonly CommandPaletteItem[], query: string): CommandPaletteItem[] {
  if (!query.trim()) return [...items];
  return items.filter((item) => commandPaletteMatches(item, query));
}

export class CommandPalette {
  readonly dialog: HTMLDialogElement;
  private readonly input: HTMLInputElement;
  private readonly list: HTMLElement;
  private readonly empty: HTMLElement;
  private items: CommandPaletteItem[] = [];
  private visible: CommandPaletteItem[] = [];
  private activeIndex = 0;
  private returnFocus: HTMLElement | null = null;

  constructor(container: HTMLElement) {
    this.dialog = document.createElement('dialog');
    this.dialog.className = 'command-palette-dialog';
    this.dialog.setAttribute('aria-label', bilingual('命令面板', "Command palette"));
    this.dialog.innerHTML = `
      <div class="command-palette-panel">
        <label class="command-palette-search">
          <span class="command-palette-search-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/></svg></span>
          <input id="command-palette-input" type="text" role="combobox" aria-label="搜索主机和操作" data-i18n-aria-label-zh="搜索主机和操作" data-i18n-aria-label-en="Search hosts and actions" aria-autocomplete="list" aria-expanded="true" aria-controls="command-palette-list" placeholder="搜索主机、分组、IP 或操作…" data-i18n-placeholder-zh="搜索主机、分组、IP 或操作…" data-i18n-placeholder-en="Search hosts, groups, IPs or actions…" autocomplete="off" spellcheck="false" />
          <kbd>Esc</kbd>
        </label>
        <div id="command-palette-list" class="command-palette-list" role="listbox" aria-label="命令与主机" data-i18n-aria-label-zh="命令与主机" data-i18n-aria-label-en="Commands and hosts"></div>
        <p id="command-palette-empty" class="command-palette-empty" role="status" hidden><span data-i18n-zh="没有匹配的主机或操作" data-i18n-en="No matching hosts or actions">没有匹配的主机或操作</span></p>
        <div class="command-palette-footer" aria-hidden="true">
          <span><kbd>↑</kbd><kbd>↓</kbd> <span data-i18n-zh="选择" data-i18n-en="Select">选择</span></span>
          <span><kbd>Enter</kbd> <span data-i18n-zh="确认" data-i18n-en="Confirm">确认</span></span>
          <span><kbd>Esc</kbd> <span data-i18n-zh="关闭" data-i18n-en="Close">关闭</span></span>
        </div>
      </div>`;
    container.append(this.dialog);
    this.input = this.dialog.querySelector<HTMLInputElement>('#command-palette-input')!;
    this.list = this.dialog.querySelector<HTMLElement>('#command-palette-list')!;
    this.empty = this.dialog.querySelector<HTMLElement>('#command-palette-empty')!;

    this.input.addEventListener('input', () => this.render());
    this.input.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (!this.visible.length) return;
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        this.setActive((this.activeIndex + delta + this.visible.length) % this.visible.length);
      } else if (event.key === 'Enter') {
        if (!this.visible.length) return;
        event.preventDefault();
        this.activate();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.close();
      }
    });
    this.list.addEventListener('click', (event) => {
      const option = (event.target as Element).closest<HTMLElement>('[data-palette-index]');
      const index = Number(option?.dataset.paletteIndex);
      if (!Number.isInteger(index) || index < 0 || index >= this.visible.length) return;
      this.activeIndex = index;
      this.activate();
    });
    this.list.addEventListener('pointermove', (event) => {
      const option = (event.target as Element).closest<HTMLElement>('[data-palette-index]');
      const index = Number(option?.dataset.paletteIndex);
      if (Number.isInteger(index) && index >= 0 && index !== this.activeIndex) this.setActive(index);
    });
    this.dialog.addEventListener('click', (event) => {
      if (event.target === this.dialog) this.close();
    });
    this.dialog.addEventListener('close', () => {
      this.items = [];
      this.visible = [];
      const previous = this.returnFocus;
      this.returnFocus = null;
      if (previous?.isConnected && previous.getClientRects().length) previous.focus();
    });
  }

  setItems(items: CommandPaletteItem[]): void {
    this.items = items;
    if (this.dialog.open) this.render();
  }

  open(): void {
    if (this.dialog.open) {
      this.focusSearch();
      return;
    }
    const active = document.activeElement;
    this.returnFocus = active instanceof HTMLElement ? active : null;
    this.input.value = '';
    this.showModal();
    this.render();
    this.input.focus();
  }

  focusSearch(): void {
    this.input.focus();
    this.input.select();
  }

  close(): void {
    if (this.dialog.open) this.dialog.close();
  }

  get isOpen(): boolean {
    return this.dialog.open;
  }

  private showModal(): void {
    if (typeof this.dialog.showModal === 'function') this.dialog.showModal();
    else this.dialog.setAttribute('open', '');
  }

  private render(): void {
    this.visible = filterCommandPaletteItems(this.items, this.input.value);
    this.list.replaceChildren();
    this.empty.hidden = this.visible.length > 0;
    this.list.hidden = this.visible.length === 0;
    this.input.setAttribute('aria-expanded', String(!this.dialog.hidden && this.visible.length > 0));

    const groups = new Map<string, { item: CommandPaletteItem; index: number }[]>();
    this.visible.forEach((item, index) => {
      const entries = groups.get(item.group) ?? [];
      entries.push({ item, index });
      groups.set(item.group, entries);
    });

    for (const [groupName, entries] of groups) {
      const group = document.createElement('div');
      group.className = 'command-palette-group';
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', groupName);
      const heading = document.createElement('div');
      heading.className = 'command-palette-group-label';
      heading.textContent = groupName;
      group.append(heading);
      for (const { item, index } of entries) {
        const option = document.createElement('div');
        option.id = `command-palette-option-${index}`;
        option.className = 'command-palette-option';
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', 'false');
        option.dataset.paletteIndex = String(index);
        option.dataset.itemId = item.id;
        if (item.icon) {
          const icon = document.createElement('span');
          icon.className = 'command-palette-icon';
          icon.setAttribute('aria-hidden', 'true');
          icon.innerHTML = item.icon;
          option.append(icon);
        }
        const copy = document.createElement('span');
        copy.className = 'command-palette-copy';
        const label = document.createElement('strong');
        label.textContent = item.label;
        copy.append(label);
        if (item.description) {
          const description = document.createElement('small');
          description.textContent = item.description;
          copy.append(description);
        }
        option.append(copy);
        if (item.hint) {
          const hint = document.createElement('span');
          hint.className = 'command-palette-hint';
          hint.textContent = item.hint;
          option.append(hint);
        }
        group.append(option);
      }
      this.list.append(group);
    }
    this.setActive(0);
  }

  private setActive(index: number): void {
    if (!this.visible.length) {
      this.activeIndex = 0;
      this.input.removeAttribute('aria-activedescendant');
      return;
    }
    this.activeIndex = Math.max(0, Math.min(index, this.visible.length - 1));
    const options = this.list.querySelectorAll<HTMLElement>('.command-palette-option');
    options.forEach((option) => {
      const selected = Number(option.dataset.paletteIndex) === this.activeIndex;
      option.classList.toggle('active', selected);
      option.setAttribute('aria-selected', String(selected));
      if (selected) {
        this.input.setAttribute('aria-activedescendant', option.id);
        option.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  private activate(): void {
    const item = this.visible[this.activeIndex];
    if (!item) return;
    this.close();
    item.run();
  }
}
