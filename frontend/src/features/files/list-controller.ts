import type { FileListView } from './list-view';
import { fileListColumnValues, isChineseLanguage } from './file-list-format';
import { isFileSortKey, loadFileSort, nextFileSort, saveFileSort, sortFileEntries, type FileSort, type FileSortKey } from './sort';
import type { LocalizedText, SFTPEntry } from './model';
import { NativeFileTable, NATIVE_TABLE_VIRTUALIZE_THRESHOLD } from './native-file-table';
import type { FileManagerElements } from './elements';

const FILTER_DEBOUNCE_MS = 100;

interface FileBrowserDeps {
  elements: FileManagerElements;
  getLanguage(): string;
  isReady(): boolean;
  setStatus(copy: LocalizedText): void;
  updateStatusText(copy: LocalizedText): void;
  updateControls(): void;
  activate(entry: SFTPEntry): void;
}

/** 文件列表状态与渲染：筛选、排序、原生虚拟表格与 Arborist 共享入口。 */
export class FileBrowserController {
  private items: SFTPEntry[] = [];
  private fileSort: FileSort = loadFileSort();
  private selectedIndex = -1;
  private filterQuery = '';
  private visibleIndices: number[] = [];
  private listTruncated = false;
  private listResetRevision = 0;
  private listView: FileListView | null = null;
  private filterTimer: ReturnType<typeof setTimeout> | null = null;
  private tableScrollFrame: number | null = null;
  private readonly table: NativeFileTable;

  constructor(private readonly deps: FileBrowserDeps) {
    this.table = new NativeFileTable({
      elements: deps.elements,
      columnValues: (entry) => fileListColumnValues(entry, deps.getLanguage()),
    });
  }

  get entries(): readonly SFTPEntry[] {
    return this.items;
  }

