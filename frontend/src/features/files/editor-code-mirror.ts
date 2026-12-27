import { EditorState, type Extension } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  type ViewUpdate,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { editorLanguageFor } from './language';

const LIGHT_TEXT = '#e9f0f3';
const ACCENT = '#69e6b4';

const theme = EditorView.theme({
  '&': {
    height: '100%',
    color: LIGHT_TEXT,
    backgroundColor: '#0d1219',
    fontSize: '12px',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'Cascadia Code, SFMono-Regular, Consolas, Liberation Mono, monospace',
    lineHeight: '1.55',
  },
  '.cm-content': { caretColor: ACCENT, padding: '6px 0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: ACCENT },
  '.cm-gutters': { backgroundColor: '#0a0f15', color: '#5b6b78', border: 'none' },
  '.cm-activeLine': { backgroundColor: 'rgba(105, 230, 180, 0.06)' },
  '.cm-activeLineGutter': { backgroundColor: 'rgba(105, 230, 180, 0.08)', color: '#9fb3c0' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'rgba(105, 230, 180, 0.24)',
  },
  '.cm-panels': { backgroundColor: '#0d1219', color: LIGHT_TEXT },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid #253341' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid #253341' },
  '.cm-textfield': { backgroundColor: '#080b10', color: LIGHT_TEXT, border: '1px solid #253341' },
  '.cm-button': { backgroundImage: 'none', backgroundColor: '#151d26', color: LIGHT_TEXT, border: '1px solid #253341' },
  '.cm-searchMatch': { backgroundColor: 'rgba(240, 200, 105, 0.25)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'rgba(240, 200, 105, 0.45)' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'rgba(105, 230, 180, 0.18)',
    outline: '1px solid rgba(105, 230, 180, 0.5)',
  },
}, { dark: true });

const highlightStyle = HighlightStyle.define([
  { tag: tags.comment, color: '#5b7585', fontStyle: 'italic' },
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: '#c792ea' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: '#a5d6a7' },
  { tag: [tags.number, tags.bool, tags.null], color: '#f0c869' },
  { tag: [tags.function(tags.variableName), tags.definition(tags.variableName)], color: ACCENT },
  { tag: [tags.propertyName, tags.attributeName, tags.variableName], color: '#8fd3ff' },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], color: '#ffd580' },
  { tag: [tags.heading, tags.strong], color: ACCENT, fontWeight: '600' },
  { tag: [tags.link, tags.url], color: '#8fd3ff', textDecoration: 'underline' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.invalid, color: '#ff7575' },
  { tag: [tags.punctuation, tags.bracket], color: '#8b9aa6' },
]);

export async function languageSupport(name: string): Promise<Extension> {
  const lower = name.toLowerCase();
  switch (editorLanguageFor(name)) {
    case 'javascript': {
      const { javascript } = await import('@codemirror/lang-javascript');
      return javascript({ jsx: lower.endsWith('.jsx') });
    }
    case 'typescript': {
      const { javascript } = await import('@codemirror/lang-javascript');
      return javascript({ typescript: true, jsx: lower.endsWith('.tsx') });
    }
    case 'css': {
      const { css } = await import('@codemirror/lang-css');
      return css();
    }
    case 'html': {
      const { html } = await import('@codemirror/lang-html');
      return html();
    }
    case 'json': {
      const { json } = await import('@codemirror/lang-json');
      return json();
    }
    case 'markdown': {
      const { markdown } = await import('@codemirror/lang-markdown');
      return markdown();
    }
    case 'yaml': {
      const { yaml } = await import('@codemirror/lang-yaml');
      return yaml();
    }
    case 'python': {
      const { python } = await import('@codemirror/lang-python');
      return python();
    }
    case 'sql': {
      const { sql } = await import('@codemirror/lang-sql');
      return sql();
    }
    case 'xml': {
      const { xml } = await import('@codemirror/lang-xml');
      return xml();
    }
    case 'shell': {
      const { shell } = await import('@codemirror/legacy-modes/mode/shell');
      return StreamLanguage.define(shell);
    }
    default:
      return [];
  }
}

/** 保留远端文件原本的换行风格，避免「打开再保存」把 CRLF 改成 LF。 */
export function editorLineSeparator(content: string): string | null {
  return content.includes('\r\n')
    ? '\r\n'
    : content.includes('\r')
      ? '\r'
      : null;
}

export function editorBaseExtensions(options: {
  requestSave: () => void;
  onDocumentUpdate: (update: ViewUpdate) => void;
}): Extension[] {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    bracketMatching(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    syntaxHighlighting(highlightStyle),
    keymap.of([
      { key: 'Mod-s', preventDefault: true, run: () => { options.requestSave(); return true; } },
      ...defaultKeymap,
      ...historyKeymap,
      ...searchKeymap,
      indentWithTab,
    ]),
    theme,
    EditorView.updateListener.of((update) => options.onDocumentUpdate(update)),
  ];
}
