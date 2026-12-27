import type { TreeNode } from './tree-types';

export interface FileTreeNavigationHost {
  scroller(): HTMLElement;
  root(): TreeNode | null;
  isExpandable(node: TreeNode): boolean;
  expand(node: TreeNode): Promise<void>;
  collapse(node: TreeNode): void;
  navigate(path: string): void;
}

/** 目录树的选择、聚焦、roving tabindex 与键盘/点击交互。 */
export class FileTreeNavigator {
  private readonly host: FileTreeNavigationHost;
  private selected: string | null = null;
  private focusedNode: TreeNode | null = null;

  constructor(host: FileTreeNavigationHost) {
    this.host = host;
  }

  get selectedPath(): string | null {
    return this.selected;
  }

  isSelected(path: string): boolean {
    return this.selected === path;
  }

  setSelectedPath(path: string | null): void {
    this.selected = path;
  }

  reset(root: TreeNode | null): void {
    this.selected = null;
    this.focusedNode = root;
  }

  /** Expand-to-path 完成后高亮、聚焦并滚动到目标节点。 */
  reveal(node: TreeNode): void {
    this.highlightNode(node);
    this.focusedNode = node;
    this.updateTabindex();
    node.element?.scrollIntoView({ block: 'nearest' });
  }

  /** Set is-selected on the target node, removing it from all others. */
  highlightNode(node: TreeNode): void {
    this.selected = node.path;
    const rows = this.host.scroller().querySelectorAll('.file-tree-row.is-selected');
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
    const root = this.host.root();
    if (root) walk(root);
    return result;
  }

  /** Find a TreeNode by path (searches the entire loaded tree). */
  private findNodeByPath(path: string): TreeNode | null {
    const root = this.host.root();
    if (!root) return null;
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
    return walk(root);
  }

  /** Update roving tabindex: only the focused node gets tabIndex=0. */
  updateTabindex(): void {
    const rows = this.host.scroller().querySelectorAll<HTMLElement>('.file-tree-row');
    rows.forEach((row) => { row.tabIndex = -1; });
    const focusTarget = this.focusedNode ?? this.host.root();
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
      this.host.navigate(node.path);
      // Expand the node in the tree immediately so aria-expanded flips to
      // "true" (or shows a loading spinner) without waiting for the async
      // setCwd → expandToPath round-trip that follows onNavigate.
      // Only real directories are expandable; symlinks navigate the right
      // panel but are not expanded in the tree (isExpandable returns false).
      if (node.type === 'directory') {
        void this.host.expand(node);
      }
    }
    // Symlinks: navigate the right panel but are not expandable in the
    // tree (isExpandable returns false). Files: select only, no navigation.
    // Unavailable directories: highlight but don't navigate (SFTP would
    // refuse and surface an error to the user).
  }

  handleKeydown(event: KeyboardEvent): void {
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
        if (this.host.isExpandable(node)) {
          if (node.state === 'collapsed' || node.state === 'error') {
            void this.host.expand(node);
          } else if (node.state === 'expanded' && node.children && node.children.length > 0) {
            this.focusNode(node.children[0]);
          }
        }
        break;
      }
      case 'ArrowLeft': {
        event.preventDefault();
        if (this.host.isExpandable(node) && node.state === 'expanded') {
          this.host.collapse(node);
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
        if (this.host.isExpandable(node)) {
          if (node.state === 'expanded') {
            this.host.collapse(node);
          } else {
            void this.host.expand(node);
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

  handleClick(event: MouseEvent): void {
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
      if (this.host.isExpandable(node)) {
        if (node.state === 'expanded') {
          this.host.collapse(node);
        } else {
          void this.host.expand(node);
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
      void this.host.expand(node);
      return;
    }

    // Row click → focus + activate
    this.focusNode(node);
    this.activateNode(node);
  }
}
