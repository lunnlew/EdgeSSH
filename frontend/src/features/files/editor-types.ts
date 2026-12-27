export interface LocalizedText {
  zh: string;
  en: string;
}

export interface EditorDocument {
  path: string;
  name: string;
  content: string;
  /** 打开时的远端修改时间（秒级），保存时作为冲突校验基准。 */
  mtime: number;
}

export type EditorSaveResult = 'started' | 'retry' | 'failed';

export interface FileEditorOptions {
  localize: (copy: LocalizedText) => string;
  /** 关闭请求（按钮 / Esc），由 FileManager 统一做未保存确认。 */
  requestClose: () => void;
  /**
   * Ctrl/Cmd+S、「保存」按钮或自动保存到点。`retry` 表示通道被占用、稍后再试；
   * `failed` 表示这次没启动（FileManager 已经通过 markSaveFailed 给出原因）。
   */
  requestSave: (content: string, origin: 'manual' | 'auto') => EditorSaveResult;
}

export interface EditorUploadRequest {
  path: string;
  name: string;
  content: string;
  autoSave: boolean;
  expectedMtime: number | null;
  source: {
    name: string;
    size: number;
    slice(start: number, end: number): Promise<ArrayBuffer>;
  };
}
