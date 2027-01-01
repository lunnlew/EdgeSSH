/**
 * 浏览器端加密备份格式：与 CLI `edgessh export/import` 兼容。
 * 使用 scrypt(N=32768, r=8, p=1) + AES-256-GCM，AAD 为 `edgessh-backup:v1`；
 * 全部加解密在浏览器内完成，口令与明文不会发送给服务端。
 */
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { bilingual } from '../../../shared/i18n.ts';

export const MAX_BACKUP_BYTES = 32 * 1024 * 1024;
export const MAX_BACKUP_HOSTS = 200;
export const MAX_BACKUP_KEYCHAIN = 100;
export const MAX_BACKUP_JUMP_HOPS = 4;
/** Q1 自动化资产三段的上限：与服务端快照收集上限、写入接口配额一致。 */
export const MAX_BACKUP_SNIPPETS = 200;
export const MAX_BACKUP_FORWARD_RULES = 200;
export const MAX_BACKUP_SCHEDULED_JOBS = 200;
/** 定时任务主机集的结构上限（仅结构校验；1..20 台由服务端创建接口权威校验）。 */
const MAX_BACKUP_SCHEDULED_JOB_HOSTS = 200;

const BACKUP_FORMAT = 'edgessh-backup';
const BACKUP_VERSION = 1;
const DATA_FORMAT = 'edgessh-backup-data';
const DATA_VERSION = 1;
const DATA_FORMAT_PREFIX = /^\s*\{\s*"format"\s*:\s*"edgessh-backup-data"/;
const KDF_PARAMS = { name: 'scrypt', N: 32768, r: 8, p: 1 } as const;
const CIPHER_NAME = 'aes-256-gcm';
const AAD = new TextEncoder().encode('edgessh-backup:v1');
const SESSION_PLACEMENTS = new Set([
  'auto', 'wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me',
]);
const HOST_FIELDS = [
  'id', 'name', 'group', 'host', 'port', 'username', 'authMethod', 'password', 'privateKey',
  'certificate', 'keychainId', 'keyPassphrase', 'initialCommand', 'termType', 'encoding',
  'fingerprint', 'hostCaKey', 'hostPublicKey', 'sessionPlacement',
] as const;
const MAX_HOST_TAGS = 20;
const MAX_HOST_TAG_LENGTH = 32;
const JUMP_FIELDS = [
  'host', 'port', 'username', 'authMethod', 'password', 'privateKey', 'certificate',
  'keychainId', 'keyPassphrase', 'fingerprint', 'hostCaKey',
] as const;
const KEYCHAIN_FIELDS = ['name', 'privateKey', 'passphrase', 'certificate'] as const;
const SNIPPET_FIELDS = ['name', 'command', 'runbook'] as const;
const FORWARD_RULE_FIELDS = ['name', 'hostId', 'port', 'mode'] as const;

export interface BackupJumpData {
  host: string;
  port: number;
  username: string;
  authMethod?: 'password' | 'publickey';
  password?: string;
  privateKey?: string;
  certificate?: string;
  keychainId?: string;
  keyPassphrase?: string;
  fingerprint?: string;
  hostCaKey?: string;
  jump?: BackupJumpData;
}

export interface BackupHostData {
  /** 源主机 ID：仅云端快照数据文件携带，用于恢复时重映射转发规则/定时任务的主机引用；口令备份不含该字段。 */
  id?: string;
  name: string;
  group?: string;
  host: string;
  port: number;
  username: string;
  authMethod?: 'password' | 'publickey';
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
  hostPublicKey?: string;
  tags?: string[];
  sessionPlacement?: string;
  jump?: BackupJumpData;
}

export interface BackupKeychainEntry {
  id: string;
  name: string;
  privateKey: string;
  passphrase?: string;
  certificate?: string;
}

/** 片段 / Runbook 条目（Q1，仅云端快照数据文件携带）。 */
export interface BackupSnippetEntry {
  id: string;
  name: string;
  command: string;
  runbook?: string;
}

/** 转发规则（Q1，仅云端快照数据文件携带）。 */
export interface BackupForwardRuleEntry {
  name: string;
  hostId: string;
  port: number;
  mode: 'trusted' | 'isolated';
}

/** 定时任务（Q1，仅云端快照数据文件携带）。 */
export interface BackupScheduledJobEntry {
  name: string;
  scheduleType: 'interval' | 'cron' | 'once';
  intervalMinutes?: number;
  cronExpr?: string;
  runAt?: number;
  enabled: boolean;
  hostIds: string[];
  command?: string;
  runbookId?: string;
  runbookName?: string;
  params?: Record<string, string>;
  concurrency: number;
  timeoutMs: number;
  taskTimeoutMs: number;
  maxOutputBytes: number;
  dangerousConfirmed: boolean;
}

export interface BackupPayload {
  hosts: BackupHostData[];
  keychain: BackupKeychainEntry[];
  /** 自动化资产三段为可选：旧格式快照（无这三段）导入行为与此前完全一致。 */
  snippets?: BackupSnippetEntry[];
  forwardRules?: BackupForwardRuleEntry[];
  scheduledJobs?: BackupScheduledJobEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 轻量识别云端快照下载的数据文件（edgessh-backup-data）：无需口令即可进入校验/恢复。 */
export function isBackupDataFile(text: string): boolean {
  return typeof text === 'string' && DATA_FORMAT_PREFIX.test(text.slice(0, 256));
}

export function validateBackupPassphrase(passphrase: string): string {
  const length = new TextEncoder().encode(passphrase).length;
  if (typeof passphrase !== 'string' || length < 12 || length > 1024 || passphrase.includes('\0')) {
    throw new Error(bilingual('备份口令必须为 12–1024 字节（UTF-8），且不能包含 NUL 字符。', "The backup passphrase must be 12–1024 UTF-8 bytes and must not contain NUL characters."));
  }
  return passphrase;
}

function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 0x6000; // 24 KiB，3 的倍数，便于分段 btoa 后直接拼接。
  let result = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
    let binary = '';
    for (let index = 0; index < chunk.length; index++) binary += String.fromCharCode(chunk[index]);
    result += btoa(binary);
  }
  return result;
}

