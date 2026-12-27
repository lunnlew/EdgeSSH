import type { SFTPEntry } from './model';
import { FileTreeLayout } from './tree-layout';
import { EMPTY_TEXT, FileTreeRenderer, TRUNCATED_TEXT } from './tree-renderer';
import { isDescendantPath, isTreeVisibleEntry, splitPathSegments, type FileTreeOptions, type LocalizedText, type TreeNode } from './tree-types';

/**
 * FileTree implements a lazy-loading directory tree view using pure DOM.
 *
 * Features:
 * - Lazy expand/collapse with loadToken race-condition cancellation
 * - setCwd path expansion with setCwdToken cancellation
 * - ARIA tree / roving tabindex keyboard navigation
 * - Width drag-to-resize and collapsible sidebar persistence (FileTreeLayout)
 * - Full i18n support (zh/en) through FileTreeRenderer
 */
export class FileTree {
  private readonly container: HTMLElement;
  private readonly fetchEntries: FileTreeOptions['fetchEntries'];
  private readonly getLanguage: () => string;
  private readonly onNavigate: (path: string) => void;
  private readonly onError?: (message: string) => void;
  private readonly bindings = new AbortController();

  private readonly scroller: HTMLElement;
  private readonly layout: FileTreeLayout;
  private readonly renderer: FileTreeRenderer;

  private root: TreeNode | null = null;
  private selectedPath: string | null = null;
  private focusedNode: TreeNode | null = null;
  private rootPath = '/';
  private ready = false;
  /** Token to cancel a previous in-progress setCwd expansion (Risk 2). */
  private setCwdToken = 0;
  /**
   * Map tracking in-flight expandNode promises keyed by node.
   *
   * When a second expandToPath call overlaps with an on-going expandNode
   * fetch on the same node (e.g. sftp_ready and sftp_list_result both
   * emitCwdChange), the second call retrieves the in-flight promise and
   * awaits it instead of bailing out. This prevents the race condition
   * where the second expandToPath breaks prematurely because the node
   * was still 'loading'.
   */
  private inflightExpands = new Map<TreeNode, Promise<void>>();
  /**
   * Tree-level lifecycle epoch.
   *
   * `node.loadToken` only guards per-node races; it cannot observe that the
   * entire tree was torn down (setReady(false) / destroy())
   * while a fetch was in flight. Every whole-tree teardown bumps this counter,
   * so an awaiting `expandNode` continuation can tell that the node it owns
   * has been orphaned and must not touch the DOM, node state, or `onError`.
   * <b>Invariant: any code path that replaces or clears this.root must increment treeEpoch.</b>
   */
  private treeEpoch = 0;

  constructor(options: FileTreeOptions) {
    this.container = options.container;
    this.fetchEntries = options.fetchEntries;
    this.getLanguage = options.getLanguage;
    this.onNavigate = options.onNavigate;
    this.onError = options.onError;
    this.rootPath = options.initialRoot ?? '/';

    // Query sub-elements from the container (provided by index.html)
    const scroller = this.container.querySelector<HTMLElement>('.file-tree-scroller');
    const collapseBtn = this.container.querySelector<HTMLButtonElement>('.file-tree-collapse');
    const resize = this.container.querySelector<HTMLElement>('.file-tree-resize');
    if (!scroller || !collapseBtn || !resize) {
      throw new Error('FileTree: container must contain .file-tree-scroller, .file-tree-collapse, .file-tree-resize');
    }
    this.scroller = scroller;
    this.layout = new FileTreeLayout(this.container, resize);
    this.renderer = new FileTreeRenderer({
      isSelected: (path) => this.selectedPath === path,
      isExpandable: (node) => this.isExpandable(node),
      localize: (copy) => this.localize(copy),
      isChinese: () => this.isChinese(),
    });

    this.container.setAttribute('role', 'tree');

    // Bind events
    const signal = this.bindings.signal;
    this.scroller.addEventListener('keydown', (event) => this.handleKeydown(event), { signal });
    this.scroller.addEventListener('click', (event) => this.handleClick(event), { signal });
    collapseBtn.addEventListener('click', () => this.layout.toggleCollapsed(), { signal });
    this.layout.bind(signal);
  }

