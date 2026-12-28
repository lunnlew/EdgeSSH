-- 主机与密钥链表列表展示/筛选用的公开元数据，避免列表请求全量解密凭据密文。
-- 这些列只保存非机密的公开字段：主机地址/端口/用户名/认证方式/密钥引用（ID）、
-- 指纹、主机 CA 公钥、SSH 用户证书公钥行（公开签名材料，不含私钥/口令）、位置与系统信息等。
-- 绝不写入密码、私钥、口令、passphrase 或跳板机凭据；凭据仍只保存在 encrypted_payload 密文中。
-- 迁移前已有的旧行这些列保持 NULL，由读取路径惰性解密一次并尽力回填。
ALTER TABLE hosts ADD COLUMN name TEXT;
ALTER TABLE hosts ADD COLUMN group_name TEXT;
ALTER TABLE hosts ADD COLUMN host TEXT;
ALTER TABLE hosts ADD COLUMN port INTEGER;
ALTER TABLE hosts ADD COLUMN username TEXT;
ALTER TABLE hosts ADD COLUMN auth_method TEXT;
ALTER TABLE hosts ADD COLUMN keychain_id TEXT;
ALTER TABLE hosts ADD COLUMN keychain_refs TEXT;
ALTER TABLE hosts ADD COLUMN has_certificate INTEGER;
ALTER TABLE hosts ADD COLUMN location_checked_at INTEGER;
ALTER TABLE hosts ADD COLUMN metadata_json TEXT;

-- 密钥链列表只需名称、算法类型、公钥、指纹与公开证书，不再解密私钥/口令密文。
ALTER TABLE keychain ADD COLUMN name TEXT;
ALTER TABLE keychain ADD COLUMN key_type TEXT;
ALTER TABLE keychain ADD COLUMN public_key TEXT;
ALTER TABLE keychain ADD COLUMN fingerprint TEXT;
ALTER TABLE keychain ADD COLUMN certificate TEXT;
ALTER TABLE keychain ADD COLUMN has_certificate INTEGER;
