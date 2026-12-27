import { readSSHBytes, readSSHString, base64UrlUnsigned, sshEcdsaSignatureToRaw, toBufferSource } from './utils';
import { COMPOSITE_HOST_KEY, verifyCompositeHostSignature } from './host-key-composite';
import { isHostCertificateAlgorithmCompatible } from './host-certificate';

/** 校验服务器对 KEX 交换哈希的签名；失败抛出异常，由 KEX 状态机转换为认证缺陷。 */
export async function verifyHostSignature(hostKey: Uint8Array, signature: Uint8Array, hash: Uint8Array, expectedAlgorithm: string | null): Promise<boolean> {
  let offset = 0;
  const keyType = readSSHString(hostKey, offset); offset = keyType.next;
  let sigOffset = 0;
  const signatureType = readSSHString(signature, sigOffset); sigOffset = signatureType.next;
  const signatureField = readSSHBytes(signature, sigOffset);
  if (signatureField.next !== signature.length) throw new Error('Malformed SSH host signature');
  const rawSignature = signatureField.value;
  if (keyType.value === COMPOSITE_HOST_KEY) {
    if (expectedAlgorithm !== COMPOSITE_HOST_KEY || signatureType.value !== COMPOSITE_HOST_KEY) {
      throw new Error('Composite host key or signature does not match the negotiated algorithm');
    }
    return verifyCompositeHostSignature(hostKey, offset, rawSignature, hash);
  }
  if (keyType.value === 'ssh-ed25519') {
    if (expectedAlgorithm !== 'ssh-ed25519' || signatureType.value !== 'ssh-ed25519') throw new Error('Ed25519 host key or signature does not match the negotiated algorithm');
    const keyField = readSSHBytes(hostKey, offset);
    if (keyField.next !== hostKey.length || keyField.value.length !== 32 || rawSignature.length !== 64) throw new Error('Malformed Ed25519 host key or signature');
    const rawKey = keyField.value;
    const key = await crypto.subtle.importKey('raw', toBufferSource(rawKey), { name: 'Ed25519' }, false, ['verify']);
    return crypto.subtle.verify('Ed25519', key, toBufferSource(rawSignature), toBufferSource(hash));
  }
  if (keyType.value.startsWith('ecdsa-sha2-nistp')) {
    if (expectedAlgorithm !== keyType.value || signatureType.value !== keyType.value) throw new Error('ECDSA host key or signature does not match the negotiated algorithm');
    const curveName = readSSHString(hostKey, offset); offset = curveName.next;
    const keyField = readSSHBytes(hostKey, offset);
    if (keyField.next !== hostKey.length) throw new Error('Malformed ECDSA host key');
    const rawKey = keyField.value;
    const curve = keyType.value.endsWith('256') ? 'P-256' : keyType.value.endsWith('384') ? 'P-384' : 'P-521';
    if (curveName.value !== keyType.value.replace('ecdsa-sha2-', '')) throw new Error('ECDSA curve name does not match the host key type');
    const digest = curve === 'P-256' ? 'SHA-256' : curve === 'P-384' ? 'SHA-384' : 'SHA-512';
    const coordinateBytes = curve === 'P-256' ? 32 : curve === 'P-384' ? 48 : 66;
    const key = await crypto.subtle.importKey('raw', toBufferSource(rawKey), { name: 'ECDSA', namedCurve: curve }, false, ['verify']);
    return crypto.subtle.verify({ name: 'ECDSA', hash: digest }, key, toBufferSource(sshEcdsaSignatureToRaw(rawSignature, coordinateBytes)), toBufferSource(hash));
  }
  if (keyType.value === 'ssh-rsa') {
    if (signatureType.value !== 'rsa-sha2-256' && signatureType.value !== 'rsa-sha2-512') throw new Error(`Unsupported RSA host signature type: ${signatureType.value}`);
    if (signatureType.value !== expectedAlgorithm) throw new Error(`RSA signature ${signatureType.value} does not match negotiated ${expectedAlgorithm}`);
    const exponent = readSSHBytes(hostKey, offset); offset = exponent.next;
    const modulusField = readSSHBytes(hostKey, offset);
    if (modulusField.next !== hostKey.length || exponent.value.length === 0 || modulusField.value.length === 0) throw new Error('Malformed RSA host key');
    const modulus = modulusField.value;
    const digest = signatureType.value === 'rsa-sha2-512' ? 'SHA-512' : 'SHA-256';
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', e: base64UrlUnsigned(exponent.value), n: base64UrlUnsigned(modulus), ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: digest }, false, ['verify']);
    return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, toBufferSource(rawSignature), toBufferSource(hash));
  }
  throw new Error(`Unsupported host key type: ${keyType.value}`);
}

/** 协商的主机密钥算法是否与服务器实际使用的密钥/证书类型兼容。 */
export function isHostKeyAlgorithmCompatible(negotiated: string | null, keyType: string): boolean {
  if (!negotiated) return false;
  if (isHostCertificateAlgorithmCompatible(negotiated, keyType)) return true;
  if (negotiated === keyType) return true;
  return keyType === 'ssh-rsa' && (negotiated === 'rsa-sha2-256' || negotiated === 'rsa-sha2-512');
}
