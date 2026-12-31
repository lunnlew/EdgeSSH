import type { CloudHost, HostHealthHistory, HostHealthRange, HostStatusResult } from '../../../src/shared/host-contracts';

const now = Date.now();

export const DEMO_HOSTS: CloudHost[] = [
  {
    id: 'demo-tokyo', name: 'Ubuntu Gateway', group: '生产环境', host: '192.0.2.10', port: 22,
    username: 'deploy', authMethod: 'publickey', initialCommand: '', termType: 'xterm-256color',
    encoding: 'utf-8', fingerprint: 'SHA256:demo', sessionPlacement: 'auto', hasCredential: true, updatedAt: now,
    location: { ip: '192.0.2.10', city: '东京', region: 'Tokyo', country: 'Japan', countryCode: 'JP', latitude: 35.6762, longitude: 139.6503 },
    system: { family: 'linux', distribution: 'ubuntu', name: 'Ubuntu', version: '24.04 LTS', architecture: 'x86_64' },
  },
  {
    id: 'demo-singapore', name: 'Debian API', group: '生产环境', host: '198.51.100.24', port: 22,
    username: 'ops', authMethod: 'publickey', initialCommand: '', termType: 'xterm-256color',
    encoding: 'utf-8', fingerprint: 'SHA256:demo', sessionPlacement: 'auto', hasCredential: true, updatedAt: now,
    location: { ip: '198.51.100.24', city: '新加坡', country: 'Singapore', countryCode: 'SG', latitude: 1.3521, longitude: 103.8198 },
    system: { family: 'linux', distribution: 'debian', name: 'Debian GNU/Linux', version: '12', architecture: 'aarch64' },
  },
  {
    id: 'demo-mumbai', name: 'Windows Worker', group: '边缘节点', host: '203.0.113.42', port: 2222,
    username: 'admin', authMethod: 'password', initialCommand: '', termType: 'xterm-256color',
    encoding: 'utf-8', fingerprint: 'SHA256:demo', sessionPlacement: 'auto', hasCredential: true, updatedAt: now,
    location: { ip: '203.0.113.42', city: '孟买', region: 'Maharashtra', country: 'India', countryCode: 'IN', latitude: 19.076, longitude: 72.8777 },
    system: { family: 'windows', distribution: '', name: 'Windows Server', version: '2025', architecture: 'x86_64' },
  },
  {
    id: 'demo-sydney', name: 'macOS Build', group: '开发测试', host: '192.0.2.86', port: 22,
    username: 'builder', authMethod: 'publickey', initialCommand: '', termType: 'xterm-256color',
    encoding: 'utf-8', fingerprint: 'SHA256:demo', sessionPlacement: 'auto', hasCredential: true, updatedAt: now,
    location: { ip: '192.0.2.86', city: '悉尼', region: 'New South Wales', country: 'Australia', countryCode: 'AU', latitude: -33.8688, longitude: 151.2093 },
    system: { family: 'darwin', distribution: '', name: 'macOS', version: '15.6', architecture: 'arm64' },
  },
];

const DEMO_HEALTH_RANGE_DAYS: Record<HostHealthRange, number> = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 };

