import type { Env } from '../types.ts';
import { decryptHost, encryptHost, METADATA_INDEX_AAD_ID } from './crypto.ts';
import { collectKeychainRefs, publicHostMetadata, type HostPayload } from './host-payload.ts';
import {
  HOST_METADATA_SELECT, parseHostMetadataRow, parseStoredKeychainRefs,
  type HostMetadataRow, type StoredHostMetadata,
} from './host-metadata.ts';

/**
 * 每账户加密元数据索引：
 * 主机/密钥链的列表展示元数据与删除引用扫描所需的引用关系合并为一份 JSON，
 * 用当前写密钥以 AES-256-GCM 加密后保存在 account_metadata_index（每账户一行）。
 * 列表、CLI 令牌范围过滤与引用扫描只解密这一份索引（一次 AES-GCM），
 * 不逐条解密凭据载荷，也不读取任何明文元数据列。
 * 索引是派生数据：写入方尽力同步（乐观并发 version），读取路径按行 updated_at 自愈补齐。
 */

/**
 * 索引密文在 encryptHost/decryptHost AAD 中使用的固定记录标识：
 * 见 crypto.ts 的 METADATA_INDEX_AAD_ID（rekey 脚本从 crypto.ts 导入，避免 scripts tsconfig 拉入本模块）。
 */
export { METADATA_INDEX_AAD_ID } from './crypto.ts';

/** 索引 JSON 内容格式版本（对应 AAD 中的 v1 后缀）。 */
export const METADATA_INDEX_FORMAT = 1;

export interface HostIndexEntry {
  /** 对应 hosts.updated_at：与行不一致说明索引落后，读取路径需回退解密自愈。 */
  updatedAt: number;
  metadata: StoredHostMetadata;
  /** 删除密钥链前的引用扫描依据（含跳板机链的密钥链引用 ID）。 */
  keychainRefs: string[];
  locationCheckedAt: number | null;
}

export interface KeychainIndexPayload {
  name: string;
  publicKey: string;
  fingerprint: string;
  certificate?: string;
}

export interface KeychainIndexEntry {
  updatedAt: number;
  metadata: KeychainIndexPayload;
}

export interface AccountMetadataIndex {
  v: typeof METADATA_INDEX_FORMAT;
  hosts: Record<string, HostIndexEntry>;
  keychain: Record<string, KeychainIndexEntry>;
}

export interface MetadataIndexState {
  index: AccountMetadataIndex;
  /** 行内乐观并发版本（首次写入前不存在）。 */
  version: number;
}

export interface MetadataIndexWriteResult {
  /** 应用变更后的索引（内存视图，即使持久化失败也包含本次变更）。 */
  index: AccountMetadataIndex;
  /** 是否已持久化；false 表示乐观并发冲突重试耗尽或写入失败，读取路径会自愈。 */
  persisted: boolean;
}

const MAX_INDEX_WRITE_ATTEMPTS = 4;

export function emptyMetadataIndex(): AccountMetadataIndex {
  return { v: METADATA_INDEX_FORMAT, hosts: {}, keychain: {} };
}

/** 主机公开元数据 -> 索引条目（白名单字段，不含密码/私钥/口令/跳板凭据）。 */
export function hostIndexEntry(payload: HostPayload, updatedAt: number): HostIndexEntry {
  return {
    updatedAt,
    metadata: publicHostMetadata(payload),
    keychainRefs: collectKeychainRefs(payload),
    locationCheckedAt: payload.locationCheckedAt ?? null,
  };
}

/** 密钥链公开元数据 -> 索引条目（不含私钥或口令）。 */
export function keychainIndexEntry(payload: KeychainIndexPayload, updatedAt: number): KeychainIndexEntry {
  return {
    updatedAt,
    metadata: {
      name: payload.name,
      publicKey: payload.publicKey,
      fingerprint: payload.fingerprint,
      ...(payload.certificate ? { certificate: payload.certificate } : {}),
    },
  };
}

