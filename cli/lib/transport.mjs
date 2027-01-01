import { promises as dns } from 'node:dns';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net, { isIP } from 'node:net';
import tls from 'node:tls';

/** DNS 结果进程内缓存与持久化 TTL（S13）。 */
export const DNS_CACHE_TTL_MS = 10 * 60 * 1000;
export const DNS_CACHE_CLOCK_SKEW_MS = 60 * 1000;
/** Happy Eyeballs 错峰延迟：首选地址 250ms 未连通则同时尝试下一候选。 */
export const HAPPY_EYEBALLS_DELAY_MS = 250;
export const MAX_RESPONSE_BYTES = 256 * 1024 * 1024;
export const AGENT_SIGNAL_OPTION = '__edgesshSignal';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HTTP_ONLY_OPTION_KEYS = [
  '_agentKey', '_defaultAgent', 'agent', 'headers', 'method', 'path', 'pathname', 'search', 'href',
  'hash', 'protocol', 'encoding', 'keepAlive', 'keepAliveInitialDelay', 'noDelay', 'insecureHTTPParser',
  'joinDuplicateHeaders', 'maxHeaderSize', 'uniqueHeaders', 'setHost', 'defaultPort',
];

export function dnsCacheEnabled(env = process.env) {
  const raw = env?.EDGESSH_DNS_CACHE;
  if (raw === undefined || raw === null || raw === '') return true;
  return !/^(0|false|no|off)$/i.test(String(raw).trim());
}

export function dnsCachePath(env = process.env) {
  const base = env?.EDGESSH_CONFIG || join(env?.XDG_CONFIG_HOME || join(homedir(), '.config'), 'edgessh', 'config.json');
  return `${base}.dns-cache.json`;
}

export function normalizeHostname(value) {
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

export function originHostname(origin) {
  return normalizeHostname((origin instanceof URL ? origin : new URL(origin)).hostname);
}

/** IPv4 优先、IPv6 次选，各自保持系统返回顺序并去重。 */
export function orderAddresses(addresses) {
  const seen = new Set();
  const v4 = [];
  const v6 = [];
  for (const item of addresses ?? []) {
    const address = typeof item === 'string' ? item : item?.address;
    if (typeof address !== 'string' || !address) continue;
    const family = item?.family === 4 || item?.family === 6
      ? item.family
      : (isIP(address) === 6 || address.includes(':') ? 6 : 4);
    const key = `${family}:${address}`;
    if (seen.has(key)) continue;
    seen.add(key);
    (family === 4 ? v4 : v6).push({ address, family });
  }
  return [...v4, ...v6];
}

function validAddressEntries(value) {
  if (!Array.isArray(value)) return null;
  const list = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const { address } = item;
    if (typeof address !== 'string' || isIP(address) === 0) continue;
    const family = isIP(address);
    list.push({ address, family });
  }
  const ordered = orderAddresses(list);
  return ordered.length ? ordered : null;
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

export async function readPersistedDnsCache(origin, options = {}) {
  const { path = dnsCachePath(options.env), now = Date.now(), ttlMs = DNS_CACHE_TTL_MS } = options;
  let parsed;
  try { parsed = JSON.parse(await readFile(path, 'utf8')); }
  catch { return null; }
  const origins = plainObject(plainObject(parsed)?.origins);
  if (!origins || !Object.hasOwn(origins, origin)) return null;
  const entry = plainObject(origins[origin]);
  if (!entry) return null;
  const resolvedAt = entry.resolvedAt;
  if (typeof resolvedAt !== 'number' || !Number.isFinite(resolvedAt)) return null;
  if (resolvedAt > now + DNS_CACHE_CLOCK_SKEW_MS) return null;
  if (now - resolvedAt >= ttlMs) return null;
  const addresses = validAddressEntries(entry.addresses);
  if (!addresses) return null;
  return { addresses, resolvedAt };
}

export async function writePersistedDnsCache(origin, entry, options = {}) {
  const { path = dnsCachePath(options.env), now = Date.now(), ttlMs = DNS_CACHE_TTL_MS } = options;
  let existing = {};
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    existing = plainObject(plainObject(parsed)?.origins) ?? {};
  } catch { /* 缓存损坏时重建 */ }
  const origins = {};
  for (const [key, value] of Object.entries(existing)) {
    const item = plainObject(value);
    if (!item || typeof item.resolvedAt !== 'number' || !Number.isFinite(item.resolvedAt)) continue;
    if (now - item.resolvedAt >= ttlMs || item.resolvedAt > now + DNS_CACHE_CLOCK_SKEW_MS) continue;
    const addresses = validAddressEntries(item.addresses);
    if (addresses && key !== origin) origins[key] = { addresses, resolvedAt: item.resolvedAt };
  }
  origins[origin] = { addresses: validAddressEntries(entry.addresses) ?? [], resolvedAt: entry.resolvedAt };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ version: 1, origins }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
    if (process.platform !== 'win32') await chmod(path, 0o600);
  } finally { await rm(temporary, { force: true }); }
}

