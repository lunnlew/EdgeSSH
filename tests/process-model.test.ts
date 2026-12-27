import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatBytes, formatPercent, isNetworkSampleList, isProcessSnapshot, processTimeSeconds, usageColor,
  MAX_NETWORK_INTERFACES,
} from '../frontend/src/features/processes/model.ts';

const processEntry = {
  pid: 100, user: 'root', memoryBytes: 1024, memoryPercent: 1.5,
  cpuPercent: 2.25, state: 'R', time: '00:01:02', command: 'node app.js',
};

const snapshot = {
  type: 'process_snapshot',
  timestamp: 1_700_000_000_000,
  processes: [processEntry],
  metrics: {
    cpuPercent: 12.5,
    loadAverage: [0.1, 0.2, 0.3],
    memory: { usedBytes: 512, totalBytes: 2048, percent: 25 },
    swap: null,
    network: [{ iface: 'eth0', rxBytes: 10, txBytes: 20 }],
  },
};

test('process snapshot validation accepts bounded snapshots and rejects malformed payloads', () => {
  assert.equal(isProcessSnapshot(snapshot), true);
  assert.equal(isProcessSnapshot({ ...snapshot, type: 'process_error' }), false);
  assert.equal(isProcessSnapshot({ ...snapshot, processes: [{ ...processEntry, pid: 0 }] }), false);
  assert.equal(isProcessSnapshot({ ...snapshot, processes: [{ ...processEntry, command: 'x'.repeat(4097) }] }), false);
  assert.equal(isProcessSnapshot({ ...snapshot, metrics: { ...snapshot.metrics, cpuPercent: Number.NaN } }), false);
  assert.equal(isProcessSnapshot({ ...snapshot, metrics: { ...snapshot.metrics, memory: { usedBytes: 3, totalBytes: 2, percent: 50 } } }), false);
});

test('network sample list enforces interface count and field bounds', () => {
  assert.equal(isNetworkSampleList(snapshot.metrics.network), true);
  assert.equal(isNetworkSampleList([{ iface: '', rxBytes: 0, txBytes: 0 }]), false);
  assert.equal(isNetworkSampleList([{ iface: 'eth0', rxBytes: -1, txBytes: 0 }]), false);
  const tooMany = Array.from({ length: MAX_NETWORK_INTERFACES + 1 }, () => ({ iface: 'eth0', rxBytes: 0, txBytes: 0 }));
  assert.equal(isNetworkSampleList(tooMany), false);
});

test('process formatting helpers preserve empty values and ordered units', () => {
  assert.equal(formatPercent(null), '--');
  assert.equal(formatPercent(2.5), '2.5%');
  assert.equal(formatPercent(12.5), '13%');
  assert.equal(formatBytes(null), '--');
  assert.equal(formatBytes(1024), '1.00K');
  assert.equal(formatBytes(10 * 1024 * 1024), '10.0M');
  assert.equal(formatBytes(200 * 1024 * 1024), '200M');
  assert.equal(usageColor(0), 'hsl(150 82% 58%)');
  assert.match(usageColor(100), /^hsl\(0\.0 82% 58%\)$/);
});

test('top-style process times parse days-free clocks and reject garbage', () => {
  assert.equal(processTimeSeconds('01:02:03'), 3723);
  assert.equal(processTimeSeconds('02:03'), 123);
  assert.equal(processTimeSeconds('42'), 42);
  assert.equal(processTimeSeconds('1:2,5'), 62.5);
  assert.equal(processTimeSeconds('bad'), null);
  assert.equal(processTimeSeconds('1:2:3:4'), null);
});
