import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BatchValidationError, runBatchExec, summarizeBatchResults, validateBatchExecRequest,
  type BatchRunner,
} from '../src/backend/batch-exec.ts';
import type { BatchCommandExecution, BatchExecCommand, BatchExecRequest, BatchHostPlan } from '../src/shared/batch-contracts.ts';

const hostId = (index: number) => `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`;
const baseConfig = {
  type: 'connect', host: '10.0.0.5', port: 22, username: 'ops', authMethod: 'password', password: 'secret',
} as const;

function command(id: string, overrides: Partial<BatchExecCommand> = {}): BatchExecCommand {
  return { id, command: `echo ${id}`, dangerous: false, ...overrides };
}

function hostPlan(index: number, steps: BatchHostPlan['steps']): BatchHostPlan {
  return { hostId: hostId(index), name: `host-${index}`, config: { ...baseConfig } as any, steps, skipped: [] };
}

function request(hosts: BatchHostPlan[], overrides: Partial<BatchExecRequest> = {}): BatchExecRequest {
  return {
    jobId: 'job-1', concurrency: 4, timeoutMs: 5_000, taskTimeoutMs: 2_000, maxOutputBytes: 1024,
    hosts, ...overrides,
  };
}

function execution(overrides: Partial<BatchCommandExecution> = {}): BatchCommandExecution {
  return {
    stdout: 'ok', stderr: '', exitCode: 0, signal: null, durationMs: 1, truncated: false, ...overrides,
  };
}

