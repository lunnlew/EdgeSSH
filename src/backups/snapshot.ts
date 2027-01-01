import type { Env } from '../types.ts';
import { decryptHost, decryptBytes, encryptBytes, encryptHost } from '../accounts/crypto.ts';
import { APIError } from '../accounts/http.ts';
import type { HostPayload, JumpPayload } from '../accounts/host-payload.ts';
import { MAX_HOST_TAGS, MAX_HOST_TAG_LENGTH, parseHostPublicKeyValue } from '../accounts/host-payload.ts';
import { isSessionPlacement } from '../accounts/session-placement.ts';
import { SSHAuth } from '../ssh/auth.ts';
import { computeNextRunAt, type ScheduleSpec } from '../schedule/schedule-time.ts';
import type { ScheduledJobPayload } from '../schedule/scheduled-jobs-do.ts';
import { scheduledJobPayloadContext } from '../schedule/scheduled-context.ts';
import {
  ALERT_CHANNEL_TYPES, alertChannelTokenContext, alertChannelUrlContext, parseAlertEvents,
  validateChannelName, validateChannelToken, validateChannelUrl, validateChatId, validateExtra,
  validateTemplate,
  type AlertChannelType, type AlertEventType,
} from '../notifications/alert-channels.ts';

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
 * D7 起再增加可选段 alertChannels（告警渠道与事件路由）：URL/令牌以明文进入整体加密的快照载荷
 * （与 keychain 私钥同等保护），恢复时按 `alert-channel:<id>:url|token` 上下文重新加密写回 D1；
 * 缺失该段的旧快照仍按原样恢复（当前渠道保持不动）。Web Push 订阅是设备绑定的浏览器推送密钥，不纳入快照。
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
/** R2 快照信封对象上限（外层 JSON + base64 密文，约 4/3 倍明文），超限拒绝读取/恢复。 */
export const MAX_BACKUP_SNAPSHOT_ENVELOPE_BYTES = 48 * 1024 * 1024;
export const MAX_BACKUP_SNAPSHOT_HOSTS = 200;
export const MAX_BACKUP_SNAPSHOT_KEYCHAIN = 100;
/** 片段/Runbook 库上限：与 /api/snippets 的 200 条配额一致。 */
export const MAX_BACKUP_SNAPSHOT_SNIPPETS = 200;
/** 转发规则上限：与 /api/forward-rules 的 200 条配额一致。 */
export const MAX_BACKUP_SNAPSHOT_FORWARD_RULES = 200;
/** 定时任务上限：与网页定时任务页的 200 条上限一致；超出即整体失败，不产出缺任务的快照。 */
export const MAX_BACKUP_SNAPSHOT_SCHEDULED_JOBS = 200;
/** 告警渠道上限：每账户渠道硬上限 10（MAX_ALERT_CHANNELS），快照/恢复放宽到 20 留余量；超出即整体失败。 */
export const MAX_BACKUP_SNAPSHOT_ALERT_CHANNELS = 20;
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
  /** C5 完整性：主机信任公钥（OpenSSH 公钥行）与标签随快照保存，恢复后不丢失。 */
  hostPublicKey?: string;
  tags?: string[];
  sessionPlacement?: string;
  /** C5 完整性：放置参考主机 ID；恢复时仅保留指向本快照内主机且非自身的引用，避免悬挂。 */
  locationHostId?: string;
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
  /** D7 新增可选段：告警渠道与事件路由；缺失该段的旧快照恢复时保持当前渠道不动。 */
  alertChannels?: BackupSnapshotAlertChannel[];
}

/**
 * 告警渠道条目（D7）：字段白名单与 D1 `alert_channels` 表及 API 加密载荷一致。
 * URL / 令牌在快照明文里为明文，但整体受快照 v2 信封加密保护（与 keychain 私钥同等保护）；
 * 恢复时按 `alert-channel:<最终 id>:url|token` 上下文重新加密写回，不保存 last_test_at/last_result。
 */
export interface BackupSnapshotAlertChannel {
  id: string;
  name: string;
  type: AlertChannelType;
  url: string;
  token?: string | null;
  chatId?: string | null;
  template?: string | null;
  extra?: Record<string, unknown> | null;
  events: AlertEventType[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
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
  /** D7：告警渠道段条目数（仅成功快照返回）。 */
  alertChannelCount?: number;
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
    ...(typeof payload.hostPublicKey === 'string' && payload.hostPublicKey ? { hostPublicKey: payload.hostPublicKey } : {}),
    ...(Array.isArray(payload.tags) && payload.tags.length > 0 ? { tags: [...payload.tags] } : {}),
    ...(typeof payload.sessionPlacement === 'string' ? { sessionPlacement: payload.sessionPlacement } : {}),
    ...(typeof payload.locationHostId === 'string' && payload.locationHostId ? { locationHostId: payload.locationHostId } : {}),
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

interface AlertChannelRow {
  id: string;
  name: string;
  type: string;
  url_encrypted: string;
  token_encrypted: string | null;
  chat_id: string | null;
  template: string | null;
  extra: string | null;
  events: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

/**
 * 告警渠道行 → 快照明文条目：URL/令牌解密后按既有校验函数复核并做字段白名单，
 * 解密失败与数据不完整均整体失败（与 hosts/keychain/自动化资产同一约定，不产出缺渠道的快照）。
 */
async function toSnapshotAlertChannel(row: AlertChannelRow, env: Env, accountId: string): Promise<BackupSnapshotAlertChannel> {
  const invalid = (): APIError => new APIError(
    `告警渠道 ${row.id} 的数据不完整，已停止本次备份（请修复该记录后重试）。`, 500, 'backup_invalid_source',
  );
  const decryptFailed = (): APIError => new APIError(
    `告警渠道 ${row.id} 的密文无法解密，已停止本次备份（请修复该记录后重试）。`, 500, 'backup_decrypt_failed',
  );
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let urlBytes: Uint8Array;
  try {
    urlBytes = await decryptBytes(row.url_encrypted, env, accountId, alertChannelUrlContext(row.id));
  } catch {
    throw decryptFailed();
  }
  let url: string;
  try {
    url = validateChannelUrl(decoder.decode(urlBytes));
  } catch {
    throw invalid();
  }
  let token: string | null = null;
  if (row.token_encrypted !== null && row.token_encrypted !== undefined) {
    let tokenBytes: Uint8Array;
    try {
      tokenBytes = await decryptBytes(row.token_encrypted, env, accountId, alertChannelTokenContext(row.id));
    } catch {
      throw decryptFailed();
    }
    try {
      token = validateChannelToken(decoder.decode(tokenBytes));
    } catch {
      throw invalid();
    }
  }
  let name: string;
  try {
    name = validateChannelName(row.name);
  } catch {
    throw invalid();
  }
  if (!(ALERT_CHANNEL_TYPES as readonly string[]).includes(row.type)) throw invalid();
  let chatId: string | null = null;
  if (row.chat_id) {
    try {
      chatId = validateChatId(row.chat_id);
    } catch {
      throw invalid();
    }
  }
  let template: string | null = null;
  if (row.template) {
    try {
      template = validateTemplate(row.template);
    } catch {
      throw invalid();
    }
  }
  let extra: Record<string, unknown> | null = null;
  if (row.extra !== null && row.extra !== undefined && row.extra !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.extra);
    } catch {
      throw invalid();
    }
    try {
      extra = validateExtra(parsed);
    } catch {
      throw invalid();
    }
  }
  let events: AlertEventType[];
  try {
    events = parseAlertEvents(JSON.parse(row.events));
  } catch {
    throw invalid();
  }
  if (row.enabled !== 0 && row.enabled !== 1) throw invalid();
  const createdAt = Number(row.created_at);
  const updatedAt = Number(row.updated_at);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !Number.isSafeInteger(updatedAt) || updatedAt < 0) throw invalid();
  return {
    id: row.id,
    name,
    type: row.type as AlertChannelType,
    url,
    ...(token === null ? {} : { token }),
    ...(chatId === null ? {} : { chatId }),
    ...(template === null ? {} : { template }),
    ...(extra === null ? {} : { extra }),
    events,
    enabled: row.enabled === 1,
    createdAt,
    updatedAt,
  };
}

