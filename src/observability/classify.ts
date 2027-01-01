/**
 * 错误与关闭原因分类：只根据错误类型/名称和内部固定文案映射为受控枚举，
 * 绝不把原始错误消息（可能包含主机地址、远端描述或用户输入）写入日志。
 */

export interface ErrorClassification {
  errorKind: string;
  errorCode: string;
  retryable: boolean;
}

export interface WorkerErrorClassification extends ErrorClassification {
  statusCode: number;
}

function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

function nameOf(error: unknown): string {
  if (error && typeof error === 'object' && 'name' in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return '';
}

/** SSH 握手/会话失败的阶段标签（不包含目标地址）。 */
export function sshFailureStage(phase: string | undefined, event?: string): string {
  if (event === 'keepalive_timeout') return 'keepalive';
  if (event === 'session_timeout') return 'session';
  switch (phase) {
    case 'version': return 'version_exchange';
    case 'kex': return 'kex';
    case 'host-confirm': return 'host_key';
    case 'auth': return 'auth';
    case 'authenticated': return 'session';
    case 'closed': return 'closed';
    default: return 'connect';
  }
}

export function classifySshError(error: unknown, phase: string | undefined, event?: string): ErrorClassification {
  const message = messageOf(error);
  const name = nameOf(error);
  if (event === 'keepalive_timeout') return { errorKind: 'timeout', errorCode: 'keepalive_timeout', retryable: true };
  if (event === 'session_timeout') return { errorKind: 'timeout', errorCode: 'session_timeout', retryable: true };
  if (/keychain|密钥链|密钥不存在/i.test(message)) {
    return { errorKind: 'keychain', errorCode: 'keychain_unavailable', retryable: name !== 'SSHAuthDefectError' };
  }
  if (name === 'SSHAuthDefectError') {
    if (/host key|host certificate|主机密钥/i.test(message)) {
      const errorCode = /changed/i.test(message)
        ? 'host_key_changed'
        : /signature/i.test(message) ? 'host_key_signature' : 'host_key_rejected';
      return { errorKind: 'host_key', errorCode, retryable: false };
    }
    return { errorKind: 'auth', errorCode: 'auth_failed', retryable: false };
  }
  if (name === 'SSHKeyExchangeError') return { errorKind: 'kex', errorCode: 'kex_failed', retryable: false };
  if (/cancelled/i.test(message)) return { errorKind: 'cancelled', errorCode: 'connect_cancelled', retryable: true };
  if (/timed out|timeout/i.test(message)) {
    return { errorKind: 'timeout', errorCode: /tcp|connect/i.test(message) ? 'connect_timeout' : 'timeout', retryable: true };
  }
  if (/port 25/i.test(message)) return { errorKind: 'policy', errorCode: 'port_blocked', retryable: false };
  if (/private and reserved|resolves to a private|reserved ssh target|public address|private internal target|nested jump|jump host|too many jump|mesh/i.test(message)) {
    return { errorKind: 'policy', errorCode: 'target_not_allowed', retryable: false };
  }
  if (/did not resolve|too many addresses/i.test(message)) return { errorKind: 'network', errorCode: 'dns_failed', retryable: true };
  if (/no verified target|enotfound|econnrefused|econnreset|network|socket|dns/i.test(message)) {
    return { errorKind: 'network', errorCode: 'connect_failed', retryable: true };
  }
  if (phase === 'kex' || phase === 'host-confirm') {
    return phase === 'kex'
      ? { errorKind: 'kex', errorCode: 'kex_failed', retryable: true }
      : { errorKind: 'host_key', errorCode: 'host_key_failed', retryable: true };
  }
  if (phase === 'version') return { errorKind: 'version', errorCode: 'version_exchange_failed', retryable: true };
  if (phase === 'auth') return { errorKind: 'auth', errorCode: 'auth_failed', retryable: false };
  if (/invalid|malformed|unsupported|unexpected|unknown/i.test(message)) {
    return { errorKind: 'protocol', errorCode: 'protocol_error', retryable: false };
  }
  return { errorKind: 'network', errorCode: 'connection_failed', retryable: true };
}

const SFTP_OPERATIONS = new Set([
  'list', 'read_text', 'download', 'upload', 'upload_start', 'upload_end', 'upload_cancel',
  'delete', 'rmdir', 'rmtree', 'mkdir', 'mkdirp', 'rename', 'chmod', 'chown', 'extract', 'init', 'close',
  'raw', 'raw_init', 'protocol', 'download_cancel',
  'search', 'search_cancel', 'readlink', 'symlink',
]);

export function normalizeSftpOperation(operation: unknown): string {
  if (typeof operation !== 'string') return 'protocol';
  return SFTP_OPERATIONS.has(operation) ? operation : 'other';
}

export function classifySftpMessage(message: string): ErrorClassification {
  const status = /failed with status (\d+)/i.exec(message);
  if (status) {
    const code = Number(status[1]);
    return { errorKind: 'sftp_status', errorCode: `status_${Number.isInteger(code) && code >= 0 && code <= 255 ? code : 4}`, retryable: code === 6 || code === 7 };
  }
  if (/timed out|timeout/i.test(message)) return { errorKind: 'timeout', errorCode: 'sftp_timeout', retryable: true };
  if (/conflict|changed since/i.test(message)) return { errorKind: 'conflict', errorCode: 'file_changed', retryable: false };
  if (/not initialized|not ready|unavailable|not attached|is closing/i.test(message)) {
    return { errorKind: 'state', errorCode: 'not_ready', retryable: true };
  }
  if (/limit exceeded|too large|too many/i.test(message)) return { errorKind: 'limit', errorCode: 'limit_exceeded', retryable: false };
  if (/rejected/i.test(message)) return { errorKind: 'rejected', errorCode: 'channel_rejected', retryable: false };
  if (/exceeds the receive window/i.test(message)) return { errorKind: 'protocol', errorCode: 'window_violation', retryable: false };
  if (/invalid|unsupported|malformed|exceeds|unknown/i.test(message)) return { errorKind: 'protocol', errorCode: 'protocol_error', retryable: false };
  return { errorKind: 'sftp', errorCode: 'operation_failed', retryable: true };
}

export function classifySftpError(error: unknown): ErrorClassification {
  const name = nameOf(error);
  if (name === 'SFTPStatusError') {
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    const numeric = typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255 ? code : 4;
    return { errorKind: 'sftp_status', errorCode: `status_${numeric}`, retryable: numeric === 6 || numeric === 7 };
  }
  if (name === 'SFTPTimeoutError') return { errorKind: 'timeout', errorCode: 'sftp_timeout', retryable: true };
  if (name === 'SFTPProtocolError') return { errorKind: 'protocol', errorCode: 'protocol_error', retryable: false };
  if (name === 'SFTPConflictError') return { errorKind: 'conflict', errorCode: 'file_changed', retryable: false };
  return classifySftpMessage(messageOf(error));
}

export function classifyForwardError(error: unknown): ErrorClassification {
  const message = messageOf(error);
  if (/timed out|timeout/i.test(message)) return { errorKind: 'timeout', errorCode: 'forward_timeout', retryable: true };
  if (/rejected/i.test(message)) return { errorKind: 'rejected', errorCode: 'forward_rejected', retryable: true };
  if (/window/i.test(message)) return { errorKind: 'protocol', errorCode: 'window_violation', retryable: false };
  if (/too many/i.test(message)) return { errorKind: 'limit', errorCode: 'channel_limit', retryable: false };
  if (/websocket is closed/i.test(message)) return { errorKind: 'client', errorCode: 'websocket_closed', retryable: false };
  if (/not ready/i.test(message)) return { errorKind: 'state', errorCode: 'not_ready', retryable: true };
  if (/already active|invalid/i.test(message)) return { errorKind: 'protocol', errorCode: 'protocol_error', retryable: false };
  if (/closed/i.test(message)) return { errorKind: 'closed', errorCode: 'channel_closed', retryable: true };
  return { errorKind: 'network', errorCode: 'forward_failed', retryable: true };
}

export function classifyWorkerError(error: unknown): WorkerErrorClassification {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) {
      if (status === 401) return { errorKind: 'auth', errorCode: 'unauthorized', retryable: false, statusCode: status };
      if (status === 403) return { errorKind: 'auth', errorCode: 'forbidden', retryable: false, statusCode: status };
      if (status === 429) return { errorKind: 'rate_limit', errorCode: 'rate_limited', retryable: true, statusCode: status };
      if (status >= 500) return { errorKind: 'dependency', errorCode: `http_${status}`, retryable: true, statusCode: status };
      return { errorKind: 'client', errorCode: `http_${status}`, retryable: false, statusCode: status };
    }
  }
  return { errorKind: 'internal', errorCode: 'unhandled_error', retryable: true, statusCode: 500 };
}

/** WebSocket close code 归一化（不记录对端 reason 文本）。 */
export function classifyWebSocketClose(code: number | undefined): string {
  if (typeof code !== 'number' || !Number.isFinite(code)) return 'unknown';
  switch (code) {
    case 1000: return 'normal';
    case 1001: return 'going_away';
    case 1006: return 'abnormal';
    case 1008: return 'policy_violation';
    case 1011: return 'server_error';
    case 1012: return 'service_restart';
    case 4001: return 'auth_defect';
    default: return 'other';
  }
}