  // ── Public API ──────────────────────────────────────────────────────

  /** Mark the tree as ready (SFTP channel open) or not (disconnected). */
  setReady(ready: boolean): void {
    this.ready = ready;
    if (!ready) {
      this.treeEpoch++;
      this.root = null;
      this.selectedPath = null;
      this.focusedNode = null;
      this.scroller.replaceChildren();
      return;
    }
    // Initialize with just the root node (collapsed)
    this.root = this.createRootNode(this.rootPath);
    this.focusedNode = this.root;
    this.selectedPath = null;
    this.renderRoot();
  }

  /**
   * Expand ancestor nodes along the path to `cwd` and highlight the target.
   * Uses setCwdToken to cancel a previous in-progress expansion (Risk 2).
   */
  setCwd(cwd: string): void {
    this.selectedPath = cwd;
    this.setCwdToken++;
    // Kick off root expansion immediately for visual feedback so aria-expanded
    // changes to "true" (or shows a spinner) without waiting for the async
    // SFTP fetch. silent=true  keeps the unavailable-path compatible with
    // expandToPath.
    if (this.root && this.root.state === 'collapsed') {
      void this.expandNode(this.root, true);
    }
    const token = this.setCwdToken;
    this.prefetchAncestors(cwd);
    void this.expandToPath(cwd, token);
  }

  /**
   * 预取 cwd 路径上所有祖先目录，让 expandToPath 的逐级展开不必等待串行 RTT。
   * FileManager 会合并同目录在途请求并做短时缓存；失败交给 expandToPath 的 silent 逻辑处理。
   */
  private prefetchAncestors(cwd: string): void {
    if (!this.ready) return;
    for (const segment of splitPathSegments(cwd)) {
      void this.fetchEntries(segment).catch(() => undefined);
    }
  }

  /** Re-render i18n text after a language switch. */
  setLanguage(): void {
    if (this.root) {
      this.renderer.rerenderVisible(this.root);
    }
  }

  /** Tear down: abort listeners, clear DOM. */
  destroy(): void {
    this.bindings.abort();
    this.treeEpoch++;
    this.root = null;
    this.selectedPath = null;
    this.focusedNode = null;
    this.ready = false;
    this.scroller.replaceChildren();
  }

  // ── Node creation ───────────────────────────────────────────────────

  private createRootNode(path: string): TreeNode {
    return {
      path,
      name: path === '/' ? '/' : path.slice(path.lastIndexOf('/') + 1),
      type: 'directory',
      parent: null,
      children: null,
      state: 'collapsed',
      isTruncated: false,
      loadToken: 0,
      element: null,
      depth: 0,
      unavailable: false,
    };
  }

  private createTreeNode(entry: SFTPEntry, parent: TreeNode): TreeNode {
    const childPath = parent.path === '/'
      ? `/${entry.name}`
      : `${parent.path}/${entry.name}`;
    return {
      path: childPath,
      name: entry.name,
      type: entry.type,
      parent,
      children: null,
      state: 'collapsed',
      isTruncated: false,
      loadToken: 0,
      element: null,
      depth: parent.depth + 1,
      unavailable: false,
    };
  }

  /**
   * Create a synthetic "potentially available" child for the next path
   * segment when the parent's list failed. The synthetic node starts
   * without the unavailable flag — it will be marked unavailable on the
   * next fetch attempt if that one also fails.
   */
  private createUnavailableChild(path: string, parent: TreeNode): TreeNode {
    const name = path.slice(parent.path === '/' ? 1 : parent.path.length + 1);
    return {
      path,
      name,
      type: 'directory',
      parent,
      children: null,
      state: 'collapsed',
      isTruncated: false,
      loadToken: 0,
      element: null,
      depth: parent.depth + 1,
      unavailable: false,
    };
  }

