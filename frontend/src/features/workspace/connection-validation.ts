import { SSH_FINGERPRINT_RE } from '../../shared/host-key';
import { bilingual } from '../../shared/i18n.ts';
import type { AuthMethod } from './connection-types';

export const KEY_FILE_MAX_BYTES = 65_536;
const SUPPORTED_PRIVATE_KEY_PATTERN = /-----BEGIN (?:OPENSSH PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY|ENCRYPTED PRIVATE KEY|PRIVATE KEY)-----/;
const SSH_CERTIFICATE_PATTERN = /^(?:ssh-(?:ed25519|rsa)|ecdsa-sha2-nistp(?:256|384|521))-cert-v01@openssh\.com[ \t]+\S+(?:[ \t]+[^\r\n]*)?$/;
const HOST_CA_KEY_PATTERN = /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa)[ \t]+[A-Za-z0-9+/]+={0,2}(?:[ \t]+[^\r\n]*)?$/;

export interface ProfileFieldValues {
  host: string;
  port: string;
  username: string;
  fingerprint: string;
  hostCaKey: string;
}

export interface ConnectionFieldValues extends ProfileFieldValues {
  authMethod: AuthMethod;
  usesKeychain: boolean;
  keychainId: string;
  privateKey: string;
  certificate: string;
}

export function normalizeHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return trimmed.slice(1, -1);
  return trimmed;
}

export function validateProfileValues(values: ProfileFieldValues): string | null {
  const host = normalizeHost(values.host);
  const port = Number(values.port);
  const username = values.username.trim();
  if (!host || host.length > 253 || /[\s/?#]/.test(host)) return bilingual('请输入有效的主机名或 IP 地址。', 'Enter a valid hostname or IP address.');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return bilingual('端口必须介于 1 和 65535 之间。', 'Port must be between 1 and 65535.');
  if (!username || username.length > 128 || /[\r\n\0]/.test(username)) return bilingual('请输入有效的 SSH 用户名。', 'Enter a valid SSH username.');
  const fingerprint = values.fingerprint.trim();
  if (fingerprint && !SSH_FINGERPRINT_RE.test(fingerprint)) return bilingual('主机指纹必须使用 SHA256:base64 格式。', 'Host fingerprint must use the SHA256:base64 format.');
  const hostCaKey = values.hostCaKey.trim();
  if (hostCaKey && (new TextEncoder().encode(hostCaKey).length > 8192 || !HOST_CA_KEY_PATTERN.test(hostCaKey))) {
    return bilingual('主机 CA 公钥格式无效，请填写单行 OpenSSH 公钥。', 'Invalid host CA key; enter a single OpenSSH public key line.');
  }
  return null;
}

export function validateConnectionValues(values: ConnectionFieldValues): string | null {
  const profileError = validateProfileValues(values);
  if (profileError) return profileError;
  if (values.usesKeychain) {
    if (!values.keychainId) return bilingual('请选择密钥链中的密钥。', 'Select a saved key.');
  } else if (values.authMethod === 'publickey') {
    const key = values.privateKey.trim();
    if (!key) return bilingual('请粘贴或选择私钥。', 'Paste or choose a private key.');
    if (new TextEncoder().encode(key).length > KEY_FILE_MAX_BYTES) return bilingual('私钥大于 64 KiB。', 'The private key is larger than 64 KiB.');
    if (!SUPPORTED_PRIVATE_KEY_PATTERN.test(key)) return bilingual('仅支持 OpenSSH、PEM 或 PKCS#8 私钥。', 'Only OpenSSH, PEM, or PKCS#8 private keys are supported.');
  }
  if (values.usesKeychain || values.authMethod === 'publickey') {
    const certificate = values.certificate.trim();
    if (certificate && new TextEncoder().encode(certificate).length > KEY_FILE_MAX_BYTES) {
      return bilingual('SSH 证书大于 64 KiB。', 'The SSH certificate is larger than 64 KiB.');
    }
    if (certificate && !SSH_CERTIFICATE_PATTERN.test(certificate)) {
      return bilingual('SSH 证书格式无效，请填写用户证书公钥行。', 'Invalid SSH certificate; provide a user certificate public key line.');
    }
  }
  return null;
}

export function hasInvalidFormControl(form: HTMLFormElement): boolean {
  return [...form.elements].some((control) =>
    (control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement)
      && !control.validity.valid);
}
