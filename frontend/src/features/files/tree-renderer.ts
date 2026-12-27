import type { LocalizedText, TreeNode } from './tree-types';

export const EMPTY_TEXT: LocalizedText = { zh: '— 空 —', en: '— Empty —' };
export const TRUNCATED_TEXT: LocalizedText = { zh: '(已截断)', en: '(truncated)' };
const RETRY_TEXT: LocalizedText = { zh: '重试', en: 'Retry' };

export interface TreeRowContext {
  isSelected(path: string): boolean;
  isExpandable(node: TreeNode): boolean;
  localize(copy: LocalizedText): string;
  isChinese(): boolean;
}

/** 文件树行 DOM 的创建、刷新与语言切换重绘。 */
export class FileTreeRenderer {
  constructor(private readonly context: TreeRowContext) {}

  /** Create (or refresh) the DOM row for a node. */
  renderNode(node: TreeNode): HTMLElement {
    if (node.element) {
      this.refreshNode(node);
      return node.element;
    }
    const row = document.createElement('div');
    row.className = 'file-tree-row';
    row.setAttribute('role', 'treeitem');
    row.style.setProperty('--file-tree-depth', String(node.depth));
    row.dataset.path = node.path;
    row.tabIndex = -1;
    node.element = row;
    this.refreshNode(node);
    return row;
  }

  /** Update the inner content and state classes of a node's existing row. */
  refreshNode(node: TreeNode): void {
    const row = node.element;
    if (!row) return;

    // Reset classes, keeping is-selected if applicable
    const isSelected = this.context.isSelected(node.path);
    row.className = 'file-tree-row';
    if (isSelected) row.classList.add('is-selected');
    if (node.state === 'loading') row.classList.add('is-loading');
    if (node.state === 'error') row.classList.add('is-error');
    if (node.unavailable) row.classList.add('is-unavailable');

    row.style.setProperty('--file-tree-depth', String(node.depth));
    row.dataset.path = node.path;
    row.replaceChildren();

    const expandable = this.context.isExpandable(node);

    // Toggle / spinner / lock / spacer
    if (node.state === 'loading') {
      const spinner = document.createElement('span');
      spinner.className = 'file-tree-spinner';
      spinner.setAttribute('aria-hidden', 'true');
      row.append(spinner);
    } else if (node.unavailable) {
      // Lock icon for nodes whose SFTP list failed (e.g. Permission denied
      // on an ancestor). Not expandable; preserves full path in the tree.
      const lock = document.createElement('span');
      lock.className = 'file-tree-lock';
      lock.setAttribute('aria-hidden', 'true');
      lock.textContent = '\u{1F512}'; // 🔒
      row.append(lock);
    } else if (expandable) {
      const toggle = document.createElement('span');
      toggle.className = 'file-tree-toggle';
      toggle.setAttribute('aria-hidden', 'true');
      toggle.textContent = node.state === 'expanded' ? '\u25BE' : '\u25B8';
      row.append(toggle);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'file-tree-toggle';
      spacer.setAttribute('aria-hidden', 'true');
      row.append(spacer);
    }

    // Icon
    const icon = document.createElement('span');
    icon.className = `file-tree-icon ${node.type}`;
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = node.type === 'directory' ? '\u25A0' : node.type === 'symlink' ? '\u2197' : '\u25A1';
    row.append(icon);

    // Name
    const name = document.createElement('span');
    name.className = 'file-tree-name';
    name.textContent = node.name;
    row.append(name);

    // Retry button for error state
    if (node.state === 'error') {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'file-tree-retry';
      retry.textContent = this.context.localize(RETRY_TEXT);
      // Keep retry out of the Tab sequence. The tree uses a roving-tabindex
      // model (only the focused row has tabIndex=0); a natively tabbable
      // control inside role="treeitem" would break ARIA tree navigation.
      retry.tabIndex = -1;
      // Give assistive tech a node-scoped label instead of context-free "Retry".
      retry.setAttribute('aria-label', this.context.localize({
        zh: `重试加载 ${node.name}`,
        en: `Retry loading ${node.name}`,
      }));
      row.append(retry);
    }

    // ARIA expanded: treat "loading" as expanded since the expand is in progress.
    if (expandable) {
      row.setAttribute('aria-expanded', String(node.state === 'expanded' || node.state === 'loading'));
    } else {
      row.removeAttribute('aria-expanded');
    }
  }

  /** Create a non-interactive status row (empty / truncated indicator). */
  createStatusRow(copy: LocalizedText, depth: number): HTMLElement {
    const row = document.createElement('div');
    row.className = 'file-tree-status';
    row.setAttribute('aria-hidden', 'true');
    row.style.setProperty('--file-tree-depth', String(depth));
    row.dataset.i18nZh = copy.zh;
    row.dataset.i18nEn = copy.en;
    row.textContent = this.context.localize(copy);
    return row;
  }

  /** Re-render all visible rows and status text after a language switch. */
  rerenderVisible(node: TreeNode): void {
    this.refreshNode(node);

    // Update status rows immediately following this node
    const row = node.element;
    if (row) {
      let next = row.nextElementSibling as HTMLElement | null;
      while (next && next.classList.contains('file-tree-status')) {
        const zh = next.dataset.i18nZh;
        const en = next.dataset.i18nEn;
        if (zh && en) next.textContent = this.context.isChinese() ? zh : en;
        next = next.nextElementSibling as HTMLElement | null;
      }
    }

    if (node.state === 'expanded' && node.children) {
      for (const child of node.children) {
        this.rerenderVisible(child);
      }
    }
  }
}
