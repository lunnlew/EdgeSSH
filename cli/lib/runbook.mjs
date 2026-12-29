import { usageError } from './errors.mjs';

export const RUNBOOK_MAX_HOSTS = 20;
export const RUNBOOK_MAX_CONCURRENCY = 5;
export const RUNBOOK_DEFAULT_CONCURRENCY = 4;
export const RUNBOOK_MAX_OUTPUT_BYTES = 256 * 1024;
export const RUNBOOK_DEFAULT_OUTPUT_BYTES = 64 * 1024;
export const RUNBOOK_DEFAULT_TIMEOUT_SECONDS = 120;
export const RUNBOOK_DEFAULT_TASK_TIMEOUT_SECONDS = 30;
export const RUNBOOK_MAX_TASK_TIMEOUT_SECONDS = 300;
const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function parseRunbookHosts(values) {
  if (values === undefined) throw usageError('--hosts is required (comma-separated host IDs or names)');
  const entries = Array.isArray(values) ? values : [values];
  const hosts = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') throw usageError('--hosts must be host IDs or names');
    for (const part of entry.split(',')) {
      const selector = part.trim();
      if (!selector) throw usageError('--hosts contains an empty host selector');
      if (selector.length > 255 || /[\u0000-\u001f\u007f]/.test(selector)) throw usageError(`Invalid host selector: ${selector}`);
      if (!hosts.includes(selector)) hosts.push(selector);
    }
  }
  if (hosts.length === 0) throw usageError('--hosts is required (comma-separated host IDs or names)');
  if (hosts.length > RUNBOOK_MAX_HOSTS) throw usageError(`--hosts supports at most ${RUNBOOK_MAX_HOSTS} hosts`);
  return hosts;
}

export function parseRunbookParams(values) {
  if (values === undefined) return {};
  const entries = Array.isArray(values) ? values : [values];
  const params = {};
  let count = 0;
  for (const entry of entries) {
    if (typeof entry !== 'string') throw usageError('--param must use KEY=VALUE');
    const separator = entry.indexOf('=');
    if (separator <= 0) throw usageError('--param must use KEY=VALUE');
    const key = entry.slice(0, separator);
    const value = entry.slice(separator + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key)) throw usageError(`Invalid --param name: ${key}`);
    if (Object.hasOwn(params, key)) throw usageError(`Duplicate --param: ${key}`);
    if (value.includes('\0')) throw usageError(`--param value cannot contain NUL: ${key}`);
    if (Buffer.byteLength(value) > 4096) throw usageError(`--param value exceeds 4096 bytes: ${key}`);
    params[key] = value;
    count += 1;
    if (count > 64) throw usageError('--param supports at most 64 parameters');
  }
  return params;
}

export function parseRunbookInteger(value, label, min, max, fallback) {
  if (value === undefined) return fallback;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) throw usageError(`${label} must be an integer in ${min}..${max}`);
  const parsed = Number(text);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw usageError(`${label} must be an integer in ${min}..${max}`);
  return parsed;
}

/**
 * 构造 POST /api/batch/exec 请求体。
 * selector 为 runbook 名称或 UUID；inlineCommand 对应 --command（与 selector 互斥）。
 */
export function buildRunbookRequest(input) {
  const {
    selector, command, hosts, params, concurrency, timeoutSeconds, taskTimeoutSeconds,
    maxOutputBytes, confirmDangerous,
  } = input;
  if (command !== undefined && selector !== undefined) {
    throw usageError('Use either a runbook name/id or --command, not both');
  }
  if (command === undefined && (typeof selector !== 'string' || !selector.trim())) {
    throw usageError('Provide a runbook name/id or --command');
  }
  if (command !== undefined) {
    if (typeof command !== 'string' || !command.trim()) throw usageError('--command cannot be empty');
    if (command.includes('\0')) throw usageError('--command cannot contain NUL');
    if (Buffer.byteLength(command) > 4096) throw usageError('--command exceeds 4096 bytes');
  }
  const body = {
    hosts,
    concurrency,
    timeoutMs: timeoutSeconds * 1000,
    taskTimeoutMs: taskTimeoutSeconds * 1000,
    maxOutputBytes,
  };
  if (Object.keys(params).length > 0) body.params = params;
  if (confirmDangerous) body.confirmDangerous = true;
  if (command !== undefined) body.command = command;
  else if (HOST_ID_PATTERN.test(selector.trim())) body.runbookId = selector.trim();
  else body.runbookName = selector.trim();
  return body;
}

export function runbookBatchFailed(result) {
  if (!result || typeof result !== 'object') return true;
  if (result.timedOut === true) return true;
  const failed = result.summary?.failed;
  if (typeof failed === 'number') return failed > 0;
  return Array.isArray(result.results) && result.results.some(item => !item?.ok);
}
