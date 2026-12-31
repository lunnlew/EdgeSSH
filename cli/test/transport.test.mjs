import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { Client } from '../lib/client.mjs';
import {
  bypassReasonFor, clearDnsCache, connectRacing, connectionOptionsFor, createOriginResolver,
  DNS_CACHE_TTL_MS, dnsCacheEnabled, dnsCachePath, envProxyFor, orderAddresses,
  OriginTransport, raceCandidates, readPersistedDnsCache, writePersistedDnsCache,
} from '../lib/transport.mjs';

const DER_B64 = 'MIICzDCCAbSgAwIBAgIJAJ5hCVi3fNhoMA0GCSqGSIb3DQEBCwUAMBcxFTATBgNVBAMTDGZpeHR1cmUudGVzdDAeFw0yMDAxMDEwMDAwMDBaFw00MDAxMDEwMDAwMDBaMBcxFTATBgNVBAMTDGZpeHR1cmUudGVzdDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAPGZmyOD7GQXszIFfSGjwGfM+RthhWG/xpZr812GbOrhYaYd2Brw/aEU60SMKnV9OKhFpMLbaSS7HcL7SSftk/epRSkKjhFYY/S/klF6PH4Qk3nqqeMGpu/aCStZvjFsASBV+TIJ8zDqmHUIdiI6KDQ+bLahisGyyu39f9ejPlyh15OiWX7hK+K+vet+ffRBiqxLU9SqQckXKYKrJccVFTlFc6l6r3lwgwkF3CUxW+RKtmdirDqc5djkdq56dHNOy1+/HBh/L1T4xOc45TqtQTY7rZcx4uAAozGWk3sSli5k2ZC8Pk2BA+bCBfUfc/f/EM3FhdN3t1fravMZFYRUP+UCAwEAAaMbMBkwFwYDVR0RBBAwDoIMZml4dHVyZS50ZXN0MA0GCSqGSIb3DQEBCwUAA4IBAQCjoL/Hn8o6kf7Atia5u6MGP23izLAlDn5PVQEj7wV+AusWcqReh8bVZ/TTXVqbnF04Im+8LPlk11KhLWm2J/38Y1a8gA2mBDIccWcOp3+hC1ysPKdQyIN9WtQ4rtdI4e2HBC1AEICh9XB6BWQHqAwJauR7x2bFXmtOR/7NAZ+Xm7Co7T7Cd5gXC5mOAjPCrRAhYpAJYZ4HSRcxQDA7Pe1i5iIVa43QD2SUz333odIXxahTahaWQh/CT+xB2UZA3dqxh8jHRquOesKm5KnKimz8dlboFPuTg2f/auVVkAN8/Z6hbGupyCkm9/rnVHtS1Ny9QxsT9kqmwj7E7+z8Y2Sr';
const PFX_B64 = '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';
const CERT_PEM = `-----BEGIN CERTIFICATE-----\n${DER_B64.match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
const PFX = Buffer.from(PFX_B64, 'base64');

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms });
      return { id, unref() {} };
    },
    clearTimeout(handle) {
      if (handle && typeof handle === 'object') timers.delete(handle.id);
      else timers.delete(handle);
    },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        due[1].fn();
      }
    },
    pending() { return timers.size; },
  };
}

function deferredAttempt() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  let cancelled = false;
  return {
    attempt: { promise, cancel() { cancelled = true; } },
    resolve,
    reject,
    isCancelled: () => cancelled,
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('orderAddresses prefers IPv4, keeps IPv6 as backup, and deduplicates', () => {
  assert.deepEqual(orderAddresses([
    { address: '2001:db8::1', family: 6 },
    { address: '203.0.113.10', family: 4 },
    { address: '203.0.113.11', family: 4 },
    { address: '2001:db8::2', family: 6 },
    { address: '203.0.113.10', family: 4 },
  ]), [
    { address: '203.0.113.10', family: 4 },
    { address: '203.0.113.11', family: 4 },
    { address: '2001:db8::1', family: 6 },
    { address: '2001:db8::2', family: 6 },
  ]);
  assert.deepEqual(orderAddresses([{ address: '2001:db8::1', family: 6 }]), [{ address: '2001:db8::1', family: 6 }]);
  assert.deepEqual(orderAddresses(['203.0.113.10', '2001:db8::1']), [
    { address: '203.0.113.10', family: 4 },
    { address: '2001:db8::1', family: 6 },
  ]);
});

test('origin resolver caches lookup results per origin and refreshes after TTL', async () => {
  let calls = 0;
  let now = 1_000;
  const resolver = createOriginResolver({
    enabled: true,
    ttlMs: 1_000,
    now: () => now,
    lookup: async (hostname, options) => {
      calls++;
      assert.equal(hostname, 'fixture.test');
      assert.deepEqual(options, { all: true });
      return [{ address: '2001:db8::1', family: 6 }, { address: '203.0.113.10', family: 4 }];
    },
    readPersisted: async () => null,
    writePersisted: async () => {},
  });
  const origin = 'https://fixture.test';
  const [first, second] = await Promise.all([resolver.resolve(origin), resolver.resolve(origin)]);
  assert.equal(calls, 1);
  assert.deepEqual(first.map(item => item.address), ['203.0.113.10', '2001:db8::1']);
  assert.deepEqual(second, first);
  now += 999;
  await resolver.resolve(origin);
  assert.equal(calls, 1);
  now += 1;
  await resolver.resolve(origin);
  assert.equal(calls, 2);
  assert.equal(DNS_CACHE_TTL_MS, 10 * 60 * 1000);
});

test('persisted DNS cache is keyed by origin, honors TTL, stays 0600, and clears on logout', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-dns-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { EDGESSH_CONFIG: join(directory, 'config.json') };
  const path = dnsCachePath(env);
  const now = Date.now();
  const origin = 'https://ssh.example.com';
  await writePersistedDnsCache(origin, {
    addresses: [{ address: '2001:db8::1', family: 6 }, { address: '203.0.113.10', family: 4 }],
    resolvedAt: now,
  }, { path, env, now, ttlMs: 10_000 });
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
  const cached = await readPersistedDnsCache(origin, { path, env, now: now + 5_000, ttlMs: 10_000 });
  assert.deepEqual(cached, {
    addresses: [{ address: '203.0.113.10', family: 4 }, { address: '2001:db8::1', family: 6 }],
    resolvedAt: now,
  });
  assert.equal(await readPersistedDnsCache(origin, { path, env, now: now + 10_000, ttlMs: 10_000 }), null);
  assert.equal(await readPersistedDnsCache('https://other.example.com', { path, env, now, ttlMs: 10_000 }), null);

  let lookups = 0;
  const fresh = createOriginResolver({
    env,
    ttlMs: 10_000,
    now: () => now + 1_000,
    lookup: async () => {
      lookups++;
      throw new Error('must use persisted cache');
    },
    cachePath: path,
  });
  assert.deepEqual((await fresh.resolve(origin)).map(item => item.address), ['203.0.113.10', '2001:db8::1']);
  assert.equal(lookups, 0);

  await clearDnsCache({ env });
  await assert.rejects(stat(path), error => error.code === 'ENOENT');
});

test('EDGESSH_DNS_CACHE=0 disables cache reads/writes and bypasses IP-first', async () => {
  assert.equal(dnsCacheEnabled({ EDGESSH_DNS_CACHE: '0' }), false);
  assert.equal(dnsCacheEnabled({ EDGESSH_DNS_CACHE: 'off' }), false);
  assert.equal(dnsCacheEnabled({}), true);
  let lookups = 0;
  let persisted = 0;
  const resolver = createOriginResolver({
    env: { EDGESSH_DNS_CACHE: '0' },
    lookup: async () => {
      lookups++;
      return [{ address: '203.0.113.10', family: 4 }];
    },
    readPersisted: async () => { persisted++; return null; },
    writePersisted: async () => { persisted++; },
  });
  const origin = 'https://ssh.example.com';
  await resolver.resolve(origin);
  await resolver.resolve(origin);
  assert.equal(lookups, 2);
  assert.equal(persisted, 0);
  assert.equal(bypassReasonFor(new URL(origin), { env: { EDGESSH_DNS_CACHE: '0' }, execArgv: [] }), 'dns-cache-disabled');
  assert.equal(bypassReasonFor(new URL(origin), { env: {}, execArgv: [] }), null);
  assert.equal(bypassReasonFor(new URL('https://127.0.0.1'), { env: {}, execArgv: [] }), 'ip-literal');
});

test('environment proxy mode delegates DNS to the proxy instead of IP-first dialing', () => {
  const origin = new URL('https://ssh.example.com');
  const env = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:7897' };
  assert.equal(envProxyFor(origin, env, []), 'http://127.0.0.1:7897');
  assert.equal(bypassReasonFor(origin, { env, execArgv: [] }), 'environment-proxy');
  assert.equal(envProxyFor(origin, { ...env, NO_PROXY: 'ssh.example.com' }, []), null);
  assert.equal(bypassReasonFor(origin, { env: { ...env, NO_PROXY: 'ssh.example.com' }, execArgv: [] }), null);
  // NODE_USE_ENV_PROXY 未开启时 Node 不使用代理，仍可走 IP 优先。
  assert.equal(bypassReasonFor(origin, { env: { HTTPS_PROXY: 'http://127.0.0.1:7897' }, execArgv: [] }), null);
  assert.equal(bypassReasonFor(origin, { env: {}, execArgv: ['--use-env-proxy'] }), null);
});

test('raceCandidates prefers IPv4 and starts IPv6 only after the stagger delay', async () => {
  const timers = createFakeTimers();
  const started = [];
  const first = deferredAttempt();
  const second = deferredAttempt();
  const candidates = [
    { address: '203.0.113.10', family: 4 },
    { address: '2001:db8::1', family: 6 },
  ];
  const racing = raceCandidates(candidates, {
    delayMs: 250,
    timers,
    connect: (candidate, index) => {
      started.push(candidate.address);
      return index === 0 ? first.attempt : second.attempt;
    },
  });
  assert.deepEqual(started, ['203.0.113.10']);
  timers.advance(249);
  assert.deepEqual(started, ['203.0.113.10']);
  timers.advance(1);
  assert.deepEqual(started, ['203.0.113.10', '2001:db8::1']);
  const ipv6Socket = { address: '2001:db8::1' };
  second.resolve(ipv6Socket);
  const winner = await racing;
  assert.equal(winner.socket, ipv6Socket);
  assert.equal(winner.candidate.address, '2001:db8::1');
  assert.equal(first.isCancelled(), true);
});

test('raceCandidates immediately tries the next address when the preferred address fails', async () => {
  const timers = createFakeTimers();
  const started = [];
  const first = deferredAttempt();
  const second = deferredAttempt();
  const racing = raceCandidates([
    { address: '203.0.113.10', family: 4 },
    { address: '2001:db8::1', family: 6 },
  ], {
    delayMs: 250,
    timers,
    connect: (candidate, index) => {
      started.push(candidate.address);
      return index === 0 ? first.attempt : second.attempt;
    },
  });
  first.reject(new Error('connect ECONNREFUSED 203.0.113.10'));
  await tick();
  assert.deepEqual(started, ['203.0.113.10', '2001:db8::1']);
  assert.equal(timers.pending(), 0);
  const socket = { address: '2001:db8::1' };
  second.resolve(socket);
  const winner = await racing;
  assert.equal(winner.socket, socket);
  assert.equal(winner.candidate.address, '2001:db8::1');
});

test('raceCandidates reports the preferred candidate error when every address fails', async () => {
  const timers = createFakeTimers();
  const racing = raceCandidates([
    { address: '203.0.113.10', family: 4 },
    { address: '2001:db8::1', family: 6 },
  ], {
    delayMs: 250,
    timers,
    connect: candidate => ({
      promise: Promise.reject(new Error(`boom ${candidate.address}`)),
      cancel() {},
    }),
  });
  await assert.rejects(racing, /boom 203\.0\.113\.10/);
});

test('connectRacing preserves SNI/Host options and falls back to system resolution by hostname', async () => {
  const calls = [];
  const resolver = {
    resolve: async () => [{ address: '2001:db8::1', family: 6 }, { address: '203.0.113.10', family: 4 }],
  };
  const baseOptions = {
    host: 'ssh.example.com',
    hostname: 'ssh.example.com',
    port: 443,
    servername: 'ssh.example.com',
    headers: { host: 'ssh.example.com' },
    method: 'GET',
    path: '/api/hosts',
    lookup: () => {},
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 250,
    rejectUnauthorized: true,
    ca: 'fixture-ca',
  };
  const socket = await connectRacing({
    origin: 'https://ssh.example.com',
    hostname: 'ssh.example.com',
    port: 443,
    tls: true,
    baseOptions,
    resolver,
    timers: createFakeTimers(),
    connect: ({ candidate, options, fallback: isFallback }) => {
      calls.push({ candidate, options, fallback: isFallback });
      if (isFallback) return { promise: Promise.resolve({ hostnameFallback: true }), cancel() {} };
      return { promise: Promise.reject(new Error(`refused ${candidate.address}`)), cancel() {} };
    },
  });
  assert.deepEqual(socket, { hostnameFallback: true });
  assert.deepEqual(calls.map(call => call.candidate.address), ['203.0.113.10', '2001:db8::1', 'ssh.example.com']);
  const [preferred, secondary, hostnameFallback] = calls;
  assert.equal(preferred.fallback, false);
  assert.equal(preferred.options.host, '203.0.113.10');
  assert.equal(preferred.options.hostname, '203.0.113.10');
  assert.equal(preferred.options.family, 4);
  assert.equal(preferred.options.servername, 'ssh.example.com');
  assert.equal(preferred.options.rejectUnauthorized, true);
  assert.equal(preferred.options.ca, 'fixture-ca');
  assert.equal('headers' in preferred.options, false);
  assert.equal('lookup' in preferred.options, false);
  assert.equal('autoSelectFamily' in preferred.options, false);
  assert.equal(secondary.options.host, '2001:db8::1');
  assert.equal(secondary.options.servername, 'ssh.example.com');
  assert.equal(hostnameFallback.fallback, true);
  assert.equal(hostnameFallback.options.host, 'ssh.example.com');
  assert.equal(hostnameFallback.options.servername, 'ssh.example.com');
  assert.equal('lookup' in hostnameFallback.options, false);

  // 解析失败也不抛到调用方：回退系统默认解析以原主机名尝试。
  let fallbackSeen = false;
  const recovered = await connectRacing({
    origin: 'https://ssh.example.com',
    hostname: 'ssh.example.com',
    port: 443,
    tls: true,
    baseOptions,
    resolver: { resolve: async () => { throw new Error('ENOTFOUND ssh.example.com'); } },
    timers: createFakeTimers(),
    connect: context => {
      fallbackSeen = true;
      assert.equal(context.fallback, true);
      return { promise: Promise.resolve('system-resolved'), cancel() {} };
    },
  });
  assert.equal(fallbackSeen, true);
  assert.equal(recovered, 'system-resolved');
});

test('connectionOptionsFor keeps TLS verification enabled and sets SNI to the origin hostname', () => {
  const signal = new AbortController().signal;
  const base = {
    host: 'ssh.example.com',
    hostname: 'ssh.example.com',
    port: 443,
    servername: 'ssh.example.com',
    headers: { host: 'ssh.example.com' },
    method: 'GET',
    path: '/api/hosts',
    lookup: () => {},
    autoSelectFamily: true,
    __edgesshSignal: signal,
    rejectUnauthorized: true,
  };
  const options = connectionOptionsFor(base, { address: '203.0.113.10', family: 4 }, 'ssh.example.com', 443, true);
  assert.equal(options.host, '203.0.113.10');
  assert.equal(options.hostname, '203.0.113.10');
  assert.equal(options.port, 443);
  assert.equal(options.family, 4);
  assert.equal(options.servername, 'ssh.example.com');
  assert.equal(options.rejectUnauthorized, true);
  assert.equal('headers' in options, false);
  assert.equal('lookup' in options, false);
  assert.equal('__edgesshSignal' in options, false);
  const noOverride = connectionOptionsFor({ servername: 'ssh.example.com' }, { address: '203.0.113.10', family: 4 }, 'ssh.example.com', 443, true);
  assert.equal(noOverride.rejectUnauthorized, undefined);
  assert.equal(noOverride.servername, 'ssh.example.com');
});

test('Client HTTP and WebSocket resolve once per origin, prefer IPv4, and keep Host header', async t => {
  const listener = createServer((request, response) => {
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.host, `fixture.test:${listener.address().port}`);
    assert.equal(request.headers.cookie, 'CF_Authorization=test.token.signature');
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ host: request.headers.host, body: JSON.parse(raw) }));
    });
  });
  const wss = new WebSocketServer({ server: listener });
  wss.on('connection', (socket, request) => {
    assert.equal(request.headers.host, `fixture.test:${listener.address().port}`);
    assert.equal(request.headers.cookie, 'CF_Authorization=test.token.signature');
    socket.send(JSON.stringify({ type: 'ready' }));
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
  });
  const port = listener.address().port;
  let lookups = 0;
  const resolver = createOriginResolver({
    enabled: true,
    lookup: async () => {
      lookups++;
      return [{ address: '2001:db8::1', family: 6 }, { address: '127.0.0.1', family: 4 }];
    },
    readPersisted: async () => null,
    writePersisted: async () => {},
  });
  const client = new Client(`http://fixture.test:${port}`, 'test.token.signature', new AbortController().signal, 'access', { resolver });
  t.after(() => client.close());
  const result = await client.request('/api/session', { hello: 'world' });
  assert.deepEqual(result, { host: `fixture.test:${port}`, body: { hello: 'world' } });
  const channel = await client.open('/api/ssh');
  assert.deepEqual(await channel.next(), { type: 'ready' });
  assert.equal(lookups, 1);
});

