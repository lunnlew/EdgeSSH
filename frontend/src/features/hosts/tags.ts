/**
 * 主机编辑表单的标签输入辅助：与 Worker `normalizeHostTags` 的规则保持一致
 * （逗号分隔、去空白、去重；最多 20 个、每个不超过 32 个字符且不含控制字符）。
 * 纯函数、无 DOM 依赖，便于单测直接加载。
 */

import { bilingual } from '../../shared/i18n.ts';

export const MAX_HOST_TAGS = 20;
export const MAX_HOST_TAG_LENGTH = 32;

export interface HostTagsParseResult {
  tags: string[];
  error?: string;
}

/** 把主机标签数组格式化为表单输入框文本（逗号 + 空格分隔）。 */
export function formatHostTags(tags?: readonly string[]): string {
  return (tags ?? []).join(', ');
}

/** 解析标签输入框：空字符串返回空数组（表示清除）；超限或含控制字符返回错误。 */
export function parseHostTagsInput(value: string): HostTagsParseResult {
  const raw = value === '' ? [] : value.split(',');
  if (raw.length > MAX_HOST_TAGS) {
    return { tags: [], error: bilingual(
      `主机标签最多 ${MAX_HOST_TAGS} 个，每个不超过 ${MAX_HOST_TAG_LENGTH} 个字符。`,
      `Up to ${MAX_HOST_TAGS} host tags are allowed, each at most ${MAX_HOST_TAG_LENGTH} characters.`,
    ) };
  }
  const tags: string[] = [];
  for (const item of raw) {
    const tag = item.trim();
    if (!tag) continue;
    if (tag.length > MAX_HOST_TAG_LENGTH || /[\u0000-\u001f\u007f]/.test(tag)) {
      return { tags: [], error: bilingual(
        `主机标签最多 ${MAX_HOST_TAGS} 个，每个不超过 ${MAX_HOST_TAG_LENGTH} 个字符。`,
        `Up to ${MAX_HOST_TAGS} host tags are allowed, each at most ${MAX_HOST_TAG_LENGTH} characters.`,
      ) };
    }
    if (!tags.includes(tag)) tags.push(tag);
  }
  return { tags };
}
