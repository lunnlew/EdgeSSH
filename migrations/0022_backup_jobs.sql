-- 云端加密备份（C5）：每次快照先写 R2（backups/<accountId>/<jobId>.json），再在 backup_jobs 记录
-- 元数据（时间、大小、结果）。定时与手动触发共用本表；保留份数清理只删除旧行与对应 R2 对象，
-- 不在普通请求路径产生逐请求 D1 写入。
CREATE TABLE IF NOT EXISTS backup_jobs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  status TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  host_count INTEGER NOT NULL DEFAULT 0,
  keychain_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS backup_jobs_account_created
  ON backup_jobs(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS backup_jobs_status_created
  ON backup_jobs(status, created_at);
