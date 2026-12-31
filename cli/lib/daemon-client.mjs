/**
 * CLI 侧常驻连接池 daemon 客户端（S18）。
 *
 * 按需发现/拉起本地 daemon，并把 HTTP JSON 请求与 WebSocket 升级经 daemon
 * 中继以复用其 keep-alive/TLS 会话/DNS 缓存；任何 daemon 不可用、IPC 报错或
 * 协议版本不匹配都通过抛出 {@link DaemonUnavailableError} 让调用方无缝回退
 * 到现有直连路径，行为、输出与错误码不变。
 */

import { readFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import net from 'node:net';
import WebSocket from 'ws';
import {
  daemonFingerprint, daemonIdleMs, daemonPortPath, daemonSocketPath,
  daemonTokenPath, DAEMON_START_TIMEOUT_MS, DAEMON_VERSION,
  DAEMON_WS_HANDSHAKE_TIMEOUT_MS, DAEMON_WS_MAX_PAYLOAD,
} from './daemon.mjs';
import { cliError } from './errors.mjs';

const IPC_HANDSHAKE_TIMEOUT_MS = 15_000;
const IPC_POLL_INTERVAL_MS = 50;

export class DaemonUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DaemonUnavailableError';
    this.daemonUnavailable = true;
  }
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

class DaemonResponseHeaders {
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

/** 与 transport.mjs 的 TransportResponse 行为一致的 daemon 响应包装。 */
export class DaemonResponse {
  constructor(value, url, signal) {
    this.status = Number(value.status) || 0;
    this.statusText = value.statusText ?? '';
    this.headers = new DaemonResponseHeaders(value.headers ?? {});
    this.url = String(url);
    this.redirected = value.redirected === true;
    this.signal = signal;
    this._body = Buffer.from(value.body ?? '', 'base64');
    this.body = { cancel: () => {} };
  }
  get ok() { return this.status >= 200 && this.status < 300; }
  bytes() { return Promise.resolve(this._body); }
  text() { return Promise.resolve(this._body.toString('utf8')); }
  json() { return Promise.resolve(JSON.parse(this._body.toString('utf8'))); }
  arrayBuffer() {
    return Promise.resolve(this._body.buffer.slice(this._body.byteOffset, this._body.byteOffset + this._body.byteLength));
  }
}

/** daemon 是否启用：`--no-daemon` / `EDGESSH_NO_DAEMON=1` 强制关闭；测试默认关闭。 */
export function daemonEnabled(env = process.env, options = {}) {
  if (options.noDaemon === true) return false;
  if (env.EDGESSH_NO_DAEMON === '1') return false;
  if (env.EDGESSH_DAEMON === '1') return true;
  if (env.NODE_TEST_CONTEXT) return false;
  return true;
}

const DAEMON_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

function canonicalTokenChar(char) {
  switch (char) {
    case '0': return '0';
    case '1': return '1';
    case '2': return '2';
    case '3': return '3';
    case '4': return '4';
    case '5': return '5';
    case '6': return '6';
    case '7': return '7';
    case '8': return '8';
    case '9': return '9';
    case 'a': return 'a';
    case 'b': return 'b';
    case 'c': return 'c';
    case 'd': return 'd';
    case 'e': return 'e';
    case 'f': return 'f';
    default: return null;
  }
}

/**
 * 严格校验并规范化 daemon IPC token：只接受 64 位小写十六进制。
 * 通过逐字符白名单重建返回值，既拒绝异常内容，也切断文件原始字节到网络请求的直接数据流。
 */
export function normalizeToken(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!DAEMON_TOKEN_PATTERN.test(text)) return null;
  let token = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = canonicalTokenChar(text[index]);
    if (char === null) return null;
    token += char;
  }
  return token;
}

async function readSmall(path) {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch {
    return null;
  }
}

function httpRequestOverSocket(socketPath, path, method, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    let request;
    try {
      request = http.request({
        socketPath,
        path,
        method,
        headers,
        ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      }, response => {
        const chunks = [];
        let total = 0;
        response.on('data', chunk => { chunks.push(chunk); total += chunk.length; });
        response.on('end', () => finish(null, { status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks, total) }));
        response.on('error', error => finish(error));
      });
    } catch (error) {
      finish(error);
      return;
    }
    const timer = setTimeout(() => finish(new DaemonUnavailableError('daemon IPC timed out')), (timeoutMs || IPC_HANDSHAKE_TIMEOUT_MS) + 3_000);
    timer.unref?.();
    request.on('error', error => finish(error));
    request.end(body ?? undefined);
  });
}

