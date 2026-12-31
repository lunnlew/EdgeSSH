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
 * ===== 导出（与导入互逆）=====
 * 导出只含主机元数据（名称/地址/端口/用户/分组/标签），与导入 CSV 的列别名/转义规则互逆；
 * SSH config 导出只含连接元数据（Host/HostName/Port/User/ProxyJump），明确不含凭据与 IdentityFile。
 * 本模块保持纯函数、无运行时依赖，可被 Worker 与浏览器 bundle 直接打包。
 */

/** 导出 CSV 表头（与导入表头的必需/可选列一致，可被 parseHostCsv 直接识别）。 */
export const HOST_CSV_EXPORT_COLUMNS = ['name', 'host', 'port', 'username', 'group', 'tags'] as const;

/** 导出 CSV 的一行（与 HostCsvRow 对应，tags 为数组）。 */
export interface HostCsvExportRow {
  name: string;
  host: string;
  port: number | string;
  username: string;
  group?: string;
  tags?: readonly string[];
}

/** SSH config 导出的一行跳板机（顺序即连接顺序：第一跳公网，后续私网）。 */
export interface HostSshConfigJumpRow {
  host: string;
  port: number;
  username: string;
  jump?: HostSshConfigJumpRow;
}

/** SSH config 导出的一行主机（jump 链可选，最多 4 跳）。 */
export interface HostSshConfigExportRow {
  name: string;
  host: string;
  port: number;
  username: string;
  jump?: HostSshConfigJumpRow;
}

/**
 * 导出序列化失败：某个字段无法被 C9 导入解析器 / ssh_config 原样还原时抛出，
 * 调用方应中止导出并给出明确错误，而不是静默改写数据。
 */
export class HostExportSerializeError extends Error {}

/** 导入解析器是逐行的，字段内换行必然破坏回环；CSV 各字段在导入时会被 trim，首尾空白同样无法还原。 */
function assertCsvValueRoundTrippable(value: string, field: string, label: string): void {
  if (/[\r\n]/.test(value)) {
    throw new HostExportSerializeError(`主机「${label}」的 ${field} 包含换行，导入解析器按行读取无法还原，请修改后重试。`);
  }
  if (value !== value.trim()) {
    throw new HostExportSerializeError(`主机「${label}」的 ${field} 首尾包含空白，导入时会先裁剪，无法原样还原，请修改后重试。`);
  }
}

/** CSV 字段转义（RFC 4180）：含逗号/引号/换行的值用双引号包裹并把引号加倍；不做公式注入转义（保证与导入互逆）。 */
function csvExportField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/**
 * 序列化主机 CSV：表头 + 数据行，CRLF 换行（与 auditCsv 一致），以换行结尾。
 * 与 parseHostCsv 的列别名与转义规则互逆：导出的文件可直接再次导入且字段完全一致。
 */