/**
 * 服务端收集快照数据：复用 hosts.ts / keychain.ts 的读取路径（按行解密 D1 载荷），
 * Q1 起同时读取片段/Runbook 库、转发规则与定时任务（同样逐行解密并做字段白名单）；
 * D7 起同时读取告警渠道与事件路由（URL/令牌解密后进入整体加密的快照载荷）。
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
  const alertChannelRows = assertWithinLimit((await env.DB.prepare(
    `SELECT id, name, type, url_encrypted, token_encrypted, chat_id, template, extra, events, enabled, created_at, updated_at
     FROM alert_channels WHERE account_id = ? ORDER BY id LIMIT ?`,
  ).bind(accountId, MAX_BACKUP_SNAPSHOT_ALERT_CHANNELS + 1).all<AlertChannelRow>()).results, MAX_BACKUP_SNAPSHOT_ALERT_CHANNELS, '告警渠道');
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
  const alertChannels: BackupSnapshotAlertChannel[] = [];
  for (const row of alertChannelRows) alertChannels.push(await toSnapshotAlertChannel(row, env, accountId));
  return {
    format: BACKUP_DATA_FORMAT,
    version: BACKUP_DATA_VERSION,
    exportedAt: new Date(now).toISOString(),
    hosts,
    keychain,
    snippets,
    forwardRules,
    scheduledJobs,
    alertChannels,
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
  if (body.length > MAX_BACKUP_SNAPSHOT_ENVELOPE_BYTES) {
    throw new APIError('备份快照对象超过 48 MiB 大小上限，已拒绝读取。', 413, 'backup_too_large');
  }
  let envelope: unknown;
  try { envelope = JSON.parse(body); } catch {
    throw new APIError('备份快照对象损坏（不是有效的 JSON）。', 500, 'backup_corrupted');
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)
    || (envelope as Record<string, unknown>).format !== BACKUP_SNAPSHOT_FORMAT) {
    throw new APIError('不支持的备份快照格式。', 500, 'backup_unsupported');
  }
  const envelopeRecord = envelope as Record<string, unknown>;
  if (envelopeRecord.version !== BACKUP_SNAPSHOT_VERSION) {
    if (typeof envelopeRecord.version === 'number' && Number.isInteger(envelopeRecord.version)
      && envelopeRecord.version > BACKUP_SNAPSHOT_VERSION) {
      throw new APIError(`备份快照版本过新（版本 ${envelopeRecord.version}，当前仅支持版本 ${BACKUP_SNAPSHOT_VERSION}），请升级后再恢复。`, 400, 'backup_unsupported_version');
    }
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
  if (plaintext.length > MAX_BACKUP_SNAPSHOT_BYTES) {
    throw new APIError('备份快照明文超过 32 MiB 大小上限，已拒绝恢复。', 413, 'backup_too_large');
  }
  let data: unknown;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)); } catch {
    throw new APIError('备份快照明文不是有效的 JSON。', 500, 'backup_corrupted');
  }
  const record = data as Record<string, unknown>;
  if (!record || typeof record !== 'object' || Array.isArray(record) || record.format !== BACKUP_DATA_FORMAT) {
    throw new APIError('备份快照数据格式无效。', 500, 'backup_invalid_data');
  }
  if (record.version !== BACKUP_DATA_VERSION) {
    if (typeof record.version === 'number' && Number.isInteger(record.version) && record.version > BACKUP_DATA_VERSION) {
      throw new APIError(`备份快照数据版本过新（版本 ${record.version}，当前仅支持版本 ${BACKUP_DATA_VERSION}），请升级后再恢复。`, 400, 'backup_unsupported_version');
    }
    throw new APIError('备份快照数据格式无效。', 500, 'backup_invalid_data');
  }
  if (!Array.isArray(record.hosts) || record.hosts.length > MAX_BACKUP_SNAPSHOT_HOSTS
    || !Array.isArray(record.keychain) || record.keychain.length > MAX_BACKUP_SNAPSHOT_KEYCHAIN) {
    throw new APIError('备份快照数据结构无效。', 500, 'backup_invalid_data');
  }
  // Q1 自动化资产三段与 D7 告警渠道段为可选：旧快照没有这些段，缺失即视为空；存在时必须是数组且不超过上限。
  const optionalSections: Array<[unknown, number]> = [
    [record.snippets, MAX_BACKUP_SNAPSHOT_SNIPPETS],
    [record.forwardRules, MAX_BACKUP_SNAPSHOT_FORWARD_RULES],
    [record.scheduledJobs, MAX_BACKUP_SNAPSHOT_SCHEDULED_JOBS],
    [record.alertChannels, MAX_BACKUP_SNAPSHOT_ALERT_CHANNELS],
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
    alertChannelCount: data.alertChannels?.length ?? 0,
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
  const objectSize = (object as { size?: unknown }).size;
  if (typeof objectSize === 'number' && Number.isFinite(objectSize) && objectSize > MAX_BACKUP_SNAPSHOT_ENVELOPE_BYTES) {
    throw new APIError('备份快照对象超过 48 MiB 大小上限，已拒绝读取。', 413, 'backup_too_large');
  }
  const body = await object.text();
  const data = await decryptSnapshotEnvelope(env, accountId, body);
  return { job: row, data };
}

// ---------------------------------------------------------------------------
// C1：云端快照一键恢复
// ---------------------------------------------------------------------------

/** 恢复覆盖的表（与快照内容一致）；audit_log / 会话 / 令牌 / 安全设置等不在快照内的表绝不回滚或删除。 */
export const RESTORE_TABLES = ['hosts', 'keychain', 'snippets', 'forwardRules', 'scheduledJobs', 'alertChannels'] as const;
export type RestoreTableName = typeof RESTORE_TABLES[number];

