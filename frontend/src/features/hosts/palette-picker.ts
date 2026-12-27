import { paletteKey, palettes, type PaletteId } from './view';

/** 首页配色选择器：应用主题配色、持久化浏览器偏好并处理键盘菜单交互。 */
export class PalettePicker {
  private current: PaletteId;
  private readonly picker: HTMLElement;
  private readonly trigger: HTMLButtonElement;
  private readonly menu: HTMLElement;
  private readonly options: HTMLButtonElement[];

  constructor(
    root: HTMLElement,
    private readonly onChange: () => void,
  ) {
    // 首次进入时匹配终端明暗，用户主动选择过首页配色后则各自独立。
    this.current = document.documentElement.dataset.theme === 'light' ? 'white' : 'mint';
    try {
      const saved = localStorage.getItem(paletteKey);
      const matched = palettes.find(item => item.id === saved);
      if (matched) this.current = matched.id;
    } catch { /* 禁用存储时沿用终端明暗。 */ }

    this.picker = root.querySelector<HTMLElement>('.palette-picker')!;
    this.trigger = root.querySelector<HTMLButtonElement>('#dashboard-theme')!;
    this.menu = root.querySelector<HTMLElement>('#dashboard-theme-menu')!;
    this.options = Array.from(this.menu.querySelectorAll<HTMLButtonElement>('.palette-option'));

    this.apply(this.current);
    this.bindEvents();
  }

  close(restoreFocus = false): void {
    if (this.menu.hidden) return;
    this.menu.hidden = true;
    this.trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.trigger.focus();
  }

  private apply(next: PaletteId): void {
    this.current = next;
    document.body.dataset.dashboardPalette = next;
    for (const option of this.options) {
      option.setAttribute('aria-checked', String(option.dataset.palette === next));
    }
    this.onChange();
  }

  private open(focusTarget?: HTMLButtonElement): void {
    this.menu.hidden = false;
    this.trigger.setAttribute('aria-expanded', 'true');
    if (focusTarget) focusTarget.focus();
  }

  private activeOption(): HTMLButtonElement {
    return this.options.find(option => option.dataset.palette === this.current) ?? this.options[0];
  }

  private bindEvents(): void {
    this.trigger.addEventListener('click', (event) => {
      if (!this.menu.hidden) { this.close(); return; }
      // 键盘触发（detail === 0）时自动聚焦当前配色项，便于继续用方向键切换。
      this.open(event.detail === 0 ? this.activeOption() : undefined);
    });
    this.menu.addEventListener('click', (event) => {
      const option = (event.target as Element).closest<HTMLButtonElement>('.palette-option');
      const next = option?.dataset.palette as PaletteId | undefined;
      if (!next) return;
      this.apply(next);
      try { localStorage.setItem(paletteKey, next); } catch { /* 无法持久化时仍保留本页配色。 */ }
      this.close(true);
    });
    // 统一在容器层处理菜单键盘事件，避免触发按钮与容器重复消费同一次按键。
    this.picker.addEventListener('keydown', (event) => {
      if (this.menu.hidden) {
        if (event.target === this.trigger && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          this.open(event.key === 'ArrowUp' ? this.options[this.options.length - 1] : this.activeOption());
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.close(true);
        return;
      }
      if (event.key === 'Tab') { this.close(); return; }
      const focusedIndex = this.options.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const base = focusedIndex >= 0 ? focusedIndex : this.options.indexOf(this.activeOption());
        this.options[(base + delta + this.options.length) % this.options.length].focus();
      } else if (focusedIndex >= 0 && event.key === 'Home') {
        event.preventDefault();
        this.options[0].focus();
      } else if (focusedIndex >= 0 && event.key === 'End') {
        event.preventDefault();
        this.options[this.options.length - 1].focus();
      }
    });
    // 点击选择器外部时收起菜单，避免遮挡页面内容。
    document.addEventListener('pointerdown', (event) => {
      if (!this.menu.hidden && !this.picker.contains(event.target as Node)) this.close();
    });
  }
}
