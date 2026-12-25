/**
 * PEM / PKCS#8 私钥解析。
 *
 * 支持以下容器格式（OpenSSH 新格式在 auth.ts 中单独处理）：
 * - PKCS#1：`-----BEGIN RSA PRIVATE KEY-----`
 * - SEC1：`-----BEGIN EC PRIVATE KEY-----`
 * - PKCS#8：`-----BEGIN PRIVATE KEY-----`（RSA / EC / Ed25519）
 * - 加密 PKCS#8：`-----BEGIN ENCRYPTED PRIVATE KEY-----`（PBES2 + PBKDF2 + AES-CBC）
 *
 * 这里只负责把 ASN.1 DER 解成原始密钥分量；导入 WebCrypto、推导公钥和拼装
 * SSH 公钥 blob 都在 auth.ts 中完成，以便和 OpenSSH 新格式共用同一套校验。
 */
import { aes } from './aes.ts';
import { toBufferSource } from './utils.ts';

export type PEMNamedCurve = 'P-256' | 'P-384' | 'P-521';

export type PEMKeyMaterial =
  | {
    kind: 'rsa';
    n: Uint8Array;
    e: Uint8Array;
    d: Uint8Array;
    p: Uint8Array;
    q: Uint8Array;
    dp: Uint8Array;
    dq: Uint8Array;
    qi: Uint8Array;
  }
  | { kind: 'ec'; namedCurve: PEMNamedCurve; privateKey: Uint8Array; publicKey?: Uint8Array }
  | { kind: 'ed25519'; seed: Uint8Array; publicKey?: Uint8Array };

const PEM_PATTERN = /^-----BEGIN ([A-Z0-9][A-Z0-9 ]*)-----\r?\n([\s\S]*?)\r?\n-----END \1-----$/;

const OID_RSA_ENCRYPTION = '1.2.840.113549.1.1.1';
const OID_EC_PUBLIC_KEY = '1.2.840.10045.2.1';
const OID_ED25519 = '1.3.101.112';
const OID_PBES2 = '1.2.840.113549.1.5.13';
const OID_PBKDF2 = '1.2.840.113549.1.5.12';

const CURVE_OIDS: Record<string, PEMNamedCurve> = {
  '1.2.840.10045.3.1.7': 'P-256',
  '1.3.132.0.34': 'P-384',
  '1.3.132.0.35': 'P-521',
};

type PBKDF2Hash = 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512';
const PBKDF2_PRF_OIDS: Record<string, PBKDF2Hash> = {
  '1.2.840.113549.2.7': 'SHA-1',
  '1.2.840.113549.2.9': 'SHA-256',
  '1.2.840.113549.2.10': 'SHA-384',
  '1.2.840.113549.2.11': 'SHA-512',
};

const PBES2_CIPHERS: Record<string, number> = {
  '2.16.840.1.101.3.4.1.2': 16, // aes128-CBC
  '2.16.840.1.101.3.4.1.22': 24, // aes192-CBC
  '2.16.840.1.101.3.4.1.42': 32, // aes256-CBC
};

const MAX_PBKDF2_ITERATIONS = 10_000_000;

/** 返回 PEM 头中的标签；格式不完整时返回 null（由调用方报不支持格式）。 */
export function readPEMLabel(pem: string): string | null {
  const match = PEM_PATTERN.exec(pem.trim());
  return match ? match[1] : null;
}

export async function parsePEMPrivateKey(pem: string, label: string, passphrase?: string): Promise<PEMKeyMaterial> {
  const der = decodePEMBody(pem, label);
  switch (label) {
    case 'RSA PRIVATE KEY':
      return parsePKCS1(der, 'PKCS#1 RSA private key');
    case 'EC PRIVATE KEY':
      return parseSEC1(der, undefined, 'SEC1 EC private key');
    case 'PRIVATE KEY':
      return parsePKCS8(der, 'PKCS#8 private key');
    case 'ENCRYPTED PRIVATE KEY': {
      const decrypted = await decryptPKCS8(der, passphrase);
      try {
        return parsePKCS8(decrypted, 'PKCS#8 private key');
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        // 口令错误时解出的 DER 往往在结构校验处失败；只有明确的「不支持」才原样抛出。
        if (message.startsWith('Unsupported')) throw error;
        throw new Error('Incorrect private key passphrase');
      }
    }
    default:
      throw new Error(`Unsupported private key format: ${label}`);
  }
}

