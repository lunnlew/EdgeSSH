import { createHash } from 'node:crypto';
import { parseEncryptionKeyEntries, type EncryptionKeyEntry } from '../src/accounts/crypto.ts';

/** 与 Worker 侧 deriveEncryptionKeyId 相同：SHA-256 前 8 字节的 16 位十六进制。 */
export function nodeEncryptionKeyId(secret: string): string {
  return createHash('sha256').update(Buffer.from(secret, 'base64')).digest('hex').slice(0, 16);
}

export interface NodeEncryptionKey extends EncryptionKeyEntry {
  kid: string;
}

export interface ValidatedEncryptionConfig {
  legacySecret?: string;
  legacyKid?: string;
  /** ENCRYPTION_KEYS 中声明的密钥（第一项为写密钥）。 */
  keys: NodeEncryptionKey[];
  /** 当前写密钥：ENCRYPTION_KEYS 第一项优先，否则 ENCRYPTION_KEY。 */
  active: NodeEncryptionKey;
}

/**
 * Node 脚本侧同步校验（部署配置与轮换工具共用），逻辑与 Worker 运行时密钥解析保持一致：
 * 格式、数量、重复密钥/kid，以及 ENCRYPTION_KEY 与 ENCRYPTION_KEYS 之间的 kid 冲突。
 */
export function validateEncryptionKeyConfig(source: {
  ENCRYPTION_KEY?: string;
  ENCRYPTION_KEYS?: string;
}): ValidatedEncryptionConfig {
  const legacy = source.ENCRYPTION_KEY?.trim();
  const rawKeys = source.ENCRYPTION_KEYS?.trim() ?? '';
  const entries = rawKeys ? parseEncryptionKeyEntries(rawKeys, 'ENCRYPTION_KEYS') : [];
  const seen = new Map<string, string>();
  const register = (kid: string, secret: string, sourceLabel: string): void => {
    const existing = seen.get(kid);
    if (existing !== undefined && existing !== secret) {
      throw new Error(`ENCRYPTION_KEYS: key id "${kid}" 与 ${sourceLabel} 的密钥冲突`);
    }
    seen.set(kid, secret);
  };

  let legacySecret: string | undefined;
  let legacyKid: string | undefined;
  if (legacy) {
    legacySecret = parseEncryptionKeyEntries(legacy, 'ENCRYPTION_KEY')[0].secret;
    legacyKid = nodeEncryptionKeyId(legacySecret);
    register(legacyKid, legacySecret, 'ENCRYPTION_KEY');
  }

  const keys: NodeEncryptionKey[] = [];
  for (const [index, entry] of entries.entries()) {
    const sourceLabel = `ENCRYPTION_KEYS 第 ${index + 1} 项`;
    const derived = nodeEncryptionKeyId(entry.secret);
    const kid = entry.kid ?? derived;
    register(kid, entry.secret, sourceLabel);
    // 与 Worker 侧一致：显式 kid 之外也接受该密钥的派生 kid（兼容历史上以 ENCRYPTION_KEY 写入的密文）。
    if (derived !== kid) register(derived, entry.secret, sourceLabel);
    keys.push({ kid, secret: entry.secret });
  }
  if (!keys.length && !legacySecret) throw new Error('缺少 ENCRYPTION_KEY 或 ENCRYPTION_KEYS。');
  const active = keys[0] ?? { kid: legacyKid!, secret: legacySecret! };
  return {
    ...(legacySecret ? { legacySecret } : {}),
    ...(legacyKid ? { legacyKid } : {}),
    keys,
    active,
  };
}
