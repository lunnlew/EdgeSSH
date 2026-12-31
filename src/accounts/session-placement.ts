import type { Env } from '../types';
import type { HostLocation, SessionPlacement, SessionPlacementRegion } from '../shared/host-contracts';
import { decryptHost } from './crypto';

/** 与 Cloudflare Durable Object locationHint 当前支持值保持一致。 */
export const SESSION_PLACEMENT_REGIONS: readonly SessionPlacementRegion[] = [
  'wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me',
];

export const SESSION_PLACEMENT_VALUES: readonly SessionPlacement[] = ['auto', ...SESSION_PLACEMENT_REGIONS];

const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const MIDDLE_EAST = new Set(['AE', 'BH', 'IL', 'IQ', 'IR', 'JO', 'KW', 'LB', 'OM', 'PS', 'QA', 'SA', 'SY', 'TR', 'YE']);
const EAST_ASIA = new Set(['CN', 'HK', 'JP', 'KR', 'KP', 'MO', 'MN', 'TW']);
const SOUTHEAST_ASIA = new Set(['BN', 'ID', 'KH', 'LA', 'MM', 'MY', 'PH', 'SG', 'TH', 'TL', 'VN']);
const OCEANIA = new Set(['AU', 'NZ', 'PG', 'FJ', 'SB', 'VU', 'NC', 'WS', 'TO', 'KI', 'TV', 'NR', 'PW', 'MH', 'FM']);
/** 仅在请求来源缺少经纬度时使用的兜底国家/地区集合，只覆盖归属明确的区域。 */
const SOUTH_ASIA = new Set(['AF', 'BD', 'BT', 'IN', 'LK', 'MV', 'NP', 'PK']);
const SOUTH_AMERICA = new Set([
  'AR', 'BO', 'BR', 'CL', 'CO', 'EC', 'FK', 'GF', 'GY', 'PE', 'PY', 'SR', 'UY', 'VE',
]);
const WESTERN_EUROPE = new Set([
  'AD', 'AT', 'BE', 'CH', 'DE', 'DK', 'ES', 'FI', 'FR', 'GB', 'IE', 'IS', 'IT', 'LI', 'LU', 'MC', 'MT', 'NL', 'NO', 'PT', 'SE', 'SM', 'VA',
]);
const EASTERN_EUROPE = new Set([
  'AL', 'BA', 'BG', 'BY', 'CZ', 'EE', 'GR', 'HR', 'HU', 'LT', 'LV', 'MD', 'ME', 'MK', 'PL', 'RO', 'RS', 'SI', 'SK', 'UA', 'XK',
]);
const AFRICA = new Set([
  'AO', 'BF', 'BI', 'BJ', 'BW', 'CD', 'CF', 'CG', 'CI', 'CM', 'CV', 'DJ', 'DZ', 'EG', 'EH', 'ER', 'ET', 'GA', 'GH', 'GM',
  'GN', 'GQ', 'GW', 'KE', 'KM', 'LR', 'LS', 'LY', 'MA', 'MG', 'ML', 'MR', 'MU', 'MW', 'MZ', 'NA', 'NE', 'NG', 'RE', 'RW',
  'SC', 'SD', 'SH', 'SL', 'SN', 'SO', 'SS', 'ST', 'SZ', 'TD', 'TG', 'TN', 'TZ', 'UG', 'YT', 'ZA', 'ZM', 'ZW',
]);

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

function explicitSessionPlacement(placement: SessionPlacement | undefined): SessionPlacementRegion | undefined {
  return placement && placement !== 'auto' ? placement : undefined;
}

/** 显式偏好优先；auto 时按主机位置推导。hint 是 best effort，不保证实际机房。 */
export function sessionPlacementHint(placement: SessionPlacement | undefined,
  location: HostLocation | null | undefined): SessionPlacementRegion | undefined {
  return explicitSessionPlacement(placement) ?? regionForHostLocation(location);
}

/** 请求来源 GeoIP（Cloudflare `request.cf` 的 latitude/longitude/country）。 */
export interface RequestPlacementSource {
  latitude?: number | string | null;
  longitude?: number | string | null;
  country?: string | null;
}

