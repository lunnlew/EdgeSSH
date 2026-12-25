/**
 * 运行时生成 OpenSSH 用户/主机证书测试夹具。
 *
 * 不把任何密钥或证书固化进仓库：用 Node.js crypto 现场生成一次性 CA 与用户密钥，
 * 按 PROTOCOL.certkeys 组装并签名证书，期望公钥与证书 blob 也由 Node.js 独立构造。
 */
import { createHash, constants, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

export interface GeneratedSSHCertificate {
  label: string;
  privateKeyPem: string;
  passphrase?: string;
  publicKey: string;
  fingerprint: string;
  publicKeyBlob: Buffer;
  certificate: string;
  certificateBlob: Buffer;
  certType: string;
  keyType: string;
}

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

function sshUint64(value: bigint): Buffer {
  const result = Buffer.alloc(8);
  result.writeBigUInt64BE(value);
  return result;
}

function sshUint32(value: number): Buffer {
  const result = Buffer.alloc(4);
  result.writeUInt32BE(value);
  return result;
}

/** OpenSSH 证书的 valid_principals 是外层字符串，内部为逐项 SSH string。 */
function sshPrincipalList(principals: string[]): Buffer {
  return sshString(Buffer.concat(principals.map((principal) => sshString(principal))));
}

interface SSHKeyEncoding {
  keyType: string;
  certType: string;
  fields: Buffer[];
  blob: Buffer;
}

function encodeSSHKey(publicKey: KeyObject): SSHKeyEncoding {
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, string>;
  if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519') {
    const key = base64urlToBuffer(jwk.x!);
    return {
      keyType: 'ssh-ed25519',
      certType: 'ssh-ed25519-cert-v01@openssh.com',
      fields: [sshString(key)],
      blob: Buffer.concat([sshString('ssh-ed25519'), sshString(key)]),
    };
  }
  if (jwk.kty === 'EC') {
    const curves: Record<string, [string, string, Buffer]> = {
      'P-256': ['ecdsa-sha2-nistp256', 'nistp256', Buffer.from([0x04])],
      'P-384': ['ecdsa-sha2-nistp384', 'nistp384', Buffer.from([0x04])],
      'P-521': ['ecdsa-sha2-nistp521', 'nistp521', Buffer.from([0x04])],
    };
    const curve = curves[jwk.crv!];
    if (!curve) throw new Error(`unsupported test EC curve: ${jwk.crv}`);
    const point = Buffer.concat([curve[2], base64urlToBuffer(jwk.x!), base64urlToBuffer(jwk.y!)]);
    return {
      keyType: curve[0],
      certType: `${curve[0]}-cert-v01@openssh.com`,
      fields: [sshString(curve[1]), sshString(point)],
      blob: Buffer.concat([sshString(curve[0]), sshString(curve[1]), sshString(point)]),
    };
  }
  if (jwk.kty === 'RSA') {
    const e = sshMPInt(base64urlToBuffer(jwk.e!));
    const n = sshMPInt(base64urlToBuffer(jwk.n!));
    return {
      keyType: 'ssh-rsa',
      certType: 'ssh-rsa-cert-v01@openssh.com',
      fields: [e, n],
      blob: Buffer.concat([sshString('ssh-rsa'), e, n]),
    };
  }
  throw new Error(`unsupported test public key: ${jwk.kty}/${jwk.crv}`);
}

const CA = (() => {
  const pair = generateKeyPairSync('ed25519');
  const encoding = encodeSSHKey(pair.publicKey);
  const privateKey = pair.privateKey;
  return { privateKey, blob: encoding.blob };
})();

function signCertificate(data: Buffer): Buffer {
  const signature = sign(null, data, CA.privateKey);
  return Buffer.concat([sshString('ssh-ed25519'), sshString(signature)]);
}

