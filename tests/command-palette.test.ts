import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandPaletteMatches, filterCommandPaletteItems, type CommandPaletteItem } from '../frontend/src/features/hosts/command-palette.ts';

function item(overrides: Partial<CommandPaletteItem> & Pick<CommandPaletteItem, 'id' | 'label'>): CommandPaletteItem {
  return { group: '主机', run() {}, ...overrides };
}

test('命令面板按名称、描述、提示与关键词多词匹配', () => {
  const host = item({ id: 'tokyo', label: 'Tokyo production', description: 'deploy@192.0.2.10:2222', hint: '生产环境', keywords: '日本' });
  assert.equal(commandPaletteMatches(host, ''), true);
  assert.equal(commandPaletteMatches(host, 'tokyo'), true);
  assert.equal(commandPaletteMatches(host, 'TOKYO 192.0.2'), true);
  assert.equal(commandPaletteMatches(host, '生产 deploy'), true);
  assert.equal(commandPaletteMatches(host, '日本 2222'), true);
  assert.equal(commandPaletteMatches(host, 'tokyo staging'), false);
  assert.equal(commandPaletteMatches(host, 'missing'), false);
});

test('命令面板过滤保留最近、收藏与快捷操作的分组顺序', () => {
  const items = [
    item({ id: 'recent', label: 'Tokyo production', group: '最近连接' }),
    item({ id: 'other', label: 'Tokyo staging', group: '全部主机' }),
    item({ id: 'new', label: '新建主机', group: '快捷操作', description: '添加主机' }),
  ];
  assert.deepEqual(filterCommandPaletteItems(items, '').map((entry) => entry.id), ['recent', 'other', 'new']);
  assert.deepEqual(filterCommandPaletteItems(items, 'tokyo').map((entry) => entry.id), ['recent', 'other']);
  assert.deepEqual(filterCommandPaletteItems(items, '添加').map((entry) => entry.id), ['new']);
  assert.deepEqual(filterCommandPaletteItems(items, '  ').map((entry) => entry.id), ['recent', 'other', 'new']);
  assert.deepEqual(filterCommandPaletteItems(items, 'nowhere').map((entry) => entry.id), []);
});
