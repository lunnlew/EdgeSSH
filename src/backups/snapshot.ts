import type { Env } from '../types.ts';
import { decryptHost, decryptBytes, encryptBytes } from '../accounts/crypto.ts';
import { APIError } from '../accounts/http.ts';
import type { HostPayload, JumpPayload } from '../accounts/host-payload.ts';
import { scheduledJobPayloadContext } from '../schedule/scheduled-context.ts';

/**
 * 云端加密备份（C5）：主机库/密钥链的周期性服务端快照。
 *
 * 与 CLI / 网页「口令加解密、密钥不出浏览器」模型不同：服务端自动备份没有用户口令可用，
 * 快照使用 ENCRYPTION_KEY(S) 派生的密钥加密（与 D1 行级密文同一密钥体系、同一 v2 envelope，
 * AAD 绑定账户与固定用途 `backup:snapshot:v1`）。安全等价于 D1 本身：防「D1 丢失/损坏/误迁移」，
 * 不防「ENCRYPTION_KEY 泄露」——能读到 ENCRYPTION_KEY 的人同样能解开 R2 快照。
 *
 * R2 对象为 JSON wrapper：`{format:"edgessh-r2-backup", version, accountId, createdAt, payload}`
 * 其中 payload 是 `v2.<kid>.<iv>.<ciphertext>` 字符串，内层明文为与 CLI/网页恢复流程
 * 兼容的 `edgessh-backup-data` JSON（hosts + keychain 白名单字段）。
 * Q1 起内层数据额外携带自动化资产三段（snippets / forwardRules / scheduledJobs）：
 * 它们此前只存在于 D1，D1 丢失即无法重建；缺失三段的旧快照仍按原样恢复（视为空段）。
 * 未启用（CRON_BACKUP_ENABLED 非真值）或未绑定 BACKUPS 桶时，本模块的所有入口都会拒绝执行，
 * 不写 D1、不发任何存储或网络请求。
 */

export const BACKUP_SNAPSHOT_FORMAT = 'edgessh-r2-backup';
export const BACKUP_SNAPSHOT_VERSION = 1;
export const BACKUP_DATA_FORMAT = 'edgessh-backup-data';
export const BACKUP_DATA_VERSION = 1;
/** 快照密文 AAD 的用途上下文：与主机行 / 密钥链行 / 录制分片的密文互不互换。 */
export const BACKUP_SNAPSHOT_CONTEXT = 'backup:snapshot:v1';
/** 单份快照明文上限，与 CLI/网页备份文件的 32 MiB 上限一致；超限直接失败，不静默截断。 */
export const MAX_BACKUP_SNAPSHOT_BYTES = 32 * 1024 * 1024;
export const MAX_BACKUP_SNAPSHOT_HOSTS = 200;
export const MAX_BACKUP_SNAPSHOT_KEYCHAIN = 100;
/** 片段/Runbook 库上限：与 /api/snippets 的 200 条配额一致。 */
export const MAX_BACKUP_SNAPSHOT_SNIPPETS = 200;
/** 转发规则上限：与 /api/forward-rules 的 200 条配额一致。 */
export const MAX_BACKUP_SNAPSHOT_FORWARD_RULES = 200;
/** 定时任务上限：与网页定时任务页的 200 条上限一致；超出即整体失败，不产出缺任务的快照。 */
export const MAX_BACKUP_SNAPSHOT_SCHEDULED_JOBS = 200;
/** 跳板机链深度上限，与恢复流程校验（4 跳）一致。 */
export const MAX_BACKUP_SNAPSHOT_JUMP_HOPS = 4;
/** 定时备份单轮最多处理的账户数（单管理员自托管通常为 1）。 */
const MAX_BACKUP_ACCOUNTS = 25;
/** 失败记录的保留窗口：超过 7 天的失败行随成功快照清理一并删除。 */
const FAILED_JOB_RETENTION_MS = 7 * 86_400_000;
const FAILED_JOB_CLEANUP_LIMIT = 20;
const LIST_LIMIT_DEFAULT = 20;
const LIST_LIMIT_MAX = 100;

const encoder = new TextEncoder();

function intEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  const raw = value?.trim();
  if (!raw || !/^-?\d+$/.test(raw)) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function boolEnv(value: string | undefined, fallback = false): boolean {
  const raw = value?.trim().toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'on', 'yes'].includes(raw)) return true;
  if (['0', 'false', 'off', 'no'].includes(raw)) return false;
  return fallback;
}

export interface BackupSnapshotHost {
  /** 源主机 ID：恢复时用于把转发规则 / 定时任务的主机引用重映射到新建主机（CLI/网页口令备份不含该字段）。 */
  id?: string;
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  password?: string;
  privateKey?: string;
  certificate?: string;
  keychainId?: string;
  keyPassphrase?: string;
  initialCommand?: string;
  termType?: string;
  encoding?: string;
  fingerprint?: string;
  hostCaKey?: string;
  sessionPlacement?: string;
  jump?: BackupSnapshotJump;
}

export interface BackupSnapshotJump {
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  password?: string;
  privateKey?: string;
  certificate?: string;
  keychainId?: string;
  keyPassphrase?: string;
  fingerprint?: string;
  hostCaKey?: string;
  jump?: BackupSnapshotJump;
}

