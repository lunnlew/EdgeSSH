import { encodeString, concat, readUint32, toBufferSource } from './utils.ts';
import { parsePEMPrivateKey, readPEMLabel } from './pem-key.ts';
import { parseOpenSSHPrivateKeyEnvelope } from './openssh-key.ts';
import { parseSSHCertificate } from './certificate.ts';
import {
  bigIntMod, bigIntSubtract, buildECDSAPKCS8, buildEd25519PKCS8, buildRSAPKCS8,
  sshMPInt,
} from './key-der.ts';

// SSH key type constants
export const SSH_ED25519 = 'ssh-ed25519';
export const SSH_RSA = 'ssh-rsa';
export const ECDSA_SHA2_NISTP256 = 'ecdsa-sha2-nistp256';
export const ECDSA_SHA2_NISTP384 = 'ecdsa-sha2-nistp384';
export const ECDSA_SHA2_NISTP521 = 'ecdsa-sha2-nistp521';
// Web Crypto algorithm names
export const ED25519_ALGO = 'Ed25519';
const RSA_ALGO = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
const ECDSA_P256_ALGO = { name: 'ECDSA', namedCurve: 'P-256' };
const ECDSA_P384_ALGO = { name: 'ECDSA', namedCurve: 'P-384' };
const ECDSA_P521_ALGO = { name: 'ECDSA', namedCurve: 'P-521' };

export interface ParsedKey {
  signingKey: CryptoKey;
  rsaPkcs8?: Uint8Array;
  publicKeyBlob: Uint8Array;
  keyType: string;
}

/** OpenSSH/PEM 私钥解析、公钥校验、DER 编码与 ECDSA 签名格式转换。 */
export class SSHPrivateKey {
  static ecdsaHashForCurve(keyType: string): 'SHA-256' | 'SHA-384' | 'SHA-512' {
    switch (keyType) {
      case ECDSA_SHA2_NISTP256: return 'SHA-256';
      case ECDSA_SHA2_NISTP384: return 'SHA-384';
      case ECDSA_SHA2_NISTP521: return 'SHA-512';
    }
    throw new Error(`unsupported ECDSA key type: ${keyType}`);
  }
  static ecdsaCoordBytes(keyType: string): number {
    switch (keyType) {
      case ECDSA_SHA2_NISTP256: return 32;
      case ECDSA_SHA2_NISTP384: return 48;
      case ECDSA_SHA2_NISTP521: return 66;
    }
    throw new Error(`unsupported ECDSA key type: ${keyType}`);
  }
  /**
   * Parse an OpenSSH private key and detect its type.
   */
  static async parse(pem: string, passphrase?: string): Promise<ParsedKey> {
    const label = readPEMLabel(pem);
    if (label !== null && label !== 'OPENSSH PRIVATE KEY') {
      return this.parsePEMKey(pem, label, passphrase);
    }
    const { keyType, privateOffset, privateBytes, publicKeyBlob, blockSize } =
      await parseOpenSSHPrivateKeyEnvelope(pem, passphrase);
    if (keyType === SSH_ED25519) {
      return this.parseEd25519Key(privateBytes, privateOffset, publicKeyBlob, blockSize);
    } else if (keyType === SSH_RSA) {
      return this.parseRSAKey(privateBytes, privateOffset, publicKeyBlob, blockSize);
    } else if (keyType.startsWith('ecdsa-sha2-')) {
      return this.parseECDSAKey(privateBytes, privateOffset, keyType, publicKeyBlob, blockSize);
    } else {
      throw new Error(`Unsupported key type: ${keyType}`);
    }
  }

