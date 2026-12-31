import { isPrivateAddress } from '../backend/security.ts';

/**
 * Web Push 订阅端点校验（S8，防 SSRF）：
 * 订阅端点会被 Worker 以 VAPID 凭据主动 POST，因此只在订阅创建与发送前接受
 * 已知浏览器推送服务的 HTTPS 默认端口地址，拒绝任意域名、IP 字面量、内网/保留地址、
 * 用户信息与非 443 端口。白名单与公网地址字面量校验均为同步、纯函数，不发起 DNS 请求；
 * 白名单域名由推送服务商控制，不依赖运行时 DNS 解析即可避免 Worker 被用作 SSRF 探针。
 */

export const PUSH_ENDPOINT_MAX_LENGTH = 4096;

/** 精确匹配的推送服务主机名。 */
const ALLOWED_PUSH_ENDPOINT_EXACT_HOSTS = new Set([
  'fcm.googleapis.com', // Chrome / Chromium / Edge（FCM）
  'android.googleapis.com', // 旧版 Chrome GCM 端点
]);

/** 按域名后缀匹配的推送服务（后缀以 `.` 开头，避免 `evilpush.apple.com` 之类误匹配）。 */
const ALLOWED_PUSH_ENDPOINT_HOST_SUFFIXES = [
  '.push.apple.com', // Safari / iOS Web Push：web.push.apple.com
  '.push.services.mozilla.com', // Firefox：updates.push.services.mozilla.com
  '.notify.windows.com', // Windows WNS：*.notify.windows.com
] as const;

export const SUPPORTED_PUSH_ENDPOINT_HOSTS = [
  ...ALLOWED_PUSH_ENDPOINT_EXACT_HOSTS,
  ...ALLOWED_PUSH_ENDPOINT_HOST_SUFFIXES.map((suffix) => `*${suffix}`),
] as const;

export type PushEndpointRejectionReason =
  | 'invalid'
  | 'insecure'
  | 'userinfo'
  | 'port'
  | 'private'
  | 'unsupported_host'
  | 'fragment';

export type PushEndpointValidation =
  | { ok: true; endpoint: string; url: URL }
  | { ok: false; reason: PushEndpointRejectionReason; message: string };

function reject(reason: PushEndpointRejectionReason, message: string): PushEndpointValidation {
  return { ok: false, reason, message };
}

/** 主机名是否属于已知浏览器推送服务（调用方应先确保主机名已小写、不含尾随点）。 */
export function isSupportedPushEndpointHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (!host || host.endsWith('.') || host.startsWith('.') || host.includes('..')) return false;
  if (ALLOWED_PUSH_ENDPOINT_EXACT_HOSTS.has(host)) return true;
  return ALLOWED_PUSH_ENDPOINT_HOST_SUFFIXES.some(
    (suffix) => host.length > suffix.length && host.endsWith(suffix),
  );
}

/**
 * 校验并返回规范化后的订阅端点：
 * - 仅 `https:`，无用户信息与片段，仅默认 443 端口（URL 解析器会归一化显式 `:443`）；
 * - 拒绝空白/控制字符与超长地址；
 * - 主机名先经现有 `isPrivateAddress()` 拒绝内网/环回/链路本地/保留地址与 IP 字面量，
 *   再匹配已知浏览器推送服务白名单。
 */
export function validatePushEndpointValue(value: unknown): PushEndpointValidation {
  if (typeof value !== 'string') return reject('invalid', '推送订阅地址无效。');
  const endpoint = value.trim();
  if (!endpoint || endpoint.length > PUSH_ENDPOINT_MAX_LENGTH) {
    return reject('invalid', '推送订阅地址无效。');
  }
  if (/[\u0000-\u001f\u007f\s]/.test(endpoint)) return reject('invalid', '推送订阅地址无效。');
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return reject('invalid', '推送订阅地址无效。');
  }
  if (url.protocol !== 'https:') return reject('insecure', '推送订阅地址必须为 HTTPS 地址。');
  if (url.username || url.password) return reject('userinfo', '推送订阅地址不能包含用户信息。');
  if (url.port) return reject('port', '推送订阅地址仅支持默认 HTTPS 端口（443）。');
  if (url.hash) return reject('fragment', '推送订阅地址不能包含片段标识。');
  if (!url.hostname) return reject('invalid', '推送订阅地址无效。');
  if (isPrivateAddress(url.hostname)) {
    return reject('private', '推送订阅地址不能指向内网、回环或保留地址。');
  }
  if (!isSupportedPushEndpointHost(url.hostname)) {
    return reject('unsupported_host', '推送订阅地址必须使用受支持的浏览器推送服务（FCM、Apple、Mozilla 或 Windows WNS）。');
  }
  return { ok: true, endpoint, url };
}
