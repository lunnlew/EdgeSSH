import { fileListColumns } from './list-model';
import { sizeExceedsLimit, type LocalizedText, type SFTPEntry } from './model';

export function fileListColumnValues(entry: SFTPEntry, language: string): string[] {
  const chinese = isChineseLanguage(language);
  return fileListColumns(entry, {
    size: (item) => formatFileSize(item.size),
    type: (item) => localize(fileTypeLabel(item.type), chinese),
    mtime: (item) => formatFileDate(item.mtime, chinese),
  });
}

export function formatFileSize(bytes: number | string): string {
  if (typeof bytes === 'string') return sizeExceedsLimit(bytes) ? '> 64 MiB' : formatFileSize(Number(bytes));
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = -1;
  do { value /= 1024; unit++; } while (value >= 1024 && unit < units.length - 1);
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function formatFileDate(value: string | number, chinese: boolean): string {
  if (value === '') return '';
  const numeric = typeof value === 'number' ? (value < 10_000_000_000 ? value * 1000 : value) : value;
  const date = new Date(numeric);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat(chinese ? 'zh-CN' : 'en', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);
}

export function fileTypeLabel(type: SFTPEntry['type']): LocalizedText {
  if (type === 'directory') return { zh: '文件夹', en: 'Folder' };
  if (type === 'file') return { zh: '文件', en: 'File' };
  if (type === 'symlink') return { zh: '链接', en: 'Link' };
  return { zh: '其他', en: 'Other' };
}

export function isChineseLanguage(language: string): boolean {
  return language.toLowerCase().startsWith('zh');
}

function localize(copy: LocalizedText, chinese: boolean): string {
  return chinese ? copy.zh : copy.en;
}
