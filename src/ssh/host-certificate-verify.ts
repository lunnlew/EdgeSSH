import { toBufferSource } from './utils.ts';
import {
  SSH_ED25519, SSH_RSA, bytesEqual, decodeUtf8, observeHostCertificate, readSSHString,
  type HostCaKey, type HostCertificate, type HostCertificateObservation,
} from './host-certificate.ts';

/** 主机证书校验：有效期、principal、CA 签名匹配与 Ed25519/ECDSA/RSA 签名验证。 */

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

export async function verifyHostCertificate({ certificate, caKey, hostname, nowMs }: VerifyHostCertificateOptions): Promise<HostCertificateObservation> {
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
  return observeHostCertificate(certificate, caKey);
}
