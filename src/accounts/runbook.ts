/**
 * 参数化 runbook：解析 YAML（常用子集）/ JSON，校验步骤结构，完成参数与变量替换、
 * 条件跳过（主机类型/标签等）以及危险命令预检，最终展开为每个主机的执行计划。
 *
 * 支持的 YAML 子集：缩进映射/列表、单双引号字符串、行内 `[a, b]` / `{k: v}`、
 * `|`/`>` 块标量、注释与 `---` 文档分隔符；不依赖第三方解析库以控制 Worker 体积。
 */
import type { BatchExecCommand, BatchExecPlanStep, BatchSkippedStep } from '../shared/batch-contracts.ts';
import { detectDangerousCommand } from './dangerous-command.ts';

export const RUNBOOK_MAX_STEPS = 100;
export const RUNBOOK_MAX_DEPTH = 6;
export const RUNBOOK_MAX_PARAMS = 32;
export const RUNBOOK_MAX_VARS = 64;
export const RUNBOOK_MAX_TEXT_BYTES = 32 * 1024;
export const RUNBOOK_MAX_CONDITION_VALUES = 32;
const RUNBOOK_MAX_PLACEHOLDER_VALUE_BYTES = 4096;

export class RunbookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunbookError';
  }
}

export interface RunbookParamDef {
  name: string;
  required: boolean;
  defaultValue?: string;
  description?: string;
}

export interface RunbookCondition {
  tags?: string[];
  hostType?: string[];
  family?: string[];
  distribution?: string[];
  group?: string[];
  name?: string[];
  host?: string[];
  id?: string[];
  username?: string[];
}

export interface RunbookCommandStep {
  kind: 'command';
  id: string;
  name?: string;
  command: string;
  when?: RunbookCondition;
  continueOnError?: boolean;
}

export interface RunbookSequenceStep {
  kind: 'sequence';
  id: string;
  name?: string;
  when?: RunbookCondition;
  steps: RunbookStep[];
}

export interface RunbookParallelStep {
  kind: 'parallel';
  id: string;
  name?: string;
  when?: RunbookCondition;
  steps: RunbookCommandStep[];
}

export type RunbookStep = RunbookCommandStep | RunbookSequenceStep | RunbookParallelStep;

export interface RunbookDef {
  name?: string;
  description?: string;
  params: RunbookParamDef[];
  vars: Record<string, string>;
  steps: RunbookStep[];
}

export interface RunbookHostContext {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authMethod: string;
  family?: string;
  distribution?: string;
  systemName?: string;
  tags?: string[];
}

export interface DangerousCommandFinding {
  hostId: string;
  hostName: string;
  stepId: string;
  reasons: string[];
}

export interface RunbookHostPlan {
  steps: BatchExecPlanStep[];
  skipped: BatchSkippedStep[];
  params: Record<string, string>;
  dangerous: DangerousCommandFinding[];
}

interface RawYamlLine {
  text: string;
  indent: number;
  content: string;
  blank: boolean;
  lineNo: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// 轻量 YAML 子集解析
// ---------------------------------------------------------------------------

function stripYamlComment(text: string): string {
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (quote === '"' && char === '\\') { index++; continue; }
      if (char === quote) {
        if (quote === "'" && text[index + 1] === "'") { index++; continue; }
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '#' && (index === 0 || /\s/.test(text[index - 1]))) return text.slice(0, index).trimEnd();
  }
  return text.trimEnd();
}

function prepareYamlLines(source: string): RawYamlLine[] {
  const result: RawYamlLine[] = [];
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  for (let index = 0; index < lines.length; index++) {
    const text = lines[index];
    const leading = /^[ \t]*/.exec(text)![0];
    if (leading.includes('\t')) throw new RunbookError(`第 ${index + 1} 行缩进包含 Tab，请改用空格。`);
    const indent = leading.length;
    const rawContent = text.slice(indent);
    const content = stripYamlComment(rawContent);
    const trimmed = content.trim();
    if (trimmed === '---' || trimmed === '...') {
      result.push({ text, indent: 0, content: '', blank: true, lineNo: index + 1 });
      continue;
    }
    result.push({
      text,
      indent,
      content: content.replace(/^[ ]+/, ''),
      blank: trimmed.length === 0,
      lineNo: index + 1,
    });
  }
  return result;
}

