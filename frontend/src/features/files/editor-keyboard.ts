export interface EditorKeyboardHost {
  readonly element: HTMLElement;
  isFullscreen(): boolean;
  requestSave(): void;
  toggleFullscreen(): void;
  setFullscreen(fullscreen: boolean): void;
  requestClose(): void;
}

/** 编辑器容器上的快捷键、Tab 焦点回绕与 Esc 分层处理。 */
export function handleEditorKeydown(event: KeyboardEvent, host: EditorKeyboardHost): void {
  // CodeMirror 已经消费的按键（搜索面板的 Esc、Tab 缩进等）：这里只阻断冒泡。
  // 否则 Esc 会继续冒到 document 上的处理器，把连接面板一起收起（并设为 inert）。
  if (event.defaultPrevented) {
    if (event.key === 'Escape') event.stopPropagation();
    return;
  }
  const mod = event.ctrlKey || event.metaKey;
  // 预览模式下 CodeMirror 不在焦点上，快捷键要在覆盖层统一拦截。
  if (mod && !event.altKey && event.key.toLowerCase() === 's') {
    event.preventDefault();
    host.requestSave();
    return;
  }
  if (mod && !event.altKey && event.shiftKey && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    event.stopPropagation();
    host.toggleFullscreen();
    return;
  }
  if (event.key === 'Tab') {
    trapTab(event, host.element);
    return;
  }
  if (event.key !== 'Escape') return;
  // 搜索面板还开着：让 CodeMirror 独占 Esc，别让 document 把连接面板关掉。
  if (host.element.querySelector('.cm-panel.cm-search')) {
    event.stopPropagation();
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  // 全屏时第一次 Esc 只退出全屏，第二次才走关闭确认。
  if (host.isFullscreen()) {
    host.setFullscreen(false);
    return;
  }
  host.requestClose();
}

/** 对话框内 Tab 首尾回绕；CodeMirror 自己的 Tab 缩进已被它先消费，不受影响。 */
function trapTab(event: KeyboardEvent, root: HTMLElement): void {
  const focusable = focusableElements(root);
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  const outside = !root.contains(active);
  if (event.shiftKey && (outside || active === first)) {
    event.preventDefault();
    last.focus();
    return;
  }
  if (!event.shiftKey && (outside || active === last)) {
    event.preventDefault();
    first.focus();
  }
}

/** 当前可见、可聚焦的后代元素，按 DOM 顺序。 */
function focusableElements(root: HTMLElement): HTMLElement[] {
  const selector = 'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';
  return [...root.querySelectorAll<HTMLElement>(selector)]
    .filter((node) => node.getClientRects().length > 0);
}