export interface RestoreTableDelta {
  /** 恢复前当前账户该表的行数。 */
  current: number;
  /** 快照中该表的条目数。 */
  snapshot: number;
  /** 将新增的行数。 */
  toAdd: number;
  /** 将就地更新的行数。 */
  toUpdate: number;
  /** 将删除的行数（当前有而快照没有）。 */
  toDelete: number;
}

export type RestorePreview = Record<RestoreTableName, RestoreTableDelta>;

export interface RestoreResult {
  ok: boolean;
  dryRun: boolean;
  snapshotId: string;
  restoredAt: number;
  tables: RestorePreview;
  /** 实际应用的表（dryRun 为空数组；成功恢复为 RESTORE_TABLES 全量）。 */
  applied: RestoreTableName[];
}

/** 恢复执行时的单条 D1 语句（构建期不绑定环境，apply 时统一 prepare + batch）。 */
interface RestoreStatement {
  sql: string;
  params: unknown[];
}

interface RestorePlan {
  preview: RestorePreview;
  /** 快照实际覆盖的表（旧格式快照缺少自动化三段/告警渠道段时对应表保持不动）。 */
  coveredTables: RestoreTableName[];
  /** 按外键依赖顺序分组的语句：keychain → hosts → snippets → forward_rules → scheduled_jobs → alert_channels。 */
  groups: Array<{ table: RestoreDbTable; statements: RestoreStatement[] }>;
  /** 派生数据清理（主机证书观测 / 账户元数据索引），失败不影响恢复结果，读取路径会自愈。 */
  post: RestoreStatement[];
}

type RestoreDbTable = 'keychain' | 'hosts' | 'snippets' | 'forward_rules' | 'scheduled_jobs' | 'alert_channels';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function restoreDataError(): APIError {
  return new APIError('备份快照数据无效，无法恢复。', 500, 'backup_invalid_data');
}

const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function validateRestoreJump(jump: unknown, depth = 0): void {
  if (jump === undefined || jump === null) return;
  if (depth >= MAX_BACKUP_SNAPSHOT_JUMP_HOPS) throw restoreDataError();
  if (!jump || typeof jump !== 'object' || Array.isArray(jump)) throw restoreDataError();
  const record = jump as Record<string, unknown>;
  if (!isNonEmptyString(record.host) || typeof record.port !== 'number' || !Number.isInteger(record.port)
    || record.port < 1 || record.port > 65535 || !isNonEmptyString(record.username)
    || (record.authMethod !== 'password' && record.authMethod !== 'publickey')) {
    throw restoreDataError();
  }
  validateRestoreJump(record.jump, depth + 1);
}

/**
 * 恢复前的完整字段校验（防御性）：快照在收集时已做字段白名单，但恢复是破坏性操作，
 * 解密成功后仍需逐条复核，避免损坏/异常数据被写回 D1；任何一条非法都整体拒绝，不写 D1。
 */
