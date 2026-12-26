import type { FileSort } from './file-sort';
import type { SFTPEntry } from './file-manager';

export interface FileListItem {
  id: string;
  name: string;
  index: number;
  entry: SFTPEntry;
  columns: string[];
}

/** 只交换展示数据和选中项；远端操作仍由 FileManager 统一处理。 */
export interface FileListSnapshot {
  items: FileListItem[];
  selectedId?: string;
  chinese: boolean;
  sort?: FileSort;
  /** 目录切换或刷新时变化；筛选与语言切换保持同值以避免重挂载列表。 */
  resetKey?: string;
}

export interface FileListView {
  render(snapshot: FileListSnapshot): void;
}