export function createOriginResolver(options = {}) {
  const env = options.env ?? process.env;
  const enabled = options.enabled ?? dnsCacheEnabled(env);
  const ttlMs = options.ttlMs ?? DNS_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  const lookup = options.lookup ?? ((hostname, lookupOptions) => dns.lookup(hostname, lookupOptions));
  const cachePath = options.cachePath ?? dnsCachePath(env);
  const readPersisted = options.readPersisted ?? ((origin, at) => readPersistedDnsCache(origin, { path: cachePath, now: at, ttlMs }));
  const writePersisted = options.writePersisted ?? ((origin, entry, at) => writePersistedDnsCache(origin, entry, { path: cachePath, now: at, ttlMs }));
  const memory = options.memory ?? new Map();
  const pending = options.pending ?? new Map();

  async function resolve(origin) {
    const hostname = originHostname(origin);
    if (!hostname || isIP(hostname) !== 0) return [{ address: hostname, family: isIP(hostname) || 4 }];
    if (!enabled) {
      const addresses = orderAddresses(await lookup(hostname, { all: true }));
      if (!addresses.length) throw new Error(`DNS lookup returned no addresses for ${hostname}`);
      return addresses;
    }
    const at = now();
    const cached = memory.get(origin);
    if (cached && at - cached.resolvedAt < ttlMs) return cached.addresses;
    if (cached) memory.delete(origin);
    const inflight = pending.get(origin);
    if (inflight) return inflight;
    const resolving = (async () => {
      try {
        const persisted = await readPersisted(origin, at);
        if (persisted && at - persisted.resolvedAt < ttlMs) {
          memory.set(origin, persisted);
          return persisted.addresses;
        }
      } catch { /* 读取持久化缓存失败时重新解析 */ }
      const addresses = orderAddresses(await lookup(hostname, { all: true }));
      if (!addresses.length) throw new Error(`DNS lookup returned no addresses for ${hostname}`);
      const entry = { addresses, resolvedAt: at };
      memory.set(origin, entry);
      try { await writePersisted(origin, entry, at); } catch { /* 缓存写入失败仅本进程复用 */ }
      return addresses;
    })();
    pending.set(origin, resolving);
    try { return await resolving; }
    finally { pending.delete(origin); }
  }

  function clear(origin) {
    if (origin === undefined) { memory.clear(); pending.clear(); }
    else { memory.delete(origin); pending.delete(origin); }
  }

  return { enabled, ttlMs, resolve, clear, cachePath };
}

export const defaultDnsResolver = createOriginResolver();

export async function clearDnsCache(options = {}) {
  const env = options.env ?? process.env;
  defaultDnsResolver.clear(options.origin);
  try { await rm(dnsCachePath(env), { force: true }); } catch { /* 尽力而为 */ }
}