interface MetadataIndexRow { encrypted_payload: string; version: number }

/**
 * 读取并解密索引：行不存在返回 null；密文损坏或无法用当前密钥解密时抛出。
 * 这是列表/引用扫描路径唯一需要的解密调用（一次 AES-GCM，不触碰任何凭据载荷）。
 */
export async function loadMetadataIndex(env: Env, accountId: string): Promise<MetadataIndexState | null> {
  const row = await env.DB.prepare('SELECT encrypted_payload, version FROM account_metadata_index WHERE account_id = ?')
    .bind(accountId).first<MetadataIndexRow>();
  if (!row) return null;
  const index = await decryptHost<AccountMetadataIndex>(row.encrypted_payload, env, accountId, METADATA_INDEX_AAD_ID);
  return { index, version: row.version };
}

/** 仅加密并写入索引；expectedVersion 为 0 表示尚未有行（插入）。返回是否写入成功。 */
export async function storeMetadataIndex(
  env: Env, accountId: string, index: AccountMetadataIndex, expectedVersion: number,
): Promise<boolean> {
  const encrypted = await encryptHost(index, env, accountId, METADATA_INDEX_AAD_ID);
  const now = Date.now();
  if (expectedVersion === 0) {
    const result = await env.DB.prepare(
      'INSERT OR IGNORE INTO account_metadata_index(account_id, encrypted_payload, version, updated_at) VALUES (?, ?, 1, ?)',
    ).bind(accountId, encrypted, now).run();
    return result.meta.changes === 1;
  }
  const result = await env.DB.prepare(
    `UPDATE account_metadata_index SET encrypted_payload = ?, version = version + 1, updated_at = ?
     WHERE account_id = ? AND version = ?`,
  ).bind(encrypted, now, accountId, expectedVersion).run();
  return result.meta.changes === 1;
}

async function storedIndexVersion(env: Env, accountId: string): Promise<number> {
  const row = await env.DB.prepare('SELECT version FROM account_metadata_index WHERE account_id = ?')
    .bind(accountId).first<{ version: number }>();
  return row?.version ?? 0;
}

/**
 * 乐观并发更新索引：读取当前行 -> apply 就地修改 -> 仅在 version 未变时写入并自增。
 * 版本冲突时重新读取并重试（apply 必须是幂等的：按 id 覆盖/删除条目）。
 * 重试耗尽或写入失败返回 persisted: false 与内存视图，不抛错（调用方决定是否忽略）。
 */
export async function updateMetadataIndex(
  env: Env, accountId: string, apply: (index: AccountMetadataIndex) => void,
): Promise<MetadataIndexWriteResult> {
  let last = emptyMetadataIndex();
  for (let attempt = 0; attempt < MAX_INDEX_WRITE_ATTEMPTS; attempt++) {
    let version = 0;
    let index: AccountMetadataIndex;
    try {
      const state = await loadMetadataIndex(env, accountId);
      if (state) {
        version = state.version;
        index = state.index;
      } else {
        index = emptyMetadataIndex();
      }
    } catch {
      // 行存在但密文损坏/无法解密：以空索引覆盖重建（缺失条目由读取路径按 updated_at 自愈补齐）。
      version = await storedIndexVersion(env, accountId);
      index = emptyMetadataIndex();
    }
    apply(index);
    last = index;
    let persisted: boolean;
    try {
      persisted = await storeMetadataIndex(env, accountId, index, version);
    } catch (error) {
      // 写入异常也按冲突处理一次后放弃，避免瞬时错误吞掉主流程。
      if (attempt === MAX_INDEX_WRITE_ATTEMPTS - 1) break;
      continue;
    }
    if (persisted) return { index, persisted: true };
    // 版本冲突（或并发插入）：重新读取最新索引并重算。
  }
  return { index: last, persisted: false };
}

