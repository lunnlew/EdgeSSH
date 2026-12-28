import { writeFile } from 'node:fs/promises';
import { CloudflareApi, resolveAccountId } from './cloudflare-api.ts';
import { findExistingDatabase } from './cloudflare-d1.ts';
import { validateEncryptionKeyConfig } from './encryption-keys.ts';
import {
  ENCRYPTED_TABLES, reencryptAll, type RekeyDatabase, type RekeyRow, type RekeyTableSpec,
} from './rekey.ts';

const USAGE = `用法：npm run rotate:encryption -- [选项]

扫描 D1 中所有存密文的表（hosts、keychain、snippets、forward_rules、workspace_security），
用旧密钥解密、用 ENCRYPTION_KEYS 第一项（写密钥）重新加密为 v2 密文并回读校验。

环境变量：
  CLOUDFLARE_API_TOKEN       必填，需要 D1 编辑权限
  CLOUDFLARE_ACCOUNT_ID      账户 ID；未设置且 Token 只能访问唯一账户时自动发现
  ENCRYPTION_KEYS            多密钥列表：kid:key[,kid:key...] 或 JSON 数组；第一项为写密钥
  ENCRYPTION_KEY             单密钥（兼容旧部署）；与 ENCRYPTION_KEYS 同时提供时仅用于解密旧数据
  D1_DATABASE_ID             已有数据库 UUID（优先）
  D1_DATABASE_NAME           数据库名称（默认 edgessh-accounts）

选项：
  --dry-run                  只校验密文能否解密并统计数量，不写入 D1
  --batch-size <n>           每批读取行数（默认 50）
  --failures-file <path>     将失败记录（表名、主键、原因）写入 JSON 文件
  --database-id <uuid>       覆盖 D1_DATABASE_ID
  --database-name <name>     覆盖 D1_DATABASE_NAME
  -h, --help                 显示本帮助`;

interface CliOptions {
  dryRun: boolean;
  batchSize: number;
  failuresFile?: string;
  databaseId?: string;
  databaseName?: string;
  help: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { dryRun: false, batchSize: 50, help: false };
  const nextValue = (flag: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`选项 ${flag} 缺少参数值。`);
    return value;
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const value = (): string => inline ?? nextValue(flag, index++);
    switch (flag) {
      case '--dry-run': options.dryRun = true; break;
      case '--help': case '-h': options.help = true; break;
      case '--batch-size': {
        const parsed = Number(value());
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10_000) {
          throw new Error('--batch-size 必须是 1–10000 之间的整数。');
        }
        options.batchSize = parsed;
        break;
      }
      case '--failures-file': options.failuresFile = value(); break;
      case '--database-id': options.databaseId = value(); break;
      case '--database-name': options.databaseName = value(); break;
      default: throw new Error(`未知选项：${arg}。使用 --help 查看用法。`);
    }
  }
  return options;
}

interface D1QueryResult<T> {
  success: boolean;
  results?: T[];
  meta?: { changes?: number };
}

/**
 * 通过 Cloudflare D1 REST API 适配 RekeyDatabase。
 * 表名与列名只来自 ENCRYPTED_TABLES 固定白名单，不拼接任何外部输入。
 */
