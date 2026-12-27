import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { installTerminalClipboard } from '../../terminal-clipboard';
import { attachTerminalHighlights } from '../../terminal-highlights';
import { createTerminalTools, type TerminalToolsController } from '../../terminal-tools';
import { createTerminalSearch, type TerminalSearchController } from '../../terminal-search';
import { resetTerminalForConnection } from '../../terminal-session';
import {
  clampTerminalFontSize, DEFAULT_TERMINAL_FONT_SIZE, loadTerminalFontSize,
  MIN_TERMINAL_FONT_SIZE, MAX_TERMINAL_FONT_SIZE, saveTerminalFontSize, TERMINAL_FONT_SIZE_STEP,
} from '../../terminal-preferences';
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

/** 终端工作台视图：xterm 实例、主题、字号、剪贴板、搜索与快捷工具条。 */
export class WorkspaceTerminal {
  readonly term: Terminal;
  private readonly fitAddon = new FitAddon();
  private readonly highlightScheme: (scheme: 'dark' | 'light') => void;
  private readonly tools: TerminalToolsController;
  private readonly search: TerminalSearchController;
  private fontSize = loadTerminalFontSize();
  private resizeFrame = 0;

  constructor(private readonly options: WorkspaceTerminalOptions) {
    this.term = new Terminal({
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
    this.term.loadAddon(this.fitAddon);
    this.term.loadAddon(new WebLinksAddon());
    this.term.open(options.elements.terminal);
    installTerminalClipboard(this.term, {
      localize: options.localize,
      notify: options.notify,
      canPaste: options.canPaste,
      send: (data) => { options.send(data); },
    });
    this.highlightScheme = attachTerminalHighlights(this.term, options.elements.highlight);
    this.tools = createTerminalTools({
      send: options.send,
      focusTerminal: () => this.term.focus(),
      refitTerminal: () => this.fit(true),
      localize: options.localize,
    });
    this.search = createTerminalSearch({
      terminal: this.term,
      root: options.elements.search,
      toggle: options.elements.searchToggle,
      localize: options.localize,
      focusTerminal: () => this.term.focus(),
    });
    this.term.onData((data) => this.tools.handleTerminalData(data));
    options.elements.clear.addEventListener('click', () => this.term.clear());
    options.elements.fontDecrease.addEventListener('click', () => this.setFontSize(this.fontSize - TERMINAL_FONT_SIZE_STEP));
    options.elements.fontIncrease.addEventListener('click', () => this.setFontSize(this.fontSize + TERMINAL_FONT_SIZE_STEP));
    options.elements.fontReset.addEventListener('click', () => this.setFontSize(DEFAULT_TERMINAL_FONT_SIZE));
    this.updateFontControls();
  }

  write(data: string | Uint8Array): void {
    this.term.write(data);
  }

  focus(): void {
    this.term.focus();
  }

  clear(): void {
    this.term.clear();
  }

  resetForConnection(): void {
    resetTerminalForConnection(this.term);
  }

  closeSearch(): void {
    this.search.close(false);
  }

  setConnected(connected: boolean): void {
    this.tools.setConnected(connected);
  }

  refreshLanguage(): void {
    this.tools.refreshLanguage();
    this.search.refreshLanguage();
    this.updateFontControls();
  }

  applyTheme(): void {
    const scheme = currentColorScheme();
    this.term.options.theme = terminalTheme(scheme);
    this.highlightScheme(scheme);
  }

  fit(send = true): void {
    cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = requestAnimationFrame(() => {
      try {
        this.fitAddon.fit();
        // 握手完成前不能发 resize：此时服务端还没有会话，任何非 connect 消息都会被判成重复
        // 连接，进而把正在进行的握手一起掐断。进入终端必然会触发 ResizeObserver（布局变化），
        // 所以这个时序很容易命中；真实尺寸在 markReady 里补发一次。
        this.options.onResize(this.term.cols, this.term.rows, send);
      } catch {
        // The terminal can be temporarily dimensionless during a panel drawer transition.
      }
    });
  }

  private setFontSize(value: number): void {
    const size = clampTerminalFontSize(value);
    this.fontSize = size;
    this.term.options.fontSize = size;
    saveTerminalFontSize(size);
    this.updateFontControls();
    this.fit(true);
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