test('IP-first HTTP preserves redirects, timeout, and abort semantics', async t => {
  const server = createServer((request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/final' });
      response.end();
    } else if (request.url === '/final') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
    } else if (request.url === '/slow') {
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"ok":true}');
      }, 200).unref();
    } else {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":"missing"}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://fixture.test:${server.address().port}`;
  const resolver = createOriginResolver({
    enabled: true,
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    readPersisted: async () => null,
    writePersisted: async () => {},
  });
  const transport = new OriginTransport(origin, { resolver });
  const followed = await transport.request('/redirect', { redirect: 'follow' });
  assert.equal(followed.status, 200);
  assert.equal(followed.redirected, true);
  assert.deepEqual(await followed.json(), { ok: true });
  const redirected = await transport.request('/redirect', { redirect: 'manual' });
  assert.equal(redirected.status, 302);
  await redirected.body.cancel();

  const client = new Client(origin, 'a.b.c', new AbortController().signal, 'access', { resolver });
  await assert.rejects(client.request('/slow', undefined, 30), error => error.kind === 'remote');
  const controller = new AbortController();
  const aborting = new Client(origin, 'a.b.c', controller.signal, 'access', { resolver });
  setTimeout(() => controller.abort(new Error('CLI operation timed out')), 20);
  await assert.rejects(aborting.request('/slow'), error => error.kind === 'remote' && error.message === 'CLI operation timed out');
});