function findKeySeparator(content: string): number {
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let index = 0; index < content.length; index++) {
    const char = content[index];
    if (quote) {
      if (quote === '"' && char === '\\') { index++; continue; }
      if (char === quote) {
        if (quote === "'" && content[index + 1] === "'") { index++; continue; }
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '[' || char === '{') { depth++; continue; }
    if (char === ']' || char === '}') { depth = Math.max(0, depth - 1); continue; }
    if (char === ':' && depth === 0 && (index === content.length - 1 || /\s/.test(content[index + 1]))) return index;
  }
  return -1;
}

function splitFlowItems(text: string): string[] {
  const items: string[] = [];
  let quote: '"' | "'" | null = null;
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (quote === '"' && char === '\\') { index++; continue; }
      if (char === quote) {
        if (quote === "'" && text[index + 1] === "'") { index++; continue; }
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '[' || char === '{') { depth++; continue; }
    if (char === ']' || char === '}') { depth--; continue; }
    if (char === ',' && depth === 0) {
      items.push(text.slice(start, index));
      start = index + 1;
    }
  }
  const tail = text.slice(start);
  if (tail.trim() || items.length) items.push(tail);
  return items.map((item) => item.trim()).filter((item) => item.length > 0);
}

function parseYamlScalar(raw: string): unknown {
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith("'")) {
    if (text.length < 2 || !text.endsWith("'")) throw new RunbookError('YAML 单引号字符串未闭合。');
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.startsWith('"')) {
    if (text.length < 2 || !text.endsWith('"')) throw new RunbookError('YAML 双引号字符串未闭合。');
    try { return JSON.parse(text); } catch { throw new RunbookError('YAML 双引号字符串格式无效。'); }
  }
  if (text.startsWith('[')) {
    if (!text.endsWith(']')) throw new RunbookError('YAML 行内数组未闭合。');
    return splitFlowItems(text.slice(1, -1)).map((item) => parseYamlScalar(item));
  }
  if (text.startsWith('{')) {
    if (!text.endsWith('}')) throw new RunbookError('YAML 行内对象未闭合。');
    const object: Record<string, unknown> = {};
    for (const item of splitFlowItems(text.slice(1, -1))) {
      const separator = findKeySeparator(item);
      if (separator < 0) throw new RunbookError('YAML 行内对象缺少键值分隔符。');
      const key = String(parseYamlScalar(item.slice(0, separator)));
      object[key] = parseYamlScalar(item.slice(separator + 1));
    }
    return object;
  }
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  if (/^(?:null|Null|NULL|~)$/.test(text)) return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)) return Number(text);
  return text;
}

class YamlParser {
  private readonly lines: RawYamlLine[];
  private readonly seen = new Set<number>();

  constructor(source: string) {
    this.lines = prepareYamlLines(source);
  }

  parse(): unknown {
    const start = this.nextSignificant(0);
    if (start >= this.lines.length) throw new RunbookError('runbook 内容为空。');
    const line = this.lines[start];
    const parsed = this.parseBlock(start, line.indent);
    const trailing = this.nextSignificant(parsed.next);
    if (trailing < this.lines.length) {
      throw new RunbookError(`第 ${this.lines[trailing].lineNo} 行缩进或结构无效。`);
    }
    return parsed.value;
  }

  private nextSignificant(index: number): number {
    let current = index;
    while (current < this.lines.length && this.lines[current].blank) current++;
    return current;
  }

  private parseBlock(index: number, indent: number): { value: unknown; next: number } {
    const line = this.lines[index];
    if (!line) throw new RunbookError('runbook 内容意外结束。');
    if (line.indent !== indent) throw new RunbookError(`第 ${line.lineNo} 行缩进不一致。`);
    if (line.content === '-' || line.content.startsWith('- ')) return this.parseSequence(index, indent);
    if (findKeySeparator(line.content) >= 0) return this.parseMapping(index, indent);
    if (indent === 0) throw new RunbookError(`第 ${line.lineNo} 行不是有效的 runbook 对象。`);
    // 单独标量值（一般只在解析嵌套值时出现）。
    return { value: parseYamlScalar(line.content), next: index + 1 };
  }

