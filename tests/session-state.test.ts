import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canSendTerminalInput,
  classifyCloseReason,
  classifyConnectFailure,
  classifySocketClose,
  isActiveConnectionState,
  isConnectedConnectionState,
  isCurrentSessionAttempt,
  routeConnectRequest,
  shouldSendInitialCommand,
  shouldSettleDisconnect,
} from '../frontend/src/features/workspace/session-state.ts';
import { resolveConnectionControl, resolveConnectionPanel } from '../frontend/src/features/workspace/ui-state.ts';
import { SessionReconnectController, SERVER_CLOSE_AUTH_DEFECT, type SessionReconnectHost } from '../frontend/src/features/workspace/session-reconnect.ts';
import type { ReconnectParams } from '../frontend/src/features/workspace/session-types.ts';

class MockWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = MockWebSocket.CONNECTING;
  binaryType = '';
  readonly url: string;
  readonly closedWith: Array<{ code?: number; reason?: string }> = [];
  constructor(url: string) {
    super();
    this.url = String(url);
  }
  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }
  emitError(): void {
    this.dispatchEvent(new Event('error'));
  }
  close(code = 1000, reason = ''): void {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.closedWith.push({ code, reason });
    const event = new Event('close');
    Object.assign(event, { code, reason });
    this.dispatchEvent(event);
  }
}

const flush = async (): Promise<void> => {
  for (let index = 0; index < 8; index++) await Promise.resolve();
};

function installBrowserGlobals(t: { after(fn: () => void): void }) {
  const originalWebSocket = globalThis.WebSocket;
  const originalLocation = (globalThis as any).location;
  const sockets: MockWebSocket[] = [];
  class TrackedWebSocket extends MockWebSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  (globalThis as any).WebSocket = TrackedWebSocket;
  (globalThis as any).location = { protocol: 'https:', href: 'https://example.test/workspace' };
  t.after(() => {
    (globalThis as any).WebSocket = originalWebSocket;
    (globalThis as any).location = originalLocation;
  });
  return sockets;
}

const reconnectParams: ReconnectParams = {
  host: '192.0.2.10',
  port: 2222,
  username: 'deploy',
  authMethod: 'password',
  password: 'secret',
  term: 'xterm-256color',
  encoding: 'utf-8',
  expectedFingerprint: 'SHA256:abc',
};

function createReconnectHost(overrides: Partial<SessionReconnectHost> = {}) {
  const events: string[] = [];
  const tickets: Array<{ hostId?: string }> = [];
  let generation = 0;
  const host: SessionReconnectHost = {
    issueTicket: async (_signal, hostId) => {
      tickets.push({ hostId });
      return { ticket: `ticket-${tickets.length}`, sessionId: `session-${tickets.length}` };
    },
    setCurrentSessionId: (sessionId) => events.push(`session:${sessionId}`),
    nextGeneration: () => ++generation,
    prepareSocket: (ws) => events.push(`prepare:${ws.url}`),
    onOpen: (ws, _params, openedGeneration) => events.push(`open:${ws.url}:${openedGeneration}`),
    handleSocketData: async () => undefined,
    onSocketError: (ws) => events.push(`error:${ws.url}`),
    onAuthDefect: () => events.push('auth-defect'),
    onReconnectGiveUp: () => events.push('give-up'),
    onReconnectAttempt: (attempt, maxAttempts) => events.push(`attempt:${attempt}/${maxAttempts}`),
    onReconnectSuccess: () => events.push('success'),
    ...overrides,
  };
  return { host, events, tickets };
}

test('连接状态判定与连接请求路由：在线同目标不重复拨号，不同目标走切换', () => {
  assert.equal(isActiveConnectionState('connecting'), true);
  assert.equal(isActiveConnectionState('connected'), true);
  assert.equal(isActiveConnectionState('disconnecting'), true);
  assert.equal(isActiveConnectionState('idle'), false);
  assert.equal(isActiveConnectionState('error'), false);
  assert.equal(isConnectedConnectionState('connected'), true);
  assert.equal(isConnectedConnectionState('connecting'), false);
  assert.equal(isConnectedConnectionState('error'), false);

  assert.equal(routeConnectRequest(false, false), 'proceed');
  assert.equal(routeConnectRequest(false, true), 'proceed');
  assert.equal(routeConnectRequest(true, true), 'noop');
  assert.equal(routeConnectRequest(true, false), 'switch');
});

