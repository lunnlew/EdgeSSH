/**
 * 运行时生成 PEM / PKCS#8 私钥测试夹具。
 *
 * 和 OpenSSH 加密私钥夹具一样，不把任何私钥固化进仓库：这里用 Node.js 自带的
 * crypto.generateKeyPairSync 现场生成一把一次性的密钥（口令随机），期望的公钥与
 * 指纹也由 Node.js 独立推导，用于校验实现是否符合 SSH 公钥编码规范。
 */
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';

export interface GeneratedPEMKey {
  label: string;
  pem: string;
  passphrase?: string;
  publicKey: string;
  fingerprint: string;
}

type KeyEncoding = { type: 'pkcs1' | 'pkcs8' | 'sec1'; cipher?: string; passphrase?: string };

function base64urlToBuffer(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4), 'base64');
}

function sshString(value: Buffer | string): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function sshMPInt(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  let value = bytes.subarray(start);
  if ((value[0] & 0x80) !== 0) value = Buffer.concat([Buffer.from([0]), value]);
  return sshString(value);
}

function formatPublicKey(keyType: string, blob: Buffer): Pick<GeneratedPEMKey, 'publicKey' | 'fingerprint'> {
  return {
    publicKey: `${keyType} ${blob.toString('base64')}`,
    fingerprint: `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`,
  };
}

function derivePublicKey(publicKey: KeyObject): Pick<GeneratedPEMKey, 'publicKey' | 'fingerprint'> {
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, string>;
  if (jwk.kty === 'RSA') {
    return formatPublicKey('ssh-rsa', Buffer.concat([
      sshString('ssh-rsa'),
      sshMPInt(base64urlToBuffer(jwk.e!)),
      sshMPInt(base64urlToBuffer(jwk.n!)),
    ]));
  }
  if (jwk.kty === 'EC') {
    const curves: Record<string, [string, string]> = {
      'P-256': ['ecdsa-sha2-nistp256', 'nistp256'],
      'P-384': ['ecdsa-sha2-nistp384', 'nistp384'],
      'P-521': ['ecdsa-sha2-nistp521', 'nistp521'],
    };
    const curve = curves[jwk.crv!];
    if (!curve) throw new Error(`unsupported test EC curve: ${jwk.crv}`);
    const point = Buffer.concat([Buffer.from([0x04]), base64urlToBuffer(jwk.x!), base64urlToBuffer(jwk.y!)]);
    return formatPublicKey(curve[0], Buffer.concat([sshString(curve[0]), sshString(curve[1]), sshString(point)]));
  }
  if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519') {
    return formatPublicKey('ssh-ed25519', Buffer.concat([sshString('ssh-ed25519'), sshString(base64urlToBuffer(jwk.x!))]));
  }
  throw new Error(`unsupported test public key: ${jwk.kty}/${jwk.crv}`);
}

function generate(
  label: string,
  algorithm: 'rsa' | 'ec' | 'ed25519',
  options: Record<string, unknown>,
  encoding: KeyEncoding,
): GeneratedPEMKey {
  const privateKeyEncoding: Record<string, unknown> = { type: encoding.type, format: 'pem' };
  if (encoding.cipher) {
    privateKeyEncoding.cipher = encoding.cipher;
    privateKeyEncoding.passphrase = encoding.passphrase;
  }
  const pair = generateKeyPairSync(algorithm, { ...options, privateKeyEncoding } as never) as unknown as {
    publicKey: KeyObject;
    privateKey: string;
  };
  return {
    label,
    pem: pair.privateKey,
    ...(encoding.passphrase ? { passphrase: encoding.passphrase } : {}),
    ...derivePublicKey(pair.publicKey),
  };
}

export const PEM_PASSPHRASE = randomBytes(12).toString('base64');

function rsa(label: string, type: 'pkcs1' | 'pkcs8', cipher?: string): GeneratedPEMKey {
  return generate(label, 'rsa', { modulusLength: 2048 }, { type, ...(cipher ? { cipher, passphrase: PEM_PASSPHRASE } : {}) });
}

function ec(label: string, namedCurve: string, type: 'sec1' | 'pkcs8', cipher?: string): GeneratedPEMKey {
  return generate(label, 'ec', { namedCurve }, { type, ...(cipher ? { cipher, passphrase: PEM_PASSPHRASE } : {}) });
}

function ed25519(label: string, cipher?: string): GeneratedPEMKey {
  return generate(label, 'ed25519', {}, { type: 'pkcs8', ...(cipher ? { cipher, passphrase: PEM_PASSPHRASE } : {}) });
}