  private parseMapping(index: number, indent: number): { value: Record<string, unknown>; next: number } {
    const object: Record<string, unknown> = {};
    let current = index;
    for (;;) {
      current = this.nextSignificant(current);
      if (current >= this.lines.length) break;
      const line = this.lines[current];
      if (line.indent < indent) break;
      if (line.indent > indent) throw new RunbookError(`第 ${line.lineNo} 行缩进不一致。`);
      if (line.content === '-' || line.content.startsWith('- ')) break;
      const separator = findKeySeparator(line.content);
      if (separator < 0) throw new RunbookError(`第 ${line.lineNo} 行缺少键值分隔符。`);
      const keyRaw = line.content.slice(0, separator).trim();
      const key = keyRaw.startsWith('"') || keyRaw.startsWith("'") ? String(parseYamlScalar(keyRaw)) : keyRaw;
      if (!key) throw new RunbookError(`第 ${line.lineNo} 行的键为空。`);
      if (Object.hasOwn(object, key)) throw new RunbookError(`第 ${line.lineNo} 行存在重复键：${key}`);
      const rest = line.content.slice(separator + 1).trim();
      if (rest === '') {
        const childIndex = this.nextSignificant(current + 1);
        const childLine = this.lines[childIndex];
        if (childLine && childLine.indent > indent) {
          const child = this.parseBlock(childIndex, childLine.indent);
          object[key] = child.value;
          current = child.next;
        } else {
          object[key] = null;
          current = current + 1;
        }
      } else if (/^[|>][+-]?$/.test(rest)) {
        const block = this.parseBlockScalar(current + 1, indent, rest);
        object[key] = block.value;
        current = block.next;
      } else {
        object[key] = parseYamlScalar(rest);
        current = current + 1;
      }
    }
    return { value: object, next: current };
  }

  private parseSequence(index: number, indent: number): { value: unknown[]; next: number } {
    const array: unknown[] = [];
    let current = index;
    for (;;) {
      current = this.nextSignificant(current);
      if (current >= this.lines.length) break;
      const line = this.lines[current];
      if (line.indent < indent) break;
      if (line.indent > indent) throw new RunbookError(`第 ${line.lineNo} 行缩进不一致。`);
      if (!(line.content === '-' || line.content.startsWith('- '))) break;
      const afterDashRaw = line.content.slice(1);
      const spaces = afterDashRaw.length - afterDashRaw.trimStart().length;
      const rest = afterDashRaw.trimStart();
      const entryIndent = indent + 1 + spaces;
      if (rest === '') {
        const childIndex = this.nextSignificant(current + 1);
        const childLine = this.lines[childIndex];
        if (childLine && childLine.indent > indent) {
          const child = this.parseBlock(childIndex, childLine.indent);
          array.push(child.value);
          current = child.next;
        } else {
          array.push(null);
          current = current + 1;
        }
      } else if (/^[|>][+-]?$/.test(rest)) {
        const block = this.parseBlockScalar(current + 1, indent, rest);
        array.push(block.value);
        current = block.next;
      } else if (findKeySeparator(rest) >= 0) {
        const entry = this.parseInlineMappingEntry(rest, current, entryIndent);
        array.push(entry.value);
        current = entry.next;
      } else {
        array.push(parseYamlScalar(rest));
        current = current + 1;
      }
    }
    return { value: array, next: current };
  }

  /** 解析 `- key: value` 的首个键值对，并继续解析同缩进的兄弟键。 */
  private parseInlineMappingEntry(
    rest: string, lineIndex: number, entryIndent: number,
  ): { value: Record<string, unknown>; next: number } {
    const object: Record<string, unknown> = {};
    const separator = findKeySeparator(rest);
    if (separator < 0) throw new RunbookError(`第 ${this.lines[lineIndex].lineNo} 行缺少键值分隔符。`);
    const keyRaw = rest.slice(0, separator).trim();
    const key = keyRaw.startsWith('"') || keyRaw.startsWith("'") ? String(parseYamlScalar(keyRaw)) : keyRaw;
    if (!key) throw new RunbookError(`第 ${this.lines[lineIndex].lineNo} 行的键为空。`);
    const valueRaw = rest.slice(separator + 1).trim();
    let next: number;
    if (valueRaw === '') {
      const childIndex = this.nextSignificant(lineIndex + 1);
      const childLine = this.lines[childIndex];
      if (childLine && childLine.indent > entryIndent) {
        const child = this.parseBlock(childIndex, childLine.indent);
        object[key] = child.value;
        next = child.next;
      } else {
        object[key] = null;
        next = lineIndex + 1;
      }
    } else if (/^[|>][+-]?$/.test(valueRaw)) {
      const block = this.parseBlockScalar(lineIndex + 1, entryIndent, valueRaw);
      object[key] = block.value;
      next = block.next;
    } else {
      object[key] = parseYamlScalar(valueRaw);
      next = lineIndex + 1;
    }
    const more = this.parseMapping(next, entryIndent);
    for (const [moreKey, moreValue] of Object.entries(more.value)) {
      if (Object.hasOwn(object, moreKey)) throw new RunbookError(`第 ${this.lines[lineIndex].lineNo} 行存在重复键：${moreKey}`);
      object[moreKey] = moreValue;
    }
    return { value: object, next: more.next };
  }

