// 终端字号只影响当前浏览器显示，保存在 localStorage，不产生 Worker 或 D1 请求。
export const TERMINAL_FONT_SIZE_STORAGE_KEY = 'workers-webssh.terminalFontSize';
export const DEFAULT_TERMINAL_FONT_SIZE = 13;
export const MIN_TERMINAL_FONT_SIZE = 10;
export const MAX_TERMINAL_FONT_SIZE = 24;
export const TERMINAL_FONT_SIZE_STEP = 1;

export interface TerminalPreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): TerminalPreferenceStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function clampTerminalFontSize(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed)) return DEFAULT_TERMINAL_FONT_SIZE;
  return Math.min(MAX_TERMINAL_FONT_SIZE, Math.max(MIN_TERMINAL_FONT_SIZE, Math.round(parsed)));
}

export function loadTerminalFontSize(storage: TerminalPreferenceStorage | null | undefined = defaultStorage()): number {
  if (!storage) return DEFAULT_TERMINAL_FONT_SIZE;
  try {
    return clampTerminalFontSize(storage.getItem(TERMINAL_FONT_SIZE_STORAGE_KEY));
  } catch {
    return DEFAULT_TERMINAL_FONT_SIZE;
  }
}

export function saveTerminalFontSize(
  value: number,
  storage: TerminalPreferenceStorage | null | undefined = defaultStorage(),
): number {
  const size = clampTerminalFontSize(value);
  if (storage) {
    try {
      storage.setItem(TERMINAL_FONT_SIZE_STORAGE_KEY, String(size));
    } catch {
      // 浏览器禁用存储时，字号仍在本页生效。
    }
  }
  return size;
}

export function stepTerminalFontSize(current: number, delta: number): number {
  return clampTerminalFontSize(current + (Number.isFinite(delta) ? Math.trunc(delta) : 0));
}
