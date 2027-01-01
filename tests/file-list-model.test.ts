import assert from 'node:assert/strict';
import { setLanguage } from '../frontend/src/shared/i18n.ts';
import { test } from 'node:test';
import { fileListColumns, fileListHeaders } from '../frontend/src/features/files/list-model.ts';
import type { SFTPEntry } from '../frontend/src/features/files/model.ts';

const format = {
  size: (entry: SFTPEntry) => `${entry.size} B`,
  type: (entry: SFTPEntry) => entry.type,
  mtime: (entry: SFTPEntry) => `mtime:${entry.mtime}`,
};

function entry(overrides: Partial<SFTPEntry>): SFTPEntry {
  return {
    name: 'example.txt', type: 'file', size: 12, mtime: 1700000000,
    permissions: '-rw-r--r--', owner: 'alice', group: 'users', ...overrides,
  };
}

setLanguage('zh-CN');

test('file list columns keep one shared order for both renderers', () => {
  assert.deepEqual(fileListColumns(entry({}), format), [
    '12 B', 'file', 'mtime:1700000000', '-rw-r--r--', 'alice', 'users',
  ]);
  assert.deepEqual(fileListColumns(entry({ type: 'directory', size: 4096 }), format), [
    '', 'directory', 'mtime:1700000000', '-rw-r--r--', 'alice', 'users',
  ]);
});

test('file list columns fall back to numeric ids and preserve empty permissions', () => {
  assert.deepEqual(fileListColumns(entry({
    owner: undefined, group: undefined, uid: 1000, gid: 1001, permissions: '',
  }), format), ['12 B', 'file', 'mtime:1700000000', '', '1000', '1001']);
  assert.deepEqual(fileListColumns(entry({
    owner: undefined, group: undefined, uid: undefined, gid: undefined,
  }), format), ['12 B', 'file', 'mtime:1700000000', '-rw-r--r--', '', '']);
});

test('file list headers switch language independently of rows', () => {
  assert.equal(fileListHeaders(true)[0], '名称');
  assert.equal(fileListHeaders(true)[6], '组');
  assert.equal(fileListHeaders(false)[0], 'Name');
  assert.equal(fileListHeaders(false)[6], 'Group');
  assert.equal(fileListHeaders(true).length, 7);
  assert.equal(fileListHeaders(false).length, 7);
});
