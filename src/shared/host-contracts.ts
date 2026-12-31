/**
 * Wire contracts shared by the Worker API and browser/CLI clients.
 * Keep this module type-only: it is bundled into both Workers and Vite builds.
 */

export interface HostLocation {
  ip?: string;
  city: string;
  region?: string;
  country: string;
  countryCode: string;
  latitude: number;
  longitude: number;
}

export interface HostSystemInfo {
  family: 'linux' | 'darwin' | 'freebsd' | 'windows' | 'unknown';
  distribution: string;
  name: string;
  version: string;
  architecture: string;
}

/** Cloudflare Durable Object 的粗粒度位置提示。 */
export type SessionPlacementRegion =
  | 'wnam'
  | 'enam'
  | 'sam'
  | 'weur'
  | 'eeur'
  | 'apac'
  | 'apac-ne'
  | 'apac-se'
  | 'oc'
  | 'afr'
  | 'me';

/** auto 按主机定位推导，其余值只影响新会话的首次 Durable Object 创建位置。 */
export type SessionPlacement = 'auto' | SessionPlacementRegion;

export interface CloudHostJump {
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  keychainId?: string;
  certificate?: string;
  fingerprint: string;
  hostCaKey?: string;
  hasCredential: boolean;
  jump?: CloudHostJump;
}

export interface CloudHost {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  keychainId?: string;
  certificate?: string;
  initialCommand: string;
  termType: string;
  encoding: string;
  fingerprint: string;
  hostCaKey?: string;
  hostPublicKey?: string;
  location: HostLocation | null;
  sessionPlacement: SessionPlacement;
  /** 可选：同账户另一台主机 ID，仅用于会话放置位置推导，不参与 SSH 连接。 */
  locationHostId?: string;
  system: HostSystemInfo | null;
  /** 运维标签（runbook 条件匹配用，如 prod / web / db）。 */
  tags?: string[];
  hasCredential: boolean;
  jump?: CloudHostJump;
  updatedAt: number;
}

export type HostReachabilityState = 'online' | 'offline' | 'unknown';
export type HostStatusScope = 'target' | 'gateway' | 'mesh';

/** 主机端口探测结果；gateway 只代表第一跳公网入口，mesh 表示节点地址。 */
export interface HostStatusResult {
  status: HostReachabilityState;
  scope: HostStatusScope;
  host: string;
  port: number;
  checkedAt: number;
  latencyMs?: number;
  detail?: string;
}

export type HostHealthRange = '24h' | '7d' | '30d' | '90d';

export interface HostHealthDailyPoint {
  day: string;
  samples: number;
  onlineSamples: number;
  offlineSamples: number;
  unknownSamples: number;
  onlineRate: number | null;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  offlineEvents: number;
  offlineDurationMs: number;
}

export interface HostHealthWeeklyPoint extends Omit<HostHealthDailyPoint, 'day'> {
  weekStart: string;
  weekEnd: string;
}

export interface HostHealthEventPoint {
  id: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  ongoing: boolean;
  samples: number;
  detail?: string;
  scope?: HostStatusScope;
}

export interface HostHealthSummary {
  samples: number;
  onlineSamples: number;
  offlineSamples: number;
  unknownSamples: number;
  onlineRate: number | null;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  offlineEvents: number;
  offlineDurationMs: number;
  ongoingEvents: number;
}

export interface HostHealthHistory {
  hostId: string;
  range: HostHealthRange;
  from: number;
  to: number;
  retentionDays: number;
  summary: HostHealthSummary;
  daily: HostHealthDailyPoint[];
  weekly: HostHealthWeeklyPoint[];
  events: HostHealthEventPoint[];
}