function decodePEMBody(pem: string, label: string): Uint8Array {
  const match = PEM_PATTERN.exec(pem.trim());
  if (!match || match[1] !== label) throw new Error('Malformed PEM private key');
  const body = match[2];
  if (/^(Proc-Type|DEK-Info):/im.test(body)) {
    throw new Error('Legacy encrypted PEM private keys are not supported; convert the key to PKCS#8');
  }
  const b64 = body.replace(/\s+/g, '');
  if (b64.length === 0 || b64.length % 4 !== 0) throw new Error('Malformed PEM private key Base64 data');
  try {
    const binary = atob(b64);
    if (btoa(binary) !== b64) throw new Error('non-canonical Base64');
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    throw new Error('Malformed PEM private key Base64 data');
  }
}

interface DERChild { tag: number; value: Uint8Array }

function readDERElement(data: Uint8Array, offset: number, label: string): { tag: number; value: Uint8Array; end: number } {
  if (offset >= data.length) throw new Error(`Malformed ${label}: unexpected end of DER data`);
  const tag = data[offset++];
  if ((tag & 0x1f) === 0x1f) throw new Error(`Malformed ${label}: unsupported DER tag`);
  if (offset >= data.length) throw new Error(`Malformed ${label}: truncated DER length`);
  let length = data[offset++];
  if ((length & 0x80) !== 0) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || offset + count > data.length) throw new Error(`Malformed ${label}: invalid DER length`);
    if (data[offset] === 0) throw new Error(`Malformed ${label}: non-canonical DER length`);
    length = 0;
    for (let index = 0; index < count; index++) length = length * 256 + data[offset + index];
    offset += count;
    if (length < 0x80) throw new Error(`Malformed ${label}: non-canonical DER length`);
  }
  const end = offset + length;
  if (end > data.length) throw new Error(`Malformed ${label}: DER element exceeds data`);
  return { tag, value: data.subarray(offset, end), end };
}

function readDERChildren(data: Uint8Array, label: string): DERChild[] {
  const children: DERChild[] = [];
  let offset = 0;
  while (offset < data.length) {
    const element = readDERElement(data, offset, label);
    children.push({ tag: element.tag, value: element.value });
    offset = element.end;
  }
  return children;
}

function parseSequence(data: Uint8Array, label: string): Uint8Array {
  const element = readDERElement(data, 0, label);
  if (element.tag !== 0x30) throw new Error(`Malformed ${label}: expected SEQUENCE`);
  if (element.end !== data.length) throw new Error(`Malformed ${label}: trailing data`);
  return element.value;
}

function decodeOID(value: Uint8Array, label: string): string {
  if (value.length === 0) throw new Error(`Malformed ${label}: empty OID`);
  const arcs: number[] = [];
  let current = 0;
  let open = false;
  for (const byte of value) {
    if (!open && byte === 0x80) throw new Error(`Malformed ${label}: non-canonical OID`);
    open = true;
    if (current > Math.floor((Number.MAX_SAFE_INTEGER - 127) / 128)) throw new Error(`Malformed ${label}: OID is too large`);
    current = current * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      arcs.push(current);
      current = 0;
      open = false;
    }
  }
  if (open || arcs.length === 0) throw new Error(`Malformed ${label}: truncated OID`);
  const first = arcs.shift()!;
  const root = first < 40 ? 0 : first < 80 ? 1 : 2;
  return [root, first - root * 40, ...arcs].join('.');
}

function readOID(child: DERChild, label: string): string {
  if (child.tag !== 0x06) throw new Error(`Malformed ${label}: expected OBJECT IDENTIFIER`);
  return decodeOID(child.value, label);
}

function readIntegerBytes(child: DERChild, label: string): Uint8Array {
  if (child.tag !== 0x02) throw new Error(`Malformed ${label}: expected INTEGER`);
  const value = child.value;
  if (value.length === 0) throw new Error(`Malformed ${label}: empty INTEGER`);
  if ((value[0] & 0x80) !== 0) throw new Error(`Malformed ${label}: negative INTEGER`);
  if (value.length > 1 && value[0] === 0 && (value[1] & 0x80) === 0) throw new Error(`Malformed ${label}: non-canonical INTEGER`);
  const start = value[0] === 0 ? 1 : 0;
  if (start === value.length) throw new Error(`Malformed ${label}: INTEGER is zero`);
  return value.slice(start);
}

