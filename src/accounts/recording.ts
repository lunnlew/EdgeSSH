import type { Env } from '../types.ts';
import { APIError, json } from './http.ts';
import { secureResponse } from '../http-security.ts';
import { decryptBytes, encryptBytes } from './crypto.ts';
import { assertCliTokenAction, cliTokenAllowsHost, type CliTokenContext } from './cli-tokens.ts';
import { requireStepUp } from './security.ts';
import { recordAudit, requestAuditSource } from './audit.ts';
import {
  ASCICAST_CONTENT_TYPE, asciicastEventLine, asciicastHeader, recordingExportFilename,
} from './recording-asciicast.ts';

export const RECORDING_DEFAULT_MAX_BYTES = 1024 * 1024;
export const RECORDING_HARD_MAX_BYTES = 5 * 1024 * 1024;
export const RECORDING_DEFAULT_QUOTA_BYTES = 16 * 1024 * 1024;
export const RECORDING_HARD_QUOTA_BYTES = 64 * 1024 * 1024;
export const RECORDING_DEFAULT_D1_MAX_BYTES = 256 * 1024;
export const RECORDING_DEFAULT_RETENTION_DAYS = 7;
export const RECORDING_MAX_RETENTION_DAYS = 30;
export const RECORDING_FLUSH_BYTES = 8 * 1024;
export const RECORDING_EVENT_MAX_BYTES = 4 * 1024;
const RECORDING_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type RecordingMode = 'terminal' | 'exec';
export type RecordingStream = 'terminal' | 'stdout' | 'stderr';
export type RecordingStatus = 'complete' | 'truncated' | 'failed';
export type RecordingStorage = 'r2' | 'd1';

export interface RecordingEvent {
  /** 相对录制开始的毫秒偏移。 */
  t: number;
  /** t=terminal，o=stdout，e=stderr。 */
  s: 't' | 'o' | 'e';
  d: string;
}

export interface RecordingMetadata {
  id: string;
  hostId: string | null;
  sessionId: string | null;
  mode: RecordingMode;
  storage: RecordingStorage;
  status: RecordingStatus;
  sizeBytes: number;
  chunkCount: number;
  startedAt: number;
  endedAt: number;
  expiresAt: number;
  redactedCount: number;
  truncated: boolean;
}

export interface RecordingDetail {
  recording: RecordingMetadata;
  events: RecordingEvent[];
  truncated: boolean;
}

export type RecordingEnv = Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'AUTH_PROVIDER'>
  & Partial<Pick<Env,
    'ENCRYPTION_KEYS' | 'RECORDINGS' | 'RECORDING_ENABLED' | 'RECORDING_MAX_BYTES'
    | 'RECORDING_QUOTA_BYTES' | 'RECORDING_D1_MAX_BYTES' | 'RECORDING_RETENTION_DAYS'>>;

export interface RecordingLimits {
  maxBytes: number;
  quotaBytes: number;
  retentionDays: number;
}

interface RecordingRow {
  id: string;
  account_id: string;
  host_id: string | null;
  session_id: string | null;
  mode: string;
  storage: string;
  status: string;
  size_bytes: number;
  chunk_count: number;
  started_at: number;
  ended_at: number;
  expires_at: number;
  redacted_count: number;
  truncated: number;
}

function envInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function recordingEnabled(env: Pick<Env, 'RECORDING_ENABLED'>): boolean {
  const raw = env.RECORDING_ENABLED?.trim().toLowerCase();
  return raw !== 'off' && raw !== '0' && raw !== 'false';
}

export function recordingLimits(env: RecordingEnv): RecordingLimits {
  return {
    maxBytes: envInt(env.RECORDING_MAX_BYTES, RECORDING_DEFAULT_MAX_BYTES, 1, RECORDING_HARD_MAX_BYTES),
    quotaBytes: envInt(env.RECORDING_QUOTA_BYTES, RECORDING_DEFAULT_QUOTA_BYTES, 0, RECORDING_HARD_QUOTA_BYTES),
    retentionDays: envInt(env.RECORDING_RETENTION_DAYS, RECORDING_DEFAULT_RETENTION_DAYS, 1, RECORDING_MAX_RETENTION_DAYS),
  };
}

