import { isInternalTarget, isMeshAddress } from './backend/security.ts';
import type { KeyboardInteractiveChallenge } from './ssh/auth-password.ts';
import { parseHostCaKey } from './ssh/host-certificate.ts';
import {
  DEFAULT_EXEC_OUTPUT_BYTES, DEFAULT_EXEC_STDIN_BYTES, isValidExecEnvName, MAX_EXEC_COMMAND_BYTES, MAX_EXEC_ENV_BYTES,
  MAX_EXEC_ENV_ENTRIES, MAX_EXEC_ENV_VALUE_BYTES, MAX_EXEC_OUTPUT_BYTES, MAX_EXEC_STDIN_BYTES,
} from './exec-limits.ts';

export interface SSHPacket {
  length: number;
  paddingLength: number;
  payload: Uint8Array;
  mac?: Uint8Array;
}

export interface KEXInitMessage {
  kexAlgorithms: string[];
  hostKeyAlgorithms: string[];
  encryptionC2S: string[];
  encryptionS2C: string[];
  macC2S: string[];
  macS2C: string[];
  compressionC2S: string[];
  compressionS2C: string[];
  firstKexPacketFollows: boolean;
}

export interface SessionKeys {
  ivClientToServer: Uint8Array;
  ivServerToClient: Uint8Array;
  encKeyClientToServer: Uint8Array;
  encKeyServerToClient: Uint8Array;
  integrityKeyC2S: Uint8Array;
  integrityKeyS2C: Uint8Array;
  sessionID: Uint8Array;
}

export interface SSHConnectionConfig {
  type: 'connect';
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey' | 'agent';
  password?: string;
  privateKey?: string;
  certificate?: string;
  keychainId?: string;
  keyPassphrase?: string;
  agentPublicKey?: string;
  cols: number;
  rows: number;
  term: string;
  expectedFingerprint?: string;
  hostCaKey?: string;
  mode?: 'forward' | 'exec' | 'sftp';
  command?: string;
  stdin?: boolean;
  maxOutputBytes?: number;
  maxStdinBytes?: number;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** 可选会话录制（仅终端与 exec 模式）；录制输出流而非输入/凭据。 */
  record?: boolean;
  jump?: JumpConnectionConfig;
}

export interface JumpConnectionConfig {
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  password?: string;
  privateKey?: string;
  certificate?: string;
  keychainId?: string;
  keyPassphrase?: string;
  expectedFingerprint?: string;
  hostCaKey?: string;
  jump?: JumpConnectionConfig;
}

export const MAX_JUMP_HOPS = 4;

/** Socket 与 direct-tcpip 通道均可提供的双向字节流。 */
export interface SSHByteStream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): void;
}

