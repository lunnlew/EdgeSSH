import { connect } from 'cloudflare:sockets';
import type { HostReachabilityState, HostStatusResult, HostStatusScope } from '../shared/host-contracts';
import type { Env } from '../types';
import { assertPublicTarget, isInternalTarget, isMeshAddress, isPrivateAddress, toSocketHostname } from './security';

export interface HostProbeTarget {
  scope: HostStatusScope;
  host: string;
  port: number;
}

export interface HostProbeSource {
  host: string;
  port: number;
  jump?: { host: string; port: number };
}

const DEFAULT_PROBE_TIMEOUT_MS = 4_000;

/** 跳板机只探测 Worker 能直接到达的第一跳公网入口，不把私网目标外发。 */
export function hostProbeTarget(source: HostProbeSource): HostProbeTarget {
  if (source.jump) return { scope: 'gateway', host: source.jump.host, port: source.jump.port };
  if (isMeshAddress(source.host)) return { scope: 'mesh', host: source.host, port: source.port };
  return { scope: 'target', host: source.host, port: source.port };
}

function statusResult(
  state: HostReachabilityState,
  target: HostProbeTarget,
  detail?: string,
  latencyMs?: number,
): HostStatusResult {
  return {
    status: state,
    scope: target.scope,
    host: target.host,
    port: target.port,
    checkedAt: Date.now(),
    ...(latencyMs === undefined ? {} : { latencyMs }),
    ...(detail ? { detail } : {}),
  };
}

function closeSocket(socket: Socket | undefined): void {
  if (!socket) return;
  try { void socket.close().catch(() => undefined); } catch { /* already closed */ }
}

function failureDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/timed? ?out/i.test(message)) return '连接超时';
  if (/refused/i.test(message)) return '连接被拒绝';
  if (/private|reserved/i.test(message)) return '目标解析到受限地址';
  if (/dns|resolve|records/i.test(message)) return 'DNS 解析失败';
  return 'TCP 端口不可达';
}

async function connectAddress(address: string, port: number, timeoutMs: number): Promise<
  { online: true; latencyMs: number } | { online: false; detail: string }
> {
  const started = Date.now();
  let socket: Socket | undefined;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    socket = connect({ hostname: toSocketHostname(address), port }, { secureTransport: 'off', allowHalfOpen: false });
    await Promise.race([
      socket.opened,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('TCP connection timed out')), timeoutMs);
      }),
    ]);
    const latencyMs = Math.max(0, Date.now() - started);
    closeSocket(socket);
    return { online: true, latencyMs };
  } catch (error) {
    closeSocket(socket);
    return { online: false, detail: failureDetail(error) };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function probePublicTarget(target: HostProbeTarget, timeoutMs: number): Promise<HostStatusResult> {
  if (target.scope === 'gateway' && (isPrivateAddress(target.host) || isInternalTarget(target.host))) {
    return statusResult('unknown', target, '第一跳入口不是公网地址');
  }
  if (target.scope === 'target' && (isPrivateAddress(target.host) || isInternalTarget(target.host))) {
    return statusResult('unknown', target, '内部地址需通过跳板机访问');
  }

  let addresses: string[];
  try {
    addresses = await assertPublicTarget(target.host);
  } catch (error) {
    const detail = failureDetail(error);
    return statusResult(
      detail === '目标解析到受限地址' ? 'unknown' : 'offline',
      target,
      target.scope === 'gateway' ? `${detail}（内网目标未验证）` : detail,
    );
  }

  const deadline = Date.now() + timeoutMs;
  let lastDetail = '连接超时';
  for (const address of addresses) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const attempt = await connectAddress(address, target.port, remaining);
    if (attempt.online) {
      return statusResult(
        'online',
        target,
        target.scope === 'gateway' ? '第一跳入口可达，内网目标未验证' : undefined,
        attempt.latencyMs,
      );
    }
    lastDetail = attempt.detail;
  }
  return statusResult(
    'offline',
    target,
    target.scope === 'gateway' ? `${lastDetail}（内网目标未验证）` : lastDetail,
  );
}

async function probeMeshTarget(env: Pick<Env, 'MESH'>, target: HostProbeTarget, timeoutMs: number): Promise<HostStatusResult> {
  if (!isMeshAddress(target.host)) return statusResult('unknown', target, '不是 Mesh 节点地址');
  if (!env.MESH) return statusResult('unknown', target, 'Mesh 网络未配置');
  const started = Date.now();
  let socket: Socket | undefined;
  let timedOut = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const connection = env.MESH.connect(`${target.host}:${target.port}`).then((connected) => {
      socket = connected;
      if (timedOut) closeSocket(connected);
      return connected;
    });
    await Promise.race([
      connection,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          reject(new Error('TCP connection timed out'));
        }, timeoutMs);
      }),
    ]);
    if (!socket) return statusResult('unknown', target, 'Mesh 连接未返回套接字');
    const latencyMs = Math.max(0, Date.now() - started);
    closeSocket(socket);
    return statusResult('online', target, undefined, latencyMs);
  } catch (error) {
    timedOut = true;
    closeSocket(socket);
    return statusResult('offline', target, failureDetail(error));
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

/**
 * 只做一次短暂的 TCP 连接探测，不读取凭据、不发送 SSH 版本或认证报文。
 * 结果表示对应入口端口是否接受连接，不代表登录凭据、主机指纹或 SSH 服务可用。
 */
export async function probeHostTarget(
  env: Pick<Env, 'MESH'>,
  target: HostProbeTarget,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<HostStatusResult> {
  const budget = Number.isFinite(timeoutMs) ? Math.min(10_000, Math.max(50, Math.floor(timeoutMs))) : DEFAULT_PROBE_TIMEOUT_MS;
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
    return statusResult('unknown', target, '端口无效');
  }
  if (target.port === 25) return statusResult('unknown', target, 'Cloudflare 不支持检测 25 端口');
  if (target.scope === 'mesh') return probeMeshTarget(env, target, budget);
  return probePublicTarget(target, budget);
}
