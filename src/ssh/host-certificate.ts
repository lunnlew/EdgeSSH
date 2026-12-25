import {
  SSH_ED25519_CERT,
  SSH_ECDSA_P256_CERT,
  SSH_ECDSA_P384_CERT,
  SSH_ECDSA_P521_CERT,
  SSH_RSA_CERT,
  SSH_RSA_SHA2_256_CERT,
  SSH_RSA_SHA2_512_CERT,
} from './certificate.ts';
import { concat, encodeString, readUint32, toBufferSource, toSSHMPInt } from './utils.ts';

/**
 * OpenSSH 主机证书（PROTOCOL.certkeys）解析与 CA 校验。
 *
 * 只在建立连接/重协商时做一次证书签名与主机名校验；不增加终端会话时长，
 * 适合 Workers Free 档。仅接受 Ed25519、ECDSA P-256/P-384/P-521 与使用
 * SHA-2 签名的 RSA CA；不提供 SHA-1（ssh-rsa）证书签名。
 */

const SSH_ED25519 = 'ssh-ed25519';
const SSH_RSA = 'ssh-rsa';
const SSH_ECDSA_P256 = 'ecdsa-sha2-nistp256';
const SSH_ECDSA_P384 = 'ecdsa-sha2-nistp384';
const SSH_ECDSA_P521 = 'ecdsa-sha2-nistp521';

const HOST_CERT_KEY_TYPES: Record<string, string> = {
  [SSH_ED25519_CERT]: SSH_ED25519,
  [SSH_ECDSA_P256_CERT]: SSH_ECDSA_P256,
  [SSH_ECDSA_P384_CERT]: SSH_ECDSA_P384,
  [SSH_ECDSA_P521_CERT]: SSH_ECDSA_P521,
  [SSH_RSA_CERT]: SSH_RSA,
};

const CA_KEY_TYPES = new Set([SSH_ED25519, SSH_RSA, SSH_ECDSA_P256, SSH_ECDSA_P384, SSH_ECDSA_P521]);

const ECDSA_CURVES: Record<string, { curve: string; curveName: string; coordBytes: number; hash: string }> = {
  [SSH_ECDSA_P256]: { curve: 'P-256', curveName: 'nistp256', coordBytes: 32, hash: 'SHA-256' },
  [SSH_ECDSA_P384]: { curve: 'P-384', curveName: 'nistp384', coordBytes: 48, hash: 'SHA-384' },
  [SSH_ECDSA_P521]: { curve: 'P-521', curveName: 'nistp521', coordBytes: 66, hash: 'SHA-512' },
};

export const HOST_CERTIFICATE_ALGORITHMS = [
  SSH_ED25519_CERT,
  SSH_ECDSA_P256_CERT,
  SSH_ECDSA_P384_CERT,
  SSH_ECDSA_P521_CERT,
  SSH_RSA_SHA2_512_CERT,
  SSH_RSA_SHA2_256_CERT,
] as const;

export interface ParsedPublicKey {
  type: string;
  blob: Uint8Array;
  ed25519?: Uint8Array;
  ecdsa?: { curve: string; point: Uint8Array; coordBytes: number; hash: string };
  rsa?: { exponent: Uint8Array; modulus: Uint8Array };
}

export interface HostCaKey {
  type: string;
  blob: Uint8Array;
  key: ParsedPublicKey;
}

export interface HostCertificate {
  certType: string;
  keyType: string;
  blob: Uint8Array;
  publicKeyBlob: Uint8Array;
  serial: bigint;
  keyId: string;
  validPrincipals: string[];
  validAfter: bigint;
  validBefore: bigint;
  criticalOptions: Uint8Array;
  extensions: Uint8Array;
  signatureKeyBlob: Uint8Array;
  signatureBlob: Uint8Array;
  signedData: Uint8Array;
}

function decodeUtf8(data: Uint8Array, label: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    throw new Error(`Malformed ${label}: invalid UTF-8`);
  }
}

function readSSHString(data: Uint8Array, offset: number, label: string): { value: Uint8Array; offset: number } {
  if (offset + 4 > data.length) throw new Error(`Malformed ${label} length`);
  const length = readUint32(data, offset);
  offset += 4;
  if (length > data.length - offset) throw new Error(`Malformed ${label} data`);
  return { value: data.slice(offset, offset + length), offset: offset + length };
}

