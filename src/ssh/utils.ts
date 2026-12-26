const textEncoder = new TextEncoder();

/** Workers WebCrypto currently types BufferSource as ArrayBuffer-backed only. */
export function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

export function concat(...arrays: Uint8Array[]): Uint8Array {
  let totalLength = 0;
  for (const arr of arrays) {
    totalLength += arr.length;
  }

  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

export function readUint32(data: Uint8Array, offset: number): number {
  return (
    (data[offset] << 24) |
    (data[offset + 1] << 16) |
    (data[offset + 2] << 8) |
    data[offset + 3]
  ) >>> 0;
}

export function writeUint32(data: Uint8Array, offset: number, value: number): void {
  data[offset] = (value >>> 24) & 0xff;
  data[offset + 1] = (value >>> 16) & 0xff;
  data[offset + 2] = (value >>> 8) & 0xff;
  data[offset + 3] = value & 0xff;
}

export function encodeUint32(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  writeUint32(buf, 0, value);
  return buf;
}

export function encodeString(input: string | Uint8Array): Uint8Array {
  const encoded = typeof input === 'string'
    ? textEncoder.encode(input)
    : input;
  const result = new Uint8Array(4 + encoded.length);
  writeUint32(result, 0, encoded.length);
  result.set(encoded, 4);
  return result;
}

export function toSSHMPInt(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) {
    start++;
  }
  const significant = bytes.subarray(start);
  const needsLeadingZero = significant.length > 0 && (significant[0] & 0x80) !== 0;
  const valueOffset = needsLeadingZero ? 5 : 4;
  const result = new Uint8Array(valueOffset + significant.length);

  writeUint32(result, 0, significant.length + (needsLeadingZero ? 1 : 0));
  result.set(significant, valueOffset);

  return result;
}

/** RFC 8731 interprets the X25519 byte string as a network-order integer. */
export function x25519SecretToSSHMPInt(bytes: Uint8Array): Uint8Array {
  if (bytes.length !== 32) throw new Error(`X25519 shared secret must be 32 bytes, got ${bytes.length}`);
  return toSSHMPInt(bytes);
}

export interface SSHByteField {
  value: Uint8Array;
  next: number;
}

/** Reads an SSH length-prefixed binary field and bounds it to the containing message. */
export function readSSHBytes(bytes: Uint8Array, offset: number): SSHByteField {
  if (offset + 4 > bytes.length) throw new Error('Malformed SSH key data');
  const length = readUint32(bytes, offset);
  if (length > bytes.length - offset - 4) throw new Error('Malformed SSH key data');
  return { value: bytes.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
}

/** Reads an SSH length-prefixed binary field as strict UTF-8 text. */
export function readSSHString(bytes: Uint8Array, offset: number): { value: string; next: number } {
  const field = readSSHBytes(bytes, offset);
  try {
    return { value: new TextDecoder('utf-8', { fatal: true }).decode(field.value), next: field.next };
  } catch {
    throw new Error('Malformed SSH text field');
  }
}

/** Converts an RFC 5656 SSH ECDSA signature (two mpints) to WebCrypto's fixed-width r||s form. */
export function sshEcdsaSignatureToRaw(signature: Uint8Array, coordinateBytes: number): Uint8Array {
  const rField = readSSHBytes(signature, 0);
  const sField = readSSHBytes(signature, rField.next);
  if (sField.next !== signature.length) throw new Error('Malformed ECDSA signature trailing data');
  const trim = (value: Uint8Array): Uint8Array => {
    if (value.length === 0 || (value[0] & 0x80) !== 0) throw new Error('ECDSA signature integers must be positive');
    if (value.length > 1 && value[0] === 0 && (value[1] & 0x80) === 0) throw new Error('ECDSA signature integer is not minimally encoded');
    const normalized = value.length > 1 && value[0] === 0 ? value.subarray(1) : value;
    if (normalized.every((byte) => byte === 0)) throw new Error('ECDSA signature integers must be non-zero');
    return normalized;
  };
  const r = trim(rField.value);
  const s = trim(sField.value);
  if (r.length > coordinateBytes || s.length > coordinateBytes) throw new Error('Invalid ECDSA signature');
  const result = new Uint8Array(coordinateBytes * 2);
  result.set(r, coordinateBytes - r.length);
  result.set(s, coordinateBytes * 2 - s.length);
  return result;
}

export function base64Bytes(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=+$/, '');
}

/** Base64Url-encodes an unsigned big-endian integer for JWK coordinates. */
export function base64UrlUnsigned(bytes: Uint8Array): string {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  return base64Bytes(bytes.subarray(start)).replace(/\+/g, '-').replace(/\//g, '_');
}
