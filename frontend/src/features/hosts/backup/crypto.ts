/**
 * 浏览器端加密备份格式：与 CLI `edgessh export/import` 兼容。
 * 使用 scrypt(N=32768, r=8, p=1) + AES-256-GCM，AAD 为 `edgessh-backup:v1`；
 * 全部加解密在浏览器内完成，口令与明文不会发送给服务端。
 */
import { scryptAsync } from '@noble/hashes/scrypt.js';

export const MAX_BACKUP_BYTES = 32 * 1024 * 1024;
export const MAX_BACKUP_HOSTS = 200;
export const MAX_BACKUP_KEYCHAIN = 100;
export const MAX_BACKUP_JUMP_HOPS = 4;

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
  'name', 'group', 'host', 'port', 'username', 'authMethod', 'password', 'privateKey',
  'certificate', 'keychainId', 'keyPassphrase', 'initialCommand', 'termType', 'encoding',
  'fingerprint', 'hostCaKey', 'sessionPlacement',
] as const;
const JUMP_FIELDS = [
  'host', 'port', 'username', 'authMethod', 'password', 'privateKey', 'certificate',
  'keychainId', 'keyPassphrase', 'fingerprint', 'hostCaKey',
] as const;
const KEYCHAIN_FIELDS = ['name', 'privateKey', 'passphrase', 'certificate'] as const;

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

export interface BackupPayload {
  hosts: BackupHostData[];
  keychain: BackupKeychainEntry[];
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
    throw new Error('备份口令必须为 12–1024 字节（UTF-8），且不能包含 NUL 字符。');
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
    throw new Error(`备份文件格式无效：${label}。`);
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const length = Math.floor((value.length * 3) / 4) - padding;
  if (expectedLength !== undefined && length !== expectedLength) throw new Error(`备份文件格式无效：${label}。`);
  if (expectedLength === undefined && (length === 0 || length > MAX_BACKUP_BYTES)) throw new Error(`备份文件格式无效：${label}。`);
  const bytes = new Uint8Array(new ArrayBuffer(length));
  const chunkSize = 4 * 8192;
  let target = 0;
  for (let offset = 0; offset < value.length; offset += chunkSize) {
    let chunk = value.slice(offset, offset + chunkSize);
    if (offset + chunkSize < value.length) chunk = chunk.replace(/=+$/, '');
    const decoded = atob(chunk);
    for (let index = 0; index < decoded.length; index++) bytes[target++] = decoded.charCodeAt(index);
  }
  if (target !== length) throw new Error(`备份文件格式无效：${label}。`);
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
  if (plaintext.length > MAX_BACKUP_BYTES) throw new Error('备份内容超过 32 MiB 上限。');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt);
  const aesKey = await importAesKey(key);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: AAD, tagLength: 128 }, aesKey, plaintext,
  ));
  if (encrypted.length < 16) throw new Error('备份加密失败。');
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
    else throw new Error(`备份文件无效：${label} 字段 ${field}。`);
  }
  if (typeof result.host === 'string' && (result.host.length < 1 || result.host.length > 253)) throw new Error(`备份文件无效：${label} 主机地址。`);
  if (typeof result.port === 'number' && (!Number.isInteger(result.port) || result.port < 1 || result.port > 65535)) throw new Error(`备份文件无效：${label} 端口。`);
  if (result.username !== undefined && (typeof result.username !== 'string' || result.username.length < 1 || result.username.length > 128)) throw new Error(`备份文件无效：${label} 用户名。`);
  if (result.authMethod !== undefined && result.authMethod !== 'password' && result.authMethod !== 'publickey') throw new Error(`备份文件无效：${label} 认证方式。`);
  if (typeof result.password === 'string' && result.password.length > 4096) throw new Error(`备份文件无效：${label} 密码。`);
  if (typeof result.privateKey === 'string' && result.privateKey.length > 128 * 1024) throw new Error(`备份文件无效：${label} 私钥。`);
  if (typeof result.certificate === 'string' && result.certificate.length > 64 * 1024) throw new Error(`备份文件无效：${label} 证书。`);
  if (typeof result.keyPassphrase === 'string' && (result.keyPassphrase.length < 1 || result.keyPassphrase.length > 1024)) throw new Error(`备份文件无效：${label} 私钥口令。`);
  if (typeof result.keychainId === 'string' && result.keychainId.length > 64) throw new Error(`备份文件无效：${label} 密钥链引用。`);
  if (result.sessionPlacement !== undefined && !SESSION_PLACEMENTS.has(String(result.sessionPlacement))) throw new Error(`备份文件无效：${label} 会话机房。`);
  return result;
}

function sanitizeJump(raw: unknown, keychainIds: Set<string>, depth = 0): BackupJumpData {
  if (depth >= MAX_BACKUP_JUMP_HOPS) throw new Error('备份文件无效：跳板机链超过 4 跳。');
  if (!isRecord(raw)) throw new Error('备份文件无效：跳板机条目。');
  const result = sanitizeScalarFields(raw, JUMP_FIELDS, '跳板机');
  if (typeof result.host !== 'string' || typeof result.port !== 'number' || typeof result.username !== 'string' || result.authMethod === undefined) {
    throw new Error('备份文件无效：跳板机缺少必要字段。');
  }
  if (typeof result.keychainId === 'string' && !keychainIds.has(result.keychainId)) {
    throw new Error('备份文件无效：跳板机引用了不存在的密钥链密钥。');
  }
  const jump = raw.jump !== undefined ? sanitizeJump(raw.jump, keychainIds, depth + 1) : undefined;
  return { ...result, ...(jump ? { jump } : {}) } as BackupJumpData;
}