export interface BackupSnapshotKeychain {
  id: string;
  name: string;
  privateKey: string;
  passphrase?: string;
  certificate?: string;
}

/** 片段 / Runbook 条目（Q1）：字段白名单与 /api/snippets 的加密载荷一致。 */
export interface BackupSnapshotSnippet {
  id: string;
  name: string;
  command: string;
  runbook?: string;
}

/** 转发规则（Q1）：字段白名单与 /api/forward-rules 的加密载荷一致。 */
export interface BackupSnapshotForwardRule {
  name: string;
  hostId: string;
  port: number;
  mode: 'trusted' | 'isolated';
}

/** 定时任务（Q1）：调度、主机集与加密载荷（命令 / Runbook 引用 + 参数）的白名单字段。 */
export interface BackupSnapshotScheduledJob {
  name: string;
  scheduleType: 'interval' | 'cron' | 'once';
  intervalMinutes?: number;
  cronExpr?: string;
  /** once 调度：UTC 毫秒时间戳（恢复时需仍为未来时间，否则创建接口拒绝）。 */
  runAt?: number;
  enabled: boolean;
  hostIds: string[];
  command?: string;
  runbookId?: string;
  /** 快照时解析出的 Runbook 名称：恢复后片段 ID 会变，引用按名称重解析。 */
  runbookName?: string;
  params?: Record<string, string>;
  concurrency: number;
  timeoutMs: number;
  taskTimeoutMs: number;
  maxOutputBytes: number;
  /** 创建时是否已确认危险命令；恢复时沿用该确认（审计仍会记录 dangerous_command）。 */
  dangerousConfirmed: boolean;
}

export interface BackupSnapshotData {
  format: typeof BACKUP_DATA_FORMAT;
  version: typeof BACKUP_DATA_VERSION;
  exportedAt: string;
  hosts: BackupSnapshotHost[];
  keychain: BackupSnapshotKeychain[];
  /** 以下三段为 Q1 新增的可选段：旧快照（无这三段）导入行为与此前完全一致。 */
  snippets?: BackupSnapshotSnippet[];
  forwardRules?: BackupSnapshotForwardRule[];
  scheduledJobs?: BackupSnapshotScheduledJob[];
}

export interface BackupSnapshotEnvelope {
  format: typeof BACKUP_SNAPSHOT_FORMAT;
  version: typeof BACKUP_SNAPSHOT_VERSION;
  accountId: string;
  createdAt: string;
  payload: string;
}

export interface BackupJobRow {
  id: string;
  account_id: string;
  object_key: string;
  trigger_type: string;
  status: string;
  size_bytes: number;
  host_count: number;
  keychain_count: number;
  error: string | null;
  created_at: number;
}

export interface BackupJobView {
  id: string;
  trigger: 'cron' | 'manual';
  status: 'ok' | 'failed';
  sizeBytes: number;
  hostCount: number;
  keychainCount: number;
  error?: string;
  createdAt: number;
}

export interface BackupListResponse {
  enabled: boolean;
  configured: boolean;
  intervalMinutes: number;
  retention: number;
  backups: BackupJobView[];
}

export interface BackupRunResult {
  status: 'ok' | 'failed';
  skipped?: string;
  jobId?: string;
  sizeBytes?: number;
  hostCount?: number;
  keychainCount?: number;
  /** Q1：自动化资产三段的条目数（仅成功快照返回）。 */
  snippetCount?: number;
  forwardRuleCount?: number;
  scheduledJobCount?: number;
  deleted?: number;
  error?: string;
}

/** 定时备份任务汇总：本轮处理的账户数、成功/失败快照数、清理的旧份数与新增字节数。 */
export interface BackupSnapshotSummary {
  accounts: number;
  created: number;
  failed: number;
  deleted: number;
  sizeBytes: number;
}

export interface BackupConfig {
  enabled: boolean;
  intervalMinutes: number;
  retention: number;
}

/** 备份能力开关：必须显式开启 CRON_BACKUP_ENABLED 且绑定 BACKUPS 桶；否则所有入口拒绝且不写 D1。 */
export function backupEnabled(env: Pick<Env, 'CRON_BACKUP_ENABLED' | 'BACKUPS'>): boolean {
  return boolEnv(env.CRON_BACKUP_ENABLED, false) && Boolean(env.BACKUPS);
}

export function backupConfig(env: Pick<Env, 'CRON_BACKUP_ENABLED' | 'BACKUPS' | 'CRON_BACKUP_INTERVAL_MINUTES' | 'CRON_BACKUP_RETENTION'>): BackupConfig {
  return {
    enabled: backupEnabled(env),
    intervalMinutes: intEnv(env.CRON_BACKUP_INTERVAL_MINUTES, 1440, 60, 7 * 24 * 60),
    retention: intEnv(env.CRON_BACKUP_RETENTION, 7, 1, 100),
  };
}

