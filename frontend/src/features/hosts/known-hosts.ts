/**
 * 浏览器本地解析、匹配与导出 OpenSSH known_hosts（~/.ssh/known_hosts）。
 * 纯函数模块：不发起网络请求，不读取私钥；文件内容只在本地处理。
 *
 * 支持：
 *   host[,host...] keytype base64 [comment]
 *   [host]:port（非默认端口）
 *   wildcard 通配（*、?）与 ! 取反，以及 @cert-authority 行的主机模式
 *   |1|salt|hash 哈希主机行：仅按调用方提供的已保存主机名做 HMAC-SHA1 匹配
 *   @cert-authority 主机 CA 公钥行
 * 明确忽略并提示：@revoked 行，以及不受支持的密钥类型（如 ssh-dss / 安全密钥）。
 */
export const MAX_KNOWN_HOSTS_BYTES = 256 * 1024;
export const MAX_KNOWN_HOSTS_ENTRIES = 1000;
export const MAX_KNOWN_HOSTS_WARNINGS = 100;

export const SUPPORTED_KNOWN_HOST_KEY_TYPES = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'ssh-rsa',
] as const;

const SUPPORTED_KEY_TYPES = new Set<string>(SUPPORTED_KNOWN_HOST_KEY_TYPES);

export interface KnownHostTarget {
  host: string;
  port: number;
}

export interface KnownHostPattern {
  host: string;
  port: number;
  isWildcard: boolean;
  negated: boolean;
}

export type KnownHostsWarningCode =
  | 'too-large'
  | 'too-many-entries'
  | 'warnings-truncated'
  | 'malformed-line'
  | 'unsupported-marker'
  | 'revoked-unsupported'
  | 'unsupported-key-type'
  | 'invalid-key-data'
  | 'hashed-unresolved'
  | 'invalid-host-pattern';

export interface KnownHostsWarning {
  code: KnownHostsWarningCode;
  line?: number;
  detail?: string;
}

export interface KnownHostsEntry {
  line: number;
  marker: 'host' | 'cert-authority';
  patterns: KnownHostPattern[];
  hashed: boolean;
  resolvedTargets: KnownHostTarget[];
  keyType: string;
  /** 规范单行公钥（`<keyType> <base64>`，不含注释） */
  publicKey: string;
  /** SHA256:base64，与仓库 SSH 客户端主机指纹格式一致 */
  fingerprint: string;
  comment?: string;
}

export interface ParsedKnownHosts {
  entries: KnownHostsEntry[];
  warnings: KnownHostsWarning[];
  hostEntries: number;
  caEntries: number;
  hashedEntries: number;
  skippedLines: number;
}

export interface ParsedKnownHostPublicKeyLine {
  keyType: string;
  keyData: string;
  blob: Uint8Array;
  publicKey: string;
}

export function isSupportedKnownHostKeyType(keyType: string): boolean {
  return SUPPORTED_KEY_TYPES.has(keyType);
}

function decodeBase64(value: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error('Invalid base64');
  if (value.includes('=') && value.length % 4 !== 0) throw new Error('Invalid base64 padding');
  const remainder = value.length % 4;
  if (remainder === 1) throw new Error('Invalid base64 length');
  const padded = value + '='.repeat((4 - remainder) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function encodeBase64NoPadding(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=+$/, '');
}

function readEmbeddedKeyType(blob: Uint8Array): string | undefined {
  if (blob.length < 8) return undefined;
  const length = ((blob[0] << 24) | (blob[1] << 16) | (blob[2] << 8) | blob[3]) >>> 0;
  if (length === 0 || length > 128 || length + 4 >= blob.length) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(blob.subarray(4, 4 + length));
  } catch {
    return undefined;
  }
}

/** 校验单行 OpenSSH 公钥（主机公钥或 CA 公钥），失败返回 null。 */
export function parseKnownHostPublicKeyLine(value: string): ParsedKnownHostPublicKeyLine | null {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;
  const match = /^(\S+)[ \t]+(\S+)(?:[ \t]+.*)?$/.exec(trimmed);
  if (!match) return null;
  const [, keyType, keyData] = match;
  if (!isSupportedKnownHostKeyType(keyType)) return null;
  try {
    const blob = decodeBase64(keyData);
    if (readEmbeddedKeyType(blob) !== keyType) return null;
    return { keyType, keyData, blob, publicKey: `${keyType} ${keyData}` };
  } catch {
    return null;
  }
}

