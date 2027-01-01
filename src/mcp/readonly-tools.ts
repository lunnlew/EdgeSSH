import type { Env } from '../types';
import { APIError } from '../accounts/http';
import { cliTokenAllowsHost, type CliTokenContext } from '../accounts/cli-tokens';
import { alertChannelsRoute } from '../notifications/alert-channels';
import { folderExportRoute } from '../exports/folder-export';
import { forwardRulesRoute } from '../accounts/forward-rules';
import type { McpToolResult } from './protocol';

/**
 * D6 只读 MCP 工具：告警渠道、文件夹导出任务与转发规则。
 * 实现集中在本文件，server.ts 仅做参数解析与执行分派。
 * 所有工具复用既有 REST 路由的账户隔离、令牌动作与主机范围语义，且不暴露任何凭据/下载内容。
 */

function textResult(value: unknown): McpToolResult {
  return {
    content: [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    }],
  };
}

function assertHostScope(token: CliTokenContext, hostId: string): void {
  if (!cliTokenAllowsHost(token, hostId)) throw new APIError('CLI 令牌无权访问此主机。', 403);
}

export interface AlertChannelsToolArgs {
  id?: string;
  routes: boolean;
}

/** alert_channels：复用 GET /api/alert-channels（掩码 URL + hasToken）与 GET /api/alert-routes。 */
export async function runAlertChannelsTool(
  env: Env, accountId: string, token: CliTokenContext, args: AlertChannelsToolArgs,
): Promise<McpToolResult> {
  const pathname = args.routes
    ? '/api/alert-routes'
    : args.id === undefined ? '/api/alert-channels' : `/api/alert-channels/${args.id}`;
  const response = await alertChannelsRoute(
    new Request(`https://edgessh.internal${pathname}`), env, accountId, pathname, token,
  );
  return textResult(await response.json());
}

export interface FolderExportsToolArgs {
  id?: string;
  hostId?: string;
  limit: number;
}

/**
 * folder_exports：复用 GET /api/folder-exports 列表/单条（路由内部按 cliTokenAllowsHost 过滤与校验）。
 * 只返回任务元数据/进度/状态，绝不返回下载内容；列表按 limit 截断并附带 total。
 */
export async function runFolderExportsTool(
  env: Env, accountId: string, token: CliTokenContext, args: FolderExportsToolArgs,
): Promise<McpToolResult> {
  if (args.id !== undefined) {
    const pathname = `/api/folder-exports/${args.id}`;
    const response = await folderExportRoute(
      new Request(`https://edgessh.internal${pathname}`), env, accountId, pathname, token,
    );
    return textResult(await response.json());
  }
  if (args.hostId !== undefined) assertHostScope(token, args.hostId);
  const query = args.hostId === undefined ? '' : `?hostId=${encodeURIComponent(args.hostId)}`;
  const pathname = '/api/folder-exports';
  const response = await folderExportRoute(
    new Request(`https://edgessh.internal${pathname}${query}`), env, accountId, pathname, token,
  );
  const data = await response.json() as { exports?: unknown };
  const exportsList = Array.isArray(data.exports) ? data.exports : [];
  const total = exportsList.length;
  const page = exportsList.slice(0, args.limit);
  return textResult({
    exports: page,
    total,
    limit: args.limit,
    hasMore: page.length < total,
  });
}

export interface ForwardRulesToolArgs {
  hostId?: string;
}

/**
 * forward_rules：复用 GET /api/forward-rules（路由本身不做令牌检查，由 MCP read 动作与这里的主机范围过滤兜底）。
 * 仅白名单映射 id/name/hostId/port/mode/updatedAt，不返回任何凭据字段。
 */
export async function runForwardRulesTool(
  env: Env, accountId: string, token: CliTokenContext, args: ForwardRulesToolArgs,
): Promise<McpToolResult> {
  if (args.hostId !== undefined) assertHostScope(token, args.hostId);
  const response = await forwardRulesRoute(
    new Request('https://edgessh.internal/api/forward-rules'), env, accountId, '/api/forward-rules',
  );
  const data = await response.json() as { rules?: unknown };
  const rawRules = Array.isArray(data.rules) ? data.rules : [];
  const rules = rawRules.flatMap((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const rule = raw as Record<string, unknown>;
    if (typeof rule.hostId !== 'string' || !cliTokenAllowsHost(token, rule.hostId)) return [];
    if (args.hostId !== undefined && rule.hostId.toLowerCase() !== args.hostId) return [];
    return [{
      id: rule.id,
      name: rule.name,
      hostId: rule.hostId,
      port: rule.port,
      mode: rule.mode,
      updatedAt: rule.updatedAt,
    }];
  });
  return textResult({ rules, total: rules.length });
}
