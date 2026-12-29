import type { Env } from '../types.ts';
import type { HostHealthAlert, HostHealthSample } from './host-health.ts';
import type { HostStatusResult } from '../shared/host-contracts.ts';
import { hostProbeTarget, probeHostTarget, type HostProbeTarget } from '../backend/host-status.ts';
import { decryptHost } from '../accounts/crypto.ts';
import type { HostPayload } from '../accounts/host-payload.ts';
import { logObservabilityEvent } from '../observability/log.ts';
import { hostHealthConfigFromEnv, type HostHealthConfig } from './host-health-config.ts';
import {
  cleanupHostHealth, ingestHealthSamplesDirect, readHostHealthMeta, writeHostHealthMeta,
} from './host-health-store.ts';
import {
  sendHostHealthWebhook, type HostHealthWebhookResult,
} from './host-health-webhook.ts';
import type { HostHealthIngestResponse } from './host-health-do.ts';

/**
 * 主机健康 Cron（每 5 分钟触发一次，由 HOST_HEALTH_ENABLED 开关控制）：
 * 1. 按时间槽轮转选择最多 HOST_HEALTH_MAX_PROBES 台主机，复用 N-1 hostProbeTarget/probeHostTarget 做 TCP 探测；
 * 2. 采样送入 HostHealthDO 聚合（未绑定 DO 时直接批量落 D1）；
 * 3. 阈值告警经 Webhook 通知（仅含 hostHash 与计数）；
 * 4. 每 24 小时执行一次有界保留期清理。
 * 不逐秒采样、不在请求路径写 D1；单台主机解密/探测失败不影响其他主机。
 */

export interface HostHealthCronOptions {
  now?: number;
  probe?: (target: HostProbeTarget, timeoutMs: number) => Promise<HostStatusResult>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface HostHealthCronResult {
  enabled: boolean;
  selected: number;
  probed: number;
  samples: number;
  alerts: HostHealthAlert[];
  webhook?: HostHealthWebhookResult;
  cleanup?: { daily: number; events: number; state: number };
  flushed?: boolean;
  errors: number;
}

interface HostSelectionRow {
  id: string;
  account_id: string;
  updated_at: number;
}

const CRON_SLOT_MS = 5 * 60_000;
const CLEANUP_INTERVAL_MS = 24 * 60 * 60_000;
const PROBE_CONCURRENCY = 4;
const CLEANUP_META_KEY = 'last_cleanup_at';

/** 按 5 分钟时间槽轮转选择主机：每次最多 maxProbes 台，槽位递增覆盖全部主机。 */
export function selectHostsForSlot<T extends { id: string }>(
  hosts: readonly T[], now: number, maxProbes: number,
): T[] {
  const total = hosts.length;
  if (!total || maxProbes < 1) return [];
  const count = Math.min(Math.max(1, Math.floor(maxProbes)), total);
  const slot = Math.floor(now / CRON_SLOT_MS);
  const offset = ((slot * count) % total + total) % total;
  const selected: T[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < count; index++) {
    const host = hosts[(offset + index) % total];
    if (!host || seen.has(host.id)) continue;
    seen.add(host.id);
    selected.push(host);
  }
  return selected;
}

async function probeHost(
  env: Env, row: HostSelectionRow, timeoutMs: number, probe: HostHealthCronOptions['probe'],
): Promise<HostHealthSample | null> {
  try {
    const payloadRow = await env.DB.prepare(
      'SELECT encrypted_payload FROM hosts WHERE id = ? AND account_id = ?',
    ).bind(row.id, row.account_id).first<{ encrypted_payload: string }>();
    if (!payloadRow) return null;
    const payload = await decryptHost<HostPayload>(payloadRow.encrypted_payload, env, row.account_id, row.id);
    const target = hostProbeTarget(payload);
    const result = probe
      ? await probe(target, timeoutMs)
      : await probeHostTarget(env, target, timeoutMs);
    return {
      hostId: row.id,
      accountId: row.account_id,
      sampledAt: result.checkedAt || Date.now(),
      status: result.status,
      ...(result.latencyMs === undefined ? {} : { latencyMs: result.latencyMs }),
      ...(result.detail ? { detail: result.detail } : {}),
      ...(result.scope ? { scope: result.scope } : {}),
    };
  } catch {
    logObservabilityEvent({
      event: 'host_health.probe_failed', level: 'warn', stage: 'host_health',
      hostId: row.id, errorKind: 'probe', retryable: true,
    });
    return null;
  }
}

async function probeSelected(
  env: Env, selected: readonly HostSelectionRow[], config: HostHealthConfig,
  probe: HostHealthCronOptions['probe'],
): Promise<{ samples: HostHealthSample[]; errors: number }> {
  const samples: HostHealthSample[] = [];
  let errors = 0;
  for (let offset = 0; offset < selected.length; offset += PROBE_CONCURRENCY) {
    const chunk = selected.slice(offset, offset + PROBE_CONCURRENCY);
    const results = await Promise.all(chunk.map((row) => probeHost(env, row, config.probeTimeoutMs, probe)));
    for (const sample of results) {
      if (sample) samples.push(sample);
      else errors += 1;
    }
  }
  return { samples, errors };
}

async function deliverSamples(
  env: Env, samples: readonly HostHealthSample[], config: HostHealthConfig, now: number,
  options: HostHealthCronOptions,
): Promise<{ alerts: HostHealthAlert[]; flushed: boolean; errors: number }> {
  const groups = new Map<string, HostHealthSample[]>();
  for (const sample of samples) {
    const group = groups.get(sample.accountId) ?? [];
    group.push(sample);
    groups.set(sample.accountId, group);
  }
  const alerts: HostHealthAlert[] = [];
  let flushed = false;
  let errors = 0;
  const namespace = env.HOST_HEALTH;
  for (const group of groups.values()) {
    if (namespace) {
      try {
        const stub = namespace.get(namespace.idFromName('host-health'));
        const response = await stub.fetch(new Request('https://host-health.internal/ingest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            samples: group,
            alerts: config.alerts,
            flushIntervalMs: config.flushIntervalMs,
            now,
          }),
        }));
        if (!response.ok) throw new Error(`do_http_${response.status}`);
        const result = await response.json() as HostHealthIngestResponse;
        alerts.push(...(result.alerts ?? []));
        if (result.flushed) flushed = true;
        continue;
      } catch {
        errors += 1;
        logObservabilityEvent({
          event: 'host_health.do_failed', level: 'warn', stage: 'host_health',
          errorKind: 'do', errorCode: 'ingest_failed', retryable: true,
        });
        // DO 不可用时退回 cron 内直接批量落库，避免本轮采样与告警丢失。
      }
    }
    try {
      const direct = await ingestHealthSamplesDirect(env, group, now, config.alerts);
      alerts.push(...direct);
      flushed = true;
    } catch {
      errors += 1;
      logObservabilityEvent({
        event: 'host_health.store_failed', level: 'error', stage: 'host_health',
        errorKind: 'd1', errorCode: 'direct_failed', retryable: true,
      });
    }
  }
  return { alerts, flushed, errors };
}