/** 计算 SSH 公钥 blob 的 SHA256 指纹（`SHA256:<base64 无填充>`）。 */
export async function fingerprintFromKeyBlob(blob: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(blob)));
  return `SHA256:${encodeBase64NoPadding(digest)}`;
}

/** 从单行 OpenSSH 公钥计算 SHA256 指纹；格式无效时返回 null。 */
export async function fingerprintFromPublicKeyLine(value: string): Promise<string | null> {
  const parsed = parseKnownHostPublicKeyLine(value);
  if (!parsed) return null;
  return await fingerprintFromKeyBlob(parsed.blob);
}

/** known_hosts 主机字段：默认端口省略端口，非默认端口写成 `[host]:port`。 */
export function formatKnownHostsTarget(host: string, port: number): string {
  const clean = host.trim().replace(/^\[|\]$/g, '');
  return port === 22 ? clean : `[${clean}]:${port}`;
}

function parseHostPatterns(field: string): KnownHostPattern[] | null {
  const tokens = field.split(',');
  if (!tokens.length) return null;
  const patterns: KnownHostPattern[] = [];
  for (const rawToken of tokens) {
    if (!rawToken) return null;
    let token = rawToken;
    let negated = false;
    if (token.startsWith('!')) {
      negated = true;
      token = token.slice(1);
    }
    if (!token) return null;
    let host = token;
    let port = 22;
    if (token.startsWith('[')) {
      const end = token.indexOf(']');
      if (end <= 1) return null;
      host = token.slice(1, end);
      const suffix = token.slice(end + 1);
      if (!suffix.startsWith(':')) return null;
      const portText = suffix.slice(1);
      if (!/^\d{1,5}$/.test(portText)) return null;
      port = Number(portText);
      if (port < 1 || port > 65535) return null;
    }
    if (!host || host.length > 255 || /[\s,[\]]/.test(host)) return null;
    patterns.push({ host: host.toLowerCase(), port, isWildcard: /[*?]/.test(host), negated });
  }
  return patterns;
}

function globMatches(value: string, pattern: string): boolean {
  let expression = '^';
  for (const char of pattern) {
    if (char === '*') expression += '.*';
    else if (char === '?') expression += '.';
    else if (/[\\^$.*+?()[\]{}|]/.test(char)) expression += `\\${char}`;
    else expression += char;
  }
  expression += '$';
  return new RegExp(expression).test(value);
}

export function knownHostEntryMatchesTarget(entry: KnownHostsEntry, target: KnownHostTarget): boolean {
  const host = target.host.toLowerCase();
  const matches = (pattern: KnownHostPattern): boolean => pattern.port === target.port && globMatches(host, pattern.host);
  const positives = entry.patterns.filter((pattern) => !pattern.negated);
  const negatives = entry.patterns.filter((pattern) => pattern.negated);
  return positives.some(matches) && !negatives.some(matches);
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

async function hmacSha1(salt: Uint8Array, token: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new Uint8Array(salt), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(token)));
}

