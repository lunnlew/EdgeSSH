import { probeHostStatus } from '../../shared/cloud-api';
import type { CloudHost, HostReachabilityState, HostStatusScope } from '../../../../src/shared/host-contracts';

export const HOST_STATUS_TTL_MS = 60_000;
export const HOST_STATUS_BACKGROUND_TTL_MS = 5 * 60_000;
export const HOST_STATUS_POLL_MS = 30_000;
const HOST_STATUS_CONCURRENCY = 4;

type HostStatusViewState = 'checking' | HostReachabilityState;

export interface HostStatusEntry {
  signature: string;
  state: HostStatusViewState;
  checkedAt?: number;
  latencyMs?: number;
  scope?: HostStatusScope;
  detail?: string;
}

interface HostStatusRequest {
  hostId: string;
  signature: string;
  priority: boolean;
}

export function hostStatusSignature(host: CloudHost): string {
  return host.jump
    ? `gateway:${host.jump.host}:${host.jump.port}`
    : `target:${host.host}:${host.port}`;
}

export function hostStatusLabel(entry?: HostStatusEntry): string {
  if (!entry || entry.state === 'checking') return '检测中';
  if (entry.state === 'unknown') return '未知';
  const online = entry.state === 'online';
  if (entry.scope === 'gateway') return online ? '入口可达' : '入口离线';
  if (entry.scope === 'mesh') return online ? '节点可达' : '节点离线';
  return online ? '在线' : '离线';
}

