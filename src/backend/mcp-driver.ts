import {
  MCP_EXEC_MAX_OUTPUT_BYTES, MCP_EXEC_MAX_STDIN_BYTES, MCP_SFTP_MAX_FILE_BYTES,
} from '../mcp/limits';
import { concatBytes, decodeBase64, decodeUtf8, encodeBase64 } from '../mcp/encoding';

const OPEN = 1;
const CLOSED = 3;
const EXEC_ACK_WINDOW_BYTES = 256 * 1024;
const EXEC_STDIN_CHUNK_BYTES = 64 * 1024;
const SFTP_CHUNK_BYTES = 64 * 1024;

export interface McpDriverSession {
  handleClientMessage(message: string | ArrayBuffer): Promise<void>;
  handleSFTPClientMessage(message: string | ArrayBuffer): Promise<void>;
  attachSFTPWebSocket(ws: WebSocket): void;
  close(normal?: boolean, failureCode?: number, reason?: string): void;
}

type QueueItem = string | Uint8Array;
type Frame = Record<string, unknown>;

interface MessageWaiter {
  resolve: (value: QueueItem | null) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * 一次性 SSH 会话使用的虚拟 WebSocket：接管 SSHSession/ConnectionPipeline/SFTP 控制器
 * 原本发往客户端的 JSON 与二进制帧，供 MCP 驱动在同一进程内消费，不新增外部连接或协议。
 */
export class VirtualWebSocket {
  readyState = OPEN;
  private attachment: unknown = null;
  private readonly queue: QueueItem[] = [];
  private readonly waiters: MessageWaiter[] = [];
  private closed = false;

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.closed) return;
    const item: QueueItem = typeof data === 'string'
      ? data
      : data instanceof Uint8Array ? data : new Uint8Array(data);
    const waiter = this.waiters.shift();
    if (waiter) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(item);
    } else {
      this.queue.push(item);
    }
  }

  close(_code?: number, _reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = CLOSED;
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
  }

  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }

  deserializeAttachment(): unknown {
    return this.attachment;
  }

  async next(timeoutMs: number): Promise<QueueItem | null> {
    if (this.queue.length > 0) return this.queue.shift()!;
    if (this.closed) return null;
    if (!(timeoutMs > 0)) throw new Error('SSH operation timed out');
    return await new Promise<QueueItem | null>((resolve, reject) => {
      const waiter: MessageWaiter = {
        resolve, reject, timer: null,
      };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('SSH operation timed out'));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
}

export interface ExecOptions {
  stdin?: string;
  timeoutMs: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
}

export type SftpOperation =
  | { type: 'ls'; path: string }
  | { type: 'read'; path: string }
  | { type: 'get'; path: string }
  | { type: 'put'; path: string; contentBase64: string; overwrite: boolean };

export interface SftpOptions {
  timeoutMs: number;
}

export type SftpResult =
  | { path: string; isTruncated: boolean; entries: unknown[] }
  | { path: string; size: number; mtime: number | null; content: string }
  | { path: string; filename: string; size: number; base64: string }
  | { path: string; size: number };

function parseFrame(message: string): Frame | null {
  try {
    const value = JSON.parse(message) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Frame : null;
  } catch {
    return null;
  }
}

function frameError(frame: Frame, fallback = 'SSH session failed'): Error {
  return new Error(typeof frame.message === 'string' && frame.message ? frame.message : fallback);
}

function remainingMs(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('SSH operation timed out');
  return remaining;
}

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function rejectUntrustedHostKey(session: McpDriverSession, frame: Frame): Promise<void> {
  if (frame.trusted === true) return;
  const fingerprint = typeof frame.fingerprint === 'string' ? frame.fingerprint : 'unknown';
  try {
    await session.handleClientMessage(JSON.stringify({ type: 'host_key_decision', accept: false, fingerprint }));
  } catch {
    // 会话可能已关闭；随后仍以明确的不可信主机密钥错误结束。
  }
  throw new Error(`Host key is not trusted (${fingerprint}); save the host key fingerprint in EdgeSSH before using MCP.`);
}

async function handleControlFrame(session: McpDriverSession, frame: Frame): Promise<void> {
  if (frame.type === 'error') throw frameError(frame);
  if (frame.type === 'host_key') {
    await rejectUntrustedHostKey(session, frame);
    return;
  }
  if (frame.type === 'sftp_closed') {
    throw new Error(typeof frame.message === 'string' && frame.message ? frame.message : 'SFTP channel closed');
  }
  if (frame.type === 'sftp_error') throw frameError(frame, 'SFTP operation failed');
}

async function waitForReady(ws: VirtualWebSocket, session: McpDriverSession, deadline: number): Promise<void> {
  for (;;) {
    const message = await ws.next(remainingMs(deadline));
    if (message === null) throw new Error('SSH session closed before it became ready');
    if (typeof message !== 'string') continue;
    const frame = parseFrame(message);
    if (!frame) continue;
    if (frame.type === 'ready') return;
    await handleControlFrame(session, frame);
  }
}

async function waitForSftpReady(ws: VirtualWebSocket, session: McpDriverSession, deadline: number): Promise<void> {
  for (;;) {
    const message = await ws.next(remainingMs(deadline));
    if (message === null) throw new Error('SSH session closed before SFTP was ready');
    if (typeof message !== 'string') continue;
    const frame = parseFrame(message);
    if (!frame) continue;
    if (frame.type === 'sftp_ready') return;
    await handleControlFrame(session, frame);
  }
}

export async function driveExec(ws: VirtualWebSocket, session: McpDriverSession, options: ExecOptions): Promise<ExecResult> {
  const deadline = Date.now() + options.timeoutMs;
  await waitForReady(ws, session, deadline);
  if (options.stdin !== undefined) {
    const input = new TextEncoder().encode(options.stdin);
    if (input.byteLength > MCP_EXEC_MAX_STDIN_BYTES) throw new Error('Exec standard input exceeds the MCP limit');
    for (let offset = 0; offset < input.byteLength; offset += EXEC_STDIN_CHUNK_BYTES) {
      await session.handleClientMessage(arrayBufferOf(input.slice(offset, offset + EXEC_STDIN_CHUNK_BYTES)));
    }
    await session.handleClientMessage(JSON.stringify({ type: 'exec_eof' }));
  }
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  let total = 0;
  let acknowledged = 0;
  for (;;) {
    const message = await ws.next(remainingMs(deadline));
    if (message === null) throw new Error('SSH session closed before the command completed');
    if (typeof message === 'string') {
      const frame = parseFrame(message);
      if (!frame) continue;
      if (frame.type === 'exec_result') {
        return {
          stdout: decodeUtf8(stdout),
          stderr: decodeUtf8(stderr),
          exitCode: typeof frame.exitCode === 'number' ? frame.exitCode : null,
          signal: typeof frame.signal === 'string' ? frame.signal : null,
        };
      }
      await handleControlFrame(session, frame);
      continue;
    }
    if (message.length < 1 || (message[0] !== 1 && message[0] !== 2)) throw new Error('Invalid exec output frame');
    const payload = message.subarray(1);
    if (payload.length === 0) continue;
    total += payload.length;
    if (total > MCP_EXEC_MAX_OUTPUT_BYTES) throw new Error('Exec output exceeds the MCP limit');
    (message[0] === 2 ? stderr : stdout).push(payload);
    if (total - acknowledged >= EXEC_ACK_WINDOW_BYTES) {
      acknowledged = total;
      await session.handleClientMessage(JSON.stringify({ type: 'exec_output_ack', bytes: acknowledged }));
    }
  }
}

async function sendSftp(session: McpDriverSession, frame: Record<string, unknown>): Promise<void> {
  await session.handleSFTPClientMessage(JSON.stringify(frame));
}

async function waitForUploadReady(
  ws: VirtualWebSocket, session: McpDriverSession, requestId: string, deadline: number,
): Promise<void> {
  for (;;) {
    const message = await ws.next(remainingMs(deadline));
    if (message === null) throw new Error('SSH session closed before upload started');
    if (typeof message !== 'string') continue;
    const frame = parseFrame(message);
    if (!frame) continue;
    if (frame.type === 'sftp_upload_ready' && frame.requestId === requestId) {
      if (frame.offset !== 0) throw new Error('Upload resume is not supported over MCP');
      return;
    }
    await handleControlFrame(session, frame);
  }
}

async function waitForUploadProgress(
  ws: VirtualWebSocket, session: McpDriverSession, requestId: string, expected: number, deadline: number,
): Promise<void> {
  for (;;) {
    const message = await ws.next(remainingMs(deadline));
    if (message === null) throw new Error('SSH session closed during upload');
    if (typeof message !== 'string') continue;
    const frame = parseFrame(message);
    if (!frame) continue;
    if (frame.type === 'sftp_upload_progress' && frame.requestId === requestId) {
      if (frame.loaded !== expected) throw new Error('Upload acknowledgement mismatch');
      return;
    }
    await handleControlFrame(session, frame);
  }
}

/** 在已就绪的 SSH 会话上附着 SFTP 虚拟通道并等待 sftp_ready（不等待 ready 帧）。 */
export async function attachSftpChannel(
  ws: VirtualWebSocket, session: McpDriverSession, timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  session.attachSFTPWebSocket(ws as unknown as WebSocket);
  await sendSftp(session, { type: 'sftp_init' });
  await waitForSftpReady(ws, session, deadline);
}

/**
 * 在已建立的无头/一次性 SSH 会话上附着 SFTP 通道并等待 sftp_ready。
 * 供 MCP 单次 SFTP 操作与后台目录导出复用。
 */
export async function initializeSftp(
  ws: VirtualWebSocket, session: McpDriverSession, timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  await waitForReady(ws, session, deadline);
  await attachSftpChannel(ws, session, timeoutMs);
}

export async function driveSftp(
  ws: VirtualWebSocket, session: McpDriverSession, operation: SftpOperation, options: SftpOptions,
): Promise<SftpResult> {
  const deadline = Date.now() + options.timeoutMs;
  await initializeSftp(ws, session, options.timeoutMs);

  if (operation.type === 'ls') {
    const requestId = crypto.randomUUID();
    await sendSftp(session, { type: 'sftp_list', requestId, path: operation.path });
    for (;;) {
      const message = await ws.next(remainingMs(deadline));
      if (message === null) throw new Error('SSH session closed before SFTP list completed');
      if (typeof message !== 'string') continue;
      const frame = parseFrame(message);
      if (!frame) continue;
      if (frame.type === 'sftp_list_result' && frame.requestId === requestId) {
        return {
          path: typeof frame.path === 'string' ? frame.path : operation.path,
          isTruncated: frame.isTruncated === true,
          entries: Array.isArray(frame.entries) ? frame.entries : [],
        };
      }
      await handleControlFrame(session, frame);
    }
  }

  if (operation.type === 'read') {
    const requestId = crypto.randomUUID();
    await sendSftp(session, { type: 'sftp_read_text', requestId, path: operation.path });
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const message = await ws.next(remainingMs(deadline));
      if (message === null) throw new Error('SSH session closed before SFTP read completed');
      if (typeof message !== 'string') {
        total += message.length;
        if (total > MCP_SFTP_MAX_FILE_BYTES) throw new Error('File exceeds the MCP transfer limit');
        chunks.push(message);
        continue;
      }
      const frame = parseFrame(message);
      if (!frame) continue;
      if (frame.type === 'sftp_read_text_result' && frame.requestId === requestId) {
        return {
          path: typeof frame.path === 'string' ? frame.path : operation.path,
          size: typeof frame.size === 'number' ? frame.size : total,
          mtime: typeof frame.mtime === 'number' ? frame.mtime : null,
          content: decodeUtf8(chunks),
        };
      }
      await handleControlFrame(session, frame);
    }
  }

  if (operation.type === 'get') {
    const requestId = crypto.randomUUID();
    await sendSftp(session, { type: 'sftp_download', requestId, path: operation.path, offset: 0 });
    const chunks: Uint8Array[] = [];
    let total = 0;
    let filename = operation.path.split('/').filter(Boolean).pop() || 'download';
    for (;;) {
      const message = await ws.next(remainingMs(deadline));
      if (message === null) throw new Error('SSH session closed before SFTP download completed');
      if (typeof message !== 'string') {
        total += message.length;
        if (total > MCP_SFTP_MAX_FILE_BYTES) throw new Error('File exceeds the MCP transfer limit');
        chunks.push(message);
        continue;
      }
      const frame = parseFrame(message);
      if (!frame) continue;
      if (frame.type === 'sftp_download_start') {
        if (typeof frame.filename === 'string' && frame.filename) filename = frame.filename;
        if (typeof frame.size === 'number' && frame.size > MCP_SFTP_MAX_FILE_BYTES) {
          try { await sendSftp(session, { type: 'sftp_download_cancel', requestId }); } catch { /* session is closing */ }
          throw new Error('File exceeds the MCP transfer limit');
        }
        continue;
      }
      if (frame.type === 'sftp_download_done' && frame.requestId === requestId) {
        return {
          path: operation.path, filename,
          size: typeof frame.size === 'number' ? frame.size : total,
          base64: encodeBase64(concatBytes(chunks)),
        };
      }
      await handleControlFrame(session, frame);
    }
  }

  const bytes = decodeBase64(operation.contentBase64);
  if (bytes.byteLength > MCP_SFTP_MAX_FILE_BYTES) throw new Error('File exceeds the MCP transfer limit');
  const requestId = crypto.randomUUID();
  await sendSftp(session, {
    type: 'sftp_upload_start', requestId, path: operation.path, size: bytes.byteLength, overwrite: operation.overwrite,
  });
  await waitForUploadReady(ws, session, requestId, deadline);
  let sent = 0;
  for (let offset = 0; offset < bytes.byteLength; offset += SFTP_CHUNK_BYTES) {
    const chunk = bytes.slice(offset, offset + SFTP_CHUNK_BYTES);
    sent += chunk.byteLength;
    await session.handleSFTPClientMessage(arrayBufferOf(chunk));
    await waitForUploadProgress(ws, session, requestId, sent, deadline);
  }
  await sendSftp(session, { type: 'sftp_upload_end', requestId });
  for (;;) {
    const message = await ws.next(remainingMs(deadline));
    if (message === null) throw new Error('SSH session closed before upload completed');
    if (typeof message !== 'string') continue;
    const frame = parseFrame(message);
    if (!frame) continue;
    if (frame.type === 'sftp_upload_complete' && frame.requestId === requestId) {
      return {
        path: typeof frame.path === 'string' ? frame.path : operation.path,
        size: typeof frame.size === 'number' ? frame.size : bytes.byteLength,
      };
    }
    await handleControlFrame(session, frame);
  }
}