  private parseBlockScalar(startIndex: number, parentIndent: number, header: string): { value: string; next: number } {
    // 块标量内部只按原始文本判断空行：`#` 开头的内容在块标量内是普通文本而非注释。
    const collected: Array<{ line: RawYamlLine; rawBlank: boolean }> = [];
    let current = startIndex;
    let minIndent = Infinity;
    while (current < this.lines.length) {
      const line = this.lines[current];
      const rawBlank = line.text.trim().length === 0;
      if (!rawBlank && line.indent <= parentIndent) break;
      if (!rawBlank) minIndent = Math.min(minIndent, line.indent);
      collected.push({ line, rawBlank });
      current++;
    }
    if (!Number.isFinite(minIndent)) minIndent = parentIndent + 1;
    const stripped = collected.map(({ line, rawBlank }) => (rawBlank ? '' : line.text.slice(minIndent)));
    let value: string;
    if (header.startsWith('|')) {
      value = stripped.join('\n');
    } else {
      let folded = '';
      for (let index = 0; index < stripped.length; index++) {
        const currentLine = stripped[index];
        if (index === 0) folded = currentLine;
        else if (currentLine === '') folded += '\n';
        else if (stripped[index - 1] === '') folded += currentLine;
        else folded += ` ${currentLine}`;
      }
      value = folded;
    }
    if (header.endsWith('-')) value = value.replace(/\n+$/, '');
    else if (header.endsWith('+')) value += '\n';
    else {
      value = value.replace(/\n+$/, '');
      if (value.length > 0 || collected.length > 0) value += '\n';
    }
    return { value, next: current };
  }
}

function parseYamlDocument(source: string): unknown {
  return new YamlParser(source).parse();
}

/** 解析 runbook 文本：JSON 或 YAML 子集。 */
export function parseRunbookText(source: string): unknown {
  if (typeof source !== 'string') throw new RunbookError('runbook 必须是字符串。');
  if (new TextEncoder().encode(source).length > RUNBOOK_MAX_TEXT_BYTES) {
    throw new RunbookError(`runbook 不能超过 ${RUNBOOK_MAX_TEXT_BYTES} 字节。`);
  }
  const trimmed = source.trim();
  if (!trimmed) throw new RunbookError('runbook 内容为空。');
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed); } catch { throw new RunbookError('runbook JSON 格式无效。'); }
  }
  return parseYamlDocument(source);
}

// ---------------------------------------------------------------------------
// runbook 规范化与校验
// ---------------------------------------------------------------------------

function requireString(value: unknown, message: string): string {
  if (typeof value !== 'string') throw new RunbookError(message);
  return value;
}

function normalizeStringList(value: unknown, message: string): string[] {
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || list.length === 0 || list.length > RUNBOOK_MAX_CONDITION_VALUES) throw new RunbookError(message);
  const result: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim() || item.length > 128) throw new RunbookError(message);
    const trimmed = item.trim();
    if (!result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

function parseCondition(value: unknown, label: string): RunbookCondition | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) throw new RunbookError(`${label} when 条件必须是对象。`);
  const condition: RunbookCondition = {};
  const alias: Record<string, keyof RunbookCondition> = {
    tags: 'tags', hostType: 'hostType', type: 'hostType', family: 'family', distribution: 'distribution',
    group: 'group', name: 'name', host: 'host', id: 'id', username: 'username',
  };
  for (const [key, raw] of Object.entries(value)) {
    const target = alias[key];
    if (!target) throw new RunbookError(`${label} when 条件包含不支持的字段：${key}。`);
    const values = normalizeStringList(raw, `${label} when.${key} 必须是非空字符串或字符串数组。`);
    condition[target] = [...(condition[target] ?? []), ...values.filter((item) => !(condition[target] ?? []).includes(item))];
  }
  return Object.keys(condition).length ? condition : undefined;
}

