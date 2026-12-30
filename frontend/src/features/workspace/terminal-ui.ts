import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { resetTerminalForConnection } from '../terminal/session';
import type { TerminalToolsController } from '../terminal/tools';
import type { TerminalSearchController } from '../terminal/search';
import {
  clampTerminalFontSize, DEFAULT_TERMINAL_FONT_SIZE, loadTerminalFontSize,
  MIN_TERMINAL_FONT_SIZE, MAX_TERMINAL_FONT_SIZE, saveTerminalFontSize, TERMINAL_FONT_SIZE_STEP,
} from '../terminal/preferences';
import { currentColorScheme, terminalTheme } from './theme';

export interface WorkspaceTerminalElements {
  terminal: HTMLElement;
  highlight: HTMLButtonElement;
  clear: HTMLButtonElement;
  fontDecrease: HTMLButtonElement;
  fontIncrease: HTMLButtonElement;
  fontReset: HTMLButtonElement;
  search: HTMLElement;
  searchToggle: HTMLButtonElement;
}

export interface WorkspaceTerminalOptions {
  elements: WorkspaceTerminalElements;
  localize(zh: string, en: string): string;
  notify(message: string, error: boolean): void;
  canPaste(): boolean;
  send(data: string): boolean;
  onResize(cols: number, rows: number, send: boolean): void;
}

interface TerminalEngine {
  term: Terminal;
  fitAddon: FitAddon;
  highlightScheme: (scheme: 'dark' | 'light') => void;
  tools: TerminalToolsController;
  search: TerminalSearchController;
}

const FALLBACK_COLS = 80;
const FALLBACK_ROWS = 24;
const MAX_PENDING_OUTPUT = 1_000_000;

/** 终端工作台视图：xterm 引擎与附加模块按需加载，文件页等无需终端时只缓冲会话输出。 */
export class WorkspaceTerminal {
  private engine: TerminalEngine | null = null;
  private engineLoading: Promise<void> | null = null;
  private pendingWrites: Array<string | Uint8Array> = [];
  private pendingBytes = 0;
  private connected = false;
  private fontSize = loadTerminalFontSize();
  private resizeFrame = 0;
  private lastViewportSize: { width: number; height: number; offsetTop: number } | null = null;

  constructor(private readonly options: WorkspaceTerminalOptions) {
    options.elements.clear.addEventListener('click', () => this.clear());
    options.elements.fontDecrease.addEventListener('click', () => this.setFontSize(this.fontSize - TERMINAL_FONT_SIZE_STEP));
    options.elements.fontIncrease.addEventListener('click', () => this.setFontSize(this.fontSize + TERMINAL_FONT_SIZE_STEP));
    options.elements.fontReset.addEventListener('click', () => this.setFontSize(DEFAULT_TERMINAL_FONT_SIZE));
    this.updateFontControls();
    this.attachVisualViewportSync();
  }

  ensureLoaded(): Promise<void> {
    if (this.engine) return Promise.resolve();
    if (this.engineLoading) return this.engineLoading;
    this.engineLoading = Promise.all([
      import('@xterm/xterm'),
      import('@xterm/xterm/css/xterm.css'),
      import('@xterm/addon-fit'),
      import('@xterm/addon-web-links'),
      import('../terminal/clipboard'),
      import('../terminal/highlights'),
      import('../terminal/tools'),
      import('../terminal/search'),
    ]).then(([xterm, _xtermCss, fitModule, linksModule, clipboard, highlights, toolsModule, searchModule]) => {
      const { elements, localize, notify } = this.options;
      const term = new xterm.Terminal({
        // 语义高亮通过 xterm 的装饰 API 上色，原始文本和控制序列仍由 xterm 解析。
        allowProposedApi: true,
        convertEol: false,
        cursorBlink: true,
        cursorStyle: 'block',
        fontFamily: 'Cascadia Code, SFMono-Regular, Consolas, Liberation Mono, monospace',
        fontSize: this.fontSize,
        lineHeight: 1.18,
        letterSpacing: 0,
        macOptionClickForcesSelection: true,
        scrollback: 10_000,
        tabStopWidth: 8,
        theme: terminalTheme(),
      });
      const fitAddon = new fitModule.FitAddon();
      term.loadAddon(fitAddon);
      term.loadAddon(new linksModule.WebLinksAddon());
      term.open(elements.terminal);
      clipboard.installTerminalClipboard(term, {
        localize,
        notify,
        canPaste: this.options.canPaste,
        send: (data) => { this.options.send(data); },
      });
      const highlightScheme = highlights.attachTerminalHighlights(term, elements.highlight);
      const tools = toolsModule.createTerminalTools({
        send: this.options.send,
        focusTerminal: () => term.focus(),
        refitTerminal: () => this.fit(true),
        localize,
      });
      const search = searchModule.createTerminalSearch({
        terminal: term,
        root: elements.search,
        toggle: elements.searchToggle,
        localize,
        focusTerminal: () => term.focus(),
      });
      term.onData((data) => tools.handleTerminalData(data));
      this.engine = { term, fitAddon, highlightScheme, tools, search };
      const scheme = currentColorScheme();
      term.options.theme = terminalTheme(scheme);
      highlightScheme(scheme);
      tools.setConnected(this.connected);
      this.refreshLanguage();
      const pending = this.pendingWrites;
      this.pendingWrites = [];
      this.pendingBytes = 0;
      for (const data of pending) term.write(data);
      this.fit(document.body.dataset.route === 'workspace');
    }).catch(() => {
      this.engineLoading = null;
      this.options.notify(this.options.localize('终端组件加载失败，请刷新页面重试。', 'Failed to load the terminal component. Refresh and try again.'), true);
    });
    return this.engineLoading;
  }

