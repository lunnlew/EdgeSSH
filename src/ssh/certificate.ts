import { concat, encodeString, readUint32, toSSHMPInt } from './utils.ts';

/**
 * OpenSSH 用户证书解析（PROTOCOL.certkeys）。
 *
 * 证书本身是一段 SSH wire 格式的 blob，公钥文件里以
 * `<cert-type> <base64-blob> [comment]` 的形式保存。这里只校验结构、
 * 提取被证书绑定的普通公钥，并确认它是用户证书；证书的 CA 签名与
 * 有效期由服务端最终裁决，避免在客户端重复实现一套可能过严的校验。
 */

export const SSH_ED25519_CERT = 'ssh-ed25519-cert-v01@openssh.com';
export const SSH_ECDSA_P256_CERT = 'ecdsa-sha2-nistp256-cert-v01@openssh.com';
export const SSH_ECDSA_P384_CERT = 'ecdsa-sha2-nistp384-cert-v01@openssh.com';
export const SSH_ECDSA_P521_CERT = 'ecdsa-sha2-nistp521-cert-v01@openssh.com';
export const SSH_RSA_CERT = 'ssh-rsa-cert-v01@openssh.com';
export const SSH_RSA_SHA2_256_CERT = 'rsa-sha2-256-cert-v01@openssh.com';
export const SSH_RSA_SHA2_512_CERT = 'rsa-sha2-512-cert-v01@openssh.com';

const CERT_KEY_TYPES: Record<string, string> = {
  [SSH_ED25519_CERT]: 'ssh-ed25519',
  [SSH_ECDSA_P256_CERT]: 'ecdsa-sha2-nistp256',
  [SSH_ECDSA_P384_CERT]: 'ecdsa-sha2-nistp384',
  [SSH_ECDSA_P521_CERT]: 'ecdsa-sha2-nistp521',
  [SSH_RSA_CERT]: 'ssh-rsa',
};

const ECDSA_CURVE_BY_KEY_TYPE: Record<string, { curve: string; coordBytes: number }> = {
  'ecdsa-sha2-nistp256': { curve: 'nistp256', coordBytes: 32 },
  'ecdsa-sha2-nistp384': { curve: 'nistp384', coordBytes: 48 },
  'ecdsa-sha2-nistp521': { curve: 'nistp521', coordBytes: 66 },
};

const SSH_USER_CERT = 1;
const SSH_HOST_CERT = 2;

export interface ParsedSSHCertificate {
  certType: string;
  keyType: string;
  /** 原始证书 blob，认证时应作为 public key blob 发送。 */
  blob: Uint8Array;
  /** 证书内嵌的普通公钥 blob，用于与私钥匹配。 */
  publicKeyBlob: Uint8Array;
  serial: bigint;
  keyId: string;
  validPrincipals: string[];
  validAfter: bigint;
  validBefore: bigint;
}

function decodeUtf8(data: Uint8Array, label: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    throw new Error(`Malformed SSH certificate ${label}: invalid UTF-8`);
  }
}

function readSSHString(data: Uint8Array, offset: number, label: string): { value: Uint8Array; offset: number } {
  if (offset + 4 > data.length) throw new Error(`Malformed SSH certificate ${label} length`);
  const length = readUint32(data, offset);
  offset += 4;
  if (length > data.length - offset) throw new Error(`Malformed SSH certificate ${label} data`);
  return { value: data.slice(offset, offset + length), offset: offset + length };
}

function readUint64(data: Uint8Array, offset: number, label: string): { value: bigint; offset: number } {
  if (offset + 8 > data.length) throw new Error(`Malformed SSH certificate ${label}`);
  const high = readUint32(data, offset);
  const low = readUint32(data, offset + 4);
  return { value: (BigInt(high) << 32n) | BigInt(low), offset: offset + 8 };
}

function readUint32Field(data: Uint8Array, offset: number, label: string): { value: number; offset: number } {
  if (offset + 4 > data.length) throw new Error(`Malformed SSH certificate ${label}`);
  return { value: readUint32(data, offset), offset: offset + 4 };
}

function readPositiveMPInt(data: Uint8Array, offset: number, label: string): { value: Uint8Array; offset: number } {
  const field = readSSHString(data, offset, label);
  const value = field.value;
  if (value.length === 0 || (value[0] & 0x80) !== 0) {
    throw new Error(`Malformed SSH certificate ${label}: expected a positive MPINT`);
  }
  if (value[0] === 0) {
    if (value.length === 1 || (value[1] & 0x80) === 0) {
      throw new Error(`Malformed SSH certificate ${label}: non-canonical MPINT`);
    }
    return { value: value.slice(1), offset: field.offset };
  }
  return field;
}

function decodeCertificateBase64(encoded: string): Uint8Array {
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error('Malformed SSH certificate Base64 data');
  }
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    throw new Error('Malformed SSH certificate Base64 data');
  }
  if (btoa(binary) !== encoded) throw new Error('Malformed SSH certificate Base64 data');
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function parsePrincipalList(data: Uint8Array): string[] {
  const principals: string[] = [];
  let offset = 0;
  while (offset < data.length) {
    const principal = readSSHString(data, offset, 'valid principals');
    offset = principal.offset;
    const text = decodeUtf8(principal.value, 'valid principals');
    if (!text) throw new Error('Malformed SSH certificate: empty principal');
    principals.push(text);
  }
  return principals;
}

