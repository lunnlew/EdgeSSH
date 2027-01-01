-- C7 告警渠道与事件路由：账户级 UI 配置的告警渠道。
-- url_encrypted / token_encrypted 使用现有 v2 信封（AES-256-GCM + ENCRYPTION_KEYS 轮换，
-- AAD 绑定 account_id 与 `alert-channel:<id>:url|token`），D1 不保存明文 URL 或令牌。
-- events 为 JSON 数组，保存该渠道订阅的告警事件类型（路由）；enabled=0 的渠道不参与发送。
-- chat_id 不是凭据（Telegram 目标会话标识），明文保存以便编辑回显；模板与扩展字段为 JSON 文本。
-- 每账户渠道数量上限（默认 10）由应用层在写入时校验。
CREATE TABLE IF NOT EXISTS alert_channels (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  url_encrypted TEXT NOT NULL,
  token_encrypted TEXT,
  chat_id TEXT,
  template TEXT,
  extra TEXT,
  events TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_test_at INTEGER,
  last_result TEXT
);

CREATE INDEX IF NOT EXISTS alert_channels_account
  ON alert_channels(account_id, created_at);

CREATE INDEX IF NOT EXISTS alert_channels_account_enabled
  ON alert_channels(account_id, enabled);
