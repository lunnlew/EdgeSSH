-- S3：大目录后台导出（B2）的 ZIP 对象改为流式分块加密存储。
-- 新任务在 folder_exports 行中保存随机 per-export 文件密钥的 v2 信封（由 ENCRYPTION_KEY[ S] 包装），
-- 对象本身由 runner 写入「魔数+版本+分块 AEAD」密文；size_bytes 继续表示明文 ZIP 大小，
-- encrypted_size_bytes 记录 R2 对象密文总长度用于下载前完整性校验。
-- 迁移前创建的旧行默认 encryption = 'none'（明文 ZIP），下载仍按旧路径兼容读取。
ALTER TABLE folder_exports ADD COLUMN encryption TEXT NOT NULL DEFAULT 'none';
ALTER TABLE folder_exports ADD COLUMN encryption_key TEXT;
ALTER TABLE folder_exports ADD COLUMN encrypted_size_bytes INTEGER NOT NULL DEFAULT 0;