function readIntegerNumber(child: DERChild, label: string): number {
  if (child.tag !== 0x02) throw new Error(`Malformed ${label}: expected INTEGER`);
  let value = child.value;
  if (value.length === 0) throw new Error(`Malformed ${label}: empty INTEGER`);
  if ((value[0] & 0x80) !== 0) throw new Error(`Malformed ${label}: negative INTEGER`);
  if (value.length > 1 && value[0] === 0 && (value[1] & 0x80) === 0) throw new Error(`Malformed ${label}: non-canonical INTEGER`);
  if (value[0] === 0) value = value.subarray(1);
  if (value.length > 4) throw new Error(`Malformed ${label}: INTEGER is too large`);
  let result = 0;
  for (const byte of value) result = result * 256 + byte;
  return result;
}

function readOctetString(child: DERChild, label: string): Uint8Array {
  if (child.tag !== 0x04) throw new Error(`Malformed ${label}: expected OCTET STRING`);
  return child.value;
}

function readBitString(child: DERChild, label: string): Uint8Array {
  if (child.tag !== 0x03) throw new Error(`Malformed ${label}: expected BIT STRING`);
  if (child.value.length < 2 || child.value[0] !== 0) throw new Error(`Malformed ${label}: invalid BIT STRING`);
  return child.value.slice(1);
}

function parseNamedCurve(oid: string): PEMNamedCurve {
  const curve = CURVE_OIDS[oid];
  if (!curve) throw new Error(`Unsupported ECDSA curve: ${oid}`);
  return curve;
}

function curveCoordBytes(curve: PEMNamedCurve): number {
  return curve === 'P-256' ? 32 : curve === 'P-384' ? 48 : 66;
}

function parsePKCS1(data: Uint8Array, label: string): Extract<PEMKeyMaterial, { kind: 'rsa' }> {
  const children = readDERChildren(parseSequence(data, label), label);
  if (children.length !== 9) throw new Error(`Malformed ${label}: expected 9 fields`);
  const version = readIntegerNumber(children[0], `${label} version`);
  if (version !== 0) throw new Error(`Unsupported ${label} version ${version}`);
  const n = readIntegerBytes(children[1], `${label} modulus`);
  const e = readIntegerBytes(children[2], `${label} public exponent`);
  const d = readIntegerBytes(children[3], `${label} private exponent`);
  const p = readIntegerBytes(children[4], `${label} prime p`);
  const q = readIntegerBytes(children[5], `${label} prime q`);
  const dp = readIntegerBytes(children[6], `${label} exponent1`);
  const dq = readIntegerBytes(children[7], `${label} exponent2`);
  const qi = readIntegerBytes(children[8], `${label} coefficient`);
  return { kind: 'rsa', n, e, d, p, q, dp, dq, qi };
}

function parseSEC1(
  data: Uint8Array,
  expectedCurve: PEMNamedCurve | undefined,
  label: string,
): Extract<PEMKeyMaterial, { kind: 'ec' }> {
  const children = readDERChildren(parseSequence(data, label), label);
  if (children.length < 2 || children.length > 4) throw new Error(`Malformed ${label}: unexpected field count`);
  const version = readIntegerNumber(children[0], `${label} version`);
  if (version !== 1) throw new Error(`Unsupported ${label} version ${version}`);
  const privateKeyRaw = readOctetString(children[1], `${label} private key`);

  let curve = expectedCurve;
  let publicKey: Uint8Array | undefined;
  for (let index = 2; index < children.length; index++) {
    const child = children[index];
    if (child.tag === 0xa0) {
      const inner = readDERChildren(child.value, `${label} parameters`);
      if (inner.length !== 1) throw new Error(`Malformed ${label}: invalid curve parameters`);
      const innerCurve = parseNamedCurve(readOID(inner[0], `${label} curve`));
      if (curve && curve !== innerCurve) throw new Error(`${label} curve does not match`);
      curve = innerCurve;
    } else if (child.tag === 0xa1) {
      if (publicKey) throw new Error(`Malformed ${label}: duplicate public key`);
      const inner = readDERChildren(child.value, `${label} public key`);
      if (inner.length !== 1) throw new Error(`Malformed ${label}: invalid public key`);
      publicKey = readBitString(inner[0], `${label} public key`);
    } else {
      throw new Error(`Malformed ${label}: unexpected field tag 0x${child.tag.toString(16)}`);
    }
  }
  if (!curve) throw new Error(`${label} does not specify a named curve`);

  const coordBytes = curveCoordBytes(curve);
  if (privateKeyRaw.length === 0 || privateKeyRaw.length > coordBytes) {
    throw new Error(`Malformed ${label}: invalid private key length`);
  }
  const privateKey = new Uint8Array(coordBytes);
  privateKey.set(privateKeyRaw, coordBytes - privateKeyRaw.length);
  if (publicKey && (publicKey.length !== 1 + coordBytes * 2 || publicKey[0] !== 0x04)) {
    throw new Error(`Malformed ${label}: invalid public key point`);
  }
  return { kind: 'ec', namedCurve: curve, privateKey, ...(publicKey ? { publicKey } : {}) };
}

