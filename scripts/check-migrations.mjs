// 迁移文件名编号校验：D1 以文件名为追踪键、按编号排序执行，编号重复会让排序/日志/人工核对产生歧义。
// 规则见 migrations/README.md 与 docs/deploy/migrations.md。
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultMigrationsDir = join(repoRoot, 'migrations');

export const MIGRATION_FILE_PATTERN = /^(\d{4})([a-z]?)_[a-z0-9_]+\.sql$/;

// C8：三个并行功能分支在 0018 上各自新增迁移，历史上共用了编号 0018。
// 重命名为 0018a/b/c 后只允许这三个文件共享数字 0018，且不再允许新的字母后缀。
export const LEGACY_SHARED_NUMBER = '0018';
export const LEGACY_SHARED_FILES = new Set([
  '0018a_cron.sql',
  '0018b_host_health.sql',
  '0018c_webauthn_credentials.sql',
]);
export const LEGACY_RENAMED_FILES = new Map([
  ['0018_cron.sql', '0018a_cron.sql'],
  ['0018_host_health.sql', '0018b_host_health.sql'],
  ['0018_webauthn_credentials.sql', '0018c_webauthn_credentials.sql'],
]);

export function parseMigrationName(name) {
  const match = MIGRATION_FILE_PATTERN.exec(name);
  if (!match) return null;
  return {
    name,
    number: match[1],
    suffix: match[2],
    token: `${match[1]}${match[2]}`,
  };
}

export function validateMigrationNames(names) {
  const errors = [];
  const parsed = [];
  for (const name of [...names].sort()) {
    const renamed = LEGACY_RENAMED_FILES.get(name);
    if (renamed) {
      errors.push(`旧文件名 ${name} 已重命名为 ${renamed}，请勿重新加入`);
      continue;
    }
    const info = parseMigrationName(name);
    if (!info) {
      errors.push(`迁移文件名 ${name} 不符合 NNNN_snake_case.sql（4 位数字编号 + 下划线 + 小写描述）`);
      continue;
    }
    if (info.suffix && !LEGACY_SHARED_FILES.has(name)) {
      errors.push(`迁移 ${name} 使用了字母后缀；字母后缀仅用于 0018 三个历史文件，新迁移必须使用纯 4 位数字编号`);
    }
    parsed.push(info);
  }

  const byToken = new Map();
  const byNumber = new Map();
  for (const info of parsed) {
    const tokenGroup = byToken.get(info.token) ?? [];
    tokenGroup.push(info.name);
    byToken.set(info.token, tokenGroup);
    const numberGroup = byNumber.get(info.number) ?? [];
    numberGroup.push(info.name);
    byNumber.set(info.number, numberGroup);
  }

  for (const [token, group] of byToken) {
    if (group.length > 1) {
      errors.push(`迁移编号 ${token} 重复：${group.join(', ')}（每个编号只能出现一次）`);
    }
  }
  for (const [number, group] of byNumber) {
    if (group.length <= 1) continue;
    const isLegacySet = number === LEGACY_SHARED_NUMBER && group.every((name) => LEGACY_SHARED_FILES.has(name));
    if (!isLegacySet) {
      errors.push(`迁移编号 ${number} 被多个文件占用：${group.join(', ')}（编号必须唯一；0018 仅允许 0018a/0018b/0018c 三个历史文件）`);
    }
  }
  return errors;
}

export function checkMigrationsDir(migrationsDir = defaultMigrationsDir) {
  const names = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name);
  const errors = validateMigrationNames(names);
  const parsed = names.map(parseMigrationName).filter(Boolean);
  const numbers = [...new Set(parsed.map((info) => Number.parseInt(info.number, 10)))].sort((a, b) => a - b);
  const maxNumber = numbers.length ? numbers[numbers.length - 1] : 0;
  return {
    ok: errors.length === 0,
    errors,
    count: names.length,
    maxNumber: String(maxNumber).padStart(4, '0'),
    nextNumber: String(maxNumber + 1).padStart(4, '0'),
  };
}

function parseDirArg(argv) {
  const index = argv.indexOf('--dir');
  if (index !== -1) return argv[index + 1];
  const inline = argv.find((arg) => arg.startsWith('--dir='));
  return inline ? inline.slice('--dir='.length) : undefined;
}

function isMainModule() {
  return process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
}

if (isMainModule()) {
  const dir = parseDirArg(process.argv.slice(2)) ?? defaultMigrationsDir;
  try {
    const result = checkMigrationsDir(dir);
    if (!result.ok) {
      for (const error of result.errors) console.error(`[migrations] ${error}`);
      console.error(`迁移文件名检查失败：${result.errors.length} 个问题（目录：${dir}）。规则见 migrations/README.md。`);
      process.exitCode = 1;
    } else {
      console.log(`迁移文件名检查通过：${result.count} 个文件，最大编号 ${result.maxNumber}，下一个编号 ${result.nextNumber}。`);
    }
  } catch (error) {
    console.error(`无法检查迁移目录 ${dir}：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
