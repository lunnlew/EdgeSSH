import { SSH_MSG_USERAUTH_REQUEST } from '../types.ts';
import { encodeString, concat, readUint32, toBufferSource } from './utils.ts';
import { SSH_RSA_SHA2_256_CERT, SSH_RSA_SHA2_512_CERT } from './certificate.ts';
import {
  buildKeyboardInteractiveAuthRequest,
  buildKeyboardInteractiveResponse,
  buildPasswordAuthRequest,
  isSupportedPasswordPrompt,
  parseKeyboardInteractiveChallenge,
  passwordResponsesForChallenge,
  type KeyboardInteractiveChallenge,
  type PasswordPromptIdentity,
} from './auth-password.ts';
import {
  SSHPrivateKey,
  SSH_ED25519,
  SSH_RSA,
  ECDSA_SHA2_NISTP256,
  ECDSA_SHA2_NISTP384,
  ECDSA_SHA2_NISTP521,
  ED25519_ALGO,
} from './private-key.ts';
import { ecdsaWebCryptoToSSH } from './key-der.ts';

const AGENT_KEY_TYPES = new Set([
  SSH_ED25519,
  SSH_RSA,
  ECDSA_SHA2_NISTP256,
  ECDSA_SHA2_NISTP384,
  ECDSA_SHA2_NISTP521,
]);

export class SSHAuth {
  static async publicKeyInfo(privateKey: string, passphrase?: string, certificate?: string): Promise<{ publicKey: string; fingerprint: string }> {
    const { keyType, publicKeyBlob } = await SSHPrivateKey.parse(privateKey, passphrase);
    if (certificate) SSHPrivateKey.validateCertificate(certificate, publicKeyBlob);
    const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', toBufferSource(publicKeyBlob)));
    return { publicKey: `${keyType} ${encode(publicKeyBlob)}`, fingerprint: `SHA256:${encode(hash).replace(/=+$/, '')}` };
  }

  static buildPasswordAuthRequest(
    username: string,
    password: string
  ): Uint8Array {
    return buildPasswordAuthRequest(username, password);
  }

  static buildKeyboardInteractiveAuthRequest(username: string): Uint8Array {
    return buildKeyboardInteractiveAuthRequest(username);
  }

  static parseKeyboardInteractiveChallenge(payload: Uint8Array): KeyboardInteractiveChallenge {
    return parseKeyboardInteractiveChallenge(payload);
  }

  static passwordResponsesForChallenge(
    challenge: KeyboardInteractiveChallenge,
    password: string,
    identity: PasswordPromptIdentity,
  ): string[] {
    return passwordResponsesForChallenge(challenge, password, identity);
  }

  static buildKeyboardInteractiveResponse(responses: string[]): Uint8Array {
    return buildKeyboardInteractiveResponse(responses);
  }

  static isSupportedPasswordPrompt(challenge: KeyboardInteractiveChallenge, identity: PasswordPromptIdentity): boolean {
    return isSupportedPasswordPrompt(challenge, identity);
  }

