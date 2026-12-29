/**
 * 批量多主机并行执行编排（纯逻辑，无 SSH/Cloudflare 依赖，便于单测）。
 *
 * - 单 DO 内用有界信号量并发执行命令，默认并发 4、上限 5；
 * - 每条命令独立超时（taskTimeoutMs），整个批次有总超时（timeoutMs）；
 * - 主机内步骤顺序执行，parallel 步骤内子命令并发；
 * - 输出按主机聚合（stdout/stderr/exitCode/durationMs），单条命令输出按字节截断。
 */
import type {
  BatchCommandExecution,
  BatchExecCommand,
  BatchExecRequest,
  BatchExecResponse,
  BatchExecSummary,
  BatchHostPlan,
  BatchHostResult,
  BatchStepResult,
} from '../shared/batch-contracts.ts';

export const BATCH_MAX_HOSTS = 20;
export const BATCH_MAX_CONCURRENCY = 5;
export const BATCH_DEFAULT_CONCURRENCY = 4;
export const BATCH_DEFAULT_TOTAL_TIMEOUT_MS = 120_000;
export const BATCH_MAX_TOTAL_TIMEOUT_MS = 600_000;
export const BATCH_DEFAULT_TASK_TIMEOUT_MS = 30_000;
export const BATCH_MAX_TASK_TIMEOUT_MS = 300_000;
export const BATCH_DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
export const BATCH_MAX_OUTPUT_BYTES = 256 * 1024;
export const BATCH_MAX_COMMANDS_PER_HOST = 100;

export class BatchValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BatchValidationError';
  }
}

export interface BatchCommandContext {
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
}

/** 实际执行器（DO 中为无头 SSH exec；测试可注入替身）。 */
export interface BatchRunner {
  execute(host: BatchHostPlan, command: BatchExecCommand, context: BatchCommandContext): Promise<BatchCommandExecution>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function positiveInt(value: unknown, field: string, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new BatchValidationError(`${field} 必须为 ${min}..${max} 的整数。`);
  }
  return value;
}

function validateCommand(value: unknown, label: string): BatchExecCommand {
  if (!isPlainObject(value)) throw new BatchValidationError(`${label} 必须是对象。`);
  if (typeof value.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(value.id)) {
    throw new BatchValidationError(`${label}.id 无效。`);
  }
  if (typeof value.command !== 'string' || !value.command.trim() || value.command.includes('\0')) {
    throw new BatchValidationError(`${label}.command 无效。`);
  }
  if (new TextEncoder().encode(value.command).length > 4096) {
    throw new BatchValidationError(`${label}.command 超过 4096 字节上限。`);
  }
  if (value.name !== undefined && (typeof value.name !== 'string' || value.name.length > 120)) {
    throw new BatchValidationError(`${label}.name 无效。`);
  }
  if (value.dangerous !== undefined && typeof value.dangerous !== 'boolean') {
    throw new BatchValidationError(`${label}.dangerous 必须是布尔值。`);
  }
  if (value.continueOnError !== undefined && typeof value.continueOnError !== 'boolean') {
    throw new BatchValidationError(`${label}.continueOnError 必须是布尔值。`);
  }
  return {
    id: value.id,
    ...(typeof value.name === 'string' && value.name ? { name: value.name } : {}),
    command: value.command,
    dangerous: value.dangerous === true,
    ...(value.continueOnError === true ? { continueOnError: true } : {}),
  };
}

