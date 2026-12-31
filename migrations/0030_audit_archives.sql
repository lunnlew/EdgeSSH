-- 审计日志自动归档（C2 完整性）：D1 保留最近窗口，超出部分加密归档到 R2（BACKUPS 优先，
-- 缺省回退 RECORDINGS），并在 D1 记录可校验的归档清单。
-- 归档对象密文使用现有 v2 信封（AES-256-GCM + ENCRYPTION_KEYS 轮换），AAD 绑定账户与归档 ID。
CREATE TABLE IF NOT EXISTS audit_archives (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  bucket TEXT NOT NULL DEFAULT 'BACKUPS',
  format_version INTEGER NOT NULL,
  from_seq INTEGER NOT NULL,
  to_seq INTEGER NOT NULL,
  -- 首行前驱哈希（首行 prev_hash）、首行哈希与末行哈希：用于跨归档与 D1 衔接校验。
  prev_hash TEXT NOT NULL,
  first_hash TEXT NOT NULL,
  last_hash TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  kid TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- 保留期清理 R2 对象后仅标记清单，保留哈希锚点用于跨归档链连续性报告。
  pruned_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS audit_archives_account_object
  ON audit_archives(account_id, object_key);
CREATE INDEX IF NOT EXISTS audit_archives_account_seq
  ON audit_archives(account_id, from_seq);
CREATE INDEX IF NOT EXISTS audit_archives_account_created
  ON audit_archives(account_id, created_at DESC);

-- 归档模式下的裁剪时机：D1 写入仅由触发器按既有硬上限 1000 兜底，不再按 AUDIT_LIMIT
-- 提前删除未归档行；由归档任务成功写入 R2 对象与清单后再删除已归档行（无 R2 绑定时
-- 读取路径的保留窗口同步仍按 AUDIT_LIMIT 裁剪，优雅降级为原有行为）。
DROP TRIGGER IF EXISTS audit_log_trim;
CREATE TRIGGER IF NOT EXISTS audit_log_trim AFTER INSERT ON audit_log
WHEN (SELECT COUNT(*) FROM audit_log WHERE account_id = NEW.account_id) > 1000
BEGIN
  DELETE FROM audit_log
  WHERE account_id = NEW.account_id
    AND id NOT IN (
      SELECT id FROM audit_log
      WHERE account_id = NEW.account_id
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1000
    );
END;
