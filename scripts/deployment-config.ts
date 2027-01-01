import type { TomlTable } from 'smol-toml';
import { nodeEncryptionKeyId, validateEncryptionKeyConfig } from './encryption-keys.ts';
import { normalizeSessionSigningKeySecret, parseSessionSigningKeyEntries } from '../src/accounts/crypto.ts';

export const runtimeSecretNames = [
  'ENCRYPTION_KEY', 'ENCRYPTION_KEYS', 'SESSION_SIGNING_KEY', 'SESSION_SIGNING_KEYS',
  'ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'GH_CLIENT_SECRET', 'OIDC_CLIENT_SECRET',
] as const;
export type RuntimeSecrets = Record<(typeof runtimeSecretNames)[number], string>;

export interface DeploymentSettings {
  accountId: string;
  apiToken: string;
  workerName: string;
  databaseName: string;
  databaseId?: string;
  customDomain?: string;
  previewDomain?: string;
  deployPreview?: boolean;
  observabilityEnabled: boolean;
  authProvider: 'cloudflare' | 'github' | 'oidc';
  githubClientId?: string;
  githubAdmin?: string;
  githubAdminId?: string;
  oidcIssuer?: string;
  oidcClientId?: string;
  oidcAdminSub?: string;
  adminEmail?: string;
  identityProviderIds: string[];
  auditLimit?: string;
  /** session.create 审计采样：on / off / N（每 N 条记录 1 条）；缺省 on。 */
  auditSessionCreate?: string;
  /** 浏览器会话空闲超时（分钟，5–43200）；缺省运行期默认 1440（24 小时）。 */
  sessionIdleTimeoutMinutes?: string;
  secrets: Partial<RuntimeSecrets>;
}

export interface Database {
  uuid: string;
  name: string;
}

