/**
 * 无头批量 exec 执行器：复用 ConnectionPipeline 建立 SSH 连接与现有 exec 通道，
 * 通过 SSHSessionHooks 收集输出/退出状态，不创建 WebSocket，也不写 D1。
 */
import type { BatchCommandContext, BatchRunner } from './batch-exec.ts';
import type { BatchCommandExecution, BatchExecCommand, BatchHostPlan } from '../shared/batch-contracts.ts';
import type { ConnectionPipeline } from './connection-pipeline.ts';
import type { SSHSession } from './session.ts';
import type { SSHConnectionConfig, SSHSessionHooks } from '../types.ts';

function concatChunks(chunks: readonly Uint8Array[]): string {
  if (chunks.length === 0) return '';
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(merged);
}

export class HeadlessBatchRunner implements BatchRunner {
  private readonly pipeline: ConnectionPipeline;
  private readonly accountId: string;

  constructor(pipeline: ConnectionPipeline, accountId: string) {
    this.pipeline = pipeline;
    this.accountId = accountId;
  }

  async execute(host: BatchHostPlan, command: BatchExecCommand, context: BatchCommandContext): Promise<BatchCommandExecution> {
    const startedAt = Date.now();
    const stdoutChunks: Uint8Array[] = [];
    const stderrChunks: Uint8Array[] = [];
    let truncated = false;
    let exitCode: number | null = null;
    let signalName: string | null = null;
    let resultReceived = false;
    let closed = false;
    let closeReason: string | undefined;
    let session: SSHSession | undefined;
    let timedOut = false;
    let failure: string | undefined;
    let settleDone!: () => void;
    const done = new Promise<void>((resolve) => { settleDone = resolve; });

    const abortSession = (): void => {
      timedOut = true;
      try { session?.close(true, 1000, 'batch_timeout'); } catch { /* already closed */ }
    };
    const onAbort = (): void => { abortSession(); settleDone(); };
    if (context.signal.aborted) onAbort();
    else context.signal.addEventListener('abort', onAbort, { once: true });

    const timeoutMs = Math.max(1, Math.floor(context.timeoutMs));
    const timeoutPromise = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        abortSession();
        settleDone();
        resolve();
      }, timeoutMs);
      // 清理时取消定时器，避免已完成的命令挂起事件循环。
      void done.then(() => clearTimeout(timer));
    });

    const { stdin: _stdin, timeoutMs: _timeoutMs, mode: _mode, command: _command, ...base } = host.config;
    const config: SSHConnectionConfig = {
      ...base,
      type: 'connect',
      cols: host.config.cols ?? 120,
      rows: host.config.rows ?? 40,
      term: host.config.term ?? 'xterm-256color',
      mode: 'exec',
      command: command.command,
      maxOutputBytes: context.maxOutputBytes,
    };
    const hooks: SSHSessionHooks = {
      label: 'target',
      execOutput: (chunk, stderr) => {
        // 通道缓冲区可能复用底层载荷，复制一份再累积。
        (stderr ? stderrChunks : stdoutChunks).push(chunk.slice());
      },
      execOutputOverflow: () => { truncated = true; },
      execReady: () => undefined,
      execResult: (result) => {
        exitCode = result.exitCode;
        signalName = result.signal;
        resultReceived = true;
      },
      autoAckExecOutput: true,
      onClose: (info) => {
        closed = true;
        closeReason = info.reason;
        settleDone();
      },
    };

    try {
      if (!context.signal.aborted) {
        const ssh = await this.pipeline.establishHeadless(config, this.accountId, hooks, {
          hostId: host.hostId,
          signal: context.signal,
        });
        session = ssh;
        if (context.signal.aborted) {
          abortSession();
        } else {
          // 先等 exec 请求成功（ready），再等通道关闭（done）或超时。
          await Promise.race([ssh.ready, done, timeoutPromise]);
          if (!closed) await Promise.race([done, timeoutPromise]);
        }
      }
    } catch (error) {
      if (context.signal.aborted || timedOut) {
        timedOut = true;
      } else {
        failure = error instanceof Error ? error.message : String(error);
      }
    } finally {
      context.signal.removeEventListener('abort', onAbort);
      if (session && !closed) {
        try { session.close(true); } catch { /* already closed */ }
      }
    }

    if (timedOut) {
      failure = 'Command timed out';
    } else if (!failure && !resultReceived) {
      failure = closeReason && closeReason !== 'session_closed'
        ? `SSH session closed (${closeReason})`
        : 'SSH session closed before command completed';
    }
    return {
      stdout: concatChunks(stdoutChunks),
      stderr: concatChunks(stderrChunks),
      exitCode,
      signal: signalName,
      durationMs: Date.now() - startedAt,
      truncated,
      ...(timedOut ? { timedOut: true } : {}),
      ...(failure ? { error: failure.slice(0, 512) } : {}),
    };
  }
}
