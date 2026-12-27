import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createChildTreeNode,
  createRootTreeNode,
  createUnavailableTreeNode,
  isExpandableTreeNode,
} from '../frontend/src/features/files/tree-nodes.ts';
import { expandTreeToPath, type TreePathExpansionHost } from '../frontend/src/features/files/tree-path-expansion.ts';
import { splitPathSegments, type TreeNode } from '../frontend/src/features/files/tree-types.ts';

function createHost(root: TreeNode, onExpand: (node: TreeNode) => void) {
  let token = 1;
  const expanded: string[] = [];
  const rendered: string[] = [];
  const revealed: string[] = [];
  const host: TreePathExpansionHost = {
    isReady: () => true,
    currentRoot: () => root,
    token: () => token,
    segments: splitPathSegments,
    createUnavailableChild: createUnavailableTreeNode,
    expandNode: async (node) => {
      expanded.push(node.path);
      onExpand(node);
    },
    renderChildren: (node) => { rendered.push(node.path); },
    reveal: (node) => { revealed.push(node.path); },
  };
  return { host, expanded, rendered, revealed, setToken: (next: number) => { token = next; } };
}

test('tree node factories build root, child and unavailable nodes with stable paths', () => {
  const root = createRootTreeNode('/');
  const child = createChildTreeNode({ name: 'etc', type: 'directory' } as any, root);
  const synthetic = createUnavailableTreeNode('/var/log', createChildTreeNode({ name: 'var', type: 'directory' } as any, root));
  assert.equal(root.name, '/');
  assert.equal(child.path, '/etc');
  assert.equal(child.depth, 1);
  assert.equal(synthetic.path, '/var/log');
  assert.equal(synthetic.name, 'log');
  assert.equal(synthetic.depth, 2);
  assert.equal(isExpandableTreeNode(child), true);
  assert.equal(isExpandableTreeNode(synthetic), true);
  child.unavailable = true;
  assert.equal(isExpandableTreeNode(child), false);
});

test('expandTreeToPath expands ancestors and the target directory before revealing it', async () => {
  const root = createRootTreeNode('/');
  const a = createChildTreeNode({ name: 'a', type: 'directory' } as any, root);
  const b = createChildTreeNode({ name: 'b', type: 'directory' } as any, a);
  const { host, expanded, revealed } = createHost(root, (node) => {
    if (node === root) root.children = [a];
    else if (node === a) a.children = [b];
    else node.children = [];
    node.state = 'expanded';
  });
  await expandTreeToPath(host, '/a/b', 1);
  assert.deepEqual(expanded, ['/', '/a', '/a/b']);
  assert.deepEqual(revealed, ['/a/b']);
});

test('expandTreeToPath synthesizes children for unavailable ancestors and stops on token change', async () => {
  const root = createRootTreeNode('/');
  const { host, expanded, rendered, revealed } = createHost(root, (node) => {
    node.unavailable = true;
    node.children = null;
  });
  await expandTreeToPath(host, '/restricted/secret', 1);
  assert.deepEqual(expanded, ['/', '/restricted', '/restricted/secret']);
  assert.deepEqual(rendered, ['/', '/restricted']);
  assert.deepEqual(revealed, ['/restricted/secret']);
  assert.equal(root.children?.[0].path, '/restricted');
  assert.equal(root.children?.[0].children?.[0].path, '/restricted/secret');

  const second = createHost(createRootTreeNode('/'), (node) => {
    node.state = 'expanded';
    second.setToken(2);
  });
  await expandTreeToPath(second.host, '/a', 1);
  assert.deepEqual(second.expanded, ['/']);
  assert.deepEqual(second.revealed, []);
});
