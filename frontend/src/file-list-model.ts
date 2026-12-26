import type { SFTPEntry } from './file-manager';

export interface FileListColumnFormat {
  size(entry: SFTPEntry): string;
  type(entry: SFTPEntry): string;
  mtime(entry: SFTPEntry): string;
}

/** Shared column order for the native table and the React Arborist list. */
export function fileListColumns(entry: SFTPEntry, format: FileListColumnFormat): string[] {
  return [
    entry.type === 'directory' ? '' : format.size(entry),
    format.type(entry),
    format.mtime(entry),
    String(entry.permissions),
    entry.owner ?? String(entry.uid ?? ''),
    entry.group ?? String(entry.gid ?? ''),
  ];
}

export function fileListHeaders(chinese: boolean): string[] {
  return chinese
    ? ['名称', '大小', '类型', '修改时间', '权限', '用户', '组']
    : ['Name', 'Size', 'Type', 'Modified', 'Permissions', 'Owner', 'Group'];
}