/** 校验并规范化 Worker→DO 的批量执行请求；非法输入抛出 BatchValidationError。 */
export function validateBatchExecRequest(value: unknown): BatchExecRequest {
  if (!isPlainObject(value)) throw new BatchValidationError('批量执行请求必须是对象。');
  const jobId = value.jobId === undefined
    ? crypto.randomUUID()
    : typeof value.jobId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value.jobId)
      ? value.jobId : null;
  if (!jobId) throw new BatchValidationError('jobId 无效。');
  const concurrency = positiveInt(value.concurrency, 'concurrency', 1, BATCH_MAX_CONCURRENCY, BATCH_DEFAULT_CONCURRENCY);
  const timeoutMs = positiveInt(value.timeoutMs, 'timeoutMs', 1_000, BATCH_MAX_TOTAL_TIMEOUT_MS, BATCH_DEFAULT_TOTAL_TIMEOUT_MS);
  const taskTimeoutMs = positiveInt(value.taskTimeoutMs, 'taskTimeoutMs', 1_000, BATCH_MAX_TASK_TIMEOUT_MS, BATCH_DEFAULT_TASK_TIMEOUT_MS);
  const maxOutputBytes = positiveInt(value.maxOutputBytes, 'maxOutputBytes', 1, BATCH_MAX_OUTPUT_BYTES, BATCH_DEFAULT_MAX_OUTPUT_BYTES);
  if (!Array.isArray(value.hosts) || value.hosts.length === 0 || value.hosts.length > BATCH_MAX_HOSTS) {
    throw new BatchValidationError(`hosts 必须包含 1..${BATCH_MAX_HOSTS} 台主机。`);
  }
  const hosts: BatchHostPlan[] = value.hosts.map((rawHost, hostIndex) => {
    const label = `hosts[${hostIndex}]`;
    if (!isPlainObject(rawHost)) throw new BatchValidationError(`${label} 必须是对象。`);
    if (typeof rawHost.hostId !== 'string' || !rawHost.hostId) throw new BatchValidationError(`${label}.hostId 无效。`);
    if (typeof rawHost.name !== 'string' || !rawHost.name) throw new BatchValidationError(`${label}.name 无效。`);
    if (!isPlainObject(rawHost.config)) throw new BatchValidationError(`${label}.config 必须是对象。`);
    const config = rawHost.config;
    if (config.type !== 'connect' || typeof config.host !== 'string' || !config.host
      || typeof config.port !== 'number' || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535
      || typeof config.username !== 'string' || !config.username
      || !['password', 'publickey'].includes(String(config.authMethod))) {
      throw new BatchValidationError(`${label}.config 连接配置无效。`);
    }
    if (!Array.isArray(rawHost.steps)) throw new BatchValidationError(`${label}.steps 必须是数组。`);
    let commandCount = 0;
    const steps = rawHost.steps.map((rawStep, stepIndex) => {
      const stepLabel = `${label}.steps[${stepIndex}]`;
      if (!isPlainObject(rawStep)) throw new BatchValidationError(`${stepLabel} 必须是对象。`);
      if (rawStep.kind === 'command') {
        commandCount++;
        return { kind: 'command' as const, ...validateCommand(rawStep, stepLabel) };
      }
      if (rawStep.kind === 'parallel') {
        if (typeof rawStep.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(rawStep.id)) {
          throw new BatchValidationError(`${stepLabel}.id 无效。`);
        }
        if (rawStep.name !== undefined && (typeof rawStep.name !== 'string' || rawStep.name.length > 120)) {
          throw new BatchValidationError(`${stepLabel}.name 无效。`);
        }
        if (!Array.isArray(rawStep.steps) || rawStep.steps.length === 0 || rawStep.steps.length > BATCH_MAX_COMMANDS_PER_HOST) {
          throw new BatchValidationError(`${stepLabel}.steps 无效。`);
        }
        const children = rawStep.steps.map((child, childIndex) => {
          commandCount++;
          return validateCommand(child, `${stepLabel}.steps[${childIndex}]`);
        });
        return {
          kind: 'parallel' as const, id: rawStep.id,
          ...(typeof rawStep.name === 'string' && rawStep.name ? { name: rawStep.name } : {}),
          steps: children,
        };
      }
      throw new BatchValidationError(`${stepLabel}.kind 无效。`);
    });
    if (commandCount > BATCH_MAX_COMMANDS_PER_HOST) {
      throw new BatchValidationError(`${label} 的命令数超过 ${BATCH_MAX_COMMANDS_PER_HOST}。`);
    }
    const skipped = Array.isArray(rawHost.skipped)
      ? rawHost.skipped.map((item) => {
        if (!isPlainObject(item) || typeof item.id !== 'string') throw new BatchValidationError(`${label}.skipped 无效。`);
        return {
          id: item.id,
          ...(typeof item.name === 'string' ? { name: item.name } : {}),
          ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
        };
      })
      : [];
    return {
      hostId: rawHost.hostId, name: rawHost.name,
      config: config as unknown as BatchHostPlan['config'],
      steps, skipped,
    };
  });
  return { jobId, concurrency, timeoutMs, taskTimeoutMs, maxOutputBytes, hosts };
}

