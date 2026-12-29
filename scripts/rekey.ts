import {
  ciphertextHeader, decryptHost, encryptHost, resolveEncryptionKeys, type EncryptionKeyInput,
} from '../src/accounts/crypto.ts';
import { METADATA_INDEX_AAD_ID } from '../src/accounts/crypto.ts';

/** 所有存密文的 D1 表与列；AAD 中的记录部分必须与运行时调用点完全一致。 */
export interface RekeyTableSpec {
  table: string;
  idColumn: string;
  /** 传给 encryptHost/decryptHost 的 hostId 部分。 */
  aadId: (row: { id: string; accountId: string }) => string;
}

export const ENCRYPTED_TABLES: readonly RekeyTableSpec[] = [
  { table: 'hosts', idColumn: 'id', aadId: (row) => row.id },
  { table: 'keychain', idColumn: 'id', aadId: (row) => `keychain:${row.id}` },
  { table: 'snippets', idColumn: 'id', aadId: (row) => `snippet:${row.id}` },
  { table: 'forward_rules', idColumn: 'id', aadId: (row) => `forward-rule:${row.id}` },
  { table: 'workspace_security', idColumn: 'account_id', aadId: (row) => `security:${row.accountId}` },
  // 每账户加密元数据索引（S-1）：AAD 记录部分为固定标识，不绑定行级 version（由 SQL 乐观并发保证）。
  { table: 'account_metadata_index', idColumn: 'account_id', aadId: () => METADATA_INDEX_AAD_ID },
];

export interface RekeyRow {
  id: string;
  accountId: string;
  ciphertext: string;
}

export interface RekeyDatabase {
  /** 当前数据库中实际存在的表名（旧库可能尚未有 workspace_security 等表）。 */
  listExistingTables(): Promise<ReadonlySet<string>>;
  /** 按主键升序取 afterId 之后的一批密文行。 */
  selectBatch(spec: RekeyTableSpec, afterId: string, limit: number): Promise<RekeyRow[]>;
  /** 仅当密文仍等于 row.ciphertext 时写入，返回受影响行数（0 表示并发修改）。 */
  updatePayload(spec: RekeyTableSpec, row: RekeyRow, nextCiphertext: string): Promise<number>;
  readPayload(spec: RekeyTableSpec, id: string): Promise<string | undefined>;
}

export interface RekeyFailure {
  table: string;
  id: string;
  reason: string;
}

export interface RekeyTableSummary {
  table: string;
  scanned: number;
  skipped: number;
  wouldRotate: number;
  rotated: number;
  failed: number;
}

export interface RekeyProgress {
  table: string;
  scanned: number;
  skipped: number;
  wouldRotate: number;
  rotated: number;
  failed: number;
}

export interface RekeyReport {
  dryRun: boolean;
  activeKid: string;
  missingTables: string[];
  tables: RekeyTableSummary[];
  totals: Omit<RekeyTableSummary, 'table'>;
  failures: RekeyFailure[];
}

export interface RekeyOptions {
  db: RekeyDatabase;
  keys: EncryptionKeyInput;
  tables?: readonly RekeyTableSpec[];
  batchSize?: number;
  dryRun?: boolean;
  onProgress?: (progress: RekeyProgress) => void;
}

const DEFAULT_BATCH_SIZE = 50;
const MAX_REASON_LENGTH = 300;

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > MAX_REASON_LENGTH ? `${message.slice(0, MAX_REASON_LENGTH)}…` : message;
}

function usesActiveKey(ciphertext: string, activeKid: string): boolean {
  const header = ciphertextHeader(ciphertext);
  return header?.version === 'v2' && header.kid === activeKid;
}

/**
 * 扫描所有存密文表，用旧密钥集合解密、当前写密钥（ENCRYPTION_KEYS 第一项）重加密并回读校验。
 * - 幂等：已是当前写密钥 kid 的 v2 行直接跳过，可重复运行实现续跑；
 * - 乐观并发：UPDATE 仅在原密文未变时生效，避免覆盖并发写入的新数据；
 * - dryRun 只校验可解密性并统计待重加密行数，不写入任何数据；
 * - 单行失败记入 failures 并继续处理其他行。
 */