export function readDeploymentSettings(
  template: TomlTable,
  env: NodeJS.ProcessEnv,
): DeploymentSettings {
  const authProvider = env.AUTH_PROVIDER?.trim() || 'cloudflare';
  if (authProvider !== 'cloudflare' && authProvider !== 'github' && authProvider !== 'oidc') {
    throw new Error('AUTH_PROVIDER 只能是 cloudflare、github 或 oidc。');
  }
  const required = [
    'CLOUDFLARE_API_TOKEN',
    ...(authProvider === 'github' ? ['GH_CLIENT_ID', 'GH_CLIENT_SECRET'] : []),
    ...(authProvider === 'oidc' ? ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_ADMIN_SUB', 'OIDC_CLIENT_SECRET'] : []),
  ];
  const missing = required.filter((name) => !env[name]?.trim());
  if (missing.length) throw new Error(`缺少部署配置：${missing.join(', ')}。请在 GitHub Actions 中配置。`);

  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim() || '';
  if (accountId && !/^[a-f0-9]{32}$/i.test(accountId)) throw new Error('CLOUDFLARE_ACCOUNT_ID 必须是 32 位十六进制账户 ID。');
  const workerName = env.WORKER_NAME?.trim() || String(template.name);
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(workerName)) throw new Error('WORKER_NAME 必须是 1–63 位小写字母、数字或连字符，且不能以连字符开头。');
  const deployPreviewValue = env.DEPLOY_PREVIEW_WORKER?.trim().toLowerCase() || 'false';
  if (deployPreviewValue !== 'true' && deployPreviewValue !== 'false') throw new Error('DEPLOY_PREVIEW_WORKER 只能是 true 或 false。');
  const deployPreview = deployPreviewValue === 'true';
  if (deployPreview && `${workerName}-preview`.length > 63) throw new Error('WORKER_NAME 加上 -preview 后不能超过 63 位。');
  const observabilityValue = env.OBSERVABILITY_ENABLED?.trim().toLowerCase() || 'false';
  if (!['true', '1', 'false', '0'].includes(observabilityValue)) {
    throw new Error('OBSERVABILITY_ENABLED 只能是 true/false 或 1/0。');
  }
  const observabilityEnabled = observabilityValue === 'true' || observabilityValue === '1';

  const databases = template.d1_databases as TomlTable[] | undefined;
  const database = databases?.find((binding) => binding.binding === 'DB');
  if (!database) throw new Error('wrangler.toml 缺少 DB 数据库绑定。');
  // 改 Worker 名时默认隔离数据库；只有显式指定名称或 ID 才复用另一实例的数据。
  const databaseName = env.D1_DATABASE_NAME?.trim()
    || (workerName === template.name ? String(database.database_name) : `${workerName}-accounts`);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(databaseName)) throw new Error('D1_DATABASE_NAME 必须是 1–64 位字母、数字、下划线或连字符，且以字母或数字开头。');
  const databaseId = env.D1_DATABASE_ID?.trim() || (database.database_id as string | undefined);
  if (databaseId && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(databaseId)) {
    throw new Error('D1_DATABASE_ID 必须是有效的数据库 UUID。');
  }
  const customDomain = env.CUSTOM_DOMAIN?.trim();
  if (customDomain && !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(customDomain)) {
    throw new Error('CUSTOM_DOMAIN 只能填写完整域名，不能包含协议、路径或通配符。');
  }
  if (customDomain?.toLowerCase().endsWith('.workers.dev')) {
    throw new Error('CUSTOM_DOMAIN 不能填写 workers.dev 地址；使用 Worker 自带域名时请删除或留空该配置。');
  }
  const previewDomain = deployPreview ? env.PREVIEW_DOMAIN?.trim() : undefined;
  if (deployPreview && previewDomain && !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(previewDomain)) {
    throw new Error('PREVIEW_DOMAIN 只能填写完整域名，不能包含协议、路径或通配符。');
  }
  if (deployPreview && previewDomain?.toLowerCase().endsWith('.workers.dev')) {
    throw new Error('PREVIEW_DOMAIN 不能填写 workers.dev 地址；请使用自定义跨站域名，或留空自动生成预览地址。');
  }

  const adminEmail = authProvider === 'cloudflare' ? env.ADMIN_EMAIL?.trim().toLowerCase() : undefined;
  if (adminEmail && !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(adminEmail)) {
    throw new Error('ADMIN_EMAIL 必须是一个完整的管理员邮箱，不能填写多个邮箱或整个域名。');
  }
  const identityProviderIds = authProvider === 'cloudflare'
    ? [...new Set((env.ACCESS_IDP_IDS || '').split(',').map((id) => id.trim()).filter(Boolean))] : [];
  if (identityProviderIds.some((id) => !/^[a-f0-9-]{36}$/i.test(id))) {
    throw new Error('ACCESS_IDP_IDS 必须是逗号分隔的 Cloudflare 身份提供程序 UUID。');
  }
  const auditLimit = env.AUDIT_LIMIT?.trim() || undefined;
  if (auditLimit && (!/^\d+$/.test(auditLimit) || Number(auditLimit) < 50 || Number(auditLimit) > 1000)) {
    throw new Error('AUDIT_LIMIT 必须是 50 到 1000 之间的整数。');
  }
  const auditSessionCreate = env.AUDIT_SESSION_CREATE?.trim().toLowerCase() || undefined;
  if (auditSessionCreate && !['on', 'off'].includes(auditSessionCreate)
    && !(/^\d+$/.test(auditSessionCreate) && Number(auditSessionCreate) >= 1)) {
    throw new Error('AUDIT_SESSION_CREATE 只能是 on、off 或 ≥1 的采样整数（N 表示每 N 条记录 1 条，1 等价于 on）。');
  }
  const sessionIdleTimeoutMinutes = env.SESSION_IDLE_TIMEOUT_MINUTES?.trim() || undefined;
  if (sessionIdleTimeoutMinutes && (!/^\d+$/.test(sessionIdleTimeoutMinutes)
    || Number(sessionIdleTimeoutMinutes) < 5 || Number(sessionIdleTimeoutMinutes) > 43200)) {
    throw new Error('SESSION_IDLE_TIMEOUT_MINUTES 必须是 5 到 43200 之间的整数（分钟）。');
  }
  const githubClientId = authProvider === 'github' ? env.GH_CLIENT_ID!.trim() : undefined;
  const githubAdmin = authProvider === 'github' ? env.GH_ADMIN?.trim().toLowerCase() || undefined : undefined;
  if (githubAdmin && !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/.test(githubAdmin)) {
    throw new Error('GH_ADMIN 必须是一个 GitHub 用户名。');
  }
  const githubAdminId = authProvider === 'github' ? env.GH_ADMIN_ID?.trim() || undefined : undefined;
  if (githubAdminId && !/^[1-9]\d*$/.test(githubAdminId)) {
    throw new Error('GH_ADMIN_ID 必须是 GitHub 个人账号的数字用户 ID。');
  }
  const oidcIssuer = authProvider === 'oidc' ? normalizeOidcIssuer(env.OIDC_ISSUER!.trim()) : undefined;
  const oidcClientId = authProvider === 'oidc' ? env.OIDC_CLIENT_ID!.trim() : undefined;
  if (oidcClientId && (oidcClientId.length > 256 || /[\u0000-\u001f\u007f]/.test(oidcClientId))) {
    throw new Error('OIDC_CLIENT_ID 不能超过 256 个字符或包含控制字符。');
  }
  const oidcAdminSub = authProvider === 'oidc' ? env.OIDC_ADMIN_SUB!.trim() : undefined;
  if (oidcAdminSub && (oidcAdminSub.length > 512 || /[\u0000-\u001f\u007f]/.test(oidcAdminSub))) {
    throw new Error('OIDC_ADMIN_SUB 不能超过 512 个字符或包含控制字符。');
  }
  const selectedSecrets = authProvider === 'github'
    ? ['ENCRYPTION_KEY', 'ENCRYPTION_KEYS', 'SESSION_SIGNING_KEY', 'SESSION_SIGNING_KEYS', 'GH_CLIENT_SECRET']
    : authProvider === 'oidc'
      ? ['ENCRYPTION_KEY', 'ENCRYPTION_KEYS', 'SESSION_SIGNING_KEY', 'SESSION_SIGNING_KEYS', 'OIDC_CLIENT_SECRET']
      : ['ENCRYPTION_KEY', 'ENCRYPTION_KEYS', 'SESSION_SIGNING_KEY', 'SESSION_SIGNING_KEYS', 'ACCESS_TEAM_DOMAIN', 'ACCESS_AUD'];
  const secrets = Object.fromEntries(selectedSecrets
    .filter((name) => env[name]?.trim())
    .map((name) => [name, env[name]!.trim()])) as Partial<RuntimeSecrets>;
  if (secrets.ENCRYPTION_KEY) {
    const key = Buffer.from(secrets.ENCRYPTION_KEY, 'base64');
    if (!/^[A-Za-z0-9+/]{43}=?$/.test(secrets.ENCRYPTION_KEY)
      || key.length !== 32
      || key.toString('base64').replace(/=+$/, '') !== secrets.ENCRYPTION_KEY.replace(/=+$/, '')) {
      throw new Error('ENCRYPTION_KEY 必须是 Base64 编码的 32 字节密钥；已有数据时必须继续使用原密钥。');
    }
  }
  if (secrets.ENCRYPTION_KEYS) {
    try {
      validateEncryptionKeyConfig({
        ...(secrets.ENCRYPTION_KEY ? { ENCRYPTION_KEY: secrets.ENCRYPTION_KEY } : {}),
        ENCRYPTION_KEYS: secrets.ENCRYPTION_KEYS,
      });
    } catch (error) {
      throw new Error(`ENCRYPTION_KEYS 无效：${(error as Error).message}`);
    }
  }
  if (secrets.SESSION_SIGNING_KEYS) {
    try {
      const entries = parseSessionSigningKeyEntries(secrets.SESSION_SIGNING_KEYS, 'SESSION_SIGNING_KEYS');
      const encryption = secrets.ENCRYPTION_KEY || secrets.ENCRYPTION_KEYS
        ? validateEncryptionKeyConfig({
          ...(secrets.ENCRYPTION_KEY ? { ENCRYPTION_KEY: secrets.ENCRYPTION_KEY } : {}),
          ...(secrets.ENCRYPTION_KEYS ? { ENCRYPTION_KEYS: secrets.ENCRYPTION_KEYS } : {}),
        })
        : undefined;
      // 与 Worker 运行时一致：无 kid 旧令牌按 ENCRYPTION_KEY（或 ENCRYPTION_KEYS 第一项）派生，
      // 显式签名 kid 与之冲突（不同密钥）会导致运行时拒绝，部署阶段提前报错。
      const legacySecret = secrets.ENCRYPTION_KEY ? encryption?.legacySecret : encryption?.keys[0]?.secret;
      if (legacySecret) {
        const legacyKid = nodeEncryptionKeyId(legacySecret);
        for (const entry of entries) {
          if (entry.kid === legacyKid && entry.secret !== legacySecret) {
            throw new Error(`key id "${legacyKid}" 与资料加密密钥的旧签名派生 kid 冲突`);
          }
        }
      }
    } catch (error) {
      throw new Error(`SESSION_SIGNING_KEYS 无效：${(error as Error).message}`);
    }
  }
  if (secrets.SESSION_SIGNING_KEY) {
    try {
      normalizeSessionSigningKeySecret(secrets.SESSION_SIGNING_KEY, 'SESSION_SIGNING_KEY');
    } catch (error) {
      throw new Error(`SESSION_SIGNING_KEY 无效：${(error as Error).message}`);
    }
  }
  if (secrets.ACCESS_TEAM_DOMAIN && !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(secrets.ACCESS_TEAM_DOMAIN)) {
    throw new Error('ACCESS_TEAM_DOMAIN 必须形如 team.cloudflareaccess.com，不包含 https://。');
  }
  if (runtimeSecretNames.some((name) => name in ((template.vars as TomlTable | undefined) ?? {}))) {
    throw new Error('运行时 Secret 不得放在 wrangler.toml 的 vars 中，请使用 Worker Secrets。');
  }

  return {
    accountId, apiToken: env.CLOUDFLARE_API_TOKEN!.trim(), workerName,
    databaseName, databaseId, customDomain, previewDomain, deployPreview, observabilityEnabled,
    authProvider, githubClientId, githubAdmin, githubAdminId,
    oidcIssuer, oidcClientId, oidcAdminSub,
    adminEmail, identityProviderIds, auditLimit, auditSessionCreate, sessionIdleTimeoutMinutes, secrets,
  };
}

