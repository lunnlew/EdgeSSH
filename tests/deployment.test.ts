import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse, stringify } from 'smol-toml';
import { ensureDatabase } from '../scripts/cloudflare-d1.ts';
import { ensureR2Bucket } from '../scripts/cloudflare-r2.ts';
import { createDeploymentConfig, createPreviewDeploymentConfig, readDeploymentSettings } from '../scripts/deployment-config.ts';

const templateText = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
const template = parse(templateText);
const env = {
  CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
  CLOUDFLARE_API_TOKEN: 'test-token-not-a-real-credential',
  ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  ACCESS_TEAM_DOMAIN: 'example.cloudflareaccess.com',
  ACCESS_AUD: 'test-audience',
  DEPLOY_PREVIEW_WORKER: 'true',
};
const settings = readDeploymentSettings(template, env);
const database = { uuid: '00000000-0000-4000-8000-000000000001', name: 'edgessh-accounts' };

function json(result: unknown, success = true): Response {
  return Response.json({ success, result });
}

test('public template contains no account, database ID, custom domain or runtime secrets', () => {
  assert.equal(template.account_id, undefined);
  assert.equal(template.routes, undefined);
  assert.equal(template.workers_dev, true);
  assert.deepEqual(template.d1_databases, [{
    binding: 'DB', database_name: 'edgessh-accounts', migrations_dir: 'migrations',
  }]);
  assert.deepEqual(template.vars, {
    CONNECT_TIMEOUT_MS: '10000', SESSION_IDLE_TIMEOUT_MINUTES: '1440', HOST_HEALTH_ENABLED: 'false', CRON_ENABLED: 'false',
    CRON_BACKUP_ENABLED: 'false', CRON_BACKUP_INTERVAL_MINUTES: '1440', CRON_BACKUP_RETENTION: '7',
    CRON_SCHEDULED_ENABLED: 'false',
  });
  assert.deepEqual(template.triggers, { crons: ['0 * * * *', '*/5 * * * *'] });
});

test('generated config preserves application bindings and paths without persisting secrets', () => {
  const before = structuredClone(template);
  const config = createDeploymentConfig(template, settings, database);
  assert.equal(config.account_id, env.CLOUDFLARE_ACCOUNT_ID);
  assert.equal(config.name, 'edgessh');
  assert.deepEqual(config.d1_databases, [{
    binding: 'DB', database_name: database.name, database_id: database.uuid, migrations_dir: 'migrations',
  }]);
  for (const key of ['main', 'assets', 'build', 'migrations', 'durable_objects', 'compatibility_flags']) {
    assert.deepEqual(config[key], template[key]);
  }
  assert.ok((config.compatibility_flags as string[]).includes('webcrypto_modern_algorithms'));
  const serialized = stringify(config);
  for (const value of [env.CLOUDFLARE_API_TOKEN, ...Object.values(settings.secrets)]) {
    assert.equal(serialized.includes(value), false);
  }
  assert.deepEqual(parse(serialized), config);
  assert.deepEqual(template, before);
});

test('main and preview configs use the same preview origin and isolate preview bindings', () => {
  const origin = 'https://edgessh-preview.example.com';
  const main = createDeploymentConfig(template, settings, database, { hostname: 'edgessh.example.com', previewOrigin: origin });
  const preview = createPreviewDeploymentConfig(template, settings, origin);
  assert.equal((main.vars as Record<string, string>).PREVIEW_ORIGIN, origin);
  assert.equal((preview.vars as Record<string, string>).PREVIEW_ORIGIN, origin);
  assert.equal(preview.d1_databases, undefined);
  assert.equal(preview.assets, undefined);
  assert.equal(preview.vars && Object.keys(preview.vars as object).length, 1);
  assert.deepEqual(preview.durable_objects, { bindings: [{ name: 'SSH_SESSIONS', class_name: 'SSHSessionDO', script_name: 'edgessh' }] });
});

test('main and both preview deployment paths disable billable Worker telemetry by default', async () => {
  const main = createDeploymentConfig(template, settings, database);
  const preview = createPreviewDeploymentConfig(template, settings, 'https://edgessh-preview.example.com');
  const manualPreview = parse(await readFile(new URL('../wrangler.preview.toml', import.meta.url), 'utf8'));
  for (const config of [main, preview, manualPreview]) {
    assert.equal(config.logpush, false);
    assert.deepEqual(config.observability, {
      enabled: false,
      redact_query_string: true,
      logs: { enabled: false, invocation_logs: false },
      traces: { enabled: false },
      issues: { enabled: false },
    });
  }
});

