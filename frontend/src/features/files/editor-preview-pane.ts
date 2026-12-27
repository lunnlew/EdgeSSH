import { localizeEditorCopy } from './editor-copy';
import { renderMarkdownPreview } from './editor-preview';
import type { FileEditorOptions } from './editor-types';

export interface EditorPreviewPaneHost {
  readonly previewElement: HTMLElement;
  readonly hostElement: HTMLElement;
  readonly options: FileEditorOptions;
  content(): string;
  isAvailable(): boolean;
  refresh(): void;
  focusEditor(): void;
}

/** 编辑器源码/Markdown 预览切换、异步渲染与失败降级。 */
export class EditorPreviewPane {
  private active = false;

  constructor(private readonly host: EditorPreviewPaneHost, private readonly markdown: boolean) {}

  get previewing(): boolean {
    return this.active;
  }

  async toggle(): Promise<void> {
    if (!this.host.isAvailable() || !this.markdown) return;
    const { previewElement: preview, hostElement: host, options } = this.host;
    if (this.active) {
      this.active = false;
      preview.hidden = true;
      host.hidden = false;
      this.host.refresh();
      this.host.focusEditor();
      return;
    }
    this.active = true;
    host.hidden = true;
    preview.hidden = false;
    // 预览层本身可聚焦：否则点完预览焦点掉到 body，挂在容器上的 Esc / Ctrl+S 收不到。
    preview.tabIndex = 0;
    preview.focus();
    this.host.refresh();
    preview.textContent = options.localize({ zh: '正在渲染预览…', en: 'Rendering preview…' });
    try {
      const clean = await renderMarkdownPreview(this.host.content());
      if (!this.host.isAvailable() || !this.active) return;
      preview.innerHTML = clean;
      if (!clean.trim()) preview.textContent = localizeEditorCopy(options.localize).empty;
    } catch {
      if (!this.host.isAvailable() || !this.active) return;
      preview.textContent = options.localize({ zh: '预览渲染失败。', en: 'Could not render the preview.' });
    }
  }
}
