import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { cliError, hasErrorKind, usageError, withErrorKind } from './errors.mjs';
import { messageError } from './client.mjs';
import { connect, hostByName } from './operations.mjs';
import { saveStreamToFile, writeStreamToStdout } from './transfer.mjs';
import {
  CLI_UUID_PATTERN, formatBytes, formatTime, normalizeUuid, truncateUtf8, validateSelector,
} from './queries.mjs';

/**
 * D5 只读 / 观测命令：
 * - alert-channels list|show|routes：GET /api/alert-channels*、/api/alert-routes（read 令牌），只输出掩码字段；
 * - folder-exports list|show|download：GET /api/folder-exports*（list/show 需 read，download 需 sftp，
 *   流式写入本地 .part 后原子落位，不复用 daemon 整包缓冲）；
 * - processes / logs：复用 POST /api/connect 的 connect 模式会话与 /api/processes 附件 WS，
 *   仅发送 process_start / process_logs / process_logs_stop，不提供 process_kill 等写操作。
 */
export const ALERT_CHANNELS_SUBCOMMANDS = ['list', 'show', 'routes'];
export const FOLDER_EXPORTS_SUBCOMMANDS = ['list', 'show', 'download'];
export const LOG_SOURCES = ['auto', 'journal', 'file'];
export const LOG_DEFAULT_LINES = 200;
export const LOG_MAX_LINES = 2000;
export const LOG_PATH_PREFIX = '/var/log/';
export const LOG_PATH_MAX_LENGTH = 512;
export const PROCESS_COMMAND_MAX_CHARS = 120;
export const PROCESS_MAX_ROWS = 500;

const UUID_PATTERN = CLI_UUID_PATTERN;
const LOG_PATH_PATTERN = /^\/var\/log\/[A-Za-z0-9._/-]+$/;
const FOLDER_EXPORT_STATUSES = new Set(['pending', 'running', 'ready', 'failed', 'cancelled', 'expired']);

export const PROCESS_LOG_ERROR_KINDS = Object.freeze({
  invalid_request: 'usage',
  path_not_allowed: 'usage',
  tool_missing: 'remote',
  not_found: 'remote',
  permission_denied: 'remote',
  limit: 'remote',
  timeout: 'remote',
  internal: 'remote',
});

function validateLocalPath(value) {
  if (typeof value !== 'string' || !value || !value.trim() || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw usageError('Invalid local path: expected 1..4096 characters without control characters');
  }
  return value;
}

function validateLogPath(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw usageError('Invalid --path: expected a file path under /var/log/');
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) throw usageError('Invalid --path: contains control characters');
  if (value.length > LOG_PATH_MAX_LENGTH) throw usageError(`Invalid --path: exceeds ${LOG_PATH_MAX_LENGTH} characters`);
  if (!value.startsWith(LOG_PATH_PREFIX) || value.length <= LOG_PATH_PREFIX.length) {
    throw usageError('Invalid --path: must be inside /var/log/');
  }
  const segments = value.slice(1).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw usageError('Invalid --path: must not contain traversal segments');
  }
  if (!LOG_PATH_PATTERN.test(value)) {
    throw usageError('Invalid --path: only [A-Za-z0-9._/-] characters are allowed under /var/log/');
  }
  return value;
}

export function parseAlertChannelsArgs(args) {
  const entries = Array.isArray(args) ? args : [];
  const [sub, id, ...rest] = entries;
  if (!ALERT_CHANNELS_SUBCOMMANDS.includes(sub)) {
    throw usageError('Usage: edgessh alert-channels list|show <id>|routes');
  }
  if (sub === 'list' || sub === 'routes') {
    if (id !== undefined || rest.length > 0) throw usageError(`Usage: edgessh alert-channels ${sub}`);
    return { sub };
  }
  if (id === undefined || rest.length > 0) throw usageError('Usage: edgessh alert-channels show <id>');
  return { sub, id: normalizeUuid(id, 'alert channel') };
}