export function serializeHostCsv(rows: readonly HostCsvExportRow[]): string {
  const lines = [HOST_CSV_EXPORT_COLUMNS.join(',')];
  for (const row of rows) {
    const label = row.name || row.host || '(未命名主机)';
    assertCsvValueRoundTrippable(row.name, '名称', label);
    assertCsvValueRoundTrippable(row.host, '地址', label);
    assertCsvValueRoundTrippable(row.username, '用户名', label);
    const port = String(row.port);
    if (!/^\d+$/.test(port)) throw new HostExportSerializeError(`主机「${label}」的端口无效，无法导出。`);
    const group = row.group ?? '';
    assertCsvValueRoundTrippable(group, '分组', label);
    const tags = (row.tags ?? []).filter((tag) => tag !== '');
    for (const tag of tags) {
      // 标签以逗号分隔，含逗号的标签导入时会被拆成多个，无法还原。
      if (tag.includes(',') || /[\r\n]/.test(tag)) {
        throw new HostExportSerializeError(`主机「${label}」的标签「${tag}」包含逗号或换行，CSV 无法表达，请修改后重试。`);
      }
      if (tag !== tag.trim()) {
        throw new HostExportSerializeError(`主机「${label}」的标签「${tag}」首尾包含空白，导入时会先裁剪，请修改后重试。`);
      }
    }
    lines.push([
      csvExportField(row.name),
      csvExportField(row.host),
      csvExportField(port),
      csvExportField(row.username),
      csvExportField(group),
      csvExportField(tags.join(',')),
    ].join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** SSH config Host 别名：不能含空白、引号、注释符、通配符与逗号，统一替换为连字符并收紧。 */
const SSH_ALIAS_UNSAFE = /[\u0000-\u0020\u007f"'#\\*?!,=]/g;

function sshConfigAlias(name: string, fallbackHost: string): string {
  const clean = (value: string): string => value
    .replace(SSH_ALIAS_UNSAFE, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return clean(name) || clean(fallbackHost) || 'host';
}

/** ssh_config 单值指令：含空白/引号/反斜杠或以 # 开头的值用双引号包裹并按 OpenSSH 规则转义。 */
function sshConfigValue(value: string): string {
  if (/^#/.test(value) || /[\s"'\\]/.test(value)) {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return value;
}

/** ProxyJump 单跳 token：user@host:port；IPv6 地址加方括号。含特殊字符的用户名无法在 ProxyJump 中表达，直接失败。 */
function sshConfigJumpToken(hop: HostSshConfigJumpRow, label: string, index: number): string {
  if (/[\s"'\\@,:]/.test(hop.username)) {
    throw new HostExportSerializeError(`主机「${label}」第 ${index + 1} 跳跳板机用户名含空格或特殊字符，SSH config 无法表达，请修改后重试。`);
  }
  if (/[\s"'\\@,]/.test(hop.host)) {
    throw new HostExportSerializeError(`主机「${label}」第 ${index + 1} 跳跳板机地址含特殊字符，SSH config 无法表达，请修改后重试。`);
  }
  if (!Number.isInteger(hop.port) || hop.port < 1 || hop.port > 65535) {
    throw new HostExportSerializeError(`主机「${label}」第 ${index + 1} 跳跳板机端口无效，无法导出。`);
  }
  const host = hop.host.includes(':') ? `[${hop.host}]` : hop.host;
  return `${hop.username}@${host}:${hop.port}`;
}

/** 收集跳板机链 token（按连接顺序展开：第一跳公网，后续私网）；最多 4 跳，防御循环引用。 */
function sshConfigProxyJump(row: HostSshConfigExportRow): string | null {
  const tokens: string[] = [];
  let hop = row.jump;
  let depth = 0;
  while (hop && depth < 8) {
    tokens.push(sshConfigJumpToken(hop, row.name || row.host, depth));
    hop = hop.jump;
    depth += 1;
  }
  return tokens.length ? tokens.join(',') : null;
}

/** 序列化 SSH config：每个主机一个 Host 块（HostName/Port/User，跳板机链展开为 ProxyJump）。
 *  明确不含凭据、证书、指纹与 IdentityFile；名称无法用作别名的会生成安全别名并在注释中保留原名。 */
export function serializeSshConfig(hosts: readonly HostSshConfigExportRow[]): string {
  const lines: string[] = [
    '# EdgeSSH 主机库导出 · 仅含连接元数据（HostName/Port/User/ProxyJump）',
    '# 不含密码、私钥、口令、SSH 证书、主机指纹与 IdentityFile；如需凭据请使用备份功能或现场输入。',
  ];
  const usedAliases = new Set<string>();
  for (const row of hosts) {
    if (!Number.isInteger(row.port) || row.port < 1 || row.port > 65535) {
      throw new HostExportSerializeError(`主机「${row.name || row.host}」的端口无效，无法导出。`);
    }
    const baseAlias = sshConfigAlias(row.name, row.host);
    // 别名冲突（含大小写不敏感与规范化后同名）时追加 -2、-3… 后缀，并登记实际使用的别名，
    // 避免后续重名主机再次分配到同一 Host 别名。
    let alias = baseAlias;
    let suffix = 2;
    while (usedAliases.has(alias.toLowerCase())) {
      alias = `${baseAlias}-${suffix}`;
      suffix += 1;
    }
    usedAliases.add(alias.toLowerCase());
    lines.push('');
    lines.push(`Host ${alias}`);
    if (alias !== row.name) {
      // 别名与原名称不同（名称含空格等无法作别名的字符）时，用注释保留原名，便于找回。
      lines.push(`  # 名称：${row.name.replace(/[\r\n]+/g, ' ')}`);
    }
    lines.push(`  HostName ${sshConfigValue(row.host)}`);
    lines.push(`  Port ${row.port}`);
    lines.push(`  User ${sshConfigValue(row.username)}`);
    const proxyJump = sshConfigProxyJump(row);
    if (proxyJump) lines.push(`  ProxyJump ${proxyJump}`);
  }
  return `${lines.join('\n')}\n`;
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
