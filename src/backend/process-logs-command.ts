import type { ProcessLogErrorCode, ProcessLogSource } from '../shared/protocol';

export const DEFAULT_LOG_LINES = 200;
export const MAX_LOG_LINES = 2000;
export const MAX_LOG_PATH_LENGTH = 512;
export const MAX_LOG_REQUEST_ID_LENGTH = 64;
export const LOG_DIRECTORY = '/var/log/';

/** 单个日志流的上限：每块字符数、总速率、总字节与最长时长，防止日志刷屏与资源滥用。 */
export const MAX_LOG_CHUNK_CHARS = 4096;
export const MAX_LOG_TOTAL_BYTES = 1024 * 1024;
export const LOG_RATE_BYTES_PER_SECOND = 64 * 1024;
export const MAX_LOG_DURATION_MS = 10 * 60_000;
export const MAX_LOG_STREAMS = 4;
export const MAX_LOG_STDERR_BYTES = 2048;
export const LOG_ERROR_MARKER = '__EDGESSH_LOG_ERR__:';

export class ProcessLogsError extends Error {
  readonly code: ProcessLogErrorCode;
  readonly requestId?: string;

  constructor(code: ProcessLogErrorCode, message: string, requestId?: string) {
    super(message);
    this.name = 'ProcessLogsError';
    this.code = code;
    this.requestId = requestId;
  }
}

export interface ValidatedProcessLogsRequest {
  requestId: string;
  pid: number;
  lines: number;
  follow: boolean;
  source: ProcessLogSource;
  path?: string;
}

export function validateRequestId(value: unknown, requestId?: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_LOG_REQUEST_ID_LENGTH
    || !/^[A-Za-z0-9._:-]+$/.test(value)) {
    throw new ProcessLogsError('invalid_request', 'Invalid process-logs request: requestId is missing or too long', requestId);
  }
  return value;
}

export function validateLogPid(value: unknown, requestId?: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new ProcessLogsError('invalid_request', 'Invalid process-logs request: PID out of range', requestId);
  }
  return value;
}

export function validateLogLines(value: unknown, requestId?: string): number {
  if (value === undefined || value === null) return DEFAULT_LOG_LINES;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_LOG_LINES) {
    throw new ProcessLogsError('invalid_request', `Invalid process-logs request: lines must be 1-${MAX_LOG_LINES}`, requestId);
  }
  return value;
}

export function validateLogSource(value: unknown, requestId?: string): ProcessLogSource {
  if (value === undefined || value === null) return 'auto';
  if (value !== 'auto' && value !== 'journal' && value !== 'file') {
    throw new ProcessLogsError('invalid_request', 'Invalid process-logs request: source must be auto, journal or file', requestId);
  }
  return value;
}

/**
 * 文件日志路径白名单：仅允许 `/var/log/` 下的普通字符路径，拒绝 `..`、`.`、控制字符与 shell
 * 元字符，确保路径可以安全嵌入受限命令（命令内仍会做 readlink 规范化二次校验防符号链接逃逸）。
 */
export function validateLogPath(value: unknown, requestId?: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_LOG_PATH_LENGTH) {
    throw new ProcessLogsError('invalid_request', 'Invalid process-logs request: path is missing or too long', requestId);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new ProcessLogsError('path_not_allowed', 'Log path contains control characters', requestId);
  }
  if (!value.startsWith(LOG_DIRECTORY) || value.length <= LOG_DIRECTORY.length) {
    throw new ProcessLogsError('path_not_allowed', 'Log path must be inside /var/log/', requestId);
  }
  const segments = value.slice(1).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new ProcessLogsError('path_not_allowed', 'Log path must not contain traversal segments', requestId);
  }
  if (!/^\/var\/log\/[A-Za-z0-9._/-]+$/.test(value)) {
    throw new ProcessLogsError('path_not_allowed', 'Log path contains unsupported characters', requestId);
  }
  return value;
}

