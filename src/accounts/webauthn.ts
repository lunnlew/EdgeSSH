import { base64url } from 'jose';

/**
 * 轻量 WebAuthn（Passkey）服务端校验：使用标准 WebCrypto 完成 ES256 / RS256 / EdDSA 验签，
 * 不引入额外依赖，满足 Workers Free 套餐的 CPU 与体积预算。
 * 只校验认证器数据、challenge、origin 与签名；不要求 attestation（注册时使用 none 策略）。
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const WEBAUTHN_SUPPORTED_ALGORITHMS = [-7, -257, -8] as const;
export const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_CBOR_DEPTH = 8;
const MAX_CREDENTIAL_ID_BYTES = 1023;
const MAX_PUBLIC_KEY_BYTES = 4096;
const MAX_AUTHENTICATOR_DATA_BYTES = 16 * 1024;
const MAX_CLIENT_DATA_BYTES = 8 * 1024;
const MAX_SIGNATURE_BYTES = 1024;

export class WebAuthnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebAuthnError';
  }
}

function fail(message: string): never {
  throw new WebAuthnError(message);
}

export function encodeBase64url(bytes: Uint8Array): string {
  return base64url.encode(bytes);
}

export function decodeBase64url(value: unknown, maxBytes: number): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxBytes * 2) {
    fail('WebAuthn 数据格式无效。');
  }
  if (!/^[A-Za-z0-9_-]+$/.test(value)) fail('WebAuthn 数据格式无效。');
  try {
    const bytes = base64url.decode(value);
    if (bytes.length > maxBytes) fail('WebAuthn 数据过长。');
    return bytes;
  } catch (error) {
    if (error instanceof WebAuthnError) throw error;
    fail('WebAuthn 数据格式无效。');
  }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index++) diff |= left[index] ^ right[index];
  return diff === 0;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
}

class CborReader {
  private offset = 0;
  private readonly bytes: Uint8Array;
  private readonly depth: number;

  constructor(bytes: Uint8Array, depth = 0) {
    if (depth > MAX_CBOR_DEPTH) fail('WebAuthn CBOR 嵌套过深。');
    this.bytes = bytes;
    this.depth = depth;
  }

  private remaining(): number {
    return this.bytes.length - this.offset;
  }

  private readByte(): number {
    if (this.offset >= this.bytes.length) fail('WebAuthn CBOR 数据不完整。');
    return this.bytes[this.offset++];
  }

  private readBytes(length: number): Uint8Array {
    if (length < 0 || length > this.remaining()) fail('WebAuthn CBOR 数据不完整。');
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  private readUint(additional: number): number {
    if (additional < 24) return additional;
    if (additional === 24) return this.readByte();
    if (additional === 25) {
      const hi = this.readByte();
      const lo = this.readByte();
      return (hi << 8) | lo;
    }
    if (additional === 26) {
      let value = 0;
      for (let index = 0; index < 4; index++) value = value * 256 + this.readByte();
      return value;
    }
    if (additional === 27) {
      let value = 0;
      for (let index = 0; index < 8; index++) value = value * 256 + this.readByte();
      if (!Number.isSafeInteger(value)) fail('WebAuthn CBOR 数值过大。');
      return value;
    }
    fail('WebAuthn CBOR 使用不支持的编码。');
  }

  read(): unknown {
    const initial = this.readByte();
    const major = initial >> 5;
    const additional = initial & 0x1f;
    if (major === 0) return this.readUint(additional);
    if (major === 1) return -1 - this.readUint(additional);
    if (major === 2) return this.readBytes(this.readUint(additional));
    if (major === 3) {
      const length = this.readUint(additional);
      try {
        return decoder.decode(this.readBytes(length));
      } catch {
        fail('WebAuthn CBOR 文本无效。');
      }
    }
    if (major === 4) {
      const length = this.readUint(additional);
      if (length > 1024) fail('WebAuthn CBOR 数组过大。');
      const result: unknown[] = [];
      for (let index = 0; index < length; index++) result.push(this.read());
      return result;
    }
    if (major === 5) {
      const length = this.readUint(additional);
      if (length > 1024) fail('WebAuthn CBOR 映射过大。');
      const result = new Map<unknown, unknown>();
      for (let index = 0; index < length; index++) {
        const key = this.read();
        result.set(key, this.read());
      }
      return result;
    }
    if (major === 6) {
      // CBOR tag：读取并跳过标签，返回内部值。
      this.readUint(additional);
      return this.read();
    }
    if (major === 7) {
      if (additional === 20) return false;
      if (additional === 21) return true;
      if (additional === 22) return null;
      if (additional === 23) return undefined;
    }
    fail('WebAuthn CBOR 值无效。');
  }
}

function decodeCbor(bytes: Uint8Array): unknown {
  return new CborReader(bytes).read();
}

interface ClientData {
  type: string;
  challenge: string;
  origin: string;
  crossOrigin?: unknown;
}

function parseClientData(clientDataBytes: Uint8Array): ClientData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(clientDataBytes));
  } catch {
    fail('WebAuthn clientDataJSON 无效。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('WebAuthn clientDataJSON 无效。');
  const data = parsed as Record<string, unknown>;
  if (typeof data.type !== 'string' || typeof data.challenge !== 'string' || typeof data.origin !== 'string') {
    fail('WebAuthn clientDataJSON 缺少必要字段。');
  }
  return { type: data.type, challenge: data.challenge, origin: data.origin, crossOrigin: data.crossOrigin };
}

function verifyClientData(
  clientDataBytes: Uint8Array, expectedType: string, expectedChallenge: string, expectedOrigin: string,
): void {
  const data = parseClientData(clientDataBytes);
  if (data.type !== expectedType) fail('WebAuthn 操作类型不匹配。');
  if (data.challenge !== expectedChallenge) fail('WebAuthn challenge 不匹配。');
  if (data.origin !== expectedOrigin) fail('WebAuthn origin 不匹配。');
  if (data.crossOrigin === true) fail('WebAuthn 不允许跨源请求。');
}

interface AuthenticatorData {
  flags: number;
  signCount: number;
  rpIdHash: Uint8Array;
}

function parseAuthenticatorHeader(bytes: Uint8Array, rpId: string): Promise<AuthenticatorData> {
  if (bytes.length < 37) fail('WebAuthn authenticatorData 不完整。');
  const rpIdHash = bytes.subarray(0, 32);
  const flags = bytes[32];
  const signCount = new DataView(bytes.buffer, bytes.byteOffset + 33, 4).getUint32(0, false);
  return sha256(encoder.encode(rpId)).then((expected) => {
    if (!bytesEqual(rpIdHash, expected)) fail('WebAuthn RP ID 不匹配。');
    return { flags, signCount, rpIdHash };
  });
}

interface CoseKey {
  alg: number;
  jwk: Record<string, string>;
}

function parseCoseKey(bytes: Uint8Array): CoseKey {
  if (bytes.length === 0 || bytes.length > MAX_PUBLIC_KEY_BYTES) fail('WebAuthn 公钥长度无效。');
  let decoded: unknown;
  try {
    decoded = decodeCbor(bytes);
  } catch (error) {
    if (error instanceof WebAuthnError) throw error;
    fail('WebAuthn 公钥 CBOR 无效。');
  }
  if (!(decoded instanceof Map)) fail('WebAuthn 公钥格式无效。');
  const kty = decoded.get(1);
  const alg = decoded.get(3);
  if (typeof kty !== 'number' || typeof alg !== 'number') fail('WebAuthn 公钥缺少类型或算法。');
  if (kty === 2 && alg === -7) {
    const crv = decoded.get(-1);
    const x = decoded.get(-2);
    const y = decoded.get(-3);
    if (crv !== 1 || !(x instanceof Uint8Array) || x.length !== 32 || !(y instanceof Uint8Array) || y.length !== 32) {
      fail('WebAuthn EC 公钥无效。');
    }
    return {
      alg,
      jwk: { kty: 'EC', crv: 'P-256', x: encodeBase64url(x), y: encodeBase64url(y) },
    };
  }
  if (kty === 3 && alg === -257) {
    const n = decoded.get(-1);
    const e = decoded.get(-2);
    if (!(n instanceof Uint8Array) || n.length < 32 || n.length > 512 || !(e instanceof Uint8Array) || e.length < 1 || e.length > 8) {
      fail('WebAuthn RSA 公钥无效。');
    }
    return { alg, jwk: { kty: 'RSA', n: encodeBase64url(n), e: encodeBase64url(e) } };
  }
  if (kty === 1 && alg === -8) {
    const crv = decoded.get(-1);
    const x = decoded.get(-2);
    if (crv !== 6 || !(x instanceof Uint8Array) || x.length !== 32) fail('WebAuthn OKP 公钥无效。');
    return { alg, jwk: { kty: 'OKP', crv: 'Ed25519', x: encodeBase64url(x) } };
  }
  fail('WebAuthn 不支持的公钥算法。');
}

function keyAlgorithm(alg: number): AlgorithmIdentifier | RsaHashedImportParams | EcKeyImportParams | { name: string } {
  if (alg === -7) return { name: 'ECDSA', namedCurve: 'P-256' };
  if (alg === -257) return { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  if (alg === -8) return { name: 'Ed25519' };
  fail('WebAuthn 不支持的签名算法。');
}

async function importPublicKey(coseBytes: Uint8Array): Promise<{ alg: number; key: CryptoKey }> {
  const cose = parseCoseKey(coseBytes);
  try {
    const key = await crypto.subtle.importKey(
      'jwk', cose.jwk as JsonWebKey, keyAlgorithm(cose.alg) as AlgorithmIdentifier, false, ['verify'],
    );
    return { alg: cose.alg, key };
  } catch (error) {
    if (error instanceof WebAuthnError) throw error;
    fail('WebAuthn 公钥导入失败。');
  }
}

function derSignatureToRaw(signature: Uint8Array): Uint8Array {
  if (signature.length < 8 || signature[0] !== 0x30) fail('WebAuthn 签名格式无效。');
  let offset = 1;
  let sequenceLength = signature[offset++];
  if (sequenceLength & 0x80) {
    const lengthBytes = sequenceLength & 0x7f;
    if (lengthBytes < 1 || lengthBytes > 2) fail('WebAuthn 签名格式无效。');
    sequenceLength = 0;
    for (let index = 0; index < lengthBytes; index++) sequenceLength = (sequenceLength << 8) | signature[offset++];
  }
  if (offset + sequenceLength !== signature.length) fail('WebAuthn 签名格式无效。');
  const readInteger = (): Uint8Array => {
    if (signature[offset++] !== 0x02) fail('WebAuthn 签名格式无效。');
    const length = signature[offset++];
    if (length === 0 || length & 0x80 || offset + length > signature.length) fail('WebAuthn 签名格式无效。');
    let start = offset;
    let size = length;
    offset += length;
    while (size > 0 && signature[start] === 0) { start++; size--; }
    if (size > 32) fail('WebAuthn 签名格式无效。');
    const out = new Uint8Array(32);
    out.set(signature.subarray(start, start + size), 32 - size);
    return out;
  };
  const r = readInteger();
  const s = readInteger();
  if (offset !== signature.length) fail('WebAuthn 签名格式无效。');
  const raw = new Uint8Array(64);
  raw.set(r, 0);
  raw.set(s, 32);
  return raw;
}

async function verifySignature(
  key: CryptoKey, alg: number, signature: Uint8Array, signedData: Uint8Array,
): Promise<boolean> {
  let normalized = signature;
  let algorithm: AlgorithmIdentifier | EcdsaParams | RsaPssParams;
  if (alg === -7) {
    normalized = derSignatureToRaw(signature);
    algorithm = { name: 'ECDSA', hash: 'SHA-256' };
  } else if (alg === -257) {
    algorithm = { name: 'RSASSA-PKCS1-v1_5' };
  } else if (alg === -8) {
    algorithm = { name: 'Ed25519' };
  } else {
    fail('WebAuthn 不支持的签名算法。');
  }
  try {
    return await crypto.subtle.verify(algorithm as AlgorithmIdentifier, key, normalized as BufferSource, signedData as BufferSource);
  } catch {
    return false;
  }
}

export interface VerifiedRegistration {
  credentialId: string;
  publicKey: string;
  alg: number;
  counter: number;
  transports?: string[];
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label}格式无效。`);
  return value as Record<string, unknown>;
}

function credentialIdFromInput(credential: Record<string, unknown>): { canonical: string; raw: Uint8Array } | null {
  const id = typeof credential.id === 'string' ? credential.id : undefined;
  const rawId = typeof credential.rawId === 'string' ? credential.rawId : undefined;
  let decoded: Uint8Array | null = null;
  if (rawId !== undefined) decoded = decodeBase64url(rawId, MAX_CREDENTIAL_ID_BYTES);
  if (id !== undefined) {
    const idBytes = decodeBase64url(id, MAX_CREDENTIAL_ID_BYTES);
    if (decoded && !bytesEqual(decoded, idBytes)) fail('WebAuthn 凭据 ID 不一致。');
    decoded = idBytes;
  }
  if (!decoded) return null;
  if (decoded.length < 16 || decoded.length > MAX_CREDENTIAL_ID_BYTES) fail('WebAuthn 凭据 ID 长度无效。');
  return { canonical: encodeBase64url(decoded), raw: decoded };
}

/** 从断言凭据中提取规范化 credentialId，供服务端定位已保存的公钥。 */
export function assertionCredentialId(credential: unknown): string | null {
  const record = asRecord(credential, 'Passkey 凭据');
  if (record.type !== undefined && record.type !== 'public-key') fail('Passkey 凭据类型无效。');
  const id = credentialIdFromInput(record);
  return id?.canonical ?? null;
}