function readInfoFromResponse(response) {
  try {
    const value = JSON.parse(response.body.toString('utf8'));
    return plainObject(value);
  } catch {
    return null;
  }
}

function isSocketError(error) {
  return error instanceof DaemonUnavailableError || (error && (error.code === 'ECONNREFUSED' || error.code === 'ENOENT'
    || error.code === 'ECONNRESET' || error.code === 'EPIPE' || error.code === 'ENOTFOUND'));
}

function socketAlive(socketPath, timeoutMs = 200) {
  return new Promise(resolve => {
    let settled = false;
    const socket = net.connect(socketPath);
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.on('error', () => {});
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (timer.unref) timer.unref();
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export class DaemonClient {
  constructor({ env, token, socketPath, port, cliVersion, fingerprint, pid }) {
    this.env = env;
    this.token = token;
    this.socketPath = socketPath;
    this.port = port;
    this.cliVersion = cliVersion;
    this.fingerprint = fingerprint;
    this.pid = pid;
    this._stale = false;
  }

  static async discover(env = process.env, options = {}) {
    const socketPath = options.socketPath ?? daemonSocketPath(env);
    const portPath = options.portPath ?? daemonPortPath(env);
    const tokenPath = options.tokenPath ?? daemonTokenPath(env);
    const [rawToken, portText, currentVersion, currentFingerprint] = await Promise.all([
      readSmall(tokenPath),
      readSmall(portPath),
      Promise.resolve(options.cliVersion ?? ''),
      Promise.resolve(options.fingerprint ?? daemonFingerprint(env)),
    ]);
    const token = normalizeToken(rawToken);
    if (!token || portText === null) return null;
    let info;
    try {
      const response = await httpRequestOverSocket(socketPath, '/v1/info', 'GET', { 'x-edgessh-token': token }, undefined, IPC_HANDSHAKE_TIMEOUT_MS);
      info = response.status === 200 ? readInfoFromResponse(response) : null;
    } catch {
      info = null;
    }
    if (!info || info.ok !== true || info.version !== DAEMON_VERSION) return null;
    const wsPort = Number(info.wsPort);
    if (!Number.isInteger(wsPort) || wsPort < 1 || wsPort > 65535) return null;
    // CLI 版本或配置变化时，让旧 daemon 退出并返回 null，由调用方拉起新实例。
    const matches = (info.cliVersion === currentVersion) && (info.fingerprint === currentFingerprint);
    if (!matches) {
      await DaemonClient.shutdown(socketPath, token, currentVersion);
      return null;
    }
    return new DaemonClient({
      env, token, socketPath, port: wsPort,
      cliVersion: info.cliVersion, fingerprint: info.fingerprint, pid: info.pid,
    });
  }

  static async shutdown(socketPath, token, cliVersion) {
    try {
      await httpRequestOverSocket(socketPath, '/v1/shutdown', 'POST', { 'x-edgessh-token': token }, undefined, 500);
    } catch {
      /* 旧 daemon 可能已退出 */
    }
    const deadline = Date.now() + 600;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
      if (!(await socketAlive(socketPath))) return;
    }
  }

  static async spawn(env = process.env, options = {}) {
    const daemonPath = fileURLToPath(new URL('./daemon.mjs', import.meta.url));
    const childEnv = { ...process.env, ...env };
    if (options.cliVersion) childEnv.EDGESSH_CLI_VERSION = options.cliVersion;
    let child;
    try {
      child = spawn(process.execPath, [daemonPath], {
        env: childEnv,
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      });
    } catch {
      return null;
    }
    child.unref();
    return child;
  }

  /** 发现或按需拉起 daemon；成功返回实例，失败/不可用返回 null（调用方回退直连）。 */
  static async ensure(env = process.env, options = {}) {
    if (!daemonEnabled(env, options)) return null;
    const fingerprintEnv = options.cliVersion ? { ...env, EDGESSH_CLI_VERSION: options.cliVersion } : env;
    const fingerprint = options.fingerprint ?? daemonFingerprint(fingerprintEnv);
    const opts = { ...options, fingerprint };
    let instance = await DaemonClient.discover(env, opts);
    if (instance) return instance;
    // 清理可能残留的过期文件后拉起新 daemon。
    try {
      const portPath = options.portPath ?? daemonPortPath(env);
      const tokenPath = options.tokenPath ?? daemonTokenPath(env);
      await Promise.all([rm(portPath, { force: true }), rm(tokenPath, { force: true })]);
    } catch { /* best effort */ }
    await DaemonClient.spawn(env, opts);
    const deadline = Date.now() + (options.startTimeoutMs ?? DAEMON_START_TIMEOUT_MS);
    while (Date.now() < deadline) {
      instance = await DaemonClient.discover(env, opts);
      if (instance) return instance;
      await new Promise(resolve => setTimeout(resolve, IPC_POLL_INTERVAL_MS));
    }
    // 启动超时：daemon 可能仍在后台启动，调用方回退直连；下次调用可复用。
    return null;
  }

  async request({ origin, path, method, headers, body, timeoutMs = 0 }) {
    const payload = {
      origin, path, method,
      headers,
      body: body == null ? null : (Buffer.isBuffer(body) ? body.toString('base64') : Buffer.from(body).toString('base64')),
      timeoutMs,
    };
    let response;
    try {
      response = await httpRequestOverSocket(this.socketPath, '/v1/request', 'POST', {
        'content-type': 'application/json',
        'x-edgessh-token': this.token,
      }, JSON.stringify(payload), timeoutMs);
    } catch (error) {
      if (isSocketError(error)) {
        this._stale = true;
        throw new DaemonUnavailableError(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
    let value;
    try {
      value = JSON.parse(response.body.toString('utf8'));
    } catch {
      throw new DaemonUnavailableError('daemon IPC returned an invalid response');
    }
    if (response.status === 401) {
      this._stale = true;
      throw new DaemonUnavailableError('daemon rejected the IPC token');
    }
    if (value?.ok !== true) {
      // daemon 已把请求发给上游但上游失败：这是真实结果，由调用方按直连语义处理。
      const error = new Error(value?.error ?? 'daemon request failed');
      error.daemonError = true;
      throw error;
    }
    return value;
  }

  /**
   * 打开经 daemon 中继的 WebSocket：同步返回已创建的 ws 与就绪 Promise，
   * 让调用方先挂载 Channel 再等待 open，避免丢失上游在握手后立即发送的首帧。
   */
  openWs(origin, url, headers) {
    const info = { origin, path: url.pathname + url.search, headers };
    const upstream = Buffer.from(JSON.stringify(info), 'utf8').toString('base64url');
    const target = `ws://127.0.0.1:${this.port}/v1/ws?upstream=${encodeURIComponent(upstream)}`;
    const ws = new WebSocket(target, {
      headers: { 'x-edgessh-token': this.token },
      followRedirects: false,
      handshakeTimeout: DAEMON_WS_HANDSHAKE_TIMEOUT_MS,
      maxPayload: DAEMON_WS_MAX_PAYLOAD,
    });
    const ready = new Promise((resolve, reject) => {
      let settled = false;
      const done = (error, value) => {
        if (settled) return;
        settled = true;
        ws.off('open', onOpen);
        ws.off('unexpected-response', onUnexpected);
        ws.off('error', onError);
        ws.off('close', onClose);
        if (error) reject(error);
        else resolve(value);
      };
      const onOpen = () => done(null, ws);
      const onUnexpected = (_request, response) => {
        response.resume();
        const status = response.statusCode;
        const daemonHeader = response.headers['x-edgessh-daemon'];
        // 取消连接前先吸收 ws 的 abort error，避免 nextTick 上的未处理 error 事件。
        ws.on('error', () => {});
        try { ws.terminate(); } catch { /* closed */ }
        if (daemonHeader === 'fallback' || daemonHeader === 'auth') {
          this._stale = true;
          done(new DaemonUnavailableError('daemon WS relay unavailable'));
          return;
        }
        const refreshable = status === 401 || status === 403 || (status >= 300 && status < 400);
        done(cliError('auth', `WebSocket authentication/upgrade failed (HTTP ${status}); run edgessh login if expired`, refreshable ? { authRefreshable: true } : {}));
      };
      const onError = error => {
        this._stale = true;
        done(new DaemonUnavailableError(error instanceof Error ? error.message : String(error)));
      };
      const onClose = code => {
        if (settled) return;
        this._stale = true;
        done(new DaemonUnavailableError(`daemon WS closed before completion (${code})`));
      };
      ws.once('open', onOpen);
      ws.once('unexpected-response', onUnexpected);
      ws.once('error', onError);
      ws.once('close', onClose);
    });
    return { ws, ready };
  }

  get unavailable() {
    return this._stale;
  }

  /** 版本指纹（用于 daemon-client 层判断，保持与 daemon.mjs 一致）。 */
  static fingerprint(env = process.env) {
    return daemonFingerprint(env);
  }

  static idleMs(env = process.env) {
    return daemonIdleMs(env);
  }
}
