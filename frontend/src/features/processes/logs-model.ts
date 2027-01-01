import type {
  ProcessClientMessage,
  ProcessLogEndReason,
  ProcessLogErrorCode,
  ProcessLogSource,
} from '../../../../src/shared/protocol';

export const FRONTEND_LOG_MAX_CHARS = 256 * 1024;
export const FRONTEND_LOG_DEFAULT_LINES = 200;
export const FRONTEND_LOG_MAX_LINES = 2000;

export type LogsStatus = 'idle' | 'starting' | 'streaming' | 'ended' | 'error';

export interface ProcessLogsSessionOptions {
  lines?: number;
  follow?: boolean;
  source?: ProcessLogSource;
  path?: string;
}

export interface ProcessLogsSnapshot {
  status: LogsStatus;
  pid: number | null;
  target: string;
  follow: boolean;
  paused: boolean;
  text: string;
  truncated: boolean;
  errorCode: ProcessLogErrorCode | null;
  errorMessage: string;
  endReason: ProcessLogEndReason | null;
}

export function logErrorText(code: string, language: 'zh-CN' | 'en'): string {
  const zh = language === 'zh-CN';
  switch (code) {
    case 'path_not_allowed': return zh ? '仅允许读取 /var/log/ 下的日志文件。' : 'Only files under /var/log/ are allowed.';
    case 'tool_missing': return zh ? '远端缺少 journalctl 或 tail 工具。' : 'The remote host lacks journalctl or tail.';
    case 'not_found': return zh ? '未找到日志源或进程日志。' : 'Log source was not found.';
    case 'permission_denied': return zh ? '没有权限读取该日志源。' : 'Permission denied reading the log source.';
    case 'limit': return zh ? '已达到日志流上限。' : 'Log stream limit reached.';
    case 'timeout': return zh ? '打开日志流超时。' : 'Timed out opening the log stream.';
    case 'invalid_request': return zh ? '日志请求无效，请检查行数或路径。' : 'Invalid log request; check the line count or path.';
    default: return zh ? '读取进程日志失败。' : 'Failed to read the process log.';
  }
}

export function logEndText(reason: string, language: 'zh-CN' | 'en'): string {
  const zh = language === 'zh-CN';
  switch (reason) {
    case 'complete': return zh ? '日志读取完成。' : 'Log read complete.';
    case 'stopped': return zh ? '已停止日志跟随。' : 'Log following stopped.';
    case 'closed': return zh ? '远端日志流已结束。' : 'The remote log stream ended.';
    case 'limit': return zh ? '达到上限，日志流已停止。' : 'Limit reached; the log stream stopped.';
    default: return zh ? '日志流已结束。' : 'The log stream ended.';
  }
}

export function buildLogsRequestMessage(
  requestId: string,
  pid: number,
  options: ProcessLogsSessionOptions = {},
): ProcessClientMessage {
  const lines = clampLines(options.lines);
  const source: ProcessLogSource = options.source ?? 'auto';
  const message: ProcessClientMessage = {
    type: 'process_logs',
    requestId,
    pid,
    lines,
    follow: options.follow ?? true,
    source,
  };
  if (source === 'file' || (options.path && options.path.trim())) {
    (message as Extract<ProcessClientMessage, { type: 'process_logs' }>).path = options.path?.trim() ?? '';
  }
  return message;
}

export function clampLines(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return FRONTEND_LOG_DEFAULT_LINES;
  return Math.min(FRONTEND_LOG_MAX_LINES, Math.max(1, Math.trunc(value)));
}

function trimToMaxChars(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(text.length - maxChars), truncated: true };
}

/**
 * 进程日志面板状态机：处理服务端日志消息、暂停/继续、清空与停止；不依赖 DOM，便于单测。
 * 前端缓冲区有独立上限，避免异常大流占满页面内存。
 */
export class ProcessLogsSession {
  private status: LogsStatus = 'idle';
  private requestId: string | null = null;
  private pid: number | null = null;
  private target = '';
  private follow = true;
  private paused = false;
  private text = '';
  private pending = '';
  private truncated = false;
  private errorCode: ProcessLogErrorCode | null = null;
  private errorMessage = '';
  private endReason: ProcessLogEndReason | null = null;
  private readonly maxChars: number;
  private readonly newRequestId: () => string;