test('终端输入与尺寸只在在线、socket 打开且数据非空时放行', () => {
  assert.equal(canSendTerminalInput('connected', true, 'ls\r'), true);
  assert.equal(canSendTerminalInput('connected', true, 'resize'), true);
  assert.equal(canSendTerminalInput('connected', false, 'ls'), false);
  assert.equal(canSendTerminalInput('connecting', true, 'ls'), false);
  assert.equal(canSendTerminalInput('error', true, 'ls'), false);
  assert.equal(canSendTerminalInput('connected', true, ''), false);
});

test('socket 关闭分类：正常关闭/idle，意外且可重连保持 connecting，不可重连回 error', () => {
  assert.deepEqual(classifySocketClose({ code: 1000, reason: '', wasActive: true, reconnectActive: true }), {
    kind: 'cleanup', unexpected: false, nextState: 'idle', hasReason: false, code: 1000, wasActive: true,
  });
  assert.deepEqual(classifySocketClose({ code: 1005, reason: '', wasActive: false, reconnectActive: false }), {
    kind: 'cleanup', unexpected: false, nextState: 'idle', hasReason: false, code: 1005, wasActive: false,
  });
  assert.deepEqual(classifySocketClose({ code: 1011, reason: 'server went away', wasActive: true, reconnectActive: true }), {
    kind: 'reconnect', wasActive: true,
  });
  assert.deepEqual(classifySocketClose({ code: 1011, reason: 'server went away', wasActive: true, reconnectActive: false }), {
    kind: 'cleanup', unexpected: true, nextState: 'error', hasReason: true, code: 1011, wasActive: true,
  });
  assert.deepEqual(classifySocketClose({ code: 4001, reason: '', wasActive: true, reconnectActive: false }), {
    kind: 'cleanup', unexpected: true, nextState: 'error', hasReason: false, code: 4001, wasActive: true,
  });
});

test('关闭原因优先使用服务端 reason，其次区分正常 1000 与其他关闭码', () => {
  assert.deepEqual(classifyCloseReason(1011, 'server closed'), { kind: 'server' });
  assert.deepEqual(classifyCloseReason(1000, ''), { kind: 'normal' });
  assert.deepEqual(classifyCloseReason(1005, ''), { kind: 'code', code: 1005 });
  assert.deepEqual(classifyCloseReason(4002, ''), { kind: 'code', code: 4002 });
});

test('迟到事件按 socket 身份与连接代际双守卫忽略', () => {
  const current = { id: 'current' };
  const stale = { id: 'stale' };
  assert.equal(isCurrentSessionAttempt(current, current, 3, 3), true);
  assert.equal(isCurrentSessionAttempt(stale, current, 3, 3), false);
  assert.equal(isCurrentSessionAttempt(current, current, 2, 3), false);
  assert.equal(isCurrentSessionAttempt(current, null, 3, 3), false);
});

test('就绪后仅发送一次初始命令，断开收尾受代际与状态约束', () => {
  assert.equal(shouldSendInitialCommand('', false), false);
  assert.equal(shouldSendInitialCommand('tmux a', false), true);
  assert.equal(shouldSendInitialCommand('tmux a', true), false);

  assert.equal(shouldSettleDisconnect(4, 4, 'disconnecting'), true);
  assert.equal(shouldSettleDisconnect(3, 4, 'disconnecting'), false);
  assert.equal(shouldSettleDisconnect(4, 4, 'connecting'), false);
  assert.equal(shouldSettleDisconnect(4, 4, 'idle'), false);
});

test('授权失败区分用户取消与普通错误', () => {
  const abort = new DOMException('aborted', 'AbortError');
  assert.equal(classifyConnectFailure(abort), 'cancelled');
  assert.equal(classifyConnectFailure(new DOMException('other', 'TimeoutError')), 'error');
  assert.equal(classifyConnectFailure(new Error('network')), 'error');
  assert.equal(classifyConnectFailure('plain failure'), 'error');
});

test('连接按钮控制：connecting 可取消、connected 可断开、disconnecting 禁用、idle 受口令加载影响', () => {
  assert.deepEqual(resolveConnectionControl('idle', false), { action: 'connect', danger: false, disabled: false });
  assert.deepEqual(resolveConnectionControl('idle', true), { action: 'connect', danger: false, disabled: true });
  assert.deepEqual(resolveConnectionControl('error', false), { action: 'connect', danger: false, disabled: false });
  assert.deepEqual(resolveConnectionControl('connecting', false), { action: 'cancel', danger: true, disabled: false });
  assert.deepEqual(resolveConnectionControl('connected', false), { action: 'disconnect', danger: true, disabled: false });
  assert.deepEqual(resolveConnectionControl('disconnecting', false), { action: 'disconnecting', danger: true, disabled: true });
  assert.deepEqual(resolveConnectionPanel(true), { expanded: true, drawerOpen: true, scrimVisible: true });
  assert.deepEqual(resolveConnectionPanel(false), { expanded: false, drawerOpen: false, scrimVisible: false });
});