export function sanitizeBackupData(raw: unknown): BackupPayload {
  if (!isRecord(raw) || raw.format !== DATA_FORMAT || raw.version !== DATA_VERSION) throw new Error('备份数据格式无效。');
  if (!Array.isArray(raw.hosts) || raw.hosts.length > MAX_BACKUP_HOSTS) throw new Error('备份主机列表无效或超过 200 台。');
  if (!Array.isArray(raw.keychain) || raw.keychain.length > MAX_BACKUP_KEYCHAIN) throw new Error('备份密钥链列表无效或超过 100 个。');
  const keychain: BackupKeychainEntry[] = [];
  const keychainIds = new Set<string>();
  for (const entry of raw.keychain) {
    if (!isRecord(entry)) throw new Error('备份密钥链条目无效。');
    const id = entry.id;
    if (typeof id !== 'string' || id.length < 1 || id.length > 64 || keychainIds.has(id)) throw new Error('备份密钥链标识无效。');
    const sanitized = sanitizeScalarFields(entry, KEYCHAIN_FIELDS, '密钥链条目');
    if (typeof sanitized.name !== 'string' || sanitized.name.length < 1 || sanitized.name.length > 80
      || typeof sanitized.privateKey !== 'string' || sanitized.privateKey.length < 1 || sanitized.privateKey.length > 64 * 1024) {
      throw new Error('备份密钥链条目无效。');
    }
    if (typeof sanitized.passphrase === 'string' && (sanitized.passphrase.length < 1 || sanitized.passphrase.length > 1024)) throw new Error('备份密钥链条目无效。');
    if (typeof sanitized.certificate === 'string' && sanitized.certificate.length > 64 * 1024) throw new Error('备份密钥链条目无效。');
    keychainIds.add(id);
    keychain.push({
      id,
      name: sanitized.name,
      privateKey: sanitized.privateKey,
      ...(typeof sanitized.passphrase === 'string' ? { passphrase: sanitized.passphrase } : {}),
      ...(typeof sanitized.certificate === 'string' ? { certificate: sanitized.certificate } : {}),
    });
  }
  const hosts: BackupHostData[] = raw.hosts.map((entry) => {
    if (!isRecord(entry)) throw new Error('备份主机条目无效。');
    const sanitized = sanitizeScalarFields(entry, HOST_FIELDS, '主机');
    if (typeof sanitized.name !== 'string' || sanitized.name.length < 1 || sanitized.name.length > 80
      || typeof sanitized.group !== 'string' || sanitized.group.length > 40
      || typeof sanitized.host !== 'string' || typeof sanitized.port !== 'number'
      || typeof sanitized.username !== 'string' || (sanitized.authMethod !== 'password' && sanitized.authMethod !== 'publickey')
      || typeof sanitized.initialCommand !== 'string' || sanitized.initialCommand.length > 4096
      || typeof sanitized.termType !== 'string' || sanitized.termType.length > 64
      || typeof sanitized.encoding !== 'string' || sanitized.encoding.length > 20
      || typeof sanitized.fingerprint !== 'string' || sanitized.fingerprint.length > 128) {
      throw new Error('备份主机条目无效。');
    }
    if (typeof sanitized.keychainId === 'string' && !keychainIds.has(sanitized.keychainId)) {
      throw new Error('备份文件无效：主机引用了不存在的密钥链密钥。');
    }
    const jump = entry.jump !== undefined ? sanitizeJump(entry.jump, keychainIds) : undefined;
    return { ...sanitized, ...(jump ? { jump } : {}) } as BackupHostData;
  });
  return { keychain, hosts };
}

export async function decryptBackupText(text: string, passphrase: string): Promise<BackupPayload> {
  if (typeof text !== 'string' || new TextEncoder().encode(text).length > MAX_BACKUP_BYTES) {
    throw new Error('备份文件过大或格式无效。');
  }
  let envelope: unknown;
  try { envelope = JSON.parse(text); } catch { throw new Error('备份文件不是有效的 JSON。'); }
  // 云端加密备份（C5）下载的数据文件（edgessh-backup-data）已在服务端用部署密钥解密：
  // 无需口令，直接进入与口令备份相同的字段白名单/引用/跳板链校验。
  if (isRecord(envelope) && envelope.format === DATA_FORMAT) return sanitizeBackupData(envelope);
  validateBackupPassphrase(passphrase);
  if (!isRecord(envelope) || envelope.format !== BACKUP_FORMAT || envelope.version !== BACKUP_VERSION) {
    throw new Error('不支持的备份文件格式。');
  }
  const kdf = envelope.kdf;
  if (!isRecord(kdf) || kdf.name !== KDF_PARAMS.name || kdf.N !== KDF_PARAMS.N || kdf.r !== KDF_PARAMS.r || kdf.p !== KDF_PARAMS.p) {
    throw new Error('不支持的备份 KDF 参数。');
  }
  const cipher = envelope.cipher;
  if (!isRecord(cipher) || cipher.name !== CIPHER_NAME) throw new Error('不支持的备份加密算法。');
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
    throw new Error('备份口令错误或备份文件已损坏。');
  }
  let data: unknown;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)); }
  catch { throw new Error('备份数据格式无效。'); }
  return sanitizeBackupData(data);
}