function parseParams(value: unknown): RunbookParamDef[] {
  if (value === undefined || value === null) return [];
  const entries: Array<[string, unknown]> = Array.isArray(value)
    ? value.map((item, index) => {
      if (!isPlainObject(item)) throw new RunbookError(`params 第 ${index + 1} 项必须是对象。`);
      const name = requireString(item.name, 'params 每一项必须包含 name。');
      return [name, item];
    })
    : Object.entries(value).map(([name, item]) => {
      if (typeof item === 'string') return [name, { default: item }];
      if (!isPlainObject(item)) throw new RunbookError(`params.${name} 必须是对象或默认值字符串。`);
      return [name, item];
    });
  if (entries.length > RUNBOOK_MAX_PARAMS) throw new RunbookError(`runbook 最多定义 ${RUNBOOK_MAX_PARAMS} 个参数。`);
  const params: RunbookParamDef[] = [];
  const seen = new Set<string>();
  for (const [rawName, rawDef] of entries) {
    const name = rawName.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name)) throw new RunbookError(`参数名无效：${rawName}。`);
    if (seen.has(name)) throw new RunbookError(`参数名重复：${name}。`);
    seen.add(name);
    if (!isPlainObject(rawDef)) throw new RunbookError(`params.${name} 必须是对象。`);
    const allowed = new Set(['name', 'required', 'default', 'description']);
    for (const field of Object.keys(rawDef)) {
      if (!allowed.has(field)) throw new RunbookError(`params.${name} 包含不支持的字段：${field}。`);
    }
    if (rawDef.required !== undefined && typeof rawDef.required !== 'boolean') {
      throw new RunbookError(`params.${name}.required 必须是布尔值。`);
    }
    if (rawDef.default !== undefined && rawDef.default !== null && typeof rawDef.default !== 'string') {
      throw new RunbookError(`params.${name}.default 必须是字符串。`);
    }
    if (rawDef.description !== undefined && rawDef.description !== null && typeof rawDef.description !== 'string') {
      throw new RunbookError(`params.${name}.description 必须是字符串。`);
    }
    const defaultValue = typeof rawDef.default === 'string' ? rawDef.default : undefined;
    const required = rawDef.required === true;
    if (required && defaultValue !== undefined) throw new RunbookError(`params.${name} 不能同时为必填并提供默认值。`);
    params.push({
      name,
      required,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(typeof rawDef.description === 'string' && rawDef.description ? { description: rawDef.description } : {}),
    });
  }
  return params;
}

function parseVars(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw new RunbookError('vars 必须是键值对象。');
  const entries = Object.entries(value);
  if (entries.length > RUNBOOK_MAX_VARS) throw new RunbookError(`runbook 最多定义 ${RUNBOOK_MAX_VARS} 个变量。`);
  const vars: Record<string, string> = {};
  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name)) throw new RunbookError(`变量名无效：${rawName}。`);
    if (typeof rawValue !== 'string') throw new RunbookError(`vars.${name} 必须是字符串。`);
    if (new TextEncoder().encode(rawValue).length > RUNBOOK_MAX_TEXT_BYTES) throw new RunbookError(`vars.${name} 过长。`);
    vars[name] = rawValue;
  }
  return vars;
}

interface ParseContext {
  nextId: number;
  seenIds: Set<string>;
  stepCount: number;
}

function parseStepId(raw: unknown, label: string, context: ParseContext): string {
  if (raw === undefined || raw === null) {
    let id: string;
    do { id = `step-${++context.nextId}`; } while (context.seenIds.has(id));
    context.seenIds.add(id);
    return id;
  }
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(raw)) {
    throw new RunbookError(`${label} id 无效。`);
  }
  if (context.seenIds.has(raw)) throw new RunbookError(`步骤 id 重复：${raw}。`);
  context.seenIds.add(raw);
  return raw;
}

function parseCommandStep(value: unknown, label: string, context: ParseContext, depth: number): RunbookCommandStep {
  if (!isPlainObject(value)) throw new RunbookError(`${label} 必须是对象。`);
  if (depth > RUNBOOK_MAX_DEPTH) throw new RunbookError(`runbook 嵌套层数超过 ${RUNBOOK_MAX_DEPTH}。`);
  if (++context.stepCount > RUNBOOK_MAX_STEPS) throw new RunbookError(`runbook 步骤数超过 ${RUNBOOK_MAX_STEPS}。`);
  for (const field of Object.keys(value)) {
    if (!['id', 'name', 'command', 'when', 'continueOnError'].includes(field)) {
      throw new RunbookError(`${label} 包含不支持的字段：${field}。`);
    }
  }
  const id = parseStepId(value.id, label, context);
  if (typeof value.command !== 'string' || !value.command.trim()) throw new RunbookError(`步骤 ${id} 缺少 command。`);
  if (value.command.includes('\0')) throw new RunbookError(`步骤 ${id} 的 command 包含非法字符。`);
  if (value.name !== undefined && value.name !== null && typeof value.name !== 'string') throw new RunbookError(`步骤 ${id} 的 name 必须是字符串。`);
  if (value.continueOnError !== undefined && typeof value.continueOnError !== 'boolean') throw new RunbookError(`步骤 ${id} 的 continueOnError 必须是布尔值。`);
  const when = parseCondition(value.when, `步骤 ${id}`);
  return {
    kind: 'command', id, command: value.command,
    ...(typeof value.name === 'string' && value.name.trim() ? { name: value.name.trim().slice(0, 120) } : {}),
    ...(when ? { when } : {}),
    ...(value.continueOnError === true ? { continueOnError: true } : {}),
  };
}

