-- 定时批量执行（C3）：用户可编排的定时运维任务（内联命令或已保存 Runbook + 主机集）。
-- Workers Cron Trigger（*/5）只做轻量 due 读取并投递到 ScheduledJobsDO（SQLite 后端，
-- Free 套餐 Cron Trigger 10ms CPU 上限内不内联执行批量 SSH fan-out）；实际批量执行在
-- DO alarm 内完成（DO 每请求 CPU 30s、alarm 墙钟 15min），结果复用 C2 的
-- batch_jobs/batch_job_hosts（经 last_job_id 关联，可在网页历史页回溯），
-- 每次运行状态写入 cron_state（task = 'scheduled:<jobId>'）。
-- 命令/Runbook 引用与参数经 AES-256-GCM（复用 v2 密钥体系，AAD 绑定账户与任务 ID）加密存放，
-- 明文列只保存单行命令摘要（command_name，与 batch_jobs.command_name 同规则）。

CREATE TABLE IF NOT EXISTS scheduled_jobs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  command_name TEXT NOT NULL,
  schedule_type TEXT NOT NULL,          -- 'interval' | 'cron'
  interval_minutes INTEGER,             -- interval 模式：1..10080 分钟
  cron_expr TEXT,                       -- cron 模式：5 字段 UTC 表达式
  enabled INTEGER NOT NULL DEFAULT 1,
  host_ids TEXT NOT NULL,               -- JSON 数组（创建时已解析为主机 ID）
  encrypted_payload TEXT NOT NULL,      -- { command?, runbookId?, params? } 加密载荷
  concurrency INTEGER NOT NULL DEFAULT 4,
  timeout_ms INTEGER NOT NULL DEFAULT 120000,
  task_timeout_ms INTEGER NOT NULL DEFAULT 30000,
  max_output_bytes INTEGER NOT NULL DEFAULT 65536,
  dangerous_confirmed INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_run_at INTEGER,
  last_job_id TEXT,
  last_status TEXT,                     -- 'ok' | 'failed' | 'refused'
  last_error TEXT,
  next_run_at INTEGER,                  -- 禁用或调度不可用时为 NULL
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS scheduled_jobs_due
  ON scheduled_jobs(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS scheduled_jobs_account
  ON scheduled_jobs(account_id, updated_at DESC);