interface Semaphore {
  acquire(): Promise<void>;
  release(): void;
}

function createSemaphore(limit: number): Semaphore {
  let active = 0;
  const waiters: Array<() => void> = [];
  return {
    acquire() {
      if (active < limit) {
        active++;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => { waiters.push(resolve); });
    },
    release() {
      active = Math.max(0, active - 1);
      const next = waiters.shift();
      if (next) {
        active++;
        next();
      }
    },
  };
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (!text) return { text: '', truncated: false };
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return { text, truncated: false };
  let bytes = 0;
  let result = '';
  for (const char of text) {
    const size = encoder.encode(char).length;
    if (bytes + size > maxBytes) break;
    result += char;
    bytes += size;
  }
  return { text: result, truncated: true };
}

function normalizeExecution(
  execution: BatchCommandExecution,
  maxOutputBytes: number,
  timedOut: boolean,
): BatchCommandExecution {
  const rawStdout = typeof execution.stdout === 'string' ? execution.stdout : '';
  const rawStderr = typeof execution.stderr === 'string' ? execution.stderr : '';
  const stdoutCut = truncateUtf8(rawStdout, maxOutputBytes);
  const remaining = Math.max(0, maxOutputBytes - new TextEncoder().encode(stdoutCut.text).length);
  const stderrCut = truncateUtf8(rawStderr, remaining);
  const truncated = execution.truncated === true || stdoutCut.truncated || stderrCut.truncated;
  return {
    stdout: stdoutCut.text,
    stderr: stderrCut.text,
    exitCode: typeof execution.exitCode === 'number' && Number.isInteger(execution.exitCode) ? execution.exitCode : null,
    signal: typeof execution.signal === 'string' ? execution.signal : null,
    durationMs: Number.isFinite(execution.durationMs) ? Math.max(0, Math.round(execution.durationMs)) : 0,
    truncated,
    ...(timedOut || execution.timedOut ? { timedOut: true } : {}),
    ...(typeof execution.error === 'string' && execution.error ? { error: execution.error.slice(0, 512) } : {}),
  };
}

function timedOutExecution(startedAt: number, error = 'Command timed out'): BatchCommandExecution {
  return {
    stdout: '', stderr: '', exitCode: null, signal: null,
    durationMs: Math.max(0, Date.now() - startedAt), truncated: false, timedOut: true, error,
  };
}

function toCommandStepResult(command: BatchExecCommand, execution: BatchCommandExecution): BatchStepResult {
  const ok = !execution.timedOut && !execution.error && execution.exitCode === 0;
  return {
    id: command.id,
    ...(command.name ? { name: command.name } : {}),
    kind: 'command',
    command: command.command,
    dangerous: command.dangerous,
    ok,
    exitCode: execution.exitCode,
    signal: execution.signal,
    stdout: execution.stdout,
    stderr: execution.stderr,
    durationMs: execution.durationMs,
    ...(execution.timedOut ? { timedOut: true } : {}),
    ...(execution.truncated ? { truncated: true } : {}),
    ...(execution.error ? { error: execution.error } : {}),
  };
}