function parseStep(value: unknown, label: string, context: ParseContext, depth: number): RunbookStep {
  if (!isPlainObject(value)) throw new RunbookError(`${label} 必须是对象。`);
  if (value.kind === 'command' || value.command !== undefined) return parseCommandStep(value, label, context, depth);
  if (depth > RUNBOOK_MAX_DEPTH) throw new RunbookError(`runbook 嵌套层数超过 ${RUNBOOK_MAX_DEPTH}。`);
  const parallel = value.parallel !== undefined;
  const sequential = value.steps !== undefined;
  if (parallel === sequential) throw new RunbookError(`${label} 必须提供 steps 或 parallel 之一。`);
  for (const field of Object.keys(value)) {
    if (!['id', 'name', 'when', 'steps', 'parallel'].includes(field)) {
      throw new RunbookError(`${label} 包含不支持的字段：${field}。`);
    }
  }
  if (++context.stepCount > RUNBOOK_MAX_STEPS) throw new RunbookError(`runbook 步骤数超过 ${RUNBOOK_MAX_STEPS}。`);
  const id = parseStepId(value.id, label, context);
  if (value.name !== undefined && value.name !== null && typeof value.name !== 'string') throw new RunbookError(`步骤 ${id} 的 name 必须是字符串。`);
  const when = parseCondition(value.when, `步骤 ${id}`);
  const rawChildren = parallel ? value.parallel : value.steps;
  if (!Array.isArray(rawChildren) || rawChildren.length === 0) throw new RunbookError(`步骤 ${id} 的子步骤必须是非空数组。`);
  if (parallel) {
    const steps = rawChildren.map((child, index) => parseCommandStep(child, `步骤 ${id}.parallel[${index}]`, context, depth + 1));
    return {
      kind: 'parallel', id, steps,
      ...(typeof value.name === 'string' && value.name.trim() ? { name: value.name.trim().slice(0, 120) } : {}),
      ...(when ? { when } : {}),
    };
  }
  const steps = rawChildren.map((child, index) => parseStep(child, `步骤 ${id}.steps[${index}]`, context, depth + 1));
  return {
    kind: 'sequence', id, steps,
    ...(typeof value.name === 'string' && value.name.trim() ? { name: value.name.trim().slice(0, 120) } : {}),
    ...(when ? { when } : {}),
  };
}

/** 把 JSON 对象或 YAML/JSON 文本规范化为可执行的 runbook 定义。 */
export function parseRunbook(input: unknown): RunbookDef {
  let raw: unknown = input;
  if (typeof input === 'string') raw = parseRunbookText(input);
  if (!isPlainObject(raw)) throw new RunbookError('runbook 顶层必须是对象。');
  for (const field of Object.keys(raw)) {
    if (!['name', 'description', 'params', 'vars', 'steps'].includes(field)) {
      throw new RunbookError(`runbook 包含不支持的顶层字段：${field}。`);
    }
  }
  if (raw.name !== undefined && raw.name !== null && (typeof raw.name !== 'string' || raw.name.length > 80)) {
    throw new RunbookError('runbook name 必须是不超过 80 个字符的字符串。');
  }
  if (raw.description !== undefined && raw.description !== null && (typeof raw.description !== 'string' || raw.description.length > 512)) {
    throw new RunbookError('runbook description 必须是不超过 512 个字符的字符串。');
  }
  const params = parseParams(raw.params);
  const vars = parseVars(raw.vars);
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) throw new RunbookError('runbook 必须包含非空的 steps 数组。');
  const context: ParseContext = { nextId: 0, seenIds: new Set(), stepCount: 0 };
  const steps = raw.steps.map((step, index) => parseStep(step, `步骤 [${index}]`, context, 1));
  return {
    ...(typeof raw.name === 'string' && raw.name.trim() ? { name: raw.name.trim() } : {}),
    ...(typeof raw.description === 'string' && raw.description.trim() ? { description: raw.description.trim() } : {}),
    params,
    vars,
    steps,
  };
}

// ---------------------------------------------------------------------------
// 参数替换、条件与计划展开
// ---------------------------------------------------------------------------

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;