export function validateRestoreData(data: BackupSnapshotData): void {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw restoreDataError();
  if (data.format !== BACKUP_DATA_FORMAT || data.version !== BACKUP_DATA_VERSION) throw restoreDataError();
  const hosts = data.hosts ?? [];
  if (!Array.isArray(hosts) || hosts.length > MAX_BACKUP_SNAPSHOT_HOSTS) throw restoreDataError();
  for (const host of hosts) {
    if (!host || typeof host !== 'object') throw restoreDataError();
    if ((host.id !== undefined && !isNonEmptyString(host.id)) || !isNonEmptyString(host.name) || !isNonEmptyString(host.host)
      || typeof host.port !== 'number' || !Number.isInteger(host.port) || host.port < 1 || host.port > 65535
      || !isNonEmptyString(host.username) || (host.authMethod !== 'password' && host.authMethod !== 'publickey')) {
      throw restoreDataError();
    }
    if (host.hostPublicKey !== undefined) {
      if (typeof host.hostPublicKey !== 'string' || !host.hostPublicKey) throw restoreDataError();
      try { parseHostPublicKeyValue(host.hostPublicKey, '主机公钥'); } catch { throw restoreDataError(); }
    }
    if (host.tags !== undefined) {
      if (!Array.isArray(host.tags) || host.tags.length > MAX_HOST_TAGS
        || host.tags.some((tag) => typeof tag !== 'string' || tag.length < 1 || tag.length > MAX_HOST_TAG_LENGTH
          || /[\u0000-\u001f\u007f]/.test(tag))) throw restoreDataError();
    }
    if (host.locationHostId !== undefined
      && (typeof host.locationHostId !== 'string' || !HOST_ID_PATTERN.test(host.locationHostId))) {
      throw restoreDataError();
    }
    validateRestoreJump(host.jump);
  }
  const keychain = data.keychain ?? [];
  if (!Array.isArray(keychain) || keychain.length > MAX_BACKUP_SNAPSHOT_KEYCHAIN) throw restoreDataError();
  for (const entry of keychain) {
    if (!entry || typeof entry !== 'object' || !isNonEmptyString(entry.id) || !isNonEmptyString(entry.name)
      || !isNonEmptyString(entry.privateKey)) throw restoreDataError();
  }
  const snippets = data.snippets ?? [];
  if (!Array.isArray(snippets) || snippets.length > MAX_BACKUP_SNAPSHOT_SNIPPETS) throw restoreDataError();
  for (const snippet of snippets) {
    if (!snippet || typeof snippet !== 'object' || !isNonEmptyString(snippet.id) || !isNonEmptyString(snippet.name)
      || typeof snippet.command !== 'string' || (snippet.runbook !== undefined && typeof snippet.runbook !== 'string')) {
      throw restoreDataError();
    }
  }
  const rules = data.forwardRules ?? [];
  if (!Array.isArray(rules) || rules.length > MAX_BACKUP_SNAPSHOT_FORWARD_RULES) throw restoreDataError();
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object' || !isNonEmptyString(rule.name) || !isNonEmptyString(rule.hostId)
      || typeof rule.port !== 'number' || !Number.isInteger(rule.port) || rule.port < 1 || rule.port > 65535
      || (rule.mode !== 'trusted' && rule.mode !== 'isolated')) throw restoreDataError();
  }
  const jobs = data.scheduledJobs ?? [];
  if (!Array.isArray(jobs) || jobs.length > MAX_BACKUP_SNAPSHOT_SCHEDULED_JOBS) throw restoreDataError();
  for (const job of jobs) {
    if (!job || typeof job !== 'object' || !isNonEmptyString(job.name)
      || (job.scheduleType !== 'interval' && job.scheduleType !== 'cron' && job.scheduleType !== 'once')
      || !Array.isArray(job.hostIds) || job.hostIds.some((id) => !isNonEmptyString(id))
      || typeof job.enabled !== 'boolean' || typeof job.concurrency !== 'number' || typeof job.timeoutMs !== 'number'
      || typeof job.taskTimeoutMs !== 'number' || typeof job.maxOutputBytes !== 'number') {
      throw restoreDataError();
    }
    const hasCommand = typeof job.command === 'string' && job.command.length > 0;
    const hasRunbook = isNonEmptyString(job.runbookId);
    if (hasCommand === hasRunbook) throw restoreDataError();
    if (job.scheduleType === 'interval' && (typeof job.intervalMinutes !== 'number' || !Number.isInteger(job.intervalMinutes) || job.intervalMinutes < 1)) throw restoreDataError();
    if (job.scheduleType === 'cron' && !isNonEmptyString(job.cronExpr)) throw restoreDataError();
    if (job.scheduleType === 'once' && (typeof job.runAt !== 'number' || !Number.isSafeInteger(job.runAt) || job.runAt <= 0)) throw restoreDataError();
    if (job.params !== undefined && (typeof job.params !== 'object' || Array.isArray(job.params)
      || Object.entries(job.params).some(([key, value]) => !SCHEDULED_PARAM_KEY.test(key) || typeof value !== 'string'))) {
      throw restoreDataError();
    }
  }
  // D7 告警渠道段：缺失视为空；存在时必须是数组且不超过上限，逐条按 API 同一校验函数复核（非法即整体拒绝）。
  const channels = data.alertChannels ?? [];
  if (!Array.isArray(channels) || channels.length > MAX_BACKUP_SNAPSHOT_ALERT_CHANNELS) throw restoreDataError();
  const channelIds = new Set<string>();
  for (const channel of channels) {
    if (!channel || typeof channel !== 'object' || Array.isArray(channel)) throw restoreDataError();
    if (!isNonEmptyString(channel.id) || !HOST_ID_PATTERN.test(channel.id)) throw restoreDataError();
    const normalizedId = channel.id.toLowerCase();
    if (channelIds.has(normalizedId)) throw restoreDataError();
    channelIds.add(normalizedId);
    if (!isNonEmptyString(channel.name)) throw restoreDataError();
    try { validateChannelName(channel.name); } catch { throw restoreDataError(); }
    if (typeof channel.type !== 'string' || !(ALERT_CHANNEL_TYPES as readonly string[]).includes(channel.type)) {
      throw restoreDataError();
    }
    if (typeof channel.url !== 'string') throw restoreDataError();
    try { validateChannelUrl(channel.url); } catch { throw restoreDataError(); }
    if (channel.token !== undefined && channel.token !== null) {
      if (typeof channel.token !== 'string') throw restoreDataError();
      try { validateChannelToken(channel.token); } catch { throw restoreDataError(); }
    }
    if (channel.chatId !== undefined && channel.chatId !== null) {
      if (typeof channel.chatId !== 'string') throw restoreDataError();
      try { validateChatId(channel.chatId); } catch { throw restoreDataError(); }
    }
    if (channel.type === 'telegram' && (channel.chatId === undefined || channel.chatId === null)) throw restoreDataError();
    if (channel.template !== undefined && channel.template !== null) {
      if (typeof channel.template !== 'string') throw restoreDataError();
      try { validateTemplate(channel.template); } catch { throw restoreDataError(); }
    }
    if (channel.extra !== undefined && channel.extra !== null) {
      if (typeof channel.extra !== 'object' || Array.isArray(channel.extra)) throw restoreDataError();
      try { validateExtra(channel.extra); } catch { throw restoreDataError(); }
    }
    if (!Array.isArray(channel.events)) throw restoreDataError();
    try { parseAlertEvents(channel.events); } catch { throw restoreDataError(); }
    if (typeof channel.enabled !== 'boolean') throw restoreDataError();
    if (typeof channel.createdAt !== 'number' || !Number.isSafeInteger(channel.createdAt) || channel.createdAt < 0
      || typeof channel.updatedAt !== 'number' || !Number.isSafeInteger(channel.updatedAt) || channel.updatedAt < 0) {
      throw restoreDataError();
    }
  }
}