test('会话重连控制器：意外断开按代际重建连接，就绪确认后才算重连成功', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = installBrowserGlobals(t);
  const { host, events, tickets } = createReconnectHost();
  const controller = new SessionReconnectController(host);
  const initial = new MockWebSocket('ws://initial');
  controller.start(reconnectParams, initial as unknown as WebSocket);
  assert.equal(controller.isActive(), true);

  initial.close(1011);
  assert.deepEqual(events, ['attempt:1/3']);
  t.mock.timers.tick(1_000);
  await flush();

  assert.equal(tickets.length, 1);
  assert.equal(tickets[0]!.hostId, undefined);
  assert.equal(sockets.length, 1);
  const reconnected = sockets[0]!;
  assert.match(reconnected.url, /^wss:\/\/example\.test\/api\/ssh\?ticket=ticket-1&session=session-1$/);
  assert.equal(reconnected.binaryType, 'arraybuffer');
  assert.ok(events.includes(`prepare:${reconnected.url}`));
  assert.ok(events.includes('session:session-1'));

  reconnected.open();
  assert.ok(events.includes(`open:${reconnected.url}:1`));
  reconnected.emitError();
  assert.ok(events.includes(`error:${reconnected.url}`));

  controller.markConnected();
  controller.markConnected();
  assert.equal(events.filter((event) => event === 'success').length, 1);

  // 重连成功后再次掉线重新从第 1 次计数并创建新连接代际。
  reconnected.close(1011);
  assert.equal(events.filter((event) => event === 'attempt:1/3').length, 2);
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(tickets.length, 2);
  assert.equal(sockets.length, 2);
  assert.match(sockets[1]!.url, /ticket=ticket-2&session=session-2$/);
  controller.reset();
  assert.equal(controller.isActive(), false);
});

test('会话重连控制器：认证缺陷关闭码立即通知且不重试；多次失败后放弃；reset 丢弃迟到连接', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = installBrowserGlobals(t);

  // 认证缺陷 4001：重置管理器，不发起重连。
  const auth = createReconnectHost();
  const authController = new SessionReconnectController(auth.host);
  const authSocket = new MockWebSocket('ws://auth');
  authController.start(reconnectParams, authSocket as unknown as WebSocket);
  authSocket.close(SERVER_CLOSE_AUTH_DEFECT);
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(auth.tickets.length, 0);
  assert.equal(authController.isActive(), false);
  assert.equal(auth.events.filter((event) => event === 'auth-defect').length, 1);

  // 连续 3 次失败后放弃。
  let attempts = 0;
  const failing = createReconnectHost({
    issueTicket: async () => {
      attempts++;
      throw new Error('ticket failed');
    },
  });
  const failingController = new SessionReconnectController(failing.host);
  const failingSocket = new MockWebSocket('ws://failing');
  failingController.start(reconnectParams, failingSocket as unknown as WebSocket);
  failingSocket.close(1011);
  for (const delay of [1_000, 2_000, 4_000]) {
    t.mock.timers.tick(delay);
    await flush();
  }
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(attempts, 3);
  assert.deepEqual(failing.events.filter((event) => event.startsWith('attempt:')), ['attempt:1/3', 'attempt:2/3', 'attempt:3/3']);
  assert.equal(failing.events.filter((event) => event === 'give-up').length, 1);

  // 重置时尚未完成的连接工厂返回的 socket 必须被关闭且不回调 onOpen。
  sockets.length = 0;
  let resolveTicket!: (value: { ticket: string; sessionId: string }) => void;
  const slow = createReconnectHost({
    issueTicket: () => new Promise((resolve) => { resolveTicket = resolve; }),
  });
  const slowController = new SessionReconnectController(slow.host);
  const slowSocket = new MockWebSocket('ws://slow');
  slowController.start(reconnectParams, slowSocket as unknown as WebSocket);
  slowSocket.close(1011);
  t.mock.timers.tick(1_000);
  await flush();
  slowController.reset();
  resolveTicket({ ticket: 'late-ticket', sessionId: 'late-session' });
  await flush();
  assert.equal(sockets.length, 1);
  assert.deepEqual(sockets[0]!.closedWith, [{ code: 1000, reason: 'Reconnect superseded' }]);
  assert.equal(slow.events.some((event) => event.startsWith('open:')), false);
});