test('OBSERVABILITY_ENABLED enables only structured logs in generated main and preview configs', () => {
  const expectedEnabled = {
    enabled: true,
    redact_query_string: true,
    logs: { enabled: true, invocation_logs: false },
    traces: { enabled: false },
    issues: { enabled: false },
  };
  for (const value of ['true', '1']) {
    const enabled = readDeploymentSettings(template, { ...env, OBSERVABILITY_ENABLED: value });
    assert.equal(enabled.observabilityEnabled, true);
    for (const config of [
      createDeploymentConfig(template, enabled, database),
      createPreviewDeploymentConfig(template, enabled, 'https://edgessh-preview.example.com'),
    ]) {
      assert.equal(config.logpush, false);
      assert.deepEqual(config.observability, expectedEnabled);
    }
  }
  for (const value of ['false', '0', '']) {
    const disabled = readDeploymentSettings(template, { ...env, OBSERVABILITY_ENABLED: value });
    assert.equal(disabled.observabilityEnabled, false);
    assert.deepEqual(createDeploymentConfig(template, disabled, database).observability, {
      enabled: false,
      redact_query_string: true,
      logs: { enabled: false, invocation_logs: false },
      traces: { enabled: false },
      issues: { enabled: false },
    });
  }
  assert.throws(
    () => readDeploymentSettings(template, { ...env, OBSERVABILITY_ENABLED: 'yes' }),
    /OBSERVABILITY_ENABLED/,
  );
});

test('worker, database and custom domain can be configured for another account', () => {
  const custom = readDeploymentSettings(template, {
    ...env, CLOUDFLARE_ACCOUNT_ID: 'b'.repeat(32), WORKER_NAME: 'my-ssh', CUSTOM_DOMAIN: 'ssh.example.com',
  });
  assert.equal(custom.databaseName, 'my-ssh-accounts');
  const config = createDeploymentConfig(template, custom, { ...database, name: custom.databaseName });
  assert.equal(config.name, 'my-ssh');
  assert.equal(config.account_id, 'b'.repeat(32));
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.deepEqual(config.routes, [{ pattern: 'ssh.example.com', custom_domain: true }]);
});

test('explicit database settings and manually configured template values are respected', () => {
  const custom = readDeploymentSettings(template, {
    ...env, WORKER_NAME: 'another-worker', D1_DATABASE_NAME: 'shared-data', D1_DATABASE_ID: database.uuid,
  });
  assert.equal(custom.databaseName, 'shared-data');
  assert.equal(custom.databaseId, database.uuid);
  const manualTemplate = {
    ...template,
    routes: [{ pattern: 'manual.example.com', custom_domain: true }],
    d1_databases: [{ binding: 'DB', database_name: database.name, database_id: database.uuid }],
  };
  const manual = readDeploymentSettings(manualTemplate, env);
  assert.equal(manual.databaseId, database.uuid);
  assert.deepEqual(createDeploymentConfig(manualTemplate, manual, database).routes, manualTemplate.routes);
});

test('missing deployment settings fail before provisioning and do not reveal values', () => {
  assert.throws(() => readDeploymentSettings(template, {}), /CLOUDFLARE_API_TOKEN/);
  const automatic = readDeploymentSettings(template, { CLOUDFLARE_API_TOKEN: 'token', ADMIN_EMAIL: 'Admin@example.com' });
  assert.equal(automatic.accountId, '');
  assert.equal(automatic.adminEmail, 'admin@example.com');
  assert.deepEqual(automatic.secrets, {});
});

