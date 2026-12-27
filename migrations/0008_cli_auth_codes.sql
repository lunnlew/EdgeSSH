-- 记录已兑换的 CLI 一次性授权码哈希，防止同一授权码被重复兑换；过期行在兑换时清理。
CREATE TABLE IF NOT EXISTS cli_auth_codes (
  code_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
