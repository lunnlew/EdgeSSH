import type { Terminal } from '@xterm/xterm';
import type { ISearchOptions, SearchAddon } from '@xterm/addon-search';

interface TerminalSearchOptions {
  terminal: Terminal;
  root: HTMLElement;
  toggle: HTMLButtonElement;
  localize(zh: string, en: string): string;
  focusTerminal(): void;
}

export interface TerminalSearchController {
  open(): void;
  close(focusTerminal?: boolean): void;
  refreshLanguage(): void;
  dispose(): void;
}

function isMacPlatform(): boolean {
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

function searchShortcutLabel(): string {
  return isMacPlatform() ? 'Cmd+F' : 'Ctrl+Shift+F';
}

function decorationOptions(): Pick<ISearchOptions, 'decorations'> {
  const light = document.documentElement.dataset.theme === 'light';
  return {
    decorations: light
      ? {
        matchBackground: '#fff1b8',
        matchBorder: '#d97706',
        matchOverviewRuler: '#d97706',
        activeMatchBackground: '#fb923c',
        activeMatchBorder: '#c2410c',
        activeMatchColorOverviewRuler: '#c2410c',
      }
      : {
        matchBackground: '#4a3a14',
        matchBorder: '#d6a947',
        matchOverviewRuler: '#d6a947',
        activeMatchBackground: '#c27a16',
        activeMatchBorder: '#ffe2a8',
        activeMatchColorOverviewRuler: '#ffe2a8',
      },
  };
}

export function createTerminalSearch(options: TerminalSearchOptions): TerminalSearchController {
  const { terminal, root, toggle, localize } = options;
  const input = root.querySelector<HTMLInputElement>('#terminal-search-input')!;
  const count = root.querySelector<HTMLElement>('#terminal-search-count')!;
  const previous = root.querySelector<HTMLButtonElement>('#terminal-search-prev')!;
  const next = root.querySelector<HTMLButtonElement>('#terminal-search-next')!;
  const closeButton = root.querySelector<HTMLButtonElement>('#terminal-search-close')!;
  const caseButton = root.querySelector<HTMLButtonElement>('#terminal-search-case')!;
  let caseSensitive = false;
  let resultCount = 0;
  let resultIndex = -1;
  let isComposing = false;
  let addon: SearchAddon | null = null;
  let addonLoading: Promise<SearchAddon | null> | null = null;
  let resultDisposable: { dispose(): void } | null = null;
  let disposed = false;
  let searchRequest = 0;

  function ensureAddon(): Promise<SearchAddon | null> {
    if (addon) return Promise.resolve(addon);
    if (addonLoading) return addonLoading;
    addonLoading = import('@xterm/addon-search').then(({ SearchAddon }) => {
      if (disposed) return null;
      const instance = new SearchAddon({ highlightLimit: 1000 });
      terminal.loadAddon(instance);
      resultDisposable = instance.onDidChangeResults((event) => {
        resultIndex = event.resultIndex;
        resultCount = event.resultCount;
        updateCount();
      });
      addon = instance;
      return instance;
    }).catch(() => {
      addonLoading = null;
      if (!disposed) {
        resultCount = 0;
        resultIndex = -1;
        count.textContent = localize('搜索组件加载失败', 'Search failed to load');
        count.classList.add('empty');
      }
      return null;
    });
    return addonLoading;
  }

  function updateCount(): void {
    if (!input.value) {
      count.textContent = '';
      count.classList.remove('empty');
      return;
    }
    if (resultCount === 0) {
      count.textContent = localize('无结果', 'No matches');
      count.classList.add('empty');
      return;
    }
    count.classList.remove('empty');
    const current = resultIndex >= 0 ? resultIndex + 1 : 1;
    count.textContent = `${current} / ${resultCount}`;
  }

  function applySearch(instance: SearchAddon, query: string, direction: 'next' | 'previous'): void {
    const searchOptions: ISearchOptions = {
      caseSensitive,
      ...decorationOptions(),
    };
    if (direction === 'previous') instance.findPrevious(query, searchOptions);
    else instance.findNext(query, searchOptions);
  }

  function runSearch(direction: 'next' | 'previous' = 'next'): void {
    const query = input.value;
    if (!query) {
      searchRequest++;
      addon?.clearDecorations();
      resultCount = 0;
      resultIndex = -1;
      updateCount();
      return;
    }
    if (addon) {
      applySearch(addon, query, direction);
      return;
    }
    const request = ++searchRequest;
    void ensureAddon().then((instance) => {
      if (!instance || disposed || request !== searchRequest || root.hidden) return;
      applySearch(instance, input.value, direction);
    });
  }

  function open(): void {
    if (!root.hidden) {
      input.focus();
      input.select();
      return;
    }
    const selected = terminal.getSelection().trim();
    if (selected && selected.length <= 256 && !selected.includes('\n')) input.value = selected;
    root.hidden = false;
    toggle.setAttribute('aria-pressed', 'true');
    resultCount = 0;
    resultIndex = -1;
    updateCount();
    void ensureAddon();
    input.focus();
    input.select();
  }

  function close(focusTerminal = true): void {
    if (root.hidden) return;
    root.hidden = true;
    toggle.setAttribute('aria-pressed', 'false');
    addon?.clearDecorations();
    resultCount = 0;
    resultIndex = -1;
    updateCount();
    if (focusTerminal) options.focusTerminal();
  }

  function refreshLanguage(): void {
    const shortcut = searchShortcutLabel();
    const label = localize(`搜索终端输出（${shortcut}）`, `Search terminal output (${shortcut})`);
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    updateCount();
  }

  toggle.addEventListener('click', () => {
    if (root.hidden) open();
    else close(true);
  });
  closeButton.addEventListener('click', () => close(true));
  previous.addEventListener('click', () => {
    runSearch('previous');
    input.focus({ preventScroll: true });
  });
  next.addEventListener('click', () => {
    runSearch('next');
    input.focus({ preventScroll: true });
  });
  caseButton.addEventListener('click', () => {
    caseSensitive = !caseSensitive;
    caseButton.setAttribute('aria-pressed', String(caseSensitive));
    if (input.value) {
      // SearchAddon 仅在查询词变化时刷新全部高亮；切换大小写需先清空缓存再重跑查询。
      addon?.clearDecorations();
      runSearch('next');
    }
  });
  input.addEventListener('compositionstart', () => { isComposing = true; });
  input.addEventListener('compositionend', () => {
    isComposing = false;
    runSearch('next');
  });
  input.addEventListener('input', () => {
    if (!isComposing) runSearch('next');
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      runSearch(event.shiftKey ? 'previous' : 'next');
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (document.body.dataset.route !== 'workspace' || event.defaultPrevented) return;
    const key = event.key.toLowerCase();
    const mac = isMacPlatform();
    const matchesShortcut = mac
      ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && key === 'f'
      : event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && key === 'f';
    if (!matchesShortcut) return;

    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('.cm-editor, .file-editor')) return;
    if (target?.closest('#terminal-search')) {
      event.preventDefault();
      input.focus();
      input.select();
      return;
    }
    const inTerminal = Boolean(target?.closest('.xterm, .terminal-toolbar, .terminal-tools'));
    const active = document.activeElement;
    const onPage = active === document.body || active === document.documentElement;
    if (!inTerminal && !onPage) return;

    event.preventDefault();
    event.stopPropagation();
    open();
  }, true);

  refreshLanguage();
  root.hidden = true;

  return {
    open,
    close,
    refreshLanguage,
    dispose() {
      disposed = true;
      searchRequest++;
      resultDisposable?.dispose();
      resultDisposable = null;
      addon?.dispose();
      addon = null;
    },
  };
}
