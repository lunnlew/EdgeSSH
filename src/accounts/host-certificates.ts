import type { Env } from '../types.ts';
import type { HostCertificateObservation } from '../ssh/host-certificate.ts';
import {
  inspectCertificateValidityWindow, parseCertificateSeconds, type CertificateValidityWindow,
} from '../ssh/certificate-expiry.ts';

/**
 * 主机证书观测落库与只读查询（B1）。
 * - 每账号每主机一行，只保存不透明指纹与有效期（不含主机名、地址、principal、key ID 或证书原文）；
 * - 连接路径先读后写：字段未变化且距上次写入未超过 HOST_CERTIFICATE_REFRESH_MS 时跳过写入，
 *   证书轮换（指纹或有效期变化）立即覆盖更新，写放大有界；
 * - UPSERT 自带 WHERE 条件，并发首次连接也最多产生一次有效写入；
 * - 所有读取按 account_id 过滤，CLI 令牌范围按 host_id 进一步收窄。
 */
export const HOST_CERTIFICATE_REFRESH_MS = 6 * 60 * 60 * 1000;
export const HOST_CERTIFICATE_OPS_LIMIT = 100;
export const HOST_CERTIFICATE_CRON_LIMIT = 1000;
const ID_LIMIT = 128;
const FIELD_LIMIT = 128;
const HOST_ID_CHUNK = 90;

export interface StoredHostCertificate {
  accountId: string;
  hostId: string;
  fingerprint: string;
  caFingerprint: string;
  keyType: string;
  certType: string;
  serial: string;
  validAfter: string;
  validBefore: string;
  observedAt: number;
  updatedAt: number;
}

interface HostCertificateRow {
  account_id: string;
  host_id: string;
  fingerprint: string;
  ca_fingerprint: string;
  key_type: string;
  cert_type: string;
  serial: string;
  valid_after: string;
  valid_before: string;
  observed_at: number;
  updated_at: number;
}

const SELECT_COLUMNS = `account_id, host_id, fingerprint, ca_fingerprint, key_type, cert_type, serial,
  valid_after, valid_before, observed_at, updated_at`;

