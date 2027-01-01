import assert from 'node:assert/strict';
import { setLanguage } from '../frontend/src/shared/i18n.ts';
import { test } from 'node:test';
import {
  HostStatusAlertTracker, STATUS_ALERTS_STORAGE_KEY, loadStatusAlertsEnabled, saveStatusAlertsEnabled,
} from '../frontend/src/features/hosts/status-alerts.ts';

setLanguage('zh-CN');

test('离线提醒偏好只使用浏览器存储且容忍读写异常', () => {
  const memory = new Map<string, string>();
  const storage = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.set(key, value); },
  };
  assert.equal(loadStatusAlertsEnabled(storage), false);
  saveStatusAlertsEnabled(true, storage);
  assert.equal(memory.get(STATUS_ALERTS_STORAGE_KEY), 'true');
  assert.equal(loadStatusAlertsEnabled(storage), true);
  saveStatusAlertsEnabled(false, storage);
  assert.equal(loadStatusAlertsEnabled(storage), false);
  assert.equal(loadStatusAlertsEnabled(null), false);
  assert.doesNotThrow(() => saveStatusAlertsEnabled(true, { getItem: () => { throw Error('denied'); }, setItem: () => { throw Error('denied'); } }));
  assert.equal(loadStatusAlertsEnabled({ getItem: () => { throw Error('denied'); }, setItem: () => {} }), false);
});

test('连续失败达到阈值才提醒离线，恢复在线时提醒一次，未知状态不触发', () => {
  const tracker = new HostStatusAlertTracker(2);
  const observe = (state: 'online' | 'offline' | 'unknown', detail?: string, signature = 'target:192.0.2.10:22') =>
    tracker.observe({ hostId: 'h1', hostName: 'Tokyo', state, detail, signature });
  assert.equal(observe('online'), null);
  assert.equal(observe('offline', '连接超时'), null);
  assert.deepEqual(observe('offline', '连接超时'), {
    type: 'offline', hostId: 'h1', hostName: 'Tokyo', detail: '连接超时',
  });
  assert.equal(observe('offline', '连接超时'), null, '已提醒后不重复发送');
  assert.equal(observe('unknown', '检测异常'), null);
  assert.equal(observe('offline', '连接超时'), null, '未知状态重置连续失败计数');
  assert.equal(observe('offline', '连接超时'), null, '之前已提醒且未恢复，不重复提醒');
  assert.deepEqual(observe('online'), { type: 'recovered', hostId: 'h1', hostName: 'Tokyo' });
  assert.equal(observe('online'), null);
  assert.equal(observe('offline'), null);
  assert.equal(observe('offline')?.type, 'offline', '恢复后再次离线需重新累计并提醒');
  assert.equal(observe('offline'), null);
});

test('提醒区分入口/节点范围，修改主机地址后重置计数，并可清理已删除主机', () => {
  const tracker = new HostStatusAlertTracker(2);
  const gateway = (state: 'online' | 'offline' | 'unknown', signature = 'gateway:203.0.113.1:22') =>
    tracker.observe({ hostId: 'h2', hostName: 'Jumped', state, scope: 'gateway', signature });
  assert.equal(gateway('offline'), null);
  const alert = gateway('offline');
  assert.equal(alert?.type, 'offline');
  assert.equal(alert?.scope, 'gateway');
  assert.deepEqual(gateway('online'), alert ? { type: 'recovered', hostId: 'h2', hostName: 'Jumped', scope: 'gateway' } : null);
  assert.equal(gateway('offline'), null);
  assert.equal(tracker.observe({ hostId: 'h2', hostName: 'Jumped', state: 'offline', scope: 'gateway', signature: 'target:192.0.2.20:22' }), null, '连接目标变化后重新计数');
  assert.equal(tracker.observe({ hostId: 'h2', hostName: 'Jumped', state: 'offline', scope: 'gateway', signature: 'target:192.0.2.20:22' })?.type, 'offline');
  tracker.prune(['h1']);
  assert.equal(tracker.observe({ hostId: 'h2', hostName: 'Jumped', state: 'online', scope: 'gateway', signature: 'target:192.0.2.20:22' }), null);
  assert.throws(() => new HostStatusAlertTracker(0), /正整数/);
});