  dimensions(): { cols: number; rows: number } {
    return this.engine
      ? { cols: this.engine.term.cols, rows: this.engine.term.rows }
      : { cols: FALLBACK_COLS, rows: FALLBACK_ROWS };
  }

  write(data: string | Uint8Array): void {
    if (this.engine) {
      this.engine.term.write(data);
      return;
    }
    this.pendingWrites.push(data);
    this.pendingBytes += typeof data === 'string' ? data.length : data.byteLength;
    while (this.pendingBytes > MAX_PENDING_OUTPUT && this.pendingWrites.length > 1) {
      const removed = this.pendingWrites.shift()!;
      this.pendingBytes -= typeof removed === 'string' ? removed.length : removed.byteLength;
    }
  }

  focus(): void {
    this.engine?.term.focus();
  }

  clear(): void {
    if (this.engine) this.engine.term.clear();
    else {
      this.pendingWrites = [];
      this.pendingBytes = 0;
    }
  }

  resetForConnection(): void {
    if (this.engine) resetTerminalForConnection(this.engine.term);
    else {
      // 新会话不应继承未加载终端前的旧输出；首次挂载时从空白终端开始。
      this.pendingWrites = [];
      this.pendingBytes = 0;
    }
  }

  closeSearch(): void {
    this.engine?.search.close(false);
  }

  setConnected(connected: boolean): void {
    this.connected = connected;
    this.engine?.tools.setConnected(connected);
  }

  refreshLanguage(): void {
    this.engine?.tools.refreshLanguage();
    this.engine?.search.refreshLanguage();
    this.updateFontControls();
  }

  applyTheme(): void {
    if (!this.engine) return;
    const scheme = currentColorScheme();
    this.engine.term.options.theme = terminalTheme(scheme);
    this.engine.highlightScheme(scheme);
  }

  fit(send = true): void {
    if (!this.engine) {
      if (document.body.dataset.route === 'workspace') {
        void this.ensureLoaded().then(() => {
          if (this.engine) this.fit(send);
        });
      }
      return;
    }
    cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = requestAnimationFrame(() => {
      const engine = this.engine;
      if (!engine) return;
      try {
        engine.fitAddon.fit();
        // 握手完成前不能发 resize：此时服务端还没有会话，任何非 connect 消息都会被判成重复
        // 连接，进而把正在进行的握手一起掐断。进入终端必然会触发 ResizeObserver（布局变化），
        // 所以这个时序很容易命中；真实尺寸在 markReady 里补发一次。
        this.options.onResize(engine.term.cols, engine.term.rows, send);
      } catch {
        // The terminal can be temporarily dimensionless during a panel drawer transition.
      }
    });
  }

  /** 软键盘弹出时 visualViewport 收缩而布局视口未必变化，需要同步工作台高度并重算 PTY 行列。 */
  private attachVisualViewportSync(): void {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const sync = () => {
      const width = viewport.width;
      const height = viewport.height;
      const offsetTop = viewport.offsetTop;
      const last = this.lastViewportSize;
      if (last && last.width === width && last.height === height && last.offsetTop === offsetTop) return;
      this.lastViewportSize = { width, height, offsetTop };
      // 只在粗指针设备上收缩应用高度，避免桌面缩放/窗口变化改变原有布局行为。
      const keyboardOpen = window.matchMedia('(pointer: coarse)').matches && height < window.innerHeight - 1;
      document.documentElement.style.setProperty('--visual-viewport-height', keyboardOpen ? `${Math.round(height)}px` : '');
      this.fit(true);
    };
    viewport.addEventListener('resize', sync);
    viewport.addEventListener('scroll', sync);
  }

  private setFontSize(value: number): void {
    const size = clampTerminalFontSize(value);
    this.fontSize = size;
    saveTerminalFontSize(size);
    if (this.engine) this.engine.term.options.fontSize = size;
    this.updateFontControls();
    if (this.engine) this.fit(true);
  }

  private updateFontControls(): void {
    const { elements, localize } = this.options;
    const decreaseLabel = localize('减小终端字号', 'Decrease terminal font size');
    const increaseLabel = localize('增大终端字号', 'Increase terminal font size');
    const resetLabel = localize(`重置终端字号（当前 ${this.fontSize}）`, `Reset terminal font size (current ${this.fontSize})`);
    elements.fontDecrease.setAttribute('aria-label', decreaseLabel);
    elements.fontDecrease.title = decreaseLabel;
    elements.fontDecrease.disabled = this.fontSize <= MIN_TERMINAL_FONT_SIZE;
    elements.fontIncrease.setAttribute('aria-label', increaseLabel);
    elements.fontIncrease.title = increaseLabel;
    elements.fontIncrease.disabled = this.fontSize >= MAX_TERMINAL_FONT_SIZE;
    elements.fontReset.textContent = String(this.fontSize);
    elements.fontReset.setAttribute('aria-label', resetLabel);
    elements.fontReset.title = resetLabel;
    elements.fontReset.disabled = this.fontSize === DEFAULT_TERMINAL_FONT_SIZE;
  }
}