export function createRemoteDatabase(api: CloudflareApi, accountId: string, databaseUuid: string): RekeyDatabase {
  const path = `/accounts/${accountId}/d1/database/${databaseUuid}/query`;
  async function query<T>(sql: string, params: unknown[] = []): Promise<{ results: T[]; changes: number }> {
    const batch = await api.request<D1QueryResult<T>[]>(path, 'POST', { sql, params });
    if (!Array.isArray(batch) || batch.length !== 1 || batch[0]?.success !== true
      || !Array.isArray(batch[0].results)) {
      throw new Error('D1 查询失败或返回格式异常。');
    }
    return { results: batch[0].results!, changes: batch[0].meta?.changes ?? 0 };
  }

  const allowed = new Set(ENCRYPTED_TABLES.map((spec) => spec.table));
  const assertSpec = (spec: RekeyTableSpec): void => {
    if (!allowed.has(spec.table) || !/^[a-z_]+$/.test(spec.idColumn)) {
      throw new Error(`不允许访问的表或列：${spec.table}.${spec.idColumn}`);
    }
  };

  return {
    async listExistingTables(): Promise<Set<string>> {
      const names = ENCRYPTED_TABLES.map((spec) => `'${spec.table}'`).join(', ');
      const { results } = await query<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${names})`,
      );
      return new Set(results.map((row) => row.name));
    },
    async selectBatch(spec: RekeyTableSpec, afterId: string, limit: number): Promise<RekeyRow[]> {
      assertSpec(spec);
      const { results } = await query<{ id: string; account_id: string; encrypted_payload: string }>(
        `SELECT ${spec.idColumn} AS id, account_id, encrypted_payload FROM ${spec.table}`
        + ` WHERE ${spec.idColumn} > ? ORDER BY ${spec.idColumn} ASC LIMIT ?`,
        [afterId, limit],
      );
      return results.map((row) => ({ id: row.id, accountId: row.account_id, ciphertext: row.encrypted_payload }));
    },
    async updatePayload(spec: RekeyTableSpec, row: RekeyRow, nextCiphertext: string): Promise<number> {
      assertSpec(spec);
      const { changes } = await query(
        `UPDATE ${spec.table} SET encrypted_payload = ?`
        + ` WHERE ${spec.idColumn} = ? AND account_id = ? AND encrypted_payload = ?`,
        [nextCiphertext, row.id, row.accountId, row.ciphertext],
      );
      return changes;
    },
    async readPayload(spec: RekeyTableSpec, id: string): Promise<string | undefined> {
      assertSpec(spec);
      const { results } = await query<{ encrypted_payload: string }>(
        `SELECT encrypted_payload FROM ${spec.table} WHERE ${spec.idColumn} = ? LIMIT 1`,
        [id],
      );
      return results[0]?.encrypted_payload;
    },
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!token) throw new Error('缺少 CLOUDFLARE_API_TOKEN。');
  const keyEnv = {
    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
    ENCRYPTION_KEYS: process.env.ENCRYPTION_KEYS,
  };
  let keyConfig;
  try {
    keyConfig = validateEncryptionKeyConfig(keyEnv);
  } catch (error) {
    throw new Error(`密钥配置无效：${(error as Error).message}`);
  }
  const decryptKids = new Set<string>();
  if (keyConfig.legacyKid) decryptKids.add(keyConfig.legacyKid);
  for (const key of keyConfig.keys) decryptKids.add(key.kid);

  const api = new CloudflareApi(token);
  const accountId = await resolveAccountId(api, process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? '');
  const databaseName = options.databaseName || process.env.D1_DATABASE_NAME?.trim() || 'edgessh-accounts';
  const databaseId = options.databaseId || process.env.D1_DATABASE_ID?.trim() || undefined;
  const database = await findExistingDatabase({
    accountId, apiToken: token, databaseName, ...(databaseId ? { databaseId } : {}),
  });
  if (!database) throw new Error(`找不到 D1 数据库 ${databaseName}；不会自动创建。`);

  console.log(`数据库：${database.name}（${database.uuid}）`);
  console.log(`写密钥 kid：${keyConfig.active.kid}`);
  console.log(`可解密密钥 kid：${[...decryptKids].join(', ')}`);
  console.log(options.dryRun ? '模式：dry-run（只校验，不写入任何数据）' : '模式：实际重加密');
  if (keyConfig.active.kid) {
    const others = [...decryptKids].filter((kid) => kid !== keyConfig.active.kid);
    if (!others.length) {
      console.log('提示：当前只有写密钥可解密；若存在旧密钥密文将逐行报告解密失败。');
    }
  }

  const db = createRemoteDatabase(api, accountId, database.uuid);
  const report = await reencryptAll({
    db,
    keys: keyEnv,
    batchSize: options.batchSize,
    dryRun: options.dryRun,
    onProgress: (progress) => {
      console.log(`[${progress.table}] 扫描 ${progress.scanned}，跳过 ${progress.skipped}，`
        + `待重加密 ${progress.wouldRotate}，已重加密 ${progress.rotated}，失败 ${progress.failed}`);
    },
  });

  for (const summary of report.tables) {
    console.log(`${summary.table}: 扫描 ${summary.scanned}，跳过（已是写密钥） ${summary.skipped}，`
      + `待重加密 ${summary.wouldRotate}，已重加密 ${summary.rotated}，失败 ${summary.failed}`);
  }
  if (report.missingTables.length) console.log(`数据库中不存在（跳过）：${report.missingTables.join(', ')}`);
  const totals = report.totals;
  console.log(`合计：扫描 ${totals.scanned}，跳过 ${totals.skipped}，待重加密 ${totals.wouldRotate}，`
    + `已重加密 ${totals.rotated}，失败 ${totals.failed}`);

  if (report.failures.length) {
    console.log(`失败记录（最多显示前 20 条，共 ${report.failures.length} 条）：`);
    for (const failure of report.failures.slice(0, 20)) {
      console.log(`  ${failure.table} ${failure.id}: ${failure.reason}`);
    }
  }
  if (options.failuresFile) {
    await writeFile(options.failuresFile, JSON.stringify({
      generatedAt: new Date().toISOString(),
      dryRun: report.dryRun,
      activeKid: report.activeKid,
      failures: report.failures,
    }, null, 2), 'utf8');
    console.log(`失败记录已写入 ${options.failuresFile}`);
  }

  if (report.failures.length) {
    console.log('存在未完成的记录。已成功重加密的行不会重复处理，修复问题后可直接重跑本条命令续跑。');
    process.exitCode = 1;
  } else if (report.dryRun) {
    console.log('dry-run 校验通过：所有密文均可用当前密钥配置解密。');
  } else {
    console.log('重加密完成：所有已扫描密文均使用当前写密钥并通过回读校验。');
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
