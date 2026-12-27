export type ColorScheme = 'dark' | 'light';

export function currentColorScheme(): ColorScheme {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

// Declared as function bodies (not module-level consts) because `terminal` is
// constructed above and reads this palette during module evaluation.
export function terminalTheme(scheme: ColorScheme = currentColorScheme()): Record<string, string> {
  if (scheme === 'light') {
    return {
      background: '#ffffff',
      foreground: '#1b2a30',
      cursor: '#0f7a58',
      cursorAccent: '#ffffff',
      selectionBackground: '#c7e8da',
      black: '#25343b',
      red: '#c63d4b',
      green: '#12825f',
      yellow: '#a86c0c',
      blue: '#246da8',
      magenta: '#7b3fa8',
      cyan: '#0f7285',
      white: '#4a5c64',
      brightBlack: '#6b8089',
      brightRed: '#e05a68',
      brightGreen: '#2aa37a',
      brightYellow: '#c98a1e',
      brightBlue: '#3d8fd0',
      brightMagenta: '#9b5fd0',
      brightCyan: '#1b97ad',
      brightWhite: '#0f2027',
    };
  }
  return {
    background: '#080d12',
    foreground: '#d7e2e6',
    cursor: '#69e6b4',
    cursorAccent: '#080d12',
    selectionBackground: '#294b43',
    black: '#121b22',
    red: '#ff7b82',
    green: '#69e6b4',
    yellow: '#f5c76b',
    blue: '#70b7ff',
    magenta: '#c69cff',
    cyan: '#67d8e7',
    white: '#d7e2e6',
    brightBlack: '#647782',
    brightRed: '#ff9a9f',
    brightGreen: '#94f2ca',
    brightYellow: '#ffe09b',
    brightBlue: '#a4d2ff',
    brightMagenta: '#ddc1ff',
    brightCyan: '#99edf5',
    brightWhite: '#f7fbfc',
  };
}

