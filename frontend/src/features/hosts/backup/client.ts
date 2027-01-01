/**
 * 浏览器端加密备份/恢复：复用现有受认证 API，顺序读写，不新增后端表或定时任务。
 * 备份文件格式与 CLI `edgessh export/import` 一致。
 */
import { bilingual } from '../../../shared/i18n.ts';
import {
  decryptBackupText, encryptBackupPayload, isBackupDataFile, MAX_BACKUP_HOSTS, MAX_BACKUP_KEYCHAIN,
  validateBackupPassphrase, type BackupHostData, type BackupJumpData, type BackupKeychainEntry,
  type BackupScheduledJobEntry,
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
  if (!Array.isArray(keys)) throw new Error(bilingual('密钥链接口返回无效。', "The keychain endpoint returned an invalid response."));
  if (keys.length > MAX_BACKUP_KEYCHAIN) throw new Error(bilingual(`密钥链包含超过 ${MAX_BACKUP_KEYCHAIN} 个密钥，无法备份。`, `The keychain contains more than ${MAX_BACKUP_KEYCHAIN} keys and cannot be backed up.`));
  const result: BackupKeychainEntry[] = [];
  for (const [index, key] of keys.entries()) {
    if (!isRecord(key) || typeof key.id !== 'string' || typeof key.name !== 'string') throw new Error(bilingual('密钥链元数据无效。', "Invalid keychain metadata."));
    onProgress?.(bilingual(`正在读取密钥链 ${index + 1} / ${keys.length}…`, `Reading key ${index + 1} / ${keys.length}…`));
    const secret = await exportKeychainKey(key.id);
    if (!isRecord(secret) || typeof secret.privateKey !== 'string') throw new Error(bilingual('密钥链导出返回无效。', "The keychain export returned invalid data."));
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
    if (authMethod !== 'password' && authMethod !== 'publickey') throw new Error(bilingual('跳板机认证方式无效。', "Invalid jump host authentication method."));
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
    if (authMethod === 'publickey' && !keychainId && typeof credential.privateKey !== 'string') throw new Error(bilingual('导出失败：跳板机缺少私钥。', "Export failed: the jump host has no private key."));
    if (authMethod === 'password' && typeof credential.password !== 'string') throw new Error(bilingual('导出失败：跳板机缺少密码。', "Export failed: the jump host has no password."));
    nested = payload;
  }
  return nested;
}

