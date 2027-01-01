-- D2 事件 Webhook 订阅与出箱投递：账户级审计事件外发。
-- url_encrypted / secret_encrypted 使用现有 v2 信封（AES-256-GCM + ENCRYPTION_KEYS 轮换，
-- AAD 绑定 account_id 与 `event-subscription:<id>:url` / `event-subscription:<id>:secret`，
-- 与 alert-channel:<id>:url|token 并列），D1 不保存明文 URL 或签名密钥。
-- events 为 JSON 数组：元素为 AUDIT_ACTIONS 中的动作名，或 '*' 表示全部；上限 64 项。
-- 每账户订阅数量上限（默认 10）由应用层在写入 SQL 中原子校验。
CREATE TABLE IF NOT EXISTS event_subscriptions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  url_encrypted TEXT NOT NULL,
  secret_encrypted TEXT NOT NULL,
  events TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_delivery_at INTEGER,
  last_status TEXT
);

CREATE INDEX IF NOT EXISTS event_subscriptions_account
  ON event_subscriptions(account_id, created_at);

CREATE INDEX IF NOT EXISTS event_subscriptions_account_enabled
  ON event_subscriptions(account_id, enabled);

-- 出箱表：审计写入成功后尽力入箱，由 */5 Cron 排空投递。
-- 只存审计记录本身的字段（不含任何凭据/URL/secret）；event_id 关联 audit_log.id，
-- UNIQUE(account_id, event_id) 防止重复入箱。
-- status 取值 pending | delivered | failed；attempts 为已尝试次数，next_attempt_at 为下次可投递时间（毫秒）。
CREATE TABLE IF NOT EXISTS event_outbox (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  source TEXT,
  details TEXT,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  last_error TEXT,
  delivered_at INTEGER,
  UNIQUE(account_id, event_id)
);

CREATE INDEX IF NOT EXISTS event_outbox_status_next
  ON event_outbox(status, next_attempt_at);

CREATE INDEX IF NOT EXISTS event_outbox_account_created
  ON event_outbox(account_id, created_at);