function assertJumpChain(jump: JumpPayload | undefined, hostId: string, depth = 0): void {
  if (!jump) return;
  if (depth >= MAX_BACKUP_SNAPSHOT_JUMP_HOPS) {
    throw new APIError(`主机 ${hostId} 的跳板机链超过 4 跳，已停止本次备份。`, 500, 'backup_invalid_source');
  }
  if (typeof jump.host !== 'string' || !jump.host || typeof jump.port !== 'number'
    || typeof jump.username !== 'string' || (jump.authMethod !== 'password' && jump.authMethod !== 'publickey')) {
    throw new APIError(`主机 ${hostId} 的跳板机数据不完整，已停止本次备份（请修复该记录后重试）。`, 500, 'backup_invalid_source');
  }
  assertJumpChain(jump.jump, hostId, depth + 1);
}

function toSnapshotJump(jump: JumpPayload): BackupSnapshotJump {
  return {
    host: jump.host,
    port: jump.port,
    username: jump.username,
    authMethod: jump.authMethod,
    ...(typeof jump.password === 'string' ? { password: jump.password } : {}),
    ...(typeof jump.privateKey === 'string' ? { privateKey: jump.privateKey } : {}),
    ...(typeof jump.certificate === 'string' && jump.certificate ? { certificate: jump.certificate } : {}),
    ...(typeof jump.keychainId === 'string' ? { keychainId: jump.keychainId } : {}),
    ...(typeof jump.keyPassphrase === 'string' ? { keyPassphrase: jump.keyPassphrase } : {}),
    ...(typeof jump.fingerprint === 'string' && jump.fingerprint ? { fingerprint: jump.fingerprint } : {}),
    ...(typeof jump.hostCaKey === 'string' && jump.hostCaKey ? { hostCaKey: jump.hostCaKey } : {}),
    ...(jump.jump ? { jump: toSnapshotJump(jump.jump) } : {}),
  };
}

function toSnapshotHost(payload: HostPayload, id: string): BackupSnapshotHost {
  const name = typeof payload.name === 'string' && payload.name ? payload.name : payload.host;
  return {
    id,
    name,
    group: typeof payload.group === 'string' ? payload.group : '',
    host: payload.host,
    port: payload.port,
    username: payload.username,
    authMethod: payload.authMethod,
    ...(typeof payload.password === 'string' ? { password: payload.password } : {}),
    ...(typeof payload.privateKey === 'string' ? { privateKey: payload.privateKey } : {}),
    ...(typeof payload.certificate === 'string' && payload.certificate ? { certificate: payload.certificate } : {}),
    ...(typeof payload.keychainId === 'string' ? { keychainId: payload.keychainId } : {}),
    ...(typeof payload.keyPassphrase === 'string' ? { keyPassphrase: payload.keyPassphrase } : {}),
    // 以下字段是恢复流程校验的必填项：缺失时补默认值，保证产出的快照一定可被既有流程校验通过。
    initialCommand: typeof payload.initialCommand === 'string' ? payload.initialCommand : '',
    termType: typeof payload.termType === 'string' && payload.termType ? payload.termType : 'xterm-256color',
    encoding: typeof payload.encoding === 'string' && payload.encoding ? payload.encoding : 'utf-8',
    fingerprint: typeof payload.fingerprint === 'string' ? payload.fingerprint : '',
    ...(typeof payload.hostCaKey === 'string' && payload.hostCaKey ? { hostCaKey: payload.hostCaKey } : {}),
    ...(typeof payload.sessionPlacement === 'string' ? { sessionPlacement: payload.sessionPlacement } : {}),
    ...(payload.jump ? { jump: toSnapshotJump(payload.jump) } : {}),
  };
}

interface EncryptedRow { id: string; encrypted_payload: string }

/** 定时任务参数名的允许字符集：与 /api/scheduled/jobs 的 parseParamsBody 一致。 */
const SCHEDULED_PARAM_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

interface ScheduledJobRow {
  id: string;
  name: string;
  schedule_type: string;
  interval_minutes: number | null;
  cron_expr: string | null;
  run_at: number | null;
  enabled: number;
  host_ids: string;
  encrypted_payload: string;
  concurrency: number;
  timeout_ms: number;
  task_timeout_ms: number;
  max_output_bytes: number;
  dangerous_confirmed: number;
}

/**
 * 行数上限校验：读取时多取一行用于判断是否超限，超限即整体失败，
 * 绝不静默截断成「缺记录的快照」。
 */
function assertWithinLimit<T>(rows: readonly T[], limit: number, label: string): T[] {
  if (rows.length > limit) {
    throw new APIError(`${label}超过 ${limit} 条上限，已停止本次备份（不产出缺记录的快照）。`, 500, 'backup_invalid_source');
  }
  return [...rows];
}

async function toSnapshotSnippet(row: EncryptedRow, env: Env, accountId: string): Promise<BackupSnapshotSnippet> {
  let payload: { name?: unknown; command?: unknown; runbook?: unknown };
  try {
    payload = await decryptHost<{ name?: unknown; command?: unknown; runbook?: unknown }>(
      row.encrypted_payload, env, accountId, `snippet:${row.id}`,
    );
  } catch {
    throw new APIError(`片段 ${row.id} 的密文无法解密，已停止本次备份（请修复该记录后重试）。`, 500, 'backup_decrypt_failed');
  }
  if (!payload || typeof payload.name !== 'string' || !payload.name || typeof payload.command !== 'string'
    || (payload.runbook !== undefined && typeof payload.runbook !== 'string')) {
    throw new APIError(`片段 ${row.id} 的数据不完整，已停止本次备份（请修复该记录后重试）。`, 500, 'backup_invalid_source');
  }
  return {
    id: row.id,
    name: payload.name,
    command: payload.command,
    ...(payload.runbook ? { runbook: payload.runbook } : {}),
  };
}