export function hostStatusDescription(entry?: HostStatusEntry): string {
  if (!entry || entry.state === 'checking') return '正在检测 TCP 端口连通性…';
  const checkedAt = entry.checkedAt
    ? ` · ${new Date(entry.checkedAt).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
    : '';
  if (entry.state === 'unknown') {
    return `无法判断在线状态${entry.detail ? `：${entry.detail}` : ''}${checkedAt}`;
  }
  const target = entry.scope === 'gateway' ? '第一跳公网入口'
    : entry.scope === 'mesh' ? 'Mesh 节点' : '目标主机';
  const latency = entry.latencyMs === undefined ? '' : ` · ${Math.round(entry.latencyMs)} ms`;
  const detail = entry.detail ? ` · ${entry.detail}` : '';
  return `${target} TCP 端口${entry.state === 'online' ? '可连接' : '不可连接'}${latency}${detail}${checkedAt}（仅检测端口，不验证 SSH 登录）`;
}

export interface HostStatusDependencies {
  root: HTMLElement;
  hosts(): CloudHost[];
  authenticated(): boolean;
  isHome(): boolean;
  onEntry(hostId: string): void;
  onAlert(host: CloudHost, signature: string, state: 'online' | 'offline' | 'unknown', scope?: HostStatusScope, detail?: string): void;
}

/** 主机列表可见性驱动的 TCP 状态探测队列，带缓存 TTL 与后台低优先级补全。 */
export class HostStatusController {
  private readonly entries = new Map<string, HostStatusEntry>();
  private readonly queue: HostStatusRequest[] = [];
  private readonly queued = new Set<string>();
  private active = 0;
  private scrollFrame = 0;

  constructor(private readonly deps: HostStatusDependencies) {}

  entryFor(host: CloudHost): HostStatusEntry | undefined {
    const entry = this.entries.get(host.id);
    return entry?.signature === hostStatusSignature(host) ? entry : undefined;
  }

  prune(hostIds: Set<string>): void {
    for (const id of this.entries.keys()) if (!hostIds.has(id)) this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
    this.queue.length = 0;
    this.queued.clear();
  }

  scheduleRefresh(): void {
    if (this.scrollFrame) return;
    this.scrollFrame = requestAnimationFrame(() => {
      this.scrollFrame = 0;
      this.refresh();
    });
  }

  refresh(force = false): void {
    if (!this.deps.authenticated() || !this.deps.isHome() || document.hidden) return;
    const list = this.deps.root.querySelector<HTMLElement>('#host-list');
    if (!list) return;
    const hosts = this.deps.hosts();
    const bounds = list.getBoundingClientRect();
    const visible = new Set<string>();
    if (bounds.width > 0 && bounds.height > 0) {
      const margin = 80;
      for (const row of list.querySelectorAll<HTMLElement>('.host-row[data-host-id]')) {
        const rect = row.getBoundingClientRect();
        if (rect.bottom < bounds.top - margin || rect.top > bounds.bottom + margin) continue;
        const host = hosts.find((item) => item.id === row.dataset.hostId);
        if (!host) continue;
        visible.add(host.id);
        this.requestHostStatus(host, force, HOST_STATUS_TTL_MS, true);
      }
    }
    // 地球标记展示全部主机；非当前可见行以更低优先级和更长 TTL 在后台补全。
    for (const host of hosts) {
      if (!visible.has(host.id)) this.requestHostStatus(host, force, HOST_STATUS_BACKGROUND_TTL_MS, false);
    }
  }

  private requestHostStatus(host: CloudHost, force = false, ttl = HOST_STATUS_TTL_MS, priority = false): void {
    if (!this.deps.authenticated()) return;
    const signature = hostStatusSignature(host);
    const entry = this.entries.get(host.id);
    const key = `${host.id}:${signature}`;
    if (!force && entry?.signature === signature) {
      if (entry.state === 'checking') {
        if (priority) this.prioritizeStatusRequest(key);
        return;
      }
      if (entry.checkedAt !== undefined && Date.now() - entry.checkedAt < ttl) return;
    }
    if (this.queued.has(key)) {
      if (priority) this.prioritizeStatusRequest(key);
      return;
    }
    this.queued.add(key);
    this.queueStatusRequest({ hostId: host.id, signature, priority }, priority);
    if (!entry || entry.signature !== signature) {
      this.entries.set(host.id, { signature, state: 'checking' });
      this.deps.onEntry(host.id);
    }
    this.pump();
  }

  private queueStatusRequest(request: HostStatusRequest, priority: boolean): void {
    if (!priority) {
      this.queue.push(request);
      return;
    }
    const firstBackground = this.queue.findIndex((item) => !item.priority);
    if (firstBackground === -1) this.queue.push(request);
    else this.queue.splice(firstBackground, 0, request);
  }

  private prioritizeStatusRequest(key: string): void {
    const index = this.queue.findIndex((item) => `${item.hostId}:${item.signature}` === key);
    if (index === -1) return;
    const [request] = this.queue.splice(index, 1);
    request.priority = true;
    this.queueStatusRequest(request, true);
  }

  private pump(): void {
    while (this.active < HOST_STATUS_CONCURRENCY && this.queue.length) {
      const request = this.queue.shift()!;
      const key = `${request.hostId}:${request.signature}`;
      const host = this.deps.hosts().find((item) => item.id === request.hostId);
      if (!this.deps.authenticated() || !host || hostStatusSignature(host) !== request.signature) {
        this.queued.delete(key);
        continue;
      }
      this.active++;
      void probeHostStatus(host.id)
        .then((result) => {
          if (!this.deps.authenticated()) return;
          const current = this.deps.hosts().find((item) => item.id === request.hostId);
          if (!current || hostStatusSignature(current) !== request.signature) return;
          this.entries.set(host.id, {
            signature: request.signature, state: result.status, checkedAt: result.checkedAt,
            latencyMs: result.latencyMs, scope: result.scope, detail: result.detail,
          });
          this.deps.onEntry(host.id);
          this.deps.onAlert(current, request.signature, result.status, result.scope, result.detail);
        })
        .catch((error) => {
          if (!this.deps.authenticated()) return;
          const current = this.deps.hosts().find((item) => item.id === request.hostId);
          if (!current || hostStatusSignature(current) !== request.signature) return;
          this.entries.set(host.id, {
            signature: request.signature, state: 'unknown', checkedAt: Date.now(),
            detail: error instanceof Error ? error.message : '在线状态检测暂不可用。',
          });
          this.deps.onEntry(host.id);
          this.deps.onAlert(current, request.signature, 'unknown');
        })
        .finally(() => {
          this.queued.delete(key);
          this.active--;
          this.pump();
        });
    }
  }
}
