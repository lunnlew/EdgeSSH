import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  LEGACY_RENAMED_FILES,
  LEGACY_SHARED_FILES,
  checkMigrationsDir,
  validateMigrationNames,
} from '../scripts/check-migrations.mjs';

const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));
const checkScript = fileURLToPath(new URL('../scripts/check-migrations.mjs', import.meta.url));

test('当前 migrations 目录通过编号校验，0018 历史文件为 0018a/b/c 且下一个编号为 0032', () => {
  const result = checkMigrationsDir(migrationsDir);
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.equal(result.maxNumber, '0031');
  assert.equal(result.nextNumber, '0032');

  const names = readdirSync(migrationsDir).filter((name) => name.endsWith('.sql'));
  for (const legacy of LEGACY_SHARED_FILES) assert.ok(names.includes(legacy), legacy);
  for (const oldName of LEGACY_RENAMED_FILES.keys()) assert.ok(!names.includes(oldName), oldName);
});

test('validateMigrationNames 检出同号迁移（如 0032 两个文件）', () => {
  const errors = validateMigrationNames(['0001_accounts.sql', '0032_first.sql', '0032_second.sql']);
  assert.ok(errors.some((error) => error.includes('0032') && error.includes('重复')));
});

test('validateMigrationNames 检出重复的字母后缀与旧文件名', () => {
  const duplicateToken = validateMigrationNames(['0018a_cron.sql', '0018a_other.sql']);
  assert.ok(duplicateToken.some((error) => error.includes('0018a')));

  const legacy = validateMigrationNames(['0018_cron.sql']);
  assert.ok(legacy.some((error) => error.includes('0018a_cron.sql')));
});

test('0018 编号不允许再新增文件，其他编号也不允许使用字母后缀', () => {
  const extraLegacy = validateMigrationNames([...LEGACY_SHARED_FILES, '0018d_extra.sql']);
  assert.ok(extraLegacy.some((error) => error.includes('0018')));

  const suffixed = validateMigrationNames(['0032a_extra.sql']);
  assert.ok(suffixed.some((error) => error.includes('字母后缀')));
});

test('校验脚本在临时构造的同号迁移目录上以非零退出并报告重复编号', () => {
  const dir = mkdtempSync(join(tmpdir(), 'edgessh-migrations-'));
  try {
    writeFileSync(join(dir, '0001_accounts.sql'), 'SELECT 1;\n', 'utf8');
    writeFileSync(join(dir, '0032_first.sql'), 'SELECT 1;\n', 'utf8');
    writeFileSync(join(dir, '0032_second.sql'), 'SELECT 2;\n', 'utf8');
    const result = spawnSync(process.execPath, [checkScript, '--dir', dir], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /0032/);
    assert.match(result.stderr, /迁移文件名检查失败/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('校验脚本对当前仓库迁移目录以零退出', () => {
  const result = spawnSync(process.execPath, [checkScript], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /迁移文件名检查通过/);
  assert.match(result.stdout, /下一个编号 0032/);
});
