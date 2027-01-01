import type { Env } from '../types';
import { decryptHost, encryptHost } from './crypto.ts';
import { APIError, json, readJSON } from './http.ts';
import { DEFAULT_SNIPPETS, type SnippetInput } from './snippet-data.ts';
import { parseRunbook, RunbookError } from './runbook.ts';

interface SnippetRow { id: string; encrypted_payload: string; updated_at: number }

export function validateSnippet(body: Record<string, unknown>): SnippetInput {
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 80) {
    throw new APIError('片段名称不能为空，且不能超过 80 个字符。');
  }
  let runbook: string | undefined;
  if (body.runbook !== undefined && body.runbook !== null && body.runbook !== '') {
    if (typeof body.runbook !== 'string' || body.runbook.length > 32 * 1024
      || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body.runbook)) {
      throw new APIError('runbook 必须是不超过 32 KiB 的文本且不能包含控制字符。');
    }
    runbook = body.runbook.replace(/\r\n?/g, '\n');
    try { parseRunbook(runbook); }
    catch (error) {
      if (error instanceof RunbookError) throw new APIError(`runbook 格式无效：${error.message}`);
      throw error;
    }
  }
  const hasCommand = body.command !== undefined && body.command !== null;
  let command = '';
  if (hasCommand) {
    if (typeof body.command !== 'string' || body.command.length > 8192
      || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body.command)) {
      throw new APIError('命令不能为空、超过 8192 个字符或包含终端控制字符。');
    }
    command = body.command.replace(/\r\n?/g, '\n');
  }
  if (!runbook && !command.trim()) {
    throw new APIError('命令不能为空、超过 8192 个字符或包含终端控制字符。');
  }
  return {
    name: body.name.trim(),
    command,
    ...(runbook ? { runbook } : {}),
  };
}

async function initializeLibrary(env: Env, accountId: string): Promise<void> {
  const initialized = await env.DB.prepare('SELECT account_id FROM snippet_libraries WHERE account_id = ?').bind(accountId).first();
  if (initialized) return;
  const now = Date.now();
  const statements = await Promise.all(DEFAULT_SNIPPETS.map(async (snippet, index) => {
    const id = crypto.randomUUID();
    // 独立 AAD 前缀隔离主机与片段密文，同时复用现有加密格式，避免更换生产密钥。
    const encrypted = await encryptHost(snippet, env, accountId, `snippet:${id}`);
    return env.DB.prepare(`INSERT INTO snippets(id, account_id, encrypted_payload, updated_at)
      SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM snippet_libraries WHERE account_id = ?)`)
      .bind(id, accountId, encrypted, now - index, accountId);
  }));
  // 初始化标记和默认记录在一个事务里写入；并发首次访问不重复，删空后也不重新补回。
  await env.DB.batch([...statements,
    env.DB.prepare('INSERT INTO snippet_libraries(account_id) VALUES (?) ON CONFLICT DO NOTHING').bind(accountId),
  ]);
}

/**
 * 纯只读片段列表：不初始化默认片段库、不写 D1，供 Remote MCP snippets 工具使用。
 * 单行密文损坏时跳过该行并计入 unreadable，不阻断其余片段读取。
 */
export async function listSnippetsReadOnly(
  env: Env, accountId: string,
): Promise<{ snippets: Array<SnippetInput & { id: string; updatedAt: number }>; unreadable: number }> {
  const rows = await env.DB.prepare('SELECT id, encrypted_payload, updated_at FROM snippets WHERE account_id = ? ORDER BY updated_at DESC, id')
    .bind(accountId).all<SnippetRow>();
  const snippets: Array<SnippetInput & { id: string; updatedAt: number }> = [];
  let unreadable = 0;
  for (const row of rows.results) {
    try {
      const payload = await decryptHost<SnippetInput>(row.encrypted_payload, env, accountId, `snippet:${row.id}`);
      snippets.push({ ...payload, id: row.id, updatedAt: row.updated_at });
    } catch {
      unreadable += 1;
    }
  }
  return { snippets, unreadable };
}

export async function listSnippets(env: Env, accountId: string): Promise<Array<SnippetInput & { id: string; updatedAt: number }>> {
  await initializeLibrary(env, accountId);
  const rows = await env.DB.prepare('SELECT id, encrypted_payload, updated_at FROM snippets WHERE account_id = ? ORDER BY updated_at DESC, id')
    .bind(accountId).all<SnippetRow>();
  return Promise.all(rows.results.map(async (row) => ({
    ...await decryptHost<SnippetInput>(row.encrypted_payload, env, accountId, `snippet:${row.id}`),
    id: row.id, updatedAt: row.updated_at,
  })));
}

export async function snippetsRoute(request: Request, env: Env, accountId: string, pathname: string): Promise<Response> {
  const match = /^\/api\/snippets(?:\/([a-f0-9-]{36}))?$/.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const id = match[1];
  if (request.method === 'GET') {
    const snippets = await listSnippets(env, accountId);
    if (id) {
      const snippet = snippets.find((item) => item.id === id);
      if (!snippet) throw new APIError('片段不存在，请刷新列表。', 404);
      return json({ snippet });
    }
    return json({ snippets });
  }
  if (id && request.method === 'DELETE') {
    const result = await env.DB.prepare('DELETE FROM snippets WHERE id = ? AND account_id = ?').bind(id, accountId).run();
    if (!result.meta.changes) throw new APIError('片段不存在，请刷新列表。', 404);
    return json({ ok: true });
  }
  if (id ? request.method !== 'PUT' : request.method !== 'POST') throw new APIError('不支持此请求方法。', 405);
  const payload = validateSnippet(await readJSON(request));
  if (!id) await initializeLibrary(env, accountId);
  const snippetId = id ?? crypto.randomUUID();
  const encrypted = await encryptHost(payload, env, accountId, `snippet:${snippetId}`);
  const now = Date.now();
  const result = id
    ? await env.DB.prepare('UPDATE snippets SET encrypted_payload = ?, updated_at = ? WHERE id = ? AND account_id = ?')
      .bind(encrypted, now, id, accountId).run()
    : await env.DB.prepare(`INSERT INTO snippets(id, account_id, encrypted_payload, updated_at)
      SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM snippets WHERE account_id = ?) < 200`)
      .bind(snippetId, accountId, encrypted, now, accountId).run();
  if (!result.meta.changes) throw new APIError(id ? '片段不存在，请刷新列表。' : '最多保存 200 条片段，请删除不再使用的片段。', id ? 404 : 409);
  return json({ snippet: { ...payload, id: snippetId, updatedAt: now } }, id ? 200 : 201);
}

/**
 * Runbook 接口：GET 列表/单条（snippets 均可用作 runbook，command 视为单步）；
 * 写操作复用 snippets 的加密存储与校验（PUT/POST/DELETE 语义与 /api/snippets 一致）。
 */
export async function runbooksRoute(request: Request, env: Env, accountId: string, pathname: string): Promise<Response> {
  const match = /^\/api\/runbooks(?:\/([a-f0-9-]{36}))?$/.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const id = match[1];
  if (request.method === 'GET') {
    const runbooks = await listSnippets(env, accountId);
    if (id) {
      const runbook = runbooks.find((item) => item.id === id);
      if (!runbook) throw new APIError('runbook 不存在。', 404);
      return json({ runbook });
    }
    return json({ runbooks });
  }
  return snippetsRoute(request, env, accountId, `/api/snippets${id ? `/${id}` : ''}`);
}
