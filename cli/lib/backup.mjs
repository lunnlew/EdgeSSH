import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { lstat, open, readFile, rename, rm } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';

const BACKUP_FORMAT = 'edgessh-backup';
const BACKUP_VERSION = 1;
const DATA_FORMAT = 'edgessh-backup-data';
const DATA_VERSION = 1;
const MAX_BACKUP_BYTES = 32 * 1024 * 1024;
const KDF_PARAMS = { name: 'scrypt', N: 32768, r: 8, p: 1 };
const CIPHER_NAME = 'aes-256-gcm';
const AAD = Buffer.from('edgessh-backup:v1');
const MAX_HOSTS = 200;
const MAX_KEYCHAIN = 100;
const MAX_JUMP_HOPS = 4;
const HOST_FIELDS = [
  'name', 'group', 'host', 'port', 'username', 'authMethod', 'password', 'privateKey',
  'certificate', 'keychainId', 'keyPassphrase', 'initialCommand', 'termType', 'encoding',
  'fingerprint', 'hostCaKey', 'hostPublicKey', 'sessionPlacement',
];
const MAX_HOST_TAGS = 20;
const MAX_HOST_TAG_LENGTH = 32;
const SESSION_PLACEMENTS = new Set([
  'auto', 'wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me',
]);
const JUMP_FIELDS = [
  'host', 'port', 'username', 'authMethod', 'password', 'privateKey', 'certificate',
  'keychainId', 'keyPassphrase', 'fingerprint', 'hostCaKey',
];
const KEYCHAIN_FIELDS = ['name', 'privateKey', 'passphrase', 'certificate'];

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validatePassphrase(passphrase) {
  if (typeof passphrase !== 'string' || Buffer.byteLength(passphrase) < 12 || Buffer.byteLength(passphrase) > 1024 || passphrase.includes('\0')) {
    throw new Error('Backup passphrase must be 12..1024 bytes and must not contain NUL');
  }
  return passphrase;
}

export async function resolveBackupPassphrase(options = {}) {
  let passphrase;
  if (options.passphraseFile !== undefined) {
    if (typeof options.passphraseFile !== 'string' || options.passphraseFile.length === 0 || options.passphraseFile.includes('\0')) {
      throw new Error('Invalid --passphrase-file path');
    }
    const text = await readFile(resolvePath(options.passphraseFile), 'utf8');
    if (text.length > 4096) throw new Error('Backup passphrase file is too large');
    passphrase = text.replace(/\r?\n$/, '');
  } else {
    passphrase = process.env.EDGESSH_BACKUP_PASSPHRASE;
  }
  if (passphrase === undefined || passphrase === '') {
    throw new Error('Backup passphrase is required: set EDGESSH_BACKUP_PASSPHRASE or pass --passphrase-file <file>');
  }
  return validatePassphrase(passphrase);
}

function deriveKey(passphrase, salt) {
  return scryptSync(passphrase, salt, 32, { ...KDF_PARAMS, maxmem: 64 * 1024 * 1024 });
}

function encodeBase64(buffer) {
  return Buffer.from(buffer).toString('base64');
}

function decodeBase64(value, label, expectedLength) {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(MAX_BACKUP_BYTES / 3) * 4
    || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error(`Invalid backup ${label}`);
  }
  let buffer;
  try { buffer = Buffer.from(value, 'base64'); } catch { throw new Error(`Invalid backup ${label}`); }
  if (expectedLength !== undefined && buffer.length !== expectedLength) throw new Error(`Invalid backup ${label}`);
  if (expectedLength === undefined && (buffer.length === 0 || buffer.length > MAX_BACKUP_BYTES)) throw new Error(`Invalid backup ${label}`);
  return buffer;
}

