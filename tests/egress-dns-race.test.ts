import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const securityBundle = await build({
  stdin: {
    contents: `export * from './src/backend/security.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const security = await import(`data:text/javascript;base64,${Buffer.from(securityBundle.outputFiles[0].text).toString('base64')}`) as any;
const {
  AddressResolutionCache, DNS_CACHE_TTL_MS, DNS_CACHE_MAX_ENTRIES, MAX_TARGET_ADDRESSES,
  resolvePublicAddresses, assertPublicTarget,
} = security;

function dnsResponse(url: string, answer: Array<{ type: number; data: string }>, status = 200): Response {
  const response = new Response(JSON.stringify({ Status: 0, Answer: answer }), {
    status, headers: { 'Content-Type': 'application/dns-json' },
  });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

function useDns(
  context: { after(fn: () => void): void },
  handler: (host: string, type: string) => Response | Promise<Response>,
) {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ host: string; type: string }> = [];
  context.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const host = url.searchParams.get('name') ?? '';
    const type = url.searchParams.get('type') ?? '';
    calls.push({ host, type });
    return handler(host, type);
  };
  return calls;
}

test('DNS 解析缓存命中时不再发起 DoH 查询，过期后重新解析', async (context) => {
  let now = 1_000_000;
  const cache = new AddressResolutionCache({ ttlMs: 1_000, maxEntries: 8, now: () => now });
  const calls = useDns(context, (host, type) => {
    if (type === 'A') return dnsResponse(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, [{ type: 1, data: '93.184.216.34' }]);
    return dnsResponse(`https://cloudflare-dns.com/dns-query?name=${host}&type=AAAA`, [{ type: 28, data: '2606:2800:220:1:248:1893:25c8:1946' }]);
  });

  const first = await assertPublicTarget('example.com', cache);
  assert.deepEqual(first, ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']);
  assert.equal(calls.length, 2);
  assert.equal(cache.size, 1);

  const second = await assertPublicTarget('example.com', cache);
  assert.deepEqual(second, first);
  assert.equal(calls.length, 2, 'TTL 内命中缓存不应再请求 DoH');

  now += 999;
  assert.deepEqual(await resolvePublicAddresses('example.com', 'strict', cache), first);
  assert.equal(calls.length, 2, 'TTL 边界前仍命中');

  now += 1;
  const third = await assertPublicTarget('example.com', cache);
  assert.deepEqual(third, first);
  assert.equal(calls.length, 4, 'TTL 到期后必须重新解析并校验');
});

test('解析缓存按 LRU 淘汰且容量有上限', () => {
  let now = 10_000;
  const cache = new AddressResolutionCache({ ttlMs: 60_000, maxEntries: 2, now: () => now });
  cache.set('strict:a.example', ['1.1.1.1']);
  cache.set('strict:b.example', ['8.8.8.8']);
  assert.deepEqual(cache.get('strict:a.example'), ['1.1.1.1'], '访问 a 会把它提升为最近使用');
  cache.set('strict:c.example', ['9.9.9.9']);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('strict:b.example'), undefined, '最久未使用的 b 应被淘汰');
  assert.deepEqual(cache.get('strict:a.example'), ['1.1.1.1']);
  assert.deepEqual(cache.get('strict:c.example'), ['9.9.9.9']);

  now += 60_000;
  assert.equal(cache.get('strict:a.example'), undefined, '过期条目读取时被清理');
  assert.equal(cache.get('strict:c.example'), undefined);
  assert.equal(cache.size, 0);
});

test('对应默认常量处于任务约束范围内', () => {
  assert.ok(DNS_CACHE_TTL_MS >= 60_000 && DNS_CACHE_TTL_MS <= 300_000);
  assert.equal(DNS_CACHE_MAX_ENTRIES, 128);
  assert.equal(MAX_TARGET_ADDRESSES, 16);
});

