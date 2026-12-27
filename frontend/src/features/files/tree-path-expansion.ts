import type { TreeNode } from './tree-types';

export interface TreePathExpansionHost {
  isReady(): boolean;
  currentRoot(): TreeNode | null;
  token(): number;
  segments(cwd: string): string[];
  createUnavailableChild(path: string, parent: TreeNode): TreeNode;
  expandNode(node: TreeNode, silent?: boolean): Promise<void>;
  renderChildren(node: TreeNode): void;
  reveal(node: TreeNode): void;
}

function syntheticChild(host: TreePathExpansionHost, current: TreeNode, segment: string): TreeNode {
  let synth = current.children?.find((child) => child.path === segment) ?? null;
  if (!synth) {
    synth = host.createUnavailableChild(segment, current);
    if (!current.children) current.children = [];
    current.children.push(synth);
    host.renderChildren(current);
  }
  return synth;
}

/**
 * Walk from root down to `cwd`, expanding ancestors along the way.
 * The `token` parameter cancels the operation when setCwd is called again.
 */
export async function expandTreeToPath(host: TreePathExpansionHost, cwd: string, token: number): Promise<void> {
  if (!host.isReady()) return;
  const root = host.currentRoot();
  if (!root) return;
  let current: TreeNode = root;

  const segments = host.segments(cwd);
  for (const segment of segments) {
    if (token !== host.token()) return;
    if (segment === current.path) {
      // Even when the segment matches the current node (e.g. root "/" on
      // initial load or setCwd("/")), we must still expand it so its
      // children are rendered in the tree. Without this, clicking the root
      // loads the right panel but the left tree stays collapsed.
      if (current.state !== 'expanded') {
        await host.expandNode(current, true);
        if (token !== host.token()) return;
      }
      continue;
    }

    // If current is unavailable, we can't see its real children. Create a
    // synthetic child for the next segment so the walk can continue.
    if (current.unavailable) {
      current = syntheticChild(host, current, segment);
      continue;
    }

    // Try to expand current (silent, no error UI on failure).
    if (current.state !== 'expanded') {
      await host.expandNode(current, true);
      if (token !== host.token()) return;

      // Expansion failed and marked current as unavailable: create a
      // synthetic child for the next segment.
      if (current.unavailable) {
        current = syntheticChild(host, current, segment);
        continue;
      }
    }

    // Find the real child matching the next segment.
    const child: TreeNode | undefined = current.children?.find((item) => item.path === segment);
    if (!child) break; // path segment not found in directory
    current = child;
  }

  if (token !== host.token()) return;

  // If the final node is a synthetic child of an unavailable parent, try
  // expanding it (the loop's post-expansion check above may have created it
  // and skipped to the next iteration, which then short-circuited because
  // segment === current.path).
  if (current.state === 'collapsed' && !current.unavailable && current.parent?.unavailable) {
    await host.expandNode(current, true);
    if (token !== host.token()) return;
  }

  // Expand the target directory itself (not just its ancestors) so its
  // children are immediately rendered and aria-expanded is "true". This
  // covers initial-connection setCwd where activateNode is never called —
  // ancestors were expanded during the loop above; the target needs this
  // extra step.
  if (current.state === 'collapsed' && current.type === 'directory' && !current.unavailable) {
    await host.expandNode(current, true);
    if (token !== host.token()) return;
  }

  host.reveal(current);
}