/** Node 24.5+ 环境代理开关或 --use-env-proxy。 */
export function envProxyModeEnabled(env = process.env, execArgv = process.execArgv) {
  const flag = env?.NODE_USE_ENV_PROXY;
  if (typeof flag === 'string' && /^(1|true|yes|on)$/i.test(flag.trim())) return true;
  return (execArgv ?? []).some(arg => arg === '--use-env-proxy' || arg.startsWith('--use-env-proxy='));
}

function noProxyMatches(hostname, port, noProxy) {
  if (typeof noProxy !== 'string' || !noProxy.trim()) return false;
  const host = hostname.toLowerCase();
  for (const rawEntry of noProxy.split(',')) {
    let entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let entryPort = null;
    const portIndex = entry.lastIndexOf(':');
    if (portIndex > 0 && !entry.includes(']') && /^\d+$/.test(entry.slice(portIndex + 1))) {
      entryPort = entry.slice(portIndex + 1);
      entry = entry.slice(0, portIndex);
    }
    if (entryPort && String(port) !== entryPort) continue;
    if (entry.startsWith('[') && entry.endsWith(']')) entry = entry.slice(1, -1);
    if (entry.startsWith('.')) {
      if (host === entry.slice(1) || host.endsWith(entry)) return true;
    } else if (host === entry || host.endsWith(`.${entry}`)) return true;
  }
  return false;
}

export function envProxyFor(url, env = process.env, execArgv = process.execArgv) {
  if (!envProxyModeEnabled(env, execArgv)) return null;
  const target = url instanceof URL ? url : new URL(url);
  const hostname = normalizeHostname(target.hostname);
  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  const noProxy = env.NO_PROXY ?? env.no_proxy;
  if (noProxyMatches(hostname, port, noProxy)) return null;
  const proxy = target.protocol === 'https:'
    ? env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy
    : env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;
  return typeof proxy === 'string' && proxy.trim() ? proxy.trim() : null;
}

export function bypassReasonFor(url, options = {}) {
  const target = url instanceof URL ? url : new URL(url);
  const hostname = normalizeHostname(target.hostname);
  const env = options.env ?? process.env;
  const execArgv = options.execArgv ?? process.execArgv;
  if (isIP(hostname) !== 0) return 'ip-literal';
  if (!dnsCacheEnabled(env)) return 'dns-cache-disabled';
  if (envProxyFor(target, env, execArgv)) return 'environment-proxy';
  return null;
}

export function connectionOptionsFor(baseOptions, candidate, hostname, port, useTls) {
  const options = { ...(baseOptions ?? {}) };
  for (const key of HTTP_ONLY_OPTION_KEYS) delete options[key];
  delete options.lookup;
  delete options.autoSelectFamily;
  delete options.autoSelectFamilyAttemptTimeout;
  delete options[AGENT_SIGNAL_OPTION];
  options.host = candidate.address;
  options.hostname = candidate.address;
  options.port = port;
  if (candidate.family === 4 || candidate.family === 6) options.family = candidate.family;
  else delete options.family;
  if (useTls) options.servername = hostname;
  else delete options.servername;
  return options;
}

export function createSocketAttempt({ tls: useTls, options, onSocket }) {
  let socket = null;
  let settled = false;
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
  const cleanup = () => {
    if (!socket) return;
    socket.off?.(useTls ? 'secureConnect' : 'connect', onConnect);
    socket.off?.('error', onError);
    socket.off?.('close', onClose);
  };
  const succeed = () => {
    if (settled) return;
    settled = true;
    cleanup();
    resolvePromise(socket);
  };
  const fail = error => {
    if (settled) return;
    settled = true;
    cleanup();
    if (socket) {
      socket.on?.('error', () => {});
      try { socket.destroy(); } catch { /* 已销毁 */ }
    }
    rejectPromise(error);
  };
  const onConnect = () => succeed();
  const onError = error => fail(error);
  const onClose = () => fail(new Error('Connection closed before established'));
  try {
    socket = useTls ? tls.connect(options) : net.connect(options);
  } catch (error) {
    fail(error);
    return { promise, cancel() {} };
  }
  if (typeof onSocket === 'function') {
    try { onSocket(socket); } catch (error) { fail(error); return { promise, cancel() {} }; }
  }
  socket.once(useTls ? 'secureConnect' : 'connect', onConnect);
  socket.once('error', onError);
  socket.once('close', onClose);
  return {
    promise,
    cancel() { fail(new Error('Connection attempt cancelled')); },
  };
}

