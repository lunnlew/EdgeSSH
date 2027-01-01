/**
 * C7 告警渠道 API 客户端：由懒加载的 /ops 页面注入给 public/alert-channels-panel.js，
 * 复用 cloud-api 的认证、step-up 与 demo 模式，不把 UI 逻辑塞进入口 chunk。
 */
import { api } from '../../shared/cloud-api';

export interface AlertChannelViewLike {
  id: string;
  name: string;
  type: 'generic' | 'feishu' | 'slack' | 'discord' | 'telegram';
  enabled: boolean;
  events: string[];
  maskedUrl: string;
  urlHost: string;
  hasToken: boolean;
  chatId?: string;
  template?: string;
  createdAt: number;
  updatedAt: number;
  lastTestAt?: number;
  lastResult?: string;
}

export interface AlertChannelPayload {
  name?: string;
  type?: string;
  url?: string;
  token?: string;
  clearToken?: boolean;
  chatId?: string;
  template?: string;
  enabled?: boolean;
  events?: string[];
}

export interface AlertRoutesResponse {
  events: string[];
  routes: Record<string, string[]>;
}

export interface AlertChannelTestResult {
  sent: boolean;
  attempts: number;
  status?: number;
  result: string;
}

export interface AlertChannelsResponse {
  channels: AlertChannelViewLike[];
  events: string[];
  types: string[];
  limit: number;
}

export const alertChannelsApi = {
  list: (): Promise<AlertChannelsResponse> => api('/api/alert-channels'),
  create: async (payload: AlertChannelPayload): Promise<AlertChannelViewLike> =>
    (await api<{ channel: AlertChannelViewLike }>('/api/alert-channels', 'POST', payload)).channel,
  update: async (id: string, payload: Partial<AlertChannelPayload>): Promise<AlertChannelViewLike> =>
    (await api<{ channel: AlertChannelViewLike }>(`/api/alert-channels/${encodeURIComponent(id)}`, 'PUT', payload)).channel,
  remove: (id: string): Promise<{ ok: boolean }> => api(`/api/alert-channels/${encodeURIComponent(id)}`, 'DELETE'),
  test: (id: string): Promise<AlertChannelTestResult> =>
    api(`/api/alert-channels/${encodeURIComponent(id)}/test`, 'POST', {}),
  getRoutes: (): Promise<AlertRoutesResponse> => api('/api/alert-routes'),
  saveRoutes: (routes: Record<string, string[]>): Promise<AlertRoutesResponse> =>
    api('/api/alert-routes', 'PUT', { routes }),
};