function readUint64(data: Uint8Array, offset: number, label: string): { value: bigint; offset: number } {
  if (offset + 8 > data.length) throw new Error(`Malformed ${label}`);
  const high = readUint32(data, offset);
  const low = readUint32(data, offset + 4);
  return { value: (BigInt(high) << 32n) | BigInt(low), offset: offset + 8 };
}

function readUint32Field(data: Uint8Array, offset: number, label: string): { value: number; offset: number } {
  if (offset + 4 > data.length) throw new Error(`Malformed ${label}`);
  return { value: readUint32(data, offset), offset: offset + 4 };
}

function readPositiveMPInt(data: Uint8Array, offset: number, label: string): { value: Uint8Array; offset: number } {
  const field = readSSHString(data, offset, label);
  const value = field.value;
  if (value.length === 0 || (value[0] & 0x80) !== 0) {
    throw new Error(`Malformed ${label}: expected a positive MPINT`);
  }
  if (value[0] === 0) {
    if (value.length === 1 || (value[1] & 0x80) === 0) {
      throw new Error(`Malformed ${label}: non-canonical MPINT`);
    }
    return { value: value.slice(1), offset: field.offset };
  }
  return field;
}

function decodeBase64(encoded: string, label: string): Uint8Array {
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error(`Malformed ${label} Base64 data`);
  }
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    throw new Error(`Malformed ${label} Base64 data`);
  }
  if (btoa(binary) !== encoded) throw new Error(`Malformed ${label} Base64 data`);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function parsePublicKeyBlob(blob: Uint8Array, label: string): ParsedPublicKey {
  let offset = 0;
  const typeField = readSSHString(blob, offset, `${label} type`);
  offset = typeField.offset;
  const type = decodeUtf8(typeField.value, `${label} type`);
  if (!CA_KEY_TYPES.has(type)) throw new Error(`Unsupported host CA key type: ${type}`);
  if (type === SSH_ED25519) {
    const key = readSSHString(blob, offset, label);
    offset = key.offset;
    if (key.value.length !== 32) throw new Error(`Malformed ${label}: invalid Ed25519 public key length`);
    if (offset !== blob.length) throw new Error(`Malformed ${label}: trailing data`);
    return { type, blob, ed25519: key.value };
  }
  if (type === SSH_RSA) {
    const exponent = readPositiveMPInt(blob, offset, `${label} RSA public exponent`);
    offset = exponent.offset;
    const modulus = readPositiveMPInt(blob, offset, `${label} RSA modulus`);
    offset = modulus.offset;
    if (offset !== blob.length || modulus.value.length < 64 || (exponent.value[exponent.value.length - 1] & 1) === 0) {
      throw new Error(`Malformed ${label}: invalid RSA public key`);
    }
    return { type, blob, rsa: { exponent: exponent.value, modulus: modulus.value } };
  }
  const curve = ECDSA_CURVES[type];
  const curveField = readSSHString(blob, offset, `${label} ECDSA curve`);
  offset = curveField.offset;
  const point = readSSHString(blob, offset, `${label} ECDSA public key`);
  offset = point.offset;
  if (decodeUtf8(curveField.value, `${label} ECDSA curve`) !== curve.curveName) {
    throw new Error(`Malformed ${label} ECDSA curve`);
  }
  if (offset !== blob.length || point.value.length !== 1 + curve.coordBytes * 2 || point.value[0] !== 0x04) {
    throw new Error(`Malformed ${label} ECDSA public key`);
  }
  return { type, blob, ecdsa: { curve: curve.curve, point: point.value, coordBytes: curve.coordBytes, hash: curve.hash } };
}

/**
 * 解析单行 OpenSSH 公钥，作为受信任的主机证书 CA 公钥。
 * 不接受 @cert-authority known_hosts 行、证书行或 SHA-1/DSA 密钥类型。
 */
export function parseHostCaKey(value: string): HostCaKey {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error('Host CA key must be a single SSH public key line');
  }
  const match = /^(\S+)[ \t]+(\S+)(?:[ \t]+.*)?$/.exec(trimmed);
  if (!match) throw new Error('Host CA key must be a single SSH public key line');
  const type = match[1];
  if (type.endsWith('-cert-v01@openssh.com')) {
    throw new Error('Host CA key must be a plain SSH public key, not a certificate');
  }
  if (!CA_KEY_TYPES.has(type)) {
    throw new Error(`Unsupported host CA key type: ${type}`);
  }
  const blob = decodeBase64(match[2], 'host CA key');
  const key = parsePublicKeyBlob(blob, 'host CA key');
  if (key.type !== type) throw new Error('Host CA key type does not match its key data');
  return { type, blob, key };
}