async function toSnapshotForwardRule(row: EncryptedRow, env: Env, accountId: string): Promise<BackupSnapshotForwardRule> {
  let payload: { name?: unknown; hostId?: unknown; port?: unknown; mode?: unknown };
  try {
    payload = await decryptHost<{ name?: unknown; hostId?: unknown; port?: unknown; mode?: unknown }>(
      row.encrypted_payload, env, accountId, `forward-rule:${row.id}`,
    );
  } catch {
    throw new APIError(`转发规则 ${row.id} 的密文无法解密，已停止本次备份（请修复该记录后重试）。`, 500, 'backup_decrypt_failed');
  }
  if (!payload || typeof payload.name !== 'string' || !payload.name || typeof payload.hostId !== 'string' || !payload.hostId
    || typeof payload.port !== 'number' || !Number.isInteger(payload.port) || payload.port < 1 || payload.port > 65535
    || (payload.mode !== 'trusted' && payload.mode !== 'isolated')) {
    throw new APIError(`转发规则 ${row.id} 的数据不完整，已停止本次备份（请修复该记录后重试）。`, 500, 'backup_invalid_source');
  }
  return { name: payload.name, hostId: payload.hostId, port: payload.port, mode: payload.mode };
}

async function toSnapshotScheduledJob(
  row: ScheduledJobRow, env: Env, accountId: string, snippetNames: ReadonlyMap<string, string>,
): Promise<BackupSnapshotScheduledJob> {
  const invalid = (): APIError => new APIError(
    `定时任务 ${row.id} 的数据不完整，已停止本次备份（请修复该记录后重试）。`, 500, 'backup_invalid_source',
  );
  let payload: { command?: unknown; runbookId?: unknown; params?: unknown };
  try {
    payload = await decryptHost<{ command?: unknown; runbookId?: unknown; params?: unknown }>(
      row.encrypted_payload, env, accountId, scheduledJobPayloadContext(row.id),
    );
  } catch {
    throw new APIError(`定时任务 ${row.id} 的密文无法解密，已停止本次备份（请修复该记录后重试）。`, 500, 'backup_decrypt_failed');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalid();
  // 来源必须恰好一个：内联命令或 Runbook 引用（与创建/编辑接口一致）。
  const hasCommand = typeof payload.command === 'string' && payload.command.length > 0;
  const hasRunbook = typeof payload.runbookId === 'string' && payload.runbookId.length > 0;
  if (hasCommand === hasRunbook) throw invalid();
  if ((payload.command !== undefined && typeof payload.command !== 'string')
    || (payload.runbookId !== undefined && typeof payload.runbookId !== 'string')) throw invalid();
  let params: Record<string, string> | undefined;
  if (payload.params !== undefined && payload.params !== null) {
    if (typeof payload.params !== 'object' || Array.isArray(payload.params)) throw invalid();
    params = {};
    for (const [key, value] of Object.entries(payload.params)) {
      // 与 /api/scheduled/jobs 的 parseParamsBody 保持同一白名单：拒绝危险键名，避免原型污染语义。
      if (typeof value !== 'string' || !SCHEDULED_PARAM_KEY.test(key)
        || key === '__proto__' || key === 'constructor' || key === 'prototype') throw invalid();
      params[key] = value;
    }
  }
  let hostIds: unknown;
  try { hostIds = JSON.parse(row.host_ids); } catch { throw invalid(); }
  if (!Array.isArray(hostIds) || hostIds.some((id) => typeof id !== 'string' || !id)) throw invalid();
  if (typeof row.name !== 'string' || !row.name) throw invalid();
  let intervalMinutes: number | undefined;
  let cronExpr: string | undefined;
  let runAt: number | undefined;
  if (row.schedule_type === 'interval') {
    const minutes = Number(row.interval_minutes);
    if (!Number.isInteger(minutes) || minutes < 1) throw invalid();
    intervalMinutes = minutes;
  } else if (row.schedule_type === 'cron') {
    if (typeof row.cron_expr !== 'string' || !row.cron_expr) throw invalid();
    cronExpr = row.cron_expr;
  } else if (row.schedule_type === 'once') {
    const value = Number(row.run_at);
    if (row.run_at === null || !Number.isSafeInteger(value) || value <= 0) throw invalid();
    runAt = value;
  } else {
    throw invalid();
  }
  const concurrency = Number(row.concurrency);
  const timeoutMs = Number(row.timeout_ms);
  const taskTimeoutMs = Number(row.task_timeout_ms);
  const maxOutputBytes = Number(row.max_output_bytes);
  if (![concurrency, timeoutMs, taskTimeoutMs, maxOutputBytes].every((value) => Number.isInteger(value) && value > 0)) throw invalid();
  const runbookId = hasRunbook ? payload.runbookId as string : undefined;
  const runbookName = runbookId === undefined ? undefined : snippetNames.get(runbookId);
  return {
    name: row.name,
    scheduleType: row.schedule_type,
    ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
    ...(cronExpr !== undefined ? { cronExpr } : {}),
    ...(runAt !== undefined ? { runAt } : {}),
    enabled: row.enabled === 1,
    hostIds: hostIds as string[],
    ...(hasCommand ? { command: payload.command as string } : { runbookId, ...(runbookName ? { runbookName } : {}) }),
    ...(params ? { params } : {}),
    concurrency,
    timeoutMs,
    taskTimeoutMs,
    maxOutputBytes,
    dangerousConfirmed: row.dangerous_confirmed === 1,
  };
}

/**
 * 服务端收集快照数据：复用 hosts.ts / keychain.ts 的读取路径（按行解密 D1 载荷），
 * Q1 起同时读取片段/Runbook 库、转发规则与定时任务（同样逐行解密并做字段白名单）。
 * 任一记录解密失败即整体失败（明确报错，不产出静默缺记录的快照）。
 */
export async function collectSnapshotData(env: Env, accountId: string, now: number): Promise<BackupSnapshotData> {
  const hostRows = (await env.DB.prepare(
    'SELECT id, encrypted_payload FROM hosts WHERE account_id = ? ORDER BY id LIMIT ?',
  ).bind(accountId, MAX_BACKUP_SNAPSHOT_HOSTS).all<{ id: string; encrypted_payload: string }>()).results;
  const keychainRows = (await env.DB.prepare(
    'SELECT id, encrypted_payload FROM keychain WHERE account_id = ? ORDER BY id LIMIT ?',
  ).bind(accountId, MAX_BACKUP_SNAPSHOT_KEYCHAIN).all<{ id: string; encrypted_payload: string }>()).results;
  const snippetRows = assertWithinLimit((await env.DB.prepare(
    'SELECT id, encrypted_payload FROM snippets WHERE account_id = ? ORDER BY id LIMIT ?',
  ).bind(accountId, MAX_BACKUP_SNAPSHOT_SNIPPETS + 1).all<EncryptedRow>()).results, MAX_BACKUP_SNAPSHOT_SNIPPETS, '片段');
  const forwardRuleRows = assertWithinLimit((await env.DB.prepare(
    'SELECT id, encrypted_payload FROM forward_rules WHERE account_id = ? ORDER BY id LIMIT ?',
  ).bind(accountId, MAX_BACKUP_SNAPSHOT_FORWARD_RULES + 1).all<EncryptedRow>()).results, MAX_BACKUP_SNAPSHOT_FORWARD_RULES, '转发规则');
  const scheduledRows = assertWithinLimit((await env.DB.prepare(
    `SELECT id, name, schedule_type, interval_minutes, cron_expr, run_at, enabled, host_ids, encrypted_payload,
       concurrency, timeout_ms, task_timeout_ms, max_output_bytes, dangerous_confirmed
     FROM scheduled_jobs WHERE account_id = ? ORDER BY id LIMIT ?`,
  ).bind(accountId, MAX_BACKUP_SNAPSHOT_SCHEDULED_JOBS + 1).all<ScheduledJobRow>()).results, MAX_BACKUP_SNAPSHOT_SCHEDULED_JOBS, '定时任务');
  const hosts: BackupSnapshotHost[] = [];
  for (const row of hostRows) {
    let payload: HostPayload;
    try {
      payload = await decryptHost<HostPayload>(row.encrypted_payload, env, accountId, row.id);
    } catch {
      throw new APIError(`主机 ${row.id} 的密文无法解密，已停止本次备份（请修复该记录后重试）。`, 500, 'backup_decrypt_failed');
    }
    if (!payload || typeof payload.host !== 'string' || !payload.host
      || typeof payload.port !== 'number' || typeof payload.username !== 'string'
      || (payload.authMethod !== 'password' && payload.authMethod !== 'publickey')) {
      throw new APIError(`主机 ${row.id} 的数据不完整，已停止本次备份（请修复该记录后重试）。`, 500, 'backup_invalid_source');
    }
    assertJumpChain(payload.jump, row.id);
    hosts.push(toSnapshotHost(payload, row.id));
  }
  const keychain: BackupSnapshotKeychain[] = [];
  for (const row of keychainRows) {
    let payload: { name?: unknown; privateKey?: unknown; passphrase?: unknown; certificate?: unknown };
    try {
      payload = await decryptHost<{ name?: unknown; privateKey?: unknown; passphrase?: unknown; certificate?: unknown }>(
        row.encrypted_payload, env, accountId, `keychain:${row.id}`,
      );
    } catch {
      throw new APIError(`密钥链 ${row.id} 的密文无法解密，已停止本次备份（请修复该密钥后重试）。`, 500, 'backup_decrypt_failed');
    }
    if (!payload || typeof payload.privateKey !== 'string' || !payload.privateKey) {
      throw new APIError(`密钥链 ${row.id} 缺少私钥，已停止本次备份（请修复该密钥后重试）。`, 500, 'backup_invalid_source');
    }
    keychain.push({
      id: row.id,
      name: typeof payload.name === 'string' && payload.name ? payload.name : '未命名密钥',
      privateKey: payload.privateKey,
      ...(typeof payload.passphrase === 'string' && payload.passphrase ? { passphrase: payload.passphrase } : {}),
      ...(typeof payload.certificate === 'string' && payload.certificate ? { certificate: payload.certificate } : {}),
    });
  }
  const snippets: BackupSnapshotSnippet[] = [];
  for (const row of snippetRows) snippets.push(await toSnapshotSnippet(row, env, accountId));
  const forwardRules: BackupSnapshotForwardRule[] = [];
  for (const row of forwardRuleRows) forwardRules.push(await toSnapshotForwardRule(row, env, accountId));
  const snippetNames = new Map(snippets.map((snippet) => [snippet.id, snippet.name]));
  const scheduledJobs: BackupSnapshotScheduledJob[] = [];
  for (const row of scheduledRows) scheduledJobs.push(await toSnapshotScheduledJob(row, env, accountId, snippetNames));
  return {
    format: BACKUP_DATA_FORMAT,
    version: BACKUP_DATA_VERSION,
    exportedAt: new Date(now).toISOString(),
    hosts,
    keychain,
    snippets,
    forwardRules,
    scheduledJobs,
  };
}

/** 用服务端密钥派生的 v2 envelope 加密快照数据（AES-256-GCM，AAD 绑定账户与用途）。 */
export async function encryptSnapshot(env: Env, accountId: string, data: BackupSnapshotData): Promise<string> {
  const plaintext = encoder.encode(JSON.stringify(data));
  if (plaintext.length > MAX_BACKUP_SNAPSHOT_BYTES) {
    throw new APIError('快照内容超过 32 MiB 上限，已停止备份（未截断）。', 500, 'backup_too_large');
  }
  const ciphertext = await encryptBytes(plaintext, env, accountId, BACKUP_SNAPSHOT_CONTEXT);
  const envelope: BackupSnapshotEnvelope = {
    format: BACKUP_SNAPSHOT_FORMAT,
    version: BACKUP_SNAPSHOT_VERSION,
    accountId,
    createdAt: data.exportedAt,
    payload: ciphertext,
  };
  return JSON.stringify(envelope);
}

/** 解开 R2 快照对象：校验 wrapper 格式并用 v2 envelope 解密，返回恢复流程兼容的数据 JSON。 */
export async function decryptSnapshotEnvelope(env: Env, accountId: string, body: string): Promise<BackupSnapshotData> {
  let envelope: unknown;
  try { envelope = JSON.parse(body); } catch {
    throw new APIError('备份快照对象损坏（不是有效的 JSON）。', 500, 'backup_corrupted');
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)
    || (envelope as Record<string, unknown>).format !== BACKUP_SNAPSHOT_FORMAT
    || (envelope as Record<string, unknown>).version !== BACKUP_SNAPSHOT_VERSION) {
    throw new APIError('不支持的备份快照格式。', 500, 'backup_unsupported');
  }
  const wrapper = envelope as { accountId?: unknown; payload?: unknown };
  if (wrapper.accountId !== accountId) throw new APIError('备份快照不属于当前工作区。', 403, 'backup_account_mismatch');
  if (typeof wrapper.payload !== 'string' || !wrapper.payload) {
    throw new APIError('备份快照缺少密文载荷。', 500, 'backup_corrupted');
  }
  let plaintext: Uint8Array;
  try {
    plaintext = await decryptBytes(wrapper.payload, env, accountId, BACKUP_SNAPSHOT_CONTEXT);
  } catch {
    throw new APIError('备份快照密文无法解密：密钥不匹配或对象已损坏。', 500, 'backup_decrypt_failed');
  }
  let data: unknown;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)); } catch {
    throw new APIError('备份快照明文不是有效的 JSON。', 500, 'backup_corrupted');
  }
  const record = data as Record<string, unknown>;
  if (!record || record.format !== BACKUP_DATA_FORMAT || record.version !== BACKUP_DATA_VERSION) {
    throw new APIError('备份快照数据格式无效。', 500, 'backup_invalid_data');
  }
  if (!Array.isArray(record.hosts) || record.hosts.length > MAX_BACKUP_SNAPSHOT_HOSTS
    || !Array.isArray(record.keychain) || record.keychain.length > MAX_BACKUP_SNAPSHOT_KEYCHAIN) {
    throw new APIError('备份快照数据结构无效。', 500, 'backup_invalid_data');
  }
  // Q1 自动化资产三段为可选：旧快照没有这三段，缺失即视为空；存在时必须是数组且不超过上限。
  const optionalSections: Array<[unknown, number]> = [
    [record.snippets, MAX_BACKUP_SNAPSHOT_SNIPPETS],
    [record.forwardRules, MAX_BACKUP_SNAPSHOT_FORWARD_RULES],
    [record.scheduledJobs, MAX_BACKUP_SNAPSHOT_SCHEDULED_JOBS],
  ];
  for (const [section, limit] of optionalSections) {
    if (section !== undefined && (!Array.isArray(section) || section.length > limit)) {
      throw new APIError('备份快照数据结构无效。', 500, 'backup_invalid_data');
    }
  }
  return data as BackupSnapshotData;
}