test('IP-first HTTPS validates the origin certificate, sends SNI, and keeps Host', async t => {
  const seen = {};
  const server = https.createServer({
    pfx: PFX,
    passphrase: 'fixture',
    SNICallback(servername, callback) {
      seen.sni = servername;
      callback(null, tls.createSecureContext({ pfx: PFX, passphrase: 'fixture' }));
    },
  }, (request, response) => {
    seen.host = request.headers.host;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const port = server.address().port;
  const origin = `https://fixture.test:${port}`;
  let lookups = 0;
  const resolver = createOriginResolver({
    enabled: true,
    lookup: async () => {
      lookups++;
      return [{ address: '127.0.0.1', family: 4 }];
    },
    readPersisted: async () => null,
    writePersisted: async () => {},
  });
  const untrusted = new Client(origin, 'a.b.c', new AbortController().signal, 'access', { resolver });
  await assert.rejects(untrusted.request('/api/hosts'), error => error.kind === 'remote');
  const client = new Client(origin, 'a.b.c', new AbortController().signal, 'access', { resolver, agentOptions: { ca: CERT_PEM } });
  assert.deepEqual(await client.request('/api/hosts'), { ok: true });
  assert.equal(seen.sni, 'fixture.test');
  assert.equal(seen.host, `fixture.test:${port}`);
  assert.equal(lookups, 1);
});
