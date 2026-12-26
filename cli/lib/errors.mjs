export const ERROR_KINDS = new Set(['usage', 'auth', 'remote', 'transfer']);
export const ERROR_EXIT_CODES = Object.freeze({ usage: 2, auth: 3, remote: 4, transfer: 5 });

export class CliError extends Error {
  constructor(kind, message, options) {
    if (!ERROR_KINDS.has(kind)) throw new TypeError(`Unknown CLI error kind: ${kind}`);
    super(message, options);
    this.name = 'CliError';
    this.kind = kind;
  }
}

export function cliError(kind, message, details = {}) {
  if (!ERROR_KINDS.has(kind)) throw new TypeError(`Unknown CLI error kind: ${kind}`);
  return Object.assign(new CliError(kind, message), details);
}

export function usageError(message) {
  return new CliError('usage', message);
}

export function hasErrorKind(error) {
  return Boolean(error && typeof error === 'object' && ERROR_KINDS.has(error.kind));
}

/** 保留已分类的错误；未分类的错误（包括非 Error 值）补上默认分类。 */
export function withErrorKind(error, kind) {
  if (!ERROR_KINDS.has(kind)) throw new TypeError(`Unknown CLI error kind: ${kind}`);
  if (hasErrorKind(error)) return error;
  if (error instanceof Error) {
    error.kind = kind;
    return error;
  }
  return new CliError(kind, String(error));
}

export function exitCodeForKind(kind) {
  return ERROR_EXIT_CODES[kind] ?? ERROR_EXIT_CODES.remote;
}

/**
 * 命令行级错误分类：传输命令里的本地/远端 SFTP/重试耗尽错误归为 transfer，
 * 但认证、用法和服务端 API 错误保留原分类；export/import 的本地输入错误归为 usage。
 */
export function commandErrorKind(error, command) {
  const transferCommand = command === 'get' || command === 'put';
  if (hasErrorKind(error)) {
    if (transferCommand && error.kind === 'remote' && (error.sftp === true || error.retryable === true)) return 'transfer';
    return error.kind;
  }
  if (transferCommand) return 'transfer';
  if (command === 'export' || command === 'import') return 'usage';
  return 'remote';
}
