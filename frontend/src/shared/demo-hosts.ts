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

const DEMO_ALERT_EVENTS = [
  'host_offline', 'host_recovered', 'host_health_degraded', 'cert_expiring',
  'cert_expired', 'cron_alert', 'scheduled_batch_failed', 'scheduled_batch_success',
];
const DEMO_ALERT_TYPES = ['generic', 'feishu', 'slack', 'discord', 'telegram'];

interface DemoAlertChannel {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  events: string[];
  maskedUrl: string;
  urlHost: string;
  hasToken: boolean;
  chatId?: string;
  template?: string;
  createdAt: number;
  updatedAt: number;
  lastTestAt?: number;
  lastResult?: string;
}

const demoAlertChannels: DemoAlertChannel[] = [{
  id: 'demo-alert-channel-1',
  name: '运维告警群',
  type: 'slack',
  enabled: true,
  events: ['host_offline', 'host_recovered'],
  maskedUrl: 'https://hooks.slack.com/services/****',
  urlHost: 'hooks.slack.com',
  hasToken: false,
  createdAt: Date.now() - 86_400_000,
  updatedAt: Date.now() - 86_400_000,
}];

function demoMaskedAlertUrl(raw: unknown): { maskedUrl: string; urlHost: string } {
  try {
    const parsed = new URL(String(raw ?? ''));
    const base = `${parsed.protocol}//${parsed.host}`;
    const host = parsed.hostname.toLowerCase();
    let maskedUrl = `${base}/****`;
    if (host === 'slack.com' || host.endsWith('.slack.com')) maskedUrl = `${base}/services/****`;
    else if (host === 'discord.com' || host.endsWith('.discord.com')) maskedUrl = `${base}/api/webhooks/****`;
    else if (host.endsWith('.feishu.cn') || host.endsWith('.larksuite.com')) maskedUrl = `${base}/open-apis/bot/****`;
    return { maskedUrl, urlHost: parsed.host };
  } catch {
    return { maskedUrl: '****', urlHost: '' };
  }
}

function demoAlertRoutes(): Record<string, string[]> {
  const routes: Record<string, string[]> = Object.fromEntries(DEMO_ALERT_EVENTS.map((event) => [event, [] as string[]]));
  for (const channel of demoAlertChannels) {
    for (const event of channel.events) if (routes[event]) routes[event].push(channel.id);
  }
  return routes;
}

function demoAlertApi(path: string, method: string, body?: unknown): unknown {
  const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (path === '/api/alert-routes' && method === 'GET') {
    return { events: DEMO_ALERT_EVENTS, routes: demoAlertRoutes() };
  }
  if (path === '/api/alert-routes' && method === 'PUT') {
    const routes = (payload.routes && typeof payload.routes === 'object' ? payload.routes : {}) as Record<string, unknown>;
    for (const channel of demoAlertChannels) {
      channel.events = DEMO_ALERT_EVENTS.filter((event) => Array.isArray(routes[event]) && (routes[event] as unknown[]).includes(channel.id));
    }
    return { events: DEMO_ALERT_EVENTS, routes: demoAlertRoutes() };
  }
  if (path === '/api/alert-channels' && method === 'GET') {
    return { channels: demoAlertChannels, events: DEMO_ALERT_EVENTS, types: DEMO_ALERT_TYPES, limit: 10 };
  }
  if (path === '/api/alert-channels' && method === 'POST') {
    const now = Date.now();
    const { maskedUrl, urlHost } = demoMaskedAlertUrl(payload.url);
    const channel: DemoAlertChannel = {
      id: `demo-alert-channel-${demoAlertChannels.length + 1}`,
      name: String(payload.name ?? 'Demo channel'),
      type: String(payload.type ?? 'generic'),
      enabled: payload.enabled !== false,
      events: Array.isArray(payload.events) ? payload.events.filter((item): item is string => typeof item === 'string') : [],
      maskedUrl, urlHost, hasToken: Boolean(payload.token),
      ...(typeof payload.chatId === 'string' && payload.chatId ? { chatId: payload.chatId } : {}),
      ...(typeof payload.template === 'string' && payload.template ? { template: payload.template } : {}),
      createdAt: now, updatedAt: now,
    };
    demoAlertChannels.push(channel);
    return { channel };
  }
  const testMatch = /^\/api\/alert-channels\/([^/]+)\/test$/.exec(path);
  if (testMatch && method === 'POST') {
    const channel = demoAlertChannels.find((item) => item.id === decodeURIComponent(testMatch[1]!));
    if (!channel) return undefined;
    channel.lastTestAt = Date.now();
    channel.lastResult = 'ok';
    return { sent: true, attempts: 1, status: 200, result: 'ok' };
  }
  const channelMatch = /^\/api\/alert-channels\/([^/]+)$/.exec(path);
  if (channelMatch) {
    const index = demoAlertChannels.findIndex((item) => item.id === decodeURIComponent(channelMatch[1]!));
    if (index < 0) return undefined;
    const channel = demoAlertChannels[index]!;
    if (method === 'DELETE') {
      demoAlertChannels.splice(index, 1);
      return { ok: true };
    }
    if (method === 'PUT' || method === 'PATCH') {
      if (typeof payload.name === 'string') channel.name = payload.name;
      if (typeof payload.type === 'string') channel.type = payload.type;
      if (typeof payload.enabled === 'boolean') channel.enabled = payload.enabled;
      if (Array.isArray(payload.events)) channel.events = payload.events.filter((item): item is string => typeof item === 'string');
      if (typeof payload.url === 'string' && payload.url) {
        const { maskedUrl, urlHost } = demoMaskedAlertUrl(payload.url);
        channel.maskedUrl = maskedUrl; channel.urlHost = urlHost;
      }
      if (typeof payload.token === 'string' && payload.token) channel.hasToken = true;
      if (payload.clearToken === true) channel.hasToken = false;
      if (typeof payload.chatId === 'string') channel.chatId = payload.chatId || undefined;
      if (typeof payload.template === 'string') channel.template = payload.template || undefined;
      channel.updatedAt = Date.now();
      return { channel };
    }
  }
  return undefined;
}

export function demoApiResult(path: string, method: string, body?: unknown): unknown | undefined {
  if (path === '/api/alert-channels' || path.startsWith('/api/alert-channels/') || path === '/api/alert-routes') {
    const result = demoAlertApi(path, method, body);
    if (result !== undefined) return result;
  }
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
