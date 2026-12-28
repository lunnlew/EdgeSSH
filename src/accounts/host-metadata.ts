import type { CloudHost } from '../shared/host-contracts';
import { collectKeychainRefs, publicHostMetadata, type HostPayload } from './host-payload';

/**
 * hosts 表的公开元数据列读写辅助。
 * 这些字段都来自 publicHostMetadata 的白名单（地址/端口/用户名/密钥引用/公开证书等），
 * 不包含密码、私钥、口令、passphrase 或跳板机凭据；凭据仍只在 encrypted_payload 密文中。
 */
export interface HostMetadataColumns {
  name: string;
  group_name: string;
  host: string;
  port: number;
  username: string;
  auth_method: string;
  keychain_id: string | null;
  keychain_refs: string;
  has_certificate: number;
  location_checked_at: number | null;
  metadata_json: string;
}

export type StoredHostMetadata = Omit<CloudHost, 'id' | 'updatedAt'>;

export interface HostMetadataRow {
  id: string;
  updated_at: number;
  name: string | null;
  group_name: string | null;
  host: string | null;
  port: number | null;
  username: string | null;
  auth_method: string | null;
  keychain_id: string | null;
  keychain_refs: string | null;
  has_certificate: number | null;
  location_checked_at: number | null;
  metadata_json: string | null;
}

export const HOST_METADATA_SELECT = 'id, updated_at, name, group_name, host, port, username, auth_method, keychain_id, keychain_refs, has_certificate, location_checked_at, metadata_json';

export const HOST_METADATA_ASSIGNMENTS = 'name = ?, group_name = ?, host = ?, port = ?, username = ?, auth_method = ?, keychain_id = ?, keychain_refs = ?, has_certificate = ?, location_checked_at = ?, metadata_json = ?';

export function hostMetadataColumns(payload: HostPayload): HostMetadataColumns {
  const metadata = publicHostMetadata(payload);
  return {
    name: metadata.name,
    group_name: metadata.group,
    host: metadata.host,
    port: metadata.port,
    username: metadata.username,
    auth_method: metadata.authMethod,
    keychain_id: metadata.keychainId ?? null,
    keychain_refs: JSON.stringify(collectKeychainRefs(payload)),
    has_certificate: metadata.certificate ? 1 : 0,
    location_checked_at: payload.locationCheckedAt ?? null,
    metadata_json: JSON.stringify(metadata),
  };
}

export function hostMetadataValues(payload: HostPayload): unknown[] {
  const columns = hostMetadataColumns(payload);
  return [
    columns.name, columns.group_name, columns.host, columns.port, columns.username, columns.auth_method,
    columns.keychain_id, columns.keychain_refs, columns.has_certificate, columns.location_checked_at, columns.metadata_json,
  ];
}

/** 解析已回填的主机公开元数据；缺失或损坏时返回 null，由读取路径回退解密一次。 */
export function parseHostMetadataRow(row: HostMetadataRow): StoredHostMetadata | null {
  if (row.metadata_json === null || row.name === null || row.host === null || row.port === null
    || row.username === null || row.auth_method === null) return null;
  try {
    const parsed = JSON.parse(row.metadata_json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as StoredHostMetadata;
  } catch {
    return null;
  }
}

export function parseStoredKeychainRefs(value: string | null): string[] | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) return null;
    return parsed as string[];
  } catch {
    return null;
  }
}
