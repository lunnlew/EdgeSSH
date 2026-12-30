/**
 * 密钥链体检（M-5）前后端共享契约。
 * 只包含展示元数据与受控枚举，绝不包含私钥、口令或主机凭据。
 */

export type KeyDiagnosticStatus = 'ok' | 'warning' | 'error';

export type KeyDiagnosticIssueCode =
  | 'unreadable'
  | 'parse_failed'
  | 'passphrase_missing'
  | 'passphrase_invalid'
  | 'certificate_invalid'
  | 'certificate_mismatch'
  | 'certificate_expired'
  | 'certificate_expiring'
  | 'certificate_not_yet_valid'
  | 'fingerprint_mismatch';

export interface KeyDiagnosticIssue {
  code: KeyDiagnosticIssueCode;
  severity: 'warning' | 'error';
  message: string;
}

export type KeyCertificateState = 'valid' | 'expiring' | 'expired' | 'not-yet-valid' | 'invalid';

export interface KeyCertificateDiagnostic {
  state: KeyCertificateState;
  validAfterMs?: number;
  validBeforeMs?: number;
  daysRemaining?: number;
  keyId?: string;
  principals: string[];
  error?: string;
}

export interface KeychainHostReference {
  id: string;
  name: string;
  host: string;
  port: number;
}

export type KeyParseState = 'ok' | 'failed' | 'unknown';
export type KeyPassphraseState = 'not-set' | 'valid' | 'invalid' | 'missing' | 'unknown';

export interface KeychainKeyDiagnostic {
  id: string;
  name: string;
  keyType: string;
  bits?: number;
  fingerprint: string;
  updatedAt: number;
  status: KeyDiagnosticStatus;
  parse: KeyParseState;
  passphrase: KeyPassphraseState;
  issues: KeyDiagnosticIssue[];
  certificate?: KeyCertificateDiagnostic;
  hosts: KeychainHostReference[];
}

export interface KeychainDiagnosticsSummary {
  total: number;
  ok: number;
  warning: number;
  error: number;
  issues: number;
}

export interface KeychainDiagnosticsResult {
  checkedAt: number;
  summary: KeychainDiagnosticsSummary;
  keys: KeychainKeyDiagnostic[];
}
