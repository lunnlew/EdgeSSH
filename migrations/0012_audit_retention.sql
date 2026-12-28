-- 审计保留策略：每账户仅保留最近 200 条（与 src/accounts/audit.ts 的 AUDIT_LIMIT 保持一致）。
-- 插入不再由应用层每次附带 DELETE 子查询，而是由触发器仅在插入后超过上限时裁剪一次。
-- 使用 0006 中的 audit_log_account_created 索引按账户计数与排序。
CREATE TRIGGER IF NOT EXISTS audit_log_trim AFTER INSERT ON audit_log
WHEN (SELECT COUNT(*) FROM audit_log WHERE account_id = NEW.account_id) > 200
BEGIN
  DELETE FROM audit_log
  WHERE account_id = NEW.account_id
    AND id NOT IN (
      SELECT id FROM audit_log
      WHERE account_id = NEW.account_id
      ORDER BY created_at DESC, rowid DESC
      LIMIT 200
    );
END;