/** 重建主机加密载荷（快照字段白名单之外的可选字段以默认值回填；位置/系统信息由读取路径重新探测）。 */
function buildHostPayloadForRestore(host: BackupSnapshotHost, hostId: string, snapshotHostIds: ReadonlySet<string>): HostPayload {
  const toJump = (jump: BackupSnapshotJump): JumpPayload => ({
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
    ...(jump.jump ? { jump: toJump(jump.jump) } : {}),
  });
  // 放置参考主机必须存在于本次恢复后的主机集且不能指向自身；否则丢弃引用，避免恢复后出现悬挂 locationHostId。
  const locationHostId = typeof host.locationHostId === 'string'
    && host.locationHostId.toLowerCase() !== hostId.toLowerCase()
    && snapshotHostIds.has(host.locationHostId.toLowerCase())
    ? host.locationHostId
    : undefined;
  return {
    name: host.name,
    group: host.group ?? '',
    host: host.host,
    port: host.port,
    username: host.username,
    authMethod: host.authMethod,
    ...(typeof host.password === 'string' ? { password: host.password } : {}),
    ...(typeof host.privateKey === 'string' ? { privateKey: host.privateKey } : {}),
    ...(typeof host.certificate === 'string' && host.certificate ? { certificate: host.certificate } : {}),
    ...(typeof host.keychainId === 'string' ? { keychainId: host.keychainId } : {}),
    ...(typeof host.keyPassphrase === 'string' ? { keyPassphrase: host.keyPassphrase } : {}),
    initialCommand: typeof host.initialCommand === 'string' ? host.initialCommand : '',
    termType: typeof host.termType === 'string' && host.termType ? host.termType : 'xterm-256color',
    encoding: typeof host.encoding === 'string' && host.encoding ? host.encoding : 'utf-8',
    fingerprint: typeof host.fingerprint === 'string' ? host.fingerprint : '',
    ...(typeof host.hostCaKey === 'string' && host.hostCaKey ? { hostCaKey: host.hostCaKey } : {}),
    ...(typeof host.hostPublicKey === 'string' && host.hostPublicKey ? { hostPublicKey: host.hostPublicKey } : {}),
    ...(Array.isArray(host.tags) && host.tags.length > 0 ? { tags: [...host.tags] } : {}),
    ...(typeof host.sessionPlacement === 'string' && isSessionPlacement(host.sessionPlacement) ? { sessionPlacement: host.sessionPlacement } : {}),
    ...(locationHostId ? { locationHostId } : {}),
    location: null,
    ...(host.jump ? { jump: toJump(host.jump) } : {}),
  };
}

/**
 * 重算密钥链公钥/指纹：快照只保存私钥（不含派生公钥），恢复时必须重建，
 * 否则列表/元数据索引缺字段。带口令的密钥沿用保存路径的 DO 校验（bcrypt 派生不在普通 Worker 执行）。
 */
async function deriveKeyPublicInfo(
  env: Env, accountId: string, privateKey: string, passphrase: string | undefined, certificate: string | undefined,
): Promise<{ publicKey: string; fingerprint: string }> {
  try {
    let info: { publicKey: string; fingerprint: string };
    if (passphrase && env.SSH_SESSIONS) {
      const object = env.SSH_SESSIONS.get(env.SSH_SESSIONS.idFromName(`keychain-validation:${accountId}`));
      const response = await object.fetch(new Request('https://session.internal/keychain-key-info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-account-id': accountId },
        body: JSON.stringify({ privateKey, passphrase, ...(certificate ? { certificate } : {}) }),
      }));
      if (!response.ok) {
        const message = (await response.json<{ error?: string }>().catch(() => ({}) as { error?: string })).error ?? '密钥无效。';
        throw new Error(message);
      }
      info = await response.json<{ publicKey: string; fingerprint: string }>();
    } else {
      info = await SSHAuth.publicKeyInfo(privateKey, passphrase, certificate);
    }
    if (typeof info.publicKey !== 'string' || typeof info.fingerprint !== 'string') throw new Error('密钥解析结果无效。');
    return info;
  } catch {
    throw new APIError('快照中的密钥无法解析（可能已损坏、口令错误或格式不支持），恢复已中止。', 400, 'backup_restore_invalid_key');
  }
}

/**
 * 构建恢复执行计划（不写库）：读取当前账户各行，按 id 对 hosts/keychain/snippets/alert_channels 做增改删，
 * 对无稳定 id 的 forward_rules / scheduled_jobs 做「全删 + 重建」；返回各表增量摘要与分组语句。
 * 只影响当前账户行；快照外表的行（audit_log、会话/令牌、安全设置等）一律不触碰。
 */