function decodeBase64(value: unknown, label: string, expectedLength?: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(MAX_BACKUP_BYTES / 3) * 4
    || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error(bilingual(`备份文件格式无效：${label}。`, `Invalid backup file format: ${label}.`));
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const length = Math.floor((value.length * 3) / 4) - padding;
  if (expectedLength !== undefined && length !== expectedLength) throw new Error(bilingual(`备份文件格式无效：${label}。`, `Invalid backup file format: ${label}.`));
  if (expectedLength === undefined && (length === 0 || length > MAX_BACKUP_BYTES)) throw new Error(bilingual(`备份文件格式无效：${label}。`, `Invalid backup file format: ${label}.`));
  const bytes = new Uint8Array(new ArrayBuffer(length));
  const chunkSize = 4 * 8192;
  let target = 0;
  for (let offset = 0; offset < value.length; offset += chunkSize) {
    let chunk = value.slice(offset, offset + chunkSize);
    if (offset + chunkSize < value.length) chunk = chunk.replace(/=+$/, '');
    const decoded = atob(chunk);
    for (let index = 0; index < decoded.length; index++) bytes[target++] = decoded.charCodeAt(index);
  }
  if (target !== length) throw new Error(bilingual(`备份文件格式无效：${label}。`, `Invalid backup file format: ${label}.`));
  return bytes;
}

async function deriveKey(passphrase: string, salt: Uint8Array): Promise<Uint8Array> {
  return scryptAsync(new TextEncoder().encode(passphrase), salt, {
    N: KDF_PARAMS.N, r: KDF_PARAMS.r, p: KDF_PARAMS.p, dkLen: 32, maxmem: 64 * 1024 * 1024,
  });
}