function parseRow(row: HostCertificateRow): StoredHostCertificate {
  return {
    accountId: String(row.account_id),
    hostId: String(row.host_id),
    fingerprint: String(row.fingerprint),
    caFingerprint: String(row.ca_fingerprint),
    keyType: String(row.key_type),
    certType: String(row.cert_type),
    serial: String(row.serial),
    validAfter: String(row.valid_after),
    validBefore: String(row.valid_before),
    observedAt: Number(row.observed_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function bounded(value: string | bigint): string {
  return value.toString().slice(0, FIELD_LIMIT);
}

/** 记录一次 KEX 校验通过的主机证书观测；未变化且在 TTL 内时不写 D1。 */
export async function recordHostCertificateObservation(
  env: Pick<Env, 'DB'>,
  accountId: string,
  hostId: string,
  observation: HostCertificateObservation,
  now: number = Date.now(),
): Promise<{ written: boolean }> {
  if (!accountId || !hostId || accountId.length > ID_LIMIT || hostId.length > ID_LIMIT) {
    return { written: false };
  }
  const normalizedHostId = hostId.toLowerCase();
  const values = {
    fingerprint: bounded(observation.fingerprint),
    caFingerprint: bounded(observation.caFingerprint),
    keyType: bounded(observation.keyType),
    certType: bounded(observation.certType),
    serial: bounded(observation.serial),
    validAfter: observation.validAfter.toString().slice(0, 32),
    validBefore: observation.validBefore.toString().slice(0, 32),
  };
  const existing = await env.DB.prepare(
    `SELECT ${SELECT_COLUMNS} FROM host_certificates WHERE account_id = ? AND host_id = ?`,
  ).bind(accountId, normalizedHostId).first<HostCertificateRow>();
  if (existing) {
    const unchanged = existing.fingerprint === values.fingerprint
      && existing.ca_fingerprint === values.caFingerprint
      && existing.key_type === values.keyType
      && existing.cert_type === values.certType
      && existing.serial === values.serial
      && existing.valid_after === values.validAfter
      && existing.valid_before === values.validBefore;
    const updatedAt = Number(existing.updated_at) || 0;
    const withinTtl = now >= updatedAt && now - updatedAt < HOST_CERTIFICATE_REFRESH_MS;
    if (unchanged && withinTtl) return { written: false };
  }
  const refreshCutoff = now - HOST_CERTIFICATE_REFRESH_MS;
  const result = await env.DB.prepare(
    `INSERT INTO host_certificates
       (account_id, host_id, fingerprint, ca_fingerprint, key_type, cert_type, serial,
        valid_after, valid_before, observed_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, host_id) DO UPDATE SET
       fingerprint = excluded.fingerprint,
       ca_fingerprint = excluded.ca_fingerprint,
       key_type = excluded.key_type,
       cert_type = excluded.cert_type,
       serial = excluded.serial,
       valid_after = excluded.valid_after,
       valid_before = excluded.valid_before,
       observed_at = excluded.observed_at,
       updated_at = excluded.updated_at
     WHERE host_certificates.fingerprint IS NOT excluded.fingerprint
        OR host_certificates.ca_fingerprint IS NOT excluded.ca_fingerprint
        OR host_certificates.key_type IS NOT excluded.key_type
        OR host_certificates.cert_type IS NOT excluded.cert_type
        OR host_certificates.serial IS NOT excluded.serial
        OR host_certificates.valid_after IS NOT excluded.valid_after
        OR host_certificates.valid_before IS NOT excluded.valid_before
        OR host_certificates.updated_at > ?
        OR host_certificates.updated_at <= ?`,
  ).bind(
    accountId, normalizedHostId, values.fingerprint, values.caFingerprint, values.keyType,
    values.certType, values.serial, values.validAfter, values.validBefore, now, now,
    now, refreshCutoff,
  ).run();
  return { written: Number(result.meta?.changes ?? 0) > 0 };
}

/** 读取账号内（可按令牌主机范围收窄）的主机证书观测，只读且有界。 */
export async function listHostCertificateRecords(
  env: Pick<Env, 'DB'>, accountId: string, allowedHosts: readonly string[] | null = null,
  limit: number = HOST_CERTIFICATE_OPS_LIMIT,
): Promise<StoredHostCertificate[]> {
  const boundedLimit = Math.max(0, Math.min(limit, HOST_CERTIFICATE_CRON_LIMIT));
  if (boundedLimit === 0) return [];
  if (allowedHosts && allowedHosts.length === 0) return [];
  if (!allowedHosts) {
    const rows = (await env.DB.prepare(
      `SELECT ${SELECT_COLUMNS} FROM host_certificates
       WHERE account_id = ? ORDER BY updated_at DESC LIMIT ?`,
    ).bind(accountId, boundedLimit).all<HostCertificateRow>()).results ?? [];
    return rows.map(parseRow);
  }
  const records: StoredHostCertificate[] = [];
  for (let offset = 0; offset < allowedHosts.length; offset += HOST_ID_CHUNK) {
    const chunk = allowedHosts.slice(offset, offset + HOST_ID_CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = (await env.DB.prepare(
      `SELECT ${SELECT_COLUMNS} FROM host_certificates
       WHERE account_id = ? AND host_id IN (${placeholders})
       ORDER BY updated_at DESC LIMIT ?`,
    ).bind(accountId, ...chunk.map((id) => id.toLowerCase()), boundedLimit).all<HostCertificateRow>()).results ?? [];
    records.push(...rows.map(parseRow));
  }
  records.sort((left, right) => right.updatedAt - left.updatedAt || left.hostId.localeCompare(right.hostId));
  return records.slice(0, boundedLimit);
}

/** 定时任务跨账号读取主机证书观测（只取有界数量，汇总仅输出计数与主机哈希）。 */
export async function listHostCertificateRecordsForCron(
  env: Pick<Env, 'DB'>, limit: number = HOST_CERTIFICATE_CRON_LIMIT,
): Promise<StoredHostCertificate[]> {
  const boundedLimit = Math.max(0, Math.min(limit, HOST_CERTIFICATE_CRON_LIMIT));
  if (boundedLimit === 0) return [];
  const rows = (await env.DB.prepare(
    `SELECT ${SELECT_COLUMNS} FROM host_certificates ORDER BY account_id ASC, host_id ASC LIMIT ?`,
  ).bind(boundedLimit).all<HostCertificateRow>()).results ?? [];
  return rows.map(parseRow);
}

/** 解析已存储的有效期并复用用户证书的临期/过期判定语义；格式损坏返回 undefined。 */
export function inspectStoredHostCertificate(
  record: StoredHostCertificate, nowMs: number, warningMs: number,
): CertificateValidityWindow | undefined {
  const validAfter = parseCertificateSeconds(record.validAfter);
  const validBefore = parseCertificateSeconds(record.validBefore);
  if (validAfter === undefined || validBefore === undefined) return undefined;
  return inspectCertificateValidityWindow(validAfter, validBefore, nowMs, warningMs);
}