/**
 * 错峰竞速：首选地址启动后，若 delayMs 内未成功则启动下一候选；
 * 任一候选失败会立即启动下一个；最先成功者胜出并取消其余尝试。
 */
export function raceCandidates(candidates, options = {}) {
  const { connect, delayMs = HAPPY_EYEBALLS_DELAY_MS, timers = { setTimeout, clearTimeout }, signal } = options;
  if (typeof connect !== 'function') throw new TypeError('raceCandidates requires a connect function');
  const list = Array.isArray(candidates) ? candidates : [];
  return new Promise((resolve, reject) => {
    if (list.length === 0) {
      reject(Object.assign(new Error('No addresses to connect'), { code: 'ENOADDR' }));
      return;
    }
    let nextIndex = 0;
    let active = 0;
    let settled = false;
    let timer = null;
    const attempts = new Map();
    const errors = new Array(list.length);
    const clearTimer = () => {
      if (timer !== null) { timers.clearTimeout(timer); timer = null; }
    };
    const cancelAll = () => {
      for (const attempt of attempts.values()) {
        try { attempt.cancel?.(); } catch { /* 已取消 */ }
      }
      attempts.clear();
    };
    const abortError = () => signal?.reason ?? new Error('Connection aborted');
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimer();
      signal?.removeEventListener('abort', onAbort);
      cancelAll();
      reject(abortError());
    };
    const failAll = () => {
      if (settled || active > 0 || nextIndex < list.length) return;
      settled = true;
      clearTimer();
      signal?.removeEventListener('abort', onAbort);
      reject(errors.find(Boolean) ?? new Error('All connection attempts failed'));
    };
    const startNext = () => {
      if (settled) return;
      clearTimer();
      if (nextIndex >= list.length) { failAll(); return; }
      const index = nextIndex++;
      const candidate = list[index];
      let handle;
      try { handle = connect(candidate, index); }
      catch (error) {
        errors[index] = error;
        startNext();
        return;
      }
      const promise = handle && typeof handle.then === 'function' ? handle : handle?.promise;
      const cancel = typeof handle?.cancel === 'function' ? handle.cancel : null;
      active++;
      attempts.set(index, { cancel });
      Promise.resolve(promise).then(socket => {
        if (settled) {
          try { socket?.destroy?.(); } catch { /* 已销毁 */ }
          return;
        }
        attempts.delete(index);
        settled = true;
        clearTimer();
        signal?.removeEventListener('abort', onAbort);
        for (const attempt of attempts.values()) {
          try { attempt.cancel?.(); } catch { /* 已取消 */ }
        }
        attempts.clear();
        resolve({ socket, candidate, index });
      }, error => {
        attempts.delete(index);
        active--;
        if (settled) return;
        errors[index] = error;
        if (nextIndex < list.length) startNext();
        else failAll();
      });
      if (nextIndex < list.length && !settled) {
        timer = timers.setTimeout(() => {
          timer = null;
          if (!settled) startNext();
        }, delayMs);
        if (typeof timer?.unref === 'function') timer.unref();
      }
    };
    if (signal) {
      if (signal.aborted) { reject(abortError()); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    startNext();
  });
}

function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Connection aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Connection aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(value => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

function withTimeoutSignal(signal, timeoutMs, timers = { setTimeout, clearTimeout }) {
  if (!(timeoutMs > 0)) return { signal, cleanup() {} };
  const controller = new AbortController();
  const timer = timers.setTimeout(() => controller.abort(new Error('Connection timed out')), timeoutMs);
  if (typeof timer?.unref === 'function') timer.unref();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  return { signal: combined, cleanup() { timers.clearTimeout(timer); } };
}

export async function connectRacing(context) {
  const {
    origin, hostname, port, tls: useTls, baseOptions = {},
    resolver, connect, delayMs = HAPPY_EYEBALLS_DELAY_MS, timers,
    signal, timeoutMs = 0,
  } = context;
  const effective = withTimeoutSignal(signal, timeoutMs, timers);
  try {
    let primaryError = null;
    let addresses = [];
    if (resolver) {
      try {
        addresses = await awaitWithSignal(resolver.resolve(origin), effective.signal);
      } catch (error) {
        if (effective.signal?.aborted) throw error;
        primaryError = error;
      }
    }
    addresses = orderAddresses(addresses);
    if (addresses.length > 0) {
      try {
        const winner = await raceCandidates(addresses, {
          delayMs,
          timers,
          signal: effective.signal,
          connect: (candidate, index) => {
            const options = connectionOptionsFor(baseOptions, candidate, hostname, port, useTls);
            if (connect) return connect({ candidate, index, options, fallback: false, hostname, port, tls: useTls });
            return createSocketAttempt({ tls: useTls, options });
          },
        });
        return winner.socket;
      } catch (error) {
        if (effective.signal?.aborted) throw error;
        primaryError = error;
      }
    }
    // 全部候选失败或解析失败：回退让系统默认解析以原主机名再试一次。
    const fallbackCandidate = { address: hostname, hostnameFallback: true };
    try {
      const winner = await raceCandidates([fallbackCandidate], {
        delayMs,
        timers,
        signal: effective.signal,
        connect: (candidate, index) => {
          const options = connectionOptionsFor(baseOptions, candidate, hostname, port, useTls);
          if (connect) return connect({ candidate, index, options, fallback: true, hostname, port, tls: useTls });
          return createSocketAttempt({ tls: useTls, options });
        },
      });
      return winner.socket;
    } catch (error) {
      if (effective.signal?.aborted) throw error;
      throw primaryError ?? error ?? new Error(`Unable to connect to ${hostname}:${port}`);
    }
  } finally {
    effective.cleanup();
  }
}

export function createRacingAgent(options = {}) {
  const {
    origin, hostname, port, tls: useTls = false, resolver, connect,
    delayMs = HAPPY_EYEBALLS_DELAY_MS, timers, timeoutMs = 0,
    agentOptions = {},
  } = options;
  const AgentClass = useTls ? https.Agent : http.Agent;
  class RacingAgent extends AgentClass {
    constructor() {
      super({ keepAlive: true, ...agentOptions });
    }
    createConnection(connectionOptions, callback) {
      const signal = connectionOptions?.[AGENT_SIGNAL_OPTION];
      connectRacing({
        origin, hostname, port, tls: useTls, baseOptions: { ...agentOptions, ...connectionOptions },
        resolver, connect, delayMs, timers, timeoutMs, signal,
      }).then(socket => callback(null, socket), error => callback(error));
      return undefined;
    }
  }
  return new RacingAgent();
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some(key => key.toLowerCase() === lower);
}

/**
 * 将请求头规范化到白名单内的固定属性名，避免把不可信输入用作对象属性名
 * （CodeQL js/remote-property-injection），同时保持 CLI 实际使用的请求头集合。
 */
function sanitizeHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const rawName of Object.keys(input)) {
    const rawValue = input[rawName];
    if (rawValue === undefined || rawValue === null) continue;
    const value = Array.isArray(rawValue) ? rawValue.map(String) : String(rawValue);
    switch (String(rawName).toLowerCase()) {
      case 'authorization': out.Authorization = value; break;
      case 'cookie': out.Cookie = value; break;
      case 'origin': out.Origin = value; break;
      case 'cf-access-token': out['cf-access-token'] = value; break;
      case 'content-type': out['Content-Type'] = value; break;
      case 'content-length': out['Content-Length'] = value; break;
      case 'x-step-up-token': out['X-Step-Up-Token'] = value; break;
      case 'accept': out.Accept = value; break;
      case 'accept-encoding': out['Accept-Encoding'] = value; break;
      case 'accept-language': out['Accept-Language'] = value; break;
      case 'user-agent': out['User-Agent'] = value; break;
      case 'cache-control': out['Cache-Control'] = value; break;
      case 'pragma': out.Pragma = value; break;
      case 'host': out.Host = value; break;
      default: break;
    }
  }
  return out;
}

