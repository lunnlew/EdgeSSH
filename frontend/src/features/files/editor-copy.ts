import type { LocalizedText } from './editor-types';

export interface EditorCopy {
  save: string;
  saveShortcut: string;
  preview: string;
  source: string;
  close: string;
  dialog: string;
  dirty: string;
  clean: string;
  saved: string;
  saving: string;
  previewing: string;
  empty: string;
  fullscreen: string;
  exitFullscreen: string;
  autosavePending: string;
  autosaveSaving: string;
  autosavePaused: string;
}

const COPY: Record<keyof EditorCopy, LocalizedText> = {
  save: { zh: '保存', en: 'Save' },
  saveShortcut: { zh: '保存（Ctrl+S）', en: 'Save (Ctrl+S)' },
  preview: { zh: '预览', en: 'Preview' },
  source: { zh: '源码', en: 'Source' },
  close: { zh: '关闭编辑器', en: 'Close editor' },
  dialog: { zh: '文件编辑器', en: 'File editor' },
  dirty: { zh: '未保存', en: 'Unsaved changes' },
  clean: { zh: '无修改', en: 'No changes' },
  saved: { zh: '已保存', en: 'Saved' },
  saving: { zh: '正在保存…', en: 'Saving…' },
  previewing: { zh: '预览中', en: 'Preview' },
  empty: { zh: '文件为空', en: 'Empty file' },
  fullscreen: { zh: '全屏', en: 'Fullscreen' },
  exitFullscreen: { zh: '还原', en: 'Exit fullscreen' },
  autosavePending: { zh: '等待自动保存', en: 'Auto-save pending' },
  autosaveSaving: { zh: '自动保存中…', en: 'Auto-saving…' },
  autosavePaused: { zh: '自动保存已暂停 · 请确认远端版本', en: 'Auto-save paused · verify remote version' },
};

export function localizeEditorCopy(localize: (copy: LocalizedText) => string): EditorCopy {
  const localized = {} as EditorCopy;
  for (const key of Object.keys(COPY) as Array<keyof EditorCopy>) {
    localized[key] = localize(COPY[key]);
  }
  return localized;
}
