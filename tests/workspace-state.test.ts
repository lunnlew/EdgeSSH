import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workspaceState, revokeWorkspaceSessions } from '../src/accounts/workspace.ts';
import type { Env } from '../src/types.ts';

/**
 * workspace_state 是会话/CLI 令牌吊销的唯一信号（auth_revision / access_not_before）。
 * 任何对该行的缓存都会让已注销会话在缓存 TTL 内仍被接受，弱化「撤销立即生效」的承诺。
 * 本测试锁定「每次读取都直查 D1、不做任何缓存」的不变量：每次调用都执行一次 SELECT，
 * 且 D1 值变化后下一次读取立刻可见。
 */
interface Row {
  account_id: string;
  auth_provider: 'cloudflare' | 'github';
  auth_revision: number;
  access_not_before: number;
  access_admin_email: string | null;
}

function mutableD1(initial: Row) {
  const state = { ...initial };
  const counts = { selects: 0, updates: 0 };
  const DB = {
    prepare(sql: string) {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) { params = values; return statement; },
        async first<T>() {
          if (sql.includes('FROM workspace_state')) {
            counts.selects++;
            return { ...state } as T;
          }
          return null;
        },
        async all<T>() { return { results: [] as T[] }; },
        async run() {
          if (sql.includes('UPDATE workspace_state')) {
            // 模拟 revokeWorkspaceSessions 的条件更新语义。
            if (params[1] === state.auth_provider && params[2] === state.auth_revision) {
              state.auth_revision++;
              state.access_not_before = params[0] as number;
              counts.updates++;
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          return { meta: { changes: 0 } };
        },
      };
      return statement;
    },
  } as unknown as D1Database;
  return { state, counts, env: { DB } as unknown as Env };
}

function row(overrides: Partial<Row> = {}): Row {
  return {
    account_id: 'owner', auth_provider: 'github', auth_revision: 1,
    access_not_before: 0, access_admin_email: 'admin@example.com', ...overrides,
  };
}

test('workspaceState 每次调用都直查 D1，不做缓存', async () => {
  const { state, counts, env } = mutableD1(row());
  const first = await workspaceState(env);
  const second = await workspaceState(env);
  assert.equal(first.authRevision, 1);
  assert.deepEqual(second, first);
  // 两次调用应执行两次 SELECT——没有缓存。
  assert.equal(counts.selects, 2);
});

test('workspaceState 立即反映 D1 中的 auth_revision / access_not_before 变化（吊销语义不被缓存弱化）', async () => {
  const { state, counts, env } = mutableD1(row());
  const before = await workspaceState(env);
  // 模拟同 isolate 内退出登录：revokeWorkspaceSessions 提升 revision。
  await revokeWorkspaceSessions(env, before);
  assert.equal(state.auth_revision, 2);
  assert.ok(state.access_not_before > 0);
  // 下一次读取必须立刻看到新值，不允许「吊销延迟」。
  const after = await workspaceState(env);
  assert.equal(after.authRevision, 2);
  assert.equal(after.accessNotBefore, state.access_not_before);
  assert.ok(counts.updates === 1);
});

test('workspaceState 对非法 auth_provider 或空表保守地失败（保持既有行为）', async () => {
  // 空表：first 返回 null（workspaceState 直接调用 .first()，不经过 .bind()）。
  const emptyDB = {
    prepare: () => ({ first: async () => null }),
  } as unknown as D1Database;
  await assert.rejects(workspaceState({ DB: emptyDB }), /尚未完成部署初始化/);

  const bad = mutableD1(row({ auth_provider: 'saml' as any }));
  await assert.rejects(workspaceState(bad.env), /尚未完成部署初始化/);
});

test('workspaceState 规范化 access_admin_email（trim + lowercase），空值省略字段', async () => {
  const { env } = mutableD1(row({ access_admin_email: '  Admin@Example.COM  ' }));
  const state = await workspaceState(env);
  assert.equal(state.accessAdminEmail, 'admin@example.com');

  const none = mutableD1(row({ access_admin_email: null }));
  const state2 = await workspaceState(none.env);
  assert.equal('accessAdminEmail' in state2, false);
});
