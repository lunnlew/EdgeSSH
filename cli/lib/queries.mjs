import { cliError, usageError } from './errors.mjs';
import { hostByName } from './operations.mjs';

/**
 * C6 只读查询命令：snippets / keychain / recordings / health / forward-rules。
 * 只发起 GET 请求，复用 Client.request（认证缓存、step-up、daemon、--timings 与错误分类），
 * 不新增写操作；`--json` 输出完整字段，人类可读输出按固定上限截断并标明。
 */
export const SNIPPETS_SUBCOMMANDS = ['list', 'show'];
export const KEYCHAIN_SUBCOMMANDS = ['list', 'show', 'diagnostics'];
export const RECORDINGS_SUBCOMMANDS = ['list', 'show'];
export const FORWARD_RULES_SUBCOMMANDS = ['list'];
export const HEALTH_RANGES = ['24h', '7d', '30d', '90d'];
export const HEALTH_DEFAULT_RANGE = '7d';
export const RECORDINGS_DEFAULT_LIMIT = 20;
export const RECORDINGS_MAX_LIMIT = 50;
export const SNIPPET_CONTENT_MAX_BYTES = 16 * 1024;
export const KEYCHAIN_PUBLIC_KEY_MAX_BYTES = 4 * 1024;
export const KEYCHAIN_CERTIFICATE_MAX_BYTES = 8 * 1024;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CLI_UUID_PATTERN = UUID_PATTERN;
const RECORDING_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function validateSelector(value, label) {
  if (typeof value !== 'string') throw usageError(`Invalid ${label} selector`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 255 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw usageError(`Invalid ${label} selector: expected 1..255 characters without control characters`);
  }
  return trimmed;
}

export function normalizeUuid(value, label) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw usageError(`Invalid ${label} id: expected a UUID`);
  }
  return value.toLowerCase();
}

function parseLimitValue(value, name, defaultValue, max) {
  if (value === undefined) return defaultValue;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) throw usageError(`${name} must be an integer in 1..${max}`);
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw usageError(`${name} must be an integer in 1..${max}`);
  }
  return parsed;
}

export function parseSnippetsArgs(args) {
  const entries = Array.isArray(args) ? args : [];
  const [sub, selector, ...rest] = entries;
  if (!SNIPPETS_SUBCOMMANDS.includes(sub)) {
    throw usageError('Usage: edgessh snippets list|show <id|name>');
  }
  if (sub === 'list') {
    if (selector !== undefined) throw usageError('Usage: edgessh snippets list');
    return { sub };
  }
  if (selector === undefined || rest.length > 0) throw usageError('Usage: edgessh snippets show <id|name>');
  return { sub, selector: validateSelector(selector, 'snippet') };
}

export function parseKeychainArgs(args) {
  const entries = Array.isArray(args) ? args : [];
  const [sub, id, ...rest] = entries;
  if (!KEYCHAIN_SUBCOMMANDS.includes(sub)) {
    throw usageError('Usage: edgessh keychain list|show <id>|diagnostics');
  }
  if (sub === 'list') {
    if (id !== undefined || rest.length > 0) throw usageError('Usage: edgessh keychain list');
    return { sub };
  }
  if (sub === 'diagnostics') {
    if (id !== undefined || rest.length > 0) throw usageError('Usage: edgessh keychain diagnostics');
    return { sub };
  }
  if (id === undefined || rest.length > 0) throw usageError('Usage: edgessh keychain show <id>');
  return { sub, id: normalizeUuid(id, 'keychain key') };
}

export function parseRecordingsArgs(args, options = {}) {
  const entries = Array.isArray(args) ? args : [];
  const [sub, id, ...rest] = entries;
  if (!RECORDINGS_SUBCOMMANDS.includes(sub)) {
    throw usageError('Usage: edgessh recordings list [--limit N]|show <id>');
  }
  if (sub === 'list') {
    if (id !== undefined || rest.length > 0) throw usageError('Usage: edgessh recordings list [--limit N]');
    return { sub, limit: parseLimitValue(options.limit, '--limit', RECORDINGS_DEFAULT_LIMIT, RECORDINGS_MAX_LIMIT) };
  }
  if (id === undefined || rest.length > 0 || options.limit !== undefined) {
    throw usageError('Usage: edgessh recordings show <id>');
  }
  if (typeof id !== 'string' || !RECORDING_ID_PATTERN.test(id)) {
    throw usageError('Invalid recording id: expected 1..64 characters of [A-Za-z0-9_-]');
  }
  return { sub, id };
}

