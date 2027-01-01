// Audit frontend source for hard-coded Chinese user-facing strings.
// Uses the TypeScript compiler API to classify string literals and template
// literals; comments and code identifiers are ignored automatically.
//
// Rules (mirrored in tests/i18n-drift.test.ts):
// 1. Chinese string/template literals are accepted when they are covered by the
//    bilingual helpers: bilingual(zh, en), localized(zh, en),
//    translate([zh, en]), messageTranslation(...), paired zh/en helper calls
//    (bilingualToast/toast/localize/text/showError/confirm/...),
//    language-switched zh/en ternaries, zh/en assignments or properties
//    (both keys present), or 2-element [zh, en] tuples.
// 2. Static HTML templates are accepted only when every visible Chinese text
//    node or user-facing attribute (placeholder/aria-label/title/content/alt)
//    has both a `data-i18n-<attr>-zh` and `data-i18n-<attr>-en` companion.
//    Template expressions are audited as separate AST nodes.
// 3. Anything else containing Chinese must be translated or added to the
//    documented allowlist below.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

export const CJK_RE = /[\u3400-\u9fff]/;

// Explicit, reviewed allowlist of non-user-facing Chinese literals:
// - shared/i18n.ts: the translation catalog itself (zh keys and server message maps).
// - shared/demo-hosts.ts: demo fixture host names, groups and cities used only for
//   the local `?demo` preview; never shipped in production data.
export const ALLOWED_FILES = new Set([
  'frontend/src/shared/i18n.ts',
  'frontend/src/shared/demo-hosts.ts',
]);

const BILINGUAL_CALLEES = new Set(['bilingual', 'localized', 'translate', 'messageTranslation']);

// Function/method names whose zh/en string arguments are already paired.
const PAIRED_ZH_EN_CALLEES = new Set([
  'bilingualToast',
  'toast',
  'onReconnect',
  'onToast',
  'localize',
  'text',
  'showError',
  'translate',
  'bilingual',
  'localized',
  'messageTranslation',
  'confirm',
  'alert',
  'prompt',
  // C7 standalone alert-channel panel helpers (public/alert-channels-panel.js).
  'L',
  'i18n',
  'ph',
  'localizeElement',
  'setStatus',
  'setRoutesStatus',
  'errorText',
  'action',
]);

// Standalone UI scripts under frontend/public/ are loaded outside the Vite bundle
// and must follow the same bilingual rules as frontend/src.
const PUBLIC_UI_SCRIPTS = [
  'frontend/public/alert-channels-panel.js',
];

const IGNORED_ATTRIBUTES = new Set(['class', 'id', 'value', 'style', 'spellcheck', 'autocomplete', 'inputmode', 'type', 'name']);

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (full.endsWith('.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

function isStringLike(node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node);
}

function stringText(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return node.head.text + node.templateSpans.map((span) => span.literal.text).join('');
}

function hasCjk(text) {
  return CJK_RE.test(text);
}

function stringHasCjk(node) {
  return hasCjk(stringText(node));
}

function isHtmlTemplate(node, sf) {
  if (!(ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node))) return false;
  const raw = node.getText(sf);
  return raw.includes('<') && (raw.includes('</') || raw.includes('/>'));
}

function templateText(node) {
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  let text = node.head.text;
  for (const span of node.templateSpans) text += `\u0000${span.literal.text}`;
  return text;
}

function parseAttributes(tag) {
  const attrs = new Map();
  const re = /([a-zA-Z_:][\w:.-]*)="([^"]*)"/g;
  let match;
  while ((match = re.exec(tag))) if (!attrs.has(match[1])) attrs.set(match[1], match[2]);
  return attrs;
}

const VOID_ELEMENTS = /^(input|meta|link|img|br|hr|source|area|base|col|embed|param|track|wbr)$/i;