export const PEM_KEY_VARIANTS = {
  rsaPkcs1: () => rsa('RSA-2048 · PKCS#1 PEM', 'pkcs1'),
  rsaPkcs8: () => rsa('RSA-2048 · PKCS#8 PEM', 'pkcs8'),
  rsaPkcs8Encrypted: () => rsa('RSA-2048 · 加密 PKCS#8 (AES-256-CBC)', 'pkcs8', 'aes-256-cbc'),
  ecSec1P256: () => ec('ECDSA P-256 · SEC1 PEM', 'prime256v1', 'sec1'),
  ecSec1P384: () => ec('ECDSA P-384 · SEC1 PEM', 'secp384r1', 'sec1'),
  ecPkcs8P256: () => ec('ECDSA P-256 · PKCS#8 PEM', 'prime256v1', 'pkcs8'),
  ecPkcs8P384: () => ec('ECDSA P-384 · PKCS#8 PEM', 'secp384r1', 'pkcs8'),
  ecPkcs8P521: () => ec('ECDSA P-521 · PKCS#8 PEM', 'secp521r1', 'pkcs8'),
  ecPkcs8EncryptedAes128: () => ec('ECDSA P-256 · 加密 PKCS#8 (AES-128-CBC)', 'prime256v1', 'pkcs8', 'aes-128-cbc'),
  ecPkcs8EncryptedAes192: () => ec('ECDSA P-256 · 加密 PKCS#8 (AES-192-CBC)', 'prime256v1', 'pkcs8', 'aes-192-cbc'),
  ed25519Pkcs8: () => ed25519('ED25519 · PKCS#8 PEM'),
  ed25519Pkcs8Encrypted: () => ed25519('ED25519 · 加密 PKCS#8 (AES-256-CBC)', 'aes-256-cbc'),
  ed25519Pkcs8EncryptedUnicode: () => generate(
    'ED25519 · 加密 PKCS#8（非 ASCII 口令）', 'ed25519', {},
    { type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: `${PEM_PASSPHRASE}-口令` },
  ),
} as const;

export type PEMKeyVariant = keyof typeof PEM_KEY_VARIANTS;

const cache = new Map<PEMKeyVariant, GeneratedPEMKey>();

export function pemKeyFixture(variant: PEMKeyVariant): GeneratedPEMKey {
  const cached = cache.get(variant);
  if (cached) return cached;
  const generated = PEM_KEY_VARIANTS[variant]();
  cache.set(variant, generated);
  return generated;
}

/** 旧式 OpenSSL 加密 PEM（Proc-Type / DEK-Info，EVP_BytesToKey）——仅用于验证会被明确拒绝。 */
export function legacyEncryptedPEM(): string {
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'legacy-pass' },
  } as never) as unknown as { privateKey: string };
  return pair.privateKey;
}

export const MISSING_OPENSSL = '环境缺少 openssl，无法现生成 OpenSSL 专用夹具';

export function hasOpenSSL(): boolean {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}

/**
 * 用 OpenSSL 生成不带内嵌公钥的 SEC1 私钥，覆盖「只能从私钥推导公钥」的路径。
 */
export function opensslECNoPublicPEM(namedCurve: string): GeneratedPEMKey {
  const pkcs8 = execFileSync('openssl', [
    'genpkey', '-algorithm', 'EC', '-pkeyopt', `ec_paramgen_curve:${namedCurve}`,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const pem = execFileSync('openssl', ['ec', '-no_public', '-outform', 'PEM'], {
    input: pkcs8, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'],
  });
  return {
    label: `OpenSSL ${namedCurve} · 无内嵌公钥 SEC1 PEM`,
    pem,
    ...derivePublicKey(createPublicKey(pem)),
  };
}

/** 用 OpenSSL 生成指定 PRF / 迭代次数 / 口令的加密 PKCS#8，覆盖 Node 默认之外的参数组合。 */
export function opensslEncryptedPKCS8(
  sourcePEM: string,
  options: { prf: string; cipher?: string; iterations?: number; passphrase?: string },
): GeneratedPEMKey {
  const passphrase = options.passphrase ?? PEM_PASSPHRASE;
  const pem = execFileSync('openssl', [
    'pkcs8', '-topk8', '-outform', 'PEM',
    '-v2', options.cipher ?? 'aes-256-cbc',
    '-v2prf', options.prf,
    '-iter', String(options.iterations ?? 2048),
    '-passout', `pass:${passphrase}`,
  ], { input: sourcePEM, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
  return {
    label: `OpenSSL 加密 PKCS#8 (${options.prf}, ${options.iterations ?? 2048} 次)`,
    pem,
    passphrase,
    ...derivePublicKey(createPublicKey(sourcePEM)),
  };
}