  /** Whether a node can be expanded (only directories, excludes unavailable). */
  private isExpandable(node: TreeNode): boolean {
    return node.type === 'directory' && !node.unavailable;
  }

  // ── Rendering ───────────────────────────────────────────────────────

  /** Render the root node into the scroller. */
  private renderRoot(): void {
    if (!this.root) return;
    this.scroller.replaceChildren();
    const el = this.renderer.renderNode(this.root);
    this.scroller.append(el);
    this.updateTabindex();
  }

  /** Render child rows (and status indicators) after an expanded node's row. */
  private renderChildren(node: TreeNode): void {
    const row = node.element;
    if (!row || !node.children) return;

    // Remove any existing descendant rows first
    this.removeDescendantRows(node);

    const fragment = document.createDocumentFragment();
    for (const child of node.children) {
      const childRow = this.renderer.renderNode(child);
      fragment.append(childRow);
    }
    // Empty directory indicator
    if (node.children.length === 0) {
      fragment.append(this.renderer.createStatusRow(EMPTY_TEXT, node.depth + 1));
    }
    // Truncated sentinel
    if (node.isTruncated) {
      fragment.append(this.renderer.createStatusRow(TRUNCATED_TEXT, node.depth + 1));
    }
    row.after(fragment);
    this.updateTabindex();
  }

  /** Remove all descendant rows (and status rows) of `node` from the DOM. */
  private removeDescendantRows(node: TreeNode): void {
    const row = node.element;
    if (!row) return;
    let next = row.nextElementSibling as HTMLElement | null;
    while (next) {
      const depthStr = next.style.getPropertyValue('--file-tree-depth');
      const depth = depthStr ? Number(depthStr) : -1;
      // Stop when we reach a sibling at the same or shallower depth
      if (depth >= 0 && depth <= node.depth) break;
      const toRemove = next;
      next = next.nextElementSibling as HTMLElement | null;
      toRemove.remove();
    }
  }

  // ── Expand / Collapse ───────────────────────────────────────────────