/** 逐段剥离 HTML 注释（循环直到不存在 "<!--"，避免正则替换遗漏拼接后的新注释）。 */
function stripHtmlComments(text) {
  let result = text;
  let cursor = 0;
  for (;;) {
    const start = result.indexOf('<!--', cursor);
    if (start === -1) break;
    const end = result.indexOf('-->', start + 4);
    if (end === -1) {
      result = result.slice(0, start);
      break;
    }
    result = result.slice(0, start) + result.slice(end + 3);
    cursor = start;
  }
  return result;
}

function auditHtmlTemplate(node) {
  const text = stripHtmlComments(templateText(node));
  const hits = [];
  const tagRe = /<\/?([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  const stack = [];
  let match;
  let lastEnd = 0;
  while ((match = tagRe.exec(text))) {
    const before = text.slice(lastEnd, match.index);
    if (hasCjk(before)) {
      const parent = stack[stack.length - 1];
      const covered = parent
        && ((parent.attrs.has('data-i18n-zh') && parent.attrs.has('data-i18n-en'))
          || (parent.attrs.has('data-zh') && parent.attrs.has('data-en')));
      if (!covered) hits.push({ kind: 'text', text: before.trim().slice(0, 120), parent: parent?.name });
    }
    lastEnd = tagRe.lastIndex;
    const closing = match[0].startsWith('</');
    if (closing) {
      stack.pop();
      continue;
    }
    const attrs = parseAttributes(match[0]);
    for (const [name, value] of attrs) {
      if (name.startsWith('data-i18n') || IGNORED_ATTRIBUTES.has(name) || name.startsWith('data-')) continue;
      if (!hasCjk(value)) continue;
      const covered = (attrs.has(`data-i18n-${name}-zh`) && attrs.has(`data-i18n-${name}-en`))
        || (name === 'placeholder' && attrs.has('data-ph-zh') && attrs.has('data-ph-en'));
      if (!covered) hits.push({ kind: `attr:${name}`, text: value.slice(0, 120), parent: match[1] });
    }
    if (!match[0].endsWith('/>') && !VOID_ELEMENTS.test(match[1])) stack.push({ name: match[1], attrs });
  }
  const tail = text.slice(lastEnd);
  if (hasCjk(tail)) hits.push({ kind: 'text', text: tail.trim().slice(0, 120), parent: 'root' });
  return hits;
}

function callName(call) {
  const expr = call.expression;
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return '';
}

function inBilingualArgument(node) {
  let current = node;
  while (current.parent) {
    const parent = current.parent;
    if (ts.isCallExpression(parent)) {
      return BILINGUAL_CALLEES.has(callName(parent)) && parent.arguments.includes(current);
    }
    if (ts.isTemplateSpan(parent) || ts.isTemplateExpression(parent)) {
      current = parent;
      continue;
    }
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      current = parent;
      continue;
    }
    return false;
  }
  return false;
}

// Decide whether a string/template literal is covered by an existing bilingual
// convention.
function isCovered(node) {
  if (inBilingualArgument(node)) return true;
  let child = node;
  let parent = node.parent;
  if (parent && ts.isTemplateExpression(parent)) {
    child = parent;
    parent = parent.parent;
  } else if (parent && ts.isTemplateSpan(parent)) {
    child = parent.parent;
    parent = parent.parent.parent;
  }
  if (parent && ts.isTaggedTemplateExpression(parent)) return false;
  if (parent && ts.isCallExpression(parent)) {
    const name = callName(parent);
    if (BILINGUAL_CALLEES.has(name)) return true;
    if (PAIRED_ZH_EN_CALLEES.has(name)) {
      const args = parent.arguments.filter(isStringLike);
      if (args.length >= 2) {
        const cjkCount = args.filter(stringHasCjk).length;
        if (cjkCount > 0 && cjkCount < args.length) return true;
      }
    }
    return false;
  }
  if (parent && ts.isArrayLiteralExpression(parent)) {
    if (parent.elements.length === 2 && parent.elements.every(isStringLike)) {
      const cjk = parent.elements.filter(stringHasCjk).length;
      return cjk === 1;
    }
    return false;
  }
  if (parent && ts.isConditionalExpression(parent)) {
    const branches = [parent.whenTrue, parent.whenFalse];
    if (!branches.includes(child) || !branches.every(isStringLike)) return false;
    const inZhEnVar = parent.parent && ts.isVariableDeclaration(parent.parent)
      && ts.isIdentifier(parent.parent.name) && /(Zh|En)$/.test(parent.parent.name.text);
    if (inZhEnVar) return true;
    const condition = parent.condition.getText();
    if (!/lang|locale|\bzh\b|getLanguage|currentLanguage|english/i.test(condition)) return false;
    const cjk = branches.filter(stringHasCjk).length;
    const plain = branches.find((branch) => !stringHasCjk(branch));
    const plainText = plain ? stringText(plain) : '';
    return cjk === 1 && /[A-Za-z]/.test(plainText) && plainText.length > 0;
  }
  if (parent && ts.isPropertyAssignment(parent)) {
    const name = ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name) ? parent.name.text : '';
    if (name !== 'zh' && name !== 'en' && !/(Zh|En)$/.test(name)) return false;
    const obj = parent.parent;
    if (!ts.isObjectLiteralExpression(obj)) return false;
    const keys = new Set(obj.properties
      .filter((p) => ts.isPropertyAssignment(p))
      .map((p) => (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : '')));
    if (name === 'zh') return keys.has('en');
    if (name === 'en') return keys.has('zh');
    if (name.endsWith('Zh')) return keys.has(name.slice(0, -2) + 'En');
    return keys.has(name.slice(0, -2) + 'Zh');
  }
  if (parent && (ts.isVariableDeclaration(parent) || ts.isBinaryExpression(parent))) {
    let name = '';
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) name = parent.name.text;
    if (ts.isBinaryExpression(parent) && ts.isIdentifier(parent.left)) name = parent.left.text;
    if (name === 'zh' || name === 'en' || /(Zh|En)$/.test(name)) return true;
  }
  return false;
}