async function importAesKey(key: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', key as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptBackupPayload(payload: { hosts: unknown[]; keychain: unknown[] }, passphrase: string): Promise<string> {
  validateBackupPassphrase(passphrase);
  const encoder = new TextEncoder();
  const plaintext = encoder.encode(JSON.stringify({
    format: DATA_FORMAT, version: DATA_VERSION, exportedAt: new Date().toISOString(), ...payload,
  }));
  if (plaintext.length > MAX_BACKUP_BYTES) throw new Error(bilingual('备份内容超过 32 MiB 上限。', "The backup exceeds the 32 MiB limit."));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt);
  const aesKey = await importAesKey(key);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: AAD, tagLength: 128 }, aesKey, plaintext,
  ));
  if (encrypted.length < 16) throw new Error(bilingual('备份加密失败。', "Backup encryption failed."));
  const ciphertext = encrypted.subarray(0, encrypted.length - 16);
  const tag = encrypted.subarray(encrypted.length - 16);
  return `${JSON.stringify({
    format: BACKUP_FORMAT, version: BACKUP_VERSION, createdAt: new Date().toISOString(),
    kdf: { ...KDF_PARAMS, salt: encodeBase64(salt) },
    cipher: { name: CIPHER_NAME, iv: encodeBase64(iv), tag: encodeBase64(tag) },
    ciphertext: encodeBase64(ciphertext),
  }, null, 2)}\n`;
}

function sanitizeScalarFields(raw: Record<string, unknown>, fields: readonly string[], label: string): Record<string, string | number> {
  const result: Record<string, string | number> = {};
  for (const field of fields) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) result[field] = value;
    else throw new Error(bilingual(`备份文件无效：${label} 字段 ${field}。`, `Invalid backup file: ${label} field ${field}.`));
  }
  if (typeof result.host === 'string' && (result.host.length < 1 || result.host.length > 253)) throw new Error(bilingual(`备份文件无效：${label} 主机地址。`, `Invalid backup file: ${label} host address.`));
  if (typeof result.port === 'number' && (!Number.isInteger(result.port) || result.port < 1 || result.port > 65535)) throw new Error(bilingual(`备份文件无效：${label} 端口。`, `Invalid backup file: ${label} port.`));
  if (result.username !== undefined && (typeof result.username !== 'string' || result.username.length < 1 || result.username.length > 128)) throw new Error(bilingual(`备份文件无效：${label} 用户名。`, `Invalid backup file: ${label} username.`));
  if (result.authMethod !== undefined && result.authMethod !== 'password' && result.authMethod !== 'publickey') throw new Error(bilingual(`备份文件无效：${label} 认证方式。`, `Invalid backup file: ${label} authentication method.`));
  if (typeof result.password === 'string' && result.password.length > 4096) throw new Error(bilingual(`备份文件无效：${label} 密码。`, `Invalid backup file: ${label} password.`));
  if (typeof result.privateKey === 'string' && result.privateKey.length > 128 * 1024) throw new Error(bilingual(`备份文件无效：${label} 私钥。`, `Invalid backup file: ${label} private key.`));
  if (typeof result.certificate === 'string' && result.certificate.length > 64 * 1024) throw new Error(bilingual(`备份文件无效：${label} 证书。`, `Invalid backup file: ${label} certificate.`));
  if (typeof result.keyPassphrase === 'string' && (result.keyPassphrase.length < 1 || result.keyPassphrase.length > 1024)) throw new Error(bilingual(`备份文件无效：${label} 私钥口令。`, `Invalid backup file: ${label} key passphrase.`));
  if (typeof result.keychainId === 'string' && result.keychainId.length > 64) throw new Error(bilingual(`备份文件无效：${label} 密钥链引用。`, `Invalid backup file: ${label} keychain reference.`));
  if (result.sessionPlacement !== undefined && !SESSION_PLACEMENTS.has(String(result.sessionPlacement))) throw new Error(bilingual(`备份文件无效：${label} 会话机房。`, `Invalid backup file: ${label} session region.`));
  if (typeof result.hostPublicKey === 'string' && (result.hostPublicKey.length < 1 || result.hostPublicKey.length > 8192
    || /[\r\n\0]/.test(result.hostPublicKey))) throw new Error(bilingual(`备份文件无效：${label} 主机公钥。`, `Invalid backup file: ${label} host public key.`));
  return result;
}

function sanitizeHostTags(raw: Record<string, unknown>): string[] | undefined {
  const value = raw.tags;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_HOST_TAGS) throw new Error(bilingual('备份文件无效：主机标签。', 'Invalid backup file: host tags.'));
  const tags: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length < 1 || item.length > MAX_HOST_TAG_LENGTH || /[\u0000-\u001f\u007f]/.test(item)) {
      throw new Error(bilingual('备份文件无效：主机标签。', 'Invalid backup file: host tags.'));
    }
    if (!tags.includes(item)) tags.push(item);
  }
  return tags.length ? tags : undefined;
}