export function validateProcessLogsRequest(value: Record<string, unknown>): ValidatedProcessLogsRequest {
  const requestId = validateRequestId(value.requestId, typeof value.requestId === 'string' ? value.requestId.slice(0, MAX_LOG_REQUEST_ID_LENGTH) : undefined);
  const pid = validateLogPid(value.pid, requestId);
  const lines = validateLogLines(value.lines, requestId);
  const source = validateLogSource(value.source, requestId);
  const follow = value.follow === undefined ? false : value.follow;
  if (typeof follow !== 'boolean') {
    throw new ProcessLogsError('invalid_request', 'Invalid process-logs request: follow must be a boolean', requestId);
  }
  let path: string | undefined;
  if (value.path !== undefined && value.path !== null && value.path !== '') {
    path = validateLogPath(value.path, requestId);
  }
  if (source === 'file' && !path) {
    throw new ProcessLogsError('invalid_request', 'Invalid process-logs request: file source requires path', requestId);
  }
  return { requestId, pid, lines, follow, source, ...(path ? { path } : {}) };
}

export interface ProcessLogsCommand {
  source: 'journal' | 'file';
  target: string;
  command: string;
}

function singleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function journalCommand(pid: number, lines: number, follow: boolean): string {
  const followFlag = follow ? ' -f' : '';
  return `LC_ALL=C journalctl -n ${lines} --no-pager -o short-iso _PID=${pid}${followFlag}`;
}

export function fileCommand(path: string, lines: number, follow: boolean): string {
  // 路径已通过白名单校验，仍使用单引号包裹；readlink -f 解析符号链接后再次断言仍在 /var/log/ 内。
  const quoted = singleQuote(path);
  const followFlag = follow ? '-F' : '-f';
  return `LC_ALL=C sh -c ${singleQuote([
    `p=${quoted}`,
    'r=$(readlink -f -- "$p" 2>/dev/null) || { echo "__EDGESSH_LOG_ERR__:not_found" >&2; exit 125; }',
    'case "$r" in /var/log/*) ;; *) echo "__EDGESSH_LOG_ERR__:path_not_allowed" >&2; exit 126;; esac',
    '[ -f "$r" ] || { echo "__EDGESSH_LOG_ERR__:not_found" >&2; exit 125; }',
    'command -v tail >/dev/null 2>&1 || { echo "__EDGESSH_LOG_ERR__:tool_missing" >&2; exit 127; }',
    `exec tail -n ${lines} ${followFlag} -- "$r"`,
  ].join('; '))}`;
}

export function buildProcessLogsCommand(request: ValidatedProcessLogsRequest): ProcessLogsCommand {
  const journal = journalCommand(request.pid, request.lines, request.follow);
  if (request.source === 'journal') {
    return { source: 'journal', target: `journal:_PID=${request.pid}`, command: journal };
  }
  if (request.source === 'file') {
    const path = request.path!;
    return { source: 'file', target: path, command: fileCommand(path, request.lines, request.follow) };
  }
  if (request.path) {
    // auto：优先 journalctl，缺失时回退到允许的日志文件；两者都不可用返回 tool_missing。
    const file = fileCommand(request.path, request.lines, request.follow);
    const script = [
      'if command -v journalctl >/dev/null 2>&1; then',
      `exec ${journal};`,
      'else',
      file,
      'fi',
    ].join(' ');
    return { source: 'journal', target: `journal:_PID=${request.pid}`, command: script };
  }
  return {
    source: 'journal',
    target: `journal:_PID=${request.pid}`,
    command: `command -v journalctl >/dev/null 2>&1 || { echo "__EDGESSH_LOG_ERR__:tool_missing" >&2; exit 127; }; ${journal}`,
  };
}

/** 把远端 stderr 或退出标记映射为受控错误码；不把原始 stderr 直接回传给前端。 */
export function mapLogErrorCode(stderr: string): ProcessLogErrorCode {
  const text = stderr.toLowerCase();
  if (text.includes(`${LOG_ERROR_MARKER.toLowerCase()}path_not_allowed`)) return 'path_not_allowed';
  if (text.includes(`${LOG_ERROR_MARKER.toLowerCase()}tool_missing`) || text.includes('command not found')) return 'tool_missing';
  if (text.includes(`${LOG_ERROR_MARKER.toLowerCase()}not_found`) || text.includes('no such file') || text.includes('no journal files')) {
    return 'not_found';
  }
  if (text.includes('permission denied') || text.includes('access denied') || text.includes('not allowed')) {
    return 'permission_denied';
  }
  return 'internal';
}

