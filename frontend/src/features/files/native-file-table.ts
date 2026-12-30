import type { FileManagerElements } from './elements';
import type { SFTPEntry } from './model';

export const NATIVE_TABLE_ROW_HEIGHT = 24;
export const NATIVE_TABLE_VIRTUALIZE_THRESHOLD = 80;
const NATIVE_TABLE_OVERSCAN = 8;

export interface NativeFileTableHost {
  elements: FileManagerElements;
  columnValues(entry: SFTPEntry): string[];
}

/** 原生文件表格：虚拟切片、行渲染、滚动定位与事件命中。 */
export class NativeFileTable {
  private sliceStart = 0;
  private sliceEnd = 0;
  private sliceTotal = 0;

  constructor(private readonly host: NativeFileTableHost) {}

  virtualSlice(total: number): { start: number; end: number } {
    if (total <= NATIVE_TABLE_VIRTUALIZE_THRESHOLD) return { start: 0, end: total };
    const wrap = this.host.elements.tableWrap;
    const scrollTop = Math.max(0, wrap.scrollTop);
    const viewportHeight = wrap.clientHeight || window.innerHeight || 600;
    let start = Math.max(0, Math.floor(scrollTop / NATIVE_TABLE_ROW_HEIGHT) - NATIVE_TABLE_OVERSCAN);
    let end = Math.min(total, Math.ceil((scrollTop + viewportHeight) / NATIVE_TABLE_ROW_HEIGHT) + NATIVE_TABLE_OVERSCAN);
    if (start >= total) start = Math.max(0, total - 1);
    if (end <= start) end = Math.min(total, start + 1);
    return { start, end };
  }

  sliceMatches(start: number, end: number, total: number): boolean {
    return start === this.sliceStart && end === this.sliceEnd && total === this.sliceTotal;
  }

  clear(total: number): void {
    this.host.elements.tableBody.replaceChildren();
    this.sliceStart = 0;
    this.sliceEnd = 0;
    this.sliceTotal = total;
  }

  render(entries: readonly SFTPEntry[], visibleIndices: readonly number[], selectedIndices: ReadonlySet<number>, roving: number): void {
    const total = visibleIndices.length;
    // 必须在清空 tbody 之前读取 scrollTop/切片：清空会让滚动容器瞬时坍缩并把 scrollTop 归零。
    const previousScrollTop = this.host.elements.tableWrap.scrollTop;
    const { start, end } = this.virtualSlice(total);
    this.sliceStart = start;
    this.sliceEnd = end;
    this.sliceTotal = total;
    this.host.elements.tableBody.replaceChildren();
    const fragment = document.createDocumentFragment();
    const appendSpacer = (rows: number): void => {
      if (rows <= 0) return;
      const height = rows * NATIVE_TABLE_ROW_HEIGHT;
      const spacer = document.createElement('tr');
      spacer.className = 'file-table-spacer';
      spacer.setAttribute('aria-hidden', 'true');
      spacer.style.height = `${height}px`;
      const cell = document.createElement('td');
      cell.colSpan = 7;
      cell.style.height = `${height}px`;
      spacer.append(cell);
      fragment.append(spacer);
    };
    appendSpacer(start);
    let activeRoving = roving;
    if (total > 0 && (activeRoving < 0 || !visibleIndices.slice(start, end).includes(activeRoving))) {
      activeRoving = visibleIndices[start];
    }
    for (let position = start; position < end; position++) {
      const index = visibleIndices[position];
      const entry = entries[index];
      const row = document.createElement('tr');
      row.dataset.index = String(index);
      row.dataset.position = String(position);
      row.tabIndex = index === activeRoving ? 0 : -1;
      row.setAttribute('aria-selected', String(selectedIndices.has(index)));

      const nameCell = document.createElement('td');
      const nameWrap = document.createElement('span');
      nameWrap.className = 'file-name-cell';
      const icon = document.createElement('span');
      icon.className = `file-kind-icon ${entry.type}`;
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = entry.type === 'directory' ? '\u25a0' : entry.type === 'symlink' ? '\u2197' : '\u25a1';
      const name = document.createElement('span');
      name.textContent = entry.name;
      nameWrap.append(icon, name);
      if (entry.type === 'symlink' && entry.target) {
        const target = document.createElement('span');
        target.className = 'file-symlink-target';
        target.textContent = ` → ${entry.target}`;
        target.title = entry.target;
        nameWrap.append(target);
      }
      nameCell.append(nameWrap);
      const columns = this.host.columnValues(entry);
      row.append(
        nameCell,
        this.cell(columns[0]),
        this.cell(columns[1]),
        this.cell(columns[2]),
        this.cell(columns[3]),
        this.cell(columns[4]),
        this.cell(columns[5]),
      );
      fragment.append(row);
    }
    appendSpacer(total - end);
    this.host.elements.tableBody.append(fragment);
    if (this.host.elements.tableWrap.scrollTop !== previousScrollTop) {
      this.host.elements.tableWrap.scrollTop = previousScrollTop;
    }
  }

  ensureVisible(position: number): void {
    if (this.sliceTotal <= NATIVE_TABLE_VIRTUALIZE_THRESHOLD) return;
    const elements = this.host.elements;
    const wrap = elements.tableWrap;
    const headerHeight = (elements.tableBody.parentElement as HTMLTableElement | null)?.tHead?.getBoundingClientRect().height ?? 25;
    const viewport = Math.max(NATIVE_TABLE_ROW_HEIGHT, wrap.clientHeight - (headerHeight || 25));
    const top = position * NATIVE_TABLE_ROW_HEIGHT;
    const bottom = top + NATIVE_TABLE_ROW_HEIGHT;
    if (top < wrap.scrollTop) wrap.scrollTop = top;
    else if (bottom > wrap.scrollTop + viewport) wrap.scrollTop = bottom - viewport;
  }

  rowAtPosition(position: number): HTMLTableRowElement | null {
    const rows = this.host.elements.tableBody.querySelectorAll<HTMLTableRowElement>('tr[data-position]');
    for (const row of rows) {
      if (row.dataset.position === String(position)) return row;
    }
    return null;
  }

  rowFromEvent(event: Event): HTMLTableRowElement | null {
    const target = event.target instanceof Element ? event.target.closest<HTMLTableRowElement>('tr[data-index]') : null;
    if (!target || !this.host.elements.tableBody.contains(target)) return null;
    return target;
  }

  private cell(text: string): HTMLTableCellElement {
    const cell = document.createElement('td');
    cell.textContent = text;
    cell.title = text;
    return cell;
  }
}
