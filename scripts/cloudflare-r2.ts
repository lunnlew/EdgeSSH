type R2Settings = { accountId: string; apiToken: string; bucketName: string };

interface R2BucketInfo { name: string }

function r2Request(settings: Pick<R2Settings, 'accountId' | 'apiToken'>, fetcher: typeof fetch) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${settings.accountId}/r2/buckets`;
  return async function request<T>(suffix: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await fetcher(`${base}${suffix}`, {
      method,
      headers: { Authorization: `Bearer ${settings.apiToken}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    // 不回显 API 响应体，防止远端诊断信息意外包含凭据或内部细节。
    if (!response.ok) throw new Error(`R2 ${method} 请求失败（HTTP ${response.status}）。请检查目标账户、桶名和 Token 的 R2 权限。`);
    const payload = await response.json() as { success: boolean; result: T };
    if (!payload.success) throw new Error(`R2 ${method} 请求未成功，请检查 Token 权限与账户资源配额。`);
    return payload.result;
  };
}

function extractBuckets(result: unknown): R2BucketInfo[] {
  if (Array.isArray(result)) return result as R2BucketInfo[];
  if (result && typeof result === 'object' && Array.isArray((result as { buckets?: unknown }).buckets)) {
    return (result as { buckets: R2BucketInfo[] }).buckets;
  }
  return [];
}

/**
 * 查找并复用已有 R2 桶；不存在时才创建。R2 桶用于会话录制加密分片（优先于 D1 回退）
 * 与云端加密备份快照（C5）。
 */
export async function ensureR2Bucket(settings: R2Settings, fetcher: typeof fetch = fetch): Promise<R2BucketInfo> {
  const request = r2Request(settings, fetcher);
  const pageSize = 100;
  for (let page = 1; ; page++) {
    const result = await request<unknown>(`?per_page=${pageSize}&page=${page}`);
    const buckets = extractBuckets(result);
    const existing = buckets.find((bucket) => bucket.name === settings.bucketName);
    if (existing) return existing;
    if (buckets.length < pageSize) break;
  }
  try {
    return await request<R2BucketInfo>('', 'POST', { name: settings.bucketName });
  } catch (error) {
    // 并发部署或其他操作已创建同名桶时，复查一次后视为成功。
    const result = await request<unknown>('?per_page=100&page=1');
    const existing = extractBuckets(result).find((bucket) => bucket.name === settings.bucketName);
    if (existing) return existing;
    throw error;
  }
}

/** 依次确保 wrangler.toml 中声明的每个 R2 绑定桶存在（录制 + 云端备份）。 */
export async function ensureR2Buckets(
  settings: Omit<R2Settings, 'bucketName'>, bucketNames: readonly string[], fetcher: typeof fetch = fetch,
): Promise<void> {
  for (const bucketName of bucketNames) {
    if (!bucketName) continue;
    await ensureR2Bucket({ ...settings, bucketName }, fetcher);
  }
}
