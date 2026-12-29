-- 一次性恢复码：只保存加盐域分离后的 SHA-256 摘要，使用后写入 used_at 作废。
CREATE TABLE IF NOT EXISTS recovery_codes (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE INDEX IF NOT EXISTS recovery_codes_owner ON recovery_codes(account_id, used_at);
CREATE UNIQUE INDEX IF NOT EXISTS recovery_codes_owner_hash ON recovery_codes(account_id, code_hash);