test('并发受 concurrency 限制且全局生效，结果按主机计划顺序聚合', async () => {
  let active = 0;
  let maxActive = 0;
  const started: string[] = [];
  const runner: BatchRunner = {
    async execute(host, cmd) {
      active++;
      maxActive = Math.max(maxActive, active);
      started.push(`${host.name}:${cmd.id}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active--;
      return execution({ stdout: `${host.name}:${cmd.command}`, durationMs: 15 });
    },
  };
  const hosts = Array.from({ length: 5 }, (_, index) => hostPlan(index + 1, [
    { kind: 'command', ...command('one') },
  ]));
  const result = await runBatchExec(request(hosts, { concurrency: 2 }), runner);
  assert.equal(maxActive, 2);
  assert.equal(started.length, 5);
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.results.map((item) => item.hostId), hosts.map((item) => item.hostId));
  assert.deepEqual(result.results.map((item) => item.stdout), hosts.map((item) => `${item.name}:echo one`));
  assert.ok(result.results.every((item) => item.ok && item.exitCode === 0 && item.steps.length === 1));
  assert.deepEqual(summarizeBatchResults(result.results), { total: 5, ok: 5, failed: 0, skipped: 0 });
});

test('单条命令超时会中止执行器并返回结构化超时结果', async () => {
  let aborted = false;
  const runner: BatchRunner = {
    execute(_host, _cmd, context) {
      context.signal.addEventListener('abort', () => { aborted = true; });
      return new Promise(() => undefined);
    },
  };
  const result = await runBatchExec(request([hostPlan(1, [{ kind: 'command', ...command('slow') }])], {
    taskTimeoutMs: 25, timeoutMs: 5_000,
  }), runner);
  const hostResult = result.results[0]!;
  assert.equal(hostResult.ok, false);
  assert.equal(hostResult.timedOut, true);
  assert.equal(hostResult.steps[0]!.timedOut, true);
  assert.equal(hostResult.steps[0]!.exitCode, null);
  assert.match(hostResult.error ?? '', /timed out/i);
  assert.equal(aborted, true);
});

test('总超时后等待信号量的其他主机命令直接返回批量超时结果', async () => {
  const runner: BatchRunner = {
    async execute() {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return execution();
    },
  };
  const result = await runBatchExec(request([
    hostPlan(1, [{ kind: 'command', ...command('slow') }]),
    hostPlan(2, [{ kind: 'command', ...command('queued') }]),
  ], { timeoutMs: 40, taskTimeoutMs: 1_000, concurrency: 1 }), runner);
  assert.equal(result.timedOut, true);
  assert.equal(result.results[0]!.timedOut, true);
  assert.equal(result.results[1]!.ok, false);
  assert.equal(result.results[1]!.steps[0]!.timedOut, true);
  assert.match(result.results[1]!.error ?? '', /Batch timeout exceeded/);
});

test('总超时覆盖顺序步骤与并行步骤，并为未开始步骤补齐超时结果', async () => {
  const runner: BatchRunner = {
    async execute() {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return execution();
    },
  };
  const plan = hostPlan(1, [
    { kind: 'command', ...command('first') },
    { kind: 'command', ...command('second') },
    { kind: 'command', ...command('third') },
  ]);
  const result = await runBatchExec(request([plan], { timeoutMs: 40, taskTimeoutMs: 1_000, concurrency: 1 }), runner);
  assert.equal(result.timedOut, true);
  const hostResult = result.results[0]!;
  assert.equal(hostResult.ok, false);
  assert.equal(hostResult.timedOut, true);
  assert.equal(hostResult.steps.length, 1);
  assert.ok(hostResult.steps.every((step) => step.timedOut === true && step.ok === false));
  assert.ok(result.durationMs < 190);
  assert.equal(summarizeBatchResults(result.results).failed, 1);
});

test('并行步骤并发执行子命令并按声明顺序合并输出，顺序步骤等待并行完成', async () => {
  const events: string[] = [];
  const runner: BatchRunner = {
    async execute(host, cmd, context) {
      events.push(`start:${cmd.id}`);
      await new Promise((resolve) => setTimeout(resolve, cmd.id === 'a' ? 20 : 5));
      events.push(`end:${cmd.id}`);
      return execution({ stdout: `[${cmd.id}:${context.maxOutputBytes}]`, exitCode: 0 });
    },
  };
  const plan = hostPlan(1, [
    {
      kind: 'parallel', id: 'fanout', steps: [command('a'), command('b')],
    },
    { kind: 'command', ...command('after') },
  ]);
  const result = await runBatchExec(request([plan], { maxOutputBytes: 128, concurrency: 4 }), runner);
  const hostResult = result.results[0]!;
  assert.equal(hostResult.ok, true);
  assert.equal(hostResult.stdout, '[a:128][b:128][after:128]');
  assert.equal(hostResult.steps[0]!.kind, 'parallel');
  assert.deepEqual(hostResult.steps[0]!.children?.map((child) => child.id), ['a', 'b']);
  assert.equal(hostResult.steps[1]!.id, 'after');
  assert.ok(events.indexOf('start:after') > events.indexOf('end:a'));
  assert.ok(events.indexOf('start:after') > events.indexOf('end:b'));
  assert.ok(events.indexOf('start:b') < events.indexOf('end:a'));

  // 并发上限 1 时并行子命令也会被串行化。
  const serialEvents: string[] = [];
  const serialRunner: BatchRunner = {
    async execute(_host, cmd) {
      serialEvents.push(`start:${cmd.id}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      serialEvents.push(`end:${cmd.id}`);
      return execution();
    },
  };
  await runBatchExec(request([hostPlan(2, [
    { kind: 'parallel', id: 'fanout', steps: [command('a'), command('b')] },
  ])], { concurrency: 1 }), serialRunner);
  assert.deepEqual(serialEvents, ['start:a', 'end:a', 'start:b', 'end:b']);
});

test('输出按 UTF-8 字节上限截断并标记 truncated，stdout 优先于 stderr', async () => {
  const runner: BatchRunner = {
    async execute(_host, cmd) {
      if (cmd.id === 'bytes') return execution({ stdout: '你好世界', stderr: '错误' });
      if (cmd.id === 'overflow') return execution({ stdout: 'abcdef', stderr: 'ghij', truncated: true });
      return execution({ stdout: 'abc', stderr: 'def' });
    },
  };
  const plan = hostPlan(1, [
    { kind: 'command', ...command('bytes') },
    { kind: 'command', ...command('split') },
    { kind: 'command', ...command('overflow') },
  ]);
  const result = await runBatchExec(request([plan], { maxOutputBytes: 4 }), runner);
  const hostResult = result.results[0]!;
  assert.equal(hostResult.stdout, '你abcabcd');
  assert.equal(hostResult.stderr, 'd');
  assert.equal(hostResult.steps[0]!.stdout, '你');
  assert.equal(hostResult.steps[0]!.stderr, '');
  assert.equal(hostResult.steps[0]!.truncated, true);
  assert.equal(hostResult.steps[1]!.stdout, 'abc');
  assert.equal(hostResult.steps[1]!.stderr, 'd');
  assert.equal(hostResult.steps[1]!.truncated, true);
  assert.equal(hostResult.steps[2]!.truncated, true);
});

test('命令失败默认停止后续步骤，continueOnError 允许继续并保留失败退出码', async () => {
  const seen: string[] = [];
  const runner: BatchRunner = {
    async execute(_host, cmd) {
      seen.push(cmd.id);
      if (cmd.id === 'fail') return execution({ stdout: 'bad', stderr: 'boom', exitCode: 7 });
      if (cmd.id === 'signal') return execution({ exitCode: null, signal: 'SIGTERM' });
      if (cmd.id === 'throw') throw new Error('connection refused');
      return execution({ stdout: 'good' });
    },
  };
  const stopping = await runBatchExec(request([hostPlan(1, [
    { kind: 'command', ...command('fail') },
    { kind: 'command', ...command('never') },
  ])]), runner);
  assert.deepEqual(seen, ['fail']);
  assert.equal(stopping.results[0]!.ok, false);
  assert.equal(stopping.results[0]!.exitCode, 7);
  assert.equal(stopping.results[0]!.stdout, 'bad');
  assert.equal(stopping.results[0]!.stderr, 'boom');

  const continuing = await runBatchExec(request([hostPlan(2, [
    { kind: 'command', ...command('fail', { continueOnError: true }) },
    { kind: 'command', ...command('ok') },
    { kind: 'command', ...command('signal') },
  ])]), runner);
  const hostResult = continuing.results[0]!;
  assert.equal(hostResult.ok, false);
  assert.equal(hostResult.exitCode, 7);
  assert.equal(hostResult.steps.length, 3);
  assert.equal(hostResult.steps[1]!.ok, true);
  assert.equal(hostResult.steps[2]!.signal, 'SIGTERM');
  assert.equal(hostResult.stdout, 'badgoodok');

  const thrown = await runBatchExec(request([hostPlan(3, [
    { kind: 'command', ...command('throw') },
  ])]), runner);
  assert.equal(thrown.results[0]!.ok, false);
  assert.match(thrown.results[0]!.error ?? '', /connection refused/);
  assert.match(thrown.results[0]!.steps[0]!.error ?? '', /connection refused/);
});

test('并行步骤任一子命令失败时整体失败并保留子结果，跳过步骤原样回传', async () => {
  const runner: BatchRunner = {
    async execute(_host, cmd) {
      if (cmd.id === 'bad') return execution({ stdout: '', stderr: 'nope', exitCode: 3, signal: null });
      return execution({ stdout: cmd.id });
    },
  };
  const plan: BatchHostPlan = {
    ...hostPlan(1, [{
      kind: 'parallel', id: 'fan', steps: [command('ok'), command('bad')],
    }, { kind: 'command', ...command('after') }]),
    skipped: [{ id: 'conditional', reason: 'condition' }],
  };
  const result = await runBatchExec(request([plan], { concurrency: 2 }), runner);
  const hostResult = result.results[0]!;
  assert.equal(hostResult.ok, false);
  assert.equal(hostResult.exitCode, 3);
  assert.equal(hostResult.steps.length, 1);
  assert.equal(hostResult.steps[0]!.ok, false);
  assert.equal(hostResult.steps[0]!.children?.length, 2);
  assert.deepEqual(hostResult.skipped, [{ id: 'conditional', reason: 'condition' }]);
  assert.equal(summarizeBatchResults(result.results).skipped, 1);
});

test('validateBatchExecRequest 校验并补齐默认值，拒绝非法请求', () => {
  const valid = validateBatchExecRequest({
    hosts: [hostPlan(1, [{ kind: 'command', ...command('one') }])],
  });
  assert.match(valid.jobId, /^[0-9a-f-]{36}$/);
  assert.equal(valid.concurrency, 4);
  assert.equal(valid.timeoutMs, 120_000);
  assert.equal(valid.taskTimeoutMs, 30_000);
  assert.equal(valid.maxOutputBytes, 65_536);
  assert.equal(valid.hosts[0]!.steps[0]!.kind, 'command');
  assert.deepEqual(validateBatchExecRequest({
    jobId: 'custom', concurrency: 5, timeoutMs: 1_000, taskTimeoutMs: 1_000, maxOutputBytes: 1,
    hosts: [hostPlan(1, [{ kind: 'parallel', id: 'p', steps: [command('a')] }])],
  }).concurrency, 5);

  const invalid: unknown[] = [
    null, {}, { hosts: [] },
    { hosts: [hostPlan(1, [])], concurrency: 0 },
    { hosts: [hostPlan(1, [])], concurrency: 6 },
    { hosts: [hostPlan(1, [])], concurrency: 1.5 },
    { hosts: [hostPlan(1, [])], timeoutMs: 999 },
    { hosts: [hostPlan(1, [])], timeoutMs: 600_001 },
    { hosts: [hostPlan(1, [])], taskTimeoutMs: 300_001 },
    { hosts: [hostPlan(1, [])], maxOutputBytes: 0 },
    { hosts: [hostPlan(1, [])], maxOutputBytes: 262_145 },
    { hosts: Array.from({ length: 21 }, (_, index) => hostPlan(index + 1, [])), jobId: 'x' },
    { jobId: 'bad id!', hosts: [hostPlan(1, [])] },
    { hosts: [{ hostId: '', name: 'x', config: baseConfig, steps: [] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: { ...baseConfig, type: 'forward' }, steps: [] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: { ...baseConfig, port: 0 }, steps: [] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: { ...baseConfig, authMethod: 'agent' }, steps: [] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: [{ kind: 'shell', id: 'a', command: 'x' }] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: [{ kind: 'command', id: 'bad id', command: 'x' }] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: [{ kind: 'command', id: 'a', command: '  ' }] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: [{ kind: 'command', id: 'a', command: `echo ${'x'.repeat(4097)}` }] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: [{ kind: 'command', id: 'a', command: 'x', dangerous: 'yes' }] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: [{ kind: 'command', id: 'a', command: 'x', name: 'n'.repeat(121) }] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: [{ kind: 'command', id: 'a', command: 'x', continueOnError: 'yes' }] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: [{ kind: 'parallel', id: 'bad id', steps: [command('a')] }] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: [{ kind: 'parallel', id: 'p', name: 'n'.repeat(121), steps: [command('a')] }] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: [{ kind: 'parallel', id: 'p', steps: [] }] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: [{ kind: 'parallel', id: 'p', steps: Array.from({ length: 101 }, (_, index) => command(`c${index}`)) }] }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: Array.from({ length: 101 }, (_, index) => ({ kind: 'command', ...command(`c${index}`) })) }] },
    { hosts: [{ hostId: hostId(1), name: 'x', config: baseConfig, steps: [], skipped: [{ nope: true }] }] },
  ];
  for (const value of invalid) {
    assert.throws(() => validateBatchExecRequest(value), BatchValidationError, JSON.stringify(value).slice(0, 100));
  }
});
