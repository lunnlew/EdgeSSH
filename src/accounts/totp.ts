const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const encoder = new TextEncoder();

export interface TotpVerifyOptions {
  window?: number;
  digits?: number;
  periodMs?: number;
}

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let result = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      result += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) result += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return result;
}

export function base32Decode(value: string): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string') throw new Error('Base32 密钥无效。');
  const clean = value.trim().replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (!clean || !/^[A-Z2-7]+$/.test(clean)) throw new Error('Base32 密钥无效。');
  let bits = 0;
  let buffer = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    buffer = (buffer << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 255);
      bits -= 8;
      buffer &= (1 << bits) - 1;
    }
  }
  if (bytes.length === 0) throw new Error('Base32 密钥无效。');
  const result = new Uint8Array(new ArrayBuffer(bytes.length));
  result.set(bytes);
  return result;
}

export function generateTotpSecret(bytes: Uint8Array = crypto.getRandomValues(new Uint8Array(20))): string {
  if (bytes.length < 10 || bytes.length > 64) throw new Error('TOTP 密钥长度无效。');
  return base32Encode(bytes);
}

function counterForStep(step: number): Uint8Array<ArrayBuffer> {
  const counter = new Uint8Array(new ArrayBuffer(8));
  const view = new DataView(counter.buffer);
  const high = Math.floor(step / 0x1_0000_0000);
  const low = step >>> 0;
  view.setUint32(0, high);
  view.setUint32(4, low);
  return counter;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  const bytes = base32Decode(secret);
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
}

async function codeAtStep(key: CryptoKey, step: number, digits: number): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, counterForStep(step)));
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(binary % (10 ** digits)).padStart(digits, '0');
}

function normalizeOptions(options: TotpVerifyOptions = {}) {
  const digits = options.digits ?? 6;
  const periodMs = options.periodMs ?? 30_000;
  const window = options.window ?? 1;
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) throw new Error('TOTP 位数无效。');
  if (!Number.isInteger(periodMs) || periodMs < 1_000) throw new Error('TOTP 时间步长无效。');
  if (!Number.isInteger(window) || window < 0 || window > 10) throw new Error('TOTP 容差窗口无效。');
  return { digits, periodMs, window };
}

export async function totpCode(secret: string, timeMs = Date.now(), options: TotpVerifyOptions = {}): Promise<string> {
  const { digits, periodMs } = normalizeOptions(options);
  const step = Math.floor(timeMs / periodMs);
  return codeAtStep(await hmacKey(secret), step, digits);
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index++) diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return diff === 0;
}

export async function verifyTotpCode(
  secret: string,
  code: string,
  timeMs = Date.now(),
  options: TotpVerifyOptions = {},
): Promise<{ step: number } | null> {
  const { digits, periodMs, window } = normalizeOptions(options);
  if (typeof code !== 'string' || !new RegExp(`^\\d{${digits}}$`).test(code)) return null;
  const key = await hmacKey(secret);
  const current = Math.floor(timeMs / periodMs);
  for (let offset = -window; offset <= window; offset++) {
    const step = current + offset;
    if (step < 0) continue;
    const expected = await codeAtStep(key, step, digits);
    if (constantTimeEqual(expected, code)) return { step };
  }
  return null;
}

export function totpUri(secret: string, label = 'admin', issuer = 'EdgeSSH'): string {
  const normalized = base32Decode(secret);
  const encoded = base32Encode(normalized);
  return `otpauth://totp/${encodeURIComponent(`${issuer}:${label}`)}?secret=${encoded}`
    + `&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