function d1MaxBytes(env: RecordingEnv): number {
  return envInt(env.RECORDING_D1_MAX_BYTES, RECORDING_DEFAULT_D1_MAX_BYTES, 1, RECORDING_HARD_MAX_BYTES);
}

/**
 * 输出脱敏：口令/私钥/token 只做尽力掩码，录制输入本身从不记录。
 * 返回替换后的文本与命中次数（用于审计/回放提示），不保留任何原始秘密。
 */
export function redactRecordingText(text: string): { text: string; count: number } {
  if (!text) return { text, count: 0 };
  let count = 0;
  let result = text;
  const replace = (pattern: RegExp, replacement: string | ((...args: string[]) => string)): void => {
    result = result.replace(pattern, (...args: string[]) => {
      count++;
      return typeof replacement === 'string' ? replacement : replacement(...args);
    });
  };
  // PEM 私钥块（含截断未闭合的情况）。
  replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED_PRIVATE_KEY]');
  // HTTP Authorization 头与裸 Bearer token。
  replace(/\b(Authorization\s*:\s*)(Bearer|Basic|Token)\s+[^\s\r\n]+/gi, (_match, prefix: string, scheme: string) => `${prefix}${scheme} [REDACTED]`);
  replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (_match, scheme: string) => `${scheme} [REDACTED]`);
  // URL 中内嵌的 user:password@。
  replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi, (_match, scheme: string) => `${scheme}[REDACTED]@`);
  // key=value / key: value 形式的口令、密钥与 token。
  replace(
    /\b(password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|session[_-]?token|totp|otp)\b(\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
    (_match, key: string, separator: string) => `${key}${separator}[REDACTED]`,
  );
  // 常见服务/平台 token 前缀与 JWT。
  replace(/\bedgessh_cli_[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]');
  replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]');
  replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]');
  replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');
  replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]');
  replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]');
  replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  return { text: result, count };
}

function splitUtf8(text: string, maxBytes: number): string[] {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return [text];
  const pieces: string[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    let end = Math.min(bytes.length, offset + maxBytes);
    if (end < bytes.length) {
      while (end > offset && (bytes[end] & 0xc0) === 0x80) end--;
      if (end === offset) end = Math.min(bytes.length, offset + maxBytes);
    }
    pieces.push(decoder.decode(bytes.subarray(offset, end)));
    offset = end;
  }
  return pieces;
}

export interface RecordingContext {
  env: RecordingEnv;
  accountId: string;
  hostId?: string;
  sessionId?: string;
  mode: RecordingMode;
  now?: () => number;
}

const STREAM_CODE: Record<RecordingStream, 't' | 'o' | 'e'> = {
  terminal: 't', stdout: 'o', stderr: 'e',
};

/**
 * 会话旁路录制器：只接收输出流（不接触输入/凭据），增量脱敏并按小分片加密。
 * 分片优先写 R2；无 R2 绑定退回 D1 recording_chunks（受更小的 D1 上限约束）。
 * 元数据仅在 finalize 时写一行，避免逐请求 D1 写；加密/存储按队列串行执行以保持分片顺序。
 */