export function parseHealthArgs(args, options = {}) {
  const entries = Array.isArray(args) ? args : [];
  if (entries.length !== 1) throw usageError('Usage: edgessh health <host> [--range 24h|7d|30d|90d]');
  const host = validateSelector(entries[0], 'host');
  let range = HEALTH_DEFAULT_RANGE;
  if (options.range !== undefined) {
    const normalized = String(options.range).trim().toLowerCase();
    if (!HEALTH_RANGES.includes(normalized)) {
      throw usageError(`--range must be one of ${HEALTH_RANGES.join(', ')}`);
    }
    range = normalized;
  }
  return { host, range };
}

export function parseForwardRulesArgs(args) {
  const entries = Array.isArray(args) ? args : [];
  if (entries.length !== 1 || entries[0] !== 'list') {
    throw usageError('Usage: edgessh forward-rules list');
  }
  return { sub: 'list' };
}

export function truncateUtf8(text, maxBytes) {
  const value = typeof text === 'string' ? text : '';
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.length <= maxBytes) return { text: value, truncated: false, originalBytes: buffer.length };
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return { text: buffer.subarray(0, end).toString('utf8'), truncated: true, originalBytes: buffer.length };
}

function appendTruncated(text, maxBytes, label) {
  const value = typeof text === 'string' ? text : '';
  const { text: clipped, truncated, originalBytes } = truncateUtf8(value, maxBytes);
  if (!truncated) return clipped;
  const omitted = originalBytes - Buffer.byteLength(clipped, 'utf8');
  return `${clipped}\n… [${label} truncated: showing first ${maxBytes} of ${originalBytes} bytes (${omitted} bytes omitted)]`;
}

export function formatTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 'unknown';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return String(ms);
  return date.toISOString();
}

export function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return 'unknown';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatPercent(rate) {
  return typeof rate === 'number' && Number.isFinite(rate) ? `${(rate * 100).toFixed(1)}%` : 'n/a';
}

