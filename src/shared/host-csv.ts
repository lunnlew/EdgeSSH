/**
 * 主机 CSV 批量导入的共享解析与格式规则。
 * 同时被 Worker（服务端权威校验）与浏览器导入向导（本地预览）引用，
 * 因此本模块必须保持纯函数、无运行时依赖、可被两个 bundle 直接打包。
 *
 * CSV 只含主机元数据（名称/地址/端口/用户/分组/标签），不含任何凭据；
 * 表头中出现凭据列（password/privateKey/…）会被整体拒绝，绝不写入。
 */

/** 必需列：缺少任一列时整个文件拒绝导入。 */
export const HOST_CSV_REQUIRED_FIELDS = ['name', 'host', 'port', 'username'] as const;

/** 单次导入数据行上限（账户配额 200 台，此处留出余量并防超大文件）。 */
export const HOST_CSV_MAX_ROWS = 500;

/** 表头列别名（大小写不敏感；中文别名供非技术用户使用）。使用 Map 避免原型链键被误识别。 */
const COLUMN_ALIASES = new Map<string, keyof HostCsvRow>([
  ['name', 'name'],
  ['hostname', 'name'],
  ['名称', 'name'],
  ['主机名', 'name'],
  ['host', 'host'],
  ['address', 'host'],
  ['ip', 'host'],
  ['地址', 'host'],
  ['主机', 'host'],
  ['主机地址', 'host'],
  ['port', 'port'],
  ['端口', 'port'],
  ['username', 'username'],
  ['user', 'username'],
  ['用户', 'username'],
  ['用户名', 'username'],
  ['group', 'group'],
  ['分组', 'group'],
  ['组', 'group'],
  ['tags', 'tags'],
  ['标签', 'tags'],
]);

/** 凭据相关列名：出现在表头即整体拒绝（防止误传密码/私钥被悄悄丢弃）。 */
const CREDENTIAL_COLUMNS = [
  'password', 'passwd', 'privatekey', 'private_key', 'key', 'keychain', 'keychainid',
  'keypassphrase', 'passphrase', 'certificate', 'secret', 'token', 'pem', 'openssh',
  '密码', '私钥', '口令', '证书', '密钥', '密钥链', '令牌',
];

export interface HostCsvRow {
  /** 数据行在文件中的物理行号（从 1 开始，表头为第 1 行）。 */
  line: number;
  name: string;
  host: string;
  port: string;
  username: string;
  group: string;
  tags: string;
}

export interface HostCsvError {
  line: number;
  reason: string;
}

export interface HostCsvParseResult {
  /** 表头级错误（缺少必需列 / 出现凭据列 / 无法识别）；非空时整份文件不可导入。 */
  headerErrors: string[];
  /** 单行结构错误（引号未闭合、列数超表头、缺少必需字段值、超出行数上限）。 */
  rowErrors: HostCsvError[];
  rows: HostCsvRow[];
}

/** 预览用表头提示文案。 */
export const HOST_CSV_HEADER_HINT = 'name,host,port,username,group,tags';

/**
 * 解析单行 CSV 字段：支持双引号包裹（内含逗号/引号）与 CRLF/换行归一化由调用方完成。
 * 返回 null 表示引号未闭合。
 */
function parseCsvFields(line: string): string[] | null {
  const fields: string[] = [];
  let field = '';
  let inQuotes = false;
  let index = 0;
  while (index < line.length) {
    const ch = line[index];
    if (inQuotes) {
      if (ch === '"') {
        if (line[index + 1] === '"') {
          field += '"';
          index += 2;
        } else {
          inQuotes = false;
          index += 1;
        }
      } else {
        field += ch;
        index += 1;
      }
      continue;
    }
    if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
        index += 1;
      } else {
        // 字段中部的孤立引号按字面处理，保持宽容。
        field += ch;
        index += 1;
      }
    } else if (ch === ',') {
      fields.push(field);
      field = '';
      index += 1;
    } else {
      field += ch;
      index += 1;
    }
  }
  if (inQuotes) return null;
  fields.push(field);
  return fields;
}

