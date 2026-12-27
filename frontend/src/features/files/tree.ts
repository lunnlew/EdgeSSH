import { FileTreeLayout } from './tree-layout';
import { FileTreeNavigator } from './tree-navigation';
import { createChildTreeNode, createRootTreeNode, createUnavailableTreeNode, isExpandableTreeNode } from './tree-nodes';
import { expandTreeToPath } from './tree-path-expansion';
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
  private readonly navigation: FileTreeNavigator;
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
    this.navigation = new FileTreeNavigator({
      scroller: () => this.scroller,
      root: () => this.root,
      isExpandable: isExpandableTreeNode,
      expand: (node) => this.expandNode(node),
      collapse: (node) => this.collapseNode(node),
      navigate: (path) => this.onNavigate(path),
    });
    this.renderer = new FileTreeRenderer({
      isSelected: (path) => this.navigation.isSelected(path),
      isExpandable: isExpandableTreeNode,
      localize: (copy) => this.localize(copy),
      isChinese: () => this.isChinese(),
    });

    this.container.setAttribute('role', 'tree');

    // Bind events
    const signal = this.bindings.signal;
    this.scroller.addEventListener('keydown', (event) => this.navigation.handleKeydown(event), { signal });
    this.scroller.addEventListener('click', (event) => this.navigation.handleClick(event), { signal });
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
      this.navigation.reset(null);
      this.scroller.replaceChildren();
      return;
    }
    // Initialize with just the root node (collapsed)
    this.root = createRootTreeNode(this.rootPath);
    this.navigation.reset(this.root);
    this.renderRoot();
  }

  /**
   * Expand ancestor nodes along the path to `cwd` and highlight the target.
   * Uses setCwdToken to cancel a previous in-progress expansion (Risk 2).
   */
  setCwd(cwd: string): void {
    this.navigation.setSelectedPath(cwd);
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
    void expandTreeToPath({
      isReady: () => this.ready,
      currentRoot: () => this.root,
      token: () => this.setCwdToken,
      segments: splitPathSegments,
      createUnavailableChild: createUnavailableTreeNode,
      expandNode: (node, silent) => this.expandNode(node, silent),
      renderChildren: (node) => this.renderChildren(node),
      reveal: (node) => this.navigation.reveal(node),
    }, cwd, token);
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
    this.navigation.reset(null);
    this.ready = false;
    this.scroller.replaceChildren();
  }

  // ── Rendering ───────────────────────────────────────────────────────

  /** Render the root node into the scroller. */
  private renderRoot(): void {
    if (!this.root) return;
    this.scroller.replaceChildren();
    const el = this.renderer.renderNode(this.root);
    this.scroller.append(el);
    this.navigation.updateTabindex();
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
    this.navigation.updateTabindex();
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
    if (!isExpandableTreeNode(node) || node.state === 'expanded') return;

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
        .map((entry) => createChildTreeNode(entry, node));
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
        const cwd = this.navigation.selectedPath;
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
    if (!isExpandableTreeNode(node) || node.state === 'collapsed') return;
    node.loadToken++; // cancel any pending expand
    node.state = 'collapsed';
    node.children = null;
    node.isTruncated = false;
    this.removeDescendantRows(node);
    this.renderer.refreshNode(node);
    this.navigation.updateTabindex();
  }

  // ── i18n helpers ────────────────────────────────────────────────────

  private localize(copy: LocalizedText): string {
    return this.isChinese() ? copy.zh : copy.en;
  }

  private isChinese(): boolean {
    return this.getLanguage().toLowerCase().startsWith('zh');
  }
}
