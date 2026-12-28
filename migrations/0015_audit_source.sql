-- 审计来源与可配置保留窗口。
-- source 仅保存来源类别（web / access / cli:<令牌名称> / cli），不保存 Cookie、令牌、IP 或请求体；旧记录保持 NULL。
ALTER TABLE audit_log ADD COLUMN source TEXT;

-- 每账户的保留上限由应用按审计读取/导出时的 AUDIT_LIMIT（默认 200，范围 50–1000）同步写入。
-- 未同步前由触发器按硬上限 1000 裁剪，写入路径仍保持「单条 INSERT + 条件触发器」，不引入逐条 DELETE。
CREATE TABLE IF NOT EXISTS audit_retention (
  account_id TEXT PRIMARY KEY,
  retention_limit INTEGER NOT NULL
);

DROP TRIGGER IF EXISTS audit_log_trim;
CREATE TRIGGER IF NOT EXISTS audit_log_trim AFTER INSERT ON audit_log
WHEN (SELECT COUNT(*) FROM audit_log WHERE account_id = NEW.account_id) >
  COALESCE((SELECT retention_limit FROM audit_retention WHERE account_id = NEW.account_id), 1000)
BEGIN
  DELETE FROM audit_log
  WHERE account_id = NEW.account_id
    AND id NOT IN (
      SELECT id FROM audit_log
      WHERE account_id = NEW.account_id
      ORDER BY created_at DESC, rowid DESC
      LIMIT COALESCE((SELECT retention_limit FROM audit_retention WHERE account_id = NEW.account_id), 1000)
    );
END;