function sanitizeJump(raw: unknown, keychainIds: Set<string>, depth = 0): BackupJumpData {
  if (depth >= MAX_BACKUP_JUMP_HOPS) throw new Error(bilingual('备份文件无效：跳板机链超过 4 跳。', "Invalid backup file: the jump host chain exceeds 4 hops."));
  if (!isRecord(raw)) throw new Error(bilingual('备份文件无效：跳板机条目。', "Invalid backup file: jump host entry."));
  const result = sanitizeScalarFields(raw, JUMP_FIELDS, bilingual('跳板机', "Jump host"));
  if (typeof result.host !== 'string' || typeof result.port !== 'number' || typeof result.username !== 'string' || result.authMethod === undefined) {
    throw new Error(bilingual('备份文件无效：跳板机缺少必要字段。', "Invalid backup file: the jump host is missing required fields."));
  }
  if (typeof result.keychainId === 'string' && !keychainIds.has(result.keychainId)) {
    throw new Error(bilingual('备份文件无效：跳板机引用了不存在的密钥链密钥。', "Invalid backup file: the jump host references a keychain key that does not exist."));
  }
  const jump = raw.jump !== undefined ? sanitizeJump(raw.jump, keychainIds, depth + 1) : undefined;
  return { ...result, ...(jump ? { jump } : {}) } as BackupJumpData;
}

function isBoundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** 片段 / Runbook 库（Q1）：标识唯一，名称/命令/Runbook 文本按写入接口的上限做结构校验。 */
function sanitizeSnippets(raw: unknown): BackupSnippetEntry[] {
  if (!Array.isArray(raw) || raw.length > MAX_BACKUP_SNIPPETS) throw new Error(bilingual('备份片段列表无效或超过 200 条。', "Invalid backup snippet list or more than 200 entries."));
  const ids = new Set<string>();
  return raw.map((entry) => {
    if (!isRecord(entry)) throw new Error(bilingual('备份片段条目无效。', "Invalid backup snippet entry."));
    const id = entry.id;
    if (typeof id !== 'string' || id.length < 1 || id.length > 64 || ids.has(id)) throw new Error(bilingual('备份片段标识无效。', "Invalid backup snippet identifier."));
    ids.add(id);
    const sanitized = sanitizeScalarFields(entry, SNIPPET_FIELDS, bilingual('片段', "snippet"));
    if (typeof sanitized.name !== 'string' || sanitized.name.length < 1 || sanitized.name.length > 80
      || typeof sanitized.command !== 'string' || sanitized.command.length > 8192
      || (sanitized.runbook !== undefined && (typeof sanitized.runbook !== 'string' || sanitized.runbook.length < 1 || sanitized.runbook.length > 32 * 1024))) {
      throw new Error(bilingual('备份片段条目无效。', "Invalid backup snippet entry."));
    }
    return {
      id,
      name: sanitized.name,
      command: sanitized.command,
      ...(typeof sanitized.runbook === 'string' ? { runbook: sanitized.runbook } : {}),
    };
  });
}

/** 转发规则（Q1）：主机引用在恢复时重映射，这里只做结构校验。 */
function sanitizeForwardRules(raw: unknown): BackupForwardRuleEntry[] {
  if (!Array.isArray(raw) || raw.length > MAX_BACKUP_FORWARD_RULES) throw new Error(bilingual('备份转发规则列表无效或超过 200 条。', "Invalid backup forwarding rule list or more than 200 entries."));
  return raw.map((entry) => {
    if (!isRecord(entry)) throw new Error(bilingual('备份转发规则条目无效。', "Invalid backup forwarding rule entry."));
    const sanitized = sanitizeScalarFields(entry, FORWARD_RULE_FIELDS, bilingual('转发规则', "forwarding rule"));
    if (typeof sanitized.name !== 'string' || sanitized.name.length < 1 || sanitized.name.length > 80
      || typeof sanitized.hostId !== 'string' || sanitized.hostId.length < 1 || sanitized.hostId.length > 64
      || typeof sanitized.port !== 'number' || (sanitized.mode !== 'trusted' && sanitized.mode !== 'isolated')) {
      throw new Error(bilingual('备份转发规则条目无效。', "Invalid backup forwarding rule entry."));
    }
    return { name: sanitized.name, hostId: sanitized.hostId, port: sanitized.port, mode: sanitized.mode };
  });
}