export class SessionRecorder {
  readonly id: string;
  readonly storage: RecordingStorage;
  readonly startedAt: number;
  private readonly env: RecordingEnv;
  private readonly accountId: string;
  private readonly hostId: string | null;
  private readonly sessionId: string | null;
  private readonly mode: RecordingMode;
  private readonly now: () => number;
  private readonly maxBytes: number;
  private readonly quotaBytes: number;
  private readonly retentionDays: number;
  private readonly decoders = new Map<RecordingStream, TextDecoder>();
  private pendingEvents: RecordingEvent[] = [];
  private pendingBytes = 0;
  private chunkIndex = 0;
  private sizeBytes = 0;
  private persistedBytes = 0;
  private redactedCount = 0;
  private truncated = false;
  private failed = false;
  private closed = false;
  private finalized = false;
  private quotaLoaded = false;
  private quotaExceeded = false;
  private accountUsedBytes = 0;
  private flushScheduled = false;
  private queue: Promise<void> = Promise.resolve();
  private finalizePromise: Promise<RecordingMetadata> | null = null;
  private metadata: RecordingMetadata | null = null;

  constructor(context: RecordingContext) {
    this.env = context.env;
    this.accountId = context.accountId;
    this.hostId = context.hostId ?? null;
    this.sessionId = context.sessionId ?? null;
    this.mode = context.mode;
    this.now = context.now ?? (() => Date.now());
    this.id = crypto.randomUUID();
    this.startedAt = this.now();
    this.storage = this.env.RECORDINGS ? 'r2' : 'd1';
    const limits = recordingLimits(this.env);
    this.maxBytes = this.storage === 'd1' ? Math.min(limits.maxBytes, d1MaxBytes(this.env)) : limits.maxBytes;
    this.quotaBytes = limits.quotaBytes;
    this.retentionDays = limits.retentionDays;
  }

  private decoderFor(stream: RecordingStream): TextDecoder {
    let item = this.decoders.get(stream);
    if (!item) {
      item = new TextDecoder('utf-8');
      this.decoders.set(stream, item);
    }
    return item;
  }

  record(stream: RecordingStream, bytes: Uint8Array): void {
    if (this.closed || bytes.length === 0) return;
    try {
      const text = this.decoderFor(stream).decode(bytes, { stream: true });
      if (text) this.appendText(stream, text);
    } catch {
      // 录制为旁路能力，解码失败不能影响 SSH 会话。
    }
  }

