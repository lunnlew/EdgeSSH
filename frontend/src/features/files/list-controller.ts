import type { SftpClientMessage } from '../../../../src/shared/protocol';
import type { FileListView } from './list-view';
import { fileListColumnValues, isChineseLanguage } from './file-list-format';
import { isFileSortKey, loadFileSort, nextFileSort, saveFileSort, sortFileEntries, type FileSort, type FileSortKey } from './sort';
import { entryPath, type JsonRecord, type LocalizedText, type SFTPEntry } from './model';
import { NativeFileTable, NATIVE_TABLE_VIRTUALIZE_THRESHOLD } from './native-file-table';
import type { FileManagerElements } from './elements';
import type { RemoteSearchController } from './search-controller';

const FILTER_DEBOUNCE_MS = 100;

interface FileBrowserDeps {
  elements: FileManagerElements;
  getLanguage(): string;
  isReady(): boolean;
  hasTransfer(): boolean;
  cwd(): string;
  generation(): number;
  createRequest(operation: string, path: string): string;
  deletePending(requestId: string): void;
  pendingOperation(requestId: string): { generation: number; operation: string; path: string } | undefined;
  send(message: SftpClientMessage): void;
  setStatus(copy: LocalizedText): void;
  updateStatusText(copy: LocalizedText): void;
  showError(message: string): void;
  showProgress(operation: 'search', label: string, percent: number): void;
  hideProgress(): void;
  updateProgressLanguage(): void;
  updateControls(): void;
  activate(entry: SFTPEntry): void;
}