/** 定时任务（Q1）：来源（命令 / Runbook 引用）必须恰好一个，数值字段按创建接口的取值范围校验。 */
function sanitizeScheduledJobs(raw: unknown): BackupScheduledJobEntry[] {
  if (!Array.isArray(raw) || raw.length > MAX_BACKUP_SCHEDULED_JOBS) throw new Error(bilingual('备份定时任务列表无效或超过 200 个。', "Invalid backup scheduled task list or more than 200 entries."));
  return raw.map((entry) => {
    if (!isRecord(entry)) throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
    if (typeof entry.name !== 'string' || entry.name.length < 1 || entry.name.length > 80) throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
    let intervalMinutes: number | undefined;
    let cronExpr: string | undefined;
    let runAt: number | undefined;
    if (entry.scheduleType === 'interval') {
      if (!isBoundedInteger(entry.intervalMinutes, 1, 7 * 24 * 60)) throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
      intervalMinutes = entry.intervalMinutes;
    } else if (entry.scheduleType === 'cron') {
      if (typeof entry.cronExpr !== 'string' || entry.cronExpr.length < 1 || entry.cronExpr.length > 64) throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
      cronExpr = entry.cronExpr;
    } else if (entry.scheduleType === 'once') {
      if (!isBoundedInteger(entry.runAt, 1, 4_102_444_800_000)) throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
      runAt = entry.runAt;
    } else {
      throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
    }
    const scheduleType = entry.scheduleType;
    if (typeof entry.enabled !== 'boolean' || typeof entry.dangerousConfirmed !== 'boolean') throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
    const enabled = entry.enabled;
    const dangerousConfirmed = entry.dangerousConfirmed;
    if (!Array.isArray(entry.hostIds) || entry.hostIds.length < 1 || entry.hostIds.length > MAX_BACKUP_SCHEDULED_JOB_HOSTS
      || entry.hostIds.some((id) => typeof id !== 'string' || id.length < 1 || id.length > 64)) {
      throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
    }
    const hostIds = entry.hostIds as string[];
    const hasCommand = entry.command !== undefined;
    const hasRunbook = entry.runbookId !== undefined;
    if (hasCommand === hasRunbook) throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
    if (hasCommand && (typeof entry.command !== 'string' || entry.command.length < 1 || entry.command.length > 4096)) {
      throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
    }
    if (hasRunbook && (typeof entry.runbookId !== 'string' || entry.runbookId.length < 1 || entry.runbookId.length > 64)) {
      throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
    }
    if (entry.runbookName !== undefined && (typeof entry.runbookName !== 'string' || entry.runbookName.length < 1 || entry.runbookName.length > 80)) {
      throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
    }
    let params: Record<string, string> | undefined;
    if (entry.params !== undefined) {
      if (!isRecord(entry.params) || Object.keys(entry.params).length > 64) throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
      params = {};
      for (const [key, value] of Object.entries(entry.params)) {
        if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key) || key === '__proto__' || key === 'constructor' || key === 'prototype'
          || typeof value !== 'string' || value.length > 4096) {
          throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
        }
        params[key] = value;
      }
    }
    const concurrency = entry.concurrency;
    const timeoutMs = entry.timeoutMs;
    const taskTimeoutMs = entry.taskTimeoutMs;
    const maxOutputBytes = entry.maxOutputBytes;
    if (!isBoundedInteger(concurrency, 1, 5) || !isBoundedInteger(timeoutMs, 1_000, 600_000)
      || !isBoundedInteger(taskTimeoutMs, 1_000, 300_000) || !isBoundedInteger(maxOutputBytes, 1, 256 * 1024)) {
      throw new Error(bilingual('备份定时任务条目无效。', "Invalid backup scheduled task entry."));
    }
    return {
      name: entry.name,
      scheduleType,
      ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
      ...(cronExpr !== undefined ? { cronExpr } : {}),
      ...(runAt !== undefined ? { runAt } : {}),
      enabled,
      hostIds: [...hostIds],
      ...(hasCommand ? { command: entry.command as string } : { runbookId: entry.runbookId as string }),
      ...(typeof entry.runbookName === 'string' ? { runbookName: entry.runbookName } : {}),
      ...(params ? { params } : {}),
      concurrency,
      timeoutMs,
      taskTimeoutMs,
      maxOutputBytes,
      dangerousConfirmed,
    };
  });
}

