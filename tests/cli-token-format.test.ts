import assert from 'node:assert/strict';
import { setLanguage } from '../frontend/src/shared/i18n.ts';
import test from 'node:test';

// audit-format 的标签表在模块加载时按当前语言生成，必须先切换语言再动态导入。
setLanguage('zh-CN');
const { formatTokenLastUsed, formatTokenTime } = await import('../frontend/src/features/security/token-format.ts');
const { auditActionLabel, auditTargetTypeLabel } = await import('../frontend/src/features/security/audit-format.ts');

test('CLI 令牌最后使用时间格式化为本地时间，未知值显示从未使用', () => {
  assert.equal(formatTokenTime(null), '—');
  assert.equal(formatTokenTime(Number.NaN), '—');
  assert.equal(formatTokenLastUsed(null), '最后使用：从未使用');
  assert.equal(formatTokenLastUsed(undefined), '最后使用：从未使用');
  assert.equal(formatTokenLastUsed(Number.NaN), '最后使用：从未使用');
  assert.match(formatTokenLastUsed(Date.UTC(2026, 5, 15, 12, 0, 0)), /^最后使用：\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/);
});

test('CLI 令牌审计动作与目标类型有中文标签', () => {
  assert.equal(auditActionLabel('cli_token.create'), '创建 CLI 令牌');
  assert.equal(auditActionLabel('cli_token.revoke'), '撤销 CLI 令牌');
  assert.equal(auditTargetTypeLabel('cli_token'), 'CLI 令牌');
});
