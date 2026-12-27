import type { SFTPEntry } from './model';
import type { TreeNode } from './tree-types';

/** Create the collapsed root node representing `path`. */
export function createRootTreeNode(path: string): TreeNode {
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

/** Create a collapsed child node from a directory entry under `parent`. */
export function createChildTreeNode(entry: SFTPEntry, parent: TreeNode): TreeNode {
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
 * Create a synthetic "potentially available" child for the next path segment
 * when the parent's list failed. Starts without the unavailable flag — it will
 * be marked unavailable on the next fetch attempt if that one also fails.
 */
export function createUnavailableTreeNode(path: string, parent: TreeNode): TreeNode {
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
export function isExpandableTreeNode(node: TreeNode): boolean {
  return node.type === 'directory' && !node.unavailable;
}