function deleteHeader(headers, name) {
  switch (String(name).toLowerCase()) {
    case 'authorization': delete headers.Authorization; break;
    case 'cookie': delete headers.Cookie; break;
    case 'origin': delete headers.Origin; break;
    case 'cf-access-token': delete headers['cf-access-token']; break;
    case 'content-type': delete headers['Content-Type']; break;
    case 'content-length': delete headers['Content-Length']; break;
    case 'x-step-up-token': delete headers['X-Step-Up-Token']; break;
    default: break;
  }
}

class ResponseHeaders {
  constructor(raw = {}) {
    this.raw = raw;
  }
  get(name) {
    const value = this.raw[String(name).toLowerCase()];
    if (value === undefined) return null;
    return Array.isArray(value) ? value.join(', ') : String(value);
  }
  has(name) {
    return this.get(name) !== null;
  }
  entries() {
    return Object.entries(this.raw).flatMap(([key, value]) => (Array.isArray(value) ? value.map(item => [key, String(item)]) : [[key, String(value)]]));
  }
  [Symbol.iterator]() { return this.entries()[Symbol.iterator](); }
}

class TransportResponse {
  constructor({ res, req, url, signal, maxBytes }) {
    this.status = res.statusCode ?? 0;
    this.statusText = res.statusMessage ?? '';
    this.headers = new ResponseHeaders(res.headers);
    this.url = String(url);
    this.redirected = false;
    this.signal = signal;
    this.maxBytes = maxBytes;
    this._res = res;
    this._req = req;
    this._bodyPromise = null;
    this._discarded = false;
    res.on('error', () => {});
    const cancel = async () => this._discard();
    this.body = { cancel };
  }
  get ok() { return this.status >= 200 && this.status < 300; }
  _discard() {
    if (this._discarded) return;
    this._discarded = true;
    this._req?.destroy?.();
    this._res?.destroy?.();
  }
  _readBody() {
    if (this._bodyPromise) return this._bodyPromise;
    this._bodyPromise = new Promise((resolve, reject) => {
      const res = this._res;
      const chunks = [];
      let total = 0;
      let done = false;
      const cleanup = () => {
        res.off('data', onData);
        res.off('end', onEnd);
        res.off('error', onError);
        res.off('aborted', onAborted);
        this.signal?.removeEventListener('abort', onAbort);
      };
      const fail = error => {
        if (done) return;
        done = true;
        cleanup();
        reject(this.signal?.aborted ? (this.signal.reason ?? error) : error);
      };
      const onData = chunk => {
        total += chunk.length;
        if (this.maxBytes > 0 && total > this.maxBytes) {
          fail(new Error(`Response body exceeds ${this.maxBytes} bytes`));
          this._discard();
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve(Buffer.concat(chunks, total));
      };
      const onError = error => fail(error);
      const onAborted = () => fail(new Error('Response aborted'));
      const onAbort = () => {
        const reason = this.signal.reason ?? new Error('The operation was aborted');
        fail(reason);
        this._discard();
      };
      if (this._discarded) { fail(new Error('Response body cancelled')); return; }
      if (this.signal?.aborted) { onAbort(); return; }
      res.on('data', onData);
      res.on('end', onEnd);
      res.on('error', onError);
      res.on('aborted', onAborted);
      this.signal?.addEventListener('abort', onAbort, { once: true });
      res.resume();
    });
    return this._bodyPromise;
  }
  async bytes() { return this._readBody(); }
  async text() { return (await this._readBody()).toString('utf8'); }
  async json() { return JSON.parse(await this.text()); }
  async arrayBuffer() {
    const buffer = await this._readBody();
    return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  }
  /** 流式读取响应体（不整块缓存）；用于大文件下载，遵循调用方中断信号并在提前结束时销毁响应。 */
  async *stream() {
    if (this._bodyPromise) {
      const buffer = await this._readBody();
      if (buffer.length) yield buffer;
      return;
    }
    if (this._discarded) throw new Error('Response body cancelled');
    const signal = this.signal;
    if (signal?.aborted) {
      this._discard();
      throw signal.reason ?? new Error('The operation was aborted');
    }
    let failure = null;
    const onAbort = () => {
      failure = signal.reason ?? new Error('The operation was aborted');
      this._discard();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for await (const chunk of this._res) {
        if (failure) throw failure;
        if (chunk?.length) yield chunk;
      }
      if (failure) throw failure;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

function performRequest(url, options) {
  const { method, headers, body, signal, agent, maxBytes } = options;
  return new Promise((resolve, reject) => {
    const requestHeaders = { ...(headers ?? {}) };
    let payload;
    if (body !== undefined && body !== null) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
      if (!hasHeader(requestHeaders, 'content-length')) requestHeaders['Content-Length'] = String(payload.length);
    }
    const requestOptions = {
      method,
      headers: requestHeaders,
      agent,
      signal,
      [AGENT_SIGNAL_OPTION]: signal,
    };
    let settled = false;
    let req;
    try {
      req = (url.protocol === 'https:' ? https : http).request(url, requestOptions);
    } catch (error) {
      reject(error);
      return;
    }
    req.once('response', res => {
      if (settled) { res.resume(); return; }
      settled = true;
      resolve(new TransportResponse({ res, req, url, signal, maxBytes }));
    });
    req.once('error', error => {
      if (settled) return;
      settled = true;
      reject(signal?.aborted ? (signal.reason ?? error) : error);
    });
    if (payload !== undefined) req.end(payload);
    else req.end();
  });
}

export class OriginTransport {
  constructor(origin, options = {}) {
    this.origin = origin;
    this.url = new URL(origin);
    this.hostname = normalizeHostname(this.url.hostname);
    this.port = Number(this.url.port) || (this.url.protocol === 'https:' ? 443 : 80);
    this.env = options.env ?? process.env;
    this.execArgv = options.execArgv ?? process.execArgv;
    this.resolver = options.resolver ?? defaultDnsResolver;
    this.connect = options.connect;
    this.delayMs = options.delayMs ?? HAPPY_EYEBALLS_DELAY_MS;
    this.timers = options.timers;
    this.agentOptions = options.agentOptions;
    this.maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
    this.bypassReason = options.bypass === true ? 'forced' : bypassReasonFor(this.url, { env: this.env, execArgv: this.execArgv });
    this.agents = new Map();
  }
  _agent(protocol, options = {}) {
    const useTls = protocol === 'https:' || protocol === 'wss:';
    if (this.bypassReason) return useTls ? https.globalAgent : http.globalAgent;
    const timeoutMs = options.timeoutMs ?? 0;
    const key = `${useTls ? 'tls' : 'tcp'}:${timeoutMs}`;
    let agent = this.agents.get(key);
    if (!agent) {
      agent = createRacingAgent({
        origin: this.origin,
        hostname: this.hostname,
        port: this.port,
        tls: useTls,
        resolver: this.resolver,
        connect: this.connect,
        delayMs: this.delayMs,
        timers: this.timers,
        timeoutMs,
        agentOptions: this.agentOptions,
      });
      this.agents.set(key, agent);
    }
    return agent;
  }
  agentFor(protocol = this.url.protocol) { return this._agent(protocol); }
  wsAgent(protocol = this.url.protocol) { return this._agent(protocol, { timeoutMs: 15_000 }); }
  request(path, options = {}) {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new Error(`Request path must stay on ${this.origin}`);
    return this._requestWithRedirects(url, options, 0);
  }
  // 先检查是否落在直连 IP 优先路径；仅当自定义 Agent 路径生效时走 node:http(s).request。
  async _requestWithRedirects(url, options, redirects) {
    const requestHeaders = sanitizeHeaders(options.headers);
    if (this.bypassReason) {
      const redirect = options.redirect === 'follow' ? 'follow' : 'manual';
      const init = {
        method: options.method ?? 'GET',
        headers: requestHeaders,
        redirect,
        signal: options.signal,
      };
      if (options.body !== undefined) init.body = options.body;
      return fetch(url, init);
    }
    const agent = url.origin === this.origin
      ? this._agent(url.protocol)
      : originTransport(url.origin, { env: this.env, execArgv: this.execArgv }).agentFor(url.protocol);
    const response = await performRequest(url, {
      method: options.method ?? 'GET',
      headers: requestHeaders,
      body: options.body,
      signal: options.signal,
      agent,
      maxBytes: this.maxBytes,
    });
    const redirect = options.redirect ?? 'manual';
    if (redirect === 'follow' && REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      if (location) {
        const maxRedirects = options.maxRedirects ?? 10;
        if (redirects >= maxRedirects) {
          await response.body.cancel();
          throw new Error('Redirect count exceeded');
        }
        await response.body.cancel();
        const nextUrl = new URL(location, url);
        let method = options.method ?? 'GET';
        let body = options.body;
        const headers = { ...requestHeaders };
        const switchToGet = (response.status === 303 && method !== 'GET' && method !== 'HEAD')
          || ((response.status === 301 || response.status === 302) && method === 'POST');
        if (switchToGet) {
          method = 'GET';
          body = undefined;
          deleteHeader(headers, 'content-type');
          deleteHeader(headers, 'content-length');
        }
        if (nextUrl.origin !== url.origin) {
          deleteHeader(headers, 'authorization');
          deleteHeader(headers, 'cookie');
          deleteHeader(headers, 'cf-access-token');
          deleteHeader(headers, 'origin');
        }
        const nextTransport = nextUrl.origin === this.origin
          ? this
          : originTransport(nextUrl.origin, { env: this.env, execArgv: this.execArgv });
        const finalResponse = await nextTransport._requestWithRedirects(
          nextUrl,
          { ...options, method, body, headers },
          redirects + 1,
        );
        finalResponse.redirected = true;
        return finalResponse;
      }
    }
    return response;
  }
}

const defaultTransports = new Map();

export function originTransport(origin, options = {}) {
  const custom = options.resolver || options.connect || options.env || options.execArgv || options.bypass !== undefined
    || options.delayMs !== undefined || options.timers !== undefined || options.maxBytes !== undefined || options.agentOptions !== undefined;
  if (custom) return new OriginTransport(origin, options);
  const url = new URL(origin);
  const reason = bypassReasonFor(url, { env: process.env, execArgv: process.execArgv });
  const key = `${origin}|${reason ?? 'ip-first'}`;
  let transport = defaultTransports.get(key);
  if (!transport) {
    transport = new OriginTransport(origin, { bypass: reason !== null });
    transport.bypassReason = reason;
    defaultTransports.set(key, transport);
  }
  return transport;
}

export function request(origin, options = {}) {
  return originTransport(origin).request(options.path ?? '/', options);
}

export function resetDefaultTransports() {
  defaultTransports.clear();
  defaultDnsResolver.clear();
}