export function sanitizeBackupData(raw: unknown): BackupPayload {
  if (!isRecord(raw) || raw.format !== DATA_FORMAT || raw.version !== DATA_VERSION) throw new Error(bilingual('备份数据格式无效。', "Invalid backup data format."));
  if (!Array.isArray(raw.hosts) || raw.hosts.length > MAX_BACKUP_HOSTS) throw new Error(bilingual('备份主机列表无效或超过 200 台。', "Invalid backup host list or more than 200 hosts."));
  if (!Array.isArray(raw.keychain) || raw.keychain.length > MAX_BACKUP_KEYCHAIN) throw new Error(bilingual('备份密钥链列表无效或超过 100 个。', "Invalid backup keychain list or more than 100 keys."));
  const keychain: BackupKeychainEntry[] = [];
  const keychainIds = new Set<string>();
  for (const entry of raw.keychain) {
    if (!isRecord(entry)) throw new Error(bilingual('备份密钥链条目无效。', "Invalid backup keychain entry."));
    const id = entry.id;
    if (typeof id !== 'string' || id.length < 1 || id.length > 64 || keychainIds.has(id)) throw new Error(bilingual('备份密钥链标识无效。', "Invalid backup keychain identifier."));
    const sanitized = sanitizeScalarFields(entry, KEYCHAIN_FIELDS, bilingual('密钥链条目', "keychain entry"));
    if (typeof sanitized.name !== 'string' || sanitized.name.length < 1 || sanitized.name.length > 80
      || typeof sanitized.privateKey !== 'string' || sanitized.privateKey.length < 1 || sanitized.privateKey.length > 64 * 1024) {
      throw new Error(bilingual('备份密钥链条目无效。', "Invalid backup keychain entry."));
    }
    if (typeof sanitized.passphrase === 'string' && (sanitized.passphrase.length < 1 || sanitized.passphrase.length > 1024)) throw new Error(bilingual('备份密钥链条目无效。', "Invalid backup keychain entry."));
    if (typeof sanitized.certificate === 'string' && sanitized.certificate.length > 64 * 1024) throw new Error(bilingual('备份密钥链条目无效。', "Invalid backup keychain entry."));
    keychainIds.add(id);
    keychain.push({
      id,
      name: sanitized.name,
      privateKey: sanitized.privateKey,
      ...(typeof sanitized.passphrase === 'string' ? { passphrase: sanitized.passphrase } : {}),
      ...(typeof sanitized.certificate === 'string' ? { certificate: sanitized.certificate } : {}),
    });
  }
  const hostIds = new Set<string>();
  const hosts: BackupHostData[] = raw.hosts.map((entry) => {
    if (!isRecord(entry)) throw new Error(bilingual('备份主机条目无效。', "Invalid backup host entry."));
    const sanitized = sanitizeScalarFields(entry, HOST_FIELDS, bilingual('主机', "host"));
    if (typeof sanitized.name !== 'string' || sanitized.name.length < 1 || sanitized.name.length > 80
      || typeof sanitized.group !== 'string' || sanitized.group.length > 40
      || typeof sanitized.host !== 'string' || typeof sanitized.port !== 'number'
      || typeof sanitized.username !== 'string' || (sanitized.authMethod !== 'password' && sanitized.authMethod !== 'publickey')
      || typeof sanitized.initialCommand !== 'string' || sanitized.initialCommand.length > 4096
      || typeof sanitized.termType !== 'string' || sanitized.termType.length > 64
      || typeof sanitized.encoding !== 'string' || sanitized.encoding.length > 20
      || typeof sanitized.fingerprint !== 'string' || sanitized.fingerprint.length > 128) {
      throw new Error(bilingual('备份主机条目无效。', "Invalid backup host entry."));
    }
    if (sanitized.id !== undefined) {
      if (typeof sanitized.id !== 'string' || sanitized.id.length < 1 || sanitized.id.length > 64 || hostIds.has(sanitized.id)) {
        throw new Error(bilingual('备份主机标识无效。', "Invalid backup host identifier."));
      }
      hostIds.add(sanitized.id);
    }
    if (typeof sanitized.keychainId === 'string' && !keychainIds.has(sanitized.keychainId)) {
      throw new Error(bilingual('备份文件无效：主机引用了不存在的密钥链密钥。', "Invalid backup file: the host references a keychain key that does not exist."));
    }
    const jump = entry.jump !== undefined ? sanitizeJump(entry.jump, keychainIds) : undefined;
    const tags = sanitizeHostTags(entry);
    return { ...sanitized, ...(tags ? { tags } : {}), ...(jump ? { jump } : {}) } as BackupHostData;
  });
  return {
    keychain,
    hosts,
    // 自动化资产三段仅在存在时校验并返回：旧格式快照没有这三段，导入行为保持不变。
    ...(raw.snippets !== undefined ? { snippets: sanitizeSnippets(raw.snippets) } : {}),
    ...(raw.forwardRules !== undefined ? { forwardRules: sanitizeForwardRules(raw.forwardRules) } : {}),
    ...(raw.scheduledJobs !== undefined ? { scheduledJobs: sanitizeScheduledJobs(raw.scheduledJobs) } : {}),
  };
}

