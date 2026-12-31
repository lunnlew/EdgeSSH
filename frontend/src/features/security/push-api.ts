/**
 * Web Push（Q6）订阅 API 客户端：只有懒加载的「安全与审计」面板使用，
 * 单独成模块避免随 shared/cloud-api 带进入口 chunk。
 */
import { api } from '../../shared/cloud-api';

export interface PushSubscriptionSummary {
  id: string;
  endpointHash: string;
  endpointHost: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface PushStatus {
  enabled: boolean;
  publicKey?: string;
  maxSubscriptions: number;
  subscriptions: PushSubscriptionSummary[];
}

export interface PushSubscriptionPayload {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export const getPushStatus = (): Promise<PushStatus> => api('/api/security/push');

export const registerPushSubscription = (
  payload: PushSubscriptionPayload,
): Promise<{ subscription: PushSubscriptionSummary; created: boolean }> =>
  api('/api/security/push/subscriptions', 'POST', payload);

export const removePushSubscription = (id: string): Promise<{ ok: boolean }> =>
  api(`/api/security/push/subscriptions/${encodeURIComponent(id)}`, 'DELETE');
