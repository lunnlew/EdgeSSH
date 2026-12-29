import type { SftpClientMessage } from '../../../../src/shared/protocol';
import {
  entryPath, fileSizeValue, isRecord, joinPath, normalizePath, numberValue, validateName,
  type JsonRecord, type LocalizedText, type SFTPEntry,
} from './model';

const CLIENT_MAX_SEARCH_QUERY_BYTES = 256;
const CLIENT_SEARCH_MAX_ENTRIES = 5_000;
const CLIENT_SEARCH_MAX_RESULTS = 500;
const CLIENT_SEARCH_MAX_DURATION_MS = 15_000;

export interface SearchDeps {
  elements: { filter: HTMLInputElement; search: HTMLButtonElement };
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
  updateControls(): void;
}

export interface SearchHost extends SearchDeps {
  applySearchResults(entries: SFTPEntry[]): void;
  renderEntries(): void;
  setSymlinkTarget(path: string, target: string): void;
}

export function createSearchController(
  deps: SearchDeps,
  hooks: Pick<SearchHost, 'applySearchResults' | 'renderEntries' | 'setSymlinkTarget'>,
): RemoteSearchController {
  return new RemoteSearchController({ ...deps, ...hooks });
}

/** 远端递归搜索的进度、取消、结果展示与符号链接目标读取（按需动态加载）。 */
export class RemoteSearchController {
  private requestId: string | null = null;
  private generation = 0;
  private query = '';
  private startedAt = 0;

  constructor(private readonly host: SearchHost) {}

  get active(): boolean {
    return this.requestId !== null;
  }

  abortState(): void {
    this.requestId = null;
    this.generation = 0;
    this.query = '';
    this.host.hideProgress();
  }

  start(query?: string): void {
    const value = (query ?? this.host.elements.filter.value).trim();
    if (!this.host.isReady() || this.host.hasTransfer() || !value) return;
    if (new TextEncoder().encode(value).length > CLIENT_MAX_SEARCH_QUERY_BYTES
      || /[\0-\x1f\x7f]/.test(value)) {
      this.host.showError(this.host.getLanguage().toLowerCase().startsWith('zh')
        ? '搜索关键字无效或过长。'
        : 'The search query is invalid or too long.');
      return;
    }
    if (this.active) this.cancel(true);
    const requestId = this.host.createRequest('search', this.host.cwd());
    this.requestId = requestId;
    this.generation = this.host.generation();
    this.query = value;
    this.startedAt = Date.now();
    this.host.send({ type: 'sftp_search', requestId, path: this.host.cwd(), query: value });
    const initial = this.progressLabel(0, 0);
    this.host.showProgress('search', initial, 0);
    this.host.updateStatusText({ zh: initial, en: initial });
    this.host.updateControls();
  }

  cancel(silent = false): void {
    const requestId = this.requestId;
    if (!requestId) return;
    this.abortState();
    this.host.deletePending(requestId);
    this.host.send({ type: 'sftp_search_cancel', requestId });
    if (!silent) {
      this.host.setStatus({
        zh: `已取消搜索“${this.query}”`,
        en: `Cancelled search for “${this.query}”`,
      });
    }
    this.host.updateControls();
  }

  progress(message: JsonRecord): void {
    if (!this.matches(message.requestId)) return;
    const visited = numberValue(message.visited) ?? 0;
    const found = numberValue(message.matches) ?? 0;
    const fraction = Math.max(
      visited / CLIENT_SEARCH_MAX_ENTRIES,
      found / CLIENT_SEARCH_MAX_RESULTS,
      (Date.now() - this.startedAt) / CLIENT_SEARCH_MAX_DURATION_MS,
    );
    const label = this.progressLabel(visited, found);
    this.host.showProgress('search', label, Math.min(99, Math.round(fraction * 100)));
    this.host.updateStatusText({ zh: label, en: label });
  }

  result(message: JsonRecord): void {
    if (!this.matches(message.requestId)) return;
    this.abortState();
    this.host.hideProgress();
    const raw = Array.isArray(message.matches) ? message.matches : [];
    const entries: SFTPEntry[] = [];
    for (const item of raw) {
      const entry = parseSearchMatch(item);
      if (entry) entries.push(entry);
    }
    this.host.applySearchResults(entries);
    this.host.setStatus({
      zh: `搜索“${this.query}”完成：匹配 ${entries.length} 项`,
      en: `Search for “${this.query}” finished: ${entries.length} matches`,
    });
    this.host.updateControls();
  }

  cancelled(message: JsonRecord): void {
    if (!this.matches(message.requestId)) return;
    this.abortState();
    this.host.hideProgress();
    this.host.setStatus({
      zh: `已取消搜索“${this.query}”`,
      en: `Cancelled search for “${this.query}”`,
    });
    this.host.updateControls();
  }

