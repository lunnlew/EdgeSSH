-- 定时任务（N-1）：仅在 Cron Trigger 触发时写入，不增加普通请求的 D1 写入。
-- cron_state 记录每个任务的最近执行时间/状态，用于按配置间隔跳过未到期任务；
-- cron_host_status 保存主机离线探测的连续失败计数与聚合状态（不是每请求更新）。
CREATE TABLE IF NOT EXISTS cron_state (
  task TEXT PRIMARY KEY,
  last_run_at INTEGER NOT NULL,
  last_status TEXT,
  last_summary TEXT
);

CREATE TABLE IF NOT EXISTS cron_host_status (
  host_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  status TEXT NOT NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER NOT NULL,
  last_detail TEXT,
  offline_since INTEGER
);

CREATE INDEX IF NOT EXISTS cron_host_status_status ON cron_host_status(status, last_checked_at);