  /**
   * Lazily load and expand a node's children.
   *
   * Two independent cancellation layers:
   * - `loadToken`  — per-node: a newer expand/collapse superseded this fetch.
   * - `treeEpoch`  — per-tree: the whole tree was torn down while awaiting.
   */
  private async expandNode(node: TreeNode, silent = false): Promise<void> {
    // Not expandable or already expanded → no-op.
    if (!this.isExpandable(node) || node.state === 'expanded') return;

    // Node is currently loading — return the in-flight promise so callers
    // (e.g. a second expandToPath) can await the result rather than
    // bailing out prematurely. This fixes the race condition triggered
    // when FileManager double-emits setCwd (sftp_ready + sftp_list_result).
    if (node.state === 'loading') {
      const inflight = this.inflightExpands.get(node);
      if (inflight) return inflight;
      // Defensive fallback: shouldn't happen if inflightExpands is always
      // set before transitioning to 'loading'.
      return;
    }

    // Capture the tree generation this call belongs to.
    const epoch = this.treeEpoch;

    node.loadToken++;
    const token = node.loadToken;
    node.state = 'loading';
    this.renderer.refreshNode(node);

    // Create the in-flight promise and register it so concurrent callers
    // can await it instead of creating a duplicate fetch.
    let resolve: () => void = () => {};
    const promise = new Promise<void>((res) => { resolve = res; });
    this.inflightExpands.set(node, promise);

    try {
      const result = await this.fetchEntries(node.path);
      // Tree-level guard: the tree was destroyed or rebuilt while awaiting,
      // so `node` is orphaned. Return without rolling back node.state —
      // the node died together with its tree and is unreachable.
      if (epoch !== this.treeEpoch || !this.ready || !this.root) { resolve(); return; }
      // Per-node race-condition guard: if loadToken changed, this was superseded.
      if (token !== node.loadToken) { resolve(); return; }

      node.children = result.entries
        .filter(isTreeVisibleEntry)
        .map((entry) => this.createTreeNode(entry, node));
      node.isTruncated = result.isTruncated;
      node.state = 'expanded';
      this.renderer.refreshNode(node);
      this.renderChildren(node);
      resolve();
    } catch (error) {
      // Tree-level guard MUST run before onError: a fetch rejected by the
      // teardown itself (rejectTreeLists on close/destroy) would otherwise
      // surface a bogus error toast for a session the user already left.
      if (epoch !== this.treeEpoch || !this.ready || !this.root) { resolve(); return; }
      if (token !== node.loadToken) { resolve(); return; }

      // ── Silent failure handling for setCwd auto-expansion ────────────
      // When the tree is auto-walking to cwd and an ancestor fetch fails
      // (e.g. restricted shell where / is unreadable), mark the node as
      // unavailable instead of re-rooting. The walk will continue via a
      // synthetic child in expandToPath, preserving the full path display.
      // Manual expand (user click/keyboard) does NOT pass silent=true, so
      // those errors still surface via the error path below.
      if (silent) {
        const cwd = this.selectedPath;
        if (cwd && isDescendantPath(node.path, cwd)) {
          node.unavailable = true;
          node.state = 'collapsed';
          node.children = null;
          this.removeDescendantRows(node);
          this.renderer.refreshNode(node);
          resolve();
          return;
        }
      }
      // ── End silent handling ──────────────────────────────────────────

      node.state = 'error';
      node.children = null;
      this.removeDescendantRows(node);
      this.renderer.refreshNode(node);
      const message = error instanceof Error ? error.message : String(error);
      this.onError?.(message);
      resolve();
    } finally {
      // Clean up the inflight map entry, but only if our promise is still
      // the one registered (prevents clobbering a new expand on the same
      // node that started after this one completed/cleaned up).
      if (this.inflightExpands.get(node) === promise) {
        this.inflightExpands.delete(node);
      }
    }
  }

  /** Collapse a node: cancel pending fetch, discard children, remove DOM. */
  private collapseNode(node: TreeNode): void {
    if (!this.isExpandable(node) || node.state === 'collapsed') return;
    node.loadToken++; // cancel any pending expand
    node.state = 'collapsed';
    node.children = null;
    node.isTruncated = false;
    this.removeDescendantRows(node);
    this.renderer.refreshNode(node);
    this.updateTabindex();
  }

  // ── setCwd path expansion (Risk 2: setCwdToken cancellation) ────────