test('解析失败、部分失败或含私网地址的结果不进入缓存', async (context) => {
  const cache = new AddressResolutionCache({ ttlMs: 60_000, maxEntries: 8 });
  let mode: 'fail' | 'partial' | 'private' | 'public' = 'fail';
  const calls = useDns(context, (host, type) => {
    if (mode === 'fail') {
      return dnsResponse(`https://cloudflare-dns.com/dns-query?name=${host}&type=${type}`, [], 503);
    }
    if (mode === 'partial') {
      return type === 'A'
        ? dnsResponse(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, [{ type: 1, data: '8.8.8.8' }])
        : dnsResponse(`https://cloudflare-dns.com/dns-query?name=${host}&type=AAAA`, [], 503);
    }
    if (mode === 'private') {
      return type === 'A'
        ? dnsResponse(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, [{ type: 1, data: '10.0.0.5' }])
        : dnsResponse(`https://cloudflare-dns.com/dns-query?name=${host}&type=AAAA`, []);
    }
    return type === 'A'
      ? dnsResponse(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, [{ type: 1, data: '8.8.8.8' }])
      : dnsResponse(`https://cloudflare-dns.com/dns-query?name=${host}&type=AAAA`, []);
  });

  await assert.rejects(resolvePublicAddresses('fail.example', 'strict', cache), /Unable to verify/);
  assert.equal(cache.size, 0);
  await assert.rejects(resolvePublicAddresses('fail.example', 'strict', cache), /Unable to verify/);
  assert.equal(calls.length, 4, '解析失败不应缓存，后续调用必须重试');

  mode = 'partial';
  assert.deepEqual(await resolvePublicAddresses('partial.example', 'best-effort', cache), ['8.8.8.8']);
  assert.equal(cache.size, 0, 'best-effort 单族失败的部分结果不缓存');

  mode = 'private';
  await assert.rejects(assertPublicTarget('private.example', cache), /private or reserved/);
  assert.equal(cache.size, 0, '含私网地址的解析结果不允许进入缓存');
  await assert.rejects(assertPublicTarget('private.example', cache), /private or reserved/);
  assert.equal(calls.length, 10, '含私网结果未被缓存，后续调用重新解析并再次拒绝');
});

test('缓存键按 hostname 与 mode 区分且 IP 字面量不触发解析', async (context) => {
  const cache = new AddressResolutionCache({ ttlMs: 60_000, maxEntries: 8 });
  const calls = useDns(context, (host, type) => type === 'A'
    ? dnsResponse(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, [{ type: 1, data: '8.8.8.8' }])
    : dnsResponse(`https://cloudflare-dns.com/dns-query?name=${host}&type=AAAA`, []));

  assert.deepEqual(await resolvePublicAddresses('mixed.example', 'strict', cache), ['8.8.8.8']);
  assert.equal(calls.length, 2);
  assert.deepEqual(await resolvePublicAddresses('mixed.example', 'best-effort', cache), ['8.8.8.8']);
  assert.equal(calls.length, 4, '不同 mode 使用不同缓存键');
  assert.deepEqual(await resolvePublicAddresses('mixed.example', 'strict', cache), ['8.8.8.8']);
  assert.equal(calls.length, 4);
  assert.deepEqual(await resolvePublicAddresses('8.8.4.4', 'strict', cache), ['8.8.4.4']);
  assert.deepEqual(await resolvePublicAddresses('2001:4860:4860::8888', 'strict', cache), ['2001:4860:4860::8888']);
  assert.equal(calls.length, 4, 'IP 字面量直接返回，不触发 DoH 也不占缓存');
  assert.equal(cache.size, 2);
});