export async function verifyRegistration(input: {
  credential: unknown;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
}): Promise<VerifiedRegistration> {
  const credential = asRecord(input.credential, 'Passkey 凭据');
  if (credential.type !== undefined && credential.type !== 'public-key') fail('Passkey 凭据类型无效。');
  const credentialId = credentialIdFromInput(credential);
  if (!credentialId) fail('Passkey 凭据缺少 ID。');
  const response = asRecord(credential.response, 'Passkey 响应');
  const clientDataBytes = decodeBase64url(response.clientDataJSON, MAX_CLIENT_DATA_BYTES);
  const attestationBytes = decodeBase64url(response.attestationObject, 64 * 1024);
  verifyClientData(clientDataBytes, 'webauthn.create', input.expectedChallenge, input.expectedOrigin);

  let attestation: unknown;
  try {
    attestation = decodeCbor(attestationBytes);
  } catch (error) {
    if (error instanceof WebAuthnError) throw error;
    fail('Passkey 注册数据无效。');
  }
  if (!(attestation instanceof Map)) fail('Passkey 注册数据无效。');
  const fmt = attestation.get('fmt');
  const authData = attestation.get('authData');
  if (typeof fmt !== 'string' || fmt.length === 0 || fmt.length > 64) fail('Passkey 注册数据无效。');
  if (!(authData instanceof Uint8Array) || authData.length < 37 || authData.length > MAX_AUTHENTICATOR_DATA_BYTES) {
    fail('Passkey 注册数据无效。');
  }
  const header = await parseAuthenticatorHeader(authData, input.expectedRpId);
  const userPresent = (header.flags & 0x01) !== 0;
  const userVerified = (header.flags & 0x04) !== 0;
  const attestedCredentialData = (header.flags & 0x40) !== 0;
  if (!userPresent || !userVerified || !attestedCredentialData) fail('Passkey 注册需要用户验证。');

  let offset = 37 + 16;
  if (authData.length < offset + 2) fail('Passkey 注册数据不完整。');
  const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
  const credentialIdLength = view.getUint16(offset, false);
  offset += 2;
  if (credentialIdLength < 16 || credentialIdLength > MAX_CREDENTIAL_ID_BYTES || authData.length < offset + credentialIdLength) {
    fail('Passkey 凭据 ID 无效。');
  }
  const attestedId = authData.subarray(offset, offset + credentialIdLength);
  if (!bytesEqual(attestedId, credentialId.raw)) fail('Passkey 凭据 ID 与认证数据不一致。');
  offset += credentialIdLength;
  if (authData.length <= offset) fail('Passkey 注册数据缺少公钥。');
  const coseBytes = authData.subarray(offset);
  const { alg } = await importPublicKey(coseBytes);

  let transports: string[] | undefined;
  if (Array.isArray(response.transports)) {
    const allowed = new Set(['usb', 'nfc', 'ble', 'internal', 'hybrid']);
    transports = response.transports
      .filter((item): item is string => typeof item === 'string' && allowed.has(item))
      .slice(0, 4);
  }
  return {
    credentialId: credentialId.canonical,
    publicKey: encodeBase64url(coseBytes),
    alg,
    counter: header.signCount,
    ...(transports && transports.length ? { transports } : {}),
  };
}

