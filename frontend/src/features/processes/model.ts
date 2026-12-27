import type {
  NetworkSample,
  ProcessEntry,
  ProcessSnapshotMessage,
  ResourceUsage,
} from '../../../../src/shared/protocol';

export const MAX_PROCESSES = 512;
// Upper bound on the number of network interface samples the backend may emit
// per tick. Mirrors the shell/parser cap (src/backend) so a hostile or
// misbehaving host cannot flood the frontend with rows.
export const MAX_NETWORK_INTERFACES = 32;

function finitePercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10_000;
}

function isUsage(value: unknown): value is ResourceUsage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const usage = value as Partial<ResourceUsage>;
  return typeof usage.usedBytes === 'number' && Number.isFinite(usage.usedBytes) && usage.usedBytes >= 0
    && typeof usage.totalBytes === 'number' && Number.isFinite(usage.totalBytes) && usage.totalBytes >= usage.usedBytes
    && finitePercent(usage.percent) && usage.percent <= 100;
}

function isNetworkSample(value: unknown): value is NetworkSample {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const sample = value as Partial<NetworkSample>;
  return typeof sample.iface === 'string' && sample.iface.length > 0 && sample.iface.length <= 64
    && typeof sample.rxBytes === 'number' && Number.isSafeInteger(sample.rxBytes) && sample.rxBytes >= 0
    && typeof sample.txBytes === 'number' && Number.isSafeInteger(sample.txBytes) && sample.txBytes >= 0;
}

// Guards a validated list of network samples: an array of at most
// MAX_NETWORK_INTERFACES entries, each passing the single-sample guard.
// The length cap mirrors the backend's shell/parser cap.
export function isNetworkSampleList(value: unknown): value is NetworkSample[] {
  return Array.isArray(value)
    && value.length <= MAX_NETWORK_INTERFACES
    && value.every(isNetworkSample);
}

function isProcess(value: unknown): value is ProcessEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const process = value as Partial<ProcessEntry>;
  return typeof process.pid === 'number' && Number.isSafeInteger(process.pid) && process.pid > 0
    && typeof process.user === 'string' && process.user.length <= 256
    && (process.memoryBytes === null || (typeof process.memoryBytes === 'number' && Number.isFinite(process.memoryBytes) && process.memoryBytes >= 0))
    && (process.memoryPercent === null || finitePercent(process.memoryPercent))
    && (process.cpuPercent === null || finitePercent(process.cpuPercent))
    && typeof process.state === 'string' && process.state.length <= 32
    && typeof process.time === 'string' && process.time.length <= 64
    && typeof process.command === 'string' && process.command.length <= 4096;
}

export function isProcessSnapshot(value: unknown): value is ProcessSnapshotMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const snapshot = value as Partial<ProcessSnapshotMessage>;
  const metrics = snapshot.metrics;
  return snapshot.type === 'process_snapshot'
    && typeof snapshot.timestamp === 'number' && Number.isFinite(snapshot.timestamp)
    && Array.isArray(snapshot.processes) && snapshot.processes.length <= MAX_PROCESSES && snapshot.processes.every(isProcess)
    && Boolean(metrics) && typeof metrics === 'object'
    && (metrics!.cpuPercent === null || finitePercent(metrics!.cpuPercent))
    && (metrics!.loadAverage === null || (Array.isArray(metrics!.loadAverage) && metrics!.loadAverage.length === 3 && metrics!.loadAverage.every(finitePercent)))
    && (metrics!.memory === null || isUsage(metrics!.memory))
    && (metrics!.swap === null || isUsage(metrics!.swap))
    && (metrics!.network === null || isNetworkSampleList(metrics!.network));
}

export function formatPercent(value: number | null): string {
  if (value === null) return '--';
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}%`;
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return '--';
  const units = ['B', 'K', 'M', 'G', 'T', 'P'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const precision = value >= 100 || unit === 0 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(precision)}${units[unit]}`;
}

export function usageColor(percent: number): string {
  const value = Math.min(100, Math.max(0, percent));
  const stops = [
    { value: 0, hue: 150 },
    { value: 50, hue: 125 },
    { value: 65, hue: 55 },
    { value: 80, hue: 30 },
    { value: 100, hue: 0 },
  ];
  const upperIndex = stops.findIndex((stop) => value <= stop.value);
  if (upperIndex <= 0) return `hsl(${stops[0].hue} 82% 58%)`;
  const lower = stops[upperIndex - 1];
  const upper = stops[upperIndex];
  const position = (value - lower.value) / (upper.value - lower.value);
  const hue = lower.hue + ((upper.hue - lower.hue) * position);
  return `hsl(${hue.toFixed(1)} 82% 58%)`;
}

export function processTimeSeconds(value: string): number | null {
  const parts = value.replace(',', '.').split(':').map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return null;
  if (parts.length === 3) return (parts[0] * 3600) + (parts[1] * 60) + parts[2];
  if (parts.length === 2) return (parts[0] * 60) + parts[1];
  return parts.length === 1 ? parts[0] : null;
}