export function isHostCertificateKeyType(keyType: string): boolean {
  return Object.prototype.hasOwnProperty.call(HOST_CERT_KEY_TYPES, keyType);
}

/** 判断协商出的 host key algorithm 是否与服务器返回的证书 blob 类型匹配。 */
export function isHostCertificateAlgorithmCompatible(negotiated: string, certKeyType: string): boolean {
  if (!isHostCertificateKeyType(certKeyType)) return false;
  if (negotiated === certKeyType) return true;
  return certKeyType === SSH_RSA_CERT
    && (negotiated === SSH_RSA_SHA2_512_CERT || negotiated === SSH_RSA_SHA2_256_CERT);
}

/** 把 KEX 协商出的证书算法映射为证书内宿主机签名使用的算法。 */
export function hostCertificateSignatureAlgorithm(negotiated: string): string | null {
  switch (negotiated) {
    case SSH_ED25519_CERT: return SSH_ED25519;
    case SSH_ECDSA_P256_CERT: return SSH_ECDSA_P256;
    case SSH_ECDSA_P384_CERT: return SSH_ECDSA_P384;
    case SSH_ECDSA_P521_CERT: return SSH_ECDSA_P521;
    case SSH_RSA_SHA2_512_CERT: return 'rsa-sha2-512';
    case SSH_RSA_SHA2_256_CERT: return 'rsa-sha2-256';
    default: return null;
  }
}

function parsePrincipalList(data: Uint8Array): string[] {
  const principals: string[] = [];
  let offset = 0;
  while (offset < data.length) {
    const principal = readSSHString(data, offset, 'SSH host certificate principals');
    offset = principal.offset;
    const text = decodeUtf8(principal.value, 'SSH host certificate principals');
    if (!text) throw new Error('Malformed SSH host certificate: empty principal');
    principals.push(text);
  }
  return principals;
}

