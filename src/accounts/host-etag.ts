/**
 * GET /api/hosts 的条件请求辅助：ETag 计算与 If-None-Match 匹配。
 * ETag 输入包含账户 ID 与排序后的完整主机列表，保证跨账户不命中、任一主机字段变化即失效。
 */

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/** 计算强 ETag（带引号的 SHA-256 十六进制）；同一账户与同一主机集合稳定复现。 */
export async function computeHostListEtag(accountId: string, hosts: readonly unknown[]): Promise<string> {
  const sorted = [...hosts].sort((left, right) => {
    const a = (left as { id?: unknown }).id;
    const b = (right as { id?: unknown }).id;
    return String(a ?? '').localeCompare(String(b ?? ''));
  });
  const payload = JSON.stringify({ accountId, count: sorted.length, hosts: sorted });
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload)));
  return `"${toHex(digest)}"`;
}

/** 去掉弱校验前缀，返回带引号的不透明标签；格式不合法时返回 null。 */
function opaqueTag(token: string): string | null {
  let value = token.trim();
  if (value.startsWith('W/')) value = value.slice(2);
  if (value.length < 2 || value[0] !== '"' || value[value.length - 1] !== '"') return null;
  return value;
}

/**
 * 解析 If-None-Match 并做弱比较（RFC 9110）：支持 `*`、多值列表、`W/` 前缀与可选的空白。
 * 仅在列表中出现当前 ETag 的等价标签时返回 true；畸形输入按不匹配处理。
 */
export function ifNoneMatchMatches(header: string | null | undefined, etag: string): boolean {
  if (!header) return false;
  const target = opaqueTag(etag);
  if (!target) return false;
  let index = 0;
  while (index < header.length) {
    while (index < header.length && (header[index] === ',' || /\s/.test(header[index]!))) index++;
    if (index >= header.length) break;
    if (header[index] === '*') {
      index++;
      while (index < header.length && /\s/.test(header[index]!)) index++;
      if (index >= header.length || header[index] === ',') return true;
      while (index < header.length && header[index] !== ',') index++;
      continue;
    }
    if (header.startsWith('W/', index)) index += 2;
    if (header[index] === '"') {
      const start = index;
      index++;
      while (index < header.length && header[index] !== '"') index++;
      if (index < header.length) {
        const candidate = header.slice(start, index + 1);
        index++;
        if (candidate === target) return true;
      }
      while (index < header.length && header[index] !== ',') index++;
      continue;
    }
    // 畸形标签（缺少引号）：跳过当前条目，继续检查后续标签。
    while (index < header.length && header[index] !== ',') index++;
  }
  return false;
}