async function collectHostsBackup(onProgress?: BackupProgress): Promise<BackupHostData[]> {
  const hosts = await listHosts();
  if (!Array.isArray(hosts)) throw new Error(bilingual('主机接口返回无效。', "The host endpoint returned an invalid response."));
  if (hosts.length > MAX_BACKUP_HOSTS) throw new Error(bilingual(`主机数量超过 ${MAX_BACKUP_HOSTS} 台，无法备份。`, `More than ${MAX_BACKUP_HOSTS} hosts cannot be backed up.`));
  const result: BackupHostData[] = [];
  for (const [index, host] of hosts.entries()) {
    if (!isRecord(host) || typeof host.id !== 'string' || typeof host.host !== 'string' || typeof host.name !== 'string') {
      throw new Error(bilingual('主机元数据无效。', "Invalid host metadata."));
    }
    onProgress?.(bilingual(`正在读取主机 ${index + 1} / ${hosts.length}：${host.name}`, `Reading host ${index + 1} / ${hosts.length}: ${host.name}`));
    const credential = await hostCredentials(host.id) as Record<string, unknown>;
    if (!isRecord(credential)) throw new Error(bilingual('主机凭据接口返回无效。', "The host credentials endpoint returned an invalid response."));
    const hops: Array<{ metadata: CloudHostJump; credential: Record<string, unknown> }> = [];
    let hop: CloudHostJump | undefined = host.jump;
    for (let hopIndex = 0; hop !== undefined; hopIndex++) {
      if (!isRecord(hop)) throw new Error(bilingual('跳板机元数据无效。', "Invalid jump host metadata."));
      const hopCredential = await hostJumpCredentials(host.id, hopIndex) as Record<string, unknown>;
      if (!isRecord(hopCredential)) throw new Error(bilingual('跳板机凭据接口返回无效。', "The jump host credentials endpoint returned an invalid response."));
      hops.push({ metadata: hop, credential: hopCredential });
      hop = hop.jump;
      if (hopIndex + 1 > MAX_JUMP_HOPS) throw new Error(bilingual('跳板机链超过 4 跳。', "The jump host chain exceeds 4 hops."));
    }
    const keychainId = (typeof credential.keychainId === 'string' ? credential.keychainId : undefined) ?? host.keychainId;
    const certificate = (typeof credential.certificate === 'string' ? credential.certificate : undefined) ?? host.certificate;
    const authMethod = host.authMethod;
    if (authMethod !== 'password' && authMethod !== 'publickey') throw new Error(bilingual('主机认证方式无效。', "Invalid host authentication method."));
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
      ...(typeof host.hostPublicKey === 'string' && host.hostPublicKey ? { hostPublicKey: host.hostPublicKey } : {}),
      ...(Array.isArray(host.tags) && host.tags.length > 0
        ? { tags: host.tags.filter((tag): tag is string => typeof tag === 'string') } : {}),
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
    if (authMethod === 'publickey' && !keychainId && typeof credential.privateKey !== 'string') throw new Error(bilingual('导出失败：主机缺少私钥。', "Export failed: the host has no private key."));
    if (authMethod === 'password' && typeof credential.password !== 'string') throw new Error(bilingual('导出失败：主机缺少密码。', "Export failed: the host has no password."));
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
  onProgress?.(bilingual('正在本地加密备份…', "Encrypting the backup locally…"));
  const createdAt = new Date().toISOString();
  const text = await encryptBackupPayload({ hosts, keychain }, passphrase);
  return { text, hosts: hosts.length, keychain: keychain.length, createdAt };
}

export interface BrowserRestoreResult {
  dryRun: boolean;
  hosts: number;
  keychain: number;
  snippets: number;
  forwardRules: number;
  scheduledJobs: number;
  restoredHosts: number;
  restoredKeychain: number;
  restoredSnippets: number;
  restoredForwardRules: number;
  restoredScheduledJobs: number;
  /** 自动化资产中未能重建的条目及原因（恢复不是事务，逐项继续并在此汇总）。 */
  failures: string[];
}

function remapJump(jump: BackupJumpData, mapping: Map<string, string>): BackupJumpData {
  const copy: BackupJumpData = { ...jump };
  if (copy.keychainId !== undefined) {
    const mapped = mapping.get(copy.keychainId);
    if (!mapped) throw new Error(bilingual('恢复失败：备份引用了不存在的密钥链密钥。', "Restore failed: the backup references a keychain key that does not exist."));
    copy.keychainId = mapped;
  }
  if (copy.jump) copy.jump = remapJump(copy.jump, mapping);
  return copy;
}

/** 主机写入体：只重映射密钥链引用；快照里的源主机 id 仅用于引用重映射，不会提交给创建接口。 */
function remapHost(host: BackupHostData, mapping: Map<string, string>): BackupHostData {
  const { id: _sourceId, ...rest } = host;
  const copy: BackupHostData = { ...rest };
  if (copy.keychainId !== undefined) {
    const mapped = mapping.get(copy.keychainId);
    if (!mapped) throw new Error(bilingual('恢复失败：备份引用了不存在的密钥链密钥。', "Restore failed: the backup references a keychain key that does not exist."));
    copy.keychainId = mapped;
  }
  if (copy.jump) copy.jump = remapJump(copy.jump, mapping);
  return copy;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface RestoredSnippet { oldId: string; newId: string; name: string }

/**
 * 定时任务的 Runbook 引用按名称重解析：恢复后片段 ID 全部变化，名称是稳定的引用键；
 * 同名多条时优先取快照中 ID 与任务引用一致的那条，否则视为无法确定。
 */
function resolveRestoredRunbookId(job: BackupScheduledJobEntry, restored: readonly RestoredSnippet[]): string {
  if (job.runbookName === undefined) {
    const byId = restored.find((snippet) => snippet.oldId === job.runbookId);
    if (byId) return byId.newId;
    throw new Error(bilingual(`Runbook（${job.runbookId}）不在快照片段库中`, `Runbook (${job.runbookId}) is not in the snapshot snippet library`));
  }
  const byName = restored.filter((snippet) => snippet.name === job.runbookName);
  const exact = byName.find((snippet) => snippet.oldId === job.runbookId);
  if (exact) return exact.newId;
  if (byName.length === 1) return byName[0].newId;
  if (byName.length > 1) throw new Error(bilingual(`Runbook 名称「${job.runbookName}」不唯一，无法确定引用`, `Runbook name "${job.runbookName}" is not unique; the reference is ambiguous`));
  throw new Error(bilingual(`Runbook「${job.runbookName}」未恢复成功或不在快照片段库中`, `Runbook "${job.runbookName}" was not restored or is not in the snapshot snippet library`));
}

export async function restoreBrowserBackup(text: string, passphrase: string, options: {
  dryRun?: boolean;
  onProgress?: BackupProgress;
} = {}): Promise<BrowserRestoreResult> {
  // 云端快照数据文件（edgessh-backup-data）无需口令；口令备份仍按 12–1024 字节校验。
  if (!isBackupDataFile(text)) validateBackupPassphrase(passphrase);
  options.onProgress?.(bilingual('正在本地解密并校验备份…', "Decrypting and validating the backup locally…"));
  const data = await decryptBackupText(text, passphrase);
  // 旧格式快照没有自动化资产三段：此时不发起任何额外请求，行为与此前完全一致。
  const snippets = data.snippets ?? [];
  const forwardRules = data.forwardRules ?? [];
  const scheduledJobs = data.scheduledJobs ?? [];
  const counts = {
    hosts: data.hosts.length, keychain: data.keychain.length,
    snippets: snippets.length, forwardRules: forwardRules.length, scheduledJobs: scheduledJobs.length,
  };
  if (options.dryRun) {
    return {
      dryRun: true, ...counts,
      restoredHosts: 0, restoredKeychain: 0, restoredSnippets: 0, restoredForwardRules: 0, restoredScheduledJobs: 0,
      failures: [],
    };
  }
  const mapping = new Map<string, string>();
  for (const [index, entry] of data.keychain.entries()) {
    options.onProgress?.(bilingual(`正在恢复密钥链 ${index + 1} / ${data.keychain.length}…`, `Restoring key ${index + 1} / ${data.keychain.length}…`));
    const response = await api<{ key?: KeychainKey }>('/api/keychain', 'POST', {
      name: entry.name, privateKey: entry.privateKey,
      ...(entry.passphrase !== undefined ? { passphrase: entry.passphrase } : {}),
      ...(entry.certificate !== undefined ? { certificate: entry.certificate } : {}),
    });
    if (!isRecord(response) || !isRecord(response.key) || typeof response.key.id !== 'string') {
      throw new Error(bilingual('密钥链恢复接口返回无效。', "The keychain restore endpoint returned an invalid response."));
    }
    mapping.set(entry.id, response.key.id);
  }
  const hostMapping = new Map<string, string>();
  let restoredHosts = 0;
  for (const [index, host] of data.hosts.entries()) {
    options.onProgress?.(bilingual(`正在恢复主机 ${index + 1} / ${data.hosts.length}：${host.name}`, `Restoring host ${index + 1} / ${data.hosts.length}: ${host.name}`));
    try {
      const response = await api<{ host?: { id?: string } }>('/api/hosts', 'POST', remapHost(host, mapping));
      restoredHosts++;
      if (host.id !== undefined && isRecord(response) && isRecord(response.host) && typeof response.host.id === 'string') {
        hostMapping.set(host.id, response.host.id);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(bilingual(`恢复第 ${index + 1} 台主机「${host.name}」失败（已恢复 ${restoredHosts} 台主机、${mapping.size} 个密钥）：${detail}`, `Failed to restore host ${index + 1} "${host.name}" (${restoredHosts} hosts and ${mapping.size} keys restored): ${detail}`));
    }
  }
  const failures: string[] = [];
  const restoredSnippets: RestoredSnippet[] = [];
  for (const [index, snippet] of snippets.entries()) {
    options.onProgress?.(bilingual(`正在恢复片段 / Runbook ${index + 1} / ${snippets.length}：${snippet.name}`, `Restoring snippet / Runbook ${index + 1} / ${snippets.length}: ${snippet.name}`));
    try {
      const response = await api<{ snippet?: { id?: string } }>('/api/snippets', 'POST', {
        name: snippet.name, command: snippet.command,
        ...(snippet.runbook !== undefined ? { runbook: snippet.runbook } : {}),
      });
      if (!isRecord(response) || !isRecord(response.snippet) || typeof response.snippet.id !== 'string') {
        throw new Error(bilingual('片段恢复接口返回无效。', "The snippet restore endpoint returned an invalid response."));
      }
      restoredSnippets.push({ oldId: snippet.id, newId: response.snippet.id, name: snippet.name });
    } catch (error) {
      failures.push(bilingual(`片段「${snippet.name}」：${errorText(error)}`, `Snippet "${snippet.name}": ${errorText(error)}`));
    }
  }
  let restoredForwardRules = 0;
  for (const [index, rule] of forwardRules.entries()) {
    options.onProgress?.(bilingual(`正在恢复转发规则 ${index + 1} / ${forwardRules.length}：${rule.name}`, `Restoring forwarding rule ${index + 1} / ${forwardRules.length}: ${rule.name}`));
    const hostId = hostMapping.get(rule.hostId);
    if (!hostId) {
      failures.push(bilingual(`转发规则「${rule.name}」：引用的主机不在快照中或缺少主机标识，无法重映射。`, `Forwarding rule "${rule.name}": the referenced host is not in the snapshot or is missing an ID, so it cannot be remapped.`));
      continue;
    }
    try {
      await api('/api/forward-rules', 'POST', { name: rule.name, hostId, port: rule.port, mode: rule.mode });
      restoredForwardRules++;
    } catch (error) {
      failures.push(bilingual(`转发规则「${rule.name}」：${errorText(error)}`, `Forwarding rule "${rule.name}": ${errorText(error)}`));
    }
  }
  let restoredScheduledJobs = 0;
  for (const [index, job] of scheduledJobs.entries()) {
    options.onProgress?.(bilingual(`正在恢复定时任务 ${index + 1} / ${scheduledJobs.length}：${job.name}`, `Restoring scheduled task ${index + 1} / ${scheduledJobs.length}: ${job.name}`));
    const hostIds: string[] = [];
    for (const oldId of job.hostIds) {
      const mapped = hostMapping.get(oldId);
      if (!mapped) {
        hostIds.length = 0;
        break;
      }
      hostIds.push(mapped);
    }
    if (hostIds.length === 0) {
      failures.push(bilingual(`定时任务「${job.name}」：主机集包含快照中不存在的主机，无法重映射。`, `Scheduled task "${job.name}": its host set includes hosts that are not in the snapshot, so it cannot be remapped.`));
      continue;
    }
    try {
      await api('/api/scheduled/jobs', 'POST', {
        name: job.name,
        hostIds,
        ...(job.command !== undefined ? { command: job.command } : { runbookId: resolveRestoredRunbookId(job, restoredSnippets) }),
        ...(job.params !== undefined ? { params: job.params } : {}),
        scheduleType: job.scheduleType,
        ...(job.scheduleType === 'interval' ? { intervalMinutes: job.intervalMinutes }
          : job.scheduleType === 'once' ? { runAt: job.runAt } : { cron: job.cronExpr }),
        enabled: job.enabled,
        concurrency: job.concurrency,
        timeoutMs: job.timeoutMs,
        taskTimeoutMs: job.taskTimeoutMs,
        maxOutputBytes: job.maxOutputBytes,
        // 危险命令确认沿用创建时的记录：创建接口仍会重新检测并写审计，启用 MFA（TOTP 或 Passkey）时仍要求 step-up。
        ...(job.dangerousConfirmed ? { confirmDangerous: true } : {}),
      });
      restoredScheduledJobs++;
    } catch (error) {
      failures.push(bilingual(`定时任务「${job.name}」：${errorText(error)}`, `Scheduled task "${job.name}": ${errorText(error)}`));
    }
  }
  return {
    dryRun: false, ...counts,
    restoredHosts, restoredKeychain: mapping.size,
    restoredSnippets: restoredSnippets.length, restoredForwardRules, restoredScheduledJobs,
    failures,
  };
}