export function parseFolderExportsArgs(args, options = {}) {
  const entries = Array.isArray(args) ? args : [];
  const [sub, id, local, ...rest] = entries;
  if (!FOLDER_EXPORTS_SUBCOMMANDS.includes(sub)) {
    throw usageError('Usage: edgessh folder-exports list [--host <selector>]|show <id>|download <id> <local> [--force]');
  }
  if (sub === 'list') {
    if (id !== undefined || rest.length > 0) {
      throw usageError('Usage: edgessh folder-exports list [--host <selector>]');
    }
    if (options.host === undefined) return { sub };
    return { sub, host: validateSelector(options.host, 'host') };
  }
  if (sub === 'show') {
    if (id === undefined || local !== undefined || rest.length > 0) {
      throw usageError('Usage: edgessh folder-exports show <id>');
    }
    return { sub, id: normalizeUuid(id, 'folder export') };
  }
  if (id === undefined || local === undefined || rest.length > 0) {
    throw usageError('Usage: edgessh folder-exports download <id> <local> [--force]');
  }
  return { sub, id: normalizeUuid(id, 'folder export'), local: validateLocalPath(local) };
}

export function parseProcessesArgs(args) {
  const entries = Array.isArray(args) ? args : [];
  if (entries[0] === 'snapshot') {
    if (entries.length !== 2) throw usageError('Usage: edgessh processes [snapshot] <host> [--json] [--watch]');
    return { host: validateSelector(entries[1], 'host') };
  }
  if (entries.length !== 1) throw usageError('Usage: edgessh processes [snapshot] <host> [--json] [--watch]');
  return { host: validateSelector(entries[0], 'host') };
}

export function parseLogsArgs(args, options = {}) {
  const entries = Array.isArray(args) ? args : [];
  if (entries.length !== 2) {
    throw usageError('Usage: edgessh logs <host> <pid> [--lines N] [--follow] [--source auto|journal|file] [--path P] [--json]');
  }
  const host = validateSelector(entries[0], 'host');
  const rawPid = entries[1];
  if (typeof rawPid !== 'string' || !/^\d{1,10}$/.test(rawPid)) {
    throw usageError('Invalid pid: expected an integer in 1..2147483647');
  }
  const pid = Number(rawPid);
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2_147_483_647) {
    throw usageError('Invalid pid: expected an integer in 1..2147483647');
  }
  let lines = LOG_DEFAULT_LINES;
  if (options.lines !== undefined) {
    const text = String(options.lines).trim();
    if (!/^\d+$/.test(text)) throw usageError(`--lines must be an integer in 1..${LOG_MAX_LINES}`);
    const parsed = Number(text);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > LOG_MAX_LINES) {
      throw usageError(`--lines must be an integer in 1..${LOG_MAX_LINES}`);
    }
    lines = parsed;
  }
  let source = 'auto';
  if (options.source !== undefined) {
    const normalized = String(options.source).trim().toLowerCase();
    if (!LOG_SOURCES.includes(normalized)) throw usageError('--source must be one of auto, journal, file');
    source = normalized;
  }
  let path;
  if (options.path !== undefined) path = validateLogPath(options.path);
  if (source === 'file' && path === undefined) throw usageError('--source file requires --path /var/log/...');
  const follow = options.follow === true;
  return { host, pid, lines, follow, source, ...(path === undefined ? {} : { path }) };
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nullableNumber(value) {
  const number = finiteNumber(value);
  return number === undefined ? null : number;
}

