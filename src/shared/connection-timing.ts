/**
 * 连接阶段计时（S19）：纯数值、无敏感信息、仅使用 performance.now() 记点。
 * 共享给 Durable Object 连接流水线、SSH 会话与日志/WS ready 帧，不读写 D1/KV。
 */

export interface ConnectionTimings {
  dnsMs: number;
  tcpMs: number;
  kexMs: number;
  authMs: number;
  channelMs: number;
  totalMs: number;
}

export type ConnectionTimingPhase = 'dns' | 'tcp' | 'kex' | 'auth' | 'channel';

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(2_147_483_647, Math.round(value));
}

export class ConnectionTimingTracker {
  private readonly startedAt: number;
  private readonly phases: Record<ConnectionTimingPhase, number> = {
    dns: 0, tcp: 0, kex: 0, auth: 0, channel: 0,
  };

  constructor(startedAt = performance.now()) {
    this.startedAt = startedAt;
  }

  add(phase: ConnectionTimingPhase, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    this.phases[phase] += durationMs;
  }

  snapshot(now = performance.now()): ConnectionTimings {
    return {
      dnsMs: roundMs(this.phases.dns),
      tcpMs: roundMs(this.phases.tcp),
      kexMs: roundMs(this.phases.kex),
      authMs: roundMs(this.phases.auth),
      channelMs: roundMs(this.phases.channel),
      totalMs: roundMs(now - this.startedAt),
    };
  }
}

/** 结构化日志中仅附带已记录阶段；不包含主机名、地址、用户名、凭据或命令。 */
export function connectionTimingLogFields(timings: ConnectionTimings): Partial<Record<keyof ConnectionTimings, number>> {
  return {
    dnsMs: timings.dnsMs,
    tcpMs: timings.tcpMs,
    kexMs: timings.kexMs,
    authMs: timings.authMs,
    channelMs: timings.channelMs,
    totalMs: timings.totalMs,
  };
}
