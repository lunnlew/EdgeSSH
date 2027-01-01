import { bilingual } from '../../shared/i18n.ts';
/**
 * 浏览器本地解析 OpenSSH 客户端配置（~/.ssh/config）中的连接元数据。
 * 只读取 Host/HostName/User/Port/ProxyJump/IdentityFile；不读取私钥或证书内容，不发起网络请求。
 */
export const MAX_SSH_CONFIG_BYTES = 256 * 1024;
export const MAX_SSH_CONFIG_HOSTS = 200;
export const MAX_SSH_CONFIG_JUMP_HOPS = 4;

export interface SshConfigJumpHost {
  host: string;
  port: number;
  username?: string;
}

export interface SshConfigHost {
  alias: string;
  host: string;
  port: number;
  username?: string;
  identityFile?: string;
  jumps: SshConfigJumpHost[];
  warnings: string[];
}

export interface ParsedSshConfig {
  hosts: SshConfigHost[];
  warnings: string[];
}

interface OptionBlock {
  patterns: string[];
  options: Map<string, string>;
}

interface LineOption {
  keyword: string;
  args: string[];
  line: number;
}

function clip(value: string): string {
  return value.length > 80 ? `${value.slice(0, 77)}...` : value;
}

/** 按 ssh_config 的空白分隔与单/双引号规则拆分行；行首或空白后的 # 之后为注释。 */
function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (char === '\\' && quote === '"' && index + 1 < line.length) {
        current += line[++index];
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      inToken = true;
    } else if (char === '#' && !inToken) {
      break;
    } else if (/\s/.test(char)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
    } else if (char === '\\' && index + 1 < line.length) {
      current += line[++index];
      inToken = true;
    } else {
      current += char;
      inToken = true;
    }
  }
  if (quote) return [];
  if (inToken) tokens.push(current);
  return tokens;
}

function parseLine(raw: string, line: number): LineOption | undefined {
  const tokens = tokenize(raw);
  if (!tokens.length) return undefined;
  let keyword = tokens[0];
  let args = tokens.slice(1);
  const equal = keyword.indexOf('=');
  if (equal > 0) {
    const value = keyword.slice(equal + 1);
    keyword = keyword.slice(0, equal);
    args = value ? [value, ...args] : args;
  }
  if (!keyword) return undefined;
  return { keyword: keyword.toLowerCase(), args, line };
}

function parsePort(value: string | undefined): number | undefined {
  if (!value || !/^\d{1,5}$/.test(value)) return undefined;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : undefined;
}

function globMatches(value: string, pattern: string): boolean {
  const escaped = pattern.toLowerCase().replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

function isConcreteAlias(pattern: string): boolean {
  return pattern.length > 0 && !pattern.startsWith('!') && !/[*?[\]{}]/.test(pattern);
}

function matchesHostPatterns(alias: string, patterns: string[]): boolean {
  const negatives = patterns.filter((pattern) => pattern.startsWith('!')).map((pattern) => pattern.slice(1));
  const positives = patterns.filter((pattern) => !pattern.startsWith('!'));
  if (!positives.some((pattern) => globMatches(alias, pattern))) return false;
  return !negatives.some((pattern) => globMatches(alias, pattern));
}

interface ParsedProxyTarget {
  host: string;
  port?: number;
  username?: string;
}

function parseProxyTarget(token: string): ParsedProxyTarget | undefined {
  let rest = token.trim();
  if (!rest) return undefined;
  let username: string | undefined;
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    username = rest.slice(0, at) || undefined;
    rest = rest.slice(at + 1);
  }
  let host = rest;
  let portText: string | undefined;
  if (rest.startsWith('[')) {
    const end = rest.indexOf(']');
    if (end < 0) return undefined;
    host = rest.slice(1, end);
    const suffix = rest.slice(end + 1);
    if (suffix) {
      if (!suffix.startsWith(':')) return undefined;
      portText = suffix.slice(1);
    }
  } else {
    const first = rest.indexOf(':');
    const last = rest.lastIndexOf(':');
    if (first >= 0 && first === last) {
      host = rest.slice(0, first);
      portText = rest.slice(first + 1);
    }
  }
  if (!host) return undefined;
  if (portText !== undefined && portText !== '') {
    const port = parsePort(portText);
    if (port === undefined) return undefined;
    return { host, port, username };
  }
  return { host, username };
}