export async function reencryptAll(options: RekeyOptions): Promise<RekeyReport> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10_000) {
    throw new Error('batchSize 必须是 1–10000 之间的整数');
  }
  const dryRun = options.dryRun === true;
  const ring = await resolveEncryptionKeys(options.keys);
  const activeKid = ring.activeKid;
  const specs = options.tables ?? ENCRYPTED_TABLES;
  const existing = await options.db.listExistingTables();

  const report: RekeyReport = {
    dryRun,
    activeKid,
    missingTables: [],
    tables: [],
    totals: { scanned: 0, skipped: 0, wouldRotate: 0, rotated: 0, failed: 0 },
    failures: [],
  };

  for (const spec of specs) {
    if (!existing.has(spec.table)) {
      report.missingTables.push(spec.table);
      continue;
    }
    const summary: RekeyTableSummary = {
      table: spec.table, scanned: 0, skipped: 0, wouldRotate: 0, rotated: 0, failed: 0,
    };
    const fail = (row: RekeyRow, reason: string): void => {
      summary.failed++;
      report.failures.push({ table: spec.table, id: row.id, reason });
    };
    let afterId = '';
    while (true) {
      const rows = await options.db.selectBatch(spec, afterId, batchSize);
      if (!rows.length) break;
      for (const row of rows) {
        afterId = row.id;
        summary.scanned++;
        if (usesActiveKey(row.ciphertext, activeKid)) {
          summary.skipped++;
          continue;
        }
        const aadId = spec.aadId(row);
        let plaintext: unknown;
        try {
          plaintext = await decryptHost<unknown>(row.ciphertext, options.keys, row.accountId, aadId);
        } catch (error) {
          fail(row, `decrypt failed: ${errorMessage(error)}`);
          continue;
        }
        summary.wouldRotate++;
        if (dryRun) continue;

        let nextCiphertext: string;
        try {
          nextCiphertext = await encryptHost(plaintext, options.keys, row.accountId, aadId);
        } catch (error) {
          fail(row, `encrypt failed: ${errorMessage(error)}`);
          continue;
        }

        let changed: number;
        try {
          changed = await options.db.updatePayload(spec, row, nextCiphertext);
        } catch (error) {
          fail(row, `write failed: ${errorMessage(error)}`);
          continue;
        }
        if (changed === 0) {
          // 并发修改：重新读取；若已被其他请求用新写密钥更新或已删除则不算失败。
          try {
            const current = await options.db.readPayload(spec, row.id);
            if (current === undefined || usesActiveKey(current, activeKid)) {
              summary.skipped++;
              continue;
            }
            fail(row, 'concurrent modification: ciphertext changed during re-encryption');
          } catch (error) {
            fail(row, `conflict check failed: ${errorMessage(error)}`);
          }
          continue;
        }

        try {
          const stored = await options.db.readPayload(spec, row.id);
          if (stored === undefined) throw new Error('row missing after update');
          if (!usesActiveKey(stored, activeKid)) throw new Error('stored ciphertext is not encrypted with the active key id');
          const verified = await decryptHost<unknown>(stored, options.keys, row.accountId, aadId);
          if (JSON.stringify(verified) !== JSON.stringify(plaintext)) {
            throw new Error('decrypted payload differs from original');
          }
          summary.rotated++;
        } catch (error) {
          // 回读校验失败：尽力恢复原密文，避免留下未经确认的数据。
          try {
            await options.db.updatePayload(spec, { ...row, ciphertext: nextCiphertext }, row.ciphertext);
          } catch {
            // 恢复失败仅记录原始校验错误；原密文仍可通过旧密钥与备份恢复。
          }
          fail(row, `verification failed: ${errorMessage(error)}`);
        }
      }
      options.onProgress?.({ ...summary });
      if (rows.length < batchSize) break;
    }
    report.tables.push(summary);
    report.totals.scanned += summary.scanned;
    report.totals.skipped += summary.skipped;
    report.totals.wouldRotate += summary.wouldRotate;
    report.totals.rotated += summary.rotated;
    report.totals.failed += summary.failed;
  }
  return report;
}