function backupJobView(row: BackupJobRow): BackupJobView {
  return {
    id: row.id,
    trigger: row.trigger_type === 'manual' ? 'manual' : 'cron',
    status: row.status === 'ok' ? 'ok' : 'failed',
    sizeBytes: Number(row.size_bytes) || 0,
    hostCount: Number(row.host_count) || 0,
    keychainCount: Number(row.keychain_count) || 0,
    ...(row.error ? { error: String(row.error).slice(0, 200) } : {}),
    createdAt: Number(row.created_at) || 0,
  };
}

/** 列出当前账户最近的备份任务（含失败记录，便于在网页上看到最近一次失败原因）。 */
export async function listBackupJobs(env: Env, accountId: string, limit = LIST_LIMIT_DEFAULT): Promise<BackupListResponse> {
  const config = backupConfig(env);
  const bounded = Math.min(LIST_LIMIT_MAX, Math.max(1, Math.floor(Number(limit)) || LIST_LIMIT_DEFAULT));
  const rows = (await env.DB.prepare(
    `SELECT id, account_id, object_key, trigger_type, status, size_bytes, host_count, keychain_count, error, created_at
     FROM backup_jobs WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
  ).bind(accountId, bounded).all<BackupJobRow>()).results;
  return {
    enabled: config.enabled,
    configured: Boolean(env.BACKUPS),
    intervalMinutes: config.intervalMinutes,
    retention: config.retention,
    backups: rows.map(backupJobView),
  };
}

async function pruneRetention(env: Env, accountId: string, retention: number, now: number): Promise<number> {
  const kept = (await env.DB.prepare(
    `SELECT id FROM backup_jobs WHERE account_id = ? AND status = 'ok' ORDER BY created_at DESC, id DESC LIMIT ?`,
  ).bind(accountId, retention).all<{ id: string }>()).results;
  const keptIds = kept.map((row) => row.id);
  let deleted = 0;
  const staleObjects: string[] = [];
  if (keptIds.length) {
    const placeholders = keptIds.map(() => '?').join(', ');
    const stale = (await env.DB.prepare(
      `SELECT id, object_key FROM backup_jobs WHERE account_id = ? AND status = 'ok' AND id NOT IN (${placeholders})`,
    ).bind(accountId, ...keptIds).all<{ id: string; object_key: string }>()).results;
    if (stale.length) {
      await env.DB.prepare(
        `DELETE FROM backup_jobs WHERE account_id = ? AND status = 'ok' AND id NOT IN (${placeholders})`,
      ).bind(accountId, ...keptIds).run();
      deleted += stale.length;
      staleObjects.push(...stale.map((row) => row.object_key));
    }
  }
  // 失败记录只保留 7 天用于网页排障，超期清理；有界批量删除，不产生无界写入。
  const failedCutoff = now - FAILED_JOB_RETENTION_MS;
  const failedResult = await env.DB.prepare(
    `DELETE FROM backup_jobs WHERE id IN
       (SELECT id FROM backup_jobs WHERE account_id = ? AND status = 'failed' AND created_at <= ? LIMIT ${FAILED_JOB_CLEANUP_LIMIT})`,
  ).bind(accountId, failedCutoff).run();
  deleted += Number(failedResult?.meta?.changes ?? 0) || 0;
  const bucket = env.BACKUPS;
  if (staleObjects.length && bucket) {
    try { await bucket.delete(staleObjects); } catch {
      // R2 清理失败不影响元数据清理；密文对象只对持有桶绑定的一方可见。
    }
  }
  return deleted;
}

interface PreparedSnapshot {
  data: BackupSnapshotData;
  objectBody: string;
  sizeBytes: number;
}

type PreparedSnapshotResult =
  | { ok: true; prepared: PreparedSnapshot }
  | { ok: false; error: string };

async function prepareSnapshot(env: Env, accountId: string, now: number, collect: BackupRunOptions['collect']): Promise<PreparedSnapshotResult> {
  try {
    const collectData = collect ?? collectSnapshotData;
    const data = await collectData(env, accountId, now);
    const objectBody = await encryptSnapshot(env, accountId, data);
    return { ok: true, prepared: { data, objectBody, sizeBytes: encoder.encode(objectBody).length } };
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 200) : 'snapshot_failed';
    return { ok: false, error: message };
  }
}

async function insertFailedJob(env: Env, accountId: string, trigger: 'cron' | 'manual', now: number, error: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO backup_jobs(id, account_id, object_key, trigger_type, status, size_bytes, host_count, keychain_count, error, created_at)
     VALUES (?, ?, '', ?, 'failed', 0, 0, 0, ?, ?)`,
  ).bind(crypto.randomUUID(), accountId, trigger, error.slice(0, 200), now).run();
}

export interface BackupRunOptions {
  trigger?: 'cron' | 'manual';
  now?: number;
  /** 测试注入：替换真实收集路径（默认逐行解密 D1 中的主机与密钥链）。 */
  collect?: (env: Env, accountId: string, now: number) => Promise<BackupSnapshotData>;
}

/**
 * 执行一次快照：写 R2 对象 → 写 backup_jobs 元数据 → 按保留份数清理旧份。
 * 收集/加密失败与 R2 写入失败都会写入 failed 元数据行（不产生无对象的成功记录）；
 * D1 元数据写入失败时回滚删除已上传的 R2 对象。
 */
export async function runBackupSnapshot(env: Env, accountId: string, options: BackupRunOptions = {}): Promise<BackupRunResult> {
  const now = options.now ?? Date.now();
  const bucket = env.BACKUPS;
  if (!backupEnabled(env) || !bucket) return { status: 'failed', skipped: 'disabled' };
  const config = backupConfig(env);
  const trigger = options.trigger ?? 'cron';
  const preparedResult = await prepareSnapshot(env, accountId, now, options.collect);
  if (!preparedResult.ok) {
    try {
      await insertFailedJob(env, accountId, trigger, now, preparedResult.error);
    } catch {
      // 元数据写入失败不掩盖原始错误。
    }
    return { status: 'failed', error: preparedResult.error };
  }
  const { data, objectBody, sizeBytes } = preparedResult.prepared;
  const jobId = crypto.randomUUID();
  const objectKey = `backups/${accountId}/${jobId}.json`;
  try {
    await bucket.put(objectKey, objectBody);
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 200) : 'storage_failed';
    try {
      await env.DB.prepare(
        `INSERT INTO backup_jobs(id, account_id, object_key, trigger_type, status, size_bytes, host_count, keychain_count, error, created_at)
         VALUES (?, ?, ?, ?, 'failed', ?, ?, ?, ?, ?)`,
      ).bind(jobId, accountId, objectKey, trigger, sizeBytes, data.hosts.length, data.keychain.length, message, now).run();
    } catch {
      // 元数据写入失败只记录日志语义的返回值。
    }
    return { status: 'failed', error: message };
  }
  try {
    await env.DB.prepare(
      `INSERT INTO backup_jobs(id, account_id, object_key, trigger_type, status, size_bytes, host_count, keychain_count, error, created_at)
       VALUES (?, ?, ?, ?, 'ok', ?, ?, ?, NULL, ?)`,
    ).bind(jobId, accountId, objectKey, trigger, sizeBytes, data.hosts.length, data.keychain.length, now).run();
  } catch (error) {
    // 元数据写失败时删除已上传对象，避免留下无法从网页定位的孤儿密文。
    try { await bucket.delete(objectKey); } catch { /* 回滚失败只能等待人工清理。 */ }
    throw error;
  }
  let deleted = 0;
  try {
    deleted = await pruneRetention(env, accountId, config.retention, now);
  } catch {
    // 清理失败不影响本次快照结果，下轮重试。
  }
  return {
    status: 'ok', jobId, sizeBytes, hostCount: data.hosts.length, keychainCount: data.keychain.length,
    snippetCount: data.snippets?.length ?? 0,
    forwardRuleCount: data.forwardRules?.length ?? 0,
    scheduledJobCount: data.scheduledJobs?.length ?? 0,
    deleted,
  };
}