function parseCoordinate(value: number | string | null | undefined, limit: number): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= limit ? value : undefined;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && Math.abs(parsed) <= limit ? parsed : undefined;
}

function regionForCountry(country: string): SessionPlacementRegion | undefined {
  if (MIDDLE_EAST.has(country)) return 'me';
  if (EAST_ASIA.has(country)) return 'apac-ne';
  if (SOUTHEAST_ASIA.has(country)) return 'apac-se';
  if (OCEANIA.has(country)) return 'oc';
  if (SOUTH_ASIA.has(country)) return 'apac';
  if (SOUTH_AMERICA.has(country)) return 'sam';
  if (WESTERN_EUROPE.has(country)) return 'weur';
  if (EASTERN_EUROPE.has(country)) return 'eeur';
  if (AFRICA.has(country)) return 'afr';
  return undefined;
}

/**
 * 将请求来源 GeoIP 映射到区域：优先使用经纬度；经纬度缺失时退化为国家/地区映射；
 * 两者都无法判断（例如美国东西部无法区分、TOR 出口或本地开发）时返回 undefined。
 */
export function regionForRequestGeo(source: RequestPlacementSource | null | undefined): SessionPlacementRegion | undefined {
  if (!source) return undefined;
  const country = typeof source.country === 'string' ? source.country.trim().toUpperCase() : '';
  const latitude = parseCoordinate(source.latitude, 90);
  const longitude = parseCoordinate(source.longitude, 180);
  if (latitude !== undefined && longitude !== undefined) {
    const region = regionForHostLocation({
      city: '', country: '', countryCode: /^[A-Z]{2}$/.test(country) ? country : '',
      latitude, longitude,
    });
    if (region) return region;
  }
  return /^[A-Z]{2}$/.test(country) ? regionForCountry(country) : undefined;
}

/**
 * 从请求提取 Cloudflare 边缘地理信息。`request.cf` 在非 Cloudflare 运行环境/本地开发可能不存在，
 * `latitude`/`longitude` 可能缺失或为字符串；任一可用字段都可作为 best-effort 来源。
 */
export function requestPlacementSource(request: Request): RequestPlacementSource | undefined {
  const cf = request.cf;
  if (!cf) return undefined;
  const source: RequestPlacementSource = {
    ...(typeof cf.latitude === 'string' || typeof cf.latitude === 'number' ? { latitude: cf.latitude } : {}),
    ...(typeof cf.longitude === 'string' || typeof cf.longitude === 'number' ? { longitude: cf.longitude } : {}),
    ...(typeof cf.country === 'string' ? { country: cf.country } : {}),
  };
  return Object.keys(source).length > 0 ? source : undefined;
}

export interface SessionPlacementFacts {
  sessionPlacement?: SessionPlacement;
  location?: HostLocation | null;
}

export interface SessionPlacementDecision {
  /** 目标主机自身。 */
  target?: SessionPlacementFacts | null;
  /** 跳板链的首跳（多跳链只看第一跳）。 */
  firstJump?: SessionPlacementFacts | null;
  /** locationHostId 指向的同账户主机（仅推导位置，不参与连接）。 */
  locationHost?: SessionPlacementFacts | null;
  /** 请求来源 GeoIP；无请求上下文或无可用字段时为 undefined。 */
  requestGeo?: RequestPlacementSource | null;
}

/**
 * 会话放置决策链（纯函数，按优先级从高到低取第一个可判定项）：
 * 目标显式机房 → 首跳显式机房 → 首跳定位 → 目标定位 → 位置参考主机 → 请求来源 GeoIP。
 * 目标与首跳的 `auto` 不覆盖后续来源；全部缺失时返回 undefined，由调用方沿用 Cloudflare 默认放置。
 */
export function resolveSessionPlacement(decision: SessionPlacementDecision): SessionPlacementRegion | undefined {
  const { target, firstJump, locationHost, requestGeo } = decision;
  return explicitSessionPlacement(target?.sessionPlacement)
    ?? explicitSessionPlacement(firstJump?.sessionPlacement)
    ?? regionForHostLocation(firstJump?.location)
    ?? regionForHostLocation(target?.location)
    ?? explicitSessionPlacement(locationHost?.sessionPlacement)
    ?? regionForHostLocation(locationHost?.location)
    ?? regionForRequestGeo(requestGeo);
}