function parsePKCS8(data: Uint8Array, label: string): PEMKeyMaterial {
  const children = readDERChildren(parseSequence(data, label), label);
  if (children.length < 3 || children.length > 5) throw new Error(`Malformed ${label}: unexpected field count`);
  const version = readIntegerNumber(children[0], `${label} version`);
  if (version !== 0 && version !== 1) throw new Error(`Unsupported ${label} version ${version}`);
  if (children[1].tag !== 0x30) throw new Error(`Malformed ${label}: expected AlgorithmIdentifier`);
  const algorithm = readDERChildren(children[1].value, `${label} algorithm`);
  if (algorithm.length < 1 || algorithm.length > 2) throw new Error(`Malformed ${label}: invalid AlgorithmIdentifier`);
  const algorithmOid = readOID(algorithm[0], `${label} algorithm`);
  const privateKey = readOctetString(children[2], `${label} private key`);

  if (algorithmOid === OID_RSA_ENCRYPTION) {
    if (algorithm.length === 2 && !(algorithm[1].tag === 0x05 && algorithm[1].value.length === 0)) {
      throw new Error(`Malformed ${label}: invalid RSA algorithm parameters`);
    }
    return parsePKCS1(privateKey, `${label} RSAPrivateKey`);
  }
  if (algorithmOid === OID_EC_PUBLIC_KEY) {
    if (algorithm.length !== 2) throw new Error(`Malformed ${label}: missing EC curve parameters`);
    const curve = parseNamedCurve(readOID(algorithm[1], `${label} curve`));
    return parseSEC1(privateKey, curve, `${label} ECPrivateKey`);
  }
  if (algorithmOid === OID_ED25519) {
    if (algorithm.length !== 1) throw new Error(`Malformed ${label}: invalid Ed25519 algorithm parameters`);
    return { kind: 'ed25519', seed: readEd25519Seed(privateKey, label) };
  }
  throw new Error(`Unsupported private key algorithm: ${algorithmOid}`);
}

function readEd25519Seed(data: Uint8Array, label: string): Uint8Array {
  // RFC 8410: privateKey OCTET STRING 内再包一层 OCTET STRING（32 字节种子）。
  // 个别工具直接放裸种子，这里一并兼容。
  if (data.length === 32) return data.slice();
  const element = readDERElement(data, 0, `${label} Ed25519 private key`);
  if (element.tag !== 0x04 || element.end !== data.length || element.value.length !== 32) {
    throw new Error(`Malformed ${label}: invalid Ed25519 private key`);
  }
  return element.value.slice();
}