/** 读取一份快照并解密：仅限本人账户；返回与既有恢复流程兼容的 edgessh-backup-data 数据。 */
export async function readBackupSnapshot(env: Env, accountId: string, jobId: string): Promise<{ job: BackupJobRow; data: BackupSnapshotData }> {
  const row = await env.DB.prepare(
    `SELECT id, account_id, object_key, trigger_type, status, size_bytes, host_count, keychain_count, error, created_at
     FROM backup_jobs WHERE id = ? AND account_id = ?`,
  ).bind(jobId, accountId).first<BackupJobRow>();
  if (!row || row.status !== 'ok') throw new APIError('备份快照不存在或未成功生成。', 404);
  const bucket = env.BACKUPS;
  if (!bucket) throw new APIError('未配置备份存储桶。', 409, 'backup_not_configured');
  const object = await bucket.get(row.object_key);
  if (!object) throw new APIError('备份快照对象不存在（可能已被清理）。', 404, 'backup_object_missing');
  const body = await object.text();
  const data = await decryptSnapshotEnvelope(env, accountId, body);
  return { job: row, data };
}

/** 定时备份入口：对持有任一资产（主机/密钥链/片段/转发规则/定时任务）的每个账户执行一次快照（单管理员实例通常只有 1 个账户）。 */
export async function runBackupTask(env: Env, now: number): Promise<BackupSnapshotSummary> {
  const summary: BackupSnapshotSummary = { accounts: 0, created: 0, failed: 0, deleted: 0, sizeBytes: 0 };
  if (!backupEnabled(env)) return summary;
  const accounts = (await env.DB.prepare(
    `SELECT account_id FROM hosts
     UNION
     SELECT account_id FROM keychain
     UNION
     SELECT account_id FROM snippets
     UNION
     SELECT account_id FROM forward_rules
     UNION
     SELECT account_id FROM scheduled_jobs
     LIMIT ?`,
  ).bind(MAX_BACKUP_ACCOUNTS).all<{ account_id: string }>()).results;
  for (const { account_id } of accounts) {
    summary.accounts += 1;
    try {
      const result = await runBackupSnapshot(env, account_id, { trigger: 'cron', now });
      if (result.status === 'ok') {
        summary.created += 1;
        summary.sizeBytes += result.sizeBytes ?? 0;
        summary.deleted += result.deleted ?? 0;
      } else {
        summary.failed += 1;
      }
    } catch {
      summary.failed += 1;
    }
  }
  return summary;
}