function sanitizeAlertChannel(channel) {
  if (!channel || typeof channel !== 'object' || Array.isArray(channel)) {
    throw cliError('remote', 'Invalid alert channel response');
  }
  const events = Array.isArray(channel.events)
    ? channel.events.filter((item) => typeof item === 'string')
    : [];
  const createdAt = finiteNumber(channel.createdAt);
  const updatedAt = finiteNumber(channel.updatedAt);
  const lastTestAt = finiteNumber(channel.lastTestAt);
  return {
    id: typeof channel.id === 'string' ? channel.id : '',
    name: typeof channel.name === 'string' ? channel.name : '',
    type: typeof channel.type === 'string' ? channel.type : 'unknown',
    enabled: channel.enabled === true,
    events,
    // 仅白名单掩码字段：绝不读取/回显服务器响应里可能附带的 url、token、extra 等敏感或自由字段。
    maskedUrl: typeof channel.maskedUrl === 'string' && channel.maskedUrl ? channel.maskedUrl : '****',
    urlHost: typeof channel.urlHost === 'string' ? channel.urlHost : '',
    hasToken: channel.hasToken === true,
    ...(typeof channel.chatId === 'string' && channel.chatId ? { chatId: channel.chatId } : {}),
    createdAt: createdAt === undefined ? null : createdAt,
    updatedAt: updatedAt === undefined ? null : updatedAt,
    ...(lastTestAt === undefined ? {} : { lastTestAt }),
    ...(typeof channel.lastResult === 'string' && channel.lastResult ? { lastResult: channel.lastResult } : {}),
  };
}

export async function listAlertChannels(client) {
  const data = await client.request('/api/alert-channels');
  if (!data || !Array.isArray(data.channels)) throw cliError('remote', 'Invalid alert channel list response');
  const channels = data.channels.map(sanitizeAlertChannel);
  const events = Array.isArray(data.events) ? data.events.filter((item) => typeof item === 'string') : [];
  const types = Array.isArray(data.types) ? data.types.filter((item) => typeof item === 'string') : [];
  const limit = finiteNumber(data.limit);
  return { channels, events, types, limit: limit === undefined ? null : limit };
}

export async function getAlertChannel(client, id) {
  const data = await client.request(`/api/alert-channels/${encodeURIComponent(id)}`);
  return sanitizeAlertChannel(data?.channel);
}

export async function getAlertRoutes(client) {
  const data = await client.request('/api/alert-routes');
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw cliError('remote', 'Invalid alert routes response');
  }
  const rawRoutes = data.routes && typeof data.routes === 'object' && !Array.isArray(data.routes)
    ? data.routes : {};
  const isSafeEventKey = (item) => typeof item === 'string' && /^[A-Za-z0-9_]+$/.test(item)
    && !['__proto__', 'constructor', 'prototype'].includes(item);
  const events = (Array.isArray(data.events)
    ? data.events.filter(isSafeEventKey)
    : Object.keys(rawRoutes).filter(isSafeEventKey));
  const routes = {};
  for (const event of events) {
    const ids = rawRoutes[event];
    routes[event] = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  }
  return { events, routes };
}

function sanitizeFolderExport(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) {
    throw cliError('remote', 'Invalid folder export response');
  }
  const status = typeof task.status === 'string' && FOLDER_EXPORT_STATUSES.has(task.status)
    ? task.status : 'pending';
  const sizeBytes = finiteNumber(task.sizeBytes) ?? 0;
  const processedBytes = finiteNumber(task.processedBytes) ?? 0;
  const fileCount = finiteNumber(task.fileCount) ?? 0;
  const processedFiles = finiteNumber(task.processedFiles) ?? 0;
  return {
    id: typeof task.id === 'string' ? task.id : '',
    hostId: typeof task.hostId === 'string' ? task.hostId : '',
    path: typeof task.path === 'string' ? task.path : '',
    filename: typeof task.filename === 'string' ? task.filename : '',
    status,
    sizeBytes,
    processedBytes,
    fileCount,
    processedFiles,
    error: typeof task.error === 'string' ? task.error : null,
    etag: typeof task.etag === 'string' ? task.etag : null,
    createdAt: nullableNumber(task.createdAt),
    startedAt: nullableNumber(task.startedAt),
    finishedAt: nullableNumber(task.finishedAt),
    expiresAt: nullableNumber(task.expiresAt),
    updatedAt: nullableNumber(task.updatedAt),
  };
}

