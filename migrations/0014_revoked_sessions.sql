-- 浏览器会话按 JWT jti 单独吊销（「退出此设备」）；只记录已吊销会话的标识，不保存会话内容。
-- expires_at 与 revoked_at 使用 Unix 秒（与 JWT exp / iat 一致）；过期行在下次吊销或 GitHub 登录时清理。
CREATE TABLE IF NOT EXISTS revoked_sessions (
  jti TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS revoked_sessions_expires_at ON revoked_sessions (expires_at);
