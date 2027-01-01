/**
 * Wire messages exchanged with the browser and CLI. These types are erased at
 * runtime; the Worker and browser still validate every untrusted message before
 * acting on it. Keeping the shapes in one module prevents one side of a channel
 * from drifting when fields are added or renamed.
 */

export interface ResourceUsage {
  usedBytes: number;
  totalBytes: number;
  percent: number;
}

// Network interface samples from a single top-monitor tick. The server emits
// one row per non-virtual interface (cumulative rx/tx byte counters, capped at
// MAX_NETWORK_INTERFACES rows); the frontend differentiates successive samples
// of the selected interface with a local clock to compute upload/download rate.
export interface NetworkSample {
  iface: string;
  rxBytes: number;
  txBytes: number;
}

export interface ProcessMetrics {
  cpuPercent: number | null;
  loadAverage: [number, number, number] | null;
  memory: ResourceUsage | null;
  swap: ResourceUsage | null;
  network: NetworkSample[] | null;
}

export interface ProcessEntry {
  pid: number;
  user: string;
  memoryBytes: number | null;
  memoryPercent: number | null;
  cpuPercent: number | null;
  state: string;
  time: string;
  command: string;
}

export interface ProcessSnapshot {
  metrics: ProcessMetrics;
  processes: ProcessEntry[];
  timestamp: number;
}

export interface ProcessSnapshotMessage extends ProcessSnapshot {
  type: 'process_snapshot';
}

export interface ProcessKillResultMessage {
  type: 'process_kill_result';
  pid: number;
  requestId: string;
  ok: boolean;
  exitStatus: number | null;
  stdout: string;
  stderr: string;
}

export type ProcessLogSource = 'auto' | 'journal' | 'file';

export type ProcessLogErrorCode =
  | 'invalid_request'
  | 'path_not_allowed'
  | 'tool_missing'
  | 'not_found'
  | 'permission_denied'
  | 'limit'
  | 'timeout'
  | 'internal';

export type ProcessLogEndReason = 'complete' | 'stopped' | 'closed' | 'limit';

export type ProcessClientMessage =
  | { type: 'ping' }
  | { type: 'process_start' }
  | { type: 'process_stop' }
  | { type: 'process_kill'; pid: number; requestId: string }
  | {
    type: 'process_logs';
    requestId: string;
    pid: number;
    lines?: number;
    follow?: boolean;
    source?: ProcessLogSource;
    path?: string;
  }
  | { type: 'process_logs_stop'; requestId: string };

export type ProcessServerMessage =
  | { type: 'pong' }
  | { type: 'process_ready' }
  | ProcessSnapshotMessage
  | ProcessKillResultMessage
  | {
    type: 'process_logs_start';
    requestId: string;
    pid: number;
    source: 'journal' | 'file';
    target: string;
    follow: boolean;
  }
  | { type: 'process_logs_chunk'; requestId: string; data: string; truncated?: boolean }
  | { type: 'process_logs_end'; requestId: string; reason: ProcessLogEndReason }
  | { type: 'process_logs_error'; requestId: string; code: ProcessLogErrorCode; message: string }
  | { type: 'process_error'; message: string };

export interface SftpUploadStartMessage {
  type: 'sftp_upload_start';
  requestId: string;
  path: string;
  size: number;
  overwrite: boolean;
  expectedMtime?: number | null;
  /** 源文件 mtime（Unix 秒）；上传完成后尽力用 SETSTAT 设置远端时间，不参与冲突校验。 */
  sourceMtime?: number;
  resume?: boolean;
  uploadId?: string;
  permissions?: number;
}

export interface SftpDownloadMessage {
  type: 'sftp_download';
  requestId: string;
  path: string;
  offset: number;
  expectedSize?: number | null;
  expectedMtime?: number | null;
}

export type SftpClientMessage =
  | { type: 'ping' }
  | { type: 'sftp_init' }
  | { type: 'sftp_close' }
  | { type: 'sftp_list'; requestId: string; path: string }
  | { type: 'sftp_search'; requestId: string; path: string; query: string }
  | { type: 'sftp_search_cancel'; requestId: string }
  | { type: 'sftp_read_text'; requestId: string; path: string }
  | { type: 'sftp_download_cancel'; requestId: string }
  | { type: 'sftp_upload_end'; requestId: string }
  | { type: 'sftp_upload_cancel'; requestId: string }
  | SftpDownloadMessage
  | SftpUploadStartMessage
  | { type: 'sftp_delete' | 'sftp_rmdir' | 'sftp_rmtree' | 'sftp_mkdir' | 'sftp_mkdirp'; requestId: string; path: string }
  | { type: 'sftp_rename'; requestId: string; oldPath: string; newPath: string }
  | { type: 'sftp_chmod'; requestId: string; path: string; mode: number }
  | { type: 'sftp_chown'; requestId: string; path: string; uid?: number; gid?: number }
  | { type: 'sftp_extract'; requestId: string; path: string; targetDir?: string }
  | { type: 'sftp_readlink'; requestId: string; path: string }
  | { type: 'sftp_symlink'; requestId: string; linkPath: string; target: string }
  | { type: 'sftp_raw_init' }
  | { type: 'sftp_raw_output_ack'; bytes: number }
  | { type: 'sftp_raw_eof' }
  | { type: 'sftp_raw_close' };