/**
 * 解析 OpenSSH 证书公钥行，返回证书 blob 与内嵌的普通公钥。
 */
export function parseSSHCertificate(certificate: string): ParsedSSHCertificate {
  const trimmed = certificate.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) {
    throw new Error('Malformed SSH certificate: expected a single certificate line');
  }
  const match = /^(\S+)[ \t]+(\S+)(?:[ \t]+.*)?$/.exec(trimmed);
  if (!match) throw new Error('Malformed SSH certificate: expected a public key line');

  const certType = match[1];
  const keyType = CERT_KEY_TYPES[certType];
  if (!keyType) {
    throw new Error(`Unsupported SSH certificate type: ${certType}`);
  }

  const blob = decodeCertificateBase64(match[2]);
  let offset = 0;

  const innerTypeField = readSSHString(blob, offset, 'type');
  offset = innerTypeField.offset;
  const innerType = decodeUtf8(innerTypeField.value, 'type');
  if (innerType !== certType) {
    throw new Error('Malformed SSH certificate: certificate type does not match its key header');
  }

  const nonce = readSSHString(blob, offset, 'nonce');
  offset = nonce.offset;
  if (nonce.value.length === 0) throw new Error('Malformed SSH certificate nonce');

  let publicKeyBlob: Uint8Array;
  if (keyType === 'ssh-ed25519') {
    const key = readSSHString(blob, offset, 'Ed25519 public key');
    offset = key.offset;
    if (key.value.length !== 32) throw new Error('Malformed SSH certificate Ed25519 public key length');
    publicKeyBlob = concat(encodeString(keyType), encodeString(key.value));
  } else if (keyType === 'ssh-rsa') {
    const exponent = readPositiveMPInt(blob, offset, 'RSA public exponent');
    offset = exponent.offset;
    const modulus = readPositiveMPInt(blob, offset, 'RSA modulus');
    offset = modulus.offset;
    if (modulus.value.length < 64 || (exponent.value[exponent.value.length - 1] & 1) === 0) {
      throw new Error('Malformed SSH certificate RSA public key');
    }
    publicKeyBlob = concat(encodeString(keyType), toSSHMPInt(exponent.value), toSSHMPInt(modulus.value));
  } else {
    const curve = readSSHString(blob, offset, 'ECDSA curve');
    offset = curve.offset;
    const point = readSSHString(blob, offset, 'ECDSA public key');
    offset = point.offset;
    const expected = ECDSA_CURVE_BY_KEY_TYPE[keyType];
    if (decodeUtf8(curve.value, 'ECDSA curve') !== expected.curve) {
      throw new Error('Malformed SSH certificate ECDSA curve');
    }
    if (point.value.length !== 1 + expected.coordBytes * 2 || point.value[0] !== 0x04) {
      throw new Error('Malformed SSH certificate ECDSA public key point');
    }
    publicKeyBlob = concat(encodeString(keyType), encodeString(curve.value), encodeString(point.value));
  }

  const serial = readUint64(blob, offset, 'serial');
  offset = serial.offset;
  const certTypeNumber = readUint32Field(blob, offset, 'type');
  offset = certTypeNumber.offset;
  if (certTypeNumber.value === SSH_HOST_CERT) {
    throw new Error('Host SSH certificates cannot be used for user authentication');
  }
  if (certTypeNumber.value !== SSH_USER_CERT) throw new Error('Malformed SSH certificate: unknown certificate type');

  const keyId = readSSHString(blob, offset, 'key ID');
  offset = keyId.offset;
  const principals = readSSHString(blob, offset, 'valid principals');
  offset = principals.offset;
  const validAfter = readUint64(blob, offset, 'valid after');
  offset = validAfter.offset;
  const validBefore = readUint64(blob, offset, 'valid before');
  offset = validBefore.offset;
  const criticalOptions = readSSHString(blob, offset, 'critical options');
  offset = criticalOptions.offset;
  const extensions = readSSHString(blob, offset, 'extensions');
  offset = extensions.offset;
  const reserved = readSSHString(blob, offset, 'reserved');
  offset = reserved.offset;
  if (reserved.value.length !== 0) throw new Error('Malformed SSH certificate: reserved field must be empty');
  const signatureKey = readSSHString(blob, offset, 'signature key');
  offset = signatureKey.offset;
  if (signatureKey.value.length === 0) throw new Error('Malformed SSH certificate signature key');
  const signature = readSSHString(blob, offset, 'signature');
  offset = signature.offset;
  if (signature.value.length === 0) throw new Error('Malformed SSH certificate signature');
  if (offset !== blob.length) throw new Error('Trailing data in SSH certificate');

  return {
    certType,
    keyType,
    blob,
    publicKeyBlob,
    serial: serial.value,
    keyId: decodeUtf8(keyId.value, 'key ID'),
    validPrincipals: parsePrincipalList(principals.value),
    validAfter: validAfter.value,
    validBefore: validBefore.value,
  };
}