async function decryptPKCS8(data: Uint8Array, passphrase?: string): Promise<Uint8Array> {
  const label = 'encrypted PKCS#8 private key';
  const children = readDERChildren(parseSequence(data, label), label);
  if (children.length !== 2) throw new Error(`Malformed ${label}: expected 2 fields`);
  if (children[0].tag !== 0x30) throw new Error(`Malformed ${label}: expected AlgorithmIdentifier`);
  const algorithm = readDERChildren(children[0].value, `${label} algorithm`);
  if (algorithm.length !== 2) throw new Error(`Malformed ${label}: invalid AlgorithmIdentifier`);
  const algorithmOid = readOID(algorithm[0], `${label} algorithm`);
  if (algorithmOid !== OID_PBES2) throw new Error(`Unsupported encrypted PKCS#8 algorithm: ${algorithmOid}`);
  if (algorithm[1].tag !== 0x30) throw new Error(`Malformed ${label}: expected PBES2 parameters`);
  const params = readDERChildren(algorithm[1].value, `${label} PBES2 parameters`);
  if (params.length !== 2 || params[0].tag !== 0x30 || params[1].tag !== 0x30) {
    throw new Error(`Malformed ${label}: invalid PBES2 parameters`);
  }
  const kdf = readDERChildren(params[0].value, `${label} PBES2 KDF`);
  if (kdf.length !== 2) throw new Error(`Malformed ${label}: invalid PBES2 KDF`);
  const kdfOid = readOID(kdf[0], `${label} PBES2 KDF`);
  if (kdfOid !== OID_PBKDF2) throw new Error(`Unsupported encrypted PKCS#8 KDF: ${kdfOid}`);
  if (kdf[1].tag !== 0x30) throw new Error(`Malformed ${label}: expected PBKDF2 parameters`);
  const pbkdf2 = readDERChildren(kdf[1].value, `${label} PBKDF2 parameters`);
  if (pbkdf2.length < 2 || pbkdf2.length > 4) throw new Error(`Malformed ${label}: invalid PBKDF2 parameters`);
  if (pbkdf2[0].tag !== 0x04) throw new Error(`Malformed ${label}: expected PBKDF2 salt`);
  const salt = pbkdf2[0].value;
  if (salt.length < 1 || salt.length > 1024) throw new Error(`Malformed ${label}: invalid PBKDF2 salt`);
  const iterations = readIntegerNumber(pbkdf2[1], `${label} PBKDF2 iteration count`);
  if (iterations < 1 || iterations > MAX_PBKDF2_ITERATIONS) {
    throw new Error(`Unsupported encrypted PKCS#8 iteration count: ${iterations}`);
  }
  let keyLength: number | undefined;
  let index = 2;
  if (index < pbkdf2.length && pbkdf2[index].tag === 0x02) {
    keyLength = readIntegerNumber(pbkdf2[index], `${label} PBKDF2 key length`);
    if (keyLength < 1 || keyLength > 64) throw new Error(`Malformed ${label}: invalid PBKDF2 key length`);
    index++;
  }
  let hash: PBKDF2Hash = 'SHA-1';
  if (index < pbkdf2.length) {
    if (pbkdf2[index].tag !== 0x30) throw new Error(`Malformed ${label}: expected PBKDF2 PRF`);
    const prf = readDERChildren(pbkdf2[index].value, `${label} PBKDF2 PRF`);
    if (prf.length < 1 || prf.length > 2) throw new Error(`Malformed ${label}: invalid PBKDF2 PRF`);
    const prfOid = readOID(prf[0], `${label} PBKDF2 PRF`);
    const supported = PBKDF2_PRF_OIDS[prfOid];
    if (!supported) throw new Error(`Unsupported PBKDF2 PRF: ${prfOid}`);
    hash = supported;
    index++;
  }
  if (index !== pbkdf2.length) throw new Error(`Malformed ${label}: unexpected PBKDF2 field`);

  const enc = readDERChildren(params[1].value, `${label} PBES2 encryption scheme`);
  if (enc.length !== 2) throw new Error(`Malformed ${label}: invalid PBES2 encryption scheme`);
  const encOid = readOID(enc[0], `${label} PBES2 encryption scheme`);
  const cipherKeyBytes = PBES2_CIPHERS[encOid];
  if (!cipherKeyBytes) throw new Error(`Unsupported encrypted PKCS#8 cipher: ${encOid}`);
  if (enc[1].tag !== 0x04 || enc[1].value.length !== 16) throw new Error(`Malformed ${label}: invalid AES-CBC IV`);
  const iv = enc[1].value;
  if (keyLength !== undefined && keyLength !== cipherKeyBytes) {
    throw new Error(`Malformed ${label}: PBKDF2 key length does not match the cipher`);
  }
  const ciphertext = readOctetString(children[1], `${label} ciphertext`);
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) throw new Error(`Malformed ${label}: invalid ciphertext length`);

  if (!passphrase) throw new Error('This private key is encrypted; please provide its passphrase');
  const passwordKey = await crypto.subtle.importKey(
    'raw', toBufferSource(new TextEncoder().encode(passphrase)), 'PBKDF2', false, ['deriveBits']
  );
  const derived = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: toBufferSource(salt), iterations, hash },
    passwordKey,
    cipherKeyBytes * 8,
  ));
  const plain = new Uint8Array(new aes.ModeOfOperation.cbc(derived, iv).decrypt(ciphertext));
  const pad = plain[plain.length - 1];
  if (pad < 1 || pad > 16 || pad > plain.length) throw new Error('Incorrect private key passphrase');
  for (let offset = plain.length - pad; offset < plain.length; offset++) {
    if (plain[offset] !== pad) throw new Error('Incorrect private key passphrase');
  }
  return plain.slice(0, plain.length - pad);
}
