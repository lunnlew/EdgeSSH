-- 大目录异步打包导出（B2）：突破 64 MiB 同步目录 ZIP 上限。
-- 任务元数据存 D1；最终 ZIP 以 store 模式流式写入 BACKUPS R2 桶的 exports/ 前缀，
-- 与 backups/ 快照前缀互不干扰。任务按账户隔离，过期对象由路由触发的有界惰性清理删除
-- （不新增 Cron Trigger），状态机：pending → running → ready / failed / cancelled / expired。
CREATE TABLE IF NOT EXISTS folder_exports (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  path TEXT NOT NULL,
  root_name TEXT NOT NULL DEFAULT '',
  object_key TEXT NOT NULL,
  status TEXT NOT NULL,
  max_bytes INTEGER NOT NULL,
  max_files INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  processed_bytes INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  processed_files INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  etag TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS folder_exports_account_created
  ON folder_exports(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS folder_exports_expires
  ON folder_exports(expires_at);
