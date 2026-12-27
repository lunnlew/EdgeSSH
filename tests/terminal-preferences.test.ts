import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampTerminalFontSize,
  DEFAULT_TERMINAL_FONT_SIZE,
  loadTerminalFontSize,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  saveTerminalFontSize,
  stepTerminalFontSize,
  TERMINAL_FONT_SIZE_STORAGE_KEY,
  type TerminalPreferenceStorage,
} from '../frontend/src/features/terminal/preferences.ts';

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const writes: string[] = [];
  const storage: TerminalPreferenceStorage = {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, value); writes.push(value); },
  };
  return { storage, values, writes };
}

test('终端字号限制在 10 到 24 之间，无效值回退默认 13', () => {
  assert.equal(DEFAULT_TERMINAL_FONT_SIZE, 13);
  assert.equal(clampTerminalFontSize('16'), 16);
  assert.equal(clampTerminalFontSize('16.4'), 16);
  assert.equal(clampTerminalFontSize(MIN_TERMINAL_FONT_SIZE - 5), MIN_TERMINAL_FONT_SIZE);
  assert.equal(clampTerminalFontSize(MAX_TERMINAL_FONT_SIZE + 5), MAX_TERMINAL_FONT_SIZE);
  assert.equal(clampTerminalFontSize(''), DEFAULT_TERMINAL_FONT_SIZE);
  assert.equal(clampTerminalFontSize('large'), DEFAULT_TERMINAL_FONT_SIZE);
  assert.equal(clampTerminalFontSize(Number.NaN), DEFAULT_TERMINAL_FONT_SIZE);
});

test('终端字号保存在本地存储，重载恢复并忽略越界与损坏值', () => {
  const { storage, values } = memoryStorage();
  assert.equal(loadTerminalFontSize(storage), DEFAULT_TERMINAL_FONT_SIZE);
  assert.equal(saveTerminalFontSize(17, storage), 17);
  assert.equal(values.get(TERMINAL_FONT_SIZE_STORAGE_KEY), '17');
  assert.equal(loadTerminalFontSize(storage), 17);

  saveTerminalFontSize(100, storage);
  assert.equal(loadTerminalFontSize(storage), MAX_TERMINAL_FONT_SIZE);
  assert.equal(loadTerminalFontSize(memoryStorage({ [TERMINAL_FONT_SIZE_STORAGE_KEY]: 'broken' }).storage), DEFAULT_TERMINAL_FONT_SIZE);
});

test('步进增减停在边界，存储不可用时仍在内存生效', () => {
  assert.equal(stepTerminalFontSize(13, 1), 14);
  assert.equal(stepTerminalFontSize(13, -1), 12);
  assert.equal(stepTerminalFontSize(MAX_TERMINAL_FONT_SIZE, 5), MAX_TERMINAL_FONT_SIZE);
  assert.equal(stepTerminalFontSize(MIN_TERMINAL_FONT_SIZE, -3), MIN_TERMINAL_FONT_SIZE);

  const failing: TerminalPreferenceStorage = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('quota'); },
  };
  assert.equal(loadTerminalFontSize(failing), DEFAULT_TERMINAL_FONT_SIZE);
  assert.equal(saveTerminalFontSize(15, failing), 15);
});
