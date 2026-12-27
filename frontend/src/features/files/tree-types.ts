import type { SFTPEntry } from './model';

/**
 * Whether an entry should be shown in the left directory tree.
 *
 * The tree only displays folders ('directory') and links ('symlink');
 * regular files ('file') and other types ('other') are hidden because
 * listing files in the tree has no practical value. The right-hand file
 * detail panel still renders every entry.
 *
 * Kept as a pure, DOM-free function for testability and clarity.
 */
export function isTreeVisibleEntry(entry: { type: string }): boolean {
  return entry.type === 'directory' || entry.type === 'symlink';
}

/** Result returned by FileManager.fetchDirectoryEntries. */
export interface TreeListResult {
  path: string;
  entries: SFTPEntry[];
  isTruncated: boolean;
}

/** Options for constructing a FileTree instance. */
export interface FileTreeOptions {
  /** The <aside id="file-tree"> container element. */
  container: HTMLElement;
  /** Callback to fetch directory entries (provided by FileManager.fetchDirectoryEntries). */
  fetchEntries: (path: string) => Promise<TreeListResult>;
  /** Returns the current UI language code. */
  getLanguage: () => string;
  /** Called when the user activates a folder node (navigates the right panel). */
  onNavigate: (path: string) => void;
  /** Optional error reporting callback. */
  onError?: (message: string) => void;
  /** Initial root path; defaults to "/". */
  initialRoot?: string;
}

/** A node in the directory tree. */
export interface TreeNode {
  /** Absolute path, e.g. "/etc/nginx"; root is "/". */
  path: string;
  /** Display name; root is "/". */
  name: string;
  /** Entry type (symlink treated as non-expandable, same as file). */
  type: 'directory' | 'file' | 'symlink' | 'other';
  /** Parent node, null for root. */
  parent: TreeNode | null;
  /**
   * Children:
   * - null: not yet loaded (collapsed)
   * - []: loaded and empty
   * - [...]: loaded child nodes
   */
  children: TreeNode[] | null;
  /** State machine driving UI rendering. */
  state: 'collapsed' | 'loading' | 'expanded' | 'error';
  /** Backend truncation flag. */
  isTruncated: boolean;
  /** Load token: incremented on each fetch to cancel stale results. */
  loadToken: number;
  /** Cached DOM row element (.file-tree-row), null if not yet rendered. */
  element: HTMLElement | null;
  /** Depth in the tree (root = 0). */
  depth: number;
  /**
   * True if the node is on the path to cwd but its SFTP list failed
   * (e.g. Permission denied). The node is rendered as a "locked" leaf —
   * still visible to preserve the full path, but not expandable.
   */
  unavailable: boolean;
}

export interface LocalizedText {
  zh: string;
  en: string;
}

/**
 * Split an absolute path into ancestor segments, root-first.
 * e.g. "/var/log/nginx" -> ["/", "/var", "/var/log", "/var/log/nginx"]
 */
export function splitPathSegments(path: string): string[] {
  if (path === '/') return ['/'];
  const segments: string[] = ['/'];
  const parts = path.split('/').filter(Boolean);
  let accumulated = '';
  for (const part of parts) {
    accumulated += `/${part}`;
    segments.push(accumulated);
  }
  return segments;
}

/** Check whether `child` is the same as or a descendant of `parent`. */
export function isDescendantPath(parent: string, child: string): boolean {
  if (parent === child) return true;
  if (parent === '/') return child.startsWith('/');
  return child.startsWith(parent + '/');
}