/** 文件列表状态与渲染：筛选、排序、原生虚拟表格与独立页虚拟列表共享入口。 */
export class FileBrowserController {
  private items: SFTPEntry[] = [];
  private fileSort: FileSort = loadFileSort();
  private selectedIndex = -1;
  private selectedIndices = new Set<number>();
  private anchorIndex = -1;
  private pointerDownRow = false;
  private filterQuery = '';
  private visibleIndices: number[] = [];
  private listTruncated = false;
  private listResetRevision = 0;
  private listView: FileListView | null = null;
  private filterTimer: ReturnType<typeof setTimeout> | null = null;
  private tableScrollFrame: number | null = null;
  private readonly table: NativeFileTable;
  private search: RemoteSearchController | null = null;
  private searchLoad: Promise<RemoteSearchController> | null = null;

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
      if (event.key === 'Enter') {
        event.preventDefault();
        this.cancelFilterTimer();
        this.startRemoteSearch();
        return;
      }
      if (event.key !== 'Escape' || this.deps.elements.filter.value === '') return;
      event.preventDefault();
      event.stopPropagation();
      if (this.searchActive) this.cancelRemoteSearch();
      this.deps.elements.filter.value = '';
      this.cancelFilterTimer();
      this.applyFilter('');
    }, { signal });
    this.deps.elements.search.addEventListener('click', () => this.startRemoteSearch(), { signal });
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
    this.deps.elements.tableBody.addEventListener('pointerdown', (event) => {
      if (this.table.rowFromEvent(event)) this.pointerDownRow = true;
    }, { signal });
    const clearPointer = (): void => { this.pointerDownRow = false; };
    this.deps.elements.tableBody.addEventListener('pointerup', clearPointer, { signal });
    this.deps.elements.tableBody.addEventListener('pointercancel', clearPointer, { signal });
    this.deps.elements.tableBody.addEventListener('click', (event) => {
      const target = this.table.rowFromEvent(event);
      if (!target) return;
      this.pointerDownRow = false;
      const index = Number(target.dataset.index);
      if (!Number.isInteger(index) || !this.items[index]) return;
      this.selectIndex(index, { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey }, true);
    }, { signal });
    this.deps.elements.tableBody.addEventListener('focusin', (event) => {
      if (this.pointerDownRow) return;
      const target = this.table.rowFromEvent(event);
      if (!target) return;
      const index = Number(target.dataset.index);
      if (!Number.isInteger(index) || !this.items[index]) return;
      if (this.selectedIndices.has(index)) return;
      this.selectIndex(index, {}, false);
    }, { signal });
    this.deps.elements.tableBody.addEventListener('dblclick', (event) => {
      const target = this.table.rowFromEvent(event);
      if (!target) return;
      const index = Number(target.dataset.index);
      if (!Number.isInteger(index)) return;
      this.selectIndex(index, {}, true);
      const entry = this.items[index];
      if (entry) this.deps.activate(entry);
    }, { signal });
    this.deps.elements.tableBody.addEventListener('keydown', (event) => {
      const target = this.table.rowFromEvent(event);
      if (!target) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        const index = Number(target.dataset.index);
        if (!Number.isInteger(index)) return;
        this.selectEntry(index, {});
        const entry = this.items[index];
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
    this.search?.abortState();
    this.searchLoad = null;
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
    const selectedNames = new Set(this.selectedEntries().map((entry) => entry.name));
    const primaryName = this.selectedEntry()?.name;
    const anchorName = this.anchorIndex >= 0 ? this.items[this.anchorIndex]?.name : undefined;
    this.items = sortFileEntries(this.items, next, isChineseLanguage(this.deps.getLanguage()) ? 'zh-CN' : 'en');
    this.updateFilteredEntries();
    this.selectedIndices = new Set<number>();
    this.items.forEach((entry, index) => {
      if (selectedNames.has(entry.name) && this.visibleIndices.includes(index)) this.selectedIndices.add(index);
    });
    this.selectedIndex = primaryName === undefined
      ? -1
      : this.items.findIndex((entry, index) => entry.name === primaryName && this.visibleIndices.includes(index));
    this.anchorIndex = anchorName === undefined
      ? this.selectedIndex
      : this.items.findIndex((entry, index) => entry.name === anchorName && this.visibleIndices.includes(index));
    this.deps.elements.tableWrap.scrollTop = 0;
    this.renderEntries();
    this.updateSortHeaders();
    this.deps.updateControls();
  }

  selectEntry(index: number, modifiers: { toggle?: boolean; range?: boolean } = {}): void {
    const selectable = Number.isInteger(index) && this.items[index] !== undefined
      && (!this.filterQuery || this.visibleIndices.includes(index));
    if (!selectable) {
      this.selectedIndices = new Set();
      this.selectedIndex = -1;
      this.anchorIndex = -1;
      this.syncSelectionDom();
      this.deps.updateControls();
      return;
    }
    if (modifiers.range && this.anchorIndex >= 0 && this.visibleIndices.includes(this.anchorIndex)) {
      const from = this.visibleIndices.indexOf(this.anchorIndex);
      const to = this.visibleIndices.indexOf(index);
      if (from >= 0 && to >= 0) {
        const [start, end] = from <= to ? [from, to] : [to, from];
        this.selectedIndices = new Set(this.visibleIndices.slice(start, end + 1));
        this.selectedIndex = index;
        this.syncSelectionDom();
        this.deps.updateControls();
        return;
      }
    }
    if (modifiers.toggle) {
      if (this.selectedIndices.has(index)) {
        this.selectedIndices.delete(index);
        if (this.selectedIndex === index) {
          const remaining = this.visibleIndices.filter((candidate) => this.selectedIndices.has(candidate));
          this.selectedIndex = remaining.length ? remaining[remaining.length - 1] : -1;
        }
        this.anchorIndex = index;
      } else {
        this.selectedIndices.add(index);
        this.selectedIndex = index;
        this.anchorIndex = index;
      }
      this.syncSelectionDom();
      this.deps.updateControls();
      return;
    }
    this.selectedIndices = new Set([index]);
    this.selectedIndex = index;
    this.anchorIndex = index;
    this.syncSelectionDom();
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
    if (this.searchActive) this.cancelRemoteSearch(true);
    this.items = this.sortedEntries(entries);
    if (directoryChanged) {
      this.clearFilterInput();
      this.deps.elements.tableWrap.scrollTop = 0;
    }
    this.selectedIndex = -1;
    this.selectedIndices = new Set();
    this.anchorIndex = -1;
    this.listTruncated = isTruncated;
    this.listResetRevision++;
    this.updateFilteredEntries();
    this.updateEmptyState();
    this.renderEntries();
    return this.listCountStatus();
  }

  resetListing(): void {
    this.search?.abortState();
    this.searchLoad = null;
    this.items = [];
    this.selectedIndex = -1;
    this.selectedIndices = new Set();
    this.anchorIndex = -1;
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
    if (this.searchActive) this.deps.updateProgressLanguage();
  }

  render(): void {
    this.renderEntries();
  }

  selectedEntry(): SFTPEntry | null {
    return this.selectedIndex >= 0 ? this.items[this.selectedIndex] ?? null : null;
  }

  /** 多选条目按当前可见顺序返回；无多选时回退到主选中项。 */
  selectedEntries(): SFTPEntry[] {
    const entries: SFTPEntry[] = [];
    for (const index of this.visibleIndices) {
      if (this.selectedIndices.has(index) && this.items[index]) entries.push(this.items[index]);
    }
    if (entries.length === 0) {
      const primary = this.selectedEntry();
      return primary ? [primary] : [];
    }
    return entries;
  }

  get searchActive(): boolean {
    return this.search?.active ?? false;
  }

  /** 搜索控制器按需加载，避免把远端搜索代码塞进文件管理首屏 chunk。 */
  private loadSearch(): Promise<RemoteSearchController> {
    if (this.search) return Promise.resolve(this.search);
    if (!this.searchLoad) {
      this.searchLoad = import('./search-controller.ts').then(({ createSearchController }) => {
        this.search = createSearchController(this.deps, {
          applySearchResults: (entries) => {
            this.filterQuery = '';
            this.deps.elements.filter.value = '';
            this.applyListing(entries, false, false);
          },
          renderEntries: () => this.renderEntries(),
          setSymlinkTarget: (path, target) => {
            const entry = this.items.find((item) => entryPath(this.deps.cwd(), item) === path);
            if (entry) entry.target = target;
          },
        });
        return this.search;
      });
    }
    return this.searchLoad;
  }

  private withSearch(task: (search: RemoteSearchController) => void): Promise<void> {
    if (this.search) {
      task(this.search);
      return Promise.resolve();
    }
    return this.loadSearch().then(task);
  }

  startRemoteSearch(query?: string): Promise<void> {
    return this.withSearch((search) => search.start(query));
  }

  cancelRemoteSearch(silent = false): void {
    this.search?.cancel(silent);
  }

  handleSearchProgress(message: JsonRecord): Promise<void> {
    return this.withSearch((search) => search.progress(message));
  }

  handleSearchResult(message: JsonRecord): Promise<void> {
    return this.withSearch((search) => search.result(message));
  }

  handleSearchCancelled(message: JsonRecord): Promise<void> {
    return this.withSearch((search) => search.cancelled(message));
  }

  handleSearchError(requestId: string): void {
    this.search?.error(requestId);
  }

  handleReadlinkResult(message: JsonRecord): Promise<void> {
    return this.withSearch((search) => search.readlinkResult(message));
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
    const visibleSet = new Set(visible);
    for (const index of [...this.selectedIndices]) {
      if (!visibleSet.has(index)) this.selectedIndices.delete(index);
    }
    if (this.selectedIndex >= 0 && !this.selectedIndices.has(this.selectedIndex)) {
      const remaining = visible.filter((index) => this.selectedIndices.has(index));
      this.selectedIndex = remaining.length ? remaining[remaining.length - 1] : -1;
      this.selectedIndices = new Set(remaining);
    }
    if (this.anchorIndex >= 0 && !visibleSet.has(this.anchorIndex)) this.anchorIndex = this.selectedIndex;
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
        selectedIds: this.visibleIndices
          .filter((index) => this.selectedIndices.has(index))
          .map((index) => this.items[index]?.name)
          .filter((name): name is string => name !== undefined),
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
    this.table.render(this.items, this.visibleIndices, this.selectedIndices, this.rovingIndex());
  }

  /** 更新已渲染行与虚拟列表的选中视觉，不重建原生表格（避免打断焦点）。 */
  private syncSelectionDom(): void {
    const selected = this.selectedEntry();
    if (this.deps.isReady() && !this.searchActive && selected?.type === 'symlink' && selected.target) {
      this.deps.updateStatusText({
        zh: `符号链接 ${selected.name} → ${selected.target}`,
        en: `Symbolic link ${selected.name} → ${selected.target}`,
      });
    }
    if (this.listView) {
      this.listView.setSelection(
        this.visibleIndices
          .filter((index) => this.selectedIndices.has(index))
          .map((index) => this.items[index]?.name)
          .filter((name): name is string => name !== undefined),
        this.selectedEntry()?.name,
      );
      return;
    }
    const roving = this.rovingIndex();
    for (const row of this.deps.elements.tableBody.querySelectorAll<HTMLTableRowElement>('tr[data-index]')) {
      const index = Number(row.dataset.index);
      row.setAttribute('aria-selected', String(this.selectedIndices.has(index)));
      row.tabIndex = index === roving ? 0 : -1;
    }
  }

  private selectIndex(index: number, modifiers: { toggle?: boolean; range?: boolean }, focus: boolean): void {
    this.selectEntry(index, modifiers);
    if (!focus) return;
    const row = this.rowForIndex(index);
    if (row) row.focus();
  }

  private rowForIndex(index: number): HTMLTableRowElement | null {
    const rows = this.deps.elements.tableBody.querySelectorAll<HTMLTableRowElement>('tr[data-index]');
    for (const row of rows) {
      if (row.dataset.index === String(index)) return row;
    }
    return null;
  }

  /** 移动原生表格选择到可见位置（并保证目标行已渲染、可聚焦）。 */
  private selectVisiblePosition(position: number): void {
    const total = this.visibleIndices.length;
    if (position < 0 || position >= total) return;
    const index = this.visibleIndices[position];
    this.selectedIndex = index;
    this.selectedIndices = new Set([index]);
    this.anchorIndex = index;
    this.table.ensureVisible(position);
    this.renderEntries();
    const row = this.table.rowAtPosition(position);
    if (row) row.focus();
    this.deps.updateControls();
  }

  private rovingIndex(): number {
    if (this.visibleIndices.length === 0) return -1;
    if (this.selectedIndex >= 0 && this.visibleIndices.includes(this.selectedIndex)) return this.selectedIndex;
    return this.visibleIndices[0];
  }
}