const pipelineBundle = await build({
  stdin: {
    contents: `export { ConnectionPipeline, closePendingSocket } from './src/backend/connection-pipeline.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  plugins: [{
    name: 'mock-sockets',
    setup(build) {
      build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
      build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
        contents: `export function connect(address, options) {
          if (typeof globalThis.__egressConnect !== 'function') throw new Error('Mock socket connector is not configured');
          return globalThis.__egressConnect(address, options);
        }`,
      }));
    },
  }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { ConnectionPipeline, closePendingSocket } =
  await import(`data:text/javascript;base64,${Buffer.from(pipelineBundle.outputFiles[0].text).toString('base64')}`) as any;

type ConnectCall = { hostname: string; port: number; socket: FakeSocket };
const socketGlobal = globalThis as unknown as {
  __egressConnect?: (address: { hostname: string; port: number }, options: Record<string, unknown>) => unknown;
};

class FakeSocket {
  readonly hostname: string;
  readonly port: number;
  readonly opened: Promise<unknown>;
  private resolveOpened!: (value: unknown) => void;
  private rejectOpened!: (error: unknown) => void;
  private closeCount = 0;

  constructor(hostname: string, port: number) {
    this.hostname = hostname;
    this.port = port;
    this.opened = new Promise((resolve, reject) => {
      this.resolveOpened = resolve;
      this.rejectOpened = reject;
    });
    // 防止用例中未等待的 socket 失败产生未处理拒绝。
    this.opened.catch(() => undefined);
  }

  open(): void {
    this.resolveOpened({ remoteAddress: `${this.hostname}:${this.port}` });
  }

  fail(message: string): void {
    this.rejectOpened(new Error(message));
  }

  close(): Promise<void> {
    this.closeCount += 1;
    this.rejectOpened(new Error('socket closed'));
    return Promise.resolve();
  }

  get closes(): number {
    return this.closeCount;
  }
}

function useConnect(context: { after(fn: () => void): void }) {
  const calls: ConnectCall[] = [];
  const previous = socketGlobal.__egressConnect;
  context.after(() => {
    if (previous) socketGlobal.__egressConnect = previous;
    else delete socketGlobal.__egressConnect;
  });
  socketGlobal.__egressConnect = (address, options) => {
    assert.deepEqual(options, { secureTransport: 'off', allowHalfOpen: false });
    const socket = new FakeSocket(address.hostname, address.port);
    calls.push({ hostname: address.hostname, port: address.port, socket });
    return socket;
  };
  return calls;
}

function pipeline(env: Record<string, unknown> = {}) {
  return new ConnectionPipeline({ env: { CONNECT_TIMEOUT_MS: '5000', CONNECT_STAGGER_MS: '40', ...env } } as any) as any;
}

function pendingConnection() {
  return { cancelled: false, closedSockets: new WeakSet<unknown>() } as any;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('竞速：首地址在错峰窗口内成功时不再发起第二路', async (context) => {
  const calls = useConnect(context);
  const p = pendingConnection();
  const race = pipeline({ CONNECT_STAGGER_MS: '80' }).openVerifiedAddress(['1.1.1.1', '8.8.8.8'], 2222, p);
  await delay(10);
  calls[0].socket.open();
  const socket = await race;
  assert.equal(socket, calls[0].socket);
  assert.equal(p.socket, calls[0].socket);
  await delay(120);
  assert.equal(calls.length, 1, '胜出后应清理错峰定时器，不再拨号第二地址');
  assert.equal(calls[0].socket.closes, 0);
  assert.equal(calls[0].hostname, '1.1.1.1');
  assert.equal(calls[0].port, 2222);
});

test('竞速：首地址失败后立即启动第二路并返回成功者', async (context) => {
  const calls = useConnect(context);
  const p = pendingConnection();
  const started = performance.now();
  const race = pipeline({ CONNECT_STAGGER_MS: '200' }).openVerifiedAddress(['1.1.1.1', '8.8.8.8'], 22, p);
  calls[0].socket.fail('connect ECONNREFUSED 1.1.1.1:22');
  await delay(10);
  assert.equal(calls.length, 2, '首地址失败后不等错峰时间直接尝试下一地址');
  calls[1].socket.open();
  const socket = await race;
  assert.equal(socket, calls[1].socket);
  assert.equal(p.socket, calls[1].socket);
  assert.equal(calls[0].socket.closes, 1);
  assert.equal(calls[1].socket.closes, 0);
  assert.ok(performance.now() - started < 200);
});

test('竞速：首地址超过错峰时间未连通时并行第二路，胜出后关闭首路', async (context) => {
  const calls = useConnect(context);
  const p = pendingConnection();
  const race = pipeline({ CONNECT_STAGGER_MS: '30' }).openVerifiedAddress(['1.1.1.1', '8.8.8.8'], 22, p);
  assert.equal(calls.length, 1);
  await delay(60);
  assert.equal(calls.length, 2, '超过错峰延迟后应并行发起第二地址');
  calls[1].socket.open();
  const socket = await race;
  assert.equal(socket, calls[1].socket);
  assert.equal(p.socket, calls[1].socket);
  assert.equal(calls[0].socket.closes, 1, '落败的首地址 socket 必须关闭');
  assert.equal(calls[1].socket.closes, 0);
  await delay(80);
  assert.equal(calls.length, 2);
});

test('竞速：所有地址失败时返回最后一次错误并关闭全部 socket', async (context) => {
  const calls = useConnect(context);
  const p = pendingConnection();
  const race = pipeline({ CONNECT_STAGGER_MS: '30' }).openVerifiedAddress(['1.1.1.1', '8.8.8.8'], 22, p);
  calls[0].socket.fail('first address failed');
  await delay(5);
  calls[1].socket.fail('second address failed');
  await assert.rejects(race, /second address failed/);
  assert.equal(calls[0].socket.closes, 1);
  assert.equal(calls[1].socket.closes, 1);
  assert.equal(p.socket, undefined);
  assert.equal(p.activeSockets?.size ?? 0, 0);
});

test('竞速：取消时清理全部在途 socket、定时器与取消回调', async (context) => {
  const calls = useConnect(context);
  const p = pendingConnection();
  const race = pipeline({ CONNECT_STAGGER_MS: '20' }).openVerifiedAddress(['1.1.1.1', '8.8.8.8', '9.9.9.9'], 22, p);
  await delay(30);
  assert.equal(calls.length, 2);
  p.cancelled = true;
  closePendingSocket(p);
  await assert.rejects(race, /cancelled/);
  assert.equal(calls[0].socket.closes, 1);
  assert.equal(calls[1].socket.closes, 1);
  await delay(60);
  assert.equal(calls.length, 2, '取消后不应再发起剩余地址');
  assert.equal(p.socket, undefined);
  assert.equal(p.activeSockets?.size ?? 0, 0);
  assert.equal(p.onCancel, undefined);
});

test('竞速：整体受 connectTimeout 约束且关闭所有在途 socket', async (context) => {
  const calls = useConnect(context);
  const p = pendingConnection();
  const p2 = pipeline({ CONNECT_STAGGER_MS: '15' });
  p2.connectTimeout = () => 60;
  const race = p2.openVerifiedAddress(['1.1.1.1', '8.8.8.8'], 22, p);
  await delay(30);
  assert.equal(calls.length, 2);
  await assert.rejects(race, /TCP connection timed out/);
  assert.equal(calls[0].socket.closes, 1);
  assert.equal(calls[1].socket.closes, 1);
  assert.equal(p.socket, undefined);
  assert.equal(p.activeSockets?.size ?? 0, 0);
});

test('竞速：没有可用地址或已取消时不发起连接', async (context) => {
  const calls = useConnect(context);
  const p = pendingConnection();
  await assert.rejects(pipeline().openVerifiedAddress([], 22, p), /No verified target address/);
  p.cancelled = true;
  await assert.rejects(pipeline().openVerifiedAddress(['1.1.1.1'], 22, p), /cancelled/);
  assert.equal(calls.length, 0);
});

test('Mesh 分支保持经 MESH 绑定拨号，取消会清理迟到的 socket', async (context) => {
  const calls = useConnect(context);
  const meshCalls: string[] = [];
  let resolveLate: ((socket: FakeSocket) => void) | undefined;
  const late = new FakeSocket('100.96.0.9', 2200);
  const env = {
    CONNECT_TIMEOUT_MS: '5000', CONNECT_STAGGER_MS: '20',
    MESH: {
      connect: (address: string) => {
        meshCalls.push(address);
        if (meshCalls.length === 1) return Promise.resolve(new FakeSocket('100.96.0.9', 2200));
        return new Promise<FakeSocket>((resolve) => { resolveLate = resolve; });
      },
    },
  };
  const p = pendingConnection();
  const socket = await pipeline(env).openVerifiedAddress(['100.96.0.9', '100.96.0.10'], 2200, p, true);
  assert.equal((socket as FakeSocket).hostname, '100.96.0.9');
  assert.deepEqual(meshCalls, ['100.96.0.9:2200'], 'Mesh 首地址成功后不应继续拨号');
  assert.equal(calls.length, 0, 'Mesh 模式不得调用公网 connect()');

  const p2 = pendingConnection();
  const race = pipeline(env).openVerifiedAddress(['100.96.0.9'], 2200, p2, true);
  await delay(10);
  assert.equal(meshCalls.length, 2);
  p2.cancelled = true;
  closePendingSocket(p2);
  await assert.rejects(race, /cancelled/);
  resolveLate?.(late);
  await delay(10);
  assert.equal(late.closes, 1, '取消后才返回的 Mesh socket 必须立即关闭');
});