export function parseSshConfig(source: string): ParsedSshConfig {
  const warnings: string[] = [];
  if (source.length > MAX_SSH_CONFIG_BYTES) {
    return { hosts: [], warnings: [bilingual(`SSH 配置超过 ${MAX_SSH_CONFIG_BYTES / 1024} KiB，未解析。`, `The SSH config exceeds ${MAX_SSH_CONFIG_BYTES / 1024} KiB and was not parsed.`)] };
  }
  const globalBlock: OptionBlock = { patterns: [], options: new Map() };
  const blocks: OptionBlock[] = [];
  let current = globalBlock;
  let ignored = false;
  let warnedMatch = false;
  const warnedDirectives = new Set<string>();
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const option = parseLine(lines[index], index + 1);
    if (!option) continue;
    if (option.keyword === 'host') {
      if (!option.args.length) {
        warnings.push(bilingual(`第 ${option.line} 行 Host 缺少模式，已跳过该块。`, `Host on line ${option.line} has no pattern; the block was skipped.`));
        ignored = true;
        continue;
      }
      current = { patterns: option.args, options: new Map() };
      blocks.push(current);
      ignored = false;
      continue;
    }
    if (option.keyword === 'match') {
      ignored = true;
      if (!warnedMatch) {
        warnings.push(bilingual(`已忽略 Match 条件块（第 ${option.line} 行起）；请将需要导入的主机改写为 Host 块。`, `Ignored a Match block starting at line ${option.line}; rewrite hosts you want to import as Host blocks.`));
        warnedMatch = true;
      }
      continue;
    }
    if (ignored) continue;
    if (option.keyword === 'include' || option.keyword === 'proxycommand') {
      if (!warnedDirectives.has(option.keyword)) {
        warnedDirectives.add(option.keyword);
        warnings.push(option.keyword === 'include'
          ? bilingual('已忽略 Include 指令；请先把被包含文件的内容合并到配置文本再解析。', "Ignored the Include directive; merge the included files into the config text before parsing.")
          : bilingual('已忽略 ProxyCommand；如需经跳板机连接，请改用 ProxyJump 或手动配置跳板机链。', "Ignored ProxyCommand; use ProxyJump or configure the jump host chain manually to connect through a bastion."));
      }
      continue;
    }
    const value = option.args[0] ?? '';
    if (option.keyword === 'port') {
      if (parsePort(value.trim()) === undefined) {
        warnings.push(bilingual(`第 ${option.line} 行端口无效（${clip(value.trim())}），已忽略。`, `Invalid port on line ${option.line} (${clip(value.trim())}), ignored.`));
        continue;
      }
    }
    if (!option.args.length || current.options.has(option.keyword)) continue;
    current.options.set(option.keyword, value);
  }

  const aliases: string[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    for (const pattern of block.patterns) {
      if (!isConcreteAlias(pattern)) continue;
      const key = pattern.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      aliases.push(pattern);
    }
  }
  if (!aliases.length) {
    warnings.push(bilingual('未找到可导入的具体 Host 别名（`Host *` 等通配模式不会生成主机）。', "No concrete Host aliases found (wildcard patterns such as `Host *` do not create hosts)."));
    return { hosts: [], warnings };
  }
  const limited = aliases.slice(0, MAX_SSH_CONFIG_HOSTS);
  if (aliases.length > limited.length) {
    warnings.push(bilingual(`配置包含 ${aliases.length} 个主机，仅显示前 ${MAX_SSH_CONFIG_HOSTS} 个。`, `The config contains ${aliases.length} hosts; only the first ${MAX_SSH_CONFIG_HOSTS} are shown.`));
  }

  const resolvedOptions = (alias: string): Map<string, string> => {
    const resolved = new Map(globalBlock.options);
    for (const block of blocks) {
      if (!matchesHostPatterns(alias, block.patterns)) continue;
      for (const [keyword, value] of block.options) {
        if (!resolved.has(keyword)) resolved.set(keyword, value);
      }
    }
    return resolved;
  };

  const aliasMap = new Map(aliases.map((alias) => [alias.toLowerCase(), alias]));
  const hostDetails = new Map<string, { host: string; port: number; username?: string; identityFile?: string }>();
  for (const alias of aliases) {
    const options = resolvedOptions(alias);
    const portText = options.get('port')?.trim();
    const parsedPort = parsePort(portText);
    hostDetails.set(alias.toLowerCase(), {
      host: options.get('hostname')?.trim() || alias,
      port: parsedPort ?? 22,
      username: options.get('user')?.trim() || undefined,
      identityFile: options.get('identityfile')?.trim() || undefined,
    });
  }

  const resolveJumps = (alias: string, options: Map<string, string>, hostWarnings: string[]): SshConfigJumpHost[] => {
    const raw = options.get('proxyjump')?.trim();
    if (!raw || raw.toLowerCase() === 'none') return [];
    const tokens = raw.split(',').map((token) => token.trim()).filter(Boolean);
    if (tokens.length > MAX_SSH_CONFIG_JUMP_HOPS) {
      hostWarnings.push(bilingual(`ProxyJump 超过 ${MAX_SSH_CONFIG_JUMP_HOPS} 跳，无法导入跳板机链，已保留目标主机直连配置。`, `ProxyJump exceeds ${MAX_SSH_CONFIG_JUMP_HOPS} hops; the jump chain was not imported and a direct target host config was kept.`));
      return [];
    }
    const jumps: SshConfigJumpHost[] = [];
    for (const token of tokens) {
      if (token.toLowerCase() === 'none') return [];
      const target = parseProxyTarget(token);
      if (!target) {
        hostWarnings.push(bilingual(`无法解析 ProxyJump 目标（${clip(token)}），已跳过整条跳板机链。`, `Could not parse the ProxyJump target (${clip(token)}); the whole jump chain was skipped.`));
        return [];
      }
      const referenced = aliasMap.get(target.host.toLowerCase());
      if (referenced && referenced.toLowerCase() !== alias.toLowerCase()) {
        const detail = hostDetails.get(referenced.toLowerCase())!;
        jumps.push({
          host: detail.host,
          port: target.port ?? detail.port,
          username: target.username ?? detail.username,
        });
      } else {
        if (referenced) {
          hostWarnings.push(bilingual('ProxyJump 不能引用目标主机自身，已跳过整条跳板机链。', "ProxyJump cannot reference the target host itself; the whole jump chain was skipped."));
          return [];
        }
        jumps.push({ host: target.host, port: target.port ?? 22, username: target.username });
      }
    }
    if (jumps.length) {
      hostWarnings.push(bilingual('已导入 ProxyJump 跳板机链；每一跳仍需补充认证凭据，并确认首跳公网、后续跳内网约束。', "Imported the ProxyJump chain; each hop still needs credentials, and the first hop must be public while later hops must be internal."));
    }
    return jumps;
  };

  const hosts: SshConfigHost[] = limited.map((alias) => {
    const options = resolvedOptions(alias);
    const detail = hostDetails.get(alias.toLowerCase())!;
    const hostWarnings: string[] = [];
    const jumps = resolveJumps(alias, options, hostWarnings);
    if (!detail.username) hostWarnings.push(bilingual('未指定 User，请在保存前填写 SSH 用户名。', "No User specified; enter an SSH username before saving."));
    if (detail.identityFile) {
      hostWarnings.push(bilingual(`IdentityFile ${clip(detail.identityFile)} 仅作为提示；浏览器无法读取本机私钥，请在保存前上传或填写私钥。`, `IdentityFile ${clip(detail.identityFile)} is shown as a hint only; browsers cannot read local private keys, so upload or paste the key before saving.`));
    }

    return {
      alias,
      host: detail.host,
      port: detail.port,
      ...(detail.username ? { username: detail.username } : {}),
      ...(detail.identityFile ? { identityFile: detail.identityFile } : {}),
      jumps,
      warnings: hostWarnings,
    };
  });

  return { hosts, warnings };
}
