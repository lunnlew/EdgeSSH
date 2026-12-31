import { randomBytes } from 'node:crypto';
import { CloudflareApi } from './cloudflare-api.ts';
import type { Database, DeploymentSettings, RuntimeSecrets } from './deployment-config.ts';

export async function readWorkerSecretNames(api: CloudflareApi, settings: DeploymentSettings): Promise<Set<string>> {
  const base = `/accounts/${settings.accountId}/workers/scripts`;
  // 明确查找 Worker，而不是把 403/404 一律当成“首次部署”，避免误生成新密钥。
  const workers = await api.request<{ id: string }[]>(base);
  if (!workers.some((worker) => worker.id === settings.workerName)) return new Set();
  const secrets = await api.request<{ name: string }[]>(`${base}/${settings.workerName}/secrets`);
  return new Set(secrets.map((secret) => secret.name));
}

export async function readWorkerVariable(
  api: CloudflareApi,
  settings: DeploymentSettings,
  name: string,
): Promise<string | undefined> {
  const base = `/accounts/${settings.accountId}/workers/scripts`;
  const workers = await api.request<{ id: string }[]>(base);
  if (!workers.some((worker) => worker.id === settings.workerName)) return undefined;
  const configuration = await api.request<{ bindings: { name: string; type: string; text?: string }[] }>(
    `${base}/${settings.workerName}/settings`,
  );
  const binding = configuration.bindings.find((entry) => entry.name === name && entry.type === 'plain_text');
  return binding?.text;
}

export async function prepareEncryptionSecret(
  api: CloudflareApi,
  settings: DeploymentSettings,
  database: Database,
  existing: Set<string>,
): Promise<Partial<RuntimeSecrets>> {
  // 显式配置的多密钥列表（ENCRYPTION_KEYS）由部署者主动同步，用于启用轮换或移除旧密钥；
  // 旧 ENCRYPTION_KEY 只在 Worker 尚无该 Secret 时写入，绝不覆盖线上已有原密钥。
  // 未提供 ENCRYPTION_KEYS 时保留 Worker 上已有的 ENCRYPTION_KEY / ENCRYPTION_KEYS。
  const explicit: Partial<RuntimeSecrets> = {};
  if (!existing.has('ENCRYPTION_KEY') && settings.secrets.ENCRYPTION_KEY) {
    explicit.ENCRYPTION_KEY = settings.secrets.ENCRYPTION_KEY;
  }
  if (settings.secrets.ENCRYPTION_KEYS) explicit.ENCRYPTION_KEYS = settings.secrets.ENCRYPTION_KEYS;
  if (Object.keys(explicit).length) return explicit;
  if (existing.has('ENCRYPTION_KEY') || existing.has('ENCRYPTION_KEYS')) return {};
  const path = `/accounts/${settings.accountId}/d1/database/${database.uuid}/query`;
  const tables = await api.request<{ results: { name: string }[]; success: boolean }[]>(path, 'POST', {
    sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('hosts', 'snippets', 'forward_rules', 'keychain', 'workspace_security')",
  });
  if (tables.some((query) => !query.success)) throw new Error('无法确认 D1 状态，停止生成密钥。');
  for (const { name } of tables[0].results) {
    const rows = await api.request<{ results: unknown[]; success: boolean }[]>(path, 'POST', {
      // 表名仅来自上方固定白名单；只有密钥链、没有主机的工作区也不能换加密密钥。
      sql: `SELECT 1 FROM ${name} LIMIT 1`,
    });
    if (rows.some((query) => !query.success)) throw new Error('无法确认 D1 状态，停止生成密钥。');
    if (rows[0].results.length) {
      throw new Error('D1 已有加密资料但 Worker 缺少 ENCRYPTION_KEY。请恢复原密钥，不能生成替代密钥。');
    }
  }
  return { ENCRYPTION_KEY: randomBytes(32).toString('base64') };
}

/**
 * 显式配置的会话/step-up 独立签名密钥由部署者主动同步：
 * SESSION_SIGNING_KEYS（kid:key 列表，第一项签发，其余验签）用于轮换；
 * SESSION_SIGNING_KEY 仅在显式提供时同步。未提供时保留 Worker 现有值，旧 ENCRYPTION_KEY 派生回退继续有效。
 */
export function prepareSessionSigningSecrets(settings: DeploymentSettings): Partial<RuntimeSecrets> {
  const explicit: Partial<RuntimeSecrets> = {};
  if (settings.secrets.SESSION_SIGNING_KEYS) explicit.SESSION_SIGNING_KEYS = settings.secrets.SESSION_SIGNING_KEYS;
  if (settings.secrets.SESSION_SIGNING_KEY) explicit.SESSION_SIGNING_KEY = settings.secrets.SESSION_SIGNING_KEY;
  return explicit;
}

export function maskSecrets(secrets: Partial<RuntimeSecrets>): void {
  if (process.env.GITHUB_ACTIONS === 'true') {
    for (const value of Object.values(secrets)) console.log(`::add-mask::${value}`);
  }
}