export function generateSSHCertificate(
  label: string,
  algorithm: 'ed25519' | 'ec' | 'rsa',
  options: Record<string, unknown>,
  certificate: { type?: 1 | 2; keyId?: string; principals?: string[]; validAfter?: bigint; validBefore?: bigint; privateKeyPassphrase?: string } = {},
): GeneratedSSHCertificate {
  const pair = generateKeyPairSync(algorithm, options as never) as unknown as {
    publicKey: KeyObject;
    privateKey: KeyObject;
  };
  const encoding = encodeSSHKey(pair.publicKey);
  const type = certificate.type ?? 1;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const bodyPrefix = Buffer.concat([
    sshString(encoding.certType),
    sshString(randomBytes(32)),
    ...encoding.fields,
    sshUint64(123456789n),
    sshUint32(type),
    sshString(certificate.keyId ?? 'edgessh-test'),
    sshPrincipalList(certificate.principals ?? ['root']),
    sshUint64(certificate.validAfter ?? now - 60n),
    sshUint64(certificate.validBefore ?? now + 600n),
    sshString(''), // critical options
    sshString(''), // extensions
    sshString(''), // reserved
    sshString(CA.blob),
  ]);
  const blob = Buffer.concat([bodyPrefix, sshString(signCertificate(bodyPrefix))]);
  const privateKeyPem = pair.privateKey.export(certificate.privateKeyPassphrase
    ? { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: certificate.privateKeyPassphrase }
    : { type: 'pkcs8', format: 'pem' }) as string;
  return {
    label,
    privateKeyPem,
    ...(certificate.privateKeyPassphrase ? { passphrase: certificate.privateKeyPassphrase } : {}),
    publicKey: `${encoding.keyType} ${encoding.blob.toString('base64')}`,
    fingerprint: `SHA256:${createHash('sha256').update(encoding.blob).digest('base64').replace(/=+$/, '')}`,
    publicKeyBlob: encoding.blob,
    certificate: `${encoding.certType} ${blob.toString('base64')} ${label}`,
    certificateBlob: blob,
    certType: encoding.certType,
    keyType: encoding.keyType,
  };
}

export const SSH_CERTIFICATE_VARIANTS = {
  ed25519: () => generateSSHCertificate('ED25519 用户证书', 'ed25519', {}),
  ecdsaP256: () => generateSSHCertificate('ECDSA P-256 用户证书', 'ec', { namedCurve: 'prime256v1' }),
  ecdsaP384: () => generateSSHCertificate('ECDSA P-384 用户证书', 'ec', { namedCurve: 'secp384r1' }),
  ecdsaP521: () => generateSSHCertificate('ECDSA P-521 用户证书', 'ec', { namedCurve: 'secp521r1' }),
  rsa: () => generateSSHCertificate('RSA 用户证书', 'rsa', { modulusLength: 2048 }),
  ed25519Encrypted: () => generateSSHCertificate('ED25519 加密私钥用户证书', 'ed25519', {}, { privateKeyPassphrase: 'cert-pass-' + randomBytes(4).toString('hex') }),
  ed25519Host: () => generateSSHCertificate('ED25519 主机证书', 'ed25519', {}, { type: 2 }),
} as const;

export type SSHCertificateVariant = keyof typeof SSH_CERTIFICATE_VARIANTS;

const cache = new Map<SSHCertificateVariant, GeneratedSSHCertificate>();

export function sshCertificateFixture(variant: SSHCertificateVariant): GeneratedSSHCertificate {
  const cached = cache.get(variant);
  if (cached) return cached;
  const generated = SSH_CERTIFICATE_VARIANTS[variant]();
  cache.set(variant, generated);
  return generated;
}

export type CertificateKeyAlgorithm = 'ed25519' | 'ecdsa-p256' | 'ecdsa-p384' | 'ecdsa-p521' | 'rsa';

function generateKeyPair(algorithm: CertificateKeyAlgorithm): { publicKey: KeyObject; privateKey: KeyObject } {
  if (algorithm === 'ed25519') return generateKeyPairSync('ed25519');
  if (algorithm === 'rsa') return generateKeyPairSync('rsa', { modulusLength: 2048 });
  const curves = { 'ecdsa-p256': 'prime256v1', 'ecdsa-p384': 'secp384r1', 'ecdsa-p521': 'secp521r1' } as const;
  return generateKeyPairSync('ec', { namedCurve: curves[algorithm] });
}

const ECDSA_SIGNATURE_PARAMS: Record<string, { hash: string; coordBytes: number }> = {
  'ecdsa-sha2-nistp256': { hash: 'sha256', coordBytes: 32 },
  'ecdsa-sha2-nistp384': { hash: 'sha384', coordBytes: 48 },
  'ecdsa-sha2-nistp521': { hash: 'sha512', coordBytes: 66 },
};

export interface TestCertificateAuthority {
  kind: CertificateKeyAlgorithm;
  keyType: string;
  blob: Buffer;
  publicKey: string;
  privateKey: KeyObject;
}

export function createCertificateAuthority(kind: CertificateKeyAlgorithm = 'ed25519'): TestCertificateAuthority {
  const pair = generateKeyPair(kind);
  const encoding = encodeSSHKey(pair.publicKey);
  return {
    kind,
    keyType: encoding.keyType,
    blob: encoding.blob,
    publicKey: `${encoding.keyType} ${encoding.blob.toString('base64')} test-ca`,
    privateKey: pair.privateKey,
  };
}

