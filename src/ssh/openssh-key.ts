import { readUint32 } from './utils.ts';
import { bcryptPbkdf } from './bcrypt-pbkdf.ts';
import { aes } from './aes.ts';
import { aesCtrDecrypt } from './aes-webcrypto.ts';

// OpenSSH 新格式私钥所用加密算法的密钥长度；IV 长度固定 16 字节。
const PRIVATE_KEY_CIPHER_KEY_BYTES: Record<string, number> = {
  'aes128-cbc': 16,
  'aes192-cbc': 24,
  'aes256-cbc': 32,
  'aes128-ctr': 16,
  'aes192-ctr': 24,
  'aes256-ctr': 32,
};

// 私钥段末尾填充块的对齐单位：加密时按所用密码的块大小，未加密时固定为 8 字节。
// 这里必须与密钥长度表同步维护——两者取自同一批 OpenSSH 支持的算法。
const PRIVATE_KEY_CIPHER_BLOCK_BYTES: Record<string, number> = {
  'aes128-cbc': 16,
  'aes192-cbc': 16,
  'aes256-cbc': 16,
  'aes128-ctr': 16,
  'aes192-ctr': 16,
  'aes256-ctr': 16,
};
const UNENCRYPTED_PRIVATE_KEY_BLOCK_BYTES = 8;

export interface OpenSSHKeyEnvelope {
  keyType: string;
  /** 私钥段偏移，紧随 keytype 之后。 */
  privateOffset: number;
  privateBytes: Uint8Array;
  publicKeyBlob: Uint8Array;
  blockSize: number;
  encrypted: boolean;
}

function decodeText(data: Uint8Array, label: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    throw new Error(`Malformed ${label}: invalid UTF-8`);
  }
}

/**
 * 解密 OpenSSH 新格式私钥的私钥段。
 *
 * kdfoptions 形如 `string salt; uint32 rounds;`（现已限定 bcrypt）。派生出
 * 的字节流前 `keyBytes` 字节是加密密钥、随后 16 字节是 IV。
 *
 * CTR 模式使用 WebCrypto AES-CTR：counter 为 16 字节大端整数、`length: 128`
 * 即整块 128 位递增（溢出回绕），与 RFC 4344 / OpenSSH CTR 语义一致。
 *
 * 注意 CBC 模式刻意不使用 WebCrypto 的 AES-CBC：OpenSSH 使用递增计数器填充
 * （1,2,3,...,N）而非 PKCS#7，WebCrypto 会校验失败并直接抛错，故保留纯 TS 实现。
 */
async function decryptOpenSSHPrivateSection(
  ciphertext: Uint8Array,
  cipher: string,
  kdfOptions: Uint8Array,
  passphrase?: string,
): Promise<Uint8Array> {
  if (!passphrase) {
    throw new Error('This private key is encrypted; please provide its passphrase');
  }
  const keyBytes = PRIVATE_KEY_CIPHER_KEY_BYTES[cipher];
  if (!keyBytes) throw new Error(`Unsupported private key cipher "${cipher}"`);
  if (cipher.endsWith('-cbc') && ciphertext.length % 16 !== 0) {
    throw new Error('Encrypted private key section is not block aligned');
  }

  // kdfoptions: string salt + uint32 rounds
  if (kdfOptions.length < 8) throw new Error('Malformed bcrypt KDF options');
  const saltLen = readUint32(kdfOptions, 0);
  if (saltLen === 0 || kdfOptions.length !== 4 + saltLen + 4) {
    throw new Error('Malformed bcrypt salt');
  }
  const salt = kdfOptions.slice(4, 4 + saltLen);
  const rounds = readUint32(kdfOptions, 4 + saltLen);

  const derived = await bcryptPbkdf(passphrase, salt, keyBytes + 16, rounds);
  const key = derived.slice(0, keyBytes);
  const iv = derived.slice(keyBytes, keyBytes + 16);

  if (cipher.endsWith('-ctr')) {
    return aesCtrDecrypt(key, iv, ciphertext);
  }
  const cbc = new aes.ModeOfOperation.cbc(key, iv);
  return new Uint8Array(cbc.decrypt(ciphertext));
}

