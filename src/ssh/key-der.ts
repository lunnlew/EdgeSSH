import { concat, encodeString } from './utils.ts';

/** Private key DER building, ECDSA signature conversion to SSH format, and unsigned big-integer arithmetic. */

export function ecdsaWebCryptoToSSH(sigBytes: Uint8Array, coordBytes: number): Uint8Array {
  if (sigBytes.length < 2) throw new Error('ECDSA signature is too short');

  // Workers Web Crypto returns IEEE-P1363 r || s. Check its exact size
  // before considering DER because a valid r can itself start with 0x30.
  if (sigBytes.length === coordBytes * 2) {
    const r = sigBytes.subarray(0, coordBytes);
    const s = sigBytes.subarray(coordBytes);
    return concat(sshMPInt(r), sshMPInt(s));
  }
  if (sigBytes[0] === 0x30) return convertECDSADERToSSH(sigBytes);
  throw new Error(`Invalid ECDSA signature length: expected ${coordBytes * 2}; received ${sigBytes.length}`);
}

/**
 * Build PKCS#8 DER format for Ed25519 seed.
 */
export function buildEd25519PKCS8(seed: Uint8Array): Uint8Array {
  const oid = new Uint8Array([0x06, 0x03, 0x2b, 0x65, 0x70]);
  const seedOctet = new Uint8Array([0x04, seed.length, ...seed]);
  const innerOctet = new Uint8Array([0x04, seedOctet.length, ...seedOctet]);
  const algoSeq = new Uint8Array([0x30, oid.length, ...oid]);
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const totalLen = version.length + algoSeq.length + innerOctet.length;
  return new Uint8Array([0x30, totalLen, ...version, ...algoSeq, ...innerOctet]);
}

/**
 * Build PKCS#8 DER format for RSA private key.
 */
export function buildRSAPKCS8(
  n: Uint8Array, e: Uint8Array, d: Uint8Array,
  p: Uint8Array, q: Uint8Array, iqmp: Uint8Array
): Uint8Array {
  const pkcs1 = buildRSAPKCS1(n, e, d, p, q, iqmp);

  const rsaOid = new Uint8Array([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]);
  const nullParam = new Uint8Array([0x05, 0x00]);
  const algoSeq = buildDERSequence(concat(rsaOid, nullParam));

  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const privKeyOctet = buildDEROctetString(pkcs1);

  return buildDERSequence(concat(version, algoSeq, privKeyOctet));
}

/**
 * Build PKCS#1 RSAPrivateKey DER format.
 */
function buildRSAPKCS1(
  n: Uint8Array, e: Uint8Array, d: Uint8Array,
  p: Uint8Array, q: Uint8Array, iqmp: Uint8Array
): Uint8Array {
  const version = buildDERInteger(new Uint8Array([0]));
  const modulus = buildDERInteger(n);
  const publicExp = buildDERInteger(e);
  const privateExp = buildDERInteger(d);
  const prime1 = buildDERInteger(p);
  const prime2 = buildDERInteger(q);

  const pMinus1 = bigIntSubtract(p, new Uint8Array([1]));
  const qMinus1 = bigIntSubtract(q, new Uint8Array([1]));
  const exponent1 = buildDERInteger(bigIntMod(d, pMinus1));
  const exponent2 = buildDERInteger(bigIntMod(d, qMinus1));
  const coefficient = buildDERInteger(iqmp);

  return buildDERSequence(
    concat(version, modulus, publicExp, privateExp, prime1, prime2, exponent1, exponent2, coefficient)
  );
}

/**
 * Build PKCS#8 DER format for ECDSA private key.
 */
export function buildECDSAPKCS8(namedCurve: string, privateKey: Uint8Array): Uint8Array {
  let curveOid: Uint8Array;
  if (namedCurve === 'P-256') {
    curveOid = new Uint8Array([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]);
  } else if (namedCurve === 'P-384') {
    curveOid = new Uint8Array([0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22]);
  } else if (namedCurve === 'P-521') {
    curveOid = new Uint8Array([0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x23]);
  } else {
    throw new Error(`Unsupported curve: ${namedCurve}`);
  }

  const ecVersion = buildDERInteger(new Uint8Array([1]));
  const ecPrivKeyOctet = buildDEROctetString(privateKey);
  const parameters = new Uint8Array([0xa0, curveOid.length, ...curveOid]);
  const ecPrivateKey = buildDERSequence(concat(ecVersion, ecPrivKeyOctet, parameters));

  const ecOid = new Uint8Array([0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]);
  const algoSeq = buildDERSequence(concat(ecOid, curveOid));

  const pkcs8Version = buildDERInteger(new Uint8Array([0]));
  const privateKeyOctet = buildDEROctetString(ecPrivateKey);

  return buildDERSequence(concat(pkcs8Version, algoSeq, privateKeyOctet));
}

/**
 * Build DER INTEGER.
 */