function formatLatency(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? `${Math.round(ms)}ms` : 'n/a';
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'unknown';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

function publicKeyType(publicKey) {
  if (typeof publicKey !== 'string') return 'unknown';
  const first = publicKey.trim().split(/\s+/)[0];
  return first && /^[a-z0-9-]+$/.test(first) ? first : 'unknown';
}

function sanitizeSnippet(snippet) {
  if (!snippet || typeof snippet !== 'object' || Array.isArray(snippet)) {
    throw cliError('remote', 'Invalid snippet response');
  }
  const command = typeof snippet.command === 'string' ? snippet.command : '';
  const runbook = typeof snippet.runbook === 'string' ? snippet.runbook : undefined;
  return {
    id: typeof snippet.id === 'string' ? snippet.id : '',
    name: typeof snippet.name === 'string' ? snippet.name : '',
    command,
    ...(runbook !== undefined ? { runbook } : {}),
    updatedAt: typeof snippet.updatedAt === 'number' && Number.isFinite(snippet.updatedAt) ? snippet.updatedAt : null,
  };
}

export async function listSnippets(client) {
  const data = await client.request('/api/snippets');
  if (!data || !Array.isArray(data.snippets)) throw cliError('remote', 'Invalid snippet list response');
  return data.snippets.map(sanitizeSnippet);
}

export async function getSnippet(client, selector) {
  const id = UUID_PATTERN.test(selector) ? selector.toLowerCase() : null;
  if (id) {
    const data = await client.request(`/api/snippets/${id}`);
    return sanitizeSnippet(data?.snippet);
  }
  const snippets = await listSnippets(client);
  const matches = snippets.filter((item) => item.name === selector);
  if (matches.length === 0) throw cliError('remote', `Snippet not found: ${selector}`);
  if (matches.length > 1) throw usageError('Snippet name is ambiguous; use its ID');
  return matches[0];
}

function sanitizeKeyMetadata(key) {
  if (!key || typeof key !== 'object' || Array.isArray(key)) {
    throw cliError('remote', 'Invalid keychain response');
  }
  const certificate = typeof key.certificate === 'string' && key.certificate ? key.certificate : undefined;
  // 只保留公开元数据白名单字段：keychain 列表/详情绝不回显 privateKey 或 passphrase。
  return {
    id: typeof key.id === 'string' ? key.id : '',
    name: typeof key.name === 'string' ? key.name : '',
    publicKey: typeof key.publicKey === 'string' ? key.publicKey : '',
    fingerprint: typeof key.fingerprint === 'string' ? key.fingerprint : '',
    hasCertificate: certificate !== undefined,
    ...(certificate !== undefined ? { certificate } : {}),
    updatedAt: typeof key.updatedAt === 'number' && Number.isFinite(key.updatedAt) ? key.updatedAt : null,
  };
}

export async function listKeychain(client) {
  const data = await client.request('/api/keychain');
  if (!data || !Array.isArray(data.keys)) throw cliError('remote', 'Invalid keychain list response');
  return data.keys.map(sanitizeKeyMetadata);
}

/** 服务端没有单条密钥详情路由：按列表过滤实现，响应只保留公开元数据。 */
export async function getKeychainKey(client, id) {
  const keys = await listKeychain(client);
  const found = keys.find((key) => key.id.toLowerCase() === id.toLowerCase());
  if (!found) throw cliError('remote', `Key not found: ${id}`);
  return found;
}

function sanitizeDiagnosticIssue(issue) {
  return {
    code: typeof issue?.code === 'string' ? issue.code : 'unknown',
    severity: issue?.severity === 'error' ? 'error' : 'warning',
    message: typeof issue?.message === 'string' ? issue.message : '',
  };
}

function sanitizeCertificateDiagnostic(certificate) {
  if (!certificate || typeof certificate !== 'object' || Array.isArray(certificate)) return undefined;
  return {
    state: typeof certificate.state === 'string' ? certificate.state : 'invalid',
    ...(typeof certificate.validAfterMs === 'number' ? { validAfterMs: certificate.validAfterMs } : {}),
    ...(typeof certificate.validBeforeMs === 'number' ? { validBeforeMs: certificate.validBeforeMs } : {}),
    ...(typeof certificate.daysRemaining === 'number' ? { daysRemaining: certificate.daysRemaining } : {}),
    ...(typeof certificate.keyId === 'string' ? { keyId: certificate.keyId } : {}),
    principals: Array.isArray(certificate.principals) ? certificate.principals.filter((item) => typeof item === 'string') : [],
    ...(typeof certificate.error === 'string' ? { error: certificate.error } : {}),
  };
}

function sanitizeKeyDiagnostic(key) {
  const certificate = sanitizeCertificateDiagnostic(key?.certificate);
  return {
    id: typeof key?.id === 'string' ? key.id : '',
    name: typeof key?.name === 'string' ? key.name : '',
    keyType: typeof key?.keyType === 'string' ? key.keyType : 'unknown',
    ...(typeof key?.bits === 'number' ? { bits: key.bits } : {}),
    fingerprint: typeof key?.fingerprint === 'string' ? key.fingerprint : '',
    updatedAt: typeof key?.updatedAt === 'number' && Number.isFinite(key.updatedAt) ? key.updatedAt : null,
    status: key?.status === 'ok' || key?.status === 'warning' || key?.status === 'error' ? key.status : 'error',
    parse: typeof key?.parse === 'string' ? key.parse : 'unknown',
    // 服务端字段名 passphrase 表示口令状态（not-set/valid/invalid/missing/unknown），不是口令本身。
    passphraseState: typeof key?.passphrase === 'string' ? key.passphrase : 'unknown',
    issues: Array.isArray(key?.issues) ? key.issues.map(sanitizeDiagnosticIssue) : [],
    ...(certificate !== undefined ? { certificate } : {}),
    hosts: Array.isArray(key?.hosts)
      ? key.hosts.filter((host) => host && typeof host === 'object').map((host) => ({
        id: typeof host.id === 'string' ? host.id : '',
        name: typeof host.name === 'string' ? host.name : '',
        host: typeof host.host === 'string' ? host.host : '',
        port: typeof host.port === 'number' ? host.port : 0,
      }))
      : [],
  };
}

export async function getKeychainDiagnostics(client) {
  const data = await client.request('/api/keychain/diagnostics');
  if (!data || typeof data !== 'object' || !Array.isArray(data.keys)) {
    throw cliError('remote', 'Invalid keychain diagnostics response');
  }
  const keys = data.keys.map(sanitizeKeyDiagnostic);
  const summary = data.summary && typeof data.summary === 'object' ? data.summary : {};
  return {
    checkedAt: typeof data.checkedAt === 'number' && Number.isFinite(data.checkedAt) ? data.checkedAt : null,
    summary: {
      total: typeof summary.total === 'number' ? summary.total : keys.length,
      ok: typeof summary.ok === 'number' ? summary.ok : 0,
      warning: typeof summary.warning === 'number' ? summary.warning : 0,
      error: typeof summary.error === 'number' ? summary.error : 0,
      issues: typeof summary.issues === 'number' ? summary.issues : 0,
    },
    keys,
  };
}

function sanitizeRecordingMetadata(recording) {
  if (!recording || typeof recording !== 'object' || Array.isArray(recording)) {
    throw cliError('remote', 'Invalid recording response');
  }
  return {
    id: typeof recording.id === 'string' ? recording.id : '',
    hostId: typeof recording.hostId === 'string' ? recording.hostId : null,
    sessionId: typeof recording.sessionId === 'string' ? recording.sessionId : null,
    mode: recording.mode === 'exec' ? 'exec' : 'terminal',
    storage: recording.storage === 'r2' ? 'r2' : 'd1',
    status: typeof recording.status === 'string' ? recording.status : 'complete',
    sizeBytes: typeof recording.sizeBytes === 'number' ? recording.sizeBytes : 0,
    chunkCount: typeof recording.chunkCount === 'number' ? recording.chunkCount : 0,
    startedAt: typeof recording.startedAt === 'number' ? recording.startedAt : null,
    endedAt: typeof recording.endedAt === 'number' ? recording.endedAt : null,
    expiresAt: typeof recording.expiresAt === 'number' ? recording.expiresAt : null,
    redactedCount: typeof recording.redactedCount === 'number' ? recording.redactedCount : 0,
    truncated: recording.truncated === true,
  };
}

export async function listRecordings(client, limit = RECORDINGS_DEFAULT_LIMIT) {
  const data = await client.request('/api/recordings');
  if (!data || !Array.isArray(data.recordings)) throw cliError('remote', 'Invalid recording list response');
  const all = data.recordings.map(sanitizeRecordingMetadata);
  const recordings = all.slice(0, limit);
  return { recordings, total: all.length, limit, hasMore: recordings.length < all.length };
}

/** 只返回录制元数据与事件计数摘要，不返回事件正文，也不提供导出。 */
export async function getRecordingSummary(client, id) {
  const data = await client.request(`/api/recording/${encodeURIComponent(id)}`);
  if (!data || typeof data !== 'object') throw cliError('remote', 'Invalid recording response');
  const recording = sanitizeRecordingMetadata(data.recording);
  const rawEvents = Array.isArray(data.events) ? data.events : [];
  const events = { count: rawEvents.length, terminal: 0, stdout: 0, stderr: 0, lastTimestampMs: 0, truncated: data.truncated === true };
  for (const event of rawEvents) {
    if (!event || typeof event !== 'object') continue;
    if (event.s === 't') events.terminal += 1;
    else if (event.s === 'o') events.stdout += 1;
    else if (event.s === 'e') events.stderr += 1;
    if (typeof event.t === 'number' && Number.isFinite(event.t) && event.t >= 0) {
      events.lastTimestampMs = Math.max(events.lastTimestampMs, Math.round(event.t * 1000));
    }
  }
  return { recording, events };
}

export async function getHostHealth(client, parsed) {
  let hostId;
  let hostName;
  if (UUID_PATTERN.test(parsed.host)) {
    hostId = parsed.host.toLowerCase();
  } else {
    const host = await hostByName(client, parsed.host);
    hostId = host.id;
    hostName = typeof host.name === 'string' ? host.name : undefined;
  }
  const result = await client.request(`/api/host-health/${hostId}?range=${encodeURIComponent(parsed.range)}`);
  if (!result || typeof result !== 'object') throw cliError('remote', 'Invalid host health response');
  return { result, hostName };
}

export async function listForwardRules(client) {
  const data = await client.request('/api/forward-rules');
  if (!data || !Array.isArray(data.rules)) throw cliError('remote', 'Invalid forward rules response');
  // 规则元数据白名单，绝不回显任何凭据/口令字段。
  return data.rules.map((rule) => ({
    id: typeof rule?.id === 'string' ? rule.id : '',
    name: typeof rule?.name === 'string' ? rule.name : '',
    hostId: typeof rule?.hostId === 'string' ? rule.hostId : '',
    port: typeof rule?.port === 'number' ? rule.port : 0,
    mode: rule?.mode === 'isolated' ? 'isolated' : 'trusted',
    updatedAt: typeof rule?.updatedAt === 'number' && Number.isFinite(rule.updatedAt) ? rule.updatedAt : null,
  }));
}

function formatAuditAnchor(anchor) {
  if (!anchor || typeof anchor !== 'object') return 'not bound';
  const seq = typeof anchor.seq === 'number' ? anchor.seq : '-';
  if (anchor.source === 'storage') return `DO storage seq=${seq} ${anchor.matches ? 'matches' : 'MISMATCH'}`;
  if (anchor.source === 'd1') return `not anchored yet (DO storage empty, D1 fallback seq=${seq})`;
  if (anchor.source === 'genesis') return 'not anchored yet (genesis)';
  return 'unavailable (DO unreachable)';
}

export function formatAuditVerify(result) {
  const lines = [
    `Audit chain: ${result?.valid ? 'valid' : 'invalid'}`,
    `Checked: ${result?.checked ?? 0} (chained=${result?.chained ?? 0}, legacy=${result?.legacy ?? 0}, trimmed=${result?.trimmed === true})`,
  ];
  if (typeof result?.startSeq === 'number' || typeof result?.endSeq === 'number') {
    lines.push(`Seq: ${result?.startSeq ?? '-'}..${result?.endSeq ?? '-'}`);
  }
  const head = result?.head;
  lines.push(head && typeof head === 'object'
    ? `Head: seq=${head.seq ?? '-'} hash=${head.hash ?? '-'}`
    : 'Head: none');
  lines.push(`Anchor: ${formatAuditAnchor(result?.anchor)}`);
  if (typeof result?.reason === 'string' && result.reason) lines.push(`Reason: ${result.reason}`);
  const tampered = Array.isArray(result?.tampered) ? result.tampered : [];
  for (const item of tampered) {
    lines.push(`Tampered: id=${item?.id ?? '-'} seq=${item?.seq ?? '-'} reason=${item?.reason ?? '-'}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatSnippetList(snippets) {
  if (!snippets.length) return 'No snippets.\n';
  const lines = [`Snippets (${snippets.length}):`];
  for (const snippet of snippets) {
    const commandBytes = Buffer.byteLength(snippet.command ?? '', 'utf8');
    const runbookBytes = snippet.runbook === undefined ? 0 : Buffer.byteLength(snippet.runbook, 'utf8');
    const firstLine = (snippet.command ?? '').split('\n')[0];
    const preview = firstLine ? `  ${JSON.stringify(truncateUtf8(firstLine, 60).text)}` : '';
    lines.push(`${snippet.id}  ${snippet.name}  updated=${formatTime(snippet.updatedAt)}  command=${formatBytes(commandBytes)}${snippet.runbook !== undefined ? `  runbook=${formatBytes(runbookBytes)}` : ''}${preview}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatSnippetShow(snippet) {
  const lines = [
    `ID: ${snippet.id}`,
    `Name: ${snippet.name}`,
    `Updated: ${formatTime(snippet.updatedAt)}`,
    'Command:',
    appendTruncated(snippet.command ?? '', SNIPPET_CONTENT_MAX_BYTES, 'command'),
  ];
  if (snippet.runbook !== undefined) {
    lines.push('Runbook:', appendTruncated(snippet.runbook, SNIPPET_CONTENT_MAX_BYTES, 'runbook'));
  }
  return `${lines.join('\n')}\n`;
}

export function formatKeychainList(keys) {
  if (!keys.length) return 'No keys.\n';
  const lines = [`Keys (${keys.length}):`];
  for (const key of keys) {
    lines.push(`${key.id}  ${key.name}  type=${publicKeyType(key.publicKey)}  fingerprint=${key.fingerprint}  cert=${key.hasCertificate ? 'yes' : 'no'}  updated=${formatTime(key.updatedAt)}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatKeychainShow(key) {
  const lines = [
    `ID: ${key.id}`,
    `Name: ${key.name}`,
    `Fingerprint: ${key.fingerprint}`,
    `Public key type: ${publicKeyType(key.publicKey)}`,
    `Certificate: ${key.hasCertificate ? 'yes' : 'no'}`,
    `Updated: ${formatTime(key.updatedAt)}`,
    'Public key:',
    appendTruncated(key.publicKey, KEYCHAIN_PUBLIC_KEY_MAX_BYTES, 'publicKey'),
  ];
  if (key.certificate !== undefined) {
    lines.push('Certificate:', appendTruncated(key.certificate, KEYCHAIN_CERTIFICATE_MAX_BYTES, 'certificate'));
  }
  return `${lines.join('\n')}\n`;
}

export function formatKeychainDiagnostics(result) {
  const summary = result.summary;
  const lines = [
    `Keychain diagnostics (checked ${formatTime(result.checkedAt)}): total=${summary.total} ok=${summary.ok} warning=${summary.warning} error=${summary.error} issues=${summary.issues}`,
  ];
  for (const key of result.keys) {
    const bits = key.bits !== undefined ? `-${key.bits}` : '';
    const certificate = key.certificate ? ` cert=${key.certificate.state}` : '';
    const issues = key.issues.length ? key.issues.map((issue) => `${issue.code}:${issue.severity}`).join(',') : 'none';
    lines.push(`${key.id}  ${key.name}  status=${key.status}  type=${key.keyType}${bits}  fingerprint=${key.fingerprint}  parse=${key.parse}  passphraseState=${key.passphraseState}  issues=${issues}${certificate}  hosts=${key.hosts.length}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatRecordingsList(page) {
  if (!page.recordings.length) return `No recordings (total ${page.total}).\n`;
  const lines = [
    `Recordings (showing ${page.recordings.length} of ${page.total}, limit ${page.limit}${page.hasMore ? ', more available' : ''}):`,
  ];
  for (const recording of page.recordings) {
    lines.push(`${recording.id}  mode=${recording.mode}  status=${recording.status}  host=${recording.hostId ?? '-'}  size=${formatBytes(recording.sizeBytes)}  started=${formatTime(recording.startedAt)}  expires=${formatTime(recording.expiresAt)}${recording.truncated ? '  truncated' : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatRecordingShow(summary) {
  const recording = summary.recording;
  const events = summary.events;
  return `${[
    `Recording: ${recording.id}`,
    `Host: ${recording.hostId ?? '-'}`,
    `Mode: ${recording.mode}`,
    `Status: ${recording.status}`,
    `Storage: ${recording.storage}`,
    `Size: ${formatBytes(recording.sizeBytes)} (${recording.chunkCount} chunks)`,
    `Started: ${formatTime(recording.startedAt)}`,
    `Ended: ${formatTime(recording.endedAt)}`,
    `Expires: ${formatTime(recording.expiresAt)}`,
    `Redacted: ${recording.redactedCount}`,
    `Truncated: ${recording.truncated ? 'yes' : 'no'}`,
    `Events: ${events.count} (terminal=${events.terminal}, stdout=${events.stdout}, stderr=${events.stderr}, lastTimestamp=${events.lastTimestampMs}ms, truncated=${events.truncated ? 'yes' : 'no'})`,
  ].join('\n')}\n`;
}

export function formatHealth(result, hostName) {
  const summary = result.summary && typeof result.summary === 'object' ? result.summary : {};
  const label = hostName ? `${hostName} (${result.hostId})` : String(result.hostId ?? 'unknown');
  const lines = [
    `Host health: ${label}`,
    `Range: ${result.range} (${formatTime(result.from)} -> ${formatTime(result.to)}), retention ${result.retentionDays ?? '?'}d`,
    `Availability: ${formatPercent(summary.onlineRate)} (samples=${summary.samples ?? 0}, online=${summary.onlineSamples ?? 0}, offline=${summary.offlineSamples ?? 0}, unknown=${summary.unknownSamples ?? 0})`,
    `Latency: avg=${formatLatency(summary.avgLatencyMs)} p50=${formatLatency(summary.p50LatencyMs)} p95=${formatLatency(summary.p95LatencyMs)}`,
    `Offline events: ${summary.offlineEvents ?? 0} (ongoing=${summary.ongoingEvents ?? 0}, total offline=${formatDuration(summary.offlineDurationMs ?? 0)})`,
  ];
  const events = Array.isArray(result.events) ? result.events : [];
  if (events.length) {
    lines.push(`Recent offline events (${events.length}):`);
    for (const event of events.slice(0, 10)) {
      const detail = event.detail ? ` detail=${JSON.stringify(truncateUtf8(event.detail, 120).text)}` : '';
      lines.push(`- ${formatTime(event.startedAt)} -> ${event.endedAt ? formatTime(event.endedAt) : 'ongoing'} duration=${formatDuration(event.durationMs)} samples=${event.samples}${detail}`);
    }
    if (events.length > 10) lines.push(`… ${events.length - 10} more event(s)`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatForwardRules(rules) {
  if (!rules.length) return 'No forward rules.\n';
  const lines = [`Forward rules (${rules.length}):`];
  for (const rule of rules) {
    lines.push(`${rule.id}  ${rule.name}  hostId=${rule.hostId}  port=${rule.port}  mode=${rule.mode}  updated=${formatTime(rule.updatedAt)}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function executeReadonlyQuery(command, parsed, client) {
  if (command === 'snippets') {
    if (parsed.sub === 'list') {
      const snippets = await listSnippets(client);
      return { value: { snippets }, text: formatSnippetList(snippets) };
    }
    const snippet = await getSnippet(client, parsed.selector);
    return { value: { snippet }, text: formatSnippetShow(snippet) };
  }
  if (command === 'keychain') {
    if (parsed.sub === 'list') {
      const keys = await listKeychain(client);
      return { value: { keys }, text: formatKeychainList(keys) };
    }
    if (parsed.sub === 'diagnostics') {
      const result = await getKeychainDiagnostics(client);
      return { value: result, text: formatKeychainDiagnostics(result) };
    }
    const key = await getKeychainKey(client, parsed.id);
    return { value: { key }, text: formatKeychainShow(key) };
  }
  if (command === 'recordings') {
    if (parsed.sub === 'list') {
      const page = await listRecordings(client, parsed.limit);
      return { value: page, text: formatRecordingsList(page) };
    }
    const summary = await getRecordingSummary(client, parsed.id);
    return { value: summary, text: formatRecordingShow(summary) };
  }
  if (command === 'health') {
    const { result, hostName } = await getHostHealth(client, parsed);
    return { value: result, text: formatHealth(result, hostName) };
  }
  if (command === 'forward-rules') {
    const rules = await listForwardRules(client);
    return { value: { rules }, text: formatForwardRules(rules) };
  }
  throw usageError('Unknown read-only query command');
}
