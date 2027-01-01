import { probeHostStatus, probeHostStatusBatch } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import type { CloudHost, HostReachabilityState, HostStatusResult, HostStatusScope } from '../../../../src/shared/host-contracts';
import { HOST_STATUS_BATCH_MAX } from '../../../../src/shared/host-status-limits';

export const HOST_STATUS_TTL_MS = 60_000;
export const HOST_STATUS_POLL_MS = 30_000;
/** 连续失败时的最大退避间隔。 */
export const HOST_STATUS_MAX_BACKOFF_MS = 5 * 60_000;

type HostStatusViewState = 'checking' | HostReachabilityState;

export interface HostStatusEntry {
  signature: string;
  state: HostStatusViewState;
  checkedAt?: number;
  latencyMs?: number;
  scope?: HostStatusScope;
  detail?: string;
}

export interface HostStatusTimer {
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

const defaultTimer: HostStatusTimer = {
  set: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** 下一次轮询延迟：正常为 HOST_STATUS_POLL_MS，连续失败指数退避（上限 5 分钟），两者都带 ±20% 抖动。 */
export function hostStatusPollDelay(failures: number, random: () => number = Math.random): number {
  const base = failures > 0
    ? Math.min(HOST_STATUS_MAX_BACKOFF_MS, HOST_STATUS_POLL_MS * 2 ** Math.min(failures, 4))
    : HOST_STATUS_POLL_MS;
  // ±20% 抖动：random 0..1 映射到 0.8..1.2。
  return Math.max(1_000, Math.round(base * (0.8 + Math.min(1, Math.max(0, random())) * 0.4)));
}

export function hostStatusSignature(host: CloudHost): string {
  return host.jump
    ? `gateway:${host.jump.host}:${host.jump.port}`
    : `target:${host.host}:${host.port}`;
}

export function hostStatusLabel(entry?: HostStatusEntry): string {
  if (!entry || entry.state === 'checking') return bilingual('检测中', "Checking");
  if (entry.state === 'unknown') return bilingual('未知', "Unknown");
  const online = entry.state === 'online';
  if (entry.scope === 'gateway') return online ? bilingual('入口可达', "Entry reachable") : bilingual('入口离线', "Entry offline");
  if (entry.scope === 'mesh') return online ? bilingual('节点可达', "Node reachable") : bilingual('节点离线', "Node offline");
  return online ? bilingual('在线', "Online") : bilingual('离线', "Offline");
}

export function hostStatusDescription(entry?: HostStatusEntry): string {
  if (!entry || entry.state === 'checking') return bilingual('正在检测 TCP 端口连通性…', "Checking TCP port reachability…");
  const checkedAt = entry.checkedAt
    ? ` · ${new Date(entry.checkedAt).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
    : '';
  if (entry.state === 'unknown') {
    return bilingual(`无法判断在线状态${entry.detail ? `：${entry.detail}` : ''}${checkedAt}`, `Unable to determine online status${entry.detail ? `: ${entry.detail}` : ''}${checkedAt}`);
  }
  const target = entry.scope === 'gateway' ? bilingual('第一跳公网入口', "First-hop public entry")
    : entry.scope === 'mesh' ? bilingual('Mesh 节点', "Mesh node") : bilingual('目标主机', "Target host");
  const reachable = entry.state === 'online' ? bilingual('可连接', "reachable") : bilingual('不可连接', "unreachable");
  const latency = entry.latencyMs === undefined ? '' : ` · ${Math.round(entry.latencyMs)} ms`;
  const detail = entry.detail ? ` · ${entry.detail}` : '';
  return bilingual(`${target} TCP 端口${reachable}${latency}${detail}${checkedAt}（仅检测端口，不验证 SSH 登录）`, `${target} TCP port ${reachable}${latency}${detail}${checkedAt} (port probe only; SSH login is not verified)`);
}

export interface HostStatusDependencies {
  root: HTMLElement;
  hosts(): CloudHost[];
  authenticated(): boolean;
  isHome(): boolean;
  onEntry(hostId: string): void;
  onAlert(host: CloudHost, signature: string, state: 'online' | 'offline' | 'unknown', scope?: HostStatusScope, detail?: string): void;
  /** 可注入项：测试替身与自定义可视集合；生产环境使用 DOM 视口与真实计时器。 */
  documentHidden?(): boolean;
  now?(): number;
  random?(): number;
  /** 返回当前可见/当前页主机 ID；缺省按 #host-list 视口内的 .host-row 计算。 */
  visibleHostIds?(): string[];
  probeBatch?(ids: string[]): Promise<Record<string, HostStatusResult>>;
  probeSingle?(id: string): Promise<HostStatusResult>;
  timer?: HostStatusTimer;
}

interface HostStatusCandidate {
  hostId: string;
  signature: string;
}

/**
 * 主机列表可见性驱动的 TCP 状态探测控制器：
 * - 只探测当前可见/当前页主机，按批合并为一次 POST /api/hosts/status（超过上限自动分批）；
 * - 单一抖动定时器负责周期刷新，失败指数退避；页面隐藏、离开首页或未认证时暂停并停止计时；
 * - 旧服务端不支持批量端点（404/405）时回退逐台探测并限制并发。
 */
export class HostStatusController {
  private readonly entries = new Map<string, HostStatusEntry>();
  private readonly deps: HostStatusDependencies;
  private readonly timerImpl: HostStatusTimer;
  private timer: unknown;
  private scrollFrame = 0;
  private inFlight = false;
  private consecutiveFailures = 0;
  private generation = 0;

  constructor(deps: HostStatusDependencies) {
    this.deps = deps;
    this.timerImpl = deps.timer ?? defaultTimer;
  }

  entryFor(host: CloudHost): HostStatusEntry | undefined {
    const entry = this.entries.get(host.id);
    return entry?.signature === hostStatusSignature(host) ? entry : undefined;
  }

  prune(hostIds: Set<string>): void {
    for (const id of this.entries.keys()) if (!hostIds.has(id)) this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
    this.generation++;
    this.inFlight = false;
    this.consecutiveFailures = 0;
    this.clearTimer();
  }

  /** 暂停周期轮询（离开首页时调用）；showHome/refresh 会重新启动。 */
  pause(): void {
    this.clearTimer();
  }

  scheduleRefresh(): void {
    if (this.scrollFrame) return;
    this.scrollFrame = requestAnimationFrame(() => {
      this.scrollFrame = 0;
      void this.refresh();
    });
  }

  /**
   * 执行一次刷新周期：可见主机按 TTL/签名筛选后批量探测，结果写回 entry 并通知 UI。
   * 页面隐藏、离开首页或未认证时清除定时器并暂停轮询。
   */
  async refresh(force = false): Promise<void> {
    if (!this.deps.authenticated() || !this.deps.isHome() || this.documentHidden()) {
      this.clearTimer();
      return;
    }
    if (this.inFlight) return;
    const candidates = this.collectCandidates(force);
    if (candidates.length === 0) {
      this.scheduleNext();
      return;
    }
    this.inFlight = true;
    this.clearTimer();
    const generation = this.generation;
    let failed = false;
    try {
      failed = await this.probeCandidates(candidates, generation);
    } finally {
      if (generation === this.generation) {
        this.inFlight = false;
        this.consecutiveFailures = failed ? this.consecutiveFailures + 1 : 0;
        this.scheduleNext();
      }
    }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private documentHidden(): boolean {
    if (this.deps.documentHidden) return this.deps.documentHidden();
    return typeof document !== 'undefined' && document.hidden;
  }

  /** 默认可见集合：当前 #host-list 视口（含 80px 预取边距）内的主机行；无分页时即当前页。 */
  private collectVisibleHostIds(): string[] {
    const list = this.deps.root.querySelector<HTMLElement>('#host-list');
    if (!list) return [];
    const bounds = list.getBoundingClientRect();
    if (!(bounds.width > 0 && bounds.height > 0)) return [];
    const visible: string[] = [];
    const margin = 80;
    for (const row of list.querySelectorAll<HTMLElement>('.host-row[data-host-id]')) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom < bounds.top - margin || rect.top > bounds.bottom + margin) continue;
      const id = row.dataset.hostId;
      if (id) visible.push(id);
    }
    return visible;
  }

  private collectCandidates(force: boolean): HostStatusCandidate[] {
    const hosts = new Map(this.deps.hosts().map((host) => [host.id, host]));
    const visibleIds = this.deps.visibleHostIds ? this.deps.visibleHostIds() : this.collectVisibleHostIds();
    const now = this.now();
    const candidates: HostStatusCandidate[] = [];
    const seen = new Set<string>();
    for (const hostId of visibleIds) {
      if (seen.has(hostId)) continue;
      const host = hosts.get(hostId);
      if (!host) continue;
      seen.add(hostId);
      const signature = hostStatusSignature(host);
      const entry = this.entries.get(hostId);
      if (!force && entry?.signature === signature && entry.state !== 'checking'
        && entry.checkedAt !== undefined && now - entry.checkedAt < HOST_STATUS_TTL_MS) continue;
      candidates.push({ hostId, signature });
      if (!entry || entry.signature !== signature) {
        this.entries.set(hostId, { signature, state: 'checking' });
        this.deps.onEntry(hostId);
      }
    }
    return candidates;
  }

  private async probeCandidates(candidates: HostStatusCandidate[], generation: number): Promise<boolean> {
    let failed = false;
    for (let offset = 0; offset < candidates.length; offset += HOST_STATUS_BATCH_MAX) {
      if (generation !== this.generation || !this.deps.authenticated()) return failed;
      const chunk = candidates.slice(offset, offset + HOST_STATUS_BATCH_MAX);
      const ids = chunk.map((candidate) => candidate.hostId);
      let results: Record<string, HostStatusResult> = {};
      let failure: unknown;
      try {
        results = await this.probeBatch(ids);
      } catch (error) {
        const status = (error as { status?: unknown } | null)?.status;
        if (status === 404 || status === 405) {
          // 旧服务端不支持批量端点：退回逐台单主机探测（串行，避免放大探测）。
          for (const candidate of chunk) {
            if (generation !== this.generation) return failed;
            try { results[candidate.hostId] = await this.probeSingle(candidate.hostId); } catch { /* 单台失败按缺失结果处理 */ }
          }
        } else {
          failure = error;
          failed = true;
        }
      }
      if (generation !== this.generation || !this.deps.authenticated()) return failed;
      for (const candidate of chunk) {
        const result = results[candidate.hostId] ?? results[candidate.hostId.toLowerCase()];
        this.applyResult(candidate, result, failure);
      }
    }
    return failed;
  }

  private probeBatch(ids: string[]): Promise<Record<string, HostStatusResult>> {
    return this.deps.probeBatch ? this.deps.probeBatch(ids) : probeHostStatusBatch(ids);
  }

  private probeSingle(id: string): Promise<HostStatusResult> {
    return this.deps.probeSingle ? this.deps.probeSingle(id) : probeHostStatus(id);
  }

  private applyResult(candidate: HostStatusCandidate, result?: HostStatusResult, error?: unknown): void {
    if (!this.deps.authenticated()) return;
    const current = this.deps.hosts().find((item) => item.id === candidate.hostId);
    if (!current || hostStatusSignature(current) !== candidate.signature) return;
    const entry: HostStatusEntry = result ? {
      signature: candidate.signature, state: result.status, checkedAt: result.checkedAt,
      latencyMs: result.latencyMs, scope: result.scope, detail: result.detail,
    } : {
      signature: candidate.signature, state: 'unknown', checkedAt: this.now(),
      detail: error instanceof Error && error.message ? error.message : bilingual('在线状态检测暂不可用。', "Online status checks are temporarily unavailable."),
    };
    this.entries.set(candidate.hostId, entry);
    this.deps.onEntry(candidate.hostId);
    this.deps.onAlert(current, candidate.signature, entry.state as 'online' | 'offline' | 'unknown',
      result?.scope, result?.detail);
  }

  private scheduleNext(): void {
    this.clearTimer();
    if (!this.deps.authenticated() || !this.deps.isHome() || this.documentHidden()) return;
    const delay = hostStatusPollDelay(
      this.consecutiveFailures,
      this.deps.random ? this.deps.random : Math.random,
    );
    this.timer = this.timerImpl.set(() => {
      this.timer = undefined;
      void this.refresh();
    }, delay);
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    this.timerImpl.clear(this.timer);
    this.timer = undefined;
  }
}