async function maybeCleanup(
  env: Env, config: HostHealthConfig, now: number,
): Promise<{ daily: number; events: number; state: number } | undefined> {
  try {
    const last = Number(await readHostHealthMeta(env, CLEANUP_META_KEY));
    if (Number.isFinite(last) && last > 0 && now - last < CLEANUP_INTERVAL_MS) return undefined;
    const counts = await cleanupHostHealth(env, now, config.retentionDays);
    await writeHostHealthMeta(env, CLEANUP_META_KEY, String(now), now);
    return counts;
  } catch {
    logObservabilityEvent({
      event: 'host_health.cleanup_failed', level: 'warn', stage: 'host_health',
      errorKind: 'd1', errorCode: 'cleanup_failed', retryable: true,
    });
    return undefined;
  }
}

/** 执行一次主机健康巡检；HOST_HEALTH_ENABLED 缺省/非真值时直接返回且不访问 D1/网络。 */
export async function runHostHealthCron(
  env: Env, options: HostHealthCronOptions = {},
): Promise<HostHealthCronResult> {
  const config = hostHealthConfigFromEnv(env);
  if (!config.enabled) {
    return { enabled: false, selected: 0, probed: 0, samples: 0, alerts: [], errors: 0 };
  }
  const now = options.now ?? Date.now();
  let hosts: HostSelectionRow[] = [];
  try {
    hosts = (await env.DB.prepare(
      'SELECT id, account_id, updated_at FROM hosts ORDER BY account_id ASC, id ASC',
    ).all<HostSelectionRow>()).results;
  } catch {
    logObservabilityEvent({
      event: 'host_health.cron_failed', level: 'error', stage: 'host_health',
      errorKind: 'd1', errorCode: 'host_list_failed', retryable: true,
    });
  }
  const selected = selectHostsForSlot(hosts, now, config.maxProbes);
  const probed = await probeSelected(env, selected, config, options.probe);
  const delivered = await deliverSamples(env, probed.samples, config, now, options);
  let webhook: HostHealthWebhookResult | undefined;
  if (delivered.alerts.length) {
    webhook = await sendHostHealthWebhook(env, delivered.alerts, now, {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    });
  }
  const cleanup = await maybeCleanup(env, config, now);
  return {
    enabled: true,
    selected: selected.length,
    probed: probed.samples.length,
    samples: probed.samples.length,
    alerts: delivered.alerts,
    ...(webhook ? { webhook } : {}),
    ...(cleanup ? { cleanup } : {}),
    ...(delivered.flushed ? { flushed: true } : {}),
    errors: probed.errors + delivered.errors,
  };
}