  /**
   * Walk from root down to `cwd`, expanding ancestors along the way.
   * The `token` parameter cancels the operation if setCwd is called again.
   */
  private async expandToPath(cwd: string, token: number): Promise<void> {
    if (!this.ready || !this.root) return;

    const segments = splitPathSegments(cwd);
    let current = this.root;

    for (const segment of segments) {
      if (token !== this.setCwdToken) return;
      if (segment === current.path) {
        // Even when the segment matches the current node (e.g. root "/" on
        // initial load or setCwd("/")), we must still expand it so its
        // children are rendered in the tree. Without this, clicking the root
        // loads the right panel but the left tree stays collapsed.
        if (current.state !== 'expanded') {
          await this.expandNode(current, true);
          if (token !== this.setCwdToken) return;
        }
        continue;
      }

      // If current is unavailable, we can't see its real children.
      // Create a synthetic child for the next segment so the walk can
      // continue. The synthetic child starts as "potentially available"
      // and will be tried on the next iteration.
      if (current.unavailable) {
        // Check if a synthetic child for this segment already exists
        let synth = current.children?.find((c) => c.path === segment) ?? null;
        if (!synth) {
          synth = this.createUnavailableChild(segment, current);
          if (!current.children) current.children = [];
          current.children.push(synth);
          this.renderChildren(current);
        }
        current = synth;
        continue;
      }

      // Try to expand current (silent, no error UI on failure).
      if (current.state !== 'expanded') {
        await this.expandNode(current, true);
        if (token !== this.setCwdToken) return;

        // Expansion failed and marked current as unavailable: create
        // a synthetic child for the next segment.
        if (current.unavailable) {
          let synth = current.children?.find((c) => c.path === segment) ?? null;
          if (!synth) {
            synth = this.createUnavailableChild(segment, current);
            if (!current.children) current.children = [];
            current.children.push(synth);
            this.renderChildren(current);
          }
          current = synth;
          continue;
        }
      }

      // Find the real child matching the next segment.
      const child = current.children?.find((c) => c.path === segment);
      if (!child) break; // path segment not found in directory
      current = child;
    }

    if (token !== this.setCwdToken) return;

    // If the final node is a synthetic child of an unavailable parent,
    // try expanding it (the loop's post-expansion check above may have
    // created it and skipped to the next iteration, which then
    // short-circuited because segment === current.path).
    if (current.state === 'collapsed' && !current.unavailable && current.parent?.unavailable) {
      await this.expandNode(current, true);
      if (token !== this.setCwdToken) return;
    }

    // Expand the target directory itself (not just its ancestors) so its
    // children are immediately rendered and aria-expanded is "true".
    // This covers initial-connection setCwd where activateNode is never
    // called — ancestors were expanded during the loop above; the target
    // needs this extra step.
    if (current.state === 'collapsed' && current.type === 'directory' && !current.unavailable) {
      await this.expandNode(current, true);
      if (token !== this.setCwdToken) return;
    }

    this.highlightNode(current);
    this.focusedNode = current;
    this.updateTabindex();
    current.element?.scrollIntoView({ block: 'nearest' });
  }

  /** Set is-selected on the target node, removing it from all others. */
  private highlightNode(node: TreeNode): void {
    this.selectedPath = node.path;
    const rows = this.scroller.querySelectorAll('.file-tree-row.is-selected');
    rows.forEach((row) => row.classList.remove('is-selected'));
    if (node.element) {
      node.element.classList.add('is-selected');
    }
  }

  // ── Keyboard navigation (ARIA tree + roving tabindex) ───────────────

  /** Depth-first list of all visible (rendered) nodes. */
  private getVisibleNodes(): TreeNode[] {
    const result: TreeNode[] = [];
    const walk = (node: TreeNode): void => {
      result.push(node);
      if (node.state === 'expanded' && node.children) {
        for (const child of node.children) {
          walk(child);
        }
      }
    };
    if (this.root) walk(this.root);
    return result;
  }

