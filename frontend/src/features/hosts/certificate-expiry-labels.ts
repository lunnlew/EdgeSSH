import { bilingual, getLanguage } from '../../shared/i18n.ts';
import type { CertificateValidityInfo } from './certificate-expiry';

export interface CertificateExpiryBadge {
  label: string;
  title: string;
  tone: 'warning' | 'danger';
}

export interface CertificateHint {
  text: string;
  tone: 'muted' | 'warning' | 'danger';
}

function formatDate(ms: number | undefined): string {
  if (ms === undefined) return '';
  return new Date(ms).toLocaleDateString(getLanguage() === 'zh-CN' ? 'zh-CN' : 'en-US', {
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
}

function expiryDetail(info: CertificateValidityInfo): string {
  const until = formatDate(info.validBeforeMs);
  const principals = info.validPrincipals?.length ? info.validPrincipals.join(', ') : '';
  return [until ? bilingual(`有效期至 ${until}`, `valid until ${until}`) : bilingual('未设置过期时间', 'no expiry'),
    info.keyId ? bilingual(`Key ID ${info.keyId}`, `key ID ${info.keyId}`) : '',
    principals ? bilingual(`主体 ${principals}`, `principals ${principals}`) : ''].filter(Boolean).join(' · ');
}

/** 主机列表 / 密钥链列表上的临期或过期徽标；有效期内（>30 天）不显示，避免噪音。 */
export function certificateExpiryBadge(info: CertificateValidityInfo | undefined): CertificateExpiryBadge | undefined {
  if (!info || info.state === 'valid') return undefined;
  if (info.state === 'expired') {
    const label = bilingual('证书已过期', 'Certificate expired');
    return { label, title: `${label} · ${expiryDetail(info)}`, tone: 'danger' };
  }
  if (info.state === 'not-yet-valid') {
    const label = bilingual('证书尚未生效', 'Certificate not yet valid');
    const from = formatDate(info.validAfterMs);
    return { label, title: `${label} · ${from ? bilingual(`生效时间 ${from}`, `valid from ${from}`) : ''}`, tone: 'warning' };
  }
  if (info.state === 'expiring') {
    const days = Math.max(1, info.daysRemaining ?? 1);
    const label = bilingual(`证书 ${days} 天内过期`, `Certificate expires in ${days} day${days === 1 ? '' : 's'}`);
    return { label, title: `${label} · ${expiryDetail(info)}`, tone: 'warning' };
  }
  return undefined;
}

/** 编辑表单证书字段下方的提示文案。 */
export function certificateHint(info: CertificateValidityInfo | undefined): CertificateHint | undefined {
  if (!info) return undefined;
  if (info.state === 'invalid') {
    return { text: bilingual('证书格式无法解析，请检查是否为 OpenSSH 用户证书公钥行。', 'Certificate format could not be parsed; provide an OpenSSH user certificate public key line.'), tone: 'danger' };
  }
  if (info.state === 'expired') {
    return {
      text: bilingual('证书已过期，服务器认证时会拒绝该证书。', 'The certificate has expired and will be rejected during authentication.'),
      tone: 'danger',
    };
  }
  if (info.state === 'not-yet-valid') {
    const from = formatDate(info.validAfterMs);
    return {
      text: bilingual(`证书尚未生效（生效时间 ${from || bilingual('未知', "Unknown")}）。`, `The certificate is not valid yet (valid from ${from || 'unknown'}).`),
      tone: 'warning',
    };
  }
  const until = formatDate(info.validBeforeMs) || bilingual('未设置', 'not set');
  if (info.state === 'expiring') {
    const days = Math.max(1, info.daysRemaining ?? 1);
    return {
      text: bilingual(`证书将在 ${days} 天内过期（有效期至 ${until}），请及时续签。`, `The certificate expires within ${days} day${days === 1 ? '' : 's'} (valid until ${until}); renew it soon.`),
      tone: 'warning',
    };
  }
  return {
    text: bilingual(`证书有效，有效期至 ${until}。`, `Certificate is valid until ${until}.`),
    tone: 'muted',
  };
}