export function findUncoveredNodes(text, filePath) {
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX
    : filePath.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind);
  const hits = [];
  const visit = (node) => {
    if (isHtmlTemplate(node, sf)) {
      const covered = isCovered(node);
      if (!covered) {
        for (const hit of auditHtmlTemplate(node)) {
          const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          hits.push({ file: filePath, line: line + 1, column: character + 1, text: hit.text, kind: hit.kind, node, sf });
        }
      }
      if (!covered && ts.isTemplateExpression(node)) {
        for (const span of node.templateSpans) visit(span.expression);
      }
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const covered = isCovered(node);
      if (!covered && stringHasCjk(node)) {
        const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        const value = ts.isNoSubstitutionTemplateLiteral(node) ? node.text : node.getText(sf);
        hits.push({ file: filePath, line: line + 1, column: character + 1, text: value, kind: 'literal', node, sf });
      }
      if (!covered && ts.isTemplateExpression(node)) {
        for (const span of node.templateSpans) visit(span.expression);
      }
      return;
    }
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) return;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

export function auditSource(text, filePath) {
  return findUncoveredNodes(text, filePath).map(({ file, line, column, text: value, kind }) => ({ file, line, column, text: value, kind }));
}

export function auditedFiles(root) {
  const dir = join(root, 'frontend', 'src');
  const files = walk(dir).map((file) => relative(root, file).replaceAll('\\', '/'));
  for (const extra of PUBLIC_UI_SCRIPTS) {
    if (existsSync(join(root, extra))) files.push(extra);
  }
  return files;
}

export function auditFrontend(root) {
  const hits = [];
  for (const rel of auditedFiles(root)) {
    hits.push(...auditSource(readFileSync(join(root, rel), 'utf8'), rel));
  }
  return hits;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.argv[2] ?? process.cwd();
  const hits = auditFrontend(root).filter((hit) => !ALLOWED_FILES.has(hit.file));
  for (const hit of hits) console.log(`${hit.file}:${hit.line}:${hit.column} [${hit.kind}] ${hit.text.slice(0, 160)}`);
  console.log(`Found ${hits.length} untranslated Chinese frontend string(s).`);
  process.exitCode = hits.length ? 1 : 0;
}