/** 主机身份键（与前端 hostIdentityKey 语义一致：用户名区分大小写、主机域名不区分）。 */
export function hostCsvIdentityKey(host: string, port: string, username: string): string {
  return `${username.trim()}@${host.trim().toLowerCase()}:${port.trim()}`;
}

/**
 * 解析主机 CSV 文本：
 * - 首行必须是表头，必需列缺失、出现凭据列或整行无法识别时返回 headerErrors；
 * - 数据行按行给出结构错误（引号未闭合、列数超表头、缺少必需字段值）；
 * - 字段值校验（端口范围、标签格式、重复）由调用方（服务端权威）完成。
 */
export function parseHostCsv(text: string): HostCsvParseResult {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  let headerIndex = -1;
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].trim()) {
      headerIndex = index;
      break;
    }
  }
  if (headerIndex === -1) return { headerErrors: ['文件为空，缺少表头。'], rowErrors: [], rows: [] };

  const headerFields = parseCsvFields(lines[headerIndex]!);
  if (headerFields === null) return { headerErrors: ['表头引号未闭合，无法解析。'], rowErrors: [], rows: [] };

  const headerErrors: string[] = [];
  const columns: Partial<Record<keyof HostCsvRow, number>> = {};
  const credentialColumns: string[] = [];
  const recognized = new Set<string>();
  for (let index = 0; index < headerFields.length; index++) {
    const raw = headerFields[index]!.trim();
    const name = raw.toLowerCase();
    if (!name) continue;
    if (CREDENTIAL_COLUMNS.includes(name)) {
      credentialColumns.push(raw);
      continue;
    }
    const field = COLUMN_ALIASES.get(name);
    if (field && columns[field] === undefined) {
      columns[field] = index;
      recognized.add(field);
    }
  }
  if (credentialColumns.length > 0) {
    headerErrors.push(`不允许包含凭据列：${credentialColumns.join('、')}。`);
  }
  const missing = HOST_CSV_REQUIRED_FIELDS.filter((field) => !recognized.has(field));
  if (missing.length > 0) {
    headerErrors.push(`缺少必需列：${missing.join('、')}。`);
  }
  if (recognized.size === 0) {
    headerErrors.push('没有识别到任何必需列（name、host、port、username）。');
  }
  if (headerErrors.length > 0) return { headerErrors, rowErrors: [], rows: [] };

  const rowErrors: HostCsvError[] = [];
  const rows: HostCsvRow[] = [];
  for (let lineIndex = headerIndex + 1; lineIndex < lines.length; lineIndex++) {
    const raw = lines[lineIndex]!;
    if (!raw.trim()) continue;
    const line = lineIndex + 1;
    if (rows.length + rowErrors.length >= HOST_CSV_MAX_ROWS) {
      rowErrors.push({ line, reason: `单次导入最多 ${HOST_CSV_MAX_ROWS} 行，其余行未处理。` });
      continue;
    }
    const fields = parseCsvFields(raw);
    if (fields === null) {
      rowErrors.push({ line, reason: '该行引号未闭合，无法解析。' });
      continue;
    }
    if (fields.length > headerFields.length) {
      rowErrors.push({ line, reason: `该行列数（${fields.length}）超过表头列数（${headerFields.length}）。` });
      continue;
    }
    const value = (field: keyof HostCsvRow): string => {
      const position = columns[field];
      return position !== undefined && position < fields.length ? fields[position]!.trim() : '';
    };
    const row: HostCsvRow = {
      line,
      name: value('name'),
      host: value('host'),
      port: value('port'),
      username: value('username'),
      group: value('group'),
      tags: value('tags'),
    };
    const missingField = HOST_CSV_REQUIRED_FIELDS.find((field) => !row[field]);
    if (missingField) {
      rowErrors.push({ line, reason: `缺少必需字段值：${missingField}。` });
      continue;
    }
    rows.push(row);
  }
  return { headerErrors, rowErrors, rows };
}
