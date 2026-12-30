import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FORWARD_RULE_SESSION_KEY,
  ForwardRulesState,
  type ForwardRule,
} from '../frontend/src/features/forward/rules-state.ts';

const rule = (id: string, overrides: Partial<ForwardRule> = {}): ForwardRule => ({
  id,
  name: `规则 ${id}`,
  hostId: 'host-1',
  port: 8080,
  mode: 'trusted',
  updatedAt: 1,
  ...overrides,
});

test('加载代际：只有最新请求的规则与结束状态生效，旧请求迟到不覆盖', () => {
  const state = new ForwardRulesState();
  assert.equal(state.generation, 0);

  const first = state.beginLoad();
  assert.equal(state.loading, true);
  assert.equal(state.error, '');
  const second = state.beginLoad();
  assert.equal(second, first + 1);

  assert.equal(state.resolveLoad(first, [rule('stale')]), false);
  assert.equal(state.rejectLoad(first, '旧错误'), false);
  assert.equal(state.finishLoad(first), false);
  assert.equal(state.loading, true);
  assert.deepEqual([...state.rules], []);

  assert.equal(state.resolveLoad(second, [rule('fresh')]), true);
  assert.equal(state.finishLoad(second), true);
  assert.equal(state.loading, false);
  assert.deepEqual(state.rules.map((item) => item.id), ['fresh']);
});

test('加载失败记录错误并由当前代际收起 loading；再次加载会清空旧错误', () => {
  const state = new ForwardRulesState();
  const generation = state.beginLoad();
  assert.equal(state.rejectLoad(generation, '网络错误'), true);
  assert.equal(state.finishLoad(generation), true);
  assert.equal(state.loading, false);
  assert.equal(state.error, '网络错误');

  const retry = state.beginLoad();
  assert.equal(state.loading, true);
  assert.equal(state.error, '');
  assert.equal(state.resolveLoad(retry, [rule('ok')]), true);
  assert.equal(state.finishLoad(retry), true);
  assert.equal(state.rules.length, 1);
  assert.equal(state.error, '');
});

test('reset 作废在途加载并清空规则、错误与选择，不把迟到结果写回', () => {
  const state = new ForwardRulesState();
  const first = state.beginLoad();
  state.resolveLoad(first, [rule('a'), rule('b')]);
  state.finishLoad(first);
  state.select('a');
  state.setError('删除失败');
  assert.equal(state.selectedRule()?.id, 'a');
  assert.equal(state.error, '删除失败');

  state.reset();
  assert.equal(state.generation, first + 1);
  assert.deepEqual([...state.rules], []);
  assert.equal(state.error, '');
  assert.equal(state.selectedId, undefined);
  assert.equal(state.selectedRule(), undefined);

  // 重置前发起的加载即使成功返回也必须被忽略。
  assert.equal(state.resolveLoad(first, [rule('late')]), false);
  assert.equal(state.finishLoad(first), false);
  assert.deepEqual([...state.rules], []);
});

test('选择仅匹配当前规则，并按转发方式区分选中态', () => {
  const state = new ForwardRulesState();
  state.resolveLoad(state.beginLoad(), [
    rule('trusted-1', { mode: 'trusted' }),
    rule('isolated-1', { mode: 'isolated', port: 3000 }),
  ]);
  state.select('isolated-1');
  assert.equal(state.selectedRule()?.port, 3000);
  assert.equal(state.selectedRuleForMode('isolated')?.id, 'isolated-1');
  assert.equal(state.selectedRuleForMode('trusted'), undefined);

  state.select('missing');
  assert.equal(state.selectedRule(), undefined);
  state.clearSelection();
  assert.equal(state.selectedId, undefined);
  assert.equal(FORWARD_RULE_SESSION_KEY, 'edgessh.forwarding-rule');
});

test('保存成功前置并选中规则，同一 id 更新不重复；编辑态与保存互斥可重置', () => {
  const state = new ForwardRulesState();
  state.resolveLoad(state.beginLoad(), [rule('a'), rule('b')]);

  state.setEditingId('a');
  assert.equal(state.editingId, 'a');
  state.beginSaving();
  assert.equal(state.saving, true);
  state.endSaving();
  assert.equal(state.saving, false);

  const updated = rule('a', { name: '更新后的 A', port: 9090 });
  state.applySavedRule(updated);
  assert.deepEqual(state.rules.map((item) => item.id), ['a', 'b']);
  assert.equal(state.rules[0]!.name, '更新后的 A');
  assert.equal(state.selectedId, 'a');
  assert.equal(state.selectedRule()?.port, 9090);

  state.applySavedRule(rule('c'));
  assert.deepEqual(state.rules.map((item) => item.id), ['c', 'a', 'b']);
  assert.equal(state.selectedId, 'c');
});

test('删除规则只移除目标；删除选中项清空选择，删除其他项保留选择', () => {
  const state = new ForwardRulesState();
  state.resolveLoad(state.beginLoad(), [rule('a'), rule('b'), rule('c')]);
  state.select('b');

  state.removeRule('a');
  assert.deepEqual(state.rules.map((item) => item.id), ['b', 'c']);
  assert.equal(state.selectedId, 'b');

  state.removeRule('b');
  assert.deepEqual(state.rules.map((item) => item.id), ['c']);
  assert.equal(state.selectedId, undefined);
  assert.equal(state.selectedRule(), undefined);

  state.removeRule('does-not-exist');
  assert.deepEqual(state.rules.map((item) => item.id), ['c']);
  state.setError('删除失败，请重试。');
  assert.equal(state.error, '删除失败，请重试。');
});

test('自检结果按规则独立记录，并在重置/删除/更新目标时清除', () => {
  const state = new ForwardRulesState();
  state.resolveLoad(state.beginLoad(), [rule('a'), rule('b')]);

  assert.equal(state.checkFor('a'), undefined);
  state.beginCheck('a');
  assert.equal(state.checkFor('a')?.status, 'checking');
  state.finishCheck('a', true, '端口可达');
  assert.equal(state.checkFor('a')?.status, 'ok');
  assert.match(state.checkFor('a')!.message, /端口可达/);
  assert.equal(state.checkFor('b'), undefined);

  state.finishCheck('b', false, '连接被拒绝');
  assert.equal(state.checkFor('b')?.status, 'fail');
  assert.match(state.checkFor('b')!.message, /拒绝/);

  // 更新目标清除该规则旧自检；删除清除对应条目；reset 清空全部。
  state.applySavedRule(rule('a', { port: 9090 }));
  assert.equal(state.checkFor('a'), undefined);
  state.removeRule('b');
  assert.equal(state.checkFor('b'), undefined);

  state.beginCheck('a');
  state.finishCheck('a', true, '端口可达');
  state.reset();
  assert.equal(state.checkFor('a'), undefined);
});