test('invalid account, resource, domain and runtime configuration fail validation', () => {
  for (const [name, value] of Object.entries({
    CLOUDFLARE_ACCOUNT_ID: 'wrong-account',
    WORKER_NAME: 'invalid worker name',
    D1_DATABASE_NAME: '../invalid-name',
    D1_DATABASE_ID: 'wrong-database-id',
    CUSTOM_DOMAIN: 'https://ssh.example.com/path',
    ENCRYPTION_KEY: Buffer.alloc(16).toString('base64'),
    ACCESS_TEAM_DOMAIN: 'https://example.cloudflareaccess.com',
    ADMIN_EMAIL: 'everyone',
    ACCESS_IDP_IDS: 'github',
  })) {
    assert.throws(() => readDeploymentSettings(template, { ...env, [name]: value }), new RegExp(name));
  }
  assert.throws(() => readDeploymentSettings(template, { ...env, ENCRYPTION_KEY: `${env.ENCRYPTION_KEY}!` }), /ENCRYPTION_KEY/);
  assert.throws(() => readDeploymentSettings(template, { ...env, ENCRYPTION_KEY: `${env.ENCRYPTION_KEY}==` }), /ENCRYPTION_KEY/);
  assert.throws(
    () => readDeploymentSettings(template, { ...env, CUSTOM_DOMAIN: 'edgessh.example.workers.dev' }),
    /CUSTOM_DOMAIN.*workers\.dev/,
  );
  assert.throws(() => readDeploymentSettings(template, { ...env, PREVIEW_DOMAIN: 'edgessh-preview.workers.dev' }), /PREVIEW_DOMAIN.*workers\.dev/);
  assert.throws(() => readDeploymentSettings(template, { ...env, WORKER_NAME: 'a'.repeat(63) }), /-preview/);
  assert.throws(() => readDeploymentSettings({
    ...template, vars: { ENCRYPTION_KEY: env.ENCRYPTION_KEY },
  }, env), /Secret/);
});

test('AUDIT_SESSION_CREATE 校验 on/off/采样整数，缺省保持 on 且不写入 vars', () => {
  const defaults = readDeploymentSettings(template, env);
  assert.equal(defaults.auditSessionCreate, undefined);
  assert.equal((createDeploymentConfig(template, defaults, database).vars as Record<string, string>).AUDIT_SESSION_CREATE, undefined);

  for (const value of ['on', 'off', '1', '2', '5', '10', ' 10 ']) {
    const configured = readDeploymentSettings(template, { ...env, AUDIT_SESSION_CREATE: value });
    assert.equal(configured.auditSessionCreate, value.trim().toLowerCase(), value);
    assert.equal((createDeploymentConfig(template, configured, database).vars as Record<string, string>).AUDIT_SESSION_CREATE, value.trim().toLowerCase(), value);
  }

  for (const invalid of ['0', '-3', 'abc', 'sometimes', '10.5']) {
    assert.throws(() => readDeploymentSettings(template, { ...env, AUDIT_SESSION_CREATE: invalid }), /AUDIT_SESSION_CREATE/, invalid);
  }
});

test('preview validation and main-only config follow DEPLOY_PREVIEW_WORKER', () => {
  const disabled = readDeploymentSettings(template, { ...env, DEPLOY_PREVIEW_WORKER: 'false', PREVIEW_DOMAIN: 'not a domain' });
  assert.equal(disabled.deployPreview, false);
  assert.equal(disabled.previewDomain, undefined);
  const config = createDeploymentConfig(template, disabled, database, { hostname: 'edgessh.example.com' });
  assert.equal((config.vars as Record<string, string>).PREVIEW_ORIGIN, undefined);
  const existing = createDeploymentConfig(template, disabled, database, { hostname: 'edgessh.example.com', previewOrigin: 'https://existing.example.com' });
  assert.equal((existing.vars as Record<string, string>).PREVIEW_ORIGIN, 'https://existing.example.com');
  assert.throws(() => readDeploymentSettings(template, { ...env, DEPLOY_PREVIEW_WORKER: 'true', PREVIEW_DOMAIN: 'not a domain' }), /PREVIEW_DOMAIN/);
});

test('database lookup reuses an existing database without any writes', async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push(String(input));
    assert.equal(init?.method, 'GET');
    assert.equal((init?.headers as Record<string, string>).Authorization, `Bearer ${env.CLOUDFLARE_API_TOKEN}`);
    return json([database]);
  };
  assert.deepEqual(await ensureDatabase(settings, fetcher), database);
  assert.deepEqual(calls, [`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/d1/database?per_page=100&page=1`]);
});

test('database lookup searches later pages before creating resources', async () => {
  let calls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    calls++;
    assert.equal(init?.method, 'GET');
    assert.equal(new URL(String(input)).searchParams.get('page'), String(calls));
    return json(calls === 1
      ? Array.from({ length: 100 }, (_, index) => ({ uuid: String(index), name: `other-${index}` }))
      : [database]);
  };
  assert.deepEqual(await ensureDatabase(settings, fetcher), database);
  assert.equal(calls, 2);
});