/** 无头跳板机/批量 exec 会话将状态、主机密钥确认与交互验证交还给调用方。 */
export interface SSHSessionHooks {
  label?: 'jump' | 'target';
  hopIndex?: number;
  status?: (event: string, message: string) => void;
  confirmHostKey?: (fingerprint: string, keyType: string, expectedFingerprint?: string, publicKey?: string) => Promise<boolean>;
  promptKeyboardInteractive?: (challenge: KeyboardInteractiveChallenge) => Promise<string[] | null>;
  /** 无头 exec 输出分片（原始字节，不编码 WebSocket 帧）。 */
  execOutput?: (output: Uint8Array, stderr: boolean) => void;
  /** 无头 exec 输出超过 maxOutputBytes，已截断并丢弃后续输出。 */
  execOutputOverflow?: () => void;
  /** 无头 exec 请求被服务器接受，通道开始输出。 */
  execReady?: () => void;
  /** 无头 exec 通道关闭前的退出状态（exit-status / exit-signal）。 */
  execResult?: (result: { exitCode: number | null; signal: string | null }) => void;
  /** 无头 exec 不依赖客户端 exec_output_ack，按本地窗口阈值自动补充窗口。 */
  autoAckExecOutput?: boolean;
  /** 会话关闭（正常或失败）时通知无头调用方。 */
  onClose?: (info: { normal: boolean; reason?: string }) => void;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface Env {
  DB: D1Database;
  ENCRYPTION_KEY: string;
  /** 多密钥配置（逗号分隔或 JSON 数组的 `kid:key` 列表，第一项为写密钥，其余仅解密）。 */
  ENCRYPTION_KEYS?: string;
  /** 会话/step-up 独立签名密钥（可选，32 字节 Base64；未配置 SESSION_SIGNING_KEYS 时使用，kid 由密钥内容派生）。 */
  SESSION_SIGNING_KEY?: string;
  /** 会话/step-up 多签名密钥（`kid:key` 逗号分隔或 JSON 数组；第一项签发、其余验签；优先于单密钥）。 */
  SESSION_SIGNING_KEYS?: string;
  /** 浏览器会话空闲超时（分钟，5–43200，默认 1440 = 24 小时）；绝对有效期上限固定为 30 天。 */
  SESSION_IDLE_TIMEOUT_MINUTES?: string;
  AUTH_PROVIDER?: string;
  APP_ORIGIN?: string;
  PREVIEW_ORIGIN?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  GH_CLIENT_ID?: string;
  GH_CLIENT_SECRET?: string;
  GH_ADMIN_ID?: string;
  /** 通用 OpenID Connect 登录（AUTH_PROVIDER=oidc）：Issuer 为 https URL，无 query/fragment。 */
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  /** 部署时固定的管理员 OIDC `sub`（与 issuer 一起固定，不随用户名/邮箱变化）。 */
  OIDC_ADMIN_SUB?: string;
  SSH_SESSIONS: DurableObjectNamespace;
  /** 主机健康历史聚合 Durable Object；未绑定时 cron 回退为直接批量写 D1。 */
  HOST_HEALTH?: DurableObjectNamespace;
  HOST_HEALTH_ENABLED?: string;
  HOST_HEALTH_MAX_PROBES?: string;
  HOST_HEALTH_PROBE_TIMEOUT_MS?: string;
  HOST_HEALTH_FLUSH_INTERVAL_MINUTES?: string;
  HOST_HEALTH_RETENTION_DAYS?: string;
  HOST_HEALTH_OFFLINE_THRESHOLD?: string;
  HOST_HEALTH_ONLINE_RATE_THRESHOLD?: string;
  HOST_HEALTH_RATE_WINDOW?: string;
  HOST_HEALTH_RATE_MIN_SAMPLES?: string;
  HOST_HEALTH_ALERT_COOLDOWN_MINUTES?: string;
  HOST_HEALTH_WEBHOOK_URL?: string;
  HOST_HEALTH_WEBHOOK_TYPE?: string;
  HOST_HEALTH_WEBHOOK_TOKEN?: string;
  HOST_HEALTH_WEBHOOK_CHAT_ID?: string;
  HOST_HEALTH_WEBHOOK_RETRIES?: string;
  HOST_HEALTH_WEBHOOK_RETRY_DELAY_MS?: string;
  /** 兼容 N-1 cron Webhook 配置名（HOST_HEALTH_WEBHOOK_* 未配置时回退）。 */
  CRON_WEBHOOK_URL?: string;
  CRON_WEBHOOK_TYPE?: string;
  CRON_WEBHOOK_TOKEN?: string;
  CRON_WEBHOOK_CHAT_ID?: string;
  CRON_WEBHOOK_RETRIES?: string;
  CRON_WEBHOOK_RETRY_DELAY_MS?: string;
  /** 每账户单写者审计哈希链 DO（N-4）。 */
  AUDIT_CHAIN?: DurableObjectNamespace;
  /** 录制正文 R2 存储（优先）；未绑定时退回 D1 分片。 */
  RECORDINGS?: R2Bucket;
  /** 云端加密备份（C5）快照 R2 桶；未绑定时定时与手动备份均拒绝执行，不写 D1。 */
  BACKUPS?: R2Bucket;
  /** 定时批量执行调度 Durable Object（C3，SQLite 后端）；未绑定时定时派发与手动执行均拒绝。 */
  SCHEDULED_JOBS?: DurableObjectNamespace;
  ASSETS?: Fetcher;
  CONNECT_TIMEOUT_MS?: string;
  /** Happy Eyeballs 错峰竞速延迟（毫秒，默认 250，范围 0–2000）。 */
  CONNECT_STAGGER_MS?: string;
  AUDIT_LIMIT?: string;
  /** session.create 审计开关/采样：on（默认，逐条记录）、off（不记录）、或 N（每 N 条记录 1 条）。 */
  AUDIT_SESSION_CREATE?: string;
  /** 审计归档单批行数（1–500，默认 300）；D1 超过 AUDIT_LIMIT 时按最旧顺序分批归档到 R2。 */
  AUDIT_ARCHIVE_BATCH_SIZE?: string;
  /** R2 审计归档按天数保留（1–3650，默认 365）；与保留份数任一超限即清理旧对象。 */
  AUDIT_ARCHIVE_RETENTION_DAYS?: string;
  /** R2 审计归档按份数保留（1–10000，默认 1000）；更旧的归档对象先删对象再标记清单已清理。 */
  AUDIT_ARCHIVE_RETENTION_COUNT?: string;
  /** 批量执行历史保留天数（C2）：1–365 的整数，默认 30；过期任务按有界删除自动清理。 */
  BATCH_HISTORY_RETENTION_DAYS?: string;
  /** 会话录制总开关：off/0/false 关闭；默认开启（需客户端显式请求 record=true）。 */
  RECORDING_ENABLED?: string;
  RECORDING_MAX_BYTES?: string;
  RECORDING_QUOTA_BYTES?: string;
  RECORDING_D1_MAX_BYTES?: string;
  RECORDING_RETENTION_DAYS?: string;
  /** 大目录后台导出（B2）：单包最大未压缩字节数（默认 1 GiB，硬上限 4 GiB 减 1 MiB）。 */
  FOLDER_EXPORT_MAX_BYTES?: string;
  /** 大目录后台导出单包最大文件/条目数（默认 10000，硬上限 50000）。 */
  FOLDER_EXPORT_MAX_FILES?: string;
  /** 每账户后台导出总配额（进行中任务按单包上限预留，就绪任务按实际 ZIP 大小计；默认 2 GiB，硬上限 10 GiB）。 */
  FOLDER_EXPORT_QUOTA_BYTES?: string;
  /** 每账户同时进行中的后台导出任务数（默认 1，硬上限 4）。 */
  FOLDER_EXPORT_CONCURRENCY?: string;
  /** 导出 ZIP 在 R2 的保留小时数（默认 24，1–168）；过期由路由触发有界清理删除对象。 */
  FOLDER_EXPORT_RETENTION_HOURS?: string;
  MESH?: { connect(address: string): Promise<Socket> };
  MESH_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  /** 定时任务总开关；缺省或非真值均关闭（默认关闭）。 */
  CRON_ENABLED?: string;
  /** `/__cron` 手动触发路由的共享密钥；未配置时该 HTTP 入口始终拒绝。 */
  CRON_SECRET?: string;
  /** 可选文本模板，支持 {{title}} / {{body}} / {{time}} / {{counts}} 占位符。 */
  CRON_WEBHOOK_TEMPLATE?: string;
  CRON_MAX_PROBES?: string;
  CRON_OFFLINE_THRESHOLD?: string;
  CRON_CERT_WARNING_DAYS?: string;
  CRON_INTERVAL_MINUTES?: string;
  CRON_OFFLINE_INTERVAL_MINUTES?: string;
  CRON_CERT_INTERVAL_MINUTES?: string;
  CRON_ANOMALY_INTERVAL_MINUTES?: string;
  CRON_CLEANUP_INTERVAL_MINUTES?: string;
  CRON_ANOMALY_WINDOW_MINUTES?: string;
  CRON_AUDIT_MAX_AGE_DAYS?: string;
  CRON_PROBE_TIMEOUT_MS?: string;
  CRON_NOTIFY_EMPTY?: string;
  CRON_EMAIL_TO?: string;
  CRON_EMAIL_FROM?: string;
  /** 云端加密备份（C5）：总开关；缺省或非真值时定时与手动备份都不执行、不写 D1。 */
  CRON_BACKUP_ENABLED?: string;
  /** 备份快照间隔（分钟），默认 1440（每日），可配 60–7 天。 */
  CRON_BACKUP_INTERVAL_MINUTES?: string;
  /** 每账户保留的成功快照份数，默认 7，超出部分连同 R2 对象一起清理。 */
  CRON_BACKUP_RETENTION?: string;
  /** 定时批量执行（C3）派发开关；缺省或非真值时 Cron 只读状态、不投递调度 DO。 */
  CRON_SCHEDULED_ENABLED?: string;
  /** 每轮 Cron 最多投递的到期任务数（1..10，默认 3），约束 Cron Trigger 的 CPU 预算。 */
  CRON_SCHEDULED_MAX_DISPATCH?: string;
  /** 定时任务运行成功时也发送 Webhook 通知（默认仅失败/拒绝时发送）。 */
  CRON_SCHEDULED_WEBHOOK_NOTIFY_SUCCESS?: string;
  /** Web Push（Q6）VAPID 密钥（部署 Secret）；任一缺失或格式无效时功能整体静默关闭。 */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  /** VAPID 联系主体（可选，mailto: 或 https:；缺省回退 APP_ORIGIN 或默认 mailto）。 */
  VAPID_SUBJECT?: string;
  /** 可选 Workers 邮件发送绑定（send_email）。 */
  EMAIL?: {
    send(message: {
      from: string | { address: string; name?: string };
      to: string | string[];
      subject: string;
      text?: string;
      html?: string;
    }): Promise<unknown>;
  };
}

export const SSH_MSG_DISCONNECT = 1;
export const SSH_MSG_IGNORE = 2;
export const SSH_MSG_UNIMPLEMENTED = 3;
export const SSH_MSG_DEBUG = 4;
export const SSH_MSG_SERVICE_REQUEST = 5;
export const SSH_MSG_SERVICE_ACCEPT = 6;
export const SSH_MSG_EXT_INFO = 7;
export const SSH_MSG_KEXINIT = 20;
export const SSH_MSG_NEWKEYS = 21;
export const SSH_MSG_KEX_ECDH_INIT = 30;
export const SSH_MSG_KEX_ECDH_REPLY = 31;
export const SSH_MSG_USERAUTH_REQUEST = 50;
export const SSH_MSG_USERAUTH_FAILURE = 51;
export const SSH_MSG_USERAUTH_SUCCESS = 52;
export const SSH_MSG_USERAUTH_INFO_REQUEST = 60;
export const SSH_MSG_GLOBAL_REQUEST = 80;
export const SSH_MSG_REQUEST_SUCCESS = 81;
export const SSH_MSG_REQUEST_FAILURE = 82;
export const SSH_MSG_CHANNEL_OPEN = 90;
export const SSH_MSG_CHANNEL_OPEN_CONFIRMATION = 91;
export const SSH_MSG_CHANNEL_OPEN_FAILURE = 92;
export const SSH_MSG_CHANNEL_WINDOW_ADJUST = 93;
export const SSH_MSG_CHANNEL_DATA = 94;
export const SSH_MSG_CHANNEL_EXTENDED_DATA = 95;
export const SSH_MSG_CHANNEL_EOF = 96;
export const SSH_MSG_CHANNEL_CLOSE = 97;
export const SSH_MSG_CHANNEL_REQUEST = 98;
export const SSH_MSG_CHANNEL_SUCCESS = 99;
export const SSH_MSG_CHANNEL_FAILURE = 100;

/** RFC 4254 section 7.1 channel open failure reason codes. */
export const SSH_OPEN_ADMINISTRATIVELY_PROHIBITED = 1;
export const SSH_OPEN_CONNECT_FAILED = 2;
export const SSH_OPEN_UNKNOWN_CHANNEL_TYPE = 3;
export const SSH_OPEN_RESOURCE_SHORTAGE = 4;

const HOST_RE = /^(?=.{1,253}$)(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)*[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const SUPPORTED_PRIVATE_KEY_PATTERN = /-----BEGIN (?:OPENSSH PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY|ENCRYPTED PRIVATE KEY|PRIVATE KEY)-----/;
const SSH_CERTIFICATE_PATTERN = /^(?:ssh-(?:ed25519|rsa)|ecdsa-sha2-nistp(?:256|384|521))-cert-v01@openssh\.com[ \t]+\S+(?:[ \t]+[^\r\n]*)?$/;

export function normalizeTerminalSize(cols: unknown, rows: unknown): TerminalSize | null {
  if (typeof cols !== 'number' || typeof rows !== 'number' || !Number.isFinite(cols) || !Number.isFinite(rows)) {
    return null;
  }
  const size = { cols: Math.floor(cols), rows: Math.floor(rows) };
  return size.cols >= 10 && size.cols <= 1000 && size.rows >= 5 && size.rows <= 1000 ? size : null;
}

function isValidHost(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (bare.includes(':')) {
    try {
      return new URL(`http://[${bare}]`).hostname.length > 2;
    } catch {
      return false;
    }
  }
  if (/^[\d.]+$/.test(bare)) {
    if (!IPV4_RE.test(bare)) return false;
    return bare.split('.').every((part) => Number(part) <= 255 && (part === '0' || !part.startsWith('0')));
  }
  return HOST_RE.test(bare);
}

function parseJumpConfig(value: unknown, depth = 0): JumpConnectionConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid jump host configuration');
  if (depth >= MAX_JUMP_HOPS) throw new Error(`Too many jump hosts (max ${MAX_JUMP_HOPS})`);
  const raw = value as Record<string, unknown>;
  const { jump: nestedRaw, ...baseRaw } = raw;
  const base = parseConnectMessage({ type: 'connect', ...baseRaw, cols: 120, rows: 40 });
  if (base.authMethod === 'agent') throw new Error('SSH agent authentication is not supported with jump hosts');
  if (base.port === 25) throw new Error('Cloudflare Workers cannot connect to outbound TCP port 25');
  if (depth === 0) {
    if (isInternalTarget(base.host) || isMeshAddress(base.host)) throw new Error('The first jump host must be a public address');
  } else if (!isInternalTarget(base.host) || isMeshAddress(base.host)) {
    throw new Error('Nested jump hosts must be private internal targets');
  }
  const nested = nestedRaw !== undefined ? parseJumpConfig(nestedRaw, depth + 1) : undefined;
  return {
    host: base.host, port: base.port, username: base.username, authMethod: base.authMethod as 'password' | 'publickey',
    ...(base.password !== undefined ? { password: base.password } : {}),
    ...(base.privateKey !== undefined ? { privateKey: base.privateKey } : {}),
    ...(base.certificate !== undefined ? { certificate: base.certificate } : {}),
    ...(base.keychainId !== undefined ? { keychainId: base.keychainId } : {}),
    ...(base.keyPassphrase !== undefined ? { keyPassphrase: base.keyPassphrase } : {}),
    ...(base.expectedFingerprint !== undefined ? { expectedFingerprint: base.expectedFingerprint } : {}),
    ...(base.hostCaKey !== undefined ? { hostCaKey: base.hostCaKey } : {}),
    ...(nested ? { jump: nested } : {}),
  };
}

const execEncoder = new TextEncoder();

function parseExecEnv(value: unknown, mode: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (mode !== 'exec') throw new Error('Exec environment is only valid in exec mode');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid exec environment');
  const entries = Object.entries(value);
  if (entries.length > MAX_EXEC_ENV_ENTRIES) throw new Error('Too many exec environment entries');
  const env: Record<string, string> = {};
  let totalBytes = 0;
  for (const [name, entryValue] of entries) {
    if (!isValidExecEnvName(name)) throw new Error('Invalid exec environment variable name');
    if (typeof entryValue !== 'string' || entryValue.includes('\0')) throw new Error('Invalid exec environment value');
    const valueBytes = execEncoder.encode(entryValue).length;
    if (valueBytes > MAX_EXEC_ENV_VALUE_BYTES) throw new Error('Exec environment value exceeds limit');
    totalBytes += execEncoder.encode(name).length + valueBytes;
    if (totalBytes > MAX_EXEC_ENV_BYTES) throw new Error('Exec environment exceeds limit');
    env[name] = entryValue;
  }
  return entries.length ? env : undefined;
}

function parseExecLimit(value: unknown, max: number, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) throw new Error(`Invalid ${label}`);
  return value;
}

