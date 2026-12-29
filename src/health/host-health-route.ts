import type { Env } from '../types.ts';
import { APIError, json } from '../accounts/http.ts';
import {
  assertCliTokenAction, cliTokenAllowsHost, type CliTokenContext,
} from '../accounts/cli-tokens.ts';
import { parseHostHealthRange } from './host-health.ts';
import { hostHealthConfigFromEnv } from './host-health-config.ts';
import { queryHostHealthHistory } from './host-health-store.ts';

/**
 * GET /api/host-health/<hostId>?range=24h|7d|30d|90d
 * 只读接口：按账号归属与 CLI 令牌主机范围授权；历史查询只走 D1 索引读，不写 D1、不调用 DO。
 */
export async function hostHealthRoute(
  request: Request, env: Env, accountId: string, pathname: string, cliToken?: CliTokenContext,
): Promise<Response> {
  const match = /^\/api\/host-health\/([a-f0-9-]{36})$/.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const hostId = match[1];
  if (request.method !== 'GET') throw new APIError('不支持此请求方法。', 405);
  assertCliTokenAction(cliToken, 'read');
  if (cliToken && !cliTokenAllowsHost(cliToken, hostId)) throw new APIError('主机不存在。', 404);
  const url = new URL(request.url);
  const range = parseHostHealthRange(url.searchParams.get('range'));
  if (!range) throw new APIError('range 仅支持 24h、7d、30d、90d。', 400);
  const now = Date.now();
  const retentionDays = hostHealthConfigFromEnv(env).retentionDays;
  const history = await queryHostHealthHistory(env, accountId, hostId, range, now, retentionDays);
  if (!history) throw new APIError('主机不存在。', 404);
  return json(history);
}