export interface SftpListEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number | string;
  mtime: number;
  permissions: string;
  permissionsRaw: number;
  uid?: number;
  gid?: number;
  owner?: string;
  group?: string;
  /** 符号链接目标（来自 longname 或 READLINK）。 */
  target?: string;
}

export interface SftpSearchMatch {
  /** 相对搜索根目录的路径，用作列表显示名称。 */
  name: string;
  /** 完整远端路径，可直接用于打开、下载与管理。 */
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size?: number | string;
  mtime?: number;
  target?: string;
}

export type SftpServerMessage =
  | { type: 'pong' }
  | { type: 'sftp_ready'; version: number; cwd?: string }
  | { type: 'sftp_closed'; message: string }
  | { type: 'sftp_list_result'; requestId: string; path: string; isTruncated: boolean; entries: SftpListEntry[] }
  | {
    type: 'sftp_search_progress'; requestId: string; visited: number; matches: number; depth: number;
    maxDepth: number; maxResults: number; maxDurationMs: number;
  }
  | { type: 'sftp_search_result'; requestId: string; path: string; query: string; matches: SftpSearchMatch[]; visited: number; durationMs: number }
  | { type: 'sftp_search_cancelled'; requestId: string }
  | { type: 'sftp_readlink_result'; requestId: string; path: string; target: string }
  | { type: 'sftp_symlink_result'; requestId: string; linkPath: string; target: string; resolvedTarget: string; success: true }
  | { type: 'sftp_read_text_start'; requestId: string; path: string }
  | { type: 'sftp_read_text_result'; requestId: string; path: string; size: number; mtime: number | null }
  | {
    /** 任务进入等待队列；position 从 1 开始，不含正在执行的活跃任务。 */
    type: 'sftp_download_queued'; requestId: string; position: number; queueLength: number;
  }
  | { type: 'sftp_download_active'; requestId: string }
  | {
    type: 'sftp_download_start'; requestId: string; filename: string; offset: number;
    size?: number; mtime?: number; permissions?: number;
  }
  | { type: 'sftp_download_progress'; requestId: string; loaded: number; total?: number }
  | { type: 'sftp_download_done'; requestId: string; filename: string; size: number }
  | { type: 'sftp_download_cancelled' | 'sftp_upload_cancelled'; requestId: string }
  | { type: 'sftp_upload_ready'; requestId: string; path: string; size: number; offset: number; maxInFlightChunks: number }
  | { type: 'sftp_upload_progress'; requestId: string; loaded: number; total: number }
  | { type: 'sftp_upload_complete'; requestId: string; path: string; size: number; mtime?: number }
  | { type: 'sftp_delete_result' | 'sftp_rmdir_result' | 'sftp_mkdir_result' | 'sftp_mkdirp_result'; requestId: string; path: string; success: true }
  | { type: 'sftp_rmtree_result'; requestId: string; path: string; success: true; deleted: number }
  | { type: 'sftp_rename_result'; requestId: string; oldPath: string; newPath: string; success: true }
  | { type: 'sftp_chmod_result'; requestId: string; path: string; mode: number; success: true }
  | { type: 'sftp_chown_result'; requestId: string; path: string; uid: number; gid: number; success: true }
  | {
    type: 'sftp_extract_progress'; requestId: string; processed: number; total: number;
    bytes: number; totalBytes: number;
  }
  | {
    type: 'sftp_extract_result'; requestId: string; path: string; targetDir: string;
    entries: number; bytes: number; success: true;
  }
  | { type: 'sftp_raw_ready'; creditBytes: number }
  | { type: 'sftp_raw_credit'; bytes: number }
  | { type: 'sftp_raw_eof' }
  | { type: 'sftp_raw_close'; exitCode: number; signal?: string }
  | { type: 'sftp_raw_stderr'; data: string; bytes: number }
  | {
    type: 'sftp_error'; requestId?: string; operation: string; code?: number;
    /** 受控错误码（如 chown_permission_denied / chown_unsupported / extract_path_traversal）。 */
    errorCode?: string;
    reason?: string; conflict?: boolean; message: string;
  };