export async function listFolderExports(client, parsed) {
  let hostId;
  if (parsed.host !== undefined) {
    if (UUID_PATTERN.test(parsed.host)) hostId = parsed.host.toLowerCase();
    else {
      const host = await hostByName(client, parsed.host);
      hostId = host.id;
    }
  }
  const path = hostId === undefined
    ? '/api/folder-exports'
    : `/api/folder-exports?hostId=${encodeURIComponent(hostId)}`;
  const data = await client.request(path);
  if (!data || !Array.isArray(data.exports)) throw cliError('remote', 'Invalid folder export list response');
  return { exports: data.exports.map(sanitizeFolderExport) };
}

export async function getFolderExport(client, id) {
  const data = await client.request(`/api/folder-exports/${encodeURIComponent(id)}`);
  return sanitizeFolderExport(data?.export);
}

/** 流式下载就绪 ZIP；本地文件使用 .part 临时文件 + 原子落位，'-' 写 stdout。 */
export async function downloadFolderExport(client, parsed, options = {}) {
  const path = `/api/folder-exports/${encodeURIComponent(parsed.id)}/download`;
  const download = await client.downloadStream(path, options.timeoutMs ?? 60_000);
  if (parsed.local === '-') {
    try {
      const result = await writeStreamToStdout(download.stream(), { stdout: options.stdout ?? process.stdout });
      return { path: '-', size: result.size, filename: download.filename, contentType: download.contentType };
    } catch (error) {
      if (hasErrorKind(error)) throw error;
      throw withErrorKind(error, 'transfer');
    }
  }
  try {
    const result = await saveStreamToFile(download.stream(), parsed.local, options.force === true, {
      ...(download.contentLength === undefined ? {} : { expectedLength: download.contentLength }),
    });
    return { path: result.path, size: result.size, filename: download.filename, contentType: download.contentType };
  } catch (error) {
    if (hasErrorKind(error)) throw error;
    throw withErrorKind(error, 'transfer');
  }
}