  /**
   * 解析 PEM / PKCS#8 私钥（PKCS#1 RSA、SEC1 EC、PKCS#8 RSA/EC/Ed25519）。
   * 密钥分量由 pem-key.ts 解出，这里负责校验、导入 WebCrypto 并生成 SSH 公钥 blob。
   */
  private static async parsePEMKey(pem: string, label: string, passphrase?: string): Promise<ParsedKey> {
    const material = await parsePEMPrivateKey(pem, label, passphrase);
    if (material.kind === 'rsa') {
      const { n, e, d, p, q, dp, dq, qi } = material;
      this.validateRSAComponents(n, e, d, qi, p, q);
      const expectedDp = bigIntMod(d, bigIntSubtract(p, new Uint8Array([1])));
      const expectedDq = bigIntMod(d, bigIntSubtract(q, new Uint8Array([1])));
      if (!this.bytesEqual(this.trimLeadingZeros(dp), this.trimLeadingZeros(expectedDp))
        || !this.bytesEqual(this.trimLeadingZeros(dq), this.trimLeadingZeros(expectedDq))) {
        throw new Error('RSA CRT exponents do not match the private key');
      }
      const pkcs8 = buildRSAPKCS8(n, e, d, p, q, qi);
      const signingKey = await crypto.subtle.importKey(
        'pkcs8', toBufferSource(pkcs8), RSA_ALGO, false, ['sign']
      );
      const publicKeyBlob = concat(encodeString(SSH_RSA), sshMPInt(e), sshMPInt(n));
      return { signingKey, rsaPkcs8: pkcs8, publicKeyBlob, keyType: SSH_RSA };
    }
    if (material.kind === 'ec') {
      const { namedCurve } = material;
      const keyType = namedCurve === 'P-256' ? ECDSA_SHA2_NISTP256
        : namedCurve === 'P-384' ? ECDSA_SHA2_NISTP384 : ECDSA_SHA2_NISTP521;
      const algo = namedCurve === 'P-256' ? ECDSA_P256_ALGO
        : namedCurve === 'P-384' ? ECDSA_P384_ALGO : ECDSA_P521_ALGO;
      const coordBytes = this.ecdsaCoordBytes(keyType);
      const pkcs8 = buildECDSAPKCS8(namedCurve, material.privateKey);
      // 需导出 JWK 才能拿到公钥坐标，因此导入时标记 extractable。
      const signingKey = await crypto.subtle.importKey(
        'pkcs8', toBufferSource(pkcs8), algo, true, ['sign']
      );
      const publicKey = material.publicKey ?? await this.derivedECPublicKey(signingKey, coordBytes);
      const probe = new Uint8Array([0x43, 0x46, 0x57, 0x53]);
      const hash = this.ecdsaHashForCurve(keyType);
      const probeSignature = await crypto.subtle.sign(
        { name: 'ECDSA', hash }, signingKey, toBufferSource(probe)
      );
      const verifyKey = await crypto.subtle.importKey('raw', toBufferSource(publicKey), algo, false, ['verify']);
      if (!await crypto.subtle.verify(
        { name: 'ECDSA', hash }, verifyKey, probeSignature, toBufferSource(probe)
      )) {
        throw new Error('ECDSA private key does not match its public key');
      }
      const curve = namedCurve.replace('P-', 'nistp');
      const publicKeyBlob = concat(encodeString(keyType), encodeString(curve), encodeString(publicKey));
      return { signingKey, publicKeyBlob, keyType };
    }
    const pkcs8 = buildEd25519PKCS8(material.seed);
    const signingKey = await crypto.subtle.importKey(
      'pkcs8', toBufferSource(pkcs8), { name: ED25519_ALGO }, true, ['sign']
    );
    const publicKey = await this.derivedEd25519PublicKey(signingKey);
    if (material.publicKey && !this.bytesEqual(material.publicKey, publicKey)) {
      throw new Error('Ed25519 private key does not match its public key');
    }
    const publicKeyBlob = concat(encodeString(SSH_ED25519), encodeString(publicKey));
    return { signingKey, publicKeyBlob, keyType: SSH_ED25519 };
  }

