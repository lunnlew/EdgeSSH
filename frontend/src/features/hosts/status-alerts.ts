import type { HostReachabilityState, HostStatusScope } from '../../../../src/shared/host-contracts';
import { bilingual } from '../../shared/i18n.ts';

// 离线提醒偏好只存当前浏览器；检测复用首页现有按需 TCP 探测，不新增 Cron、DO alarm 或 D1 写入。
export const STATUS_ALERTS_STORAGE_KEY = 'workers-webssh.statusAlerts';
export const STATUS_ALERT_THRESHOLD = 2;

export interface StatusAlertStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface StatusAlertObservation {
  hostId: string;
  hostName: string;
  state: HostReachabilityState;
  scope?: HostStatusScope;
  detail?: string;
  signature?: string;
}

export interface StatusAlertEvent {
  type: 'offline' | 'recovered';
  hostId: string;
  hostName: string;
  scope?: HostStatusScope;
  detail?: string;
}

interface AlertRecord {
  failures: number;
  alerted: boolean;
  signature?: string;
}

function defaultStorage(): StatusAlertStorage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

export function loadStatusAlertsEnabled(storage: StatusAlertStorage | null = defaultStorage()): boolean {
  if (!storage) return false;
  try { return storage.getItem(STATUS_ALERTS_STORAGE_KEY) === 'true'; } catch { return false; }
}

export function saveStatusAlertsEnabled(enabled: boolean, storage: StatusAlertStorage | null = defaultStorage()): void {
  if (!storage) return;
  try { storage.setItem(STATUS_ALERTS_STORAGE_KEY, enabled ? 'true' : 'false'); }
  catch { /* 浏览器禁用存储时仍保留当前页面内存状态。 */ }
}

export class HostStatusAlertTracker {
  private readonly records = new Map<string, AlertRecord>();
  readonly threshold: number;

  constructor(threshold = STATUS_ALERT_THRESHOLD) {
    if (!Number.isInteger(threshold) || threshold < 1) throw new Error(bilingual('提醒阈值必须为正整数。', "The alert threshold must be a positive integer."));
    this.threshold = threshold;
  }

  observe(observation: StatusAlertObservation): StatusAlertEvent | null {
    const previous = this.records.get(observation.hostId);
    const signatureChanged = previous?.signature !== undefined && observation.signature !== undefined
      && previous.signature !== observation.signature;
    const record: AlertRecord = signatureChanged || !previous
      ? { failures: 0, alerted: false, ...(observation.signature ? { signature: observation.signature } : {}) }
      : { ...previous, ...(observation.signature ? { signature: observation.signature } : {}) };
    if (observation.state === 'unknown') {
      record.failures = 0;
      this.records.set(observation.hostId, record);
      return null;
    }
    if (observation.state === 'online') {
      const recovered = record.alerted;
      record.failures = 0;
      record.alerted = false;
      this.records.set(observation.hostId, record);
      if (!recovered) return null;
      return {
        type: 'recovered', hostId: observation.hostId, hostName: observation.hostName,
        ...(observation.scope ? { scope: observation.scope } : {}),
        ...(observation.detail ? { detail: observation.detail } : {}),
      };
    }
    record.failures += 1;
    if (!record.alerted && record.failures >= this.threshold) {
      record.alerted = true;
      this.records.set(observation.hostId, record);
      return {
        type: 'offline', hostId: observation.hostId, hostName: observation.hostName,
        ...(observation.scope ? { scope: observation.scope } : {}),
        ...(observation.detail ? { detail: observation.detail } : {}),
      };
    }
    this.records.set(observation.hostId, record);
    return null;
  }

  prune(validIds: Iterable<string>): void {
    const valid = new Set(validIds);
    for (const id of this.records.keys()) if (!valid.has(id)) this.records.delete(id);
  }

  reset(): void {
    this.records.clear();
  }
}

export function statusAlertNotification(event: StatusAlertEvent): { title: string; body: string; tag: string } {
  const gateway = event.scope === 'gateway';
  const mesh = event.scope === 'mesh';
  const title = event.type === 'offline'
    ? (gateway ? bilingual('EdgeSSH · 入口离线', "EdgeSSH · Entry offline") : mesh ? bilingual('EdgeSSH · 节点离线', "EdgeSSH · Node offline") : bilingual('EdgeSSH · 主机离线', "EdgeSSH · Host offline"))
    : (gateway ? bilingual('EdgeSSH · 入口恢复', "EdgeSSH · Entry recovered") : mesh ? bilingual('EdgeSSH · 节点恢复', "EdgeSSH · Node recovered") : bilingual('EdgeSSH · 主机恢复', "EdgeSSH · Host recovered"));
  return {
    title,
    body: `${event.hostName}${event.detail ? bilingual(`：${event.detail}`, `: ${event.detail}`) : ''}`,
    tag: `edgessh-host-${event.hostId}`,
  };
}