  bind(signal: AbortSignal): void {
    this.deps.elements.filter.addEventListener('input', () => {
      this.scheduleFilterApply();
    }, { signal });
    this.deps.elements.filter.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || this.deps.elements.filter.value === '') return;
      event.preventDefault();
      event.stopPropagation();
      this.deps.elements.filter.value = '';
      this.cancelFilterTimer();
      this.applyFilter('');
    }, { signal });
    this.deps.elements.tableWrap.addEventListener('scroll', () => {
      if (this.listView || this.visibleIndices.length <= NATIVE_TABLE_VIRTUALIZE_THRESHOLD) return;
      if (this.tableScrollFrame !== null) return;
      this.tableScrollFrame = window.requestAnimationFrame(() => {
        this.tableScrollFrame = null;
        const total = this.visibleIndices.length;
        if (total <= NATIVE_TABLE_VIRTUALIZE_THRESHOLD) return;
        const bounds = this.table.virtualSlice(total);
        if (this.table.sliceMatches(bounds.start, bounds.end, total)) return;
        this.renderEntries();
      });
    }, { signal, passive: true });
    this.deps.elements.tableBody.addEventListener('click', (event) => {
      const target = this.table.rowFromEvent(event);
      if (target) this.selectRow(target, true);
    }, { signal });
    this.deps.elements.tableBody.addEventListener('focusin', (event) => {
      const target = this.table.rowFromEvent(event);
      if (target) this.selectRow(target, false);
    }, { signal });
    this.deps.elements.tableBody.addEventListener('dblclick', (event) => {
      const target = this.table.rowFromEvent(event);
      if (!target) return;
      const entry = this.selectRow(target, true);
      if (entry) this.deps.activate(entry);
    }, { signal });
    this.deps.elements.tableBody.addEventListener('keydown', (event) => {
      const target = this.table.rowFromEvent(event);
      if (!target) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        const entry = this.selectRow(target, false);
        if (entry) this.deps.activate(entry);
        return;
      }
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const current = Number(target.dataset.position);
      const last = this.visibleIndices.length - 1;
      if (last < 0) return;
      const next = event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? last
          : Math.max(0, Math.min(last, (Number.isInteger(current) ? current : 0) + (event.key === 'ArrowUp' ? -1 : 1)));
      this.selectVisiblePosition(next);
    }, { signal });
    const table = this.deps.elements.tableWrap.querySelector('.file-table');
    table?.addEventListener('click', (event) => {
      const button = (event.target as Element | null)?.closest<HTMLButtonElement>('button[data-sort-key]');
      if (!button || !table.contains(button)) return;
      const key = button.dataset.sortKey;
      if (isFileSortKey(key)) this.sortBy(key);
    }, { signal });
    this.updateSortHeaders();
  }

  cancelPending(): void {
    this.cancelFilterTimer();
    if (this.tableScrollFrame !== null) {
      window.cancelAnimationFrame(this.tableScrollFrame);
      this.tableScrollFrame = null;
    }
  }

  setListView(view: FileListView | null): void {
    this.listView = view;
    this.renderEntries();
  }

  /** 切换本地排序：只重排当前目录已加载条目，不发起 SFTP 请求。 */
  sortBy(key: FileSortKey): void {
    if (!this.deps.isReady() || !isFileSortKey(key)) return;
    const next = nextFileSort(this.fileSort, key);
    this.fileSort = next;
    saveFileSort(next);
    const selectedName = this.selectedEntry()?.name;
    this.items = sortFileEntries(this.items, next, isChineseLanguage(this.deps.getLanguage()) ? 'zh-CN' : 'en');
    this.updateFilteredEntries();
    this.selectedIndex = selectedName === undefined
      ? -1
      : this.items.findIndex((entry, index) => entry.name === selectedName && this.visibleIndices.includes(index));
    this.deps.elements.tableWrap.scrollTop = 0;
    this.renderEntries();
    this.updateSortHeaders();
    this.deps.updateControls();
  }

  selectEntry(index: number): void {
    const selectable = Number.isInteger(index) && this.items[index] !== undefined
      && (!this.filterQuery || this.visibleIndices.includes(index));
    this.selectedIndex = selectable ? index : -1;
    this.deps.updateControls();
  }

  activateIndex(index: number): void {
    this.selectEntry(index);
    const entry = this.selectedEntry();
    if (entry) this.deps.activate(entry);
  }

  sortedEntries(entries: SFTPEntry[], sort: FileSort = this.fileSort): SFTPEntry[] {
    return sortFileEntries(entries, sort, isChineseLanguage(this.deps.getLanguage()) ? 'zh-CN' : 'en');
  }

  applyListing(entries: SFTPEntry[], isTruncated: boolean, directoryChanged: boolean): LocalizedText {
    this.items = this.sortedEntries(entries);
    if (directoryChanged) {
      this.clearFilterInput();
      this.deps.elements.tableWrap.scrollTop = 0;
    }
    this.selectedIndex = -1;
    this.listTruncated = isTruncated;
    this.listResetRevision++;
    this.updateFilteredEntries();
    this.updateEmptyState();
    this.renderEntries();
    return this.listCountStatus();
  }

  resetListing(): void {
    this.items = [];
    this.selectedIndex = -1;
    this.clearFilterInput();
    this.visibleIndices = [];
    this.listTruncated = false;
    this.listResetRevision++;
    this.renderEntries();
  }

  refreshLanguage(): void {
    this.updateFilteredEntries();
    this.updateEmptyState();
    this.renderEntries();
  }

  render(): void {
    this.renderEntries();
  }

  selectedEntry(): SFTPEntry | null {
    return this.selectedIndex >= 0 ? this.items[this.selectedIndex] ?? null : null;
  }

  private updateSortHeaders(): void {
    const table = this.deps.elements.tableWrap.querySelector('.file-table');
    if (!table) return;
    for (const header of table.querySelectorAll<HTMLTableCellElement>('thead th[data-column]')) {
      const key = header.dataset.column;
      if (!isFileSortKey(key) || !header.querySelector('button[data-sort-key]')) continue;
      header.setAttribute('aria-sort', key === this.fileSort.key
        ? (this.fileSort.direction === 'asc' ? 'ascending' : 'descending')
        : 'none');
    }
  }

  private clearFilterInput(): void {
    this.cancelFilterTimer();
    this.filterQuery = '';
    this.deps.elements.filter.value = '';
  }

  private cancelFilterTimer(): void {
    if (this.filterTimer === null) return;
    clearTimeout(this.filterTimer);
    this.filterTimer = null;
  }

  private scheduleFilterApply(): void {
    this.cancelFilterTimer();
    this.filterTimer = setTimeout(() => {
      this.filterTimer = null;
      this.applyFilter(this.deps.elements.filter.value);
    }, FILTER_DEBOUNCE_MS);
  }

  private updateFilteredEntries(): void {
    const query = this.filterQuery.toLocaleLowerCase();
    const visible: number[] = [];
    this.items.forEach((entry, index) => {
      if (!query || entry.name.toLocaleLowerCase().includes(query)) visible.push(index);
    });
    this.visibleIndices = visible;
    if (this.selectedIndex >= 0 && !this.visibleIndices.includes(this.selectedIndex)) this.selectedIndex = -1;
  }

  private applyFilter(value: string): void {
    this.filterQuery = value.trim();
    this.updateFilteredEntries();
    this.deps.elements.tableWrap.scrollTop = 0;
    this.updateEmptyState();
    this.renderEntries();
    if (this.deps.isReady() && this.deps.elements.loading.hidden && this.deps.elements.error.hidden) {
      this.deps.updateStatusText(this.listCountStatus());
    }
    this.deps.updateControls();
  }

  private listCountStatus(): LocalizedText {
    const total = this.items.length;
    const visible = this.visibleIndices.length;
    const truncated = this.listTruncated;
    if (this.filterQuery) {
      return {
        zh: `匹配 ${visible} / ${total} 个项目${truncated ? '（列表已截断）' : ''}`,
        en: `${visible} of ${total} item${total === 1 ? '' : 's'} match${truncated ? ' (list truncated)' : ''}`,
      };
    }
    return {
      zh: `${total} 个项目${truncated ? '（列表已截断）' : ''}`,
      en: `${total} item${total === 1 ? '' : 's'}${truncated ? ' (list truncated)' : ''}`,
    };
  }

  private updateEmptyState(): void {
    if (!this.deps.isReady() || !this.deps.elements.loading.hidden || !this.deps.elements.error.hidden) {
      this.deps.elements.empty.hidden = true;
      return;
    }
    if (this.items.length === 0) {
      this.setEmptyCopy({ zh: '此目录为空', en: 'This folder is empty' });
      this.deps.elements.empty.hidden = false;
      return;
    }
    if (this.filterQuery && this.visibleIndices.length === 0) {
      this.setEmptyCopy({ zh: '没有匹配的项目', en: 'No matching items' });
      this.deps.elements.empty.hidden = false;
      return;
    }
    this.deps.elements.empty.hidden = true;
  }

  private setEmptyCopy(copy: LocalizedText): void {
    this.deps.elements.empty.dataset.i18nZh = copy.zh;
    this.deps.elements.empty.dataset.i18nEn = copy.en;
    this.deps.elements.empty.textContent = isChineseLanguage(this.deps.getLanguage()) ? copy.zh : copy.en;
  }

  private renderEntries(): void {
    const total = this.visibleIndices.length;
    if (this.listView) {
      this.table.clear(total);
      this.listView.render({
        chinese: isChineseLanguage(this.deps.getLanguage()),
        selectedId: this.selectedEntry()?.name,
        sort: this.fileSort,
        resetKey: String(this.listResetRevision),
        items: this.visibleIndices.map((index) => {
          const entry = this.items[index];
          return {
            id: entry.name, name: entry.name, index, entry,
            columns: fileListColumnValues(entry, this.deps.getLanguage()),
          };
        }),
      });
      return;
    }
    this.table.render(this.items, this.visibleIndices, this.selectedIndex, this.rovingIndex());
  }

  /** 移动原生表格选择到可见位置（并保证目标行已渲染、可聚焦）。 */
  private selectVisiblePosition(position: number): void {
    const total = this.visibleIndices.length;
    if (position < 0 || position >= total) return;
    this.selectedIndex = this.visibleIndices[position];
    this.table.ensureVisible(position);
    this.renderEntries();
    const row = this.table.rowAtPosition(position);
    if (row) this.selectRow(row, true);
    else this.deps.updateControls();
  }

  private selectRow(target: HTMLTableRowElement, focus: boolean): SFTPEntry | null {
    const index = Number(target.dataset.index);
    if (!Number.isInteger(index) || !this.items[index]) return null;
    this.selectedIndex = index;
    for (const row of this.deps.elements.tableBody.querySelectorAll<HTMLTableRowElement>('tr[data-index]')) {
      const selected = row === target;
      row.setAttribute('aria-selected', String(selected));
      row.tabIndex = selected ? 0 : -1;
    }
    if (focus) target.focus();
    this.deps.updateControls();
    return this.items[index];
  }

  private rovingIndex(): number {
    if (this.visibleIndices.length === 0) return -1;
    if (this.selectedIndex >= 0 && this.visibleIndices.includes(this.selectedIndex)) return this.selectedIndex;
    return this.visibleIndices[0];
  }
}
