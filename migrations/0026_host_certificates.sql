-- 主机证书（B1）：KEX 观测到的 OpenSSH 主机证书到期信息。
-- 每账号每主机仅保留最近一次观测（证书轮换时覆盖更新），只存不透明字段：
-- 主机/CA 公钥指纹、证书类型、序列号与有效期；不保存主机名、地址、principal、
-- key ID、证书原文或任何凭据，与 S-1 加密元数据索引口径一致（不进明文主机元数据列）。
-- 写入按连接路径 TTL 节流（默认 6 小时）且仅字段变化时更新，避免每连接写放大；
-- 主机删除时清理关联行，清理任务按孤儿行兜底回收。valid_after/valid_before 为
-- OpenSSH 64 位秒数的十进制字符串，避免超出 JS 安全整数范围。
CREATE TABLE IF NOT EXISTS host_certificates (
  account_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  ca_fingerprint TEXT NOT NULL,
  key_type TEXT NOT NULL,
  cert_type TEXT NOT NULL,
  serial TEXT NOT NULL,
  valid_after TEXT NOT NULL,
  valid_before TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, host_id)
);

CREATE INDEX IF NOT EXISTS host_certificates_account_updated
  ON host_certificates(account_id, updated_at DESC);