export function parseSSHHostCertificateBlob(blob: Uint8Array): HostCertificate {
  let offset = 0;
  const certTypeField = readSSHString(blob, offset, 'SSH host certificate type');
  offset = certTypeField.offset;
  const certType = decodeUtf8(certTypeField.value, 'SSH host certificate type');
  const keyType = HOST_CERT_KEY_TYPES[certType];
  if (!keyType) throw new Error(`Unsupported SSH host certificate type: ${certType}`);

  const nonce = readSSHString(blob, offset, 'SSH host certificate nonce');
  offset = nonce.offset;
  if (nonce.value.length === 0) throw new Error('Malformed SSH host certificate nonce');

  let publicKeyBlob: Uint8Array;
  if (keyType === SSH_ED25519) {
    const key = readSSHString(blob, offset, 'SSH host certificate Ed25519 public key');
    offset = key.offset;
    if (key.value.length !== 32) throw new Error('Malformed SSH host certificate Ed25519 public key length');
    publicKeyBlob = concat(encodeString(keyType), encodeString(key.value));
  } else if (keyType === SSH_RSA) {
    const exponent = readPositiveMPInt(blob, offset, 'SSH host certificate RSA public exponent');
    offset = exponent.offset;
    const modulus = readPositiveMPInt(blob, offset, 'SSH host certificate RSA modulus');
    offset = modulus.offset;
    if (modulus.value.length < 64 || (exponent.value[exponent.value.length - 1] & 1) === 0) {
      throw new Error('Malformed SSH host certificate RSA public key');
    }
    publicKeyBlob = concat(encodeString(keyType), toSSHMPInt(exponent.value), toSSHMPInt(modulus.value));
  } else {
    const curve = readSSHString(blob, offset, 'SSH host certificate ECDSA curve');
    offset = curve.offset;
    const point = readSSHString(blob, offset, 'SSH host certificate ECDSA public key');
    offset = point.offset;
    const expected = ECDSA_CURVES[keyType];
    if (decodeUtf8(curve.value, 'SSH host certificate ECDSA curve') !== expected.curveName) {
      throw new Error('Malformed SSH host certificate ECDSA curve');
    }
    if (point.value.length !== 1 + expected.coordBytes * 2 || point.value[0] !== 0x04) {
      throw new Error('Malformed SSH host certificate ECDSA public key point');
    }
    publicKeyBlob = concat(encodeString(keyType), encodeString(curve.value), encodeString(point.value));
  }

  const serial = readUint64(blob, offset, 'SSH host certificate serial');
  offset = serial.offset;
  const typeNumber = readUint32Field(blob, offset, 'SSH host certificate type number');
  offset = typeNumber.offset;
  if (typeNumber.value === 1) throw new Error('User SSH certificates cannot be used as host certificates');
  if (typeNumber.value !== 2) throw new Error('Malformed SSH host certificate: unknown certificate type');

  const keyId = readSSHString(blob, offset, 'SSH host certificate key ID');
  offset = keyId.offset;
  const principals = readSSHString(blob, offset, 'SSH host certificate principals');
  offset = principals.offset;
  const validAfter = readUint64(blob, offset, 'SSH host certificate valid after');
  offset = validAfter.offset;
  const validBefore = readUint64(blob, offset, 'SSH host certificate valid before');
  offset = validBefore.offset;
  const criticalOptions = readSSHString(blob, offset, 'SSH host certificate critical options');
  offset = criticalOptions.offset;
  const extensions = readSSHString(blob, offset, 'SSH host certificate extensions');
  offset = extensions.offset;
  const reserved = readSSHString(blob, offset, 'SSH host certificate reserved field');
  offset = reserved.offset;
  if (reserved.value.length !== 0) throw new Error('Malformed SSH host certificate: reserved field must be empty');
  const signatureKey = readSSHString(blob, offset, 'SSH host certificate signature key');
  offset = signatureKey.offset;
  if (signatureKey.value.length === 0) throw new Error('Malformed SSH host certificate signature key');
  const signedData = blob.subarray(0, offset);
  const signature = readSSHString(blob, offset, 'SSH host certificate signature');
  offset = signature.offset;
  if (signature.value.length === 0) throw new Error('Malformed SSH host certificate signature');
  if (offset !== blob.length) throw new Error('Trailing data in SSH host certificate');

  return {
    certType,
    keyType,
    blob,
    publicKeyBlob,
    serial: serial.value,
    keyId: decodeUtf8(keyId.value, 'SSH host certificate key ID'),
    validPrincipals: parsePrincipalList(principals.value),
    validAfter: validAfter.value,
    validBefore: validBefore.value,
    criticalOptions: criticalOptions.value,
    extensions: extensions.value,
    signatureKeyBlob: signatureKey.value,
    signatureBlob: signature.value,
    signedData,
  };
}

interface HostCertificateOption { name: string; data: Uint8Array }

function parseOptionList(data: Uint8Array, label: string): HostCertificateOption[] {
  const options: HostCertificateOption[] = [];
  let offset = 0;
  while (offset < data.length) {
    const name = readSSHString(data, offset, `SSH host certificate ${label} name`);
    offset = name.offset;
    const value = readSSHString(data, offset, `SSH host certificate ${label} value`);
    offset = value.offset;
    const text = decodeUtf8(name.value, `SSH host certificate ${label} name`);
    if (!text) throw new Error(`Malformed SSH host certificate ${label}`);
    options.push({ name: text, data: value.value });
  }
  return options;
}

function matchHostPrincipal(hostname: string, principal: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const pattern = principal.toLowerCase().replace(/\.$/, '');
  if (!host || !pattern) return false;
  let expression = '^';
  for (const char of pattern) {
    if (char === '*') expression += '.*';
    else if (char === '?') expression += '.';
    else if (/[\\^$.*+?()[\]{}|]/.test(char)) expression += `\\${char}`;
    else expression += char;
  }
  expression += '$';
  return new RegExp(expression).test(host);
}

function parseSSHSignature(blob: Uint8Array): { algorithm: string; signature: Uint8Array } {
  const algorithm = readSSHString(blob, 0, 'SSH host certificate signature algorithm');
  const signature = readSSHString(blob, algorithm.offset, 'SSH host certificate signature data');
  if (signature.offset !== blob.length) throw new Error('Malformed SSH host certificate signature');
  return { algorithm: decodeUtf8(algorithm.value, 'SSH host certificate signature algorithm'), signature: signature.value };
}