function demoHealthHistory(hostId: string, range: HostHealthRange): HostHealthHistory | undefined {
  const host = DEMO_HOSTS.find((item) => item.id === hostId);
  if (!host) return undefined;
  const days = DEMO_HEALTH_RANGE_DAYS[range];
  const from = now - days * 86_400_000;
  const daily = Array.from({ length: Math.min(days, 30) }, (_, index) => {
    const timestamp = from + ((index + 1) * (days * 86_400_000)) / Math.min(days, 30);
    const day = new Date(timestamp).toISOString().slice(0, 10);
    const offline = hostId === 'demo-sydney' && index === 0;
    const onlineRate = offline ? 82.5 : 99.2;
    return {
      day, samples: 288, onlineSamples: offline ? 238 : 286, offlineSamples: offline ? 50 : 2,
      unknownSamples: 0, onlineRate, avgLatencyMs: 24 + index, p50LatencyMs: 20, p95LatencyMs: 62,
      offlineEvents: offline ? 1 : 0, offlineDurationMs: offline ? 1_200_000 : 0,
    };
  });
  const events = hostId === 'demo-sydney'
    ? [{ id: 'demo-event', startedAt: now - 30 * 60_000, endedAt: null, durationMs: 30 * 60_000, ongoing: true, samples: 6, detail: '连接超时', scope: 'target' as const }]
    : [];
  const totalSamples = daily.reduce((sum, point) => sum + point.samples, 0);
  const onlineSamples = daily.reduce((sum, point) => sum + point.onlineSamples, 0);
  const offlineSamples = daily.reduce((sum, point) => sum + point.offlineSamples, 0);
  const offlineEvents = daily.reduce((sum, point) => sum + point.offlineEvents, 0);
  return {
    hostId, range, from, to: now, retentionDays: 90,
    summary: {
      samples: totalSamples, onlineSamples, offlineSamples, unknownSamples: 0,
      onlineRate: Math.round((onlineSamples / Math.max(1, onlineSamples + offlineSamples)) * 1000) / 10,
      avgLatencyMs: 25, p50LatencyMs: 20, p95LatencyMs: 62,
      offlineEvents, offlineDurationMs: daily.reduce((sum, point) => sum + point.offlineDurationMs, 0),
      ongoingEvents: events.filter((event) => event.ongoing).length,
    },
    daily,
    weekly: [{
      weekStart: daily[0]?.day ?? '', weekEnd: daily[daily.length - 1]?.day ?? '',
      samples: totalSamples, onlineSamples, offlineSamples, unknownSamples: 0,
      onlineRate: Math.round((onlineSamples / Math.max(1, onlineSamples + offlineSamples)) * 1000) / 10,
      avgLatencyMs: 25, p50LatencyMs: 20, p95LatencyMs: 62, offlineEvents,
      offlineDurationMs: daily.reduce((sum, point) => sum + point.offlineDurationMs, 0),
    }],
    events,
  };
}

function demoHostStatus(host: CloudHost): HostStatusResult {
  const offline = host.id === 'demo-sydney';
  return {
    status: offline ? 'offline' : 'online', scope: 'target', host: host.host, port: host.port,
    checkedAt: Date.now(), ...(offline ? { detail: '连接超时' } : { latencyMs: 24 }),
  };
}

export function demoApiResult(path: string, method: string, body?: unknown): unknown | undefined {
  if (method === 'POST' && path === '/api/hosts/status') {
    const ids: unknown[] = body && typeof body === 'object' && Array.isArray((body as { ids?: unknown }).ids)
      ? (body as { ids: unknown[] }).ids : [];
    const results: Record<string, HostStatusResult> = {};
    for (const id of ids) {
      const host = typeof id === 'string' ? DEMO_HOSTS.find((item) => item.id === id.toLowerCase()) : undefined;
      if (host) results[host.id] = demoHostStatus(host);
    }
    return { results };
  }
  if (method !== 'GET') return undefined;
  if (path === '/api/auth/me') return { account: { username: 'Demo Admin' } };
  if (path === '/api/hosts') return { hosts: DEMO_HOSTS };
  const healthMatch = /^\/api\/host-health\/([^/?]+)(?:\?range=([^&]+))?$/.exec(path);
  if (healthMatch) {
    const range = (healthMatch[2] ?? '7d') as HostHealthRange;
    if (range === '24h' || range === '7d' || range === '30d' || range === '90d') {
      const result = demoHealthHistory(healthMatch[1], range);
      if (result) return result;
    }
  }
  const statusMatch = /^\/api\/hosts\/([^/]+)\/status$/.exec(path);
  if (statusMatch) {
    const host = DEMO_HOSTS.find((item) => item.id === statusMatch[1]);
    return host ? demoHostStatus(host) : undefined;
  }
  if (path === '/api/forward-rules') return { rules: [] };
  return undefined;
}
