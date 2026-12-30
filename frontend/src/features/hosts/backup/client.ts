/**
 * 浏览器端加密备份/恢复：复用现有受认证 API，顺序读写，不新增后端表或定时任务。
 * 备份文件格式与 CLI `edgessh export/import` 一致。
 */
import {
  decryptBackupText, encryptBackupPayload, isBackupDataFile, MAX_BACKUP_HOSTS, MAX_BACKUP_KEYCHAIN,
  validateBackupPassphrase, type BackupHostData, type BackupJumpData, type BackupKeychainEntry,
} from './crypto';
import { api, exportKeychainKey, hostCredentials, hostJumpCredentials, listHosts, type KeychainKey } from '../../../shared/cloud-api';
import type { CloudHost, CloudHostJump } from '../../../../../src/shared/host-contracts';

const MAX_JUMP_HOPS = 4;
const SESSION_PLACEMENTS = new Set([
  'auto', 'wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me',
]);

type BackupProgress = (message: string) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function collectKeychainBackup(onProgress?: BackupProgress): Promise<BackupKeychainEntry[]> {
  const { keys } = await api<{ keys: KeychainKey[] }>('/api/keychain');
  if (!Array.isArray(keys)) throw new Error('密钥链接口返回无效。');
  if (keys.length > MAX_BACKUP_KEYCHAIN) throw new Error(`密钥链包含超过 ${MAX_BACKUP_KEYCHAIN} 个密钥，无法备份。`);
  const result: BackupKeychainEntry[] = [];
  for (const [index, key] of keys.entries()) {
    if (!isRecord(key) || typeof key.id !== 'string' || typeof key.name !== 'string') throw new Error('密钥链元数据无效。');
    onProgress?.(`正在读取密钥链 ${index + 1} / ${keys.length}…`);
    const secret = await exportKeychainKey(key.id);
    if (!isRecord(secret) || typeof secret.privateKey !== 'string') throw new Error('密钥链导出返回无效。');
    result.push({
      id: key.id,
      name: key.name,
      privateKey: secret.privateKey,
      ...(typeof secret.passphrase === 'string' ? { passphrase: secret.passphrase } : {}),
      ...(typeof secret.certificate === 'string' ? { certificate: secret.certificate } : {}),
    });
  }
  return result;
}

function buildJumpExport(hops: Array<{ metadata: CloudHostJump; credential: Record<string, unknown> }>): BackupJumpData | undefined {
  let nested: BackupJumpData | undefined;
  for (let index = hops.length - 1; index >= 0; index--) {
    const { metadata, credential } = hops[index];
    const authMethod = metadata.authMethod;
    if (authMethod !== 'password' && authMethod !== 'publickey') throw new Error('跳板机认证方式无效。');
    const keychainId = (typeof credential.keychainId === 'string' ? credential.keychainId : undefined) ?? metadata.keychainId;
    const certificate = (typeof credential.certificate === 'string' ? credential.certificate : undefined) ?? metadata.certificate;
    const payload: BackupJumpData = {
      host: metadata.host, port: metadata.port, username: metadata.username, authMethod,
      ...(typeof metadata.fingerprint === 'string' && metadata.fingerprint ? { fingerprint: metadata.fingerprint } : {}),
      ...(typeof metadata.hostCaKey === 'string' && metadata.hostCaKey ? { hostCaKey: metadata.hostCaKey } : {}),
      ...(authMethod === 'publickey'
        ? (keychainId
          ? { keychainId, ...(typeof certificate === 'string' && certificate ? { certificate } : {}) }
          : {
            privateKey: typeof credential.privateKey === 'string' ? credential.privateKey : '',
            ...(typeof credential.keyPassphrase === 'string' ? { keyPassphrase: credential.keyPassphrase } : {}),
            ...(typeof certificate === 'string' && certificate ? { certificate } : {}),
          })
        : { password: typeof credential.password === 'string' ? credential.password : '' }),
      ...(nested ? { jump: nested } : {}),
    };
    if (authMethod === 'publickey' && !keychainId && typeof credential.privateKey !== 'string') throw new Error('导出失败：跳板机缺少私钥。');
    if (authMethod === 'password' && typeof credential.password !== 'string') throw new Error('导出失败：跳板机缺少密码。');
    nested = payload;
  }
  return nested;
}

