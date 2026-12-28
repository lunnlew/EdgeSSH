export const MAX_EXEC_COMMAND_BYTES = 4096;
export const MAX_EXEC_ENV_ENTRIES = 32;
export const MAX_EXEC_ENV_VALUE_BYTES = 4096;
export const MAX_EXEC_ENV_BYTES = 8192;
const EXEC_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED_EXEC_ENV_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidExecEnvName(name: string): boolean {
  return EXEC_ENV_NAME_PATTERN.test(name) && !RESERVED_EXEC_ENV_NAMES.has(name);
}
export const DEFAULT_EXEC_OUTPUT_BYTES = 16 * 1024 * 1024;
export const MAX_EXEC_OUTPUT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_EXEC_STDIN_BYTES = 16 * 1024 * 1024;
export const MAX_EXEC_STDIN_BYTES = 64 * 1024 * 1024;

/** 用于错误消息的可读字节上限；整 MiB 显示为 MiB，其余显示原始字节数。 */
export function formatExecByteLimit(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return Number.isInteger(mib) ? `${mib} MiB` : `${bytes} bytes`;
}