export async function decryptBackupText(text: string, passphrase: string): Promise<BackupPayload> {
  if (typeof text !== 'string' || new TextEncoder().encode(text).length > MAX_BACKUP_BYTES) {
    throw new Error(bilingual('备份文件过大或格式无效。', "The backup file is too large or has an invalid format."));
  }
  let envelope: unknown;
  try { envelope = JSON.parse(text); } catch { throw new Error(bilingual('备份文件不是有效的 JSON。', "The backup file is not valid JSON.")); }
  // 云端加密备份（C5）下载的数据文件（edgessh-backup-data）已在服务端用部署密钥解密：
  // 无需口令，直接进入与口令备份相同的字段白名单/引用/跳板链校验。
  if (isRecord(envelope) && envelope.format === DATA_FORMAT) return sanitizeBackupData(envelope);
  validateBackupPassphrase(passphrase);
  if (!isRecord(envelope) || envelope.format !== BACKUP_FORMAT || envelope.version !== BACKUP_VERSION) {
    throw new Error(bilingual('不支持的备份文件格式。', "Unsupported backup file format."));
  }
  const kdf = envelope.kdf;
  if (!isRecord(kdf) || kdf.name !== KDF_PARAMS.name || kdf.N !== KDF_PARAMS.N || kdf.r !== KDF_PARAMS.r || kdf.p !== KDF_PARAMS.p) {
    throw new Error(bilingual('不支持的备份 KDF 参数。', "Unsupported backup KDF parameters."));
  }
  const cipher = envelope.cipher;
  if (!isRecord(cipher) || cipher.name !== CIPHER_NAME) throw new Error(bilingual('不支持的备份加密算法。', "Unsupported backup encryption algorithm."));
  const salt = decodeBase64(kdf.salt, 'salt', 16);
  const iv = decodeBase64(cipher.iv, 'IV', 12);
  const tag = decodeBase64(cipher.tag, 'tag', 16);
  const ciphertext = decodeBase64(envelope.ciphertext, 'ciphertext');
  const combined = new Uint8Array(new ArrayBuffer(ciphertext.length + tag.length));
  combined.set(ciphertext);
  combined.set(tag, ciphertext.length);
  let plaintext: Uint8Array;
  try {
    const key = await deriveKey(passphrase, salt);
    const aesKey = await importAesKey(key);
    plaintext = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: AAD, tagLength: 128 }, aesKey, combined,
    ));
  } catch {
    throw new Error(bilingual('备份口令错误或备份文件已损坏。', "The backup passphrase is wrong or the backup file is corrupted."));
  }
  let data: unknown;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)); }
  catch { throw new Error(bilingual('备份数据格式无效。', "Invalid backup data format.")); }
  return sanitizeBackupData(data);
}
