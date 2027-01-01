/** 浏览器端 WebAuthn / Passkey 辅助：base64url 与 ArrayBuffer 互转、调用 navigator.credentials。 */

import { bilingual } from './i18n';

export interface PasskeyDescriptorJSON {
  id: string;
  type: 'public-key';
  transports?: string[];
}

export interface PasskeyCreationOptionsJSON {
  challenge: string;
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: 'public-key'; alg: number }>;
  timeout?: number;
  attestation?: AttestationConveyancePreference;
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  excludeCredentials?: PasskeyDescriptorJSON[];
}

export interface PasskeyRequestOptionsJSON {
  challenge: string;
  rpId?: string;
  allowCredentials?: PasskeyDescriptorJSON[];
  timeout?: number;
  userVerification?: UserVerificationRequirement;
}

export interface SerializedPasskeyCredential {
  id: string;
  rawId: string;
  type: 'public-key';
  response: Record<string, string | undefined>;
  transports?: string[];
}

export function bufferToBase64url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64urlToBuffer(value: string): ArrayBuffer {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

export function isPasskeySupported(): boolean {
  return typeof window !== 'undefined' && typeof window.PublicKeyCredential !== 'undefined'
    && typeof navigator !== 'undefined' && typeof navigator.credentials !== 'undefined';
}

function descriptorFromJSON(descriptor: PasskeyDescriptorJSON): PublicKeyCredentialDescriptor {
  return {
    id: base64urlToBuffer(descriptor.id),
    type: 'public-key',
    ...(descriptor.transports ? { transports: descriptor.transports as AuthenticatorTransport[] } : {}),
  };
}

export function toCreationOptions(input: PasskeyCreationOptionsJSON): PublicKeyCredentialCreationOptions {
  return {
    challenge: base64urlToBuffer(input.challenge),
    rp: input.rp,
    user: { ...input.user, id: base64urlToBuffer(input.user.id) },
    pubKeyCredParams: input.pubKeyCredParams.map((param) => ({ type: 'public-key' as const, alg: param.alg })),
    ...(input.timeout !== undefined ? { timeout: input.timeout } : {}),
    ...(input.attestation ? { attestation: input.attestation } : {}),
    ...(input.authenticatorSelection ? { authenticatorSelection: input.authenticatorSelection } : {}),
    ...(input.excludeCredentials ? { excludeCredentials: input.excludeCredentials.map(descriptorFromJSON) } : {}),
  };
}

export function toRequestOptions(input: PasskeyRequestOptionsJSON): PublicKeyCredentialRequestOptions {
  return {
    challenge: base64urlToBuffer(input.challenge),
    ...(input.rpId ? { rpId: input.rpId } : {}),
    ...(input.allowCredentials ? { allowCredentials: input.allowCredentials.map(descriptorFromJSON) } : {}),
    ...(input.timeout !== undefined ? { timeout: input.timeout } : {}),
    ...(input.userVerification ? { userVerification: input.userVerification } : {}),
  };
}

export async function createPasskeyCredential(options: PasskeyCreationOptionsJSON): Promise<SerializedPasskeyCredential> {
  if (!isPasskeySupported()) throw new Error(bilingual('当前浏览器或环境不支持 Passkey。', 'Passkeys are not supported in this browser or environment.'));
  const created = await navigator.credentials.create({ publicKey: toCreationOptions(options) });
  if (!created || created.type !== 'public-key') throw new Error(bilingual('未创建 Passkey。', 'No passkey was created.'));
  const credential = created as PublicKeyCredential;
  const response = credential.response as AuthenticatorAttestationResponse;
  const serialized: SerializedPasskeyCredential = {
    id: credential.id,
    rawId: bufferToBase64url(credential.rawId),
    type: 'public-key',
    response: {
      clientDataJSON: bufferToBase64url(response.clientDataJSON),
      attestationObject: bufferToBase64url(response.attestationObject),
    },
  };
  const transports = typeof response.getTransports === 'function' ? response.getTransports() : undefined;
  if (transports && transports.length) serialized.transports = transports;
  return serialized;
}

export async function getPasskeyAssertion(options: PasskeyRequestOptionsJSON): Promise<SerializedPasskeyCredential> {
  if (!isPasskeySupported()) throw new Error(bilingual('当前浏览器或环境不支持 Passkey。', 'Passkeys are not supported in this browser or environment.'));
  const fetched = await navigator.credentials.get({ publicKey: toRequestOptions(options) });
  if (!fetched || fetched.type !== 'public-key') throw new Error(bilingual('Passkey 验证已取消。', 'Passkey verification was cancelled.'));
  const credential = fetched as PublicKeyCredential;
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: bufferToBase64url(credential.rawId),
    type: 'public-key',
    response: {
      clientDataJSON: bufferToBase64url(response.clientDataJSON),
      authenticatorData: bufferToBase64url(response.authenticatorData),
      signature: bufferToBase64url(response.signature),
      ...(response.userHandle ? { userHandle: bufferToBase64url(response.userHandle) } : {}),
    },
  };
}

export function passkeyErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') return bilingual('Passkey 操作已取消或超时，请重试。', 'The passkey operation was cancelled or timed out. Please try again.');
    if (error.name === 'InvalidStateError') return bilingual('该 Passkey 已在此设备注册。', 'This passkey is already registered on this device.');
    if (error.name === 'SecurityError') return bilingual('当前页面来源不允许使用 Passkey。', 'This page origin is not allowed to use passkeys.');
  }
  return error instanceof Error && error.message ? error.message : fallback;
}
