import { api, APIError, isHostStatusResult } from './cloud-api';
import { bilingual } from './i18n';
import type { HostStatusResult } from '../../../src/shared/host-contracts';

/**
 * 批量探测主机端口状态（按需加载的独立 chunk，避免把批处理校验带入入口包）。
 * 调用方按单次上限 50 台分批；结果以主机 ID（小写）为键，
 * 服务端省略的主机（不存在/无权/单台失败）不会出现在返回对象中。
 */
export async function probeHostStatusBatch(ids: readonly string[]): Promise<Record<string, HostStatusResult>> {
  if (ids.length === 0) return {};
  const unique = [...new Set(ids.map((id) => id.toLowerCase()))];
  const data = await api<{ results?: Record<string, unknown> }>('/api/hosts/status', 'POST', { ids: unique });
  if (!data?.results || typeof data.results !== 'object' || Array.isArray(data.results)) {
    throw new APIError(bilingual('在线状态检测暂不可用。', 'Online status checks are temporarily unavailable.'), 502);
  }
  const results: Record<string, HostStatusResult> = {};
  for (const [id, value] of Object.entries(data.results)) {
    if (isHostStatusResult(value)) results[id.toLowerCase()] = value;
  }
  return results;
}