  /** Build a signed public-key authentication request (RFC 4252 section 7). */
  static async buildPublicKeyAuthRequest(
    username: string,
    privateKeyPEM: string,
    sessionID: Uint8Array,
    serverSigAlgs?: string[],
    passphrase?: string,
    certificate?: string,
  ): Promise<Uint8Array> {
    const { signingKey, publicKeyBlob, keyType, rsaPkcs8 } = await SSHPrivateKey.parse(privateKeyPEM, passphrase);
    const parsedCertificate = certificate ? SSHPrivateKey.validateCertificate(certificate, publicKeyBlob) : undefined;

    let requestAlgo = keyType;
    let signatureAlgo = keyType;
    let authPublicKeyBlob = publicKeyBlob;

    if (parsedCertificate) {
      // 认证请求里的 public key blob 是完整证书，而不是被证书绑定的普通公钥。
      authPublicKeyBlob = parsedCertificate.blob;
      if (keyType === SSH_RSA) {
        // RSA 证书的请求算法编码了签名哈希，必须与内层签名算法保持一致。
        const chosen = this.selectRsaSigAlgorithm(serverSigAlgs);
        requestAlgo = chosen === 'rsa-sha2-512' ? SSH_RSA_SHA2_512_CERT : SSH_RSA_SHA2_256_CERT;
        signatureAlgo = chosen;
      } else {
        requestAlgo = parsedCertificate.certType;
        signatureAlgo = keyType;
      }
    } else if (keyType === SSH_RSA) {
      const chosen = this.selectRsaSigAlgorithm(serverSigAlgs);
      requestAlgo = chosen;
      signatureAlgo = chosen;
    }

    // Build the request body (without signature first)
    const requestBody = concat(
      new Uint8Array([SSH_MSG_USERAUTH_REQUEST]),
      encodeString(username),
      encodeString('ssh-connection'),
      encodeString('publickey'),
      new Uint8Array([0x01]), // TRUE = has signature
      encodeString(requestAlgo),
      encodeString(authPublicKeyBlob),
    );

    // Data to sign: session_id_string || request_body
    const dataToSign = concat(encodeString(sessionID), requestBody);

    // Sign based on key type
    let rawSignature: Uint8Array;
    let signatureBlob: Uint8Array;

    if (keyType === SSH_ED25519) {
      rawSignature = new Uint8Array(await crypto.subtle.sign(ED25519_ALGO, signingKey, toBufferSource(dataToSign)));
      signatureBlob = concat(
        encodeString(SSH_ED25519),
        encodeString(rawSignature),
      );
    } else if (keyType === SSH_RSA) {
      const hash = signatureAlgo === 'rsa-sha2-512' ? 'SHA-512' : 'SHA-256';
      let sigKey = signingKey;
      if (hash !== 'SHA-256' && rsaPkcs8) {
        sigKey = await crypto.subtle.importKey(
          'pkcs8', toBufferSource(rsaPkcs8),
          { name: 'RSASSA-PKCS1-v1_5', hash },
          false, ['sign'],
        );
      }
      rawSignature = new Uint8Array(
        await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5', hash }, sigKey, toBufferSource(dataToSign))
      );
      signatureBlob = concat(
        encodeString(signatureAlgo),
        encodeString(rawSignature),
      );
    } else if (keyType.startsWith('ecdsa-sha2-')) {
      const hash = SSHPrivateKey.ecdsaHashForCurve(keyType);
      const sigBytes = new Uint8Array(await crypto.subtle.sign(
        { name: 'ECDSA', hash },
        signingKey,
        toBufferSource(dataToSign)
      ));
      const sshSignature = ecdsaWebCryptoToSSH(sigBytes, SSHPrivateKey.ecdsaCoordBytes(keyType));
      signatureBlob = concat(
        encodeString(keyType),
        encodeString(sshSignature),
      );
    } else {
      throw new Error(`Unsupported key type: ${keyType}`);
    }

    // Full auth packet: requestBody || string signature_blob
    return concat(requestBody, encodeString(signatureBlob));
  }
  static async buildAgentPublicKeyAuthRequest(
    username: string,
    publicKeyBase64: string,
    sessionID: Uint8Array,
    serverSigAlgs: string[] | undefined,
    sign: (algorithm: string, dataToSign: Uint8Array) => Promise<string>,
  ): Promise<Uint8Array> {
    const publicKeyBlob = this.decodeAgentBase64(publicKeyBase64, 'SSH agent public key', 16 * 1024);
    if (publicKeyBlob.length < 4) throw new Error('Invalid SSH agent public key');
    const keyTypeLength = readUint32(publicKeyBlob, 0);
    if (keyTypeLength < 1 || keyTypeLength > 64 || 4 + keyTypeLength > publicKeyBlob.length) {
      throw new Error('Invalid SSH agent public key');
    }
    const keyType = new TextDecoder('ascii').decode(publicKeyBlob.subarray(4, 4 + keyTypeLength));
    if (!AGENT_KEY_TYPES.has(keyType)) throw new Error('Unsupported SSH agent key type');
    const requestAlgo = keyType === SSH_RSA ? this.selectRsaSigAlgorithm(serverSigAlgs) : keyType;

    const requestBody = concat(
      new Uint8Array([SSH_MSG_USERAUTH_REQUEST]),
      encodeString(username),
      encodeString('ssh-connection'),
      encodeString('publickey'),
      new Uint8Array([0x01]),
      encodeString(requestAlgo),
      encodeString(publicKeyBlob),
    );
    const dataToSign = concat(encodeString(sessionID), requestBody);
    const signatureBase64 = await sign(requestAlgo, dataToSign);
    const signatureBlob = this.decodeAgentBase64(signatureBase64, 'SSH agent signature', 32 * 1024);
    if (signatureBlob.length < 12) throw new Error('Invalid SSH agent signature');
    const signatureAlgorithmLength = readUint32(signatureBlob, 0);
    if (signatureAlgorithmLength < 1 || signatureAlgorithmLength > 64 || 4 + signatureAlgorithmLength + 4 > signatureBlob.length) {
      throw new Error('Invalid SSH agent signature');
    }
    const signatureAlgorithm = new TextDecoder('ascii').decode(
      signatureBlob.subarray(4, 4 + signatureAlgorithmLength),
    );
    if (signatureAlgorithm !== requestAlgo) {
      throw new Error(`SSH agent signature algorithm mismatch: expected ${requestAlgo}, got ${signatureAlgorithm}`);
    }
    const signatureLength = readUint32(signatureBlob, 4 + signatureAlgorithmLength);
    if (signatureLength < 1 || 4 + signatureAlgorithmLength + 4 + signatureLength !== signatureBlob.length) {
      throw new Error('Invalid SSH agent signature');
    }
    return concat(requestBody, encodeString(signatureBlob));
  }

  private static decodeAgentBase64(value: string, label: string, maxBytes: number): Uint8Array {
    if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(maxBytes / 3) * 4
      || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
      throw new Error(`Invalid ${label}`);
    }
    let binary: string;
    try { binary = atob(value); } catch { throw new Error(`Invalid ${label}`); }
    if (binary.length < 1 || binary.length > maxBytes) throw new Error(`Invalid ${label}`);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index) & 0xff;
    return bytes;
  }

  private static selectRsaSigAlgorithm(
    serverSigAlgs: string[] | undefined,
  ): string {
    const localOrder = ['rsa-sha2-512', 'rsa-sha2-256'];

    if (!serverSigAlgs || serverSigAlgs.length === 0) {
      return 'rsa-sha2-256';
    }

    const serverSet = new Set(serverSigAlgs);
    for (const algo of localOrder) {
      if (serverSet.has(algo)) return algo;
    }
    throw new Error(
      `no_supported_rsa_signature_algorithm: server=[${serverSigAlgs.join(',')}] local=[${localOrder.join(',')}]`
    );
  }
}