function normalizeOidcIssuer(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('OIDC_ISSUER 必须是 https URL。'); }
  if (url.protocol !== 'https:' || url.search || url.hash || raw.includes('?') || raw.includes('#')
    || url.username || url.password || raw.length > 2048 || /[\u0000-\u001f\u007f\s]/.test(raw)) {
    throw new Error('OIDC_ISSUER 必须是 https URL，且不能包含 query、fragment、凭据或空白字符。');
  }
  return raw.replace(/\/+$/, '');
}

/**
 * Workers Observability 默认关闭；OBSERVABILITY_ENABLED=1 时只开启持久化结构化日志，
 * 仍关闭自动调用日志（invocation_logs）、Traces 与 Issues 以控制日志量与费用，
 * 并保留查询字符串脱敏。
 */
export function observabilityConfig(enabled: boolean): TomlTable {
  return {
    enabled,
    redact_query_string: true,
    logs: { enabled, invocation_logs: false },
    traces: { enabled: false },
    issues: { enabled: false },
  };
}

export function createDeploymentConfig(
  template: TomlTable,
  settings: DeploymentSettings,
  database: Database,
  runtime?: { hostname: string; previewOrigin?: string; githubAdminId?: string },
): TomlTable {
  return {
    ...template,
    account_id: settings.accountId,
    name: settings.workerName,
    // 自定义入口启用时关闭备用公网入口，避免绕过对应的 Access 登录页。
    workers_dev: !settings.customDomain,
    preview_urls: false,
    observability: observabilityConfig(settings.observabilityEnabled),
    vars: {
      ...template.vars as TomlTable,
      AUTH_PROVIDER: settings.authProvider,
      CLOUDFLARE_ACCOUNT_ID: settings.accountId,
      ...(settings.auditLimit ? { AUDIT_LIMIT: settings.auditLimit } : {}),
      ...(settings.auditSessionCreate ? { AUDIT_SESSION_CREATE: settings.auditSessionCreate } : {}),
      ...(settings.sessionIdleTimeoutMinutes ? { SESSION_IDLE_TIMEOUT_MINUTES: settings.sessionIdleTimeoutMinutes } : {}),
      ...(runtime ? { APP_ORIGIN: `https://${runtime.hostname}` } : {}),
      ...(runtime?.previewOrigin ? { PREVIEW_ORIGIN: runtime.previewOrigin } : {}),
      ...(settings.authProvider === 'github' ? {
        GH_CLIENT_ID: settings.githubClientId!,
        ...(runtime?.githubAdminId ? { GH_ADMIN_ID: runtime.githubAdminId } : {}),
      } : {}),
      ...(settings.authProvider === 'oidc' ? {
        OIDC_ISSUER: settings.oidcIssuer!,
        OIDC_CLIENT_ID: settings.oidcClientId!,
        OIDC_ADMIN_SUB: settings.oidcAdminSub!,
      } : {}),
    },
    ...(settings.customDomain ? { routes: [{ pattern: settings.customDomain, custom_domain: true }] } : {}),
    d1_databases: (template.d1_databases as TomlTable[]).map((binding) => binding.binding === 'DB'
      ? { ...binding, database_name: database.name, database_id: database.uuid }
      : binding),
  };
}

export function createPreviewDeploymentConfig(template: TomlTable, settings: DeploymentSettings, previewOrigin: string): TomlTable {
  const previewTemplate = {
    name: `${settings.workerName}-preview`,
    main: 'src/preview-worker.ts',
    compatibility_date: template.compatibility_date,
    logpush: template.logpush ?? false,
    observability: observabilityConfig(settings.observabilityEnabled),
    workers_dev: !settings.previewDomain,
    preview_urls: false,
    vars: { PREVIEW_ORIGIN: previewOrigin },
    durable_objects: { bindings: [{ name: 'SSH_SESSIONS', class_name: 'SSHSessionDO', script_name: settings.workerName }] },
    ...(settings.previewDomain ? { routes: [{ pattern: settings.previewDomain, custom_domain: true }] } : {}),
  };
  return previewTemplate as TomlTable;
}
