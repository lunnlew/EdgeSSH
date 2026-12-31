import { base64url } from 'jose';

const encoder = new TextEncoder();

function cborHead(major: number, length: number): Uint8Array {
  if (length < 24) return new Uint8Array([(major << 5) | length]);
  if (length < 256) return new Uint8Array([(major << 5) | 24, length]);
  if (length < 65536) return new Uint8Array([(major << 5) | 25, length >> 8, length & 255]);
  return new Uint8Array([(major << 5) | 26, (length >>> 24) & 255, (length >>> 16) & 255, (length >>> 8) & 255, length & 255]);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

function cborEncode(value: unknown): Uint8Array {
  if (typeof value === 'number') {
    if (value >= 0) return cborHead(0, value);
    return cborHead(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = encoder.encode(value);
    return concatBytes(cborHead(3, bytes.length), bytes);
  }
  if (value instanceof Uint8Array) return concatBytes(cborHead(2, value.length), value);
  if (Array.isArray(value)) {
    return concatBytes(cborHead(4, value.length), ...value.map((item) => cborEncode(item)));
  }
  if (value instanceof Map) {
    const parts: Uint8Array[] = [cborHead(5, value.size)];
    for (const [key, entry] of value) parts.push(cborEncode(key), cborEncode(entry));
    return concatBytes(...parts);
  }
  throw new Error('unsupported test cbor value');
}

async function sha256Bytes(value: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', value));
}

function uint16(value: number): Uint8Array {
  return new Uint8Array([(value >> 8) & 255, value & 255]);
}

function uint32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
}

function rawSignatureToDer(raw: Uint8Array): Uint8Array {
  const encodeInteger = (bytes: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start++;
    const trimmed = bytes.subarray(start);
    const needsZero = (trimmed[0] & 0x80) !== 0;
    return concatBytes(
      new Uint8Array([0x02, trimmed.length + (needsZero ? 1 : 0)]),
      needsZero ? new Uint8Array([0]) : new Uint8Array(),
      trimmed,
    );
  };
  const r = encodeInteger(raw.subarray(0, 32));
  const s = encodeInteger(raw.subarray(32, 64));
  return concatBytes(new Uint8Array([0x30, r.length + s.length]), r, s);
}

export interface TestAuthenticator {
  credentialId: string;
  credentialIdBytes: Uint8Array;
  coseKey: Uint8Array;
  sign: (data: Uint8Array) => Promise<Uint8Array>;
}

export async function createEs256Authenticator(): Promise<TestAuthenticator> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const x = base64url.decode(jwk.x!);
  const y = base64url.decode(jwk.y!);
  const coseKey = cborEncode(new Map<unknown, unknown>([[1, 2], [3, -7], [-1, 1], [-2, x], [-3, y]]));
  const credentialIdBytes = crypto.getRandomValues(new Uint8Array(32));
  return {
    credentialId: base64url.encode(credentialIdBytes),
    credentialIdBytes,
    coseKey,
    sign: async (data) => rawSignatureToDer(new Uint8Array(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, data),
    )),
  };
}

export async function registrationCredential(
  auth: TestAuthenticator, challenge: string, rpId: string, origin: string,
): Promise<Record<string, unknown>> {
  const rpHash = await sha256Bytes(encoder.encode(rpId));
  const authData = concatBytes(
    rpHash, new Uint8Array([0x45]), uint32(0),
    new Uint8Array(16), uint16(auth.credentialIdBytes.length), auth.credentialIdBytes, auth.coseKey,
  );
  const attestationObject = cborEncode(new Map<unknown, unknown>([
    ['fmt', 'none'], ['authData', authData], ['attStmt', new Map()],
  ]));
  const clientData = encoder.encode(JSON.stringify({
    type: 'webauthn.create', challenge, origin, crossOrigin: false,
  }));
  return {
    id: auth.credentialId,
    rawId: auth.credentialId,
    type: 'public-key',
    response: {
      clientDataJSON: base64url.encode(clientData),
      attestationObject: base64url.encode(attestationObject),
      transports: ['internal'],
    },
  };
}

export async function assertionCredential(
  auth: TestAuthenticator, challenge: string, counter: number, rpId: string, origin: string,
): Promise<Record<string, unknown>> {
  const rpHash = await sha256Bytes(encoder.encode(rpId));
  const authData = concatBytes(rpHash, new Uint8Array([0x05]), uint32(counter));
  const clientDataBytes = encoder.encode(JSON.stringify({
    type: 'webauthn.get', challenge, origin, crossOrigin: false,
  }));
  const clientHash = await sha256Bytes(clientDataBytes);
  const signature = await auth.sign(concatBytes(authData, clientHash));
  return {
    id: auth.credentialId,
    rawId: auth.credentialId,
    type: 'public-key',
    response: {
      clientDataJSON: base64url.encode(clientDataBytes),
      authenticatorData: base64url.encode(authData),
      signature: base64url.encode(signature),
    },
  };
}