export async function buildRestorePlan(env: Env, accountId: string, data: BackupSnapshotData, now: number): Promise<RestorePlan> {
  validateRestoreData(data);
  const hostRows = (await env.DB.prepare('SELECT id FROM hosts WHERE account_id = ?').bind(accountId).all<{ id: string }>()).results;
  const keyRows = (await env.DB.prepare('SELECT id FROM keychain WHERE account_id = ?').bind(accountId).all<{ id: string }>()).results;
  const snippetRows = (await env.DB.prepare('SELECT id FROM snippets WHERE account_id = ?').bind(accountId).all<{ id: string }>()).results;
  const ruleCount = Number((await env.DB.prepare('SELECT COUNT(*) AS total FROM forward_rules WHERE account_id = ?').bind(accountId).first<{ total: number }>())?.total ?? 0);
  const jobCount = Number((await env.DB.prepare('SELECT COUNT(*) AS total FROM scheduled_jobs WHERE account_id = ?').bind(accountId).first<{ total: number }>())?.total ?? 0);
  const channelRows = (await env.DB.prepare('SELECT id FROM alert_channels WHERE account_id = ?').bind(accountId).all<{ id: string }>()).results;

  const currentHosts = new Set(hostRows.map((row) => row.id));
  const currentKeys = new Set(keyRows.map((row) => row.id));
  const currentSnippets = new Set(snippetRows.map((row) => row.id));
  const currentChannels = new Set(channelRows.map((row) => row.id));
  const snapshotHosts = data.hosts;
  const snapshotKeys = data.keychain;
  // 旧格式快照（Q1 之前）没有自动化三段、D7 之前没有告警渠道段：缺省表格保持现状、不删除；显式为空数组才按空表恢复。
  const coveredSnippets = Array.isArray(data.snippets);
  const coveredRules = Array.isArray(data.forwardRules);
  const coveredJobs = Array.isArray(data.scheduledJobs);
  const coveredChannels = Array.isArray(data.alertChannels);
  const snapshotSnippets = coveredSnippets ? data.snippets as BackupSnapshotSnippet[] : [];
  const snapshotRules = coveredRules ? data.forwardRules as BackupSnapshotForwardRule[] : [];
  const snapshotJobs = coveredJobs ? data.scheduledJobs as BackupSnapshotScheduledJob[] : [];
  const snapshotChannels = coveredChannels ? data.alertChannels as BackupSnapshotAlertChannel[] : [];

  // ---- keychain（有稳定 id，按 id 增改删；先恢复以便主机引用可解析） ----
  const keychainStatements: RestoreStatement[] = [];
  const snapshotKeyIds = new Set(snapshotKeys.map((entry) => entry.id));
  let keyAdd = 0;
  let keyUpdate = 0;
  let keyDelete = 0;
  for (const entry of snapshotKeys) {
    const info = await deriveKeyPublicInfo(env, accountId, entry.privateKey, entry.passphrase, entry.certificate);
    const payload = {
      name: entry.name,
      privateKey: entry.privateKey,
      publicKey: info.publicKey,
      fingerprint: info.fingerprint,
      ...(typeof entry.passphrase === 'string' && entry.passphrase ? { passphrase: entry.passphrase } : {}),
      ...(typeof entry.certificate === 'string' && entry.certificate ? { certificate: entry.certificate } : {}),
    };
    const encrypted = await encryptHost(payload, env, accountId, `keychain:${entry.id}`);
    if (currentKeys.has(entry.id)) {
      keyUpdate += 1;
      keychainStatements.push({ sql: 'UPDATE keychain SET encrypted_payload = ?, updated_at = ? WHERE id = ? AND account_id = ?', params: [encrypted, now, entry.id, accountId] });
    } else {
      keyAdd += 1;
      keychainStatements.push({ sql: 'INSERT INTO keychain(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)', params: [entry.id, accountId, encrypted, now] });
    }
  }
  for (const id of currentKeys) {
    if (!snapshotKeyIds.has(id)) {
      keyDelete += 1;
      keychainStatements.push({ sql: 'DELETE FROM keychain WHERE id = ? AND account_id = ?', params: [id, accountId] });
    }
  }
  // 0010 的旧明文元数据列不再是读取依据；恢复后清空当前账户的明文列，确保元数据索引重建时解密恢复后的载荷，
  // 不继续展示恢复前残留的名称/地址/密钥引用（旧格式快照与增量更新都适用）。
  keychainStatements.push({
    sql: `UPDATE keychain SET name = NULL, key_type = NULL, public_key = NULL, fingerprint = NULL,
            certificate = NULL, has_certificate = NULL
          WHERE account_id = ? AND (name IS NOT NULL OR key_type IS NOT NULL OR public_key IS NOT NULL
            OR fingerprint IS NOT NULL OR certificate IS NOT NULL OR has_certificate IS NOT NULL)`,
    params: [accountId],
  });

  // ---- hosts（有稳定 id，按 id 增改删；旧格式快照缺 id 时生成新 id 作为新增） ----
  const hostStatements: RestoreStatement[] = [];
  const resolvedHosts = snapshotHosts.map((host) => ({
    host,
    hostId: isNonEmptyString(host.id) ? host.id : crypto.randomUUID(),
  }));
  const snapshotHostIdsLower = new Set(resolvedHosts.map((entry) => entry.hostId.toLowerCase()));
  const deletedHostIds: string[] = [];
  let hostAdd = 0;
  let hostUpdate = 0;
  let hostDelete = 0;
  for (const { host, hostId } of resolvedHosts) {
    const encrypted = await encryptHost(buildHostPayloadForRestore(host, hostId, snapshotHostIdsLower), env, accountId, hostId);
    if (currentHosts.has(hostId)) {
      hostUpdate += 1;
      hostStatements.push({ sql: 'UPDATE hosts SET encrypted_payload = ?, updated_at = ? WHERE id = ? AND account_id = ?', params: [encrypted, now, hostId, accountId] });
    } else {
      hostAdd += 1;
      hostStatements.push({ sql: 'INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)', params: [hostId, accountId, encrypted, now] });
    }
  }
  for (const id of currentHosts) {
    if (!snapshotHostIdsLower.has(id.toLowerCase())) {
      hostDelete += 1;
      deletedHostIds.push(id);
      hostStatements.push({ sql: 'DELETE FROM hosts WHERE id = ? AND account_id = ?', params: [id, accountId] });
    }
  }
  hostStatements.push({
    sql: `UPDATE hosts SET name = NULL, group_name = NULL, host = NULL, port = NULL, username = NULL,
            auth_method = NULL, keychain_id = NULL, keychain_refs = NULL, has_certificate = NULL,
            location_checked_at = NULL, metadata_json = NULL
          WHERE account_id = ? AND (name IS NOT NULL OR group_name IS NOT NULL OR host IS NOT NULL
            OR port IS NOT NULL OR username IS NOT NULL OR auth_method IS NOT NULL OR keychain_id IS NOT NULL
            OR keychain_refs IS NOT NULL OR has_certificate IS NOT NULL OR location_checked_at IS NOT NULL
            OR metadata_json IS NOT NULL)`,
    params: [accountId],
  });

  // ---- snippets（有稳定 id，按 id 增改删；旧快照无该段时保持现状） ----
  const snippetStatements: RestoreStatement[] = [];
  let snippetAdd = 0;
  let snippetUpdate = 0;
  let snippetDelete = 0;
  if (coveredSnippets) {
    const snapshotSnippetIds = new Set(snapshotSnippets.map((snippet) => snippet.id));
    for (const snippet of snapshotSnippets) {
      const payload = { name: snippet.name, command: snippet.command, ...(snippet.runbook ? { runbook: snippet.runbook } : {}) };
      const encrypted = await encryptHost(payload, env, accountId, `snippet:${snippet.id}`);
      if (currentSnippets.has(snippet.id)) {
        snippetUpdate += 1;
        snippetStatements.push({ sql: 'UPDATE snippets SET encrypted_payload = ?, updated_at = ? WHERE id = ? AND account_id = ?', params: [encrypted, now, snippet.id, accountId] });
      } else {
        snippetAdd += 1;
        snippetStatements.push({ sql: 'INSERT INTO snippets(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)', params: [snippet.id, accountId, encrypted, now] });
      }
    }
    for (const id of currentSnippets) {
      if (!snapshotSnippetIds.has(id)) {
        snippetDelete += 1;
        snippetStatements.push({ sql: 'DELETE FROM snippets WHERE id = ? AND account_id = ?', params: [id, accountId] });
      }
    }
    // 恢复片段后确保片段库标记存在，避免下次列表再补默认片段（重复）。
    if (snapshotSnippets.length > 0 || currentSnippets.size > 0) {
      snippetStatements.push({ sql: 'INSERT INTO snippet_libraries(account_id) VALUES (?) ON CONFLICT DO NOTHING', params: [accountId] });
    }
  }

  // ---- forward_rules（快照不含 id，全删 + 重建；hostId 引用的是被保留的快照主机 id；旧快照无该段时保持现状） ----
  const ruleStatements: RestoreStatement[] = [];
  if (coveredRules) {
    if (ruleCount > 0 || snapshotRules.length > 0) {
      ruleStatements.push({ sql: 'DELETE FROM forward_rules WHERE account_id = ?', params: [accountId] });
    }
    for (const rule of snapshotRules) {
      const ruleId = crypto.randomUUID();
      const encrypted = await encryptHost({ name: rule.name, hostId: rule.hostId, port: rule.port, mode: rule.mode }, env, accountId, `forward-rule:${ruleId}`);
      ruleStatements.push({ sql: 'INSERT INTO forward_rules(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)', params: [ruleId, accountId, encrypted, now] });
    }
  }

  // ---- scheduled_jobs（快照不含 id，全删 + 重建；旧快照无该段时保持现状） ----
  const jobStatements: RestoreStatement[] = [];
  if (coveredJobs) {
    if (jobCount > 0 || snapshotJobs.length > 0) {
      jobStatements.push({ sql: 'DELETE FROM scheduled_jobs WHERE account_id = ?', params: [accountId] });
    }
  }
  const restoredSnippetNames = new Map(snapshotSnippets.map((snippet) => [snippet.id, snippet.name]));
  for (const job of snapshotJobs) {
    const jobId = crypto.randomUUID();
    const payload: ScheduledJobPayload = typeof job.command === 'string' && job.command.length > 0
      ? { command: job.command, params: job.params ?? {} }
      : { runbookId: job.runbookId as string, params: job.params ?? {} };
    const encrypted = await encryptHost(payload, env, accountId, scheduledJobPayloadContext(jobId));
    const schedule: ScheduleSpec = job.scheduleType === 'interval'
      ? { type: 'interval', minutes: job.intervalMinutes as number }
      : job.scheduleType === 'cron'
        ? { type: 'cron', expr: job.cronExpr as string }
        : { type: 'once', runAt: job.runAt as number };
    const nextRunAt = computeNextRunAt(schedule, now);
    // once 调度已过执行时刻（或调度无法计算下一次触发）时按禁用恢复，绝不产生会立即触发/非法排程。
    const enabled = job.enabled && nextRunAt !== null;
    const commandName = typeof job.command === 'string' && job.command.length > 0
      ? job.command
      : job.runbookName ?? restoredSnippetNames.get(job.runbookId as string) ?? '(Runbook)';
    jobStatements.push({
      sql: `INSERT INTO scheduled_jobs(id, account_id, name, command_name, schedule_type, interval_minutes, cron_expr, run_at,
           enabled, host_ids, encrypted_payload, concurrency, timeout_ms, task_timeout_ms, max_output_bytes,
           dangerous_confirmed, retry_count, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      params: [
        jobId, accountId, job.name, commandName, job.scheduleType,
        job.scheduleType === 'interval' ? job.intervalMinutes : null,
        job.scheduleType === 'cron' ? job.cronExpr : null,
        job.scheduleType === 'once' ? job.runAt : null,
        enabled ? 1 : 0,
        JSON.stringify(job.hostIds), encrypted,
        job.concurrency, job.timeoutMs, job.taskTimeoutMs, job.maxOutputBytes,
        job.dangerousConfirmed ? 1 : 0,
        enabled ? nextRunAt : null,
        now, now,
      ],
    });
  }

  // ---- alert_channels（D7：有稳定 id，按 id 增改删；旧快照无该段时保持现状；URL/令牌按新 id 上下文重新加密） ----
  const channelStatements: RestoreStatement[] = [];
  let channelAdd = 0;
  let channelUpdate = 0;
  let channelDelete = 0;
  if (coveredChannels) {
    const snapshotChannelIds = new Set(snapshotChannels.map((channel) => channel.id));
    for (const channel of snapshotChannels) {
      const urlEncrypted = await encryptBytes(
        encoder.encode(channel.url), env, accountId, alertChannelUrlContext(channel.id),
      );
      const tokenEncrypted = channel.token === undefined || channel.token === null
        ? null
        : await encryptBytes(encoder.encode(channel.token), env, accountId, alertChannelTokenContext(channel.id));
      const extraJson = channel.extra === undefined || channel.extra === null ? null : JSON.stringify(channel.extra);
      const fields = [
        channel.name, channel.type, urlEncrypted, tokenEncrypted, channel.chatId ?? null,
        channel.template ?? null, extraJson, JSON.stringify(channel.events), channel.enabled ? 1 : 0,
        channel.createdAt, channel.updatedAt,
      ];
      if (currentChannels.has(channel.id)) {
        channelUpdate += 1;
        channelStatements.push({
          sql: `UPDATE alert_channels SET name = ?, type = ?, url_encrypted = ?, token_encrypted = ?, chat_id = ?,
                 template = ?, extra = ?, events = ?, enabled = ?, created_at = ?, updated_at = ?,
                 last_test_at = NULL, last_result = NULL
               WHERE id = ? AND account_id = ?`,
          params: [...fields, channel.id, accountId],
        });
      } else {
        channelAdd += 1;
        channelStatements.push({
          sql: `INSERT INTO alert_channels(id, account_id, name, type, url_encrypted, token_encrypted, chat_id,
                 template, extra, events, enabled, created_at, updated_at, last_test_at, last_result)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
          params: [channel.id, accountId, ...fields],
        });
      }
    }
    for (const id of currentChannels) {
      if (!snapshotChannelIds.has(id)) {
        channelDelete += 1;
        channelStatements.push({ sql: 'DELETE FROM alert_channels WHERE id = ? AND account_id = ?', params: [id, accountId] });
      }
    }
  }

  const post: RestoreStatement[] = [];
  // 证书到期观测绑定恢复前的主机/证书内容：恢复后整体清空当前账户观测，由后续连接/巡检重新观测。
  post.push({ sql: 'DELETE FROM host_certificates WHERE account_id = ?', params: [accountId] });
  // 被删除主机的当前状态缓存一并清理，避免宿主状态/健康状态按已不存在的 host_id 残留悬挂。
  for (const id of deletedHostIds) {
    post.push({ sql: 'DELETE FROM cron_host_status WHERE account_id = ? AND host_id = ?', params: [accountId, id] });
    post.push({ sql: 'DELETE FROM host_health_state WHERE account_id = ? AND host_id = ?', params: [accountId, id] });
  }
  // 账户元数据索引是派生数据：恢复后清除，读取路径按行 updated_at 自愈重建。
  post.push({ sql: 'DELETE FROM account_metadata_index WHERE account_id = ?', params: [accountId] });

  const preview: RestorePreview = {
    hosts: { current: currentHosts.size, snapshot: snapshotHosts.length, toAdd: hostAdd, toUpdate: hostUpdate, toDelete: hostDelete },
    keychain: { current: currentKeys.size, snapshot: snapshotKeys.length, toAdd: keyAdd, toUpdate: keyUpdate, toDelete: keyDelete },
    snippets: coveredSnippets
      ? { current: currentSnippets.size, snapshot: snapshotSnippets.length, toAdd: snippetAdd, toUpdate: snippetUpdate, toDelete: snippetDelete }
      : { current: currentSnippets.size, snapshot: currentSnippets.size, toAdd: 0, toUpdate: 0, toDelete: 0 },
    forwardRules: coveredRules
      ? { current: ruleCount, snapshot: snapshotRules.length, toAdd: snapshotRules.length, toUpdate: 0, toDelete: ruleCount }
      : { current: ruleCount, snapshot: ruleCount, toAdd: 0, toUpdate: 0, toDelete: 0 },
    scheduledJobs: coveredJobs
      ? { current: jobCount, snapshot: snapshotJobs.length, toAdd: snapshotJobs.length, toUpdate: 0, toDelete: jobCount }
      : { current: jobCount, snapshot: jobCount, toAdd: 0, toUpdate: 0, toDelete: 0 },
    alertChannels: coveredChannels
      ? { current: currentChannels.size, snapshot: snapshotChannels.length, toAdd: channelAdd, toUpdate: channelUpdate, toDelete: channelDelete }
      : { current: currentChannels.size, snapshot: currentChannels.size, toAdd: 0, toUpdate: 0, toDelete: 0 },
  };

  const coveredTables: RestoreTableName[] = [
    'hosts',
    'keychain',
    ...(coveredSnippets ? ['snippets' as const] : []),
    ...(coveredRules ? ['forwardRules' as const] : []),
    ...(coveredJobs ? ['scheduledJobs' as const] : []),
    ...(coveredChannels ? ['alertChannels' as const] : []),
  ];

  return {
    preview,
    coveredTables,
    groups: [
      { table: 'keychain', statements: keychainStatements },
      { table: 'hosts', statements: hostStatements },
      { table: 'snippets', statements: snippetStatements },
      { table: 'forward_rules', statements: ruleStatements },
      { table: 'scheduled_jobs', statements: jobStatements },
      { table: 'alert_channels', statements: channelStatements },
    ],
    post,
  };
}

