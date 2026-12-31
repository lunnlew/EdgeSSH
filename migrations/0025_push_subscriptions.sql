-- Q6 Web Push 告警通道：浏览器推送订阅（PWA 服务器侧推送）。
-- endpoint 为推送服务分配的 HTTPS 订阅地址，按唯一键去重；
-- p256dh/auth 为浏览器生成的订阅公钥与认证密钥，只由 Worker 用于 RFC 8291 加密，
-- 不向客户端回传明文；last_seen_at 在订阅上报（新增/更新）时刷新。
-- 每账号订阅数上限由应用层限制（默认 5），失效订阅（404/410）按有界清理删除。

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS push_subscriptions_account
  ON push_subscriptions(account_id, created_at);
