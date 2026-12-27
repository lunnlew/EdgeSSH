import type { Terminal } from '@xterm/xterm';

export interface TerminalClipboardShortcutActions {
  canPaste(): boolean;
  copyText(text: string): void | Promise<void>;
  cutSelection(): void | Promise<void>;
  pasteFromClipboard(): void | Promise<void>;
}

interface TerminalClipboardShortcutHost {
  terminal: Terminal;
  element: HTMLElement;
  actions: TerminalClipboardShortcutActions;
}

/** 终端复制/剪切/粘贴快捷键，以及原生 paste 事件与 Clipboard API 回退的协调。 */
export function installTerminalClipboardShortcuts(host: TerminalClipboardShortcutHost): void {
  const { terminal, element, actions } = host;
  let nativePasteHandled = false;
  let pasteFallbackTimer = 0;

  // 捕获原生 paste 事件：已连接时清理旧选区并交给 xterm 处理（保留括号粘贴模式），未连接时拦截。
  element.addEventListener('paste', (event) => {
    nativePasteHandled = true;
    if (!actions.canPaste()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    terminal.clearSelection();
  }, true);

  terminal.attachCustomKeyEventHandler((event) => {
    if (event.altKey) return true;
    const key = event.key.toLowerCase();
    const primary = event.ctrlKey || event.metaKey;
    const ctrlShift = event.ctrlKey && event.shiftKey && !event.metaKey;

    const copyKey = (primary && key === 'c')
      || (event.ctrlKey && !event.shiftKey && !event.metaKey && event.key === 'Insert');
    if (copyKey) {
      if (!terminal.hasSelection()) {
        // Ctrl+Shift+C 无选区时拦截，避免打开浏览器检查器；普通 Ctrl+C 保留中断信号。
        if (ctrlShift) {
          event.preventDefault();
          return false;
        }
        return true;
      }
      event.preventDefault();
      if (event.type === 'keydown') void actions.copyText(terminal.getSelection());
      return false;
    }

    const cutKey = (primary && key === 'x')
      || (!event.ctrlKey && !event.metaKey && event.shiftKey && event.key === 'Delete');
    if (cutKey) {
      if (!terminal.hasSelection()) {
        // 无选区时保留 Ctrl+X 给 nano/emacs/bash，仅拦截 Ctrl+Shift+X。
        if (ctrlShift) {
          event.preventDefault();
          return false;
        }
        return true;
      }
      event.preventDefault();
      if (event.type === 'keydown') void actions.cutSelection();
      return false;
    }

    const pasteKey = (primary && key === 'v')
      || (!event.ctrlKey && !event.metaKey && event.shiftKey && event.key === 'Insert');
    if (pasteKey) {
      // 不调用 preventDefault，让浏览器优先触发原生 paste 事件（免读剪贴板授权弹窗）；
      // 若浏览器未对该组合键触发原生 paste（如部分环境下的 Ctrl+Shift+V），再回退到 Clipboard API。
      if (event.type === 'keydown' && actions.canPaste()) {
        nativePasteHandled = false;
        window.clearTimeout(pasteFallbackTimer);
        pasteFallbackTimer = window.setTimeout(() => {
          pasteFallbackTimer = 0;
          if (!nativePasteHandled && actions.canPaste()) void actions.pasteFromClipboard();
        }, 0);
      }
      return false;
    }

    const selectAllKey = (ctrlShift && key === 'a')
      || (event.metaKey && !event.ctrlKey && !event.shiftKey && key === 'a');
    if (selectAllKey) {
      event.preventDefault();
      if (event.type === 'keydown') terminal.selectAll();
      return false;
    }

    return true;
  });
}