  private appendText(stream: RecordingStream, text: string): void {
    const redacted = redactRecordingText(text);
    this.redactedCount += redacted.count;
    if (!redacted.text || this.truncated || this.quotaExceeded || this.failed) return;
    for (const piece of splitUtf8(redacted.text, RECORDING_EVENT_MAX_BYTES)) {
      if (this.truncated || this.quotaExceeded || this.failed) break;
      let data = piece;
      let bytes = encoder.encode(data).length;
      const remaining = this.maxBytes - this.sizeBytes;
      if (remaining <= 0) {
        this.truncated = true;
        break;
      }
      if (bytes > remaining) {
        data = splitUtf8(data, remaining)[0] ?? '';
        bytes = encoder.encode(data).length;
        this.truncated = true;
      }
      if (!data) continue;
      this.pendingEvents.push({ t: Math.max(0, this.now() - this.startedAt), s: STREAM_CODE[stream], d: data });
      this.pendingBytes += bytes;
      this.sizeBytes += bytes;
      if (this.truncated) break;
    }
    if (this.pendingBytes >= RECORDING_FLUSH_BYTES) this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushScheduled || this.closed) return;
    this.flushScheduled = true;
    void this.flush().catch(() => undefined).finally(() => {
      this.flushScheduled = false;
      if (!this.closed && this.pendingBytes >= RECORDING_FLUSH_BYTES) this.scheduleFlush();
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  flush(): Promise<void> {
    return this.enqueue(async () => { await this.flushPending(); });
  }

  private async ensureQuota(): Promise<boolean> {
    if (this.quotaLoaded) return !this.quotaExceeded;
    this.quotaLoaded = true;
    try {
      const row = await this.env.DB.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM recordings WHERE account_id = ?',
      ).bind(this.accountId).first<{ total: number }>();
      this.accountUsedBytes = Number(row?.total ?? 0);
    } catch {
      this.accountUsedBytes = 0;
    }
    return true;
  }

  private r2Key(index: number): string {
    return `recordings/${this.accountId}/${this.id}/${String(index).padStart(6, '0')}.enc`;
  }

  private async flushPending(): Promise<void> {
    if (this.failed) {
      this.pendingEvents = [];
      this.pendingBytes = 0;
      return;
    }
    while (this.pendingEvents.length > 0) {
      await this.ensureQuota();
      // 单次 flush 也按 ~8KiB 切分，避免一次大输出阻塞同步加密。
      const events: RecordingEvent[] = [];
      let batchBytes = 0;
      while (this.pendingEvents.length > 0) {
        const event = this.pendingEvents[0];
        const bytes = encoder.encode(event.d).length;
        if (events.length > 0 && batchBytes + bytes > RECORDING_FLUSH_BYTES) break;
        events.push(this.pendingEvents.shift()!);
        batchBytes += bytes;
        this.pendingBytes -= bytes;
      }
      if (this.quotaExceeded || this.accountUsedBytes + this.persistedBytes + batchBytes > this.quotaBytes) {
        this.quotaExceeded = true;
        this.truncated = true;
        this.sizeBytes = Math.max(0, this.sizeBytes - batchBytes - this.pendingBytes);
        this.pendingEvents = [];
        this.pendingBytes = 0;
        break;
      }
      const payload = encoder.encode(JSON.stringify({ v: 1, events }));
      const index = this.chunkIndex;
      try {
        const encrypted = await encryptBytes(payload, this.env, this.accountId, `recording:${this.id}:${index}`);
        if (this.storage === 'r2') {
          if (!this.env.RECORDINGS) throw new Error('Recording bucket is unavailable');
          await this.env.RECORDINGS.put(this.r2Key(index), encrypted);
        } else {
          await this.env.DB.prepare(
            'INSERT INTO recording_chunks(recording_id, chunk_index, payload, created_at) VALUES (?, ?, ?, ?)',
          ).bind(this.id, index, encrypted, this.now()).run();
        }
        this.chunkIndex++;
        this.persistedBytes += batchBytes;
      } catch {
        this.failed = true;
        this.sizeBytes = Math.max(0, this.sizeBytes - batchBytes - this.pendingBytes);
        this.pendingEvents = [];
        this.pendingBytes = 0;
      }
    }
  }

  async finalize(): Promise<RecordingMetadata> {
    if (this.finalizePromise) return this.finalizePromise;
    this.closed = true;
    this.finalizePromise = this.enqueue(async () => {
      for (const [stream, item] of this.decoders) {
        const rest = item.decode();
        if (rest) this.appendText(stream, rest);
      }
      this.decoders.clear();
      await this.flushPending();
      const endedAt = this.now();
      const status: RecordingStatus = this.failed ? 'failed' : this.truncated ? 'truncated' : 'complete';
      const metadata: RecordingMetadata = {
        id: this.id,
        hostId: this.hostId,
        sessionId: this.sessionId,
        mode: this.mode,
        storage: this.storage,
        status,
        sizeBytes: this.sizeBytes,
        chunkCount: this.chunkIndex,
        startedAt: this.startedAt,
        endedAt,
        expiresAt: endedAt + this.retentionDays * 86_400_000,
        redactedCount: this.redactedCount,
        truncated: this.truncated || status === 'truncated',
      };
      if (this.finalized) return this.metadata ?? metadata;
      await this.env.DB.prepare(
        `INSERT INTO recordings(id, account_id, host_id, session_id, mode, storage, status, size_bytes, chunk_count,
          started_at, ended_at, expires_at, redacted_count, truncated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        metadata.id, this.accountId, metadata.hostId, metadata.sessionId, metadata.mode, metadata.storage,
        metadata.status, metadata.sizeBytes, metadata.chunkCount, metadata.startedAt, metadata.endedAt,
        metadata.expiresAt, metadata.redactedCount, metadata.truncated ? 1 : 0,
      ).run();
      this.finalized = true;
      this.metadata = metadata;
      return metadata;
    });
    return this.finalizePromise;
  }

  /** 供测试/关闭路径读取当前元数据快照（finalize 前 chunk 数可能继续增长）。 */
  snapshot(): RecordingMetadata {
    const endedAt = this.now();
    const status: RecordingStatus = this.failed ? 'failed' : this.truncated ? 'truncated' : 'complete';
    return {
      id: this.id, hostId: this.hostId, sessionId: this.sessionId, mode: this.mode, storage: this.storage,
      status, sizeBytes: this.sizeBytes, chunkCount: this.chunkIndex, startedAt: this.startedAt, endedAt,
      expiresAt: endedAt + this.retentionDays * 86_400_000, redactedCount: this.redactedCount,
      truncated: this.truncated || status === 'truncated',
    };
  }
}

function rowToMetadata(row: RecordingRow): RecordingMetadata {
  return {
    id: row.id,
    hostId: row.host_id ?? null,
    sessionId: row.session_id ?? null,
    mode: row.mode === 'exec' ? 'exec' : 'terminal',
    storage: row.storage === 'r2' ? 'r2' : 'd1',
    status: row.status === 'truncated' ? 'truncated' : row.status === 'failed' ? 'failed' : 'complete',
    sizeBytes: Number(row.size_bytes),
    chunkCount: Number(row.chunk_count),
    startedAt: Number(row.started_at),
    endedAt: Number(row.ended_at),
    expiresAt: Number(row.expires_at),
    redactedCount: Number(row.redacted_count),
    truncated: Boolean(row.truncated),
  };
}

export async function purgeExpiredRecordings(
  env: Pick<Env, 'DB'> & Partial<Pick<Env, 'RECORDINGS'>>, now = Date.now(), accountId?: string,
): Promise<number> {
  let rows: { results?: Array<{ id: string; account_id: string; storage: string; chunk_count: number }> };
  try {
    const where = accountId ? 'expires_at <= ? AND account_id = ?' : 'expires_at <= ?';
    const binds = accountId ? [now, accountId] : [now];
    rows = await env.DB.prepare(
      `SELECT id, account_id, storage, chunk_count FROM recordings WHERE ${where} ORDER BY expires_at ASC LIMIT 200`,
    ).bind(...binds).all<{ id: string; account_id: string; storage: string; chunk_count: number }>();
  } catch {
    return 0;
  }
  const expired = rows.results ?? [];
  let purged = 0;
  for (const row of expired) {
    try {
      if (row.storage === 'r2' && env.RECORDINGS) {
        const keys: string[] = [];
        for (let index = 0; index < Number(row.chunk_count); index++) {
          keys.push(`recordings/${row.account_id}/${row.id}/${String(index).padStart(6, '0')}.enc`);
        }
        if (keys.length > 0) await env.RECORDINGS.delete(keys);
      }
      await env.DB.prepare('DELETE FROM recording_chunks WHERE recording_id = ?').bind(row.id).run();
      await env.DB.prepare('DELETE FROM recordings WHERE id = ?').bind(row.id).run();
      purged++;
    } catch {
      // 单条清理失败不阻塞其余过期录制；下次读取会重试。
    }
  }
  return purged;
}

export async function listRecordings(
  env: RecordingEnv, accountId: string, now = Date.now(), options: { purgeExpired?: boolean } = {},
): Promise<RecordingMetadata[]> {
  if (options.purgeExpired !== false) await purgeExpiredRecordings(env, now, accountId);
  const rows = await env.DB.prepare(
    `SELECT id, account_id, host_id, session_id, mode, storage, status, size_bytes, chunk_count,
      started_at, ended_at, expires_at, redacted_count, truncated
     FROM recordings WHERE account_id = ? AND expires_at > ? ORDER BY started_at DESC, rowid DESC LIMIT 100`,
  ).bind(accountId, now).all<RecordingRow>();
  return (rows.results ?? []).map(rowToMetadata);
}

async function readEncryptedChunk(env: RecordingEnv, row: RecordingRow, index: number): Promise<string> {
  if (row.storage === 'r2') {
    if (!env.RECORDINGS) throw new Error('Recording bucket is unavailable');
    const object = await env.RECORDINGS.get(`recordings/${row.account_id}/${row.id}/${String(index).padStart(6, '0')}.enc`);
    if (!object) throw new Error('Recording chunk is missing');
    return object.text();
  }
  const chunk = await env.DB.prepare(
    'SELECT payload FROM recording_chunks WHERE recording_id = ? AND chunk_index = ?',
  ).bind(row.id, index).first<{ payload: string }>();
  if (!chunk) throw new Error('Recording chunk is missing');
  return chunk.payload;
}

async function loadRecordingRow(
  env: RecordingEnv, accountId: string, id: string, now: number, options: { purgeExpired?: boolean } = {},
): Promise<RecordingRow | null> {
  if (!RECORDING_ID_PATTERN.test(id)) return null;
  const row = await env.DB.prepare(
    `SELECT id, account_id, host_id, session_id, mode, storage, status, size_bytes, chunk_count,
      started_at, ended_at, expires_at, redacted_count, truncated
     FROM recordings WHERE id = ? AND account_id = ?`,
  ).bind(id, accountId).first<RecordingRow>();
  if (!row) return null;
  if (Number(row.expires_at) <= now) {
    if (options.purgeExpired !== false) await purgeExpiredRecordings(env, now, accountId);
    return null;
  }
  return row;
}

async function* recordingChunkEvents(env: RecordingEnv, row: RecordingRow): AsyncGenerator<RecordingEvent[]> {
  for (let index = 0; index < Number(row.chunk_count); index++) {
    const encrypted = await readEncryptedChunk(env, row, index);
    let plaintext: Uint8Array;
    try {
      plaintext = await decryptBytes(encrypted, env, row.account_id, `recording:${row.id}:${index}`);
    } catch {
      throw new APIError('录制数据无法解密或已损坏。', 500);
    }
    let parsed: { events?: RecordingEvent[] };
    try {
      parsed = JSON.parse(decoder.decode(plaintext)) as { events?: RecordingEvent[] };
    } catch {
      throw new APIError('录制数据格式无效。', 500);
    }
    yield Array.isArray(parsed.events) ? parsed.events : [];
  }
}

export async function getRecording(
  env: RecordingEnv, accountId: string, id: string, now = Date.now(),
  options: { purgeExpired?: boolean } = {},
): Promise<RecordingDetail | null> {
  const row = await loadRecordingRow(env, accountId, id, now, options);
  if (!row) return null;
  const events: RecordingEvent[] = [];
  for await (const chunkEvents of recordingChunkEvents(env, row)) events.push(...chunkEvents);
  const recording = rowToMetadata(row);
  return { recording, events, truncated: recording.truncated };
}

export async function getRecordingMetadata(
  env: RecordingEnv, accountId: string, id: string, now = Date.now(),
  options: { purgeExpired?: boolean } = {},
): Promise<RecordingMetadata | null> {
  const row = await loadRecordingRow(env, accountId, id, now, options);
  return row ? rowToMetadata(row) : null;
}

/**
 * 有界导出流：逐分片解密并转换为 asciicast v2 行，单次仅在内存保留一个分片与约 16 KiB 输出批次，
 * 不把全部事件同时展开；UTF-8 编码按完整行批次进行，不会切断多字节字符。
 */
export function createRecordingAsciicastStream(
  env: RecordingEnv, metadata: RecordingMetadata, row: RecordingRow,
): ReadableStream<Uint8Array> {
  const iterator: AsyncGenerator<Uint8Array, void, unknown> = (async function* () {
    yield encoder.encode(asciicastHeader(metadata));
    let lastOffsetMs = 0;
    let batch = '';
    const flush = function* (): Generator<Uint8Array, void, unknown> {
      if (batch) { yield encoder.encode(batch); batch = ''; }
    };
    for await (const events of recordingChunkEvents(env, row)) {
      for (const event of events) {
        if (!event || typeof event.d !== 'string' || typeof event.t !== 'number' || !Number.isFinite(event.t)) continue;
        const offsetMs = Math.max(lastOffsetMs, Math.max(0, event.t));
        lastOffsetMs = offsetMs;
        const streamCode = String(event.s) === 'i' ? 'i' : 'o';
        const line = asciicastEventLine(offsetMs, streamCode, event.d);
        if (batch.length > 0 && batch.length + line.length >= 16 * 1024) yield* flush();
        batch += line;
        if (batch.length >= 16 * 1024) yield* flush();
      }
    }
    yield* flush();
  })();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return(undefined);
    },
  });
}

function canAccessRecording(cliToken: CliTokenContext | undefined, recording: RecordingMetadata): boolean {
  if (!cliToken || cliToken.hostIds === null) return true;
  return Boolean(recording.hostId && cliTokenAllowsHost(cliToken, recording.hostId));
}

/**
 * GET /api/recordings：列出当前账户未过期录制（会话令牌/账号范围校验；CLI 令牌需 read 权限并按主机范围过滤）。
 * GET /api/recording/<id>：解密并返回按时间戳排序的回放事件；跨账户或过期返回 404。
 * GET /api/recording/<id>/export：流式导出 asciicast v2（.cast），启用 MFA 时要求 step-up，并写 recording.export 审计。
 */
export async function recordingRoute(
  request: Request, env: RecordingEnv, accountId: string, pathname: string, cliToken?: CliTokenContext,
  options: { purgeExpired?: boolean } = {},
): Promise<Response> {
  if (pathname !== '/api/recordings' && !pathname.startsWith('/api/recording/')) throw new APIError('接口不存在。', 404);
  if (request.method !== 'GET') throw new APIError('不支持的请求方法。', 405);
  assertCliTokenAction(cliToken, 'read');
  if (pathname === '/api/recordings') {
    const recordings = (await listRecordings(env, accountId, Date.now(), options)).filter((item) => canAccessRecording(cliToken, item));
    return json({ recordings });
  }
  const exportMatch = /^\/api\/recording\/([^/]+)\/export$/.exec(pathname);
  const id = exportMatch ? exportMatch[1] : pathname.slice('/api/recording/'.length);
  if (!RECORDING_ID_PATTERN.test(id)) throw new APIError('录制不存在或已过期。', 404);
  if (exportMatch) {
    const row = await loadRecordingRow(env, accountId, id, Date.now(), options);
    if (!row) throw new APIError('录制不存在或已过期。', 404);
    const recording = rowToMetadata(row);
    if (!canAccessRecording(cliToken, recording)) throw new APIError('CLI 令牌无权访问此录制。', 403);
    // 导出可离线保留完整脱敏输出，与导出私钥/下载云端备份同属敏感操作：启用 MFA 时必须 step-up。
    await requireStepUp(request, env, accountId);
    await recordAudit(env, accountId, 'recording.export', 'recording', id, requestAuditSource(env, cliToken));
    const headers = new Headers({
      'Content-Type': ASCICAST_CONTENT_TYPE,
      'Content-Disposition': `attachment; filename="${recordingExportFilename(id)}"`,
      'Cache-Control': 'no-store',
    });
    return secureResponse(new Response(createRecordingAsciicastStream(env, recording, row), { status: 200, headers }));
  }
  const detail = await getRecording(env, accountId, id, Date.now(), options);
  if (!detail) throw new APIError('录制不存在或已过期。', 404);
  if (!canAccessRecording(cliToken, detail.recording)) throw new APIError('CLI 令牌无权访问此录制。', 403);
  return json(detail);
}
