-- 批量执行历史持久化（C2）：每次 POST /api/batch/exec 聚合落一条任务摘要（batch_jobs）
-- 与每主机一行结果（batch_job_hosts），供网页「历史」标签与分页查询回溯、排查与审计取证。
-- 输出仅保存截断后的摘要（每流 ≤ 32 KiB，合计 ≤ 现有 64/256 KiB 输出上限），
-- 完整输出仍只在当次响应内存中返回，不写入 D1。
-- 保留期由 BATCH_HISTORY_RETENTION_DAYS 控制（默认 30 天），过期任务按有界删除清理，
-- 不在写入路径附带全量 DELETE，避免超出 D1 子请求与配额。

CREATE TABLE IF NOT EXISTS batch_jobs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  source TEXT NOT NULL,
  command_name TEXT NOT NULL,
  host_count INTEGER NOT NULL,
  ok_count INTEGER NOT NULL,
  failed_count INTEGER NOT NULL,
  skipped_count INTEGER NOT NULL,
  timed_out INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS batch_jobs_account_created
  ON batch_jobs(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS batch_jobs_expires_at
  ON batch_jobs(expires_at);

CREATE TABLE IF NOT EXISTS batch_job_hosts (
  job_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  host_name TEXT NOT NULL,
  ok INTEGER NOT NULL,
  exit_code INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  stdout TEXT,
  stderr TEXT,
  truncated INTEGER NOT NULL DEFAULT 0,
  skipped TEXT,
  timed_out INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, host_id)
);

CREATE INDEX IF NOT EXISTS batch_job_hosts_account_host
  ON batch_job_hosts(account_id, host_id);
