import type { Env } from '../types.ts';
import {
  clampRetentionDays, DEFAULT_HOST_HEALTH_ALERT_CONFIG, type HostHealthAlertConfig,
} from './host-health.ts';

export interface HostHealthConfig {
  enabled: boolean;
  maxProbes: number;
  probeTimeoutMs: number;
  flushIntervalMs: number;
  retentionDays: number;
  alerts: HostHealthAlertConfig;
}

export function boolEnv(value: string | undefined, fallback = false): boolean {
  const raw = value?.trim().toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'on', 'yes'].includes(raw)) return true;
  if (['0', 'false', 'off', 'no'].includes(raw)) return false;
  return fallback;
}

export function intEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  const raw = value?.trim();
  if (!raw || !/^-?\d+$/.test(raw)) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function hostHealthConfigFromEnv(env: Partial<Env>): HostHealthConfig {
  const rateWindow = intEnv(env.HOST_HEALTH_RATE_WINDOW, DEFAULT_HOST_HEALTH_ALERT_CONFIG.rateWindow, 2, 100);
  return {
    enabled: boolEnv(env.HOST_HEALTH_ENABLED, false),
    maxProbes: intEnv(env.HOST_HEALTH_MAX_PROBES, 8, 1, 20),
    probeTimeoutMs: intEnv(env.HOST_HEALTH_PROBE_TIMEOUT_MS, 4000, 500, 10_000),
    flushIntervalMs: intEnv(env.HOST_HEALTH_FLUSH_INTERVAL_MINUTES, 60, 5, 1440) * 60_000,
    retentionDays: clampRetentionDays(intEnv(env.HOST_HEALTH_RETENTION_DAYS, 90, 30, 90)),
    alerts: {
      offlineThreshold: intEnv(env.HOST_HEALTH_OFFLINE_THRESHOLD, DEFAULT_HOST_HEALTH_ALERT_CONFIG.offlineThreshold, 1, 20),
      onlineRateThreshold: intEnv(env.HOST_HEALTH_ONLINE_RATE_THRESHOLD, DEFAULT_HOST_HEALTH_ALERT_CONFIG.onlineRateThreshold, 1, 100),
      rateWindow,
      rateMinSamples: intEnv(env.HOST_HEALTH_RATE_MIN_SAMPLES, DEFAULT_HOST_HEALTH_ALERT_CONFIG.rateMinSamples, 2, rateWindow),
      cooldownMs: intEnv(env.HOST_HEALTH_ALERT_COOLDOWN_MINUTES, 30, 0, 24 * 60) * 60_000,
    },
  };
}
