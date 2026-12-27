import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FILE_SORT, FILE_SORT_STORAGE_KEY, loadFileSort, nextFileSort, parseFileSort, saveFileSort, sortFileEntries,
  type SortableFileEntry,
} from '../frontend/src/features/files/sort.ts';

function file(name: string, overrides: Partial<SortableFileEntry> = {}): SortableFileEntry {
  return { name, type: 'file', size: 10, mtime: 1700000000, ...overrides };
}

const sample: SortableFileEntry[] = [
  file('b.txt', { size: 20, mtime: 300 }),
  file('a10.txt', { size: 5, mtime: 100 }),
  file('a2.txt', { size: 100, mtime: 200 }),
  file('dir-b', { type: 'directory', size: 1, mtime: 50 }),
  file('dir-a', { type: 'directory', size: 9, mtime: 400 }),
  file('link', { type: 'symlink', size: 2, mtime: 300 }),
];

test('排序偏好校验、读写与读取异常回退默认值', () => {
  assert.deepEqual(parseFileSort(null), DEFAULT_FILE_SORT);
  assert.deepEqual(parseFileSort({ key: 'unknown', direction: 'asc' }), DEFAULT_FILE_SORT);
  assert.deepEqual(parseFileSort({ key: 'size', direction: 'bad' }), DEFAULT_FILE_SORT);
  assert.deepEqual(parseFileSort({ key: 'mtime', direction: 'desc' }), { key: 'mtime', direction: 'desc' });
  const data = new Map<string, string>();
  const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
  assert.deepEqual(loadFileSort(storage), DEFAULT_FILE_SORT);
  saveFileSort({ key: 'size', direction: 'desc' }, storage);
  assert.equal(data.get(FILE_SORT_STORAGE_KEY), '{"key":"size","direction":"desc"}');
  assert.deepEqual(loadFileSort(storage), { key: 'size', direction: 'desc' });
  data.set(FILE_SORT_STORAGE_KEY, '{bad json');
  assert.deepEqual(loadFileSort(storage), DEFAULT_FILE_SORT);
  const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  assert.deepEqual(loadFileSort(broken), DEFAULT_FILE_SORT);
  assert.doesNotThrow(() => saveFileSort(DEFAULT_FILE_SORT, broken));
});

test('点击表头在同一列切换升降序，换列使用各列默认方向', () => {
  assert.deepEqual(nextFileSort({ key: 'name', direction: 'asc' }, 'name'), { key: 'name', direction: 'desc' });
  assert.deepEqual(nextFileSort({ key: 'name', direction: 'desc' }, 'name'), { key: 'name', direction: 'asc' });
  assert.deepEqual(nextFileSort({ key: 'name', direction: 'asc' }, 'size'), { key: 'size', direction: 'desc' });
  assert.deepEqual(nextFileSort({ key: 'size', direction: 'desc' }, 'mtime'), { key: 'mtime', direction: 'desc' });
  assert.deepEqual(nextFileSort({ key: 'mtime', direction: 'desc' }, 'type'), { key: 'type', direction: 'asc' });
  assert.deepEqual(nextFileSort({ key: 'type', direction: 'asc' }, 'name'), { key: 'name', direction: 'asc' });
});

test('目录始终优先，名称按自然顺序排列，升降序只影响同组内', () => {
  const names = (sort: { key: 'name' | 'size' | 'type' | 'mtime'; direction: 'asc' | 'desc' }) =>
    sortFileEntries(sample, sort, 'en').map((entry) => entry.name);
  assert.deepEqual(names({ key: 'name', direction: 'asc' }), ['dir-a', 'dir-b', 'a2.txt', 'a10.txt', 'b.txt', 'link']);
  assert.deepEqual(names({ key: 'name', direction: 'desc' }), ['dir-b', 'dir-a', 'link', 'b.txt', 'a10.txt', 'a2.txt']);
});

test('按大小、类型与修改时间排序，字符串大小与时间戳格式可比较', () => {
  const names = (sort: { key: 'name' | 'size' | 'type' | 'mtime'; direction: 'asc' | 'desc' }) =>
    sortFileEntries(sample, sort, 'en').map((entry) => entry.name);
  assert.deepEqual(names({ key: 'size', direction: 'desc' }), ['dir-a', 'dir-b', 'a2.txt', 'b.txt', 'a10.txt', 'link']);
  assert.deepEqual(names({ key: 'size', direction: 'asc' }), ['dir-b', 'dir-a', 'link', 'a10.txt', 'b.txt', 'a2.txt']);
  assert.deepEqual(names({ key: 'type', direction: 'asc' }), ['dir-a', 'dir-b', 'a2.txt', 'a10.txt', 'b.txt', 'link']);
  assert.deepEqual(names({ key: 'mtime', direction: 'desc' }), ['dir-a', 'dir-b', 'b.txt', 'link', 'a2.txt', 'a10.txt']);
  const stringly = [
    file('small', { size: '900', mtime: 1000 }),
    file('big', { size: '10240', mtime: Number('1700000000000') }),
    file('iso-new', { size: '2048', mtime: '2026-01-02T00:00:00Z' }),
    file('iso-old', { size: '2048', mtime: '2025-01-02T00:00:00Z' }),
    file('bad', { size: 'n/a', mtime: '' }),
  ];
  assert.deepEqual(sortFileEntries(stringly, { key: 'size', direction: 'desc' }, 'en').map((entry) => entry.name),
    ['big', 'iso-new', 'iso-old', 'small', 'bad']);
  assert.deepEqual(sortFileEntries(stringly, { key: 'mtime', direction: 'desc' }, 'en').map((entry) => entry.name),
    ['iso-new', 'iso-old', 'big', 'small', 'bad']);
});