async function collectHostsBackup(onProgress?: BackupProgress): Promise<BackupHostData[]> {
  const hosts = await listHosts();
  if (!Array.isArray(hosts)) throw new Error('主机接口返回无效。');
  if (hosts.length > MAX_BACKUP_HOSTS) throw new Error(`主机数量超过 ${MAX_BACKUP_HOSTS} 台，无法备份。`);
  const result: BackupHostData[] = [];
  for (const [index, host] of hosts.entries()) {
    if (!isRecord(host) || typeof host.id !== 'string' || typeof host.host !== 'string' || typeof host.name !== 'string') {
      throw new Error('主机元数据无效。');
    }
    onProgress?.(`正在读取主机 ${index + 1} / ${hosts.length}：${host.name}`);
    const credential = await hostCredentials(host.id) as Record<string, unknown>;
    if (!isRecord(credential)) throw new Error('主机凭据接口返回无效。');
    const hops: Array<{ metadata: CloudHostJump; credential: Record<string, unknown> }> = [];
    let hop: CloudHostJump | undefined = host.jump;
    for (let hopIndex = 0; hop !== undefined; hopIndex++) {
      if (!isRecord(hop)) throw new Error('跳板机元数据无效。');
      const hopCredential = await hostJumpCredentials(host.id, hopIndex) as Record<string, unknown>;
      if (!isRecord(hopCredential)) throw new Error('跳板机凭据接口返回无效。');
      hops.push({ metadata: hop, credential: hopCredential });
      hop = hop.jump;
      if (hopIndex + 1 > MAX_JUMP_HOPS) throw new Error('跳板机链超过 4 跳。');
    }
    const keychainId = (typeof credential.keychainId === 'string' ? credential.keychainId : undefined) ?? host.keychainId;
    const certificate = (typeof credential.certificate === 'string' ? credential.certificate : undefined) ?? host.certificate;
    const authMethod = host.authMethod;
    if (authMethod !== 'password' && authMethod !== 'publickey') throw new Error('主机认证方式无效。');
    const payload: BackupHostData = {
      name: host.name,
      group: typeof host.group === 'string' ? host.group : '',
      host: host.host,
      port: host.port,
      username: host.username,
      authMethod,
      initialCommand: typeof host.initialCommand === 'string' ? host.initialCommand : '',
      termType: typeof host.termType === 'string' ? host.termType : 'xterm-256color',
      encoding: typeof host.encoding === 'string' ? host.encoding : 'utf-8',
      fingerprint: typeof host.fingerprint === 'string' ? host.fingerprint : '',
      ...(typeof host.hostCaKey === 'string' && host.hostCaKey ? { hostCaKey: host.hostCaKey } : {}),
      ...(typeof host.sessionPlacement === 'string' && SESSION_PLACEMENTS.has(host.sessionPlacement)
        ? { sessionPlacement: host.sessionPlacement } : {}),
      ...(authMethod === 'publickey'
        ? (keychainId
          ? { keychainId, ...(typeof certificate === 'string' && certificate ? { certificate } : {}) }
          : {
            privateKey: typeof credential.privateKey === 'string' ? credential.privateKey : '',
            ...(typeof credential.keyPassphrase === 'string' ? { keyPassphrase: credential.keyPassphrase } : {}),
            ...(typeof certificate === 'string' && certificate ? { certificate } : {}),
          })
        : { password: typeof credential.password === 'string' ? credential.password : '' }),
    };
    if (authMethod === 'publickey' && !keychainId && typeof credential.privateKey !== 'string') throw new Error('导出失败：主机缺少私钥。');
    if (authMethod === 'password' && typeof credential.password !== 'string') throw new Error('导出失败：主机缺少密码。');
    const jump = hops.length ? buildJumpExport(hops) : undefined;
    if (jump) payload.jump = jump;
    result.push(payload);
  }
  return result;
}

