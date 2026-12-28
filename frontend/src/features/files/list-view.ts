import type { FileSort } from './sort';
import type { SFTPEntry } from './model';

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
  /** 多选时所有选中的条目 id（与 item.id 对应）；未提供时退回 selectedId 单项。 */
  selectedIds?: string[];
  chinese: boolean;
  sort?: FileSort;
  /** 目录切换或刷新时变化；筛选与语言切换保持同值以避免重挂载列表。 */
  resetKey?: string;
}

export interface FileListView {
  render(snapshot: FileListSnapshot): void;
  /** 原地更新已渲染行的选中态，避免选择/键盘操作触发整表重挂载。 */
  setSelection(selectedIds: readonly string[], primaryId?: string): void;
}