interface HostPlacementRow { encrypted_payload: string; updated_at: number }
interface HostPlacementRowPayload { encrypted_payload: string }
interface JumpPlacementPayload {
  hostId?: string;
  sessionPlacement?: SessionPlacement;
  location?: HostLocation | null;
  jump?: JumpPlacementPayload;
}
type HostSessionPayload = Record<string, unknown> & {
  sessionPlacement?: SessionPlacement;
  location?: HostLocation | null;
  locationHostId?: string;
  jump?: JumpPlacementPayload;
};

export interface HostSessionContext {
  placementHint?: SessionPlacementRegion;
  payload: HostSessionPayload;
  updatedAt: number;
}

function placementFacts(payload: { sessionPlacement?: SessionPlacement; location?: HostLocation | null } | null): SessionPlacementFacts {
  return {
    ...(payload?.sessionPlacement ? { sessionPlacement: payload.sessionPlacement } : {}),
    ...(payload?.location ? { location: payload.location } : {}),
  };
}

/** 按同账户读取被引用主机（跳板首跳/位置参考主机）的放置相关字段；失败、跨账户或无效 ID 返回 null。 */
async function readReferencedPlacement(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>,
  accountId: string, hostId: string, currentHostId: string,
): Promise<SessionPlacementFacts | null> {
  if (!HOST_ID_PATTERN.test(hostId)) return null;
  const normalized = hostId.toLowerCase();
  if (normalized === currentHostId.toLowerCase()) return null;
  try {
    const row = await env.DB.prepare('SELECT encrypted_payload FROM hosts WHERE id = ? AND account_id = ?')
      .bind(normalized, accountId).first<HostPlacementRowPayload>();
    if (!row) return null;
    const payload = await decryptHost<HostSessionPayload>(row.encrypted_payload, env, accountId, normalized);
    const facts = placementFacts(payload);
    return Object.keys(facts).length > 0 ? facts : null;
  } catch {
    return null;
  }
}

/**
 * 读取当前账户的主机并返回会话机房提示与完整载荷（用于 CLI 令牌绑定目标）。
 * 未知主机返回 null；旧数据缺少位置/偏好时 placementHint 为 undefined，由调用方沿用默认放置。
 * 跳板链只读取首跳的放置信息（载荷内字段或同账户 hostId 引用），locationHostId 仅读取一跳且忽略无效引用。
 */
export async function hostSessionContext(
  env: Pick<Env, 'DB' | 'ENCRYPTION_KEY' | 'ENCRYPTION_KEYS'>,
  accountId: string, hostId: string, requestGeo?: RequestPlacementSource | null,
): Promise<HostSessionContext | null> {
  const row = await env.DB.prepare('SELECT encrypted_payload, updated_at FROM hosts WHERE id = ? AND account_id = ?')
    .bind(hostId, accountId).first<HostPlacementRow>();
  if (!row) return null;
  const payload = await decryptHost<HostSessionPayload>(row.encrypted_payload, env, accountId, hostId);

  const target = placementFacts(payload);
  const jump = payload.jump;
  let firstJump: SessionPlacementFacts | null = null;
  if (jump) {
    const referenced = typeof jump.hostId === 'string'
      ? await readReferencedPlacement(env, accountId, jump.hostId, hostId)
      : null;
    const jumpPlacement = explicitSessionPlacement(jump.sessionPlacement) ?? referenced?.sessionPlacement;
    const jumpLocation = jump.location ?? referenced?.location;
    firstJump = {
      ...(jumpPlacement ? { sessionPlacement: jumpPlacement } : {}),
      ...(jumpLocation ? { location: jumpLocation } : {}),
    };
  }

  let locationHost: SessionPlacementFacts | null = null;
  if (typeof payload.locationHostId === 'string') {
    locationHost = await readReferencedPlacement(env, accountId, payload.locationHostId, hostId);
  }

  const placementHint = resolveSessionPlacement({ target, firstJump, locationHost, requestGeo });
  return {
    placementHint,
    payload,
    updatedAt: row.updated_at,
  };
}
