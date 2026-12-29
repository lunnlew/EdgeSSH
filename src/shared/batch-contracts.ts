/**
 * 批量多主机执行（N-5）的跨层契约：Worker 规划后交给单个 Durable Object 并行执行，
 * DO 仅返回限体积的内存结果；审计等 D1 写入由 Worker 聚合完成。
 */
import type { SSHConnectionConfig } from '../types.ts';

/** 单条待执行命令（参数替换与条件判断已在 Worker 完成）。 */
export interface BatchExecCommand {
  id: string;
  name?: string;
  command: string;
  dangerous: boolean;
  continueOnError?: boolean;
}

/** 顺序步骤为数组中的一项；并行步骤把多条命令放在同一项内并发执行。 */
export type BatchExecPlanStep =
  | ({ kind: 'command' } & BatchExecCommand)
  | { kind: 'parallel'; id: string; name?: string; steps: BatchExecCommand[] };

export interface BatchSkippedStep {
  id: string;
  name?: string;
  reason?: string;
}

export interface BatchHostPlan {
  hostId: string;
  name: string;
  /** 已校验的主机连接配置（含凭据，仅通过 Worker→DO 内部 binding 传输，不写入 D1）。 */
  config: SSHConnectionConfig;
  steps: BatchExecPlanStep[];
  skipped: BatchSkippedStep[];
}

export interface BatchExecRequest {
  jobId: string;
  concurrency: number;
  timeoutMs: number;
  taskTimeoutMs: number;
  maxOutputBytes: number;
  hosts: BatchHostPlan[];
}

export interface BatchCommandExecution {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  truncated: boolean;
  timedOut?: boolean;
  error?: string;
}

export interface BatchStepResult {
  id: string;
  name?: string;
  kind: 'command' | 'parallel';
  command?: string;
  dangerous?: boolean;
  ok: boolean;
  exitCode?: number | null;
  signal?: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut?: boolean;
  truncated?: boolean;
  error?: string;
  children?: BatchStepResult[];
}

export interface BatchHostResult {
  hostId: string;
  name: string;
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  steps: BatchStepResult[];
  skipped: BatchSkippedStep[];
  timedOut?: boolean;
  error?: string;
}

export interface BatchExecResponse {
  results: BatchHostResult[];
  timedOut: boolean;
  durationMs: number;
}

export interface BatchExecSummary {
  total: number;
  ok: number;
  failed: number;
  skipped: number;
}

export interface BatchExecApiResponse extends BatchExecResponse {
  jobId: string;
  summary: BatchExecSummary;
}
