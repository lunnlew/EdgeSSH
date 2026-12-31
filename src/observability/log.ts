import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

/**
 * 轻量结构化事件日志：向 console 输出单行 JSON，与 Workers Logs / wrangler tail 兼容。
 * 只按白名单输出固定元数据字段；绝不输出凭据、口令、私钥、令牌、命令、文件路径、
 * 主机地址、用户输入或 Cookie。是否持久化到 Workers Logs 由 wrangler 配置的
 * [observability] 决定（模板默认关闭）。
 */

export type ObservabilityLevel = 'info' | 'warn' | 'error';

export type ObservabilityLogSink = (level: ObservabilityLevel, line: string) => void;

/** 结构化日志总开关：设为 false 时完全静默（用于紧急回退）。 */
export const OBSERVABILITY_STRUCTURED_LOGS = true;

/** 高频事件采样：每 N 次记录 1 条。失败与连接生命周期事件不采样。 */
export const OBSERVABILITY_SAMPLE_EVERY = {
  authFailure: 5,
  sftpSuccess: 20,
} as const;

export interface ObservabilityEventInput {
  event: string;
  level?: ObservabilityLevel;
  stage?: string;
  phase?: string;
  retryable?: boolean;
  /** 主机 id 或目标地址标识；只输出其不可逆哈希，绝不输出原值。 */
  hostId?: string;
  errorKind?: string;
  errorCode?: string;
  durationMs?: number;
  closeCode?: number;
  closeReason?: string;
  operation?: string;
  mode?: string;
  authMethod?: string;
  role?: string;
  kex?: string;
  cipherC2S?: string;
  cipherS2C?: string;
  macC2S?: string;
  macS2C?: string;
  hostKeyAlgorithm?: string;
  statusCode?: number;
  route?: string;
  /** 连接阶段计时（毫秒），仅为非负数值，不包含主机名/凭据/命令。 */
  dnsMs?: number;
  tcpMs?: number;
  kexMs?: number;
  authMs?: number;
  channelMs?: number;
  totalMs?: number;
}

export interface ObservabilityLogOptions {
  enabled?: boolean;
  sink?: ObservabilityLogSink;
  /** 大于 1 时按每 N 次记录 1 条采样。 */
  sampleEvery?: number;
  /** 采样计数分组键，默认使用事件名。 */
  sampleKey?: string;
}

export type ObservabilityLogRecord = Record<string, string | number | boolean>;

const EVENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@+-]{0,63}$/;
const HASH_PATTERN = /^[a-f0-9]{16}$/;
const LEVELS: readonly ObservabilityLevel[] = ['info', 'warn', 'error'];
const TOKEN_FIELDS = [
  'stage', 'phase', 'errorKind', 'errorCode', 'closeReason', 'operation', 'mode',
  'authMethod', 'role', 'kex', 'cipherC2S', 'cipherS2C', 'macC2S', 'macS2C',
  'hostKeyAlgorithm', 'route',
] as const;
const BOOLEAN_FIELDS = ['retryable'] as const;
const DURATION_FIELDS = ['durationMs', 'dnsMs', 'tcpMs', 'kexMs', 'authMs', 'channelMs', 'totalMs'] as const;

const sampleCounters = new Map<string, number>();

/** 对主机标识做不可逆哈希：输出 16 位十六进制前缀，不保留主机名、IP 或端口。 */
export function hostHash(value: string): string {
  return bytesToHex(sha256(utf8ToBytes(`edgessh:host:${value.trim().toLowerCase()}`))).slice(0, 16);
}

export function shouldSample(key: string, sampleEvery: number): boolean {
  if (!Number.isFinite(sampleEvery) || sampleEvery <= 1) return true;
  const every = Math.max(2, Math.floor(sampleEvery));
  const current = sampleCounters.get(key) ?? 0;
  sampleCounters.set(key, (current + 1) % every);
  return current === 0;
}

/** 仅用于测试隔离采样计数。 */
export function resetObservabilitySamplingForTests(): void {
  sampleCounters.clear();
}

function safeToken(value: unknown): string | undefined {
  return typeof value === 'string' && TOKEN_PATTERN.test(value) ? value : undefined;
}

/**
 * 按白名单构造日志记录。输入中的未知字段（password、privateKey、token、command、
 * path、host、cookie 等）一律丢弃；即使值被放进允许字段，也必须通过严格令牌正则，
 * 否则整字段丢弃。
 */
export function sanitizeObservabilityFields(input: Record<string, unknown>): ObservabilityLogRecord | null {
  const event = typeof input.event === 'string' && EVENT_PATTERN.test(input.event) ? input.event : undefined;
  if (!event) return null;
  const rawLevel = input.level;
  const level: ObservabilityLevel = typeof rawLevel === 'string' && (LEVELS as readonly string[]).includes(rawLevel)
    ? rawLevel as ObservabilityLevel
    : 'info';
  const record: ObservabilityLogRecord = { event, level };
  for (const field of TOKEN_FIELDS) {
    const value = safeToken(input[field]);
    if (value !== undefined) record[field] = value;
  }
  for (const field of BOOLEAN_FIELDS) {
    if (typeof input[field] === 'boolean') record[field] = input[field];
  }
  for (const field of DURATION_FIELDS) {
    const value = input[field];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2_147_483_647) {
      record[field] = Math.round(value);
    }
  }
  const closeCode = input.closeCode;
  if (typeof closeCode === 'number' && Number.isInteger(closeCode) && closeCode >= 1000 && closeCode <= 4999) {
    record.closeCode = closeCode;
  }
  const statusCode = input.statusCode;
  if (typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599) {
    record.statusCode = statusCode;
  }
  const hostId = input.hostId;
  if (typeof hostId === 'string' && hostId.length > 0) {
    record.hostHash = hostHash(hostId);
  } else if (typeof input.hostHash === 'string' && HASH_PATTERN.test(input.hostHash)) {
    record.hostHash = input.hostHash;
  }
  return record;
}

function defaultSink(level: ObservabilityLevel, line: string): void {
  // 与现有 console.error / console.log 兼容：Workers Logs 与 wrangler tail 均直接可见。
  if (level === 'error') console.error(line);
  else console.log(line);
}

export function logObservabilityEvent(input: ObservabilityEventInput, options: ObservabilityLogOptions = {}): void {
  if (!(options.enabled ?? OBSERVABILITY_STRUCTURED_LOGS)) return;
  const record = sanitizeObservabilityFields(input as unknown as Record<string, unknown>);
  if (!record) return;
  const sampleEvery = options.sampleEvery ?? 1;
  if (sampleEvery > 1) {
    const sampleKey = options.sampleKey ?? String(record.event);
    if (!shouldSample(sampleKey, sampleEvery)) return;
    record.sampled = true;
  }
  const level = record.level as ObservabilityLevel;
  const line = JSON.stringify(record);
  (options.sink ?? defaultSink)(level, line);
}
