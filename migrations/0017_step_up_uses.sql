-- Step-up 令牌单次使用：每个令牌 jti 仅使用一次，5 分钟过期后自动失效。
-- 结构：jti (token随机签发的 ID) + account_id + expires_at（签发时的 5min 后时间戳）
-- 登录时或定期清理过期行，避免表无限膨胀。
CREATE TABLE IF NOT EXISTS step_up_uses (
  jti TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS step_up_uses_expires_at ON step_up_uses (expires_at);