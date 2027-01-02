/**
 * 后台大目录导出执行器（已停用）：
 * 原实现依赖 R2 存储桶保存加密 ZIP 导出对象；本次部署去 R2 后功能停用，
 * 执行器仅把 pending/running 任务标记为 failed，不建立 SSH/SFTP 连接、不写任何存储。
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
  _pipeline: ConnectionPipeline,
  _config: SSHConnectionConfig,
  task: FolderExportRunTask,
  options: FolderExportRunOptions = {},
): Promise<void> {
  const now = options.now ?? (() => Date.now());
  // R2 存储已停用（后台导出功能停用）：不再建立 SSH/SFTP 连接或写入任何存储，直接将任务标记失败。
  await env.DB.prepare(
    `UPDATE folder_exports SET status = 'failed', error = ?, finished_at = ?, expires_at = ?, updated_at = ?
     WHERE id = ? AND account_id = ? AND status IN ('pending', 'running')`,
  ).bind('大目录后台导出功能已停用：部署不再使用 R2 存储。', now(), now() + task.retentionMs, now(), task.id, task.accountId)
    .run().catch(() => undefined);
}
