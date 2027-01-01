import type { Env } from '../types.ts';
import { APIError } from './http.ts';

export type AuthProviderName = 'cloudflare' | 'github' | 'oidc';

export function authProvider(env: Pick<Env, 'AUTH_PROVIDER'>): AuthProviderName {
  const provider = env.AUTH_PROVIDER || 'cloudflare';
  if (provider !== 'cloudflare' && provider !== 'github' && provider !== 'oidc') {
    throw new APIError('管理员尚未正确配置登录方式。', 503);
  }
  return provider;
}
