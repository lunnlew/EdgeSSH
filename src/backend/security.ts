const encoder = new TextEncoder();
const decoder = new TextDecoder();
const TICKET_TTL_MS = 60_000;

interface TicketPayload {
  exp: number;
  nonce: string;
  ip: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error('Invalid Base64URL value');
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  if (toBase64Url(Uint8Array.from(binary, (char) => char.charCodeAt(0))) !== value) throw new Error('Non-canonical Base64URL value');
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export async function createTicket(secret: Uint8Array, ip: string): Promise<{ ticket: string; expiresAt: number }> {
  const expiresAt = Date.now() + TICKET_TTL_MS;
  const payload: TicketPayload = { exp: expiresAt, nonce: crypto.randomUUID(), ip };
  const encodedPayload = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey('raw', new Uint8Array(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(encodedPayload)));
  return { ticket: `${encodedPayload}.${toBase64Url(signature)}`, expiresAt };
}

export async function verifyTicket(secret: Uint8Array, ticket: string, _ip: string): Promise<boolean> {
  const parts = ticket.split('.');
  if (parts.length !== 2 || parts[0].length > 1024 || parts[1].length > 128) return false;
  try {
    const key = await crypto.subtle.importKey('raw', new Uint8Array(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const valid = await crypto.subtle.verify('HMAC', key, new Uint8Array(fromBase64Url(parts[1])), encoder.encode(parts[0]));
    if (!valid) return false;
    const payload = JSON.parse(decoder.decode(fromBase64Url(parts[0]))) as Partial<TicketPayload>;
    // 不做强一致的 IP 绑定校验（payload.ip === ip）：当站点被反代/CDN（如腾讯云
    // EdgeOne）套用时，Cloudflare 注入的 CF-Connecting-IP 是反代回源节点 IP，而
    // 非浏览器真实 IP；多节点回源会让 POST /api/session 与 GET /api/ssh 两次请求
    // 的 CF-Connecting-IP 不一致，导致 ticket 被误判失效，前端表现为概率性
    // "WebSocket 传输错误"。ticket 已有 HMAC-SHA256 签名 + 60s 短过期 + 一次性
    // 消费（nonce）三重保护，足以抵御重放，IP 绑定在此场景下冗余且误伤。
    // ip 参数与 payload.ip 保留以备审计。
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      && payload.exp >= Date.now() && payload.exp <= Date.now() + TICKET_TTL_MS + 5000
      && typeof payload.nonce === 'string'
      && /^[0-9a-f-]{36}$/i.test(payload.nonce);
  } catch {
    return false;
  }
}

function isIPv4(host: string): boolean {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)
    && host.split('.').every((part) => Number(part) <= 255 && (part === '0' || !part.startsWith('0')));
}

function normalizeIPv6(host: string): string {
  try {
    return new URL(`http://[${host}]`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return host.toLowerCase();
  }
}

export function isPrivateAddress(host: string): boolean {
  const value = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (value === 'localhost' || value.endsWith('.localhost') || value === '0.0.0.0'
    || value === 'metadata.google.internal' || value.endsWith('.internal')) return true;
  if (isIPv4(value)) {
    const [a, b, c] = value.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0 && c === 0)
      || (a === 192 && b === 0 && c === 2)
      || (a === 192 && b === 88 && c === 99)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113)
      || a >= 224;
  }
  if (!value.includes(':')) return false;
  const ipv6 = normalizeIPv6(value);
  if (ipv6 === '::' || ipv6 === '::1'
    || /^f[cd]/.test(ipv6)
    || /^fe[89ab]/.test(ipv6)
    || ipv6.startsWith('2001:db8:')
    || ipv6.startsWith('ff')) return true;
  if (ipv6.startsWith('::ffff:')) {
    const mapped = ipv6.slice('::ffff:'.length);
    if (isIPv4(mapped)) return isPrivateAddress(mapped);
    const halves = mapped.split(':');
    if (halves.length === 2 && halves.every((part) => /^[0-9a-f]{1,4}$/.test(part))) {
      const numeric = (Number.parseInt(halves[0], 16) * 0x10000 + Number.parseInt(halves[1], 16)) >>> 0;
      return isPrivateAddress(`${numeric >>> 24}.${numeric >>> 16 & 0xff}.${numeric >>> 8 & 0xff}.${numeric & 0xff}`);
    }
    return true;
  }
  return false;
}

// cloudflare:sockets connect() joins hostname and port into a single
// "host:port" authority string, so an IPv6 literal must be bracketed
// (RFC 3986) or the egress proxy cannot parse it and rejects the
// connection with "proxy request failed".
export function toSocketHostname(address: string): string {
  if (address.includes(':') && !address.startsWith('[')) return `[${address}]`;
  return address;
}

interface DnsAnswer { type: number; data: string }

async function resolveDnsType(host: string, type: 'A' | 'AAAA'): Promise<string[]> {
  const endpoint = 'https://cloudflare-dns.com/dns-query';
  const headers = { Accept: 'application/dns-json' };
  const response = await fetch(`${endpoint}?name=${encodeURIComponent(host)}&type=${type}`, {
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Unable to verify the target DNS records');
  const responseUrl = new URL(response.url);
  if (responseUrl.origin !== 'https://cloudflare-dns.com'
    || !responseUrl.pathname.startsWith('/dns-query')
    || !response.headers.get('Content-Type')?.toLowerCase().startsWith('application/dns-json')) {
    throw new Error('Unexpected DNS resolver response');
  }
  const result = await response.json<{ Status: number; Answer?: DnsAnswer[] }>();
  if (result.Status !== 0 && result.Status !== 3) throw new Error('Unable to verify the target DNS records');
  if ((result.Answer?.length ?? 0) > 64) throw new Error('Target DNS response has too many records');
  const addresses: string[] = [];
  for (const answer of result.Answer ?? []) {
    if (answer.type === 1 && isIPv4(answer.data)) addresses.push(answer.data);
    if (answer.type === 28 && answer.data.includes(':')) {
      const normalized = normalizeIPv6(answer.data);
      if (!normalized.includes('%') && normalized.includes(':')) addresses.push(normalized);
    }
  }
  return addresses;
}

/** 解析结果缓存 TTL：短窗口限制 DNS rebinding 的有效期。 */
export const DNS_CACHE_TTL_MS = 60_000;
/** 每 isolate（DO 内存）最多缓存的 hostname 数量。 */
export const DNS_CACHE_MAX_ENTRIES = 128;
/** 与 assertPublicTarget 的地址数量上限保持一致。 */
export const MAX_TARGET_ADDRESSES = 16;

export interface AddressResolutionCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/**
 * 有界 TTL + LRU 的解析结果缓存（仅存当前 isolate/DO 内存，不写 D1/KV）。
 * 只缓存已通过公网校验、去重后的地址集合；解析失败、含私网地址或超过上限的
 * 结果不入缓存。
 */
export class AddressResolutionCache {
  private readonly entries = new Map<string, { addresses: readonly string[]; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: AddressResolutionCacheOptions = {}) {
    this.ttlMs = Math.max(1, options.ttlMs ?? DNS_CACHE_TTL_MS);
    this.maxEntries = Math.max(1, options.maxEntries ?? DNS_CACHE_MAX_ENTRIES);
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): string[] | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // 命中后移到队尾，保持 LRU 淘汰顺序。
    this.entries.delete(key);
    this.entries.set(key, entry);
    return [...entry.addresses];
  }

  set(key: string, addresses: readonly string[]): void {
    if (addresses.length === 0) return;
    this.entries.delete(key);
    this.entries.set(key, { addresses: [...addresses], expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

/** 进程/isolate 级共享缓存（DO 内模块状态，不跨 isolate 持久化）。 */
export const publicAddressCache = new AddressResolutionCache();

export function resetPublicAddressCache(): void {
  publicAddressCache.clear();
}

function resolutionCacheKey(host: string, mode: 'strict' | 'best-effort'): string {
  return `${mode}:${host.toLowerCase()}`;
}

export async function resolvePublicAddresses(
  host: string,
  mode: 'strict' | 'best-effort' = 'strict',
  cache: AddressResolutionCache | null = publicAddressCache,
): Promise<string[]> {
  if (host.includes(':') || isIPv4(host)) return [host];
  const key = resolutionCacheKey(host, mode);
  const cached = cache?.get(key);
  if (cached) return cached;
  const types = ['A', 'AAAA'] as const;
  const results = await Promise.allSettled(types.map((type) => resolveDnsType(host, type)));
  const addresses: string[] = [];
  let failed = false;
  for (const result of results) {
    if (result.status === 'rejected') {
      if (mode === 'strict') throw result.reason;
      failed = true;
      continue;
    }
    addresses.push(...result.value);
  }
  if (cache && !failed && addresses.length > 0) {
    const unique = [...new Set(addresses.map((address) => address.toLowerCase()))];
    // 仅缓存已通过公网校验的地址集合；任何私网/保留地址都不进入缓存。
    if (unique.length <= MAX_TARGET_ADDRESSES && unique.every((address) => !isPrivateAddress(address))) {
      cache.set(key, unique);
    }
  }
  return addresses;
}

// Cloudflare Mesh 为节点与设备分配 100.96.0.0/12 内的地址，只能通过
// Workers VPC 网络绑定拨号；这类地址不经过公网 SSRF 校验。
export function isMeshAddress(host: string): boolean {
  if (!isIPv4(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 100 && b >= 96 && b <= 111;
}

// 经公网跳板机转发时，Worker 只负责把内网目标作为 direct-tcpip 通道参数交给跳板机，
// 自身绝不拨号该地址。仅允许私网 IP 字面量或内部后缀域名，避免把跳板机当成任意公网代理。
export function isInternalTarget(host: string): boolean {
  const value = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIPv4(value) || value.includes(':')) return isPrivateAddress(value);
  return value === 'localhost' || value.endsWith('.localhost')
    || value.endsWith('.internal') || value.endsWith('.local');
}

export async function assertPublicTarget(
  host: string,
  cache: AddressResolutionCache | null = publicAddressCache,
): Promise<string[]> {
  if (isPrivateAddress(host)) throw new Error('Private and reserved SSH targets are disabled');
  const addresses = await resolvePublicAddresses(host, 'strict', cache);
  if (addresses.length === 0) throw new Error('SSH target did not resolve to an address');
  for (const address of addresses) if (isPrivateAddress(address)) throw new Error('Target DNS resolves to a private or reserved address');
  const unique = [...new Set(addresses.map((address) => address.toLowerCase()))];
  if (unique.length > MAX_TARGET_ADDRESSES) throw new Error('SSH target resolves to too many addresses');
  return unique;
}
