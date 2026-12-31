/**
 * 后台大目录导出执行器（在 SSHSessionDO 的 state.waitUntil 内运行）：
 * 复用 ConnectionPipeline 建立无头 SSH 会话与 SFTP 通道，按任务配置的上限扫描目录，
 * 用 store 模式 ZIP 流式写入 BACKUPS R2 桶的 exports/ 前缀，并把进度/终态写回 D1。
 *
 * - 内存有界：扫描只保留目录树元数据；文件正文按 64 KiB 分块边读边写入；
 *   上传前经固定 1 MiB 分块的 AES-256-GCM 流式加密（随机 per-export 文件密钥用 ENCRYPTION_KEY[S]
 *   包装后存入 D1），R2 中只保存密文，不落盘明文 ZIP。
 * - 取消：流式 pull 定期查询 D1 任务状态；取消路由把状态改为 cancelled 后，这里抛出取消错误、
 *   中止读取并删除可能写入的半成品对象。
 * - 失败清理：任何错误都会删除 R2 对象并把任务标记为 failed（保留可读错误信息）。
 */
import type { Env, SSHConnectionConfig, SSHSessionHooks } from '../types.ts';
import type { ConnectionPipeline } from './connection-pipeline.ts';
import type { SSHSession } from './session.ts';
import { VirtualWebSocket, attachSftpChannel } from './mcp-driver.ts';
import {
  FOLDER_EXPORT_ENCRYPTION_V1,
  FOLDER_EXPORT_KEY_SIZE,
  FOLDER_EXPORT_SALT_SIZE,
  createFolderExportEncryptStream,
  folderExportEncryptedSize,
  importFolderExportKey,
  wrapFolderExportKey,
} from '../exports/folder-export-crypto.ts';

const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;
const DEFAULT_SFTP_READY_TIMEOUT_MS = 60_000;
const DEFAULT_CANCEL_CHECK_MS = 1000;
const DEFAULT_PROGRESS_INTERVAL_MS = 500;
const ERROR_MESSAGE_LIMIT = 300;

export class FolderExportCancelledError extends Error {
  constructor() {
    super('导出任务已取消。');
    this.name = 'FolderExportCancelledError';
  }
}

export interface FolderExportRunTask {
  id: string;
  accountId: string;
  hostId: string;
  path: string;
  objectKey: string;
  maxBytes: number;
  maxFiles: number;
  /** 就绪后的保留时长（毫秒），由 Worker 侧配额配置决定。 */
  retentionMs: number;
}

export interface FolderExportRunOptions {
  cancelCheckMs?: number;
  progressIntervalMs?: number;
  connectTimeoutMs?: number;
  sftpReadyTimeoutMs?: number;
  now?: () => number;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, ERROR_MESSAGE_LIMIT) || '导出失败。';
}