function ecdsaSignatureToRaw(blob: Uint8Array, coordBytes: number): Uint8Array {
  const rField = readSSHString(blob, 0, 'SSH host certificate ECDSA signature r');
  const sField = readSSHString(blob, rField.offset, 'SSH host certificate ECDSA signature s');
  if (sField.offset !== blob.length) throw new Error('Malformed SSH host certificate ECDSA signature');
  const strip = (value: Uint8Array, label: string): Uint8Array => {
    let start = 0;
    while (start < value.length - 1 && value[start] === 0) start++;
    const stripped = value.subarray(start);
    if (stripped.length > coordBytes) throw new Error(`SSH host certificate ECDSA signature ${label} is too large`);
    return stripped;
  };
  const r = strip(rField.value, 'r');
  const s = strip(sField.value, 's');
  const raw = new Uint8Array(coordBytes * 2);
  raw.set(r, coordBytes - r.length);
  raw.set(s, coordBytes * 2 - s.length);
  return raw;
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function verifyCertificateSignature(certificate: HostCertificate, caKey: HostCaKey): Promise<void> {
  const { algorithm, signature } = parseSSHSignature(certificate.signatureBlob);
  const key = caKey.key;
  let verified = false;
  if (key.type === SSH_ED25519) {
    if (algorithm !== SSH_ED25519 || signature.length !== 64 || !key.ed25519) {
      throw new Error('Host certificate signature algorithm does not match the Ed25519 CA key');
    }
    const cryptoKey = await crypto.subtle.importKey('raw', toBufferSource(key.ed25519), { name: 'Ed25519' }, false, ['verify']);
    verified = await crypto.subtle.verify('Ed25519', cryptoKey, toBufferSource(signature), toBufferSource(certificate.signedData));
  } else if (key.ecdsa) {
    if (algorithm !== key.type) throw new Error(`Host certificate signature algorithm ${algorithm} does not match the CA key`);
    const rawSignature = ecdsaSignatureToRaw(signature, key.ecdsa.coordBytes);
    const cryptoKey = await crypto.subtle.importKey('raw', toBufferSource(key.ecdsa.point), { name: 'ECDSA', namedCurve: key.ecdsa.curve }, false, ['verify']);
    verified = await crypto.subtle.verify({ name: 'ECDSA', hash: key.ecdsa.hash }, cryptoKey, toBufferSource(rawSignature), toBufferSource(certificate.signedData));
  } else if (key.rsa) {
    if (algorithm === SSH_RSA) throw new Error('SHA-1 RSA host certificate signatures are not supported');
    if (algorithm !== 'rsa-sha2-256' && algorithm !== 'rsa-sha2-512') {
      throw new Error(`Unsupported RSA host certificate signature algorithm: ${algorithm}`);
    }
    const hash = algorithm === 'rsa-sha2-512' ? 'SHA-512' : 'SHA-256';
    const cryptoKey = await crypto.subtle.importKey('jwk', {
      kty: 'RSA', n: base64Url(key.rsa.modulus), e: base64Url(key.rsa.exponent), ext: true,
    }, { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['verify']);
    verified = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, toBufferSource(signature), toBufferSource(certificate.signedData));
  } else {
    throw new Error(`Unsupported host CA key type: ${key.type}`);
  }
  if (!verified) throw new Error('Host certificate signature verification failed');
}

export interface VerifyHostCertificateOptions {
  certificate: HostCertificate;
  caKey: HostCaKey;
  hostname: string;
  nowMs?: number;
}

export async function verifyHostCertificate({ certificate, caKey, hostname, nowMs }: VerifyHostCertificateOptions): Promise<void> {
  const now = BigInt(Math.floor((nowMs ?? Date.now()) / 1000));
  if (now < certificate.validAfter) throw new Error('SSH host certificate is not yet valid');
  if (now >= certificate.validBefore) throw new Error('SSH host certificate has expired');
  parseOptionList(certificate.extensions, 'extensions');
  const criticalOptions = parseOptionList(certificate.criticalOptions, 'critical options');
  if (criticalOptions.length > 0) {
    throw new Error(`Unsupported SSH host certificate critical option: ${criticalOptions[0].name}`);
  }
  if (!certificate.validPrincipals.some((principal) => matchHostPrincipal(hostname, principal))) {
    throw new Error(`SSH host certificate is not valid for ${hostname}`);
  }
  if (!bytesEqual(certificate.signatureKeyBlob, caKey.blob)) {
    throw new Error('SSH host certificate is not signed by the configured CA key');
  }
  await verifyCertificateSignature(certificate, caKey);
}
