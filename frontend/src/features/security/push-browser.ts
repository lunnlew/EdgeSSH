import { bilingual } from '../../shared/i18n.ts';
// Web Push（Q6）：浏览器订阅/退订与当前状态辅助；仅在生产 HTTPS（或本机 localhost）可用。
// 单独成模块，由懒加载的「安全与审计」对话框引入，避免把推送辅助带进入口 chunk。
export interface BrowserPushSubscriptionPayload {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export function pushSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return window.isSecureContext !== false
    && 'serviceWorker' in navigator
    && 'PushManager' in window
    && 'Notification' in window;
}

export function urlBase64ToUint8Array(value: string): Uint8Array<ArrayBuffer> {
  const normalized = value.trim().replaceAll('-', '+').replaceAll('_', '/');
  if (!normalized || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) throw new Error(bilingual('VAPID 公钥格式无效', "Invalid VAPID public key format"));
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export async function pushEndpointHash(endpoint: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint)));
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return hex.slice(0, 16);
}

async function pushRegistration(): Promise<ServiceWorkerRegistration> {
  const container = navigator.serviceWorker;
  const existing = await container.getRegistration('/');
  const registration = existing ?? await container.register('/sw.js', { scope: '/', type: 'module' });
  return registration.active ? registration : await container.ready;
}

export async function currentPushSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    if (!registration?.pushManager) return null;
    return await registration.pushManager.getSubscription();
  } catch {
    return null;
  }
}

/** 必须在用户手势（点击）中调用：请求通知权限并订阅推送，返回可上报服务端的订阅负载。 */
export async function subscribePush(applicationServerKey: string): Promise<BrowserPushSubscriptionPayload> {
  if (!pushSupported()) throw new Error(bilingual('当前浏览器不支持 Web Push 或页面不在安全上下文中', "This browser does not support Web Push or the page is not in a secure context"));
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error(permission === 'denied'
      ? bilingual('通知权限已被拒绝，请在浏览器站点设置中允许通知', "Notification permission was denied. Allow notifications in the browser's site settings.")
      : bilingual('需要允许通知权限才能接收推送', "Notification permission is required to receive push messages."));
  }
  const registration = await pushRegistration();
  const existing = await registration.pushManager.getSubscription();
  const subscription = existing ?? await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(applicationServerKey),
  });
  const json = subscription.toJSON();
  const endpoint = json.endpoint ?? subscription.endpoint;
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!endpoint || !p256dh || !auth) throw new Error(bilingual('浏览器未返回完整的推送订阅信息', "The browser did not return complete push subscription details"));
  return { endpoint, keys: { p256dh, auth } };
}

/** 取消当前浏览器的推送订阅；返回是否确有订阅被取消。 */
export async function unsubscribePush(): Promise<boolean> {
  const subscription = await currentPushSubscription();
  if (!subscription) return false;
  return await subscription.unsubscribe();
}
