-- 每账户加密元数据索引（S-1）：把主机/密钥链列表展示与引用扫描所需的公开元数据
-- 从 hosts/keychain 的明文列（0010）迁入单条 AES-256-GCM 密文。
-- encrypted_payload 复用 v2.<kid>.<iv>.<ciphertext> 密文格式与 ENCRYPTION_KEYS 密钥体系
-- （AAD 绑定 accountId 与固定索引标识 metadata-index:v1，防止跨账户/跨用途重放）。
-- version 为乐观并发版本：写入方仅在 version 未变时更新并自增，冲突时重读重算。
-- 0010 的旧明文列在代码内惰性回填成功后置 NULL；列结构保留，便于回滚旧版本。
CREATE TABLE IF NOT EXISTS account_metadata_index (
  account_id TEXT PRIMARY KEY,
  encrypted_payload TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
