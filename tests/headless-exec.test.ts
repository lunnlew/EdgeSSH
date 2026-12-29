import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HeadlessBatchRunner } from '../src/backend/headless-exec.ts';
import type { BatchHostPlan } from '../src/shared/batch-contracts.ts';

const encoder = new TextEncoder();

function hostPlan(overrides: Partial<BatchHostPlan['config']> = {}): BatchHostPlan {
  return {
    hostId: '11111111-1111-4111-8111-111111111111',
    name: 'prod-web',
    config: {
      type: 'connect', host: '10.0.0.5', port: 22, username: 'ops', authMethod: 'password', password: 'secret',
      ...overrides,
    } as any,
    steps: [],
    skipped: [],
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('HeadlessBatchRunner 复用连接配置并收集 stdout/stderr/退出码，自动确认输出不依赖 WebSocket', async () => {
  let captured: any;
  let ready!: () => void;
  let closed = false;
  const pipeline = {
    async establishHeadless(config: any, accountId: string, hooks: any, options: any) {
      captured = { config, accountId, hooks, options };
      return {
        ready: new Promise<void>((resolve) => { ready = resolve; }),
        close() {
          closed = true;
          hooks.onClose?.({ normal: true, reason: 'session_closed' });
        },
      };
    },
  };
  const runner = new HeadlessBatchRunner(pipeline as any, 'owner');
  const controller = new AbortController();
  const promise = runner.execute(hostPlan({
    stdin: true, timeoutMs: 9999, mode: 'sftp', command: 'old', cols: 200, rows: 50, term: 'xterm',
  }), { id: 'one', command: 'echo hi', dangerous: false }, {
    timeoutMs: 1000, maxOutputBytes: 128, signal: controller.signal,
  });
  await flush();
  assert.equal(captured.accountId, 'owner');
  assert.equal(captured.config.mode, 'exec');
  assert.equal(captured.config.command, 'echo hi');
  assert.equal(captured.config.maxOutputBytes, 128);
  assert.equal(captured.config.cols, 200);
  assert.equal(captured.config.rows, 50);
  assert.equal(captured.config.term, 'xterm');
  assert.equal(captured.config.stdin, undefined);
  assert.equal(captured.config.timeoutMs, undefined);
  assert.equal(captured.options.hostId, '11111111-1111-4111-8111-111111111111');
  assert.equal(captured.options.signal, controller.signal);
  assert.equal(captured.hooks.autoAckExecOutput, true);
  assert.equal(captured.hooks.label, 'target');

  captured.hooks.execOutput(encoder.encode('hello '), false);
  captured.hooks.execOutput(encoder.encode('err'), true);
  captured.hooks.execOutputOverflow();
  captured.hooks.execReady();
  ready();
  await flush();
  captured.hooks.execResult({ exitCode: 7, signal: null });
  captured.hooks.onClose({ normal: true, reason: 'session_closed' });
  const result = await promise;
  assert.deepEqual(result, {
    stdout: 'hello ', stderr: 'err', exitCode: 7, signal: null,
    durationMs: result.durationMs, truncated: true,
  });
  assert.equal(closed, false);
});

test('HeadlessBatchRunner 默认终端参数并在超时/中止时关闭会话', async () => {
  let captured: any;
  let closeCalls = 0;
  const pipeline = {
    async establishHeadless(config: any, _accountId: string, hooks: any) {
      captured = { config, hooks };
      return {
        ready: Promise.resolve(),
        close() { closeCalls++; hooks.onClose?.({ normal: false, reason: 'batch_timeout' }); },
      };
    },
  };
  const runner = new HeadlessBatchRunner(pipeline as any, 'owner');
  const timedOut = await runner.execute(hostPlan(), { id: 'slow', command: 'sleep 9', dangerous: false }, {
    timeoutMs: 20, maxOutputBytes: 32, signal: new AbortController().signal,
  });
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.error, 'Command timed out');
  assert.equal(timedOut.exitCode, null);
  assert.equal(closeCalls, 1);
  assert.equal(captured.config.cols, 120);
  assert.equal(captured.config.rows, 40);
  assert.equal(captured.config.term, 'xterm-256color');

  closeCalls = 0;
  const controller = new AbortController();
  const abortPromise = runner.execute(hostPlan(), { id: 'abort', command: 'sleep 9', dangerous: false }, {
    timeoutMs: 5000, maxOutputBytes: 32, signal: controller.signal,
  });
  await flush();
  controller.abort();
  const aborted = await abortPromise;
  assert.equal(aborted.timedOut, true);
  assert.equal(aborted.error, 'Command timed out');
  assert.equal(closeCalls, 1);
});

test('HeadlessBatchRunner 处理连接失败、提前关闭与已中止信号', async () => {
  const runner = new HeadlessBatchRunner({
    async establishHeadless() { throw new Error('connect refused'); },
  } as any, 'owner');
  const failed = await runner.execute(hostPlan(), { id: 'x', command: 'uptime', dangerous: false }, {
    timeoutMs: 100, maxOutputBytes: 32, signal: new AbortController().signal,
  });
  assert.equal(failed.error, 'connect refused');
  assert.equal(failed.timedOut, undefined);
  assert.equal(failed.exitCode, null);

  const runnerClosed = new HeadlessBatchRunner({
    async establishHeadless(_config: any, _account: string, hooks: any) {
      hooks.onClose?.({ normal: true, reason: 'session_closed' });
      return { ready: Promise.resolve(), close() {} };
    },
  } as any, 'owner');
  // 没有 exec_result 就关闭，应报告提前关闭。
  const premature = await runnerClosed.execute(hostPlan(), { id: 'x', command: 'uptime', dangerous: false }, {
    timeoutMs: 100, maxOutputBytes: 32, signal: new AbortController().signal,
  });
  assert.match(premature.error ?? '', /closed before command completed/);

  const runnerRemote = new HeadlessBatchRunner({
    async establishHeadless(_config: any, _account: string, hooks: any) {
      hooks.onClose?.({ normal: true, reason: 'remote_closed' });
      return { ready: Promise.resolve(), close() {} };
    },
  } as any, 'owner');
  const remoteClosed = await runnerRemote.execute(hostPlan(), { id: 'x', command: 'uptime', dangerous: false }, {
    timeoutMs: 100, maxOutputBytes: 32, signal: new AbortController().signal,
  });
  assert.match(remoteClosed.error ?? '', /remote_closed/);

  let establishCalls = 0;
  const runnerAborted = new HeadlessBatchRunner({
    async establishHeadless() { establishCalls++; throw new Error('should not connect'); },
  } as any, 'owner');
  const controller = new AbortController();
  controller.abort();
  const alreadyAborted = await runnerAborted.execute(hostPlan(), { id: 'x', command: 'uptime', dangerous: false }, {
    timeoutMs: 100, maxOutputBytes: 32, signal: controller.signal,
  });
  assert.equal(alreadyAborted.timedOut, true);
  assert.equal(establishCalls, 0);

  // 连接建立阶段被中止：establishHeadless 拒绝后按超时/中止处理。
  const controller2 = new AbortController();
  const runnerConnecting = new HeadlessBatchRunner({
    establishHeadless(_config: any, _account: string, _hooks: any, options: any) {
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    },
  } as any, 'owner');
  const connectingPromise = runnerConnecting.execute(hostPlan(), { id: 'x', command: 'uptime', dangerous: false }, {
    timeoutMs: 5000, maxOutputBytes: 32, signal: controller2.signal,
  });
  await flush();
  controller2.abort();
  const connecting = await connectingPromise;
  assert.equal(connecting.timedOut, true);
});