async function waitForSessionReady(
  ready: Promise<void>, closed: Promise<void>, timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      ready,
      closed.then(() => { throw new Error('SSH 会话在导出开始前已断开。'); }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('连接 SSH 超时。')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runFolderExportTask(
  env: Env,
  pipeline: ConnectionPipeline,
  config: SSHConnectionConfig,
  task: FolderExportRunTask,
  options: FolderExportRunOptions = {},
): Promise<void> {
  const now = options.now ?? (() => Date.now());
  const cancelCheckMs = options.cancelCheckMs ?? DEFAULT_CANCEL_CHECK_MS;
  const progressIntervalMs = options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const sftpReadyTimeoutMs = options.sftpReadyTimeoutMs ?? DEFAULT_SFTP_READY_TIMEOUT_MS;
  const bucket = env.BACKUPS;
  if (!bucket) {
    await env.DB.prepare(
      `UPDATE folder_exports SET status = 'failed', error = ?, finished_at = ?, expires_at = ?, updated_at = ?
       WHERE id = ? AND account_id = ? AND status IN ('pending', 'running')`,
    ).bind('后台导出未配置：需要绑定 BACKUPS R2 桶。', now(), now() + task.retentionMs, now(), task.id, task.accountId)
      .run().catch(() => undefined);
    return;
  }

  const startedAt = now();
  const transition = await env.DB.prepare(
    `UPDATE folder_exports SET status = 'running', started_at = ?, updated_at = ?
     WHERE id = ? AND account_id = ? AND status = 'pending'`,
  ).bind(startedAt, startedAt, task.id, task.accountId).run();
  if (!transition.meta?.changes) return;

  let finished = false;
  let closed = false;
  let ssh: SSHSession | null = null;
  const abort = new AbortController();
  const ws = new VirtualWebSocket();
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => { resolveClosed = resolve; });
  const hooks: SSHSessionHooks = {
    label: 'target',
    onClose: () => {
      if (!finished) {
        closed = true;
        try { ws.close(1000, 'SSH session closed'); } catch { /* already closed */ }
        abort.abort();
      }
      resolveClosed();
    },
  };

  let latestBytes = 0;
  let latestFiles = 0;
  let written = 0;
  let lastCheckAt = -Infinity;
  let lastProgressAt = -Infinity;

  try {
    ssh = await pipeline.establishHeadless(config, task.accountId, hooks, {
      hostId: task.hostId,
      signal: abort.signal,
    });
    await waitForSessionReady(ssh.ready, closedPromise, connectTimeoutMs);
    if (closed) throw new Error('SSH 会话已断开。');
    await attachSftpChannel(ws, ssh, sftpReadyTimeoutMs);
    if (closed) throw new Error('SSH 会话已断开。');

    const stream = await ssh.openFolderExport(task.path, {
      maxBytes: task.maxBytes,
      maxFiles: task.maxFiles,
      assertActive: () => {
        if (closed) throw new Error('SSH 会话已断开。');
        if (abort.signal.aborted) throw new FolderExportCancelledError();
      },
      onProgress: (bytes, files) => {
        latestBytes = bytes;
        latestFiles = files;
      },
    });
    if (closed) throw new Error('SSH 会话已断开。');

    const metadata = await env.DB.prepare(
      `UPDATE folder_exports SET root_name = ?, file_count = ?, size_bytes = ?, updated_at = ?
       WHERE id = ? AND account_id = ? AND status = 'running'`,
    ).bind(stream.rootName, stream.fileCount, stream.size, now(), task.id, task.accountId).run();
    if (!metadata.meta?.changes) throw new FolderExportCancelledError();

    const updateProgress = async (bytes: number, files: number): Promise<boolean> => {
      const result = await env.DB.prepare(
        `UPDATE folder_exports SET processed_bytes = ?, processed_files = ?, updated_at = ?
         WHERE id = ? AND account_id = ? AND status = 'running'`,
      ).bind(bytes, files, now(), task.id, task.accountId).run();
      return Boolean(result.meta?.changes);
    };
    const isStillRunning = async (): Promise<boolean> => {
      const row = await env.DB.prepare(
        'SELECT status FROM folder_exports WHERE id = ? AND account_id = ?',
      ).bind(task.id, task.accountId).first<{ status: string }>();
      return row?.status === 'running';
    };

    const source = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await stream.chunks.next();
          if (next.done) {
            controller.close();
            return;
          }
          const chunk = next.value;
          written += chunk.length;
          const current = now();
          if (current - lastCheckAt >= cancelCheckMs) {
            lastCheckAt = current;
            if (!(await isStillRunning())) throw new FolderExportCancelledError();
          }
          if (current - lastProgressAt >= progressIntervalMs) {
            lastProgressAt = current;
            const persisted = await updateProgress(Math.max(latestBytes, written), latestFiles);
            if (!persisted) throw new FolderExportCancelledError();
          }
          controller.enqueue(chunk);
        } catch (error) {
          try { controller.error(error); } catch { /* stream already errored */ }
        }
      },
      async cancel() {
        try { await stream.chunks.return(undefined); } catch { /* ignore */ }
      },
    });

    // 每个导出任务使用独立随机文件密钥：明文仅存在于内存；包装后的密钥随任务行写入 D1，
    // R2 对象只保存密文。生成/包装失败会让任务进入 failed（不降级为明文上传）。
    const fileKeyBytes = crypto.getRandomValues(new Uint8Array(FOLDER_EXPORT_KEY_SIZE));
    let fileKey: CryptoKey;
    let wrappedKey: string;
    try {
      wrappedKey = await wrapFolderExportKey(fileKeyBytes, env, task.accountId, task.id);
      fileKey = await importFolderExportKey(fileKeyBytes);
    } finally {
      fileKeyBytes.fill(0);
    }
    const salt = crypto.getRandomValues(new Uint8Array(FOLDER_EXPORT_SALT_SIZE));
    const encryptedSize = folderExportEncryptedSize(stream.size);
    const encrypted = createFolderExportEncryptStream(source, {
      key: fileKey,
      salt,
      accountId: task.accountId,
      taskId: task.id,
      plaintextSize: stream.size,
    });

    // R2 对未知长度的 ReadableStream 可能拒绝；密文总长度由 ZIP 明文长度与固定分块精确计算，
    // 运行时支持 FixedLengthStream 时用密文总长度包装，测试环境无该全局时直接传入流。
    let uploadBody: ReadableStream<Uint8Array> = encrypted;
    if (typeof FixedLengthStream !== 'undefined') {
      const fixed = new FixedLengthStream(encryptedSize);
      void encrypted.pipeTo(fixed.writable).catch(() => undefined);
      uploadBody = fixed.readable;
    }

    const object = await bucket.put(task.objectKey, uploadBody, {
      httpMetadata: { contentType: 'application/octet-stream' },
      customMetadata: { accountId: task.accountId, taskId: task.id },
    });
    if (written !== stream.size) throw new Error('ZIP 输出大小与声明不一致。');
    const finishedAt = now();
    const expiresAt = finishedAt + task.retentionMs;
    const readyResult = await env.DB.prepare(
      `UPDATE folder_exports SET status = 'ready', size_bytes = ?, encryption = ?, encryption_key = ?,
        encrypted_size_bytes = ?, processed_bytes = ?, processed_files = ?,
        file_count = ?, root_name = ?, etag = ?, error = NULL, finished_at = ?, expires_at = ?, updated_at = ?
       WHERE id = ? AND account_id = ? AND status = 'running'`,
    ).bind(
      stream.size, FOLDER_EXPORT_ENCRYPTION_V1, wrappedKey, encryptedSize,
      written, stream.fileCount, stream.fileCount, stream.rootName, object?.etag ?? null,
      finishedAt, expiresAt, finishedAt, task.id, task.accountId,
    ).run();
    if (!readyResult.meta?.changes) {
      // 任务在写入完成前被取消/清理：删除刚写入的对象，保持已有终态。
      await bucket.delete(task.objectKey).catch(() => undefined);
      return;
    }
  } catch (error) {
    const current = await env.DB.prepare(
      'SELECT status FROM folder_exports WHERE id = ? AND account_id = ?',
    ).bind(task.id, task.accountId).first<{ status: string }>().catch(() => null);
    await bucket.delete(task.objectKey).catch(() => undefined);
    const finishedAt = now();
    const persistedBytes = Math.max(latestBytes, written);
    const cancelled = error instanceof FolderExportCancelledError || current?.status === 'cancelled';
    if (cancelled) {
      if (current?.status === 'cancelled') {
        await env.DB.prepare(
          `UPDATE folder_exports SET error = ?, processed_bytes = ?, processed_files = ?, updated_at = ?
           WHERE id = ? AND account_id = ? AND status = 'cancelled'`,
        ).bind('已取消。', persistedBytes, latestFiles, finishedAt, task.id, task.accountId).run().catch(() => undefined);
      } else {
        await env.DB.prepare(
          `UPDATE folder_exports SET status = 'cancelled', error = ?, processed_bytes = ?, processed_files = ?,
            finished_at = ?, expires_at = ?, updated_at = ?
           WHERE id = ? AND account_id = ? AND status IN ('pending', 'running')`,
        ).bind(
          '已取消。', persistedBytes, latestFiles, finishedAt, finishedAt + task.retentionMs, finishedAt,
          task.id, task.accountId,
        ).run().catch(() => undefined);
      }
    } else {
      await env.DB.prepare(
        `UPDATE folder_exports SET status = 'failed', error = ?, processed_bytes = ?, processed_files = ?,
          finished_at = ?, expires_at = ?, updated_at = ?
         WHERE id = ? AND account_id = ? AND status IN ('pending', 'running')`,
      ).bind(
        errorMessage(error), persistedBytes, latestFiles, finishedAt, finishedAt + task.retentionMs, finishedAt,
        task.id, task.accountId,
      ).run().catch(() => undefined);
    }
  } finally {
    finished = true;
    if (ssh) {
      try { ssh.close(true); } catch { /* already closed */ }
    }
    try { ws.close(1000, 'export finished'); } catch { /* already closed */ }
  }
}