function sanitizeScalarFields(raw, fields, label) {
  if (!isRecord(raw)) throw new Error(`Invalid backup ${label}`);
  const result = {};
  for (const field of fields) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) result[field] = value;
    else throw new Error(`Invalid backup ${label} field ${field}`);
  }
  if (typeof result.host === 'string' && (result.host.length < 1 || result.host.length > 253)) throw new Error(`Invalid backup ${label} host`);
  if (typeof result.port === 'number' && (!Number.isInteger(result.port) || result.port < 1 || result.port > 65535)) throw new Error(`Invalid backup ${label} port`);
  if (result.username !== undefined && (typeof result.username !== 'string' || result.username.length < 1 || result.username.length > 128)) throw new Error(`Invalid backup ${label} username`);
  if (result.authMethod !== undefined && result.authMethod !== 'password' && result.authMethod !== 'publickey') throw new Error(`Invalid backup ${label} auth method`);
  if (typeof result.password === 'string' && result.password.length > 4096) throw new Error(`Invalid backup ${label} password`);
  if (typeof result.privateKey === 'string' && result.privateKey.length > 128 * 1024) throw new Error(`Invalid backup ${label} private key`);
  if (typeof result.certificate === 'string' && result.certificate.length > 64 * 1024) throw new Error(`Invalid backup ${label} certificate`);
  if (typeof result.keyPassphrase === 'string' && (result.keyPassphrase.length < 1 || result.keyPassphrase.length > 1024)) throw new Error(`Invalid backup ${label} key passphrase`);
  if (typeof result.keychainId === 'string' && result.keychainId.length > 64) throw new Error(`Invalid backup ${label} keychain reference`);
  if (result.sessionPlacement !== undefined && !SESSION_PLACEMENTS.has(result.sessionPlacement)) throw new Error(`Invalid backup ${label} session placement`);
  if (typeof result.hostPublicKey === 'string' && (result.hostPublicKey.length < 1 || result.hostPublicKey.length > 8192
    || /[\r\n\0]/.test(result.hostPublicKey))) throw new Error(`Invalid backup ${label} host public key`);
  return result;
}

function sanitizeHostTags(raw) {
  if (!isRecord(raw) || raw.tags === undefined) return undefined;
  if (!Array.isArray(raw.tags) || raw.tags.length > MAX_HOST_TAGS) throw new Error('Invalid backup host tags');
  const tags = [];
  for (const item of raw.tags) {
    if (typeof item !== 'string' || item.length < 1 || item.length > MAX_HOST_TAG_LENGTH || /[\u0000-\u001f\u007f]/.test(item)) {
      throw new Error('Invalid backup host tags');
    }
    if (!tags.includes(item)) tags.push(item);
  }
  return tags.length ? tags : undefined;
}

function sanitizeJump(raw, keychainIds, depth = 0) {
  if (depth >= MAX_JUMP_HOPS) throw new Error('Too many jump hosts in backup');
  if (!isRecord(raw)) throw new Error('Invalid backup jump host');
  const result = sanitizeScalarFields(raw, JUMP_FIELDS, 'jump host');
  if (typeof result.host !== 'string' || typeof result.port !== 'number' || typeof result.username !== 'string' || result.authMethod === undefined) {
    throw new Error('Invalid backup jump host');
  }
  if (result.keychainId !== undefined && !keychainIds.has(result.keychainId)) throw new Error('Backup jump host references a missing keychain key');
  if (raw.jump !== undefined) result.jump = sanitizeJump(raw.jump, keychainIds, depth + 1);
  return result;
}

function sanitizeBackupData(raw) {
  if (!isRecord(raw) || raw.format !== DATA_FORMAT || raw.version !== DATA_VERSION) throw new Error('Invalid backup data');
  if (!Array.isArray(raw.hosts) || raw.hosts.length > MAX_HOSTS) throw new Error('Invalid backup hosts list');
  if (!Array.isArray(raw.keychain) || raw.keychain.length > MAX_KEYCHAIN) throw new Error('Invalid backup keychain list');
  const keychain = [];
  const keychainIds = new Set();
  for (const entry of raw.keychain) {
    if (!isRecord(entry)) throw new Error('Invalid backup keychain entry');
    const id = entry.id;
    if (typeof id !== 'string' || id.length < 1 || id.length > 64 || keychainIds.has(id)) throw new Error('Invalid backup keychain identifier');
    const sanitized = sanitizeScalarFields(entry, KEYCHAIN_FIELDS, 'keychain entry');
    if (typeof sanitized.name !== 'string' || sanitized.name.length < 1 || sanitized.name.length > 80
      || typeof sanitized.privateKey !== 'string' || sanitized.privateKey.length < 1 || sanitized.privateKey.length > 64 * 1024) {
      throw new Error('Invalid backup keychain entry');
    }
    if (typeof sanitized.passphrase === 'string' && (sanitized.passphrase.length < 1 || sanitized.passphrase.length > 1024)) {
      throw new Error('Invalid backup keychain entry');
    }
    if (typeof sanitized.certificate === 'string' && sanitized.certificate.length > 64 * 1024) throw new Error('Invalid backup keychain entry');
    keychainIds.add(id);
    keychain.push({ id, payload: sanitized });
  }
  const hosts = raw.hosts.map((entry) => {
    const sanitized = sanitizeScalarFields(entry, HOST_FIELDS, 'host entry');
    if (typeof sanitized.name !== 'string' || sanitized.name.length < 1 || sanitized.name.length > 80
      || typeof sanitized.group !== 'string' || sanitized.group.length > 40
      || typeof sanitized.host !== 'string' || typeof sanitized.port !== 'number'
      || typeof sanitized.username !== 'string' || (sanitized.authMethod !== 'password' && sanitized.authMethod !== 'publickey')
      || typeof sanitized.initialCommand !== 'string' || sanitized.initialCommand.length > 4096
      || typeof sanitized.termType !== 'string' || sanitized.termType.length > 64
      || typeof sanitized.encoding !== 'string' || sanitized.encoding.length > 20
      || typeof sanitized.fingerprint !== 'string' || sanitized.fingerprint.length > 128) {
      throw new Error('Invalid backup host entry');
    }
    if (sanitized.keychainId !== undefined && !keychainIds.has(sanitized.keychainId)) throw new Error('Backup host references a missing keychain key');
    if (entry.jump !== undefined) sanitized.jump = sanitizeJump(entry.jump, keychainIds);
    const tags = sanitizeHostTags(entry);
    if (tags) sanitized.tags = tags;
    return sanitized;
  });
  return { keychain, hosts };
}