  private static async derivedECPublicKey(key: CryptoKey, coordBytes: number): Promise<Uint8Array> {
    const jwk = await crypto.subtle.exportKey('jwk', key);
    if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
      throw new Error('Unable to derive ECDSA public key from private key');
    }
    const x = this.decodeBase64Url(jwk.x);
    const y = this.decodeBase64Url(jwk.y);
    if (x.length > coordBytes || y.length > coordBytes) {
      throw new Error('Malformed ECDSA public key derived from private key');
    }
    // JWK 规范要求坐标定长，但个别实现会省掉前导零，这里统一左补零。
    const point = new Uint8Array(1 + coordBytes * 2);
    point[0] = 0x04;
    point.set(x, 1 + coordBytes - x.length);
    point.set(y, 1 + coordBytes * 2 - y.length);
    return point;
  }

  private static async derivedEd25519PublicKey(key: CryptoKey): Promise<Uint8Array> {
    const jwk = await crypto.subtle.exportKey('jwk', key);
    if (typeof jwk.x !== 'string') throw new Error('Unable to derive Ed25519 public key from private key');
    const publicKey = this.decodeBase64Url(jwk.x);
    if (publicKey.length !== 32) throw new Error('Malformed Ed25519 public key derived from private key');
    return publicKey;
  }

  private static decodeBase64Url(value: string): Uint8Array {
    if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) throw new Error('Malformed base64url key data');
    const standard = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = standard + '='.repeat((4 - (value.length % 4)) % 4);
    let binary: string;
    try { binary = atob(padded); } catch { throw new Error('Malformed base64url key data'); }
    if (btoa(binary).replace(/=+$/, '') !== standard) throw new Error('Malformed base64url key data');
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  }

  private static trimLeadingZeros(value: Uint8Array): Uint8Array {
    let start = 0;
    while (start < value.length && value[start] === 0) start++;
    return value.slice(start);
  }

  /**
   * Parse Ed25519 private key from OpenSSH format.
   */
  private static async parseEd25519Key(
    privSection: Uint8Array,
    offset: number,
    outerPublicKeyBlob: Uint8Array,
    blockSize: number,
  ): Promise<ParsedKey> {
    let po = offset;

    // public key (32 bytes)
    if (po + 4 > privSection.length) throw new Error('Malformed public key length');
    const pubKeyLen = readUint32(privSection, po); po += 4;
    if (po + pubKeyLen > privSection.length) throw new Error('Malformed public key');
    const pubKeyRaw = privSection.slice(po, po + pubKeyLen); po += pubKeyLen;
    if (pubKeyRaw.length !== 32) throw new Error('Malformed Ed25519 public key length');

    // private key (64 bytes = 32 bytes seed + 32 bytes pubkey)
    if (po + 4 > privSection.length) throw new Error('Malformed private key length');
    const privKeyLen = readUint32(privSection, po); po += 4;
    if (po + privKeyLen > privSection.length) throw new Error('Malformed private key');
    const privKeyRaw = privSection.slice(po, po + privKeyLen); po += privKeyLen;
    if (privKeyRaw.length !== 64) throw new Error('Malformed Ed25519 private key length');
    if (!this.bytesEqual(pubKeyRaw, privKeyRaw.subarray(32))) {
      throw new Error('Ed25519 private key public suffix does not match its public key');
    }

    this.validateEd25519PublicBlob(outerPublicKeyBlob, pubKeyRaw);
    this.validatePrivateSectionTail(privSection, po, blockSize);

    const seed = privKeyRaw.slice(0, 32);

    const pkcs8 = buildEd25519PKCS8(seed);
    const signingKey = await crypto.subtle.importKey(
      'pkcs8', toBufferSource(pkcs8), { name: ED25519_ALGO }, false, ['sign']
    );
    const probe = new Uint8Array([0x43, 0x46, 0x57, 0x53]);
    const probeSignature = await crypto.subtle.sign(ED25519_ALGO, signingKey, toBufferSource(probe));
    const publicKey = await crypto.subtle.importKey('raw', toBufferSource(pubKeyRaw), { name: ED25519_ALGO }, false, ['verify']);
    if (!await crypto.subtle.verify(ED25519_ALGO, publicKey, probeSignature, toBufferSource(probe))) {
      throw new Error('Ed25519 private seed does not match its public key');
    }

    return { signingKey, publicKeyBlob: outerPublicKeyBlob, keyType: SSH_ED25519 };
  }

  /**
   * Parse RSA private key from OpenSSH format.
   */
  private static async parseRSAKey(
    privSection: Uint8Array,
    offset: number,
    outerPublicKeyBlob: Uint8Array,
    blockSize: number,
  ): Promise<ParsedKey> {
    let po = offset;

    const readMPINT = (name: string): Uint8Array => {
      const field = this.readPositiveMPInt(privSection, po, `RSA ${name}`);
      po = field.offset;
      return field.value;
    };

    const n = readMPINT('modulus');
    const e = readMPINT('public exponent');
    const d = readMPINT('private exponent');
    const iqmp = readMPINT('coefficient');
    const p = readMPINT('prime p');
    const q = readMPINT('prime q');

    this.validateRSAPublicBlob(outerPublicKeyBlob, e, n);
    this.validateRSAComponents(n, e, d, iqmp, p, q);
    this.validatePrivateSectionTail(privSection, po, blockSize);

    const pkcs8 = buildRSAPKCS8(n, e, d, p, q, iqmp);

    const signingKey = await crypto.subtle.importKey(
      'pkcs8', toBufferSource(pkcs8), RSA_ALGO, false, ['sign']
    );

    return { signingKey, rsaPkcs8: pkcs8, publicKeyBlob: outerPublicKeyBlob, keyType: SSH_RSA };
  }

  /**
   * Parse ECDSA private key from OpenSSH format.
   */
  private static async parseECDSAKey(
    privSection: Uint8Array,
    offset: number,
    keyType: string,
    outerPublicKeyBlob: Uint8Array,
    blockSize: number,
  ): Promise<ParsedKey> {
    let po = offset;

    let namedCurve: string;
    let algo: EcKeyImportParams;

    if (keyType === ECDSA_SHA2_NISTP256) {
      namedCurve = 'P-256';
      algo = ECDSA_P256_ALGO;
    } else if (keyType === ECDSA_SHA2_NISTP384) {
      namedCurve = 'P-384';
      algo = ECDSA_P384_ALGO;
    } else if (keyType === ECDSA_SHA2_NISTP521) {
      namedCurve = 'P-521';
      algo = ECDSA_P521_ALGO;
    } else {
      throw new Error(`Unsupported ECDSA curve: ${keyType}`);
    }

    // curve name
    if (po + 4 > privSection.length) throw new Error('Malformed private key curve length');
    const curveLen = readUint32(privSection, po); po += 4;
    if (po + curveLen > privSection.length) throw new Error('Malformed private key curve');
    const curve = this.decodeText(privSection.slice(po, po + curveLen), 'private key curve'); po += curveLen;

    const expectedCurve = namedCurve.replace('P-', 'nistp');
    if (curve !== expectedCurve) {
      throw new Error(`Curve mismatch: expected ${expectedCurve}; received ${curve}`);
    }

    // public key
    if (po + 4 > privSection.length) throw new Error('Malformed public key length');
    const pubKeyLen = readUint32(privSection, po); po += 4;
    if (po + pubKeyLen > privSection.length) throw new Error('Malformed public key');
    const pubKeyRaw = privSection.slice(po, po + pubKeyLen); po += pubKeyLen;

    // private key
    if (po + 4 > privSection.length) throw new Error('Malformed private key length');
    const scalar = this.readPositiveMPInt(privSection, po, 'ECDSA private scalar');
    po = scalar.offset;

    const coordBytes = this.ecdsaCoordBytes(keyType);
    if (scalar.value.length > coordBytes) throw new Error('Malformed ECDSA private scalar length');
    const privKeyRaw = new Uint8Array(coordBytes);
    privKeyRaw.set(scalar.value, coordBytes - scalar.value.length);

    if (pubKeyRaw.length !== 1 + (coordBytes * 2) || pubKeyRaw[0] !== 0x04) {
      throw new Error('Malformed ECDSA public key point');
    }
    this.validateECDSAPublicBlob(outerPublicKeyBlob, keyType, curve, pubKeyRaw);
    this.validatePrivateSectionTail(privSection, po, blockSize);

    const pkcs8 = buildECDSAPKCS8(namedCurve, privKeyRaw);

    const signingKey = await crypto.subtle.importKey(
      'pkcs8', toBufferSource(pkcs8), algo, false, ['sign']
    );
    const publicKey = await crypto.subtle.importKey('raw', toBufferSource(pubKeyRaw), algo, false, ['verify']);
    const probe = new Uint8Array([0x43, 0x46, 0x57, 0x53]);
    const probeSignature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: this.ecdsaHashForCurve(keyType) },
      signingKey,
      toBufferSource(probe),
    );
    if (!await crypto.subtle.verify(
      { name: 'ECDSA', hash: this.ecdsaHashForCurve(keyType) },
      publicKey,
      probeSignature,
      toBufferSource(probe),
    )) throw new Error('ECDSA private scalar does not match its public key');

    return { signingKey, publicKeyBlob: outerPublicKeyBlob, keyType };
  }

  private static validateEd25519PublicBlob(blob: Uint8Array, publicKey: Uint8Array): void {
    let offset = 0;
    const type = this.readSSHString(blob, offset, 'Ed25519 public key type'); offset = type.offset;
    const key = this.readSSHString(blob, offset, 'Ed25519 public key'); offset = key.offset;
    if (this.decodeText(type.value, 'Ed25519 public key type') !== SSH_ED25519) {
      throw new Error('Ed25519 outer public key type does not match private key');
    }
    if (offset !== blob.length) throw new Error('Trailing data in Ed25519 public key blob');
    if (key.value.length !== 32 || !this.bytesEqual(key.value, publicKey)) {
      throw new Error('Ed25519 outer public key does not match private key');
    }
  }

  private static validateRSAPublicBlob(blob: Uint8Array, exponent: Uint8Array, modulus: Uint8Array): void {
    let offset = 0;
    const type = this.readSSHString(blob, offset, 'RSA public key type'); offset = type.offset;
    if (this.decodeText(type.value, 'RSA public key type') !== SSH_RSA) {
      throw new Error('RSA outer public key type does not match private key');
    }
    const outerExponent = this.readPositiveMPInt(blob, offset, 'RSA outer public exponent');
    offset = outerExponent.offset;
    const outerModulus = this.readPositiveMPInt(blob, offset, 'RSA outer modulus');
    offset = outerModulus.offset;
    if (offset !== blob.length) throw new Error('Trailing data in RSA public key blob');
    if (!this.bytesEqual(outerExponent.value, exponent) || !this.bytesEqual(outerModulus.value, modulus)) {
      throw new Error('RSA outer public key does not match private key');
    }
  }

  private static validateECDSAPublicBlob(
    blob: Uint8Array,
    keyType: string,
    curve: string,
    publicKey: Uint8Array,
  ): void {
    let offset = 0;
    const outerType = this.readSSHString(blob, offset, 'ECDSA public key type'); offset = outerType.offset;
    const outerCurve = this.readSSHString(blob, offset, 'ECDSA public key curve'); offset = outerCurve.offset;
    const outerKey = this.readSSHString(blob, offset, 'ECDSA public key point'); offset = outerKey.offset;
    if (offset !== blob.length) throw new Error('Trailing data in ECDSA public key blob');
    if (this.decodeText(outerType.value, 'ECDSA public key type') !== keyType
      || this.decodeText(outerCurve.value, 'ECDSA public key curve') !== curve
      || !this.bytesEqual(outerKey.value, publicKey)) {
      throw new Error('ECDSA outer public key does not match private key');
    }
  }

  private static validatePrivateSectionTail(section: Uint8Array, offset: number, blockSize: number): void {
    const comment = this.readSSHString(section, offset, 'private key comment');
    const paddingLength = section.length - comment.offset;
    // 填充长度取决于块大小，而不是固定 8：加密私钥（AES 块 16）的填充可以有 8~16 字节，
    // 曾经写死 <=7，导致填充较大的密钥（多数 RSA）被误判成格式损坏而无法连接。
    if (section.length % blockSize !== 0 || paddingLength > blockSize) {
      throw new Error('Malformed OpenSSH private key padding');
    }
    for (let i = 0; i < paddingLength; i++) {
      if (section[comment.offset + i] !== i + 1) {
        throw new Error('Malformed OpenSSH private key padding');
      }
    }
  }

  private static readSSHString(
    data: Uint8Array,
    offset: number,
    label: string,
  ): { value: Uint8Array; offset: number } {
    if (offset + 4 > data.length) throw new Error(`Malformed ${label} length`);
    const length = readUint32(data, offset);
    offset += 4;
    if (offset + length > data.length) throw new Error(`Malformed ${label} data`);
    return { value: data.slice(offset, offset + length), offset: offset + length };
  }

  private static readPositiveMPInt(
    data: Uint8Array,
    offset: number,
    label: string,
  ): { value: Uint8Array; offset: number } {
    const field = this.readSSHString(data, offset, label);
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

  private static decodeText(data: Uint8Array, label: string): string {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      throw new Error(`Malformed ${label}: invalid UTF-8`);
    }
  }

  private static bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    let difference = 0;
    for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
    return difference === 0;
  }

  static validateCertificate(certificate: string, publicKeyBlob: Uint8Array) {
    const parsed = parseSSHCertificate(certificate);
    if (!this.bytesEqual(parsed.publicKeyBlob, publicKeyBlob)) {
      throw new Error('SSH certificate does not match the private key');
    }
    return parsed;
  }

  private static validateRSAComponents(
    n: Uint8Array,
    e: Uint8Array,
    d: Uint8Array,
    iqmp: Uint8Array,
    p: Uint8Array,
    q: Uint8Array,
  ): void {
    const toBigInt = (bytes: Uint8Array): bigint => {
      let value = 0n;
      for (const byte of bytes) value = (value << 8n) | BigInt(byte);
      return value;
    };
    const modulus = toBigInt(n);
    const exponent = toBigInt(e);
    const privateExponent = toBigInt(d);
    const primeP = toBigInt(p);
    const primeQ = toBigInt(q);
    const coefficient = toBigInt(iqmp);
    if (primeP <= 2n || primeQ <= 2n || modulus !== primeP * primeQ) throw new Error('RSA private factors do not match the modulus');
    if (exponent < 3n || (exponent & 1n) === 0n || privateExponent < 1n) throw new Error('Malformed RSA exponents');
    if ((coefficient * primeQ) % primeP !== 1n) throw new Error('RSA CRT coefficient does not match the private factors');
    const pMinus1 = primeP - 1n;
    const qMinus1 = primeQ - 1n;
    if ((privateExponent * exponent) % pMinus1 !== 1n || (privateExponent * exponent) % qMinus1 !== 1n) {
      throw new Error('RSA private exponent does not match the public exponent');
    }
  }

}