/**
 * 执行恢复计划：按外键顺序分表调用 D1 batch（每表原子），表间失败会留下已恢复的前置表并抛错，
 * 由路由记录失败审计；派生数据（主机证书观测 / 元数据索引）清理尽力而为，失败由读取路径自愈。
 * 恢复只影响当前账户行，且不触碰 audit_log 等快照外表的既有行。
 */
export async function applyRestorePlan(env: Env, plan: RestorePlan): Promise<void> {
  for (const group of plan.groups) {
    if (group.statements.length === 0) continue;
    const prepared = group.statements.map((statement) => env.DB.prepare(statement.sql).bind(...statement.params));
    if (typeof env.DB.batch === 'function') await env.DB.batch(prepared);
    else for (const statement of prepared) await statement.run();
  }
  for (const step of plan.post) {
    try {
      await env.DB.prepare(step.sql).bind(...step.params).run();
    } catch {
      // 派生数据清理失败不影响恢复结果；读取路径/后台孤儿清理会自愈。
    }
  }
}

/**
 * 读取并恢复一份快照（dryRun 只构建摘要不写库）。
 * 只影响当前账户；审计写入由调用方（路由）负责，此函数不触碰 audit_log。
 */
export async function restoreBackupSnapshot(
  env: Env, accountId: string, jobId: string, dryRun: boolean,
): Promise<RestoreResult> {
  const { data } = await readBackupSnapshot(env, accountId, jobId);
  const now = Date.now();
  const plan = await buildRestorePlan(env, accountId, data, now);
  if (dryRun) {
    return { ok: true, dryRun: true, snapshotId: jobId, restoredAt: now, tables: plan.preview, applied: [] };
  }
  await applyRestorePlan(env, plan);
  return { ok: true, dryRun: false, snapshotId: jobId, restoredAt: now, tables: plan.preview, applied: plan.coveredTables };
}

/** 定时备份入口：对持有任一资产（主机/密钥链/片段/转发规则/定时任务/告警渠道）的每个账户执行一次快照（单管理员实例通常只有 1 个账户）。 */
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
     UNION
     SELECT account_id FROM alert_channels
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
