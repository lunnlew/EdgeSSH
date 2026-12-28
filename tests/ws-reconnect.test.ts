import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocketReconnectManager, type ReconnectLogEntry } from '../frontend/src/features/workspace/ws-reconnect.ts';

class MockSocket extends EventTarget {
  readyState = WebSocket.CONNECTING;
  open() {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }
  close(code: number) {
    this.readyState = WebSocket.CLOSED;
    const event = new Event('close');
    Object.assign(event, { code, reason: 'test' });
    this.dispatchEvent(event);
  }
}

test('deterministic close never schedules a reconnect', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const manager = new WebSocketReconnectManager({ id: 'SSH', nonRetryableCloseCodes: [4001], onConnect: () => { calls++; return new MockSocket() as any; } });
  const socket = new MockSocket();
  manager.attach(socket as any);
  socket.close(4001);
  t.mock.timers.tick(10_000);
  assert.equal(calls, 0);
});

test('a rejected reconnect clears its state and cannot schedule another attempt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const replacement = new MockSocket();
  const manager = new WebSocketReconnectManager({ id: 'SSH', delays: [1], nonRetryableCloseCodes: [4001], onConnect: () => { calls++; return replacement as any; } });
  const socket = new MockSocket();
  manager.attach(socket as any);
  socket.close(1011);
  t.mock.timers.tick(1);
  await Promise.resolve();
  replacement.close(4001);
  t.mock.timers.tick(10_000);
  assert.equal(calls, 1);
  assert.equal((manager as any).reconnecting, false);
  assert.equal((manager as any).timer, null);
});

test('other channels retain their existing retry policy', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const manager = new WebSocketReconnectManager({ id: 'SFTP', delays: [1], onConnect: () => { calls++; return new MockSocket() as any; } });
  const socket = new MockSocket();
  manager.attach(socket as any);
  socket.close(4001);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(calls, 1);
  manager.reset();
});

test('协议未确认就绪时，传输层反复打开仍按次累计重试并最终放弃', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets: MockSocket[] = [];
  const logs: ReconnectLogEntry[] = [];
  const manager = new WebSocketReconnectManager({
    id: 'SSH',
    maxAttempts: 3,
    delays: [1],
    confirmOnOpen: false,
    onConnect: () => {
      const socket = new MockSocket();
      socket.open();
      sockets.push(socket);
      return socket as any;
    },
    onLog: (entry) => logs.push(entry),
  });
  const initial = new MockSocket();
  initial.open();
  manager.attach(initial as any);
  initial.close(1011);

  for (let attempt = 1; attempt <= 3; attempt++) {
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.equal(sockets.length, attempt);
    sockets.at(-1)!.close(4000);
  }

  assert.equal(sockets.length, 3);
  assert.deepEqual(
    logs.filter((entry) => entry.event === 'reconnect_attempt').map((entry) => entry.attempt),
    [1, 2, 3],
  );
  assert.equal(logs.filter((entry) => entry.event === 'reconnect_success').length, 0);
  assert.deepEqual(
    logs.filter((entry) => entry.event === 'give_up').map((entry) => entry.attempt),
    [3],
  );
});

test('markConnected 确认协议就绪后才视为重连成功，后续掉线重新计数', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets: MockSocket[] = [];
  const logs: ReconnectLogEntry[] = [];
  const manager = new WebSocketReconnectManager({
    id: 'SSH',
    maxAttempts: 3,
    delays: [1],
    confirmOnOpen: false,
    onConnect: () => {
      const socket = new MockSocket();
      socket.open();
      sockets.push(socket);
      return socket as any;
    },
    onLog: (entry) => logs.push(entry),
  });
  const initial = new MockSocket();
  manager.attach(initial as any);
  initial.close(1011);
  t.mock.timers.tick(1);
  await Promise.resolve();

  assert.equal(sockets.length, 1);
  assert.equal(logs.some((entry) => entry.event === 'reconnect_success'), false);
  manager.markConnected();
  manager.markConnected();
  assert.deepEqual(
    logs.filter((entry) => entry.event === 'reconnect_success').map((entry) => entry.attempt),
    [1],
  );

  sockets[0]!.close(1011);
  assert.deepEqual(
    logs.filter((entry) => entry.event === 'reconnect_attempt').map((entry) => entry.attempt),
    [1, 1],
  );
  manager.reset();
});
