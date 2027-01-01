import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain .mjs helper
import { ALLOWED_FILES, auditFrontend, auditSource, auditedFiles } from '../scripts/i18n-drift-audit.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Drift check for the frontend UI.
 *
 * Rules (implemented in scripts/i18n-drift-audit.mjs via the TypeScript AST):
 * 1. Comments, identifiers and CSS are ignored.
 * 2. Chinese string/template literals are accepted when they are already covered
 *    by the bilingual helpers: bilingual(zh, en), localized(zh, en),
 *    translate([zh, en]), messageTranslation(...), paired zh/en helper calls
 *    (bilingualToast/toast/localize/text/showError/confirm/...),
 *    language-switched zh/en ternaries, zh/en assignments/properties (both keys
 *    present), or 2-element [zh, en] tuples.
 * 3. Static HTML templates are accepted only when every visible Chinese text node
 *    or user-facing attribute (placeholder/aria-label/title/content/alt) has both
 *    a `data-i18n-<attr>-zh` and a `data-i18n-<attr>-en` companion; template
 *    expressions are audited as separate AST nodes.
 * 4. Anything else containing Chinese must be translated or added to the
 *    allowlist exported by the audit script with a documented reason:
 *    - shared/i18n.ts: the translation catalog itself.
 *    - shared/demo-hosts.ts: `?demo` preview fixtures, never shipped data.
 */
test('frontend UI contains no untranslated user-visible Chinese literals', () => {
  const hits = auditFrontend(repoRoot) as Array<{ file: string; line: number; column: number; text: string; kind: string }>;
  const violations = hits.filter((hit) => !ALLOWED_FILES.has(hit.file));
  const report = violations
    .slice(0, 40)
    .map((hit) => `${hit.file}:${hit.line}:${hit.column} [${hit.kind}] ${hit.text.slice(0, 120)}`)
    .join('\n');
  assert.equal(
    violations.length,
    0,
    `Found ${violations.length} untranslated Chinese frontend string(s); wrap them in bilingual(zh, en), add paired data-i18n-*-zh/en attributes, or update the documented allowlist.\n${report}`,
  );
});

test('allowlisted files only cover translation tables and demo fixtures', () => {
  const hits = auditFrontend(repoRoot) as Array<{ file: string }>;
  const outside = new Set(hits.map((hit) => hit.file).filter((file) => !ALLOWED_FILES.has(file)));
  assert.deepEqual([...outside], []);
});

test('C7 alert channel panel and feature modules are covered by the audit', () => {
  const files = auditedFiles(repoRoot) as string[];
  for (const file of [
    'frontend/src/features/alert-channels/api.ts',
    'frontend/src/features/ops/page.ts',
    'frontend/public/alert-channels-panel.js',
  ]) {
    assert.ok(files.includes(file), `expected audit to include ${file}`);
  }
});

test('audit rejects unpaired HTML, single-language ternaries and bare literals', () => {
  const uncovered = [
    'const html = `<span data-i18n-en="Run">执行</span>`;',
    'const html = `<span data-zh="执行">执行</span>`;',
    'const html = `<button aria-label="关闭">×</button>`;',
    'const html = `<p>中文</p>`;',
    'const label = flag ? "中文" : "English";',
    'const label = flag ? "中文" : "中文2";',
    'const label = "中文";',
    'const pair = ["中文", "中文2"];',
  ];
  for (const source of uncovered) {
    assert.ok(auditSource(source, 'frontend/src/example.ts').length > 0, `expected a violation for: ${source}`);
  }
  const covered = [
    'const html = `<span data-i18n-zh="执行" data-i18n-en="Run">执行</span>`;',
    'const html = `<span data-zh="执行" data-en="Run">执行</span>`;',
    'const html = `<input placeholder="中文" data-ph-zh="中文" data-ph-en="English" />`;',
    'const html = `<button aria-label="关闭" data-i18n-aria-label-zh="关闭" data-i18n-aria-label-en="Close">×</button>`;',
    'const label = getLanguage() === "zh-CN" ? "中文" : "English";',
    'const label = bilingual("中文", "English");',
    'const pair = ["中文", "English"];',
    'const message = { zh: "中文", en: "English" };',
  ];
  for (const source of covered) {
    assert.deepEqual(auditSource(source, 'frontend/src/example.ts'), [], `expected no violation for: ${source}`);
  }
});
