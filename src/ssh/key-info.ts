/**
 * SSH 公钥行元数据解析：从 OpenSSH 公钥行提取密钥类型与位数。
 * 仅做展示用途，不改变认证时的密钥校验逻辑。
 */

export interface PublicKeySummary {
  keyType: string;
  bits?: number;
}

function decodeBase64(encoded: string): Uint8Array | null {
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  try {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

function readString(data: Uint8Array, offset: number): { value: Uint8Array; next: number } | null {
  if (offset + 4 > data.length) return null;
  const length = ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
  if (offset + 4 + length > data.length) return null;
  return { value: data.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
}

function bitLength(bytes: Uint8Array): number | undefined {
  let start = 0;
  while (start < bytes.length && bytes[start] === 0) start++;
  if (start === bytes.length) return undefined;
  return (bytes.length - start - 1) * 8 + (32 - Math.clz32(bytes[start]));
}

function bitsForKeyType(keyType: string): number | undefined {
  switch (keyType) {
    case 'ssh-ed25519': return 256;
    case 'ecdsa-sha2-nistp256': return 256;
    case 'ecdsa-sha2-nistp384': return 384;
    case 'ecdsa-sha2-nistp521': return 521;
    default: return undefined;
  }
}

/** 解析公钥行；格式异常时退回声明类型，绝不抛出异常。 */
export function inspectPublicKey(publicKey: string): PublicKeySummary {
  const trimmed = publicKey.trim();
  const parts = trimmed.split(/\s+/);
  const declaredType = parts[0] || 'unknown';
  const encoded = parts[1];
  const fallbackBits = bitsForKeyType(declaredType);
  const fallback: PublicKeySummary = {
    keyType: declaredType,
    ...(fallbackBits !== undefined ? { bits: fallbackBits } : {}),
  };
  if (!encoded) return fallback;
  const blob = decodeBase64(encoded);
  if (!blob) return fallback;
  const typeField = readString(blob, 0);
  if (!typeField) return fallback;
  let keyType: string;
  try {
    keyType = new TextDecoder('utf-8', { fatal: true }).decode(typeField.value);
  } catch {
    return fallback;
  }
  if (!/^[A-Za-z0-9@._+-]{1,128}$/.test(keyType)) return fallback;
  const fixedBits = bitsForKeyType(keyType);
  if (fixedBits !== undefined) return { keyType, bits: fixedBits };
  if (keyType === 'ssh-rsa') {
    const exponent = readString(blob, typeField.next);
    const modulus = exponent ? readString(blob, exponent.next) : null;
    const bits = modulus ? bitLength(modulus.value) : undefined;
    return { keyType, ...(bits !== undefined ? { bits } : {}) };
  }
  return { keyType };
}
