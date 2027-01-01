import { spawn } from 'node:child_process';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'smol-toml';
import { ensureDatabase } from './cloudflare-d1.ts';
import { ensureR2Buckets } from './cloudflare-r2.ts';
import { createDeploymentConfig, createPreviewDeploymentConfig, readDeploymentSettings } from './deployment-config.ts';
import { CloudflareApi, resolveAccountId } from './cloudflare-api.ts';
import { resolveWorkerHostname, resolveWorkersDevSubdomain } from './cloudflare-access.ts';
import { previewOrigin } from '../src/forwarding/security.ts';
import {
  maskSecrets, prepareEncryptionSecret, prepareSessionSigningSecrets, readWorkerSecretNames, readWorkerVariable,
} from './deployment-secrets.ts';
import { prepareAuthentication, requiredAuthSecrets } from './deployment-auth.ts';
import { readWorkspaceState, updateWorkspaceState } from './workspace-state.ts';
import { verifyGithubDeployment } from './deployment-health.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const CRYPTO_CPU_NOTE = '提示：带口令的 OpenSSH 新格式私钥（bcrypt KDF，ssh-keygen 默认 16/24 轮）单次解密约需 0.2–0.4 秒 CPU，超过 Workers Free 每请求 10ms 的 CPU 上限。使用此类私钥连接请改用 Workers Paid 计划，或改用无口令私钥（EdgeSSH 仍会用 ENCRYPTION_KEY 以 AES-256-GCM 加密存入 D1），也可用 ssh-keygen -a 降低导出轮数（仍受计划额度约束）；详见 docs/development/crypto-cpu.md。';
const generatedConfig = '.wrangler.generated.toml';
const previewGeneratedConfig = '.wrangler.preview.generated.toml';
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));

async function runWrangler(args: string[], input?: string, configPath = generatedConfig): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [wrangler, ...args, '--config', configPath], {
      cwd: root,
      env: { ...process.env, CI: 'true' },
      stdio: [input === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'],
    });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`Wrangler ${args[0]} 失败（退出码 ${code}）。`)));
    if (input !== undefined) {
      child.stdin!.on('error', reject);
      child.stdin!.end(input);
    }
  });
}