function remapKeychainReferences(host, mapping) {
  const copy = { ...host };
  if (copy.keychainId !== undefined) {
    const mapped = mapping.get(copy.keychainId);
    if (!mapped) throw new Error('Backup references a missing keychain key');
    copy.keychainId = mapped;
  }
  if (copy.jump) copy.jump = remapJump(copy.jump, mapping);
  return copy;
}

function remapJump(jump, mapping) {
  const copy = { ...jump };
  if (copy.keychainId !== undefined) {
    const mapped = mapping.get(copy.keychainId);
    if (!mapped) throw new Error('Backup references a missing keychain key');
    copy.keychainId = mapped;
  }
  if (copy.jump) copy.jump = remapJump(copy.jump, mapping);
  return copy;
}

function encryptBackupPayload(payload, passphrase) {
  const plaintext = Buffer.from(JSON.stringify({
    format: DATA_FORMAT, version: DATA_VERSION, exportedAt: new Date().toISOString(), ...payload,
  }), 'utf8');
  if (plaintext.length > MAX_BACKUP_BYTES) throw new Error('Backup payload is too large');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv(CIPHER_NAME, key, iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${JSON.stringify({
    format: BACKUP_FORMAT, version: BACKUP_VERSION, createdAt: new Date().toISOString(),
    kdf: { ...KDF_PARAMS, salt: encodeBase64(salt) },
    cipher: { name: CIPHER_NAME, iv: encodeBase64(iv), tag: encodeBase64(tag) },
    ciphertext: encodeBase64(ciphertext),
  }, null, 2)}\n`;
}

function decryptBackupText(text, passphrase) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_BACKUP_BYTES) throw new Error('Backup file is too large or invalid');
  let envelope;
  try { envelope = JSON.parse(text); } catch { throw new Error('Backup file is not valid JSON'); }
  if (!isRecord(envelope) || envelope.format !== BACKUP_FORMAT || envelope.version !== BACKUP_VERSION) throw new Error('Unsupported backup file format');
  const kdf = envelope.kdf;
  if (!isRecord(kdf) || kdf.name !== KDF_PARAMS.name || kdf.N !== KDF_PARAMS.N || kdf.r !== KDF_PARAMS.r || kdf.p !== KDF_PARAMS.p) {
    throw new Error('Unsupported backup KDF parameters');
  }
  const cipher = envelope.cipher;
  if (!isRecord(cipher) || cipher.name !== CIPHER_NAME) throw new Error('Unsupported backup cipher');
  const salt = decodeBase64(kdf.salt, 'salt', 16);
  const iv = decodeBase64(cipher.iv, 'IV', 12);
  const tag = decodeBase64(cipher.tag, 'tag', 16);
  const ciphertext = decodeBase64(envelope.ciphertext, 'ciphertext');
  try {
    const key = deriveKey(passphrase, salt);
    const decipher = createDecipheriv(CIPHER_NAME, key, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const data = JSON.parse(plaintext);
    return sanitizeBackupData(data);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Invalid backup') || error instanceof Error && error.message.startsWith('Backup') || error instanceof Error && error.message.startsWith('Too many jump')) throw error;
    throw new Error('Invalid backup passphrase or corrupted backup file');
  }
}

async function ensureBackupTarget(file, force) {
  if (typeof file !== 'string' || file.length === 0 || file.includes('\0')) throw new Error('Invalid backup file path');
  const filePath = resolvePath(file);
  let existing = null;
  try { existing = await lstat(filePath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (existing) {
    if (!force) throw new Error('Backup file already exists; use --force to overwrite');
    if (!existing.isFile()) throw new Error('Backup file path is not a regular file');
  }
  return filePath;
}

async function writeBackupFile(filePath, content) {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  let handle = null;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.close();
    handle = null;
    await rename(temporary, filePath);
  } finally {
    if (handle) await handle.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function collectKeychainBackup(client) {
  const { keys } = await client.request('/api/keychain');
  if (!Array.isArray(keys)) throw new Error('Invalid keychain response');
  if (keys.length > MAX_KEYCHAIN) throw new Error('Keychain contains too many keys to back up');
  const result = [];
  for (const key of keys) {
    if (!isRecord(key) || typeof key.id !== 'string' || typeof key.name !== 'string') throw new Error('Invalid keychain metadata');
    const secret = await client.request(`/api/keychain/${key.id}/private-key`, {});
    if (!isRecord(secret) || typeof secret.privateKey !== 'string') throw new Error('Invalid keychain export response');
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

function buildJumpExport(hops) {
  let nested;
  for (let index = hops.length - 1; index >= 0; index--) {
    const { metadata, credential } = hops[index];
    const authMethod = metadata.authMethod;
    if (authMethod !== 'password' && authMethod !== 'publickey') throw new Error('Invalid jump host authentication method');
    const keychainId = credential.keychainId ?? metadata.keychainId;
    const certificate = credential.certificate ?? metadata.certificate;
    const payload = {
      host: metadata.host, port: metadata.port, username: metadata.username, authMethod,
      ...(typeof metadata.fingerprint === 'string' && metadata.fingerprint ? { fingerprint: metadata.fingerprint } : {}),
      ...(typeof metadata.hostCaKey === 'string' && metadata.hostCaKey ? { hostCaKey: metadata.hostCaKey } : {}),
      ...(authMethod === 'publickey'
        ? (keychainId
          ? { keychainId, ...(typeof certificate === 'string' && certificate ? { certificate } : {}) }
          : { privateKey: credential.privateKey, ...(typeof credential.keyPassphrase === 'string' ? { keyPassphrase: credential.keyPassphrase } : {}), ...(typeof certificate === 'string' && certificate ? { certificate } : {}) })
        : { password: credential.password }),
      ...(nested ? { jump: nested } : {}),
    };
    if (authMethod === 'publickey' && !keychainId && typeof credential.privateKey !== 'string') throw new Error('Missing jump private key in backup export');
    if (authMethod === 'password' && typeof credential.password !== 'string') throw new Error('Missing jump password in backup export');
    nested = payload;
  }
  return nested;
}

async function collectHostsBackup(client) {
  const { hosts } = await client.request('/api/hosts');
  if (!Array.isArray(hosts)) throw new Error('Invalid hosts response');
  if (hosts.length > MAX_HOSTS) throw new Error('Host list is too large to back up');
  const result = [];
  for (const host of hosts) {
    if (!isRecord(host) || typeof host.id !== 'string' || typeof host.host !== 'string' || typeof host.name !== 'string') {
      throw new Error('Invalid host metadata');
    }
    const credential = await client.request(`/api/hosts/${host.id}/credentials`, {});
    if (!isRecord(credential)) throw new Error('Invalid host credentials response');
    const hops = [];
    let hop = host.jump;
    for (let index = 0; hop !== undefined; index++) {
      if (!isRecord(hop)) throw new Error('Invalid jump host metadata');
      const hopCredential = await client.request(`/api/hosts/${host.id}/jump-credentials${index > 0 ? `?hop=${index}` : ''}`, {});
      if (!isRecord(hopCredential)) throw new Error('Invalid jump credentials response');
      hops.push({ metadata: hop, credential: hopCredential });
      hop = hop.jump;
      if (index + 1 > MAX_JUMP_HOPS) throw new Error('Too many jump hosts in host metadata');
    }
    const keychainId = credential.keychainId ?? host.keychainId;
    const certificate = credential.certificate ?? host.certificate;
    const authMethod = host.authMethod;
    if (authMethod !== 'password' && authMethod !== 'publickey') throw new Error('Invalid host authentication method');
    const payload = {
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
        ? { tags: host.tags.filter((tag) => typeof tag === 'string') } : {}),
      ...(typeof host.sessionPlacement === 'string' && SESSION_PLACEMENTS.has(host.sessionPlacement)
        ? { sessionPlacement: host.sessionPlacement } : {}),
      ...(authMethod === 'publickey'
        ? (keychainId
          ? { keychainId, ...(typeof certificate === 'string' && certificate ? { certificate } : {}) }
          : {
            privateKey: credential.privateKey, ...(typeof credential.keyPassphrase === 'string' ? { keyPassphrase: credential.keyPassphrase } : {}),
            ...(typeof certificate === 'string' && certificate ? { certificate } : {}),
          })
        : { password: credential.password }),
    };
    if (authMethod === 'publickey' && !keychainId && typeof credential.privateKey !== 'string') throw new Error('Missing private key in host credentials');
    if (authMethod === 'password' && typeof credential.password !== 'string') throw new Error('Missing password in host credentials');
    if (hops.length) payload.jump = buildJumpExport(hops);
    result.push(payload);
  }
  return result;
}

export async function createBackup(client, file, passphrase, options = {}) {
  validatePassphrase(passphrase);
  const filePath = await ensureBackupTarget(file, options.force === true);
  const keychain = await collectKeychainBackup(client);
  const hosts = await collectHostsBackup(client);
  const createdAt = new Date().toISOString();
  const text = encryptBackupPayload({ hosts, keychain }, passphrase);
  await writeBackupFile(filePath, text);
  return { file: filePath, hosts: hosts.length, keychain: keychain.length, createdAt };
}

export const IMPORT_CONFLICT_STRATEGIES = ['create', 'skip', 'overwrite', 'rename'];

function collectHostKeychainIds(host) {
  const ids = new Set();
  for (let hop = host; hop; hop = hop.jump) {
    if (typeof hop.keychainId === 'string' && hop.keychainId) ids.add(hop.keychainId);
  }
  return ids;
}

function uniqueImportedName(base, taken) {
  for (let attempt = 1; attempt < 10000; attempt++) {
    const suffix = attempt === 1 ? ' (imported)' : ` (imported ${attempt})`;
    const name = `${base.slice(0, Math.max(1, 80 - suffix.length))}${suffix}`;
    if (!taken.has(name)) return name;
  }
  throw new Error(`Unable to allocate a unique host name for ${base}`);
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function hostResultsSummary(results) {
  return {
    created: results.filter((entry) => entry.item === 'host' && entry.action === 'created').length,
    overwritten: results.filter((entry) => entry.item === 'host' && entry.action === 'overwritten').length,
    renamed: results.filter((entry) => entry.item === 'host' && entry.action === 'renamed').length,
    skipped: results.filter((entry) => entry.item === 'host' && entry.action === 'skipped').length,
    failed: results.filter((entry) => entry.item === 'host' && entry.action === 'failed').length,
  };
}

/**
 * 恢复备份。默认 onConflict=create 保持原有行为（总是新建密钥与主机、不覆盖）。
 * 其他策略按主机名匹配目标工作区已有主机：skip 跳过、overwrite 用 PUT 更新该主机的完整配置
 * （旧密钥链条目保留不删除）、rename 自动追加 "(imported)" 后缀。导入不是事务：逐项执行并记录结果，
 * 单项失败不会中止其余项目（认证/网络等读取阶段错误仍直接抛出）。
 */
export async function restoreBackup(client, file, passphrase, options = {}) {
  validatePassphrase(passphrase);
  if (typeof file !== 'string' || file.length === 0 || file.includes('\0')) throw new Error('Invalid backup file path');
  const filePath = resolvePath(file);
  const info = await lstat(filePath);
  if (!info.isFile()) throw new Error('Backup path is not a regular file');
  if (info.size > MAX_BACKUP_BYTES) throw new Error('Backup file is too large');
  const text = await readFile(filePath, 'utf8');
  const data = decryptBackupText(text, passphrase);
  const onConflict = options.onConflict ?? 'create';
  if (!IMPORT_CONFLICT_STRATEGIES.includes(onConflict)) {
    throw new Error(`Invalid --on-conflict strategy: ${onConflict}`);
  }
  const summary = {
    file: filePath, dryRun: options.dryRun === true, hosts: data.hosts.length, keychain: data.keychain.length, onConflict,
  };
  if (options.dryRun === true) return summary;

  // 非默认策略需要读取已有主机列表来做同名校验；只在真正导入（非 dry-run）时调用 API。
  const existingByName = new Map();
  if (onConflict !== 'create') {
    const response = await client.request('/api/hosts');
    if (!isRecord(response) || !Array.isArray(response.hosts)) throw new Error('Invalid hosts response');
    for (const host of response.hosts) {
      if (isRecord(host) && typeof host.id === 'string' && typeof host.name === 'string' && !existingByName.has(host.name)) {
        existingByName.set(host.name, host.id);
      }
    }
  }
  const takenNames = new Set(existingByName.keys());
  const hostPlans = data.hosts.map((host) => {
    const existingId = existingByName.get(host.name);
    if (onConflict === 'create') {
      takenNames.add(host.name);
      return { host, action: 'create', name: host.name };
    }
    if (onConflict === 'rename') {
      if (!takenNames.has(host.name)) {
        takenNames.add(host.name);
        return { host, action: 'create', name: host.name };
      }
      const name = uniqueImportedName(host.name, takenNames);
      takenNames.add(name);
      return { host, action: 'rename', name, originalName: host.name };
    }
    if (!existingId) {
      takenNames.add(host.name);
      return { host, action: 'create', name: host.name };
    }
    if (onConflict === 'skip') return { host, action: 'skip', name: host.name, existingId };
    return { host, action: 'overwrite', name: host.name, existingId };
  });

  // skip 模式下仅导入仍然需要的主机所引用的密钥链条目；其他模式保持原有行为（全部重建）。
  const neededKeychainIds = new Set();
  if (onConflict === 'skip') {
    for (const plan of hostPlans) {
      if (plan.action === 'skip') continue;
      for (const id of collectHostKeychainIds(plan.host)) neededKeychainIds.add(id);
    }
  }
  const results = [];
  let failed = 0;
  const keyMapping = new Map();
  for (const entry of data.keychain) {
    if (onConflict === 'skip' && !neededKeychainIds.has(entry.id)) {
      results.push({ item: 'keychain', name: entry.payload.name, action: 'skipped' });
      continue;
    }
    try {
      const response = await client.request('/api/keychain', entry.payload);
      if (!isRecord(response) || !isRecord(response.key) || typeof response.key.id !== 'string') throw new Error('Invalid keychain import response');
      keyMapping.set(entry.id, response.key.id);
      results.push({ item: 'keychain', name: entry.payload.name, action: 'created', id: response.key.id });
    } catch (error) {
      failed++;
      results.push({ item: 'keychain', name: entry.payload.name, action: 'failed', error: errorText(error), ...(error?.kind ? { errorKind: error.kind } : {}) });
    }
  }
  for (const plan of hostPlans) {
    if (plan.action === 'skip') {
      results.push({ item: 'host', name: plan.host.name, action: 'skipped', ...(plan.existingId ? { id: plan.existingId } : {}) });
      continue;
    }
    let mapped;
    try {
      mapped = remapKeychainReferences(plan.host, keyMapping);
    } catch (error) {
      failed++;
      results.push({ item: 'host', name: plan.host.name, action: 'failed', error: errorText(error) });
      continue;
    }
    const payload = { ...mapped, name: plan.name };
    try {
      if (plan.action === 'overwrite') {
        await client.request(`/api/hosts/${plan.existingId}`, payload);
        results.push({ item: 'host', name: plan.name, action: 'overwritten', id: plan.existingId });
      } else {
        const response = await client.request('/api/hosts', payload);
        const id = isRecord(response) && isRecord(response.host) && typeof response.host.id === 'string' ? response.host.id : undefined;
        results.push({
          item: 'host', name: plan.name,
          action: plan.action === 'rename' ? 'renamed' : 'created',
          ...(plan.action === 'rename' ? { originalName: plan.originalName } : {}),
          ...(id ? { id } : {}),
        });
      }
    } catch (error) {
      failed++;
      results.push({ item: 'host', name: plan.name, action: 'failed', error: errorText(error), ...(error?.kind ? { errorKind: error.kind } : {}) });
    }
  }
  return {
    ...summary,
    ok: failed === 0,
    failed,
    counts: hostResultsSummary(results),
    results,
  };
}