export interface BrowserBackupResult {
  text: string;
  hosts: number;
  keychain: number;
  createdAt: string;
}

export async function createBrowserBackup(passphrase: string, onProgress?: BackupProgress): Promise<BrowserBackupResult> {
  validateBackupPassphrase(passphrase);
  const keychain = await collectKeychainBackup(onProgress);
  const hosts = await collectHostsBackup(onProgress);
  onProgress?.('正在本地加密备份…');
  const createdAt = new Date().toISOString();
  const text = await encryptBackupPayload({ hosts, keychain }, passphrase);
  return { text, hosts: hosts.length, keychain: keychain.length, createdAt };
}

export interface BrowserRestoreResult {
  dryRun: boolean;
  hosts: number;
  keychain: number;
  restoredHosts: number;
  restoredKeychain: number;
}

function remapJump(jump: BackupJumpData, mapping: Map<string, string>): BackupJumpData {
  const copy: BackupJumpData = { ...jump };
  if (copy.keychainId !== undefined) {
    const mapped = mapping.get(copy.keychainId);
    if (!mapped) throw new Error('恢复失败：备份引用了不存在的密钥链密钥。');
    copy.keychainId = mapped;
  }
  if (copy.jump) copy.jump = remapJump(copy.jump, mapping);
  return copy;
}

function remapHost(host: BackupHostData, mapping: Map<string, string>): BackupHostData {
  const copy: BackupHostData = { ...host };
  if (copy.keychainId !== undefined) {
    const mapped = mapping.get(copy.keychainId);
    if (!mapped) throw new Error('恢复失败：备份引用了不存在的密钥链密钥。');
    copy.keychainId = mapped;
  }
  if (copy.jump) copy.jump = remapJump(copy.jump, mapping);
  return copy;
}

export async function restoreBrowserBackup(text: string, passphrase: string, options: {
  dryRun?: boolean;
  onProgress?: BackupProgress;
} = {}): Promise<BrowserRestoreResult> {
  // 云端快照数据文件（edgessh-backup-data）无需口令；口令备份仍按 12–1024 字节校验。
  if (!isBackupDataFile(text)) validateBackupPassphrase(passphrase);
  options.onProgress?.('正在本地解密并校验备份…');
  const data = await decryptBackupText(text, passphrase);
  if (options.dryRun) {
    return {
      dryRun: true, hosts: data.hosts.length, keychain: data.keychain.length, restoredHosts: 0, restoredKeychain: 0,
    };
  }
  const mapping = new Map<string, string>();
  for (const [index, entry] of data.keychain.entries()) {
    options.onProgress?.(`正在恢复密钥链 ${index + 1} / ${data.keychain.length}…`);
    const response = await api<{ key?: KeychainKey }>('/api/keychain', 'POST', {
      name: entry.name, privateKey: entry.privateKey,
      ...(entry.passphrase !== undefined ? { passphrase: entry.passphrase } : {}),
      ...(entry.certificate !== undefined ? { certificate: entry.certificate } : {}),
    });
    if (!isRecord(response) || !isRecord(response.key) || typeof response.key.id !== 'string') {
      throw new Error('密钥链恢复接口返回无效。');
    }
    mapping.set(entry.id, response.key.id);
  }
  let restoredHosts = 0;
  for (const [index, host] of data.hosts.entries()) {
    options.onProgress?.(`正在恢复主机 ${index + 1} / ${data.hosts.length}：${host.name}`);
    try {
      await api('/api/hosts', 'POST', remapHost(host, mapping));
      restoredHosts++;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`恢复第 ${index + 1} 台主机「${host.name}」失败（已恢复 ${restoredHosts} 台主机、${mapping.size} 个密钥）：${detail}`);
    }
  }
  return {
    dryRun: false, hosts: data.hosts.length, keychain: data.keychain.length,
    restoredHosts, restoredKeychain: mapping.size,
  };
}