async function main(): Promise<void> {
  const template = parse(await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8'));
  const settings = readDeploymentSettings(template, process.env);
  if (process.argv.includes('--validate-only')) {
    console.log('部署配置校验通过。');
    console.log(CRYPTO_CPU_NOTE);
    return;
  }

  const api = new CloudflareApi(settings.apiToken);
  settings.accountId = await resolveAccountId(api, settings.accountId);
  process.env.CLOUDFLARE_ACCOUNT_ID = settings.accountId;
  const existingSecrets = await readWorkerSecretNames(api, settings);
  const hostname = settings.customDomain || await resolveWorkerHostname(api, settings);
  let preview = await readWorkerVariable(api, settings, 'PREVIEW_ORIGIN');
  let previewHostname: string | undefined;
  if (settings.deployPreview) {
    previewHostname = settings.previewDomain || `${settings.workerName}-preview.${await resolveWorkersDevSubdomain(api, settings)}.workers.dev`;
    preview = previewOrigin(`https://${previewHostname}`, `https://${hostname}`);
  }
  const database = await ensureDatabase(settings);
  // 确保录制与云端备份（C5）两个 R2 绑定桶都存在；备份桶缺失时备份任务在运行期自动跳过。
  const r2BucketNames = ((template.r2_buckets as Array<{ binding?: string; bucket_name?: string }> | undefined) ?? [])
    .map((binding) => binding.bucket_name ?? '').filter(Boolean);
  if (r2BucketNames.length) await ensureR2Buckets(settings, r2BucketNames);
  const workspace = await readWorkspaceState(api, settings, database);
  const deployedProvider = workspace.authProvider
    ?? await readWorkerVariable(api, settings, 'AUTH_PROVIDER');
  if (deployedProvider !== undefined && deployedProvider !== 'cloudflare' && deployedProvider !== 'github' && deployedProvider !== 'oidc') {
    throw new Error('已部署的认证方式无效，停止自动覆盖。');
  }
  const deployedGitHubId = workspace.githubAdminId
    ?? (settings.authProvider === 'github'
      ? await readWorkerVariable(api, settings, 'GH_ADMIN_ID')
        // 旧版 Worker 若尚未把管理员 ID 写入 D1，迁移时沿用其原绑定。
        ?? await readWorkerVariable(api, settings, 'GITHUB_ADMIN_ID')
      : undefined);
  if (deployedGitHubId && !/^[1-9]\d*$/.test(deployedGitHubId)) {
    throw new Error('已部署的 GitHub 管理员数字 ID 无效，停止自动覆盖。');
  }
  const authentication = await prepareAuthentication(api, settings, hostname, {
    existingSecrets,
    fixedGithubAdminId: deployedGitHubId,
    fixedAccessAdminEmail: workspace.accessAdminEmail,
    previousProvider: deployedProvider,
  });
  const secrets = {
    ...authentication.secrets,
    ...await prepareEncryptionSecret(api, settings, database, existingSecrets),
    ...prepareSessionSigningSecrets(settings),
    ...(process.env.MESH_API_TOKEN ? { MESH_API_TOKEN: process.env.MESH_API_TOKEN } : {}),
  };
  maskSecrets(secrets);
  const config = createDeploymentConfig(template, settings, database, {
    hostname, ...(preview ? { previewOrigin: preview } : {}), githubAdminId: authentication.githubAdminId,
  });
  // 临时配置放在仓库根目录，保持 assets、main、migrations_dir 的相对路径语义。
  await writeFile(new URL(`../${generatedConfig}`, import.meta.url), stringify(config), 'utf8');
  console.log(`部署 Worker ${settings.workerName}，使用 D1 ${database.name}（${database.uuid}）。`);
  if (settings.observabilityEnabled) {
    console.log('已通过 OBSERVABILITY_ENABLED 开启 Cloudflare Workers Observability 结构化日志（不含自动调用日志、Traces 与 Issues）；按 Workers Logs 用量计费，排障完成后取消该变量并重新部署即可关闭。');
  }
  await runWrangler(['d1', 'migrations', 'apply', 'DB', '--remote']);
  // Secret 只通过标准输入发送，不写临时文件或命令行参数；首次部署由 Wrangler 创建草稿 Worker。
  if (Object.keys(secrets).length) await runWrangler(['secret', 'bulk'], JSON.stringify(secrets));
  await runWrangler(['deploy']);
  await updateWorkspaceState(api, settings, database, workspace, {
    githubAdminId: authentication.githubAdminId,
    accessAdminEmail: authentication.accessAdminEmail,
  });
  // Wrangler 默认保留既有 Secret；部署后再次核对名称，避免把缺少认证的版本当作成功。
  const deployedSecrets = await readWorkerSecretNames(api, settings);
  // 支持单 ENCRYPTION_KEY 与多密钥 ENCRYPTION_KEYS；二者至少存在一个。
  if (!deployedSecrets.has('ENCRYPTION_KEY') && !deployedSecrets.has('ENCRYPTION_KEYS')) {
    throw new Error('部署后缺少 Worker Secret：ENCRYPTION_KEY（或 ENCRYPTION_KEYS）。');
  }
  for (const name of requiredAuthSecrets(settings.authProvider)) {
    if (!deployedSecrets.has(name)) throw new Error(`部署后缺少 Worker Secret：${name}。`);
  }
  if (settings.authProvider === 'github') {
    await verifyGithubDeployment(hostname, settings.githubClientId!);
    console.log('GitHub 登录入口签名与 D1 工作区验收通过（真实 GitHub 授权仍需管理员登录完成）。');
  }
  // 预览 Worker 只做代理入口和 DO 绑定，不执行迁移、不写入任何 Secret。
  if (settings.deployPreview) {
    const previewConfig = createPreviewDeploymentConfig(template, settings, preview!);
    await writeFile(new URL(`../${previewGeneratedConfig}`, import.meta.url), stringify(previewConfig), 'utf8');
    await runWrangler(['deploy'], undefined, previewGeneratedConfig);
  }
  console.log(`部署完成：https://${hostname}${settings.deployPreview ? `，预览：https://${previewHostname}` : '（仅主 Worker）'}`);
  console.log(CRYPTO_CPU_NOTE);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `## EdgeSSH 部署完成\n\n入口：https://${hostname}\n\n${settings.deployPreview ? `预览：https://${previewHostname}\n\n` : ''}登录方式：${settings.authProvider}\n\n`
      + (settings.authProvider === 'github' ? `GitHub OAuth 回调地址：https://${hostname}/auth/callback\n\n` : '')
      + (settings.authProvider === 'oidc' ? `OIDC 回调地址：https://${hostname}/auth/callback\n\n` : '')
      + 'D1 已迁移，运行时 Secret 已保存在 Cloudflare。后续部署保留原加密密钥与管理员资料。\n');
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
