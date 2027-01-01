import assert from 'node:assert/strict';
import { setLanguage } from '../frontend/src/shared/i18n.ts';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { formatHostTags, parseHostTagsInput } from '../frontend/src/features/hosts/tags.ts';

setLanguage('zh-CN');

test('主机标签输入解析：创建/更新/清除与校验与 Worker 规则一致', () => {
  // 新建：逗号分隔、裁剪、去重。
  assert.deepEqual(parseHostTagsInput('prod, web, prod'), { tags: ['prod', 'web'] });
  // 编辑回填后原样提交。
  assert.equal(formatHostTags(['prod', 'web']), 'prod, web');
  assert.deepEqual(parseHostTagsInput(formatHostTags(['old', 'keep'])), { tags: ['old', 'keep'] });
  // 留空/仅空白表示清除（提交空数组，服务端删除 tags）。
  assert.deepEqual(parseHostTagsInput(''), { tags: [] });
  assert.deepEqual(parseHostTagsInput(' , '), { tags: [] });
  assert.equal(formatHostTags(undefined), '');
  // 上限 20 个、每个 ≤32 字符、不含控制字符。
  assert.equal(parseHostTagsInput(Array.from({ length: 20 }, (_, i) => `t${i}`).join(',')).tags.length, 20);
  assert.match(parseHostTagsInput(Array.from({ length: 21 }, (_, i) => `t${i}`).join(',')).error ?? '', /最多 20/);
  assert.match(parseHostTagsInput(`${Array.from({ length: 20 }, (_, i) => `t${i}`).join(',')},`).error ?? '', /最多 20/);
  assert.match(parseHostTagsInput('x'.repeat(33)).error ?? '', /不超过 32/);
  assert.match(parseHostTagsInput('a\nb').error ?? '', /不超过 32/);
  assert.deepEqual(parseHostTagsInput('x'.repeat(32)), { tags: ['x'.repeat(32)] });
});

test('主机编辑表单包含标签输入字段', async () => {
  const bundle = await build({
    stdin: {
      contents: `export { hostEditorTemplate } from './frontend/src/features/hosts/view.ts';`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const { hostEditorTemplate } = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
  ) as { hostEditorTemplate(): string };
  const html = hostEditorTemplate();
  assert.match(html, /<input name="tags"[^>]*maxlength="700"/);
  assert.match(html, /逗号分隔/);
});