export async function verifyAuthentication(input: {
  credential: unknown;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  credentialId: string;
  publicKey: string;
  alg: number;
  counter: number;
}): Promise<{ counter: number }> {
  const credential = asRecord(input.credential, 'Passkey 凭据');
  if (credential.type !== undefined && credential.type !== 'public-key') fail('Passkey 凭据类型无效。');
  const credentialId = credentialIdFromInput(credential);
  if (!credentialId || credentialId.canonical !== input.credentialId) fail('Passkey 凭据不匹配。');
  const response = asRecord(credential.response, 'Passkey 响应');
  const clientDataBytes = decodeBase64url(response.clientDataJSON, MAX_CLIENT_DATA_BYTES);
  const authData = decodeBase64url(response.authenticatorData, MAX_AUTHENTICATOR_DATA_BYTES);
  const signature = decodeBase64url(response.signature, MAX_SIGNATURE_BYTES);
  verifyClientData(clientDataBytes, 'webauthn.get', input.expectedChallenge, input.expectedOrigin);
  const header = await parseAuthenticatorHeader(authData, input.expectedRpId);
  if ((header.flags & 0x01) === 0 || (header.flags & 0x04) === 0) fail('Passkey 登录需要用户验证。');

  const coseBytes = decodeBase64url(input.publicKey, MAX_PUBLIC_KEY_BYTES);
  const { alg, key } = await importPublicKey(coseBytes);
  if (alg !== input.alg) fail('Passkey 公钥算法不匹配。');
  const clientHash = await sha256(clientDataBytes);
  const signedData = new Uint8Array(authData.length + clientHash.length);
  signedData.set(authData, 0);
  signedData.set(clientHash, authData.length);
  const valid = await verifySignature(key, alg, signature, signedData);
  if (!valid) fail('Passkey 签名验证失败。');

  // counter 防重放：支持计数器的认证器必须严格递增；双方均为 0 表示认证器不支持计数器。
  const stored = input.counter;
  const received = header.signCount;
  if (!(stored === 0 && received === 0) && received <= stored) fail('Passkey 计数器未递增，疑似重放。');
  return { counter: received };
}

/** 从 assertion 响应中提取 challenge 对应的客户端数据，便于测试与调试。 */
export function decodeClientDataJSON(value: unknown): ClientData {
  return parseClientData(decodeBase64url(value, MAX_CLIENT_DATA_BYTES));
}
