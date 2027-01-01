-- 主机健康历史（N-6）：按天聚合在线率/延迟分位/离线事件，仅由 Cron 驱动的 DO 聚合批量落库。
-- 不保存主机地址、凭据或逐次探测原始记录；历史查询按 (account_id, host_id, day/started_at) 索引读取。
CREATE TABLE IF NOT EXISTS host_health_daily (
  host_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  day TEXT NOT NULL,
  samples INTEGER NOT NULL DEFAULT 0,
  online_samples INTEGER NOT NULL DEFAULT 0,
  offline_samples INTEGER NOT NULL DEFAULT 0,
  unknown_samples INTEGER NOT NULL DEFAULT 0,
  latency_count INTEGER NOT NULL DEFAULT 0,
  latency_sum INTEGER NOT NULL DEFAULT 0,
  latency_min INTEGER,
  latency_max INTEGER,
  latency_hist TEXT NOT NULL DEFAULT '[]',
  offline_events INTEGER NOT NULL DEFAULT 0,
  offline_ms INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (host_id, day)
);

CREATE INDEX IF NOT EXISTS host_health_daily_account_host_day
  ON host_health_daily(account_id, host_id, day);

CREATE TABLE IF NOT EXISTS host_health_events (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  samples INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  scope TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS host_health_events_account_host_started
  ON host_health_events(account_id, host_id, started_at DESC);

CREATE TABLE IF NOT EXISTS host_health_state (
  host_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unknown',
  consecutive_offline INTEGER NOT NULL DEFAULT 0,
  offline_alerted INTEGER NOT NULL DEFAULT 0,
  degraded_alerted INTEGER NOT NULL DEFAULT 0,
  last_degraded_alert_at INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER NOT NULL DEFAULT 0,
  last_latency_ms INTEGER,
  last_detail TEXT,
  open_event_id TEXT,
  open_event_started_at INTEGER,
  open_event_last_at INTEGER,
  open_event_samples INTEGER NOT NULL DEFAULT 0,
  open_event_detail TEXT,
  open_event_scope TEXT,
  recent_statuses TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS host_health_state_account_checked
  ON host_health_state(account_id, last_checked_at);

CREATE TABLE IF NOT EXISTS host_health_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