function uniqueTargets(targets: readonly KnownHostTarget[]): KnownHostTarget[] {
  const seen = new Set<string>();
  const result: KnownHostTarget[] = [];
  for (const target of targets) {
    const host = target.host.trim();
    if (!host || !Number.isInteger(target.port) || target.port < 1 || target.port > 65535) continue;
    const key = `${host.toLowerCase()}:${target.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ host, port: target.port });
  }
  return result;
}

async function resolveHashedTargets(
  salt: Uint8Array,
  expected: Uint8Array,
  candidates: readonly KnownHostTarget[],
): Promise<KnownHostTarget[]> {
  const resolved: KnownHostTarget[] = [];
  for (const candidate of candidates) {
    const formatted = formatKnownHostsTarget(candidate.host, candidate.port);
    const tokens = new Set([formatted.toLowerCase(), formatted]);
    let matched = false;
    for (const token of tokens) {
      if (bytesEqual(await hmacSha1(salt, token), expected)) {
        matched = true;
        break;
      }
    }
    if (matched) resolved.push({ host: candidate.host, port: candidate.port });
  }
  return resolved;
}

export async function parseKnownHosts(
  source: string,
  options: { knownHosts?: readonly KnownHostTarget[] } = {},
): Promise<ParsedKnownHosts> {
  const warnings: KnownHostsWarning[] = [];
  const result: ParsedKnownHosts = { entries: [], warnings, hostEntries: 0, caEntries: 0, hashedEntries: 0, skippedLines: 0 };
  // 哈希主机行（|1|salt|hash）只在提供已知候选主机时通过 HMAC-SHA1 匹配。
  if (new TextEncoder().encode(source).length > MAX_KNOWN_HOSTS_BYTES) {
    warnings.push({ code: 'too-large' });
    return result;
  }
  const candidates = uniqueTargets(options.knownHosts ?? []);
  let warningsTruncated = false;
  const warn = (code: KnownHostsWarningCode, line?: number, detail?: string): void => {
    if (warnings.length >= MAX_KNOWN_HOSTS_WARNINGS) {
      if (!warningsTruncated) {
        warningsTruncated = true;
        warnings.push({ code: 'warnings-truncated' });
      }
      return;
    }
    warnings.push({ code, ...(line !== undefined ? { line } : {}), ...(detail ? { detail } : {}) });
  };

  const lines = source.split(/\r\n|\r|\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = index + 1;
    const raw = lines[index].trim();
    if (!raw || raw.startsWith('#')) continue;
    if (result.entries.length >= MAX_KNOWN_HOSTS_ENTRIES) {
      warn('too-many-entries', line);
      break;
    }
    const tokens = raw.split(/\s+/);
    let marker: 'host' | 'cert-authority' = 'host';
    let offset = 0;
    if (tokens[0].startsWith('@')) {
      if (tokens[0] === '@cert-authority') {
        marker = 'cert-authority';
      } else if (tokens[0] === '@revoked') {
        warn('revoked-unsupported', line);
        result.skippedLines++;
        continue;
      } else {
        warn('unsupported-marker', line, tokens[0]);
        result.skippedLines++;
        continue;
      }
      offset = 1;
    }
    const hostField = tokens[offset];
    const keyType = tokens[offset + 1];
    const keyData = tokens[offset + 2];
    if (!hostField || !keyType || !keyData) {
      warn('malformed-line', line);
      result.skippedLines++;
      continue;
    }
    if (!isSupportedKnownHostKeyType(keyType)) {
      warn('unsupported-key-type', line, keyType);
      result.skippedLines++;
      continue;
    }
    let blob: Uint8Array;
    try {
      blob = decodeBase64(keyData);
    } catch {
      warn('invalid-key-data', line);
      result.skippedLines++;
      continue;
    }
    if (readEmbeddedKeyType(blob) !== keyType) {
      warn('invalid-key-data', line);
      result.skippedLines++;
      continue;
    }

    let patterns: KnownHostPattern[];
    let hashed = false;
    let resolvedTargets: KnownHostTarget[] = [];
    if (hostField.startsWith('|1|')) {
      hashed = true;
      const parts = hostField.split('|');
      if (parts.length !== 4 || !parts[2] || !parts[3]) {
        warn('malformed-line', line);
        result.skippedLines++;
        continue;
      }
      let salt: Uint8Array;
      let expected: Uint8Array;
      try {
        salt = decodeBase64(parts[2]);
        expected = decodeBase64(parts[3]);
      } catch {
        warn('malformed-line', line);
        result.skippedLines++;
        continue;
      }
      if (expected.length !== 20) {
        warn('malformed-line', line);
        result.skippedLines++;
        continue;
      }
      resolvedTargets = await resolveHashedTargets(salt, expected, candidates);
      if (!resolvedTargets.length) {
        warn('hashed-unresolved', line);
        result.skippedLines++;
        continue;
      }
      patterns = resolvedTargets.map((target) => ({
        host: target.host.toLowerCase(), port: target.port, isWildcard: false, negated: false,
      }));
    } else {
      const parsed = parseHostPatterns(hostField);
      if (!parsed) {
        warn('invalid-host-pattern', line);
        result.skippedLines++;
        continue;
      }
      patterns = parsed;
    }

    const comment = tokens.slice(offset + 3).join(' ') || undefined;
    const entry: KnownHostsEntry = {
      line, marker, patterns, hashed, resolvedTargets, keyType,
      publicKey: `${keyType} ${keyData}`,
      fingerprint: await fingerprintFromKeyBlob(blob),
      ...(comment ? { comment } : {}),
    };
    result.entries.push(entry);
    if (hashed) result.hashedEntries++;
    if (marker === 'cert-authority') result.caEntries++;
    else result.hostEntries++;
  }
  return result;
}

export type KnownHostsFieldStatus = 'none' | 'match' | 'fill' | 'conflict' | 'ambiguous';

export interface KnownHostsHostRecord extends KnownHostTarget {
  id: string;
  name: string;
  fingerprint?: string;
  hostCaKey?: string;
  hostPublicKey?: string;
}

export interface KnownHostsImportSuggestion<T extends KnownHostsHostRecord = KnownHostsHostRecord> {
  host: T;
  hostEntries: KnownHostsEntry[];
  caEntries: KnownHostsEntry[];
  fingerprintStatus: KnownHostsFieldStatus;
  importedFingerprints: string[];
  importedFingerprint?: string;
  importedHostPublicKey?: string;
  caStatus: KnownHostsFieldStatus;
  importedHostCaKeys: string[];
  importedHostCaKey?: string;
}

export interface KnownHostsImportPlan<T extends KnownHostsHostRecord = KnownHostsHostRecord> {
  suggestions: KnownHostsImportSuggestion<T>[];
  matchedHosts: number;
  conflicts: number;
  unmatchedHostEntries: number;
  unmatchedCaEntries: number;
}

function normalizedKeyLine(value: string | undefined): string {
  return parseKnownHostPublicKeyLine(value ?? '')?.publicKey ?? (value ?? '').trim();
}

function classifyField(
  currentValue: string,
  importedValues: string[],
): { status: KnownHostsFieldStatus; selected?: string } {
  if (!importedValues.length) return { status: 'none' };
  const current = currentValue.trim();
  if (current && importedValues.includes(current)) return { status: 'match', selected: current };
  if (importedValues.length > 1) return { status: 'ambiguous' };
  if (!current) return { status: 'fill', selected: importedValues[0] };
  return { status: 'conflict', selected: importedValues[0] };
}

/** 把解析结果与已保存主机匹配，生成待用户确认的指纹/CA 公钥填充建议。 */
export function planKnownHostsImport<T extends KnownHostsHostRecord>(
  entries: readonly KnownHostsEntry[],
  hosts: readonly T[],
): KnownHostsImportPlan<T> {
  const hostEntries = entries.filter((entry) => entry.marker === 'host');
  const caEntries = entries.filter((entry) => entry.marker === 'cert-authority');
  const usedHostEntries = new Set<KnownHostsEntry>();
  const usedCaEntries = new Set<KnownHostsEntry>();
  let conflicts = 0;

  const suggestions = hosts.map((host) => {
    const matchingHostEntries = hostEntries.filter((entry) => knownHostEntryMatchesTarget(entry, host));
    const matchingCaEntries = caEntries.filter((entry) => knownHostEntryMatchesTarget(entry, host));
    for (const entry of matchingHostEntries) usedHostEntries.add(entry);
    for (const entry of matchingCaEntries) usedCaEntries.add(entry);

    const fingerprints: string[] = [];
    const publicKeyByFingerprint = new Map<string, string>();
    for (const entry of matchingHostEntries) {
      if (!publicKeyByFingerprint.has(entry.fingerprint)) {
        fingerprints.push(entry.fingerprint);
        publicKeyByFingerprint.set(entry.fingerprint, entry.publicKey);
      }
    }
    const currentFingerprint = host.fingerprint ?? '';
    const fingerprintChoice = classifyField(currentFingerprint, fingerprints);
    const importedFingerprint = fingerprintChoice.selected;
    const importedHostPublicKey = importedFingerprint
      ? publicKeyByFingerprint.get(importedFingerprint)
      : fingerprints.length === 1 ? publicKeyByFingerprint.get(fingerprints[0]) : undefined;

    const caKeys: string[] = [];
    for (const entry of matchingCaEntries) {
      const normalized = normalizedKeyLine(entry.publicKey);
      if (!caKeys.includes(normalized)) caKeys.push(normalized);
    }
    const currentCa = normalizedKeyLine(host.hostCaKey);
    const caChoice = classifyField(currentCa, caKeys);
    const importedHostCaKey = caChoice.selected;
    if (fingerprintChoice.status === 'conflict' || caChoice.status === 'conflict') conflicts++;

    return {
      host,
      hostEntries: matchingHostEntries,
      caEntries: matchingCaEntries,
      fingerprintStatus: fingerprintChoice.status,
      importedFingerprints: fingerprints,
      ...(importedFingerprint ? { importedFingerprint } : {}),
      ...(importedHostPublicKey ? { importedHostPublicKey } : {}),
      caStatus: caChoice.status,
      importedHostCaKeys: caKeys,
      ...(importedHostCaKey ? { importedHostCaKey } : {}),
    } satisfies KnownHostsImportSuggestion<T>;
  });

  return {
    suggestions,
    matchedHosts: suggestions.filter((item) => item.hostEntries.length > 0 || item.caEntries.length > 0).length,
    conflicts,
    unmatchedHostEntries: hostEntries.filter((entry) => !usedHostEntries.has(entry)).length,
    unmatchedCaEntries: caEntries.filter((entry) => !usedCaEntries.has(entry)).length,
  };
}

export interface KnownHostsExportHost extends KnownHostTarget {
  hostPublicKey?: string;
  hostCaKey?: string;
  fingerprint?: string;
}

export interface KnownHostsExportResult {
  text: string;
  hostLines: number;
  caLines: number;
  skippedHosts: number;
  skippedFingerprintOnly: number;
  skippedInvalidKeys: number;
  skippedMismatchedKeys: number;
}

/**
 * 导出为 known_hosts 文本。
 * 仅有 SHA256 指纹而没有完整主机公钥的记录无法还原合法 known_hosts 行，会计入 skipped；
 * 主机公钥的 SHA256 指纹必须与已保存指纹一致，不一致时跳过以免导出错误的信任锚。
 */
export async function exportKnownHosts(hosts: readonly KnownHostsExportHost[]): Promise<KnownHostsExportResult> {
  const lines: string[] = [];
  const seen = new Set<string>();
  let hostLines = 0;
  let caLines = 0;
  let skippedHosts = 0;
  let skippedFingerprintOnly = 0;
  let skippedInvalidKeys = 0;
  let skippedMismatchedKeys = 0;

  for (const host of hosts) {
    const target = formatKnownHostsTarget(host.host, host.port);
    let exported = false;
    const hostKey = parseKnownHostPublicKeyLine(host.hostPublicKey ?? '');
    if (host.hostPublicKey?.trim()) {
      if (!hostKey) {
        skippedInvalidKeys++;
      } else {
        const fingerprint = await fingerprintFromKeyBlob(hostKey.blob);
        if (host.fingerprint && host.fingerprint !== fingerprint) {
          skippedMismatchedKeys++;
        } else {
          const line = `${target} ${hostKey.publicKey}`;
          if (!seen.has(line)) {
            seen.add(line);
            lines.push(line);
            hostLines++;
          }
          exported = true;
        }
      }
    }
    const caKey = parseKnownHostPublicKeyLine(host.hostCaKey ?? '');
    if (host.hostCaKey?.trim()) {
      if (!caKey) {
        skippedInvalidKeys++;
      } else {
        const line = `@cert-authority ${target} ${caKey.publicKey}`;
        if (!seen.has(line)) {
          seen.add(line);
          lines.push(line);
          caLines++;
        }
        exported = true;
      }
    }
    if (!exported) {
      skippedHosts++;
      if (host.fingerprint && !host.hostPublicKey?.trim()) skippedFingerprintOnly++;
    }
  }

  return {
    text: lines.length ? `${lines.join('\n')}\n` : '',
    hostLines,
    caLines,
    skippedHosts,
    skippedFingerprintOnly,
    skippedInvalidKeys,
    skippedMismatchedKeys,
  };
}
