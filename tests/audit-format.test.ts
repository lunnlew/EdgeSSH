import assert from 'node:assert/strict';
import { setLanguage } from '../frontend/src/shared/i18n.ts';
import test from 'node:test';
import {
  AUDIT_ACTIONS, AUDIT_ACTION_LABELS, auditActionLabel, auditSourceLabel,
} from '../frontend/src/features/security/audit-format.ts';
import { auditTimeRangeBounds, buildAuditQueryString } from '../frontend/src/shared/audit-query.ts';
import { AUDIT_ACTIONS as BACKEND_AUDIT_ACTIONS } from '../src/shared/audit-actions.ts';

setLanguage('zh-CN');

test('前端审计动作清单与后端共享清单一致且每个动作都有标签', () => {
  assert.deepEqual([...AUDIT_ACTIONS], [...BACKEND_AUDIT_ACTIONS]);
  for (const action of AUDIT_ACTIONS) {
    assert.equal(typeof AUDIT_ACTION_LABELS[action], 'string', action);
    assert.notEqual(auditActionLabel(action), action);
  }
});

test('审计来源标签区分 Web、Access、CLI 令牌名称与未知来源', () => {
  assert.equal(auditSourceLabel(null), '未知来源');
  assert.equal(auditSourceLabel(undefined), '未知来源');
  assert.equal(auditSourceLabel(''), '未知来源');
  assert.equal(auditSourceLabel('unknown'), '未知来源');
  assert.equal(auditSourceLabel('web'), 'Web');
  assert.equal(auditSourceLabel('access'), 'Access');
  assert.equal(auditSourceLabel('cli'), 'CLI');
  assert.equal(auditSourceLabel('cli:Ops CI'), 'CLI · Ops CI');
  assert.equal(auditSourceLabel('cli:'), 'CLI');
  assert.equal(auditSourceLabel('custom-source'), 'custom-source');
});

test('审计过滤参数序列化省略空值、动作去重并保留分页参数', () => {
  assert.equal(buildAuditQueryString({}), '');
  assert.equal(buildAuditQueryString({ actions: [] }), '');
  const query = buildAuditQueryString({
    actions: ['host.create', 'host.delete', 'host.create', ' host.update '],
    from: '2026-01-01T00:00:00.000Z',
    to: '2026-01-31T23:59:59.999Z',
    limit: 50,
    offset: 100,
  });
  const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
  assert.equal(params.get('action'), 'host.create,host.delete,host.update');
  assert.equal(params.get('from'), '2026-01-01T00:00:00.000Z');
  assert.equal(params.get('to'), '2026-01-31T23:59:59.999Z');
  assert.equal(params.get('limit'), '50');
  assert.equal(params.get('offset'), '100');
  assert.equal(buildAuditQueryString({ limit: 0 }), '?limit=0');
});

test('时间范围转换为本地自然日边界并校验自定义日期', () => {
  const now = new Date(2026, 5, 15, 12, 30, 0, 0);
  assert.deepEqual(auditTimeRangeBounds('all', now), {});
  assert.equal(auditTimeRangeBounds('today', now).from, new Date(2026, 5, 15, 0, 0, 0, 0).toISOString());
  assert.equal(auditTimeRangeBounds('today', now).to, undefined);
  assert.equal(
    auditTimeRangeBounds('7d', now).from,
    new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(),
  );
  assert.equal(
    auditTimeRangeBounds('30d', now).from,
    new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString(),
  );
  const custom = auditTimeRangeBounds('custom', now, '2026-06-01', '2026-06-10');
  assert.equal(custom.from, new Date(2026, 5, 1, 0, 0, 0, 0).toISOString());
  assert.equal(custom.to, new Date(2026, 5, 10, 23, 59, 59, 999).toISOString());
  assert.equal(custom.error, undefined);
  assert.deepEqual(auditTimeRangeBounds('custom', now, '', ''), {});
  assert.equal(auditTimeRangeBounds('custom', now, '2026-02-30', '').error, 'invalid-date');
  assert.equal(auditTimeRangeBounds('custom', now, 'not-a-date', '').error, 'invalid-date');
  assert.equal(auditTimeRangeBounds('custom', now, '2026-06-10', '2026-06-01').error, 'invalid-range');
  assert.equal(auditTimeRangeBounds('custom', now, '2026-06-10', '2026-06-10').from, new Date(2026, 5, 10, 0, 0, 0, 0).toISOString());
});
