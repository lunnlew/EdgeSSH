-- 审计日志防篡改哈希链（N-4）：每条新审计记录带单调序号、前一条哈希与 HMAC 哈希。
-- 旧记录保持 NULL，校验端点会将其标记为 legacy；链头由触发器随单条 INSERT 同步更新，
-- 写入路径仍保持单条 INSERT（不逐条重算整链、不附加应用层 DELETE）。
ALTER TABLE audit_log ADD COLUMN seq INTEGER;
ALTER TABLE audit_log ADD COLUMN prev_hash TEXT;
ALTER TABLE audit_log ADD COLUMN hash TEXT;
ALTER TABLE audit_log ADD COLUMN key_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS audit_log_account_seq
  ON audit_log(account_id, seq) WHERE seq IS NOT NULL;

CREATE TABLE IF NOT EXISTS audit_chain_heads (
  account_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL,
  key_id TEXT,
  updated_at INTEGER NOT NULL
);

DROP TRIGGER IF EXISTS audit_log_chain_head;
CREATE TRIGGER IF NOT EXISTS audit_log_chain_head AFTER INSERT ON audit_log
WHEN NEW.seq IS NOT NULL AND NEW.hash IS NOT NULL
BEGIN
  INSERT INTO audit_chain_heads(account_id, seq, hash, key_id, updated_at)
  VALUES (NEW.account_id, NEW.seq, NEW.hash, NEW.key_id, NEW.created_at)
  ON CONFLICT(account_id) DO UPDATE SET
    seq = excluded.seq,
    hash = excluded.hash,
    key_id = excluded.key_id,
    updated_at = excluded.updated_at
  WHERE excluded.seq >= audit_chain_heads.seq;
END;

-- 会话录制元数据（N-4）：每条录制仅在会话结束时写入一行，不引入逐请求 D1 写。
-- 录制正文加密后优先存 R2（storage = 'r2'）；未绑定 R2 时退回 D1 分片表（storage = 'd1'）。
CREATE TABLE IF NOT EXISTS recordings (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  host_id TEXT,
  session_id TEXT,
  mode TEXT NOT NULL,
  storage TEXT NOT NULL,
  status TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  redacted_count INTEGER NOT NULL DEFAULT 0,
  truncated INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS recordings_account_created
  ON recordings(account_id, started_at DESC);
CREATE INDEX IF NOT EXISTS recordings_expires_at
  ON recordings(expires_at);

CREATE TABLE IF NOT EXISTS recording_chunks (
  recording_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (recording_id, chunk_index)
);