  /** Find a TreeNode by path (searches the entire loaded tree). */
  private findNodeByPath(path: string): TreeNode | null {
    if (!this.root) return null;
    const walk = (node: TreeNode): TreeNode | null => {
      if (node.path === path) return node;
      if (node.children) {
        for (const child of node.children) {
          const found = walk(child);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(this.root);
  }

  /** Update roving tabindex: only the focused node gets tabIndex=0. */
  private updateTabindex(): void {
    const rows = this.scroller.querySelectorAll<HTMLElement>('.file-tree-row');
    rows.forEach((row) => { row.tabIndex = -1; });
    const focusTarget = this.focusedNode ?? this.root;
    if (focusTarget?.element) {
      focusTarget.element.tabIndex = 0;
    }
  }

  /** Move focus to a node and update roving tabindex. */
  private focusNode(node: TreeNode): void {
    this.focusedNode = node;
    this.updateTabindex();
    node.element?.focus();
  }

  /** Activate a node (Enter key or click on folder): select + navigate. */
  private activateNode(node: TreeNode): void {
    this.highlightNode(node);
    this.focusedNode = node;
    this.updateTabindex();
    if ((node.type === 'directory' || node.type === 'symlink') && !node.unavailable) {
      this.onNavigate(node.path);
      // Expand the node in the tree immediately so aria-expanded flips to
      // "true" (or shows a loading spinner) without waiting for the async
      // setCwd → expandToPath round-trip that follows onNavigate.
      // Only real directories are expandable; symlinks navigate the right
      // panel but are not expanded in the tree (isExpandable returns false).
      if (node.type === 'directory') {
        void this.expandNode(node);
      }
    }
    // Symlinks: navigate the right panel but are not expandable in the
    // tree (isExpandable returns false). Files: select only, no navigation.
    // Unavailable directories: highlight but don't navigate (SFTP would
    // refuse and surface an error to the user).
  }

  private handleKeydown(event: KeyboardEvent): void {
    if (!this.focusedNode) return;
    const node = this.focusedNode;
    const visible = this.getVisibleNodes();
    const index = visible.indexOf(node);
    if (index < 0) return;

    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        const next = visible[index + 1];
        if (next) this.focusNode(next);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        const prev = visible[index - 1];
        if (prev) this.focusNode(prev);
        break;
      }
      case 'ArrowRight': {
        event.preventDefault();
        if (this.isExpandable(node)) {
          if (node.state === 'collapsed' || node.state === 'error') {
            void this.expandNode(node);
          } else if (node.state === 'expanded' && node.children && node.children.length > 0) {
            this.focusNode(node.children[0]);
          }
        }
        break;
      }
      case 'ArrowLeft': {
        event.preventDefault();
        if (this.isExpandable(node) && node.state === 'expanded') {
          this.collapseNode(node);
        } else if (node.parent) {
          this.focusNode(node.parent);
        }
        break;
      }
      case 'Enter': {
        event.preventDefault();
        this.activateNode(node);
        break;
      }
      case ' ': {
        event.preventDefault();
        if (this.isExpandable(node)) {
          if (node.state === 'expanded') {
            this.collapseNode(node);
          } else {
            void this.expandNode(node);
          }
        }
        break;
      }
      case 'Home': {
        event.preventDefault();
        if (visible[0]) this.focusNode(visible[0]);
        break;
      }
      case 'End': {
        event.preventDefault();
        const last = visible[visible.length - 1];
        if (last) this.focusNode(last);
        break;
      }
    }
  }

  // ── Click handling ──────────────────────────────────────────────────

  private handleClick(event: MouseEvent): void {
    const row = event.target instanceof Element
      ? event.target.closest<HTMLElement>('.file-tree-row')
      : null;
    if (!row) return;
    const path = row.dataset.path;
    if (!path) return;
    const node = this.findNodeByPath(path);
    if (!node) return;

    // Toggle arrow click → expand/collapse
    if (event.target instanceof Element && event.target.closest('.file-tree-toggle')) {
      if (this.isExpandable(node)) {
        if (node.state === 'expanded') {
          this.collapseNode(node);
        } else {
          void this.expandNode(node);
        }
      }
      return;
    }

    // Retry button click → re-expand
    if (event.target instanceof Element && event.target.closest('.file-tree-retry')) {
      // expandNode calls refreshNode (destroys this button); and the
      // button is tabIndex=-1 so focus would fall back to <body>. Move focus
      // onto the owning row first (no scrollIntoView, no scroll jump).
      this.focusNode(node);
      void this.expandNode(node);
      return;
    }

    // Row click → focus + activate
    this.focusNode(node);
    this.activateNode(node);
  }

  // ── i18n helpers ────────────────────────────────────────────────────

  private localize(copy: LocalizedText): string {
    return this.isChinese() ? copy.zh : copy.en;
  }

  private isChinese(): boolean {
    return this.getLanguage().toLowerCase().startsWith('zh');
  }
}
