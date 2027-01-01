import type { SFTPEntry } from './model';
import { bilingual } from '../../shared/i18n.ts';

export interface FileListColumnFormat {
  size(entry: SFTPEntry): string;
  type(entry: SFTPEntry): string;
  mtime(entry: SFTPEntry): string;
}

/** Shared column order for the native table and the standalone virtual list. */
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
    ? [bilingual('名称', "Name"), bilingual('大小', "Size"), bilingual('类型', "Type"), bilingual('修改时间', "Modified"), bilingual('权限', "Permissions"), bilingual('用户', "Owner"), bilingual('组', "Group")]
    : ['Name', 'Size', 'Type', 'Modified', 'Permissions', 'Owner', 'Group'];
}