/** 解析 OpenSSH 新格式私钥外层容器，校验明文结构与 checkint 后返回类型及私钥段。 */
export async function parseOpenSSHPrivateKeyEnvelope(pem: string, passphrase?: string): Promise<OpenSSHKeyEnvelope> {
  // 兼容真实场景：部分工具导出的密钥行尾会有空格/制表符，这里容忍任意空白，
  // 并在下一步统一剔除，只对 base64 本体做严格解码。
  const match = /^-----BEGIN OPENSSH PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\s]+)\r?\n-----END OPENSSH PRIVATE KEY-----$/.exec(pem.trim());
  if (!match) throw new Error('Unsupported private key format; use an OpenSSH, PEM, or PKCS#8 private key');
  const b64 = match[1].replace(/\s+/g, '');
  if (b64.length === 0 || b64.length % 4 !== 0) throw new Error('Malformed OpenSSH private key Base64 data');
  let raw: Uint8Array;
  try {
    const binary = atob(b64);
    raw = Uint8Array.from(binary, c => c.charCodeAt(0));
    const canonical = btoa(binary);
    if (canonical !== b64) throw new Error('non-canonical Base64');
  } catch {
    throw new Error('Malformed OpenSSH private key Base64 data');
  }

  // Parse OpenSSH format: "openssh-key-v1\0" magic
  const magic = 'openssh-key-v1\0';
  const magicBytes = new TextEncoder().encode(magic);
  if (raw.length < magicBytes.length) {
    throw new Error('Private key data is too short');
  }
  for (let i = 0; i < magicBytes.length; i++) {
    if (raw[i] !== magicBytes[i]) {
      throw new Error('Unsupported private key format; use an OpenSSH, PEM, or PKCS#8 private key');
    }
  }
  let offset = magicBytes.length;

  // ciphername
  if (offset + 4 > raw.length) throw new Error('Malformed private key cipher length');
  const cipherLen = readUint32(raw, offset); offset += 4;
  if (offset + cipherLen > raw.length) throw new Error('Malformed private key cipher field');
  const cipher = decodeText(raw.slice(offset, offset + cipherLen), 'private key cipher'); offset += cipherLen;

  // kdfname
  if (offset + 4 > raw.length) throw new Error('Malformed private key KDF length');
  const kdfLen = readUint32(raw, offset); offset += 4;
  if (offset + kdfLen > raw.length) throw new Error('Malformed private key KDF field');
  const kdf = decodeText(raw.slice(offset, offset + kdfLen), 'private key KDF');
  offset += kdfLen;

  // kdfoptions
  if (offset + 4 > raw.length) throw new Error('Malformed private key KDF options length');
  const kdfOptLen = readUint32(raw, offset); offset += 4;
  if (offset + kdfOptLen > raw.length) throw new Error('Malformed private key KDF options');
  const kdfOptions = raw.slice(offset, offset + kdfOptLen);
  offset += kdfOptLen;

  const encrypted = cipher !== 'none';
  // 填充按「块」对齐：加密私钥用密码块大小（AES 为 16），未加密私钥为 8。
  const blockSize = encrypted ? PRIVATE_KEY_CIPHER_BLOCK_BYTES[cipher] : UNENCRYPTED_PRIVATE_KEY_BLOCK_BYTES;
  if (encrypted) {
    if (!(cipher in PRIVATE_KEY_CIPHER_KEY_BYTES)) {
      throw new Error(`Unsupported private key cipher "${cipher}"`);
    }
    if (kdf !== 'bcrypt') {
      throw new Error(`Unsupported private key KDF "${kdf}"; only bcrypt is supported`);
    }
  } else {
    if (kdf !== 'none') throw new Error('Malformed unencrypted private key: KDF must be none');
    if (kdfOptLen !== 0) throw new Error('Malformed unencrypted private key: KDF options must be empty');
  }

  // number of keys
  if (offset + 4 > raw.length) throw new Error('Malformed private key count');
  const numKeys = readUint32(raw, offset); offset += 4;
  if (numKeys !== 1) throw new Error('Only single-key files are supported');

  // public key section
  if (offset + 4 > raw.length) throw new Error('Malformed public key section length');
  const pubSecLen = readUint32(raw, offset); offset += 4;
  if (offset + pubSecLen > raw.length) throw new Error('Malformed public key section');
  const publicKeyBlob = raw.slice(offset, offset + pubSecLen);
  offset += pubSecLen;

  // private key section（加密私钥时这一段是密文）
  if (offset + 4 > raw.length) throw new Error('Malformed private key section length');
  const privSecLen = readUint32(raw, offset); offset += 4;
  if (offset + privSecLen > raw.length) throw new Error('Malformed private key section');
  const privSection = raw.slice(offset, offset + privSecLen);
  offset += privSecLen;
  if (offset !== raw.length) throw new Error('Trailing data after private key section');

  // 加密私钥：先用 bcrypt 派生保护密钥，再解出明文私钥段。
  const privateBytes = encrypted
    ? await decryptOpenSSHPrivateSection(privSection, cipher, kdfOptions, passphrase)
    : privSection;

  // Parse private section: checkint1, checkint2, keytype, ...
  let po = 0;
  if (privateBytes.length < 8) throw new Error('Malformed private key check integers');
  const checkint1 = readUint32(privateBytes, po); po += 4;
  const checkint2 = readUint32(privateBytes, po); po += 4;
  if (checkint1 !== checkint2) {
    // 加密私钥解出来后 checkint 不相等，几乎总是口令不正确
    throw new Error(encrypted
      ? 'Incorrect private key passphrase'
      : 'Private key check integers do not match');
  }

  // key type
  if (po + 4 > privateBytes.length) throw new Error('Malformed private key type length');
  const ktLen = readUint32(privateBytes, po); po += 4;
  if (po + ktLen > privateBytes.length) throw new Error('Malformed private key type');
  const keyType = decodeText(privateBytes.slice(po, po + ktLen), 'private key type'); po += ktLen;

  return { keyType, privateOffset: po, privateBytes, publicKeyBlob, blockSize, encrypted };
}