test('first deployment creates once and subsequent deployment reuses the database', async () => {
  let created = false;
  let writes = 0;
  const fetcher: typeof fetch = async (_input, init) => {
    if (init?.method === 'GET') return json(created ? [database] : []);
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init.body)), { name: database.name });
    writes++;
    created = true;
    return json(database);
  };
  assert.deepEqual(await ensureDatabase(settings, fetcher), database);
  assert.deepEqual(await ensureDatabase(settings, fetcher), database);
  assert.equal(writes, 1);
});

test('explicit ID is verified within the target account and uses the returned database name', async () => {
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(String(input), `https://api.cloudflare.com/client/v4/accounts/${settings.accountId}/d1/database/${database.uuid}`);
    assert.equal(init?.method, 'GET');
    return json({ ...database, name: 'existing-database' });
  };
  const resolved = await ensureDatabase({ ...settings, databaseId: database.uuid }, fetcher);
  assert.equal(resolved.name, 'existing-database');
  assert.deepEqual(createDeploymentConfig(template, settings, resolved).d1_databases, [{
    binding: 'DB', database_name: 'existing-database', database_id: database.uuid, migrations_dir: 'migrations',
  }]);
});

test('invalid explicit ID or denied API access never falls back to creating an empty database', async () => {
  for (const status of [403, 404, 500]) {
    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls++;
      return new Response('private upstream details', { status });
    };
    await assert.rejects(ensureDatabase({ ...settings, databaseId: database.uuid }, fetcher), (error: Error) => {
      assert.match(error.message, new RegExp(`HTTP ${status}`));
      assert.equal(error.message.includes('private upstream details'), false);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('unsuccessful API envelope aborts resource preparation', async () => {
  const fetcher: typeof fetch = async () => json(null, false);
  await assert.rejects(ensureDatabase(settings, fetcher), /未成功/);
});

test('Actions asks for email, keeps Token private and uses the shared deploy entry point', async () => {
  const workflow = await readFile(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  for (const name of ['ENCRYPTION_KEY', 'ACCESS_TEAM_DOMAIN', 'ACCESS_AUD']) {
    assert.equal(workflow.includes(`vars.${name}`), false);
  }
  assert.ok(workflow.includes('CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}'));
  assert.ok(workflow.includes('inputs.admin_email || secrets.ADMIN_EMAIL || vars.ADMIN_EMAIL'));
  assert.ok(workflow.includes('GH_ADMIN_ID: ${{ vars.GH_ADMIN_ID }}'));
  assert.equal(workflow.includes('secrets.ACCESS_AUD'), false);
  assert.equal(workflow.includes('secrets.ACCESS_TEAM_DOMAIN'), false);
  assert.ok(workflow.includes('CUSTOM_DOMAIN: ${{ secrets.CUSTOM_DOMAIN || vars.CUSTOM_DOMAIN }}'));
  assert.ok(workflow.includes('run: npm run deploy:validate'));
  // Windows 检出可能使用 CRLF，部署命令契约不应依赖本地换行格式。
  assert.match(workflow, /run: npm run deploy\r?\n/);
  assert.equal(workflow.includes('wrangler d1 migrations apply'), false);
});

test('no automatic upstream deployment workflow exists and third-party actions are pinned to commit SHAs', async () => {
  await assert.rejects(
    readFile(new URL('../.github/workflows/force-update.yml', import.meta.url), 'utf8'),
    { code: 'ENOENT' },
  );
  const deploy = await readFile(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  const preview = await readFile(new URL('../.github/workflows/deploy-preview.yml', import.meta.url), 'utf8');
  const docs = await readFile(new URL('../.github/workflows/docs.yml', import.meta.url), 'utf8');
  const publish = await readFile(new URL('../.github/workflows/publish-cli.yml', import.meta.url), 'utf8');

  assert.ok(deploy.includes('workflow_call:'));
  assert.ok(deploy.includes('deployment_ref:'));
  assert.ok(deploy.includes("ref: ${{ inputs.deployment_ref || github.sha }}"));
  assert.ok(preview.includes('uses: ./.github/workflows/deploy.yml'));
  for (const [workflow, name] of [[deploy, 'deploy'], [preview, 'preview'], [docs, 'docs'], [publish, 'publish']] as const) {
    assert.equal(workflow.includes('ENABLE_UPSTREAM_AUTO_UPDATE'), false, name);
    const uses = [...workflow.matchAll(/^\s*uses: actions\/[^\s]+.*$/gm)].map((match) => match[0]);
    for (const line of uses) {
      assert.match(line, /uses: actions\/[^@\s]+@[0-9a-f]{40}(?: # v\d+)?$/, `${name} 未固定 Action 提交 SHA：${line}`);
    }
  }
});

test('CLI npm publish workflow tests the package, checks the version tag, and uses only the npm token', async () => {
  const publish = await readFile(new URL('../.github/workflows/publish-cli.yml', import.meta.url), 'utf8');
  const packageJson = JSON.parse(await readFile(new URL('../cli/package.json', import.meta.url), 'utf8'));
  assert.equal(packageJson.name, '@karoy/edgessh');
  assert.ok(publish.includes("      - 'cli-v*'"));
  assert.ok(publish.includes('workflow_dispatch:'));
  assert.equal(publish.includes('pull_request_target'), false);
  assert.equal(publish.includes('schedule:'), false);
  assert.equal(publish.includes('secrets: inherit'), false);
  assert.ok(publish.includes('NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}'));
  assert.ok(publish.includes('npm test'));
  assert.ok(publish.includes('npm publish --provenance --access public'));
  assert.ok(publish.includes('cli/package.json'));
  assert.ok(publish.includes('id-token: write'));
});

test('workflows gate deployments and run only the required scopes on push', async () => {
  const deploy = await readFile(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  const preview = await readFile(new URL('../.github/workflows/deploy-preview.yml', import.meta.url), 'utf8');
  const docs = await readFile(new URL('../.github/workflows/docs.yml', import.meta.url), 'utf8');

  // 部署绑定 production 环境，可配置审核与分支保护；未提供定时自动部署上游。
  assert.ok(deploy.includes('environment:\n      name: production'));
  assert.equal(deploy.includes('schedule:'), false);
  assert.equal(preview.includes('schedule:'), false);
  assert.equal(docs.includes('schedule:'), false);
  const publish = await readFile(new URL('../.github/workflows/publish-cli.yml', import.meta.url), 'utf8');
  assert.equal(publish.includes('schedule:'), false);
  assert.equal(deploy.includes('secrets: inherit'), false);
  assert.equal(preview.includes('secrets: inherit'), false);
  assert.equal(publish.includes('secrets: inherit'), false);

  // 按需执行：纯文档推送不触发 Worker 部署，其余推送按变更范围跳过无关检查。
  assert.ok(deploy.includes("      - 'docs/**'"));
  assert.ok(deploy.includes("      - '**/*.md'"));
  assert.ok(deploy.includes('needs.changes.outputs.unit == \'true\''));
  assert.ok(deploy.includes("if: needs.changes.outputs.browser == 'true'"));
  assert.ok(deploy.includes("if: needs.changes.outputs.deploy == 'true'"));
  assert.equal(deploy.includes('run: npm run check'), false);
  assert.ok(docs.includes('npm run test:docs'));
});

test('R2 recording bucket lookup reuses existing bucket and creates it once when missing', async () => {
  const r2Settings = { accountId: env.CLOUDFLARE_ACCOUNT_ID, apiToken: env.CLOUDFLARE_API_TOKEN, bucketName: 'edgessh-recordings' };
  const calls: string[] = [];
  let created = false;
  const fetcher: typeof fetch = async (input, init) => {
    calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
    if (init?.method === 'GET') {
      return json({ buckets: created ? [{ name: 'edgessh-recordings' }] : [] });
    }
    assert.deepEqual(JSON.parse(String(init?.body)), { name: 'edgessh-recordings' });
    created = true;
    return json({ name: 'edgessh-recordings' });
  };
  assert.deepEqual(await ensureR2Bucket(r2Settings, fetcher), { name: 'edgessh-recordings' });
  assert.deepEqual(await ensureR2Bucket(r2Settings, fetcher), { name: 'edgessh-recordings' });
  assert.deepEqual(calls, [
    `GET https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/r2/buckets?per_page=100&page=1`,
    `POST https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/r2/buckets`,
    `GET https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/r2/buckets?per_page=100&page=1`,
  ]);
});