export function formatAlertChannelsList(list) {
  if (!list.channels.length) return 'No alert channels.\n';
  const lines = [`Alert channels (${list.channels.length}${list.limit === null ? '' : `, limit ${list.limit}`}):`];
  for (const channel of list.channels) {
    const chatId = channel.chatId ? `  chatId=${channel.chatId}` : '';
    const test = channel.lastTestAt === undefined
      ? (channel.lastResult ? `  lastResult=${channel.lastResult}` : '')
      : `  lastTest=${formatTime(channel.lastTestAt)}${channel.lastResult ? `:${channel.lastResult}` : ''}`;
    lines.push(`${channel.id}  ${channel.name}  type=${channel.type}  enabled=${channel.enabled ? 'yes' : 'no'}  url=${channel.maskedUrl}  hasToken=${channel.hasToken ? 'yes' : 'no'}${chatId}  events=${channel.events.length ? channel.events.join(',') : 'none'}  updated=${formatTime(channel.updatedAt)}${test}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatAlertChannelShow(channel) {
  const lines = [
    `ID: ${channel.id}`,
    `Name: ${channel.name}`,
    `Type: ${channel.type}`,
    `Enabled: ${channel.enabled ? 'yes' : 'no'}`,
    `URL (masked): ${channel.maskedUrl}`,
    `Has token: ${channel.hasToken ? 'yes' : 'no'}`,
    ...(channel.chatId ? [`Chat ID: ${channel.chatId}`] : []),
    `Events: ${channel.events.length ? channel.events.join(', ') : 'none'}`,
    `Created: ${formatTime(channel.createdAt)}`,
    `Updated: ${formatTime(channel.updatedAt)}`,
  ];
  if (channel.urlHost) lines.push(`URL host: ${channel.urlHost}`);
  if (channel.lastTestAt !== undefined) lines.push(`Last test: ${formatTime(channel.lastTestAt)}`);
  if (channel.lastResult) lines.push(`Last result: ${channel.lastResult}`);
  return `${lines.join('\n')}\n`;
}

export function formatAlertRoutes(payload) {
  const lines = ['Alert routes:'];
  for (const event of payload.events) {
    const ids = payload.routes[event] ?? [];
    lines.push(`${event}: ${ids.length ? ids.join(', ') : '(none)'}`);
  }
  return `${lines.join('\n')}\n`;
}

function inlineText(value, maxBytes) {
  const clean = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  const { text, truncated } = truncateUtf8(clean, maxBytes);
  return truncated ? `${text}…` : text;
}

export function formatFolderExportsList(list) {
  if (!list.exports.length) return 'No folder exports.\n';
  const lines = [`Folder exports (${list.exports.length}):`];
  for (const task of list.exports) {
    lines.push(`${task.id}  host=${task.hostId}  status=${task.status}  files=${task.processedFiles}/${task.fileCount}  bytes=${formatBytes(task.processedBytes)}/${formatBytes(task.sizeBytes)}  path=${inlineText(task.path, 120)}  created=${formatTime(task.createdAt)}  expires=${formatTime(task.expiresAt)}${task.error ? `  error=${inlineText(task.error, 120)}` : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatFolderExportShow(task) {
  const lines = [
    `ID: ${task.id}`,
    `Host: ${task.hostId}`,
    `Path: ${task.path}`,
    `Filename: ${task.filename}`,
    `Status: ${task.status}`,
    `Size: ${formatBytes(task.sizeBytes)}`,
    `Progress: ${task.processedFiles}/${task.fileCount} files, ${formatBytes(task.processedBytes)}/${formatBytes(task.sizeBytes)}`,
    `Created: ${formatTime(task.createdAt)}`,
    `Started: ${task.startedAt === null ? '-' : formatTime(task.startedAt)}`,
    `Finished: ${task.finishedAt === null ? '-' : formatTime(task.finishedAt)}`,
    `Expires: ${formatTime(task.expiresAt)}`,
    `Updated: ${formatTime(task.updatedAt)}`,
  ];
  if (task.etag) lines.push(`ETag: ${task.etag}`);
  if (task.error) lines.push(`Error: ${task.error}`);
  return `${lines.join('\n')}\n`;
}

function formatCpuPercent(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)}%` : 'n/a';
}

function formatUsage(label, usage) {
  if (!usage || typeof usage !== 'object') return `${label}: n/a`;
  const percent = typeof usage.percent === 'number' && Number.isFinite(usage.percent)
    ? `${usage.percent.toFixed(1)}%` : 'n/a';
  return `${label}: ${formatBytes(usage.usedBytes)} / ${formatBytes(usage.totalBytes)} (${percent})`;
}

function formatCommand(command) {
  const clean = String(command ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  const { text, truncated } = truncateUtf8(clean, PROCESS_COMMAND_MAX_CHARS);
  return truncated ? `${text}…` : text;
}

export function formatProcessSnapshot(snapshot) {
  const metrics = snapshot.metrics && typeof snapshot.metrics === 'object' ? snapshot.metrics : {};
  const load = Array.isArray(metrics.loadAverage) && metrics.loadAverage.length === 3
    && metrics.loadAverage.every((value) => typeof value === 'number' && Number.isFinite(value))
    ? metrics.loadAverage.map((value) => value.toFixed(2)).join(' / ')
    : 'n/a';
  const lines = [
    `Process snapshot (${formatTime(snapshot.timestamp)}):`,
    `CPU: ${formatCpuPercent(metrics.cpuPercent)}  load: ${load}`,
    `${formatUsage('Memory', metrics.memory)}  ${formatUsage('Swap', metrics.swap)}`,
  ];
  if (Array.isArray(metrics.network) && metrics.network.length) {
    const interfaces = metrics.network.slice(0, 8).map((sample) => `${inlineText(sample?.iface ?? '?', 32)} rx=${formatBytes(sample?.rxBytes)} tx=${formatBytes(sample?.txBytes)}`);
    lines.push(`Network: ${interfaces.join('; ')}${metrics.network.length > 8 ? `; … ${metrics.network.length - 8} more` : ''}`);
  }
  const processes = Array.isArray(snapshot.processes) ? snapshot.processes : [];
  if (!processes.length) {
    lines.push('No processes reported.');
  } else {
    const shown = processes.slice(0, PROCESS_MAX_ROWS);
    lines.push(`Processes (${shown.length}${processes.length > shown.length ? ` of ${processes.length}` : ''}):`);
    lines.push('PID  USER  CPU%  MEM%  MEM  COMMAND');
    for (const entry of shown) {
      lines.push(`${entry?.pid ?? '?'}  ${inlineText(entry?.user ?? '?', 32)}  ${formatCpuPercent(entry?.cpuPercent)}  ${formatCpuPercent(entry?.memoryPercent)}  ${typeof entry?.memoryBytes === 'number' && Number.isFinite(entry.memoryBytes) ? formatBytes(entry.memoryBytes) : 'n/a'}  ${formatCommand(entry?.command)}`);
    }
    if (processes.length > shown.length) lines.push(`… ${processes.length - shown.length} more process(es)`);
  }
  return `${lines.join('\n')}\n`;
}

export async function executeObservabilityQuery(command, parsed, client) {
  if (command === 'alert-channels') {
    if (parsed.sub === 'list') {
      const list = await listAlertChannels(client);
      return { value: list, text: formatAlertChannelsList(list) };
    }
    if (parsed.sub === 'routes') {
      const routes = await getAlertRoutes(client);
      return { value: routes, text: formatAlertRoutes(routes) };
    }
    const channel = await getAlertChannel(client, parsed.id);
    return { value: { channel }, text: formatAlertChannelShow(channel) };
  }
  if (command === 'folder-exports') {
    if (parsed.sub === 'list') {
      const list = await listFolderExports(client, parsed);
      return { value: list, text: formatFolderExportsList(list) };
    }
    if (parsed.sub === 'show') {
      const task = await getFolderExport(client, parsed.id);
      return { value: { export: task }, text: formatFolderExportShow(task) };
    }
  }
  throw usageError('Unknown observability query command');
}

async function writeStdout(stream, text) {
  if (!text) return;
  if (!stream.write(text)) await once(stream, 'drain');
}

function interrupted(signal) {
  return Boolean(signal?.aborted && signal.reason && signal.reason.message === 'Interrupted');
}

function processErrorMessage(message) {
  const code = typeof message.code === 'string' ? message.code : 'internal';
  const kind = PROCESS_LOG_ERROR_KINDS[code] ?? 'remote';
  const text = typeof message.message === 'string' && message.message
    ? message.message : `Process log request failed (${code})`;
  return cliError(kind, text, { code });
}

async function openProcessSession(client, hostSelector, options, agentIdentity, timing) {
  // 主会话使用 connect 模式（/api/connect 的 mode=connect；WS connect 报文省略 mode 由服务端默认 connect），
  // 仅需 connect 动作；/api/processes 附件由服务端在 ready 后通过 process_attach 下发并要求 manage 动作。
  const main = await connect(client, hostSelector, options, undefined, undefined, agentIdentity, timing);
  try {
    const attachment = await main.until('process_attach');
    if (typeof attachment?.url !== 'string' || !attachment.url.startsWith('/api/processes?')) {
      throw cliError('remote', 'Invalid process attach URL');
    }
    const processChannel = await client.open(attachment.url);
    return { main, processChannel };
  } catch (error) {
    try { main.close(); } catch { /* already closed */ }
    throw error;
  }
}

function closeSession(session) {
  if (!session) return;
  try { session.processChannel.close(); } catch { /* already closed */ }
  try { session.main.close(); } catch { /* already closed */ }
}

export async function runProcessSnapshot(parsed, client, context = {}) {
  const options = context.options ?? {};
  const json = context.json === true;
  const stdout = context.stdout ?? process.stdout;
  const signal = context.signal;
  const session = await openProcessSession(client, parsed.host, options, context.agentIdentity ?? null, context.timing ?? null);
  try {
    session.processChannel.send({ type: 'process_start' });
    for (;;) {
      let message;
      try {
        message = await session.processChannel.next();
      } catch (error) {
        if (interrupted(signal)) return;
        throw error;
      }
      if (Buffer.isBuffer(message) || !message || typeof message !== 'object') {
        throw cliError('remote', 'Invalid process monitor response');
      }
      if (message.type === 'process_error') {
        throw cliError('remote', typeof message.message === 'string' && message.message ? message.message : 'Process monitor failed');
      }
      if (message.type === 'error' || message.type === 'sftp_error') throw messageError(message);
      if (message.type === 'pong' || message.type === 'process_ready') continue;
      if (message.type !== 'process_snapshot') continue;
      if (json) await writeStdout(stdout, `${JSON.stringify(message)}\n`);
      else await writeStdout(stdout, formatProcessSnapshot(message));
      if (options.watch !== true) return;
    }
  } catch (error) {
    if (interrupted(signal)) return;
    throw error;
  } finally {
    closeSession(session);
  }
}

export async function runProcessLogs(parsed, client, context = {}) {
  const options = context.options ?? {};
  const json = context.json === true;
  const stdout = context.stdout ?? process.stdout;
  const signal = context.signal;
  const requestId = `cli-${randomUUID()}`;
  let session = null;
  let stopSent = false;
  const sendStop = () => {
    if (stopSent || !session) return;
    stopSent = true;
    try {
      session.processChannel.send({ type: 'process_logs_stop', requestId });
    } catch { /* channel may already be closing */ }
  };
  const onSignalStop = () => sendStop();
  signal?.addEventListener('abort', onSignalStop, { once: true });
  process.prependOnceListener('SIGINT', onSignalStop);
  process.prependOnceListener('SIGTERM', onSignalStop);
  const emitStopped = async () => {
    if (!json) return;
    try {
      await writeStdout(stdout, `${JSON.stringify({ type: 'end', requestId, reason: 'stopped' })}\n`);
    } catch { /* stdout may be gone */ }
  };
  try {
    session = await openProcessSession(client, parsed.host, options, context.agentIdentity ?? null, context.timing ?? null);
    session.processChannel.send({
      type: 'process_logs',
      requestId,
      pid: parsed.pid,
      lines: parsed.lines,
      follow: parsed.follow === true,
      source: parsed.source,
      ...(parsed.path === undefined ? {} : { path: parsed.path }),
    });
    for (;;) {
      let message;
      try {
        message = await session.processChannel.next();
      } catch (error) {
        if (interrupted(signal)) {
          await emitStopped();
          return;
        }
        throw error;
      }
      if (Buffer.isBuffer(message) || !message || typeof message !== 'object') {
        throw cliError('remote', 'Invalid process log response');
      }
      if (message.type === 'process_error') {
        throw cliError('remote', typeof message.message === 'string' && message.message ? message.message : 'Process monitor failed');
      }
      if (message.type === 'error' || message.type === 'sftp_error') throw messageError(message);
      if (message.requestId !== requestId) continue;
      if (message.type === 'process_logs_error') throw processErrorMessage(message);
      if (message.type === 'process_logs_start') {
        if (json) {
          await writeStdout(stdout, `${JSON.stringify({
            type: 'start', requestId, pid: message.pid, source: message.source, target: message.target, follow: message.follow,
          })}\n`);
        }
        continue;
      }
      if (message.type === 'process_logs_chunk') {
        const data = typeof message.data === 'string' ? message.data : '';
        if (json) {
          await writeStdout(stdout, `${JSON.stringify({
            type: 'chunk', requestId, data, ...(message.truncated === true ? { truncated: true } : {}),
          })}\n`);
        } else if (data) {
          await writeStdout(stdout, data);
        }
        continue;
      }
      if (message.type === 'process_logs_end') {
        const reason = typeof message.reason === 'string' ? message.reason : 'complete';
        if (json) await writeStdout(stdout, `${JSON.stringify({ type: 'end', requestId, reason })}\n`);
        return;
      }
    }
  } catch (error) {
    if (interrupted(signal)) {
      await emitStopped();
      return;
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', onSignalStop);
    process.removeListener('SIGINT', onSignalStop);
    process.removeListener('SIGTERM', onSignalStop);
    if (session) closeSession(session);
  }
}
