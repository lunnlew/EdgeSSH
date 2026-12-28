-- CLI 令牌只保存 SHA-256 摘要与独立元数据；明文仅在创建时返回一次。
CREATE TABLE IF NOT EXISTS cli_tokens (
  token_hash TEXT PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  username TEXT NOT NULL,
  name TEXT NOT NULL,
  actions TEXT NOT NULL,
  host_ids TEXT,
  auth_revision INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS cli_tokens_account_created ON cli_tokens (account_id, created_at DESC);