function normalizeParamValues(
  runbook: RunbookDef,
  provided: Record<string, string> | undefined,
  defaultsOnly = false,
): Record<string, string> {
  if (provided !== undefined && !isPlainObject(provided)) throw new RunbookError('params 必须是字符串键值对象。');
  const input = provided ?? {};
  const defined = new Set(runbook.params.map((param) => param.name));
  for (const key of Object.keys(input)) {
    if (!defined.has(key)) throw new RunbookError(`未定义的参数：${key}。`);
  }
  const values: Record<string, string> = {};
  for (const param of runbook.params) {
    const raw = Object.hasOwn(input, param.name) ? input[param.name] : param.defaultValue;
    if (raw !== undefined) {
      if (typeof raw !== 'string') throw new RunbookError(`参数 ${param.name} 的值必须是字符串。`);
      if (raw.includes('\0')) throw new RunbookError(`参数 ${param.name} 的值包含非法字符。`);
      if (new TextEncoder().encode(raw).length > RUNBOOK_MAX_PLACEHOLDER_VALUE_BYTES) {
        throw new RunbookError(`参数 ${param.name} 的值过长。`);
      }
      values[param.name] = raw;
    } else if (param.required && !defaultsOnly) {
      throw new RunbookError(`缺少必填参数：${param.name}。`);
    }
  }
  // 兼容：未在 params 中声明的默认值仍不允许，保持严格校验。
  return values;
}

function hostField(host: RunbookHostContext, field: string): string | undefined {
  switch (field) {
    case 'id': return host.id;
    case 'name': return host.name;
    case 'group': return host.group;
    case 'host': return host.host;
    case 'port': return String(host.port);
    case 'username': return host.username;
    case 'authMethod': return host.authMethod;
    case 'family': return host.family;
    case 'distribution': return host.distribution;
    case 'systemName': return host.systemName;
    case 'tags': return (host.tags ?? []).join(',');
    default: return undefined;
  }
}

function createResolver(
  runbook: RunbookDef,
  paramValues: Record<string, string>,
  host: RunbookHostContext,
): (text: string) => string {
  const resolvedVars = new Map<string, string>();
  const resolving = new Set<string>();
  const lookup = (key: string): string => {
    if (key.startsWith('host.')) {
      const field = key.slice(5);
      const value = hostField(host, field);
      if (value === undefined) throw new RunbookError(`未知的主机字段：{{${key}}}。`);
      return value;
    }
    if (key.startsWith('params.')) {
      const name = key.slice(7);
      if (!Object.hasOwn(paramValues, name)) throw new RunbookError(`未定义的参数占位符：{{${key}}}。`);
      return paramValues[name];
    }
    if (key.startsWith('vars.')) {
      const name = key.slice(5);
      if (!Object.hasOwn(runbook.vars, name)) throw new RunbookError(`未定义的变量占位符：{{${key}}}。`);
      return resolveVar(name);
    }
    if (Object.hasOwn(paramValues, key)) return paramValues[key];
    if (Object.hasOwn(runbook.vars, key)) return resolveVar(key);
    throw new RunbookError(`未定义的占位符：{{${key}}}。`);
  };
  const substitute = (text: string): string => text.replace(PLACEHOLDER, (_, key: string) => lookup(key));
  const resolveVar = (name: string): string => {
    const cached = resolvedVars.get(name);
    if (cached !== undefined) return cached;
    if (resolving.has(name)) throw new RunbookError(`变量循环引用：${name}。`);
    resolving.add(name);
    try {
      const value = substitute(runbook.vars[name]);
      if (new TextEncoder().encode(value).length > RUNBOOK_MAX_PLACEHOLDER_VALUE_BYTES) {
        throw new RunbookError(`变量 ${name} 的值过长。`);
      }
      resolvedVars.set(name, value);
      return value;
    } finally {
      resolving.delete(name);
    }
  };
  return substitute;
}

function matchesValues(values: string[] | undefined, candidates: Array<string | undefined>): boolean {
  if (!values || values.length === 0) return true;
  const normalized = candidates.filter((item): item is string => typeof item === 'string' && item.length > 0)
    .map((item) => item.toLowerCase());
  if (normalized.length === 0) return false;
  return values.some((value) => normalized.includes(value.toLowerCase()));
}