interface KeychainMetadataRow {
  id: string;
  updated_at: number;
  name: string | null;
  public_key: string | null;
  fingerprint: string | null;
  certificate: string | null;
  encrypted_payload: string;
}

function hasKeychainMetadata(row: { name: string | null; public_key: string | null; fingerprint: string | null }): boolean {
  return row.name !== null && row.public_key !== null && row.fingerprint !== null;
}

/**
 * 从现有数据构建完整索引（惰性回填）：
 * 优先使用 0010 迁移的明文元数据列（无需解密）；迁移前的旧行（列为 NULL）回退解密载荷一次。
 */
export async function buildMetadataIndexFromRows(env: Env, accountId: string): Promise<AccountMetadataIndex> {
  const index = emptyMetadataIndex();
  const hostRows = (await env.DB.prepare(
    `SELECT ${HOST_METADATA_SELECT}, encrypted_payload FROM hosts WHERE account_id = ?`,
  ).bind(accountId).all<HostMetadataRow & { encrypted_payload: string }>()).results;
  const legacyHosts: Array<HostMetadataRow & { encrypted_payload: string }> = [];
  for (const row of hostRows) {
    const metadata = parseHostMetadataRow(row);
    if (metadata === null) {
      legacyHosts.push(row);
      continue;
    }
    index.hosts[row.id] = {
      updatedAt: row.updated_at,
      metadata,
      keychainRefs: parseStoredKeychainRefs(row.keychain_refs) ?? [],
      locationCheckedAt: row.location_checked_at,
    };
  }
  await Promise.all(legacyHosts.map(async (row) => {
    try {
      const payload = await decryptHost<HostPayload>(row.encrypted_payload, env, accountId, row.id);
      index.hosts[row.id] = hostIndexEntry(payload, row.updated_at);
    } catch {
      // 单行解密失败跳过；该主机由读取路径按 updated_at 再次尝试，不阻断整个列表。
    }
  }));

  const keyRows = (await env.DB.prepare(
    `SELECT id, updated_at, name, public_key, fingerprint, certificate, encrypted_payload
     FROM keychain WHERE account_id = ?`,
  ).bind(accountId).all<KeychainMetadataRow>()).results;
  await Promise.all(keyRows.map(async (row) => {
    if (hasKeychainMetadata(row)) {
      index.keychain[row.id] = keychainIndexEntry({
        name: row.name!, publicKey: row.public_key!, fingerprint: row.fingerprint!,
        ...(row.certificate ? { certificate: row.certificate } : {}),
      }, row.updated_at);
      return;
    }
    try {
      const payload = await decryptHost<KeychainIndexPayload>(row.encrypted_payload, env, accountId, `keychain:${row.id}`);
      index.keychain[row.id] = keychainIndexEntry(payload, row.updated_at);
    } catch {
      // 单行解密失败跳过；该密钥由读取路径按 updated_at 再次尝试。
    }
  }));
  return index;
}

/**
 * 回填成功后清除 0010 明文元数据列的值（保留列结构，便于回滚旧版本时其惰性回填仍可工作）。
 * 清理失败不影响正确性：读取路径已不依赖这些列，下次回填/维护时会再次尝试。
 */
export async function clearPlaintextMetadataColumns(env: Env, accountId: string): Promise<void> {
  try {
    await env.DB.prepare(
      `UPDATE hosts SET name = NULL, group_name = NULL, host = NULL, port = NULL, username = NULL,
         auth_method = NULL, keychain_id = NULL, keychain_refs = NULL, has_certificate = NULL,
         location_checked_at = NULL, metadata_json = NULL
       WHERE account_id = ? AND (
         name IS NOT NULL OR group_name IS NOT NULL OR host IS NOT NULL OR port IS NOT NULL
         OR username IS NOT NULL OR auth_method IS NOT NULL OR keychain_id IS NOT NULL
         OR keychain_refs IS NOT NULL OR has_certificate IS NOT NULL OR location_checked_at IS NOT NULL
         OR metadata_json IS NOT NULL)`,
    ).bind(accountId).run();
    await env.DB.prepare(
      `UPDATE keychain SET name = NULL, key_type = NULL, public_key = NULL, fingerprint = NULL,
         certificate = NULL, has_certificate = NULL
       WHERE account_id = ? AND (
         name IS NOT NULL OR key_type IS NOT NULL OR public_key IS NOT NULL
         OR fingerprint IS NOT NULL OR certificate IS NOT NULL OR has_certificate IS NOT NULL)`,
    ).bind(accountId).run();
  } catch {
    // 尽力而为：列值已不再被读取路径使用。
  }
}