/** 在单个 DO 内执行批量计划；并发受 concurrency 限制，总超时与单命令超时均返回结构化结果。 */
export async function runBatchExec(request: BatchExecRequest, runner: BatchRunner): Promise<BatchExecResponse> {
  const startedAt = Date.now();
  const concurrency = Math.min(BATCH_MAX_CONCURRENCY, Math.max(1, Math.floor(request.concurrency || BATCH_DEFAULT_CONCURRENCY)));
  const totalTimeoutMs = Math.max(1, Math.floor(request.timeoutMs || BATCH_DEFAULT_TOTAL_TIMEOUT_MS));
  const taskTimeoutMs = Math.max(1, Math.floor(request.taskTimeoutMs || BATCH_DEFAULT_TASK_TIMEOUT_MS));
  const maxOutputBytes = Math.max(1, Math.floor(request.maxOutputBytes || BATCH_DEFAULT_MAX_OUTPUT_BYTES));
  const deadline = startedAt + totalTimeoutMs;
  const totalController = new AbortController();
  let totalTimedOut = false;
  const totalTimer = setTimeout(() => {
    totalTimedOut = true;
    totalController.abort();
  }, totalTimeoutMs);
  const semaphore = createSemaphore(concurrency);

  const runCommand = async (host: BatchHostPlan, command: BatchExecCommand): Promise<BatchCommandExecution> => {
    await semaphore.acquire();
    try {
      if (totalTimedOut || Date.now() >= deadline) {
        return timedOutExecution(Date.now(), 'Batch timeout exceeded');
      }
      const remaining = Math.max(1, deadline - Date.now());
      const effectiveTimeout = Math.max(1, Math.min(taskTimeoutMs, remaining));
      const controller = new AbortController();
      const onTotalAbort = (): void => controller.abort();
      totalController.signal.addEventListener('abort', onTotalAbort, { once: true });
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const started = Date.now();
      const runnerPromise = Promise.resolve()
        .then(() => runner.execute(host, command, {
          timeoutMs: effectiveTimeout, maxOutputBytes, signal: controller.signal,
        }))
        .catch((error: unknown): BatchCommandExecution => ({
          stdout: '', stderr: '', exitCode: null, signal: null,
          durationMs: Date.now() - started, truncated: false,
          error: error instanceof Error ? error.message : String(error),
        }));
      const timeoutPromise = new Promise<BatchCommandExecution>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          // 单命令超时由总超时截断时，与总超时定时器存在先后竞争；按截止时间补齐标记，
          // 避免批次结果在总超时边界上随机缺失 timedOut。
          if (Date.now() >= deadline) totalTimedOut = true;
          controller.abort();
          resolve({
            stdout: '', stderr: '', exitCode: null, signal: null,
            durationMs: Date.now() - started, truncated: false, timedOut: true, error: 'Command timed out',
          });
        }, effectiveTimeout);
      });
      try {
        const outcome = await Promise.race([runnerPromise, timeoutPromise]);
        if (timedOut && effectiveTimeout < taskTimeoutMs) totalTimedOut = true;
        // 超时后执行器可能稍晚才结束；吞掉迟到的拒绝，避免未处理 Promise 拒绝。
        void runnerPromise.catch(() => undefined);
        return normalizeExecution(outcome, maxOutputBytes, timedOut);
      } finally {
        if (timer) clearTimeout(timer);
        totalController.signal.removeEventListener('abort', onTotalAbort);
      }
    } finally {
      semaphore.release();
    }
  };

  const runHost = async (plan: BatchHostPlan): Promise<BatchHostResult> => {
    const hostStartedAt = Date.now();
    const steps: BatchStepResult[] = [];
    const stdoutParts: string[] = [];
    const stderrParts: string[] = [];
    let ok = true;
    let exitCode: number | null = 0;
    let failedExitCode: number | null = null;
    let error: string | undefined;
    let timedOut = false;

    for (const step of plan.steps) {
      if (totalTimedOut || Date.now() >= deadline) {
        const timeoutStep: BatchStepResult = {
          id: step.id,
          ...(step.name ? { name: step.name } : {}),
          kind: step.kind,
          ...(step.kind === 'command' ? { command: step.command, dangerous: step.dangerous } : {}),
          ok: false, exitCode: null, stdout: '', stderr: '', durationMs: 0,
          timedOut: true, error: 'Batch timeout exceeded',
        };
        steps.push(timeoutStep);
        ok = false;
        timedOut = true;
        exitCode = null;
        failedExitCode = null;
        error ??= 'Batch timeout exceeded';
        break;
      }
      if (step.kind === 'command') {
        const execution = await runCommand(plan, step);
        const result = toCommandStepResult(step, execution);
        steps.push(result);
        stdoutParts.push(result.stdout);
        stderrParts.push(result.stderr);
        if (execution.timedOut) timedOut = true;
        if (result.ok) {
          exitCode = result.exitCode ?? 0;
        } else {
          ok = false;
          failedExitCode ??= result.exitCode ?? null;
          error ??= result.error ?? (result.timedOut ? 'Command timed out' : `Command exited with code ${result.exitCode ?? 'null'}`);
          if (!step.continueOnError) break;
        }
      } else {
        const stepStartedAt = Date.now();
        const children = await Promise.all(step.steps.map(async (command) => {
          const execution = await runCommand(plan, command);
          return toCommandStepResult(command, execution);
        }));
        const childrenOk = children.every((child) => child.ok);
        const firstFailure = children.find((child) => !child.ok);
        const lastChild = children[children.length - 1];
        const childStdout = children.map((child) => child.stdout).join('');
        const childStderr = children.map((child) => child.stderr).join('');
        const parallelTimedOut = children.some((child) => child.timedOut === true);
        const parallelResult: BatchStepResult = {
          id: step.id,
          ...(step.name ? { name: step.name } : {}),
          kind: 'parallel',
          ok: childrenOk,
          exitCode: firstFailure ? firstFailure.exitCode ?? null : lastChild?.exitCode ?? 0,
          ...(firstFailure?.signal ? { signal: firstFailure.signal } : {}),
          stdout: childStdout,
          stderr: childStderr,
          durationMs: Date.now() - stepStartedAt,
          ...(parallelTimedOut ? { timedOut: true } : {}),
          ...(children.some((child) => child.truncated) ? { truncated: true } : {}),
          ...(firstFailure?.error ? { error: firstFailure.error } : {}),
          children,
        };
        steps.push(parallelResult);
        stdoutParts.push(parallelResult.stdout);
        stderrParts.push(parallelResult.stderr);
        if (parallelTimedOut) timedOut = true;
        if (childrenOk) {
          exitCode = parallelResult.exitCode ?? 0;
        } else {
          ok = false;
          failedExitCode ??= firstFailure?.exitCode ?? null;
          error ??= firstFailure?.error ?? 'Parallel command failed';
          break;
        }
      }
    }

    if (!ok) exitCode = failedExitCode;
    return {
      hostId: plan.hostId,
      name: plan.name,
      ok,
      exitCode,
      stdout: stdoutParts.join(''),
      stderr: stderrParts.join(''),
      durationMs: Date.now() - hostStartedAt,
      steps,
      skipped: plan.skipped,
      ...(timedOut ? { timedOut: true } : {}),
      ...(error ? { error } : {}),
    };
  };

  try {
    const results = await Promise.all(request.hosts.map(runHost));
    const timedOut = totalTimedOut || Date.now() >= deadline;
    return { results, timedOut, durationMs: Date.now() - startedAt };
  } finally {
    clearTimeout(totalTimer);
  }
}

export function summarizeBatchResults(results: readonly BatchHostResult[]): BatchExecSummary {
  let ok = 0;
  let failed = 0;
  let skipped = 0;
  for (const result of results) {
    if (result.ok) ok++;
    else failed++;
    skipped += result.skipped.length;
  }
  return { total: results.length, ok, failed, skipped };
}