/** 条件匹配：不同字段之间 AND，同一字段的多个值之间 OR；大小写不敏感。 */
export function matchesRunbookCondition(condition: RunbookCondition | undefined, host: RunbookHostContext): boolean {
  if (!condition) return true;
  const tags = host.tags ?? [];
  if (!matchesValues(condition.tags, tags)) return false;
  if (!matchesValues(condition.hostType, [host.family, host.distribution, host.systemName])) return false;
  if (!matchesValues(condition.family, [host.family])) return false;
  if (!matchesValues(condition.distribution, [host.distribution])) return false;
  if (!matchesValues(condition.group, [host.group])) return false;
  if (!matchesValues(condition.name, [host.name])) return false;
  if (!matchesValues(condition.host, [host.host])) return false;
  if (!matchesValues(condition.id, [host.id])) return false;
  if (!matchesValues(condition.username, [host.username])) return false;
  return true;
}

/** 展开某个主机的执行计划；任何未定义占位符/缺参/超长命令都会抛出 RunbookError。 */
export function planRunbookForHost(
  runbook: RunbookDef,
  host: RunbookHostContext,
  params?: Record<string, string>,
): RunbookHostPlan {
  const paramValues = normalizeParamValues(runbook, params);
  const resolve = createResolver(runbook, paramValues, host);
  const skipped: BatchSkippedStep[] = [];
  const dangerous: DangerousCommandFinding[] = [];
  const steps: BatchExecPlanStep[] = [];

  const renderCommand = (step: RunbookCommandStep): BatchExecCommand => {
    let command: string;
    try { command = resolve(step.command); } catch (error) {
      throw new RunbookError(`步骤 ${step.id}：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!command.trim()) throw new RunbookError(`步骤 ${step.id} 的命令为空。`);
    if (command.includes('\0')) throw new RunbookError(`步骤 ${step.id} 的命令包含非法字符。`);
    if (new TextEncoder().encode(command).length > 4096) throw new RunbookError(`步骤 ${step.id} 的命令超过 4096 字节上限。`);
    const reasons = detectDangerousCommand(command);
    if (reasons.length) dangerous.push({ hostId: host.id, hostName: host.name, stepId: step.id, reasons });
    return {
      id: step.id,
      ...(step.name ? { name: step.name } : {}),
      command,
      dangerous: reasons.length > 0,
      ...(step.continueOnError ? { continueOnError: true } : {}),
    };
  };

  const visit = (step: RunbookStep): void => {
    if (step.when && !matchesRunbookCondition(step.when, host)) {
      skipped.push({ id: step.id, ...(step.name ? { name: step.name } : {}), reason: 'condition' });
      return;
    }
    if (step.kind === 'command') {
      steps.push({ kind: 'command', ...renderCommand(step) });
      return;
    }
    if (step.kind === 'sequence') {
      for (const child of step.steps) visit(child);
      return;
    }
    const commands: BatchExecCommand[] = [];
    for (const child of step.steps) {
      if (child.when && !matchesRunbookCondition(child.when, host)) {
        skipped.push({ id: child.id, ...(child.name ? { name: child.name } : {}), reason: 'condition' });
        continue;
      }
      commands.push(renderCommand(child));
    }
    if (commands.length === 0) {
      skipped.push({ id: step.id, ...(step.name ? { name: step.name } : {}), reason: 'all_children_skipped' });
      return;
    }
    steps.push({
      kind: 'parallel', id: step.id, ...(step.name ? { name: step.name } : {}), steps: commands,
    });
  };

  for (const step of runbook.steps) visit(step);
  return { steps, skipped, params: paramValues, dangerous };
}

/** 校验提供的参数是否满足 runbook 定义（不依赖具体主机）。 */
export function validateRunbookParams(runbook: RunbookDef, params?: Record<string, string>): Record<string, string> {
  return normalizeParamValues(runbook, params);
}

/** 内置单命令 runbook（用于 `POST /api/batch/exec` 的 command 字段）；允许使用请求中提供的参数名。 */
export function commandRunbook(command: string, paramNames: readonly string[] = []): RunbookDef {
  return parseRunbook({
    ...(paramNames.length ? { params: paramNames.map((name) => ({ name })) } : {}),
    steps: [{ id: 'command', command }],
  });
}

export function runbookHasDangerousCommand(runbook: RunbookDef): boolean {
  let found = false;
  const scan = (step: RunbookStep): void => {
    if (found) return;
    if (step.kind === 'command') { if (detectDangerousCommand(step.command).length) found = true; return; }
    if (step.kind === 'sequence') { step.steps.forEach(scan); return; }
    for (const child of step.steps) {
      if (detectDangerousCommand(child.command).length) { found = true; return; }
    }
  };
  runbook.steps.forEach(scan);
  return found;
}