function buildDERInteger(value: Uint8Array): Uint8Array {
  let data = value;
  if (data.length > 0 && (data[0] & 0x80) !== 0) {
    data = concat(new Uint8Array([0]), data);
  }
  while (data.length > 1 && data[0] === 0 && data[1] === 0) {
    data = data.slice(1);
  }

  return concat(
    new Uint8Array([0x02]),
    encodeDERLength(data.length),
    data
  );
}

/**
 * Build DER OCTET STRING.
 */
function buildDEROctetString(data: Uint8Array): Uint8Array {
  return concat(
    new Uint8Array([0x04]),
    encodeDERLength(data.length),
    data
  );
}

/**
 * Build DER SEQUENCE.
 */
function buildDERSequence(data: Uint8Array): Uint8Array {
  return concat(
    new Uint8Array([0x30]),
    encodeDERLength(data.length),
    data
  );
}

/**
 * Encode DER length.
 */
function encodeDERLength(length: number): Uint8Array {
  if (length < 0x80) {
    return new Uint8Array([length]);
  } else if (length < 0x100) {
    return new Uint8Array([0x81, length]);
  } else if (length < 0x10000) {
    return new Uint8Array([0x82, (length >> 8) & 0xff, length & 0xff]);
  } else {
    throw new Error('DER length is out of range');
  }
}

/**
 * Convert ECDSA DER signature to SSH format (r || s).
 */
function convertECDSADERToSSH(derSignature: Uint8Array): Uint8Array {
  let offset = 0;

  if (derSignature.length < 8 || derSignature[offset] !== 0x30) throw new Error('Invalid DER signature');
  offset++;

  const sequence = readDERLength(derSignature, offset);
  offset = sequence.offset;
  if (sequence.length !== derSignature.length - offset) throw new Error('Invalid DER signature length');

  if (derSignature[offset] !== 0x02) throw new Error('Invalid DER signature');
  offset++;

  const rLength = readDERLength(derSignature, offset);
  offset = rLength.offset;
  if (rLength.length === 0 || rLength.length > derSignature.length - offset) throw new Error('Invalid DER signature integer');
  const r = derSignature.slice(offset, offset + rLength.length);
  offset += rLength.length;

  if (derSignature[offset] !== 0x02) throw new Error('Invalid DER signature');
  offset++;

  const sLength = readDERLength(derSignature, offset);
  offset = sLength.offset;
  if (sLength.length === 0 || sLength.length !== derSignature.length - offset) throw new Error('Invalid DER signature integer');
  const s = derSignature.slice(offset, offset + sLength.length);

  for (const integer of [r, s]) {
    if ((integer[0] & 0x80) !== 0 || (integer.length > 1 && integer[0] === 0 && (integer[1] & 0x80) === 0)) {
      throw new Error('Invalid DER signature integer encoding');
    }
  }

  return concat(sshMPInt(r), sshMPInt(s));
}

function readDERLength(data: Uint8Array, offset: number): { length: number; offset: number } {
  if (offset >= data.length) throw new Error('Invalid DER length');
  const first = data[offset++];
  if (first < 0x80) return { length: first, offset };
  const bytes = first & 0x7f;
  if (bytes === 0 || bytes > 4 || offset + bytes > data.length || data[offset] === 0) throw new Error('Invalid DER length');
  let length = 0;
  for (let index = 0; index < bytes; index++) length = (length * 256) + data[offset + index];
  if (length < 0x80 || !Number.isSafeInteger(length)) throw new Error('Invalid DER length');
  return { length, offset: offset + bytes };
}

/**
 * Encode MPINT in SSH format.
 */
export function sshMPInt(value: Uint8Array): Uint8Array {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) {
    start++;
  }
  const significant = value.subarray(start);

  const needsLeadingZero = significant.length > 0 && (significant[0] & 0x80) !== 0;
  const data = needsLeadingZero
    ? concat(new Uint8Array([0]), significant)
    : significant;

  return encodeString(data);
}

/**
 * Subtract two big integers (big-endian).
 */
export function bigIntSubtract(a: Uint8Array, b: Uint8Array): Uint8Array {
  const result = new Uint8Array(a.length);
  let borrow = 0;

  for (let i = a.length - 1; i >= 0; i--) {
    const aByte = a[i];
    const bByte = i >= a.length - b.length ? b[b.length - (a.length - i)] : 0;

    let diff = aByte - bByte - borrow;
    if (diff < 0) {
      diff += 256;
      borrow = 1;
    } else {
      borrow = 0;
    }
    result[i] = diff;
  }

  let start = 0;
  while (start < result.length - 1 && result[start] === 0) {
    start++;
  }
  return result.slice(start);
}

/**
 * Calculate a mod m for big integers.
 */
export function bigIntMod(a: Uint8Array, m: Uint8Array): Uint8Array {
  const toBigInt = (bytes: Uint8Array): bigint => {
    let n = 0n;
    for (const b of bytes) n = (n << 8n) | BigInt(b);
    return n;
  };
  const r = toBigInt(a) % toBigInt(m);
  const hex = r.toString(16).padStart(2, '0');
  const padded = hex.length % 2 ? '0' + hex : hex;
  const out = new Uint8Array(padded.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  return out;
}