/**
 * 纯读取索引：缺失或损坏时仅在内存中从现有行重建，不持久化索引、不清理旧明文列。
 * 供明确要求不写 D1 的只读入口（如 Remote MCP ops/hosts）使用。
 */
export async function readMetadataIndex(env: Env, accountId: string): Promise<AccountMetadataIndex> {
  try {
    const state = await loadMetadataIndex(env, accountId);
    if (state) return state.index;
  } catch {
    // 索引损坏或密钥不匹配：继续从行数据只读重建。
  }
  return await buildMetadataIndexFromRows(env, accountId);
}

/**
 * 读取索引；缺失、损坏或不可解密时从行数据惰性回填（旧明文列优先、旧行回退解密一次），
 * 回填持久化成功后清空旧明文元数据列。并发的写入/回填互不覆盖：仅补齐缺失条目。
 */
export async function ensureMetadataIndex(env: Env, accountId: string): Promise<AccountMetadataIndex> {
  try {
    const state = await loadMetadataIndex(env, accountId);
    if (state) return state.index;
  } catch {
    // 索引损坏或密钥不匹配：走重建路径覆盖。
  }
  const built = await buildMetadataIndexFromRows(env, accountId);
  const result = await updateMetadataIndex(env, accountId, (index) => {
    for (const [id, entry] of Object.entries(built.hosts)) {
      if (!index.hosts[id]) index.hosts[id] = entry;
    }
    for (const [id, entry] of Object.entries(built.keychain)) {
      if (!index.keychain[id]) index.keychain[id] = entry;
    }
  });
  if (result.persisted) await clearPlaintextMetadataColumns(env, accountId);
  return result.index;
}

/** 尽力同步单个主机条目：失败不回滚凭据写入，下一次列表读取会按 updated_at 自愈。 */
export async function syncHostIndexEntry(
  env: Env, accountId: string, hostId: string, payload: HostPayload, updatedAt: number,
): Promise<void> {
  try {
    await updateMetadataIndex(env, accountId, (index) => {
      index.hosts[hostId] = hostIndexEntry(payload, updatedAt);
    });
  } catch {
    // 索引是派生数据：保持凭据一致优先。
  }
}

/** 尽力移除已删除主机/密钥链的索引条目。 */
export async function removeHostIndexEntry(env: Env, accountId: string, hostId: string): Promise<void> {
  try {
    await updateMetadataIndex(env, accountId, (index) => { delete index.hosts[hostId]; });
  } catch {
    // 读取路径只按数据库现存行展示，残留条目会被忽略并清理。
  }
}

export async function syncKeychainIndexEntry(
  env: Env, accountId: string, keyId: string, payload: KeychainIndexPayload, updatedAt: number,
): Promise<void> {
  try {
    await updateMetadataIndex(env, accountId, (index) => {
      index.keychain[keyId] = keychainIndexEntry(payload, updatedAt);
    });
  } catch {
    // 索引是派生数据：保持凭据一致优先。
  }
}

export async function removeKeychainIndexEntry(env: Env, accountId: string, keyId: string): Promise<void> {
  try {
    await updateMetadataIndex(env, accountId, (index) => { delete index.keychain[keyId]; });
  } catch {
    // 残留条目会被读取路径忽略。
  }
}
