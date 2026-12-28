-- CLI 令牌最后使用时间（Unix 毫秒），仅在验证成功且为空或超过节流窗口时条件更新。
ALTER TABLE cli_tokens ADD COLUMN last_used_at INTEGER;