function signHostCertificate(
  ca: TestCertificateAuthority,
  data: Buffer,
  signatureAlgorithm?: string,
): Buffer {
  if (ca.kind === 'ed25519') {
    const signature = sign(null, data, ca.privateKey);
    return Buffer.concat([sshString('ssh-ed25519'), sshString(signature)]);
  }
  if (ca.kind === 'rsa') {
    const algorithm = signatureAlgorithm ?? 'rsa-sha2-512';
    const hash = algorithm === 'ssh-rsa' ? 'sha1' : algorithm === 'rsa-sha2-256' ? 'sha256' : algorithm === 'rsa-sha2-512' ? 'sha512' : null;
    if (!hash) throw new Error(`unsupported test RSA signature algorithm: ${algorithm}`);
    const signature = sign(hash, data, { key: ca.privateKey, padding: constants.RSA_PKCS1_PADDING });
    return Buffer.concat([sshString(algorithm), sshString(signature)]);
  }
  const params = ECDSA_SIGNATURE_PARAMS[ca.keyType];
  if (!params) throw new Error(`unsupported test ECDSA CA key: ${ca.keyType}`);
  const raw = sign(params.hash, data, { key: ca.privateKey, dsaEncoding: 'ieee-p1363' });
  if (raw.length !== params.coordBytes * 2) throw new Error('unexpected test ECDSA signature length');
  const signature = Buffer.concat([
    sshString(raw.subarray(0, params.coordBytes)),
    sshString(raw.subarray(params.coordBytes)),
  ]);
  return Buffer.concat([sshString(ca.keyType), sshString(signature)]);
}

export interface HostCertificateOption {
  name: string;
  data?: string | Buffer;
}

function encodeOptionList(options: HostCertificateOption[] = []): Buffer {
  return Buffer.concat(options.map((option) => Buffer.concat([
    sshString(option.name),
    sshString(option.data ?? ''),
  ])));
}

export interface HostCertificateFixtureOptions {
  ca?: TestCertificateAuthority;
  hostAlgorithm?: CertificateKeyAlgorithm;
  certificateType?: 1 | 2;
  principals?: string[];
  validAfter?: bigint;
  validBefore?: bigint;
  criticalOptions?: HostCertificateOption[];
  extensions?: HostCertificateOption[];
  signatureAlgorithm?: string;
  corruptSignature?: boolean;
}

export interface GeneratedHostCertificate {
  ca: TestCertificateAuthority;
  caPublicKey: string;
  caBlob: Buffer;
  certificate: string;
  certificateBlob: Buffer;
  certType: string;
  keyType: string;
  hostPrivateKeyPem: string;
  hostPublicKey: string;
  hostPublicKeyBlob: Buffer;
  fingerprint: string;
}

export function generateHostCertificate(options: HostCertificateFixtureOptions = {}): GeneratedHostCertificate {
  const ca = options.ca ?? createCertificateAuthority('ed25519');
  const pair = generateKeyPair(options.hostAlgorithm ?? 'ed25519');
  const encoding = encodeSSHKey(pair.publicKey);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const type = options.certificateType ?? 2;
  const bodyPrefix = Buffer.concat([
    sshString(encoding.certType),
    sshString(randomBytes(32)),
    ...encoding.fields,
    sshUint64(987654321n),
    sshUint32(type),
    sshString('edgessh-host-test'),
    sshPrincipalList(options.principals ?? ['host.example.com']),
    sshUint64(options.validAfter ?? now - 60n),
    sshUint64(options.validBefore ?? now + 600n),
    sshString(encodeOptionList(options.criticalOptions)),
    sshString(encodeOptionList(options.extensions)),
    sshString(''), // reserved
    sshString(ca.blob),
  ]);
  let signed = signHostCertificate(ca, bodyPrefix, options.signatureAlgorithm);
  if (options.corruptSignature) {
    signed = Buffer.from(signed);
    signed[signed.length - 1] ^= 0xff;
  }
  const blob = Buffer.concat([bodyPrefix, sshString(signed)]);
  return {
    ca,
    caPublicKey: ca.publicKey,
    caBlob: ca.blob,
    certificate: `${encoding.certType} ${blob.toString('base64')} edgessh-host`,
    certificateBlob: blob,
    certType: encoding.certType,
    keyType: encoding.keyType,
    hostPrivateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    hostPublicKey: `${encoding.keyType} ${encoding.blob.toString('base64')}`,
    hostPublicKeyBlob: encoding.blob,
    fingerprint: `SHA256:${createHash('sha256').update(encoding.blob).digest('base64').replace(/=+$/, '')}`,
  };
}