export function logErrorMessage(code: ProcessLogErrorCode): string {
  switch (code) {
    case 'invalid_request': return 'Invalid process log request';
    case 'path_not_allowed': return 'Log path is not allowed';
    case 'tool_missing': return 'Required logging tool is not available on the remote host';
    case 'not_found': return 'Log source was not found';
    case 'permission_denied': return 'Permission denied reading the log source';
    case 'limit': return 'Log stream limit reached';
    case 'timeout': return 'Timed out opening the log stream';
    case 'internal': return 'Failed to read the process log';
  }
}

export interface LogChunk {
  data: string;
  truncated?: boolean;
}

export interface LogFeedResult {
  chunks: LogChunk[];
  /** 总字节上限已触发，调用方应结束流。 */
  exceeded: boolean;
  /** 本轮因速率限制丢弃了数据。 */
  rateLimited: boolean;
}

/**
 * 日志流切分器：流式 UTF-8 解码、按块上限与代理对边界安全切分、速率/总字节限额。
 * 只保留必要状态，不缓存完整日志；调用方可注入时钟便于测试。
 */
export class ProcessLogChunker {
  private readonly decoder = new TextDecoder('utf-8', { fatal: false });
  private totalBytes = 0;
  private windowStart: number;
  private windowBytes = 0;
  private readonly now: () => number;
  private readonly maxTotalBytes: number;
  private readonly rateBytesPerSecond: number;
  private readonly maxChunkChars: number;

  constructor(options: {
    now?: () => number;
    maxTotalBytes?: number;
    rateBytesPerSecond?: number;
    maxChunkChars?: number;
  } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxTotalBytes = options.maxTotalBytes ?? MAX_LOG_TOTAL_BYTES;
    this.rateBytesPerSecond = options.rateBytesPerSecond ?? LOG_RATE_BYTES_PER_SECOND;
    this.maxChunkChars = options.maxChunkChars ?? MAX_LOG_CHUNK_CHARS;
    this.windowStart = this.now();
  }

  get bytes(): number { return this.totalBytes; }

  feed(output: Uint8Array): LogFeedResult {
    return this.append(this.decoder.decode(output, { stream: true }));
  }

  flush(): LogFeedResult {
    return this.append(this.decoder.decode());
  }

  private append(decoded: string): LogFeedResult {
    const chunks: LogChunk[] = [];
    let text = decoded;
    if (!text) return { chunks, exceeded: false, rateLimited: false };
    let exceeded = false;
    let rateLimited = false;
    const remainingTotal = this.maxTotalBytes - this.totalBytes;
    if (remainingTotal <= 0) {
      return { chunks, exceeded: true, rateLimited: false };
    }
    const { text: limited, truncated: totalTruncated } = truncateToBytes(text, remainingTotal);
    if (totalTruncated) {
      exceeded = true;
      text = limited;
    }
    const now = this.now();
    if (now - this.windowStart >= 1000) {
      this.windowStart = now;
      this.windowBytes = 0;
    }
    const rateRemaining = Math.max(0, this.rateBytesPerSecond - this.windowBytes);
    const { text: rateText, truncated: rateTruncated } = truncateToBytes(text, rateRemaining);
    if (rateTruncated) {
      rateLimited = true;
      text = rateText;
    }
    this.windowBytes += byteLength(text);
    if (rateLimited && text.length === 0) {
      chunks.push({ data: '', truncated: true });
    }
    while (text.length > 0) {
      const piece = takeSafePrefix(text, this.maxChunkChars);
      text = text.slice(piece.length);
      this.totalBytes += byteLength(piece);
      chunks.push({ data: piece, ...(rateLimited || totalTruncated ? { truncated: true } : {}) });
    }
    return { chunks, exceeded, rateLimited };
  }
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function truncateToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  if (byteLength(text) <= maxBytes) return { text, truncated: false };
  let used = 0;
  let end = 0;
  for (const char of text) {
    const size = byteLength(char);
    if (used + size > maxBytes) break;
    used += size;
    end += char.length;
  }
  return { text: text.slice(0, end), truncated: true };
}

function takeSafePrefix(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  // 不要把 UTF-16 代理对拆成两个非法字符。
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}