  constructor(options: { maxChars?: number; newRequestId?: () => string } = {}) {
    this.maxChars = options.maxChars ?? FRONTEND_LOG_MAX_CHARS;
    this.newRequestId = options.newRequestId ?? (() => (
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `logs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    ));
  }

  snapshot(): ProcessLogsSnapshot {
    return {
      status: this.status,
      pid: this.pid,
      target: this.target,
      follow: this.follow,
      paused: this.paused,
      text: this.text,
      truncated: this.truncated,
      errorCode: this.errorCode,
      errorMessage: this.errorMessage,
      endReason: this.endReason,
    };
  }

  requestIdValue(): string | null { return this.requestId; }
  isPaused(): boolean { return this.paused; }

  begin(pid: number, options: ProcessLogsSessionOptions = {}): ProcessClientMessage {
    const requestId = this.newRequestId();
    this.requestId = requestId;
    this.pid = pid;
    this.follow = options.follow ?? true;
    this.target = options.source === 'file' ? options.path?.trim() ?? '' : '';
    this.paused = false;
    this.text = '';
    this.pending = '';
    this.truncated = false;
    this.errorCode = null;
    this.errorMessage = '';
    this.endReason = null;
    this.status = 'starting';
    return buildLogsRequestMessage(requestId, pid, { ...options, follow: this.follow });
  }

  handleMessage(value: Record<string, unknown>): boolean {
    const type = value.type;
    if (type === 'process_logs_start') {
      if (this.requestId && value.requestId !== this.requestId) return false;
      this.status = 'streaming';
      this.target = typeof value.target === 'string' ? value.target : this.target;
      this.follow = value.follow === true;
      return true;
    }
    if (type === 'process_logs_chunk') {
      if (!this.requestId || value.requestId !== this.requestId) return false;
      const data = typeof value.data === 'string' ? value.data : '';
      if (value.truncated === true) this.truncated = true;
      this.append(data);
      return true;
    }
    if (type === 'process_logs_end') {
      if (!this.requestId || value.requestId !== this.requestId) return false;
      this.status = 'ended';
      this.endReason = typeof value.reason === 'string' ? value.reason as ProcessLogEndReason : 'complete';
      this.flushPending();
      this.requestId = null;
      return true;
    }
    if (type === 'process_logs_error') {
      const requestId = typeof value.requestId === 'string' ? value.requestId : '';
      if (this.requestId && requestId && requestId !== this.requestId) return false;
      this.status = 'error';
      this.errorCode = typeof value.code === 'string' ? value.code as ProcessLogErrorCode : 'internal';
      this.errorMessage = typeof value.message === 'string' ? value.message : '';
      this.flushPending();
      this.requestId = null;
      return true;
    }
    return false;
  }

  pause(): void { this.paused = true; }

  resume(): void {
    this.paused = false;
    this.flushPending();
  }

  clear(): void {
    this.text = '';
    this.pending = '';
    this.truncated = false;
  }

  stop(): ProcessClientMessage | null {
    const requestId = this.requestId;
    if (!requestId) return null;
    this.requestId = null;
    if (this.status === 'starting' || this.status === 'streaming') this.status = 'ended';
    this.endReason = 'stopped';
    this.flushPending();
    return { type: 'process_logs_stop', requestId };
  }

  reset(): void {
    this.requestId = null;
    this.pid = null;
    this.target = '';
    this.follow = true;
    this.paused = false;
    this.text = '';
    this.pending = '';
    this.truncated = false;
    this.errorCode = null;
    this.errorMessage = '';
    this.endReason = null;
    this.status = 'idle';
  }

  private append(data: string): void {
    if (!data) return;
    if (this.paused) {
      const trimmed = trimToMaxChars(this.pending + data, this.maxChars);
      this.pending = trimmed.text;
      if (trimmed.truncated) this.truncated = true;
      return;
    }
    const trimmed = trimToMaxChars(this.text + data, this.maxChars);
    this.text = trimmed.text;
    if (trimmed.truncated) this.truncated = true;
  }

  private flushPending(): void {
    if (!this.pending) return;
    const trimmed = trimToMaxChars(this.text + this.pending, this.maxChars);
    this.text = trimmed.text;
    if (trimmed.truncated) this.truncated = true;
    this.pending = '';
  }
}
