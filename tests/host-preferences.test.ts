import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FAVORITE_HOSTS_STORAGE_KEY,
  HostPreferences,
  RECENT_HOSTS_STORAGE_KEY,
  type PreferenceStorage,
} from '../frontend/src/shared/host-preferences.ts';

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const writes: string[] = [];
  const storage: PreferenceStorage = {
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
      writes.push(key);
    },
  };
  return { storage, values, writes };
}

test('收藏仅保存主机 ID，重载后恢复并支持取消', () => {
  const { storage, values } = memoryStorage();
  const preferences = new HostPreferences(storage);
  assert.equal(preferences.toggleFavorite('host-a'), true);
  assert.equal(preferences.toggleFavorite('host-b'), true);
  assert.equal(preferences.isFavorite('host-a'), true);
  assert.deepEqual(JSON.parse(values.get(FAVORITE_HOSTS_STORAGE_KEY)!), ['host-a', 'host-b']);

  const reloaded = new HostPreferences(storage);
  assert.equal(reloaded.isFavorite('host-b'), true);
  assert.equal(reloaded.toggleFavorite('host-a'), false);
  assert.equal(reloaded.isFavorite('host-a'), false);
  assert.equal(reloaded.isFavorite('host-b'), true);
});

test('最近连接去重、按时间倒序排列并限制为 8 条', () => {
  const { storage } = memoryStorage();
  const preferences = new HostPreferences(storage);
  for (let index = 0; index < 10; index += 1) preferences.recordRecent(`host-${index}`, index + 1);
  assert.deepEqual(preferences.recentIds, ['host-9', 'host-8', 'host-7', 'host-6', 'host-5', 'host-4', 'host-3', 'host-2']);
  preferences.recordRecent('host-5', 99);
  assert.deepEqual(preferences.recentIds, ['host-5', 'host-9', 'host-8', 'host-7', 'host-6', 'host-4', 'host-3', 'host-2']);

  const reloaded = new HostPreferences(storage);
  assert.deepEqual(reloaded.recentIds, preferences.recentIds);
});

test('无效存储内容被忽略，清理已删除主机并写回', () => {
  const { storage, values, writes } = memoryStorage({
    [FAVORITE_HOSTS_STORAGE_KEY]: JSON.stringify(['host-a', 7, '', 'host-removed', 'host-a']),
    [RECENT_HOSTS_STORAGE_KEY]: JSON.stringify([
      { id: 'host-b', at: 20 }, { id: 'host-a', at: 10 }, { id: '', at: 5 }, { id: 'host-bad', at: 'now' }, null,
    ]),
  });
  const preferences = new HostPreferences(storage);
  assert.equal(preferences.isFavorite('host-a'), true);
  assert.deepEqual(preferences.recentIds, ['host-b', 'host-a']);
  preferences.prune(['host-a', 'host-b']);
  assert.equal(preferences.isFavorite('host-removed'), false);
  assert.deepEqual(preferences.recentIds, ['host-b', 'host-a']);
  assert.equal(writes.filter((key) => key === FAVORITE_HOSTS_STORAGE_KEY).length, 1);
  assert.equal(writes.filter((key) => key === RECENT_HOSTS_STORAGE_KEY).length, 0);

  preferences.prune(['host-a']);
  assert.deepEqual(preferences.recentIds, ['host-a']);
  assert.deepEqual(JSON.parse(values.get(RECENT_HOSTS_STORAGE_KEY)!), [{ id: 'host-a', at: 10 }]);
});

test('损坏 JSON 与不可用存储不会阻止页面渲染', () => {
  const { storage } = memoryStorage({ [FAVORITE_HOSTS_STORAGE_KEY]: '{not json', [RECENT_HOSTS_STORAGE_KEY]: '{}' });
  const preferences = new HostPreferences(storage);
  assert.equal(preferences.isFavorite('host-a'), false);
  assert.deepEqual(preferences.recentIds, []);

  const failing: PreferenceStorage = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('quota'); },
  };
  const memory = new HostPreferences(failing);
  assert.equal(memory.toggleFavorite('host-a'), true);
  assert.equal(memory.isFavorite('host-a'), true);
  memory.recordRecent('host-a');
  assert.deepEqual(memory.recentIds, ['host-a']);
});