export function parseConnectMessage(value: unknown): SSHConnectionConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid connect message');
  const raw = value as Record<string, unknown>;
  if (raw.type !== 'connect') throw new Error('The first message must be type "connect"');
  if (typeof raw.host !== 'string' || !isValidHost(raw.host.trim())) throw new Error('Invalid SSH host');
  if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) throw new Error('Invalid SSH port');
  if (typeof raw.username !== 'string' || raw.username.length < 1 || raw.username.length > 128 || /[\0\r\n]/.test(raw.username)) throw new Error('Invalid SSH username');
  if (raw.authMethod !== 'password' && raw.authMethod !== 'publickey' && raw.authMethod !== 'agent') throw new Error('Invalid authentication method');
  const allowedFields = new Set(['type', 'host', 'port', 'username', 'authMethod', 'password', 'privateKey', 'certificate', 'keychainId', 'keyPassphrase', 'agentPublicKey', 'cols', 'rows', 'term', 'expectedFingerprint', 'hostCaKey', 'mode', 'command', 'stdin', 'maxOutputBytes', 'maxStdinBytes', 'env', 'timeoutMs', 'record', 'jump']);
  if (Object.keys(raw).some((field) => !allowedFields.has(field))) throw new Error('Unsupported connection field');
  if (raw.mode !== undefined && (typeof raw.mode !== 'string' || !['forward', 'exec', 'sftp'].includes(raw.mode))) throw new Error('Invalid connection mode');
  if (raw.record !== undefined && typeof raw.record !== 'boolean') throw new Error('Invalid recording setting');
  if (raw.record === true && raw.mode !== undefined && raw.mode !== 'exec') throw new Error('Recording is only supported for terminal and exec sessions');
  if (raw.mode === 'exec' ? typeof raw.command !== 'string' || !raw.command.length || raw.command.includes('\0') || execEncoder.encode(raw.command).length > MAX_EXEC_COMMAND_BYTES : raw.command !== undefined) throw new Error('Invalid exec command');
  if (raw.stdin !== undefined && (typeof raw.stdin !== 'boolean' || raw.mode !== 'exec')) throw new Error('Invalid exec stdin setting');
  if (raw.maxOutputBytes !== undefined && raw.mode !== 'exec') throw new Error('Invalid exec output limit');
  if (raw.maxStdinBytes !== undefined && (raw.mode !== 'exec' || raw.stdin !== true)) throw new Error('Invalid exec stdin limit');
  const maxOutputBytes = parseExecLimit(raw.maxOutputBytes, MAX_EXEC_OUTPUT_BYTES, 'exec output limit');
  const maxStdinBytes = parseExecLimit(raw.maxStdinBytes, MAX_EXEC_STDIN_BYTES, 'exec stdin limit');
  const execEnv = parseExecEnv(raw.env, raw.mode);
  const maxTimeoutMs = raw.mode === 'sftp' ? 86_400_000 : 600_000;
  if (raw.timeoutMs !== undefined && (typeof raw.timeoutMs !== 'number' || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 1000 || raw.timeoutMs > maxTimeoutMs)) throw new Error('Invalid session timeout');
  const size = normalizeTerminalSize(raw.cols ?? 120, raw.rows ?? 40);
  if (!size) throw new Error('Invalid terminal size');

  const password = typeof raw.password === 'string' ? raw.password : undefined;
  const privateKey = typeof raw.privateKey === 'string' ? raw.privateKey : undefined;
  if (raw.certificate !== undefined && typeof raw.certificate !== 'string') throw new Error('Invalid SSH certificate');
  const certificate = typeof raw.certificate === 'string' ? raw.certificate.trim() || undefined : undefined;
  if (certificate !== undefined) {
    if (certificate.length > 64 * 1024 || !SSH_CERTIFICATE_PATTERN.test(certificate)) throw new Error('Invalid SSH certificate');
    if (raw.authMethod !== 'publickey') throw new Error('An SSH certificate requires public-key authentication');
  }
  const keychainId = raw.keychainId;
  if (keychainId !== undefined && (typeof keychainId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(keychainId)
    || raw.authMethod !== 'publickey' || raw.privateKey !== undefined || raw.password !== undefined)) throw new Error('Invalid keychain reference');
  const keyPassphrase = typeof raw.keyPassphrase === 'string' ? raw.keyPassphrase : undefined;
  if (keyPassphrase !== undefined && (keyPassphrase.length < 1 || keyPassphrase.length > 1024)) throw new Error('Invalid private key passphrase');
  const agentPublicKey = typeof raw.agentPublicKey === 'string' ? raw.agentPublicKey : undefined;
  if (raw.agentPublicKey !== undefined && agentPublicKey === undefined) throw new Error('Invalid SSH agent public key');
  if (agentPublicKey !== undefined) {
    if (agentPublicKey.length < 8 || agentPublicKey.length > 32 * 1024 || agentPublicKey.length % 4 !== 0
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(agentPublicKey)) throw new Error('Invalid SSH agent public key');
    if (raw.authMethod !== 'agent') throw new Error('An SSH agent public key requires agent authentication');
  }
  if (raw.authMethod === 'agent') {
    if (agentPublicKey === undefined) throw new Error('SSH agent authentication requires an agent public key');
    if (password !== undefined || privateKey !== undefined || certificate !== undefined || keychainId !== undefined || keyPassphrase !== undefined) {
      throw new Error('Agent authentication must be the only credential');
    }
  }
  if (raw.authMethod === 'password' && (password === undefined || password.length > 4096 || privateKey !== undefined)) throw new Error('Password is required and must be the only credential');
  if (raw.authMethod === 'publickey' && !keychainId && (!privateKey || privateKey.length > 128 * 1024 || !SUPPORTED_PRIVATE_KEY_PATTERN.test(privateKey) || password !== undefined)) throw new Error('A supported OpenSSH, PEM, or PKCS#8 private key is required and must be the only credential');
  // 口令只有配上私钥（直传或密钥链引用）才有意义
  if (keyPassphrase !== undefined && raw.authMethod !== 'publickey') throw new Error('A private key passphrase requires public-key authentication');
  if (raw.expectedFingerprint !== undefined && (typeof raw.expectedFingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(raw.expectedFingerprint))) throw new Error('Invalid host key fingerprint');
  if (raw.hostCaKey !== undefined && typeof raw.hostCaKey !== 'string') throw new Error('Invalid host CA key');
  const hostCaKey = typeof raw.hostCaKey === 'string' ? raw.hostCaKey.trim() || undefined : undefined;
  if (hostCaKey !== undefined) {
    if (hostCaKey.length > 8192 || /[\r\n\0]/.test(hostCaKey)) throw new Error('Invalid host CA key');
    try { parseHostCaKey(hostCaKey); } catch (error) {
      throw new Error(error instanceof Error ? `Invalid host CA key: ${error.message}` : 'Invalid host CA key');
    }
  }
  const term = typeof raw.term === 'string' && /^[A-Za-z0-9._+-]{1,64}$/.test(raw.term) ? raw.term : 'xterm-256color';
  const host = raw.host.trim().replace(/^\[|\]$/g, '');
  const jump = raw.jump !== undefined ? parseJumpConfig(raw.jump) : undefined;
  if (jump) {
    if (isMeshAddress(host)) throw new Error('Use either Mesh or a jump host, not both');
    if (!isInternalTarget(host)) throw new Error('Jump host requires a private internal target');
    if (raw.port === 25) throw new Error('Cloudflare Workers cannot connect to outbound TCP port 25');
    const seen = new Set<string>([`${host.toLowerCase()}:${raw.port}`]);
    for (let hop: JumpConnectionConfig | undefined = jump; hop; hop = hop.jump) {
      const key = `${hop.host.toLowerCase()}:${hop.port}`;
      if (seen.has(key)) throw new Error('Jump host chain contains a loop');
      seen.add(key);
    }
  }

  return {
    type: 'connect', host, port: raw.port,
    username: raw.username, authMethod: raw.authMethod, password, privateKey,
    ...(certificate !== undefined ? { certificate } : {}),
    ...(keychainId ? { keychainId: keychainId as string } : {}),
    ...(keyPassphrase !== undefined ? { keyPassphrase } : {}),
    ...(agentPublicKey !== undefined ? { agentPublicKey } : {}),
    cols: size.cols, rows: size.rows, term, expectedFingerprint: raw.expectedFingerprint as string | undefined,
    ...(hostCaKey !== undefined ? { hostCaKey } : {}),
    ...(raw.mode ? { mode: raw.mode as SSHConnectionConfig['mode'] } : {}),
    ...(raw.mode === 'exec' ? { command: raw.command as string } : {}),
    ...(raw.mode === 'exec' && raw.stdin === true ? { stdin: true } : {}),
    ...(raw.mode === 'exec' ? {
      maxOutputBytes: maxOutputBytes ?? DEFAULT_EXEC_OUTPUT_BYTES,
      ...(raw.stdin === true ? { maxStdinBytes: maxStdinBytes ?? DEFAULT_EXEC_STDIN_BYTES } : {}),
      ...(execEnv ? { env: execEnv } : {}),
    } : {}),
    ...(raw.timeoutMs !== undefined || raw.mode === 'exec' || raw.mode === 'sftp'
      ? { timeoutMs: (raw.timeoutMs as number | undefined) ?? (raw.mode === 'exec' ? 60_000 : 600_000) } : {}),
    ...(raw.record === true ? { record: true } : {}),
    ...(jump ? { jump } : {}),
  };
}
