import type { Env } from '../types';
import type { HostLocation, SessionPlacement, SessionPlacementRegion } from '../shared/host-contracts';
import { decryptHost } from './crypto';

/** 与 Cloudflare Durable Object locationHint 当前支持值保持一致。 */
export const SESSION_PLACEMENT_REGIONS: readonly SessionPlacementRegion[] = [
  'wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me',
];

export const SESSION_PLACEMENT_VALUES: readonly SessionPlacement[] = ['auto', ...SESSION_PLACEMENT_REGIONS];

const MIDDLE_EAST = new Set(['AE', 'BH', 'IL', 'IQ', 'IR', 'JO', 'KW', 'LB', 'OM', 'PS', 'QA', 'SA', 'SY', 'TR', 'YE']);
const EAST_ASIA = new Set(['CN', 'HK', 'JP', 'KR', 'KP', 'MO', 'MN', 'TW']);
const SOUTHEAST_ASIA = new Set(['BN', 'ID', 'KH', 'LA', 'MM', 'MY', 'PH', 'SG', 'TH', 'TL', 'VN']);
const OCEANIA = new Set(['AU', 'NZ', 'PG', 'FJ', 'SB', 'VU', 'NC', 'WS', 'TO', 'KI', 'TV', 'NR', 'PW', 'MH', 'FM']);

export function isSessionPlacement(value: unknown): value is SessionPlacement {
  return typeof value === 'string' && (SESSION_PLACEMENT_VALUES as readonly string[]).includes(value);
}

/** 根据已有 GeoIP 粗略映射到 Cloudflare 的机房区域；无法判断时返回 undefined。 */
export function regionForHostLocation(location: HostLocation | null | undefined): SessionPlacementRegion | undefined {
  if (!location || !Number.isFinite(location.latitude) || !Number.isFinite(location.longitude)) return undefined;
  const { latitude: lat, longitude: lon } = location;
  const country = typeof location.countryCode === 'string' ? location.countryCode.toUpperCase() : '';

  // 美洲横跨西经：南纬/低纬为南美，北美按落基山脉附近粗略分东西。
  if (lon < -30) return lat < 12 ? 'sam' : lon < -102 ? 'wnam' : 'enam';
  if (MIDDLE_EAST.has(country)) return 'me';
  if (country === 'RU') return lon < 60 ? 'eeur' : 'apac-ne';
  if (EAST_ASIA.has(country)) return 'apac-ne';
  if (SOUTHEAST_ASIA.has(country)) return 'apac-se';
  if (OCEANIA.has(country)) return 'oc';
  if (lat >= 34 && lon >= -25 && lon <= 60) return lon < 20 ? 'weur' : 'eeur';
  if (lat >= -40 && lat < 37 && lon >= -25 && lon <= 55) return 'afr';
  if (lat >= -50 && lat <= 56 && lon >= 55 && lon <= 180) return 'apac';
  return undefined;
}

/** 显式偏好优先；auto 时按主机位置推导。hint 是 best effort，不保证实际机房。 */
export function sessionPlacementHint(placement: SessionPlacement | undefined,
  location: HostLocation | null | undefined): SessionPlacementRegion | undefined {
  return placement && placement !== 'auto' ? placement : regionForHostLocation(location);
}

interface HostPlacementRow { encrypted_payload: string; updated_at: number }
type HostSessionPayload = Record<string, unknown> & {
  sessionPlacement?: SessionPlacement;
  location?: HostLocation | null;
};

export interface HostSessionContext {
  placementHint?: SessionPlacementRegion;
  payload: HostSessionPayload;
  updatedAt: number;
}

/**
 * 读取当前账户的主机并返回会话机房提示与完整载荷（用于 CLI 令牌绑定目标）。
 * 未知主机返回 null；旧数据缺少位置/偏好时 placementHint 为 undefined，由调用方沿用默认放置。
 */
export async function hostSessionContext(env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>,
  accountId: string, hostId: string): Promise<HostSessionContext | null> {
  const row = await env.DB.prepare('SELECT encrypted_payload, updated_at FROM hosts WHERE id = ? AND account_id = ?')
    .bind(hostId, accountId).first<HostPlacementRow>();
  if (!row) return null;
  const payload = await decryptHost<HostSessionPayload>(row.encrypted_payload, env, accountId, hostId);
  return {
    placementHint: sessionPlacementHint(payload.sessionPlacement, payload.location),
    payload,
    updatedAt: row.updated_at,
  };
}