  error(requestId: string): void {
    if (!this.matches(requestId)) return;
    this.abortState();
    this.host.hideProgress();
    this.host.updateControls();
  }

  readlinkResult(message: JsonRecord): void {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const pending = this.host.pendingOperation(requestId);
    if (!pending || pending.generation !== this.host.generation() || pending.operation !== 'readlink') return;
    this.host.deletePending(requestId);
    const target = typeof message.target === 'string' ? message.target : '';
    const path = typeof message.path === 'string' ? message.path : pending.path;
    if (target) {
      this.host.setSymlinkTarget(path, target);
      this.host.renderEntries();
      this.host.setStatus({
        zh: `符号链接目标：${target}`,
        en: `Symbolic link target: ${target}`,
      });
    }
  }

  private matches(value: unknown): boolean {
    return typeof value === 'string' && value === this.requestId && this.generation === this.host.generation();
  }

  private progressLabel(visited: number, found: number): string {
    return this.host.getLanguage().toLowerCase().startsWith('zh')
      ? `正在搜索“${this.query}”：已扫描 ${visited} 项，匹配 ${found} 项`
      : `Searching for “${this.query}”: ${visited} scanned, ${found} matches`;
  }
}

export interface SymlinkActionDeps {
  localize(copy: LocalizedText): string;
  promptAction(message: string, defaultValue?: string): string | null | Promise<string | null>;
  isReady(): boolean;
  hasTransfer(): boolean;
  cwd(): string;
  selectedEntry(): SFTPEntry | null;
  createRequest(operation: string, path: string): string;
  send(message: SftpClientMessage): void;
  setStatus(copy: LocalizedText): void;
  showError(message: string): void;
}

/** 创建符号链接：本地先校验名称与目标语法，服务端再做词法越界校验。 */
export async function createSymlink(deps: SymlinkActionDeps): Promise<void> {
  if (!deps.isReady() || deps.hasTransfer()) return;
  const linkInput = await deps.promptAction(deps.localize({
    zh: '符号链接名称',
    en: 'Symbolic link name',
  }), '');
  if (linkInput === null) return;
  let linkPath: string;
  try {
    linkPath = joinPath(deps.cwd(), validateName(linkInput.trim()));
  } catch {
    deps.showError(deps.localize({ zh: '符号链接名称无效。', en: 'The symbolic link name is invalid.' }));
    return;
  }
  const target = await deps.promptAction(deps.localize({
    zh: '符号链接目标（绝对路径或当前目录内的相对路径，不允许越界）',
    en: 'Symbolic link target (absolute path or relative inside the current folder; cannot escape)',
  }), '');
  if (target === null) return;
  const trimmed = target.trim();
  if (!trimmed || new TextEncoder().encode(trimmed).length > 4096 || /[\0-\x1f\x7f]/.test(trimmed)) {
    deps.showError(deps.localize({ zh: '符号链接目标无效。', en: 'The symbolic link target is invalid.' }));
    return;
  }
  const requestId = deps.createRequest('symlink', linkPath);
  deps.send({ type: 'sftp_symlink', requestId, linkPath, target: trimmed });
  deps.setStatus({ zh: '正在创建符号链接…', en: 'Creating symbolic link…' });
}

export function readlinkSelected(deps: SymlinkActionDeps): void {
  const entry = deps.selectedEntry();
  if (!deps.isReady() || !entry || entry.type !== 'symlink' || deps.hasTransfer()) return;
  const path = entryPath(deps.cwd(), entry);
  const requestId = deps.createRequest('readlink', path);
  deps.send({ type: 'sftp_readlink', requestId, path });
  deps.setStatus({ zh: '正在读取链接目标…', en: 'Reading symbolic link target…' });
}

function parseSearchMatch(value: unknown): SFTPEntry | null {
  if (!isRecord(value) || typeof value.name !== 'string' || typeof value.path !== 'string') return null;
  try { normalizePath(value.path); } catch { return null; }
  const segments = value.name.split('/');
  if (segments.length === 0) return null;
  for (const segment of segments) {
    try { validateName(segment); } catch { return null; }
  }
  const rawType = typeof value.type === 'string' ? value.type : 'other';
  const type: SFTPEntry['type'] = rawType === 'directory'
    ? 'directory'
    : rawType === 'file'
      ? 'file'
      : rawType === 'symlink'
        ? 'symlink'
        : 'other';
  return {
    name: value.name,
    path: value.path,
    type,
    size: fileSizeValue(value.size) ?? 0,
    mtime: typeof value.mtime === 'number' || typeof value.mtime === 'string' ? value.mtime : '',
    permissions: '',
    target: typeof value.target === 'string' && value.target ? value.target : undefined,
  };
}
