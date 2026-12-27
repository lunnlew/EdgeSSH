const WIDTH_STORAGE_KEY = 'cf-webssh.file-tree.width';
const COLLAPSED_STORAGE_KEY = 'cf-webssh.file-tree.collapsed';
const DEFAULT_WIDTH = 240;
const MIN_WIDTH = 160;
const MAX_WIDTH = 480;

/** 文件树宽度拖拽与收起状态的 DOM/localStorage 持久化。 */
export class FileTreeLayout {
  private width = DEFAULT_WIDTH;
  private collapsed = false;

  constructor(
    private readonly container: HTMLElement,
    private readonly resizeHandle: HTMLElement,
  ) {
    this.loadWidth();
    this.loadCollapsed();
  }

  bind(signal: AbortSignal): void {
    let dragging = false;
    let startX = 0;
    let startWidth = 0;

    this.resizeHandle.addEventListener('mousedown', (event: MouseEvent) => {
      dragging = true;
      startX = event.clientX;
      startWidth = this.width;
      event.preventDefault();
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    }, { signal });

    document.addEventListener('mousemove', (event: MouseEvent) => {
      if (!dragging) return;
      const delta = event.clientX - startX;
      this.saveWidth(startWidth + delta);
    }, { signal });

    document.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    }, { signal });
  }

  toggleCollapsed(): void {
    this.collapsed = !this.collapsed;
    this.container.classList.toggle('is-collapsed', this.collapsed);
    try { localStorage.setItem(COLLAPSED_STORAGE_KEY, String(this.collapsed)); } catch { /* ignore */ }
  }

  private get managerElement(): HTMLElement | null {
    return this.container.parentElement;
  }

  private loadWidth(): void {
    let width = DEFAULT_WIDTH;
    try {
      const stored = localStorage.getItem(WIDTH_STORAGE_KEY);
      if (stored) {
        const parsed = Number(stored);
        if (Number.isFinite(parsed) && parsed >= MIN_WIDTH && parsed <= MAX_WIDTH) {
          width = parsed;
        }
      }
    } catch { /* localStorage unavailable */ }
    this.width = width;
    this.applyWidth();
  }

  private applyWidth(): void {
    this.managerElement?.style.setProperty('--file-tree-width', `${this.width}px`);
  }

  private saveWidth(width: number): void {
    this.width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(width)));
    this.applyWidth();
    try { localStorage.setItem(WIDTH_STORAGE_KEY, String(this.width)); } catch { /* ignore */ }
  }

  private loadCollapsed(): void {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(COLLAPSED_STORAGE_KEY);
    } catch { /* localStorage unavailable */ }

    if (stored === null) {
      // No saved preference: default to collapsed on narrow screens.
      this.collapsed = typeof window.matchMedia === 'function'
        && window.matchMedia('(max-width: 760px)').matches;
    } else {
      this.collapsed = stored === 'true';
    }

    if (this.collapsed) this.container.classList.add('is-collapsed');
  }
}
