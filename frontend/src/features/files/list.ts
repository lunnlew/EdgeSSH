import { fileKind, fileKindLabels, fileKindPaths } from './kind';
import { bilingual } from '../../shared/i18n.ts';
import { fileListHeaders } from './list-model';
import type { FileSortKey } from './sort';
import type { FileListItem, FileListSnapshot, FileListView } from './list-view';
import './list.css';

export interface FileListSelectModifiers {
  toggle?: boolean;
  range?: boolean;
}

interface FileListActions {
  select(index: number, modifiers?: FileListSelectModifiers): void;
  activate(index: number): void;
  sort(key: FileSortKey): void;
}

const SORTABLE_HEADERS: Array<FileSortKey | undefined> = ['name', 'size', 'type', 'mtime'];
const ROW_HEIGHT = 44;
const MOBILE_ROW_HEIGHT = 48;
const OVERSCAN_ROWS = 4;
const TYPEAHEAD_RESET_MS = 600;

/** 独立文件页的虚拟列表：直接维护可回收的 DOM 行，避免为单个列表引入整套前端框架。 */
export class VirtualFileList implements FileListView {
  private readonly header: HTMLDivElement;
  private readonly viewport: HTMLDivElement;
  private readonly spacer: HTMLDivElement;
  private readonly resizeObserver: ResizeObserver;
  private readonly media = matchMedia('(max-width: 600px)');
  private readonly bindings = new AbortController();
  private items: FileListItem[] = [];
  private chinese = true;
  private selectedId: string | undefined;
  private selectedIds = new Set<string>();
  private sortKey: string | undefined;
  private resetKey: string | undefined;
  private scrollFrame: number | null = null;
  private typeahead = '';
  private typeaheadTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly host: HTMLElement, private readonly actions: FileListActions) {
    this.header = document.createElement('div');
    this.header.className = 'files-list-header files-list-columns';
    this.header.setAttribute('role', 'row');
    this.viewport = document.createElement('div');
    this.viewport.className = 'files-list-viewport';
    this.viewport.setAttribute('role', 'tree');
    this.viewport.tabIndex = 0;
    this.spacer = document.createElement('div');
    this.spacer.className = 'files-list-spacer';
    this.viewport.append(this.spacer);
    this.host.append(this.header, this.viewport);

    this.header.addEventListener('click', (event) => {
      const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-sort-key]') : null;
      if (!button || !this.header.contains(button)) return;
      const key = button.dataset.sortKey as FileSortKey | undefined;
      if (key && SORTABLE_HEADERS.includes(key)) this.actions.sort(key);
    }, { signal: this.bindings.signal });
    this.viewport.addEventListener('keydown', (event) => this.handleKeyDown(event), { signal: this.bindings.signal });
    this.viewport.addEventListener('click', (event) => {
      const row = this.rowFromEvent(event);
      if (!row) return;
      const modifiers = { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey };
      if (!modifiers.toggle && !modifiers.range) this.selectRow(row, true);
      this.actions.select(Number(row.dataset.index), modifiers);
    }, { signal: this.bindings.signal });
    this.viewport.addEventListener('dblclick', (event) => {
      const row = this.rowFromEvent(event);
      if (!row) return;
      this.selectRow(row, true);
      this.actions.activate(Number(row.dataset.index));
    }, { signal: this.bindings.signal });
    this.viewport.addEventListener('scroll', () => {
      if (this.scrollFrame !== null) return;
      this.scrollFrame = requestAnimationFrame(() => {
        this.scrollFrame = null;
        this.renderRows();
      });
    }, { signal: this.bindings.signal, passive: true });
    this.media.addEventListener('change', () => this.renderRows(), { signal: this.bindings.signal });
    this.resizeObserver = new ResizeObserver(() => this.renderRows());
    this.resizeObserver.observe(this.viewport);
  }

  render(snapshot: FileListSnapshot): void {
    const reset = this.resetKey !== snapshot.resetKey;
    const sortChanged = this.sortKey !== `${snapshot.sort?.key}:${snapshot.sort?.direction}`;
    this.resetKey = snapshot.resetKey;
    this.sortKey = `${snapshot.sort?.key}:${snapshot.sort?.direction}`;
    this.chinese = snapshot.chinese;
    this.selectedId = snapshot.selectedId;
    this.selectedIds = new Set(snapshot.selectedIds ?? (snapshot.selectedId ? [snapshot.selectedId] : []));
    this.items = snapshot.items.map((item) => ({
      ...item,
      columns: item.columns.map((text, index) => index === 1 && item.entry.type === 'file'
        ? fileKindLabels[fileKind(item.entry)][snapshot.chinese ? 'zh' : 'en']
        : text),
    }));
    this.renderHeader();
    this.viewport.setAttribute('aria-label', bilingual('文件列表', 'File list'));
    if (reset || sortChanged) {
      this.viewport.scrollTop = 0;
      this.resetTypeahead();
    }
    this.renderRows();
  }

  setSelection(selectedIds: readonly string[], primaryId?: string): void {
    this.selectedIds = new Set(selectedIds);
    this.selectedId = primaryId ?? selectedIds[selectedIds.length - 1];
    for (const candidate of this.spacer.querySelectorAll<HTMLDivElement>('.files-list-row')) {
      const selected = candidate.dataset.id !== undefined && this.selectedIds.has(candidate.dataset.id);
      candidate.classList.toggle('is-selected', selected);
      candidate.setAttribute('aria-selected', String(selected));
    }
  }

  destroy(): void {
    if (this.scrollFrame !== null) cancelAnimationFrame(this.scrollFrame);
    this.resetTypeahead();
    this.resizeObserver.disconnect();
    this.bindings.abort();
    this.spacer.replaceChildren();
    this.host.remove();
  }

  private renderHeader(): void {
    const headers = fileListHeaders(this.chinese);
    const fragment = document.createDocumentFragment();
    headers.forEach((title, index) => {
      const key = SORTABLE_HEADERS[index];
      const active = key !== undefined && key === this.currentSortKey();
      const direction = active ? this.currentSortDirection() : undefined;
      const cell = document.createElement('span');
      cell.setAttribute('role', 'columnheader');
      if (index > 0) cell.className = `column-${index - 1}`;
      if (active) cell.setAttribute('aria-sort', direction === 'asc' ? 'ascending' : 'descending');
      else if (key) cell.setAttribute('aria-sort', 'none');
      if (key) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'files-list-sort-button';
        button.dataset.sortKey = key;
        button.append(title);
        const indicator = document.createElement('span');
        indicator.className = 'files-list-sort-indicator';
        indicator.setAttribute('aria-hidden', 'true');
        indicator.textContent = active ? (direction === 'asc' ? '↑' : '↓') : '↕';
        button.append(indicator);
        cell.append(button);
      } else {
        cell.textContent = title;
      }
      fragment.append(cell);
    });
    this.header.replaceChildren(fragment);
  }

  private currentSortKey(): FileSortKey | undefined {
    const key = this.sortKey?.split(':')[0];
    return SORTABLE_HEADERS.includes(key as FileSortKey) ? key as FileSortKey : undefined;
  }

  private currentSortDirection(): 'asc' | 'desc' | undefined {
    const direction = this.sortKey?.split(':')[1];
    return direction === 'asc' || direction === 'desc' ? direction : undefined;
  }

  private renderRows(): void {
    const focused = this.focusedRowIndex();
    const total = this.items.length;
    const rowHeight = this.rowHeight();
    const viewportHeight = this.viewport.clientHeight || 600;
    const scrollTop = Math.max(0, this.viewport.scrollTop);
    let start = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN_ROWS);
    let end = Math.min(total, Math.ceil((scrollTop + viewportHeight) / rowHeight) + OVERSCAN_ROWS);
    if (start >= total) start = Math.max(0, total - 1);
    if (end <= start) end = Math.min(total, start + 1);
    this.spacer.style.height = `${total * rowHeight}px`;
    const fragment = document.createDocumentFragment();
    for (let position = start; position < end; position++) {
      const item = this.items[position];
      const row = this.createRow(item, position, rowHeight);
      fragment.append(row);
    }
    this.spacer.replaceChildren(fragment);
    if (focused !== null) {
      this.spacer.querySelector<HTMLDivElement>(`.files-list-row[data-index="${focused}"]`)?.focus();
    }
  }

  private createRow(item: FileListItem, position: number, rowHeight: number): HTMLDivElement {
    const kind = fileKind(item.entry);
    const row = document.createElement('div');
    const selected = this.selectedIds.has(item.id);
    row.className = `files-list-row${selected ? ' is-selected' : ''}`;
    row.dataset.index = String(item.index);
    row.dataset.position = String(position);
    row.dataset.id = item.id;
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-label', item.name);
    row.setAttribute('aria-selected', String(selected));
    row.tabIndex = -1;
    row.style.top = `${position * rowHeight}px`;
    row.style.height = `${rowHeight}px`;

    const columns = document.createElement('div');
    columns.className = 'files-list-columns';
    const name = document.createElement('span');
    name.className = 'files-list-name';
    name.title = item.entry.name;
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', `files-list-icon is-${kind}`);
    icon.dataset.fileKind = kind;
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    for (const pathData of fileKindPaths[kind]) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', pathData);
      icon.append(path);
    }
    const label = document.createElement('span');
    label.textContent = item.entry.name;
    name.append(icon, label);
    columns.append(name);
    item.columns.forEach((text, index) => {
      const cell = document.createElement('span');
      cell.className = `files-list-meta column-${index}`;
      cell.title = text;
      cell.textContent = text;
      columns.append(cell);
    });
    row.append(columns);
    return row;
  }

  private handleKeyDown(event: KeyboardEvent): void {
    const target = event.target;
    if (target instanceof Element && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const total = this.items.length;
    if (event.key === 'Enter') {
      const row = this.rowFromEvent(event);
      const index = row ? Number(row.dataset.index) : this.selectedIndex();
      if (!Number.isInteger(index)) return;
      event.preventDefault();
      event.stopPropagation();
      this.actions.activate(index);
      return;
    }
    if (event.key === 'Home' || event.key === 'End' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      if (total === 0) return;
      event.preventDefault();
      const current = this.currentPosition();
      const next = event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? total - 1
          : Math.max(0, Math.min(total - 1, current + (event.key === 'ArrowUp' ? -1 : 1)));
      this.focusPosition(next);
      return;
    }
    if (event.key.length !== 1 || event.key === ' ') return;
    this.typeahead += event.key.toLocaleLowerCase();
    this.scheduleTypeaheadReset();
    const match = this.items.find((item) => item.name.toLocaleLowerCase().startsWith(this.typeahead));
    if (match) this.focusPosition(this.items.indexOf(match));
  }

  private focusPosition(position: number): void {
    const item = this.items[position];
    if (!item) return;
    const rowHeight = this.rowHeight();
    const viewportHeight = this.viewport.clientHeight || 600;
    const top = position * rowHeight;
    const bottom = top + rowHeight;
    if (top < this.viewport.scrollTop) this.viewport.scrollTop = top;
    else if (bottom > this.viewport.scrollTop + viewportHeight) this.viewport.scrollTop = bottom - viewportHeight;
    this.selectRow(this.rowForIndex(item.index, true), true);
    this.actions.select(item.index);
  }

  private selectRow(row: HTMLDivElement | null, focus: boolean): void {
    if (!row) return;
    this.selectedId = row.dataset.id;
    this.selectedIds = new Set(row.dataset.id ? [row.dataset.id] : []);
    for (const candidate of this.spacer.querySelectorAll<HTMLDivElement>('.files-list-row')) {
      const selected = candidate === row;
      candidate.classList.toggle('is-selected', selected);
      candidate.setAttribute('aria-selected', String(selected));
    }
    if (focus) row.focus();
  }

  private rowFromEvent(event: Event): HTMLDivElement | null {
    const row = event.target instanceof Element ? event.target.closest<HTMLDivElement>('.files-list-row') : null;
    return row && this.spacer.contains(row) ? row : null;
  }

  private rowForIndex(index: number, reveal: boolean): HTMLDivElement | null {
    let row = this.spacer.querySelector<HTMLDivElement>(`.files-list-row[data-index="${index}"]`);
    if (!row && reveal) {
      this.ensurePositionVisible(index);
      this.renderRows();
      row = this.spacer.querySelector<HTMLDivElement>(`.files-list-row[data-index="${index}"]`);
    }
    return row;
  }

  private ensurePositionVisible(index: number): void {
    const position = this.items.findIndex((item) => item.index === index);
    if (position < 0) return;
    const rowHeight = this.rowHeight();
    const viewportHeight = this.viewport.clientHeight || 600;
    const top = position * rowHeight;
    const bottom = top + rowHeight;
    if (top < this.viewport.scrollTop) this.viewport.scrollTop = top;
    else if (bottom > this.viewport.scrollTop + viewportHeight) this.viewport.scrollTop = bottom - viewportHeight;
  }

  private currentPosition(): number {
    const formatted = this.selectedIndex();
    const index = Number.isInteger(formatted) ? formatted : this.focusedRowIndex();
    const position = this.items.findIndex((item) => item.index === index);
    return position >= 0 ? position : -1;
  }

  private selectedIndex(): number {
    const item = this.items.find((candidate) => candidate.id === this.selectedId);
    return item ? item.index : NaN;
  }

  private focusedRowIndex(): number | null {
    const focused = document.activeElement;
    if (!(focused instanceof HTMLDivElement) || !this.spacer.contains(focused)) return null;
    const index = Number(focused.dataset.index);
    return Number.isInteger(index) ? index : null;
  }

  private rowHeight(): number {
    return this.media.matches ? MOBILE_ROW_HEIGHT : ROW_HEIGHT;
  }

  private resetTypeahead(): void {
    this.typeahead = '';
    if (this.typeaheadTimer !== null) {
      clearTimeout(this.typeaheadTimer);
      this.typeaheadTimer = null;
    }
  }

  private scheduleTypeaheadReset(): void {
    if (this.typeaheadTimer !== null) clearTimeout(this.typeaheadTimer);
    this.typeaheadTimer = setTimeout(() => {
      this.typeahead = '';
      this.typeaheadTimer = null;
    }, TYPEAHEAD_RESET_MS);
  }
}
