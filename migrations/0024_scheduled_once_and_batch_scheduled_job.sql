-- Q4 定时任务增强 + B6 批量历史导出：
-- 1) scheduled_jobs 支持一次性 at 调度（schedule_type='once'，run_at 为 UTC 毫秒时间戳）：
--    interval/cron 行与旧行 run_at 保持 NULL；
-- 2) batch_jobs 记录定时任务来源（scheduled_job_id 可空）：
--    定时任务运行（含手动立即执行）写入任务 ID；手动批量执行与旧行保持 NULL（不回填旧数据）；
--    任务级运行历史与 7 天成功率按 (account_id, scheduled_job_id, created_at) 聚合。

ALTER TABLE scheduled_jobs ADD COLUMN run_at INTEGER;

ALTER TABLE batch_jobs ADD COLUMN scheduled_job_id TEXT;

CREATE INDEX IF NOT EXISTS batch_jobs_scheduled_job
  ON batch_jobs(account_id, scheduled_job_id, created_at DESC);
