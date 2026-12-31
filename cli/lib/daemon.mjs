#!/usr/bin/env node
/**
 * EdgeSSH CLI 常驻连接池 daemon（S18）。
 *
 * 单用户、按需启动的本地 daemon：在 CLI 进程之外长期持有到 Worker 边缘的
 * HTTPS keep-alive 连接、TLS 会话缓存与 S13 DNS 缓存，并作为 WebSocket
 * （connect/exec/sftp/forward）的中继，从而跨 CLI 进程复用传输层连接。
 *
 * 安全模型：
 *  - IPC 端点：Unix 域套接字（0700 目录 + 0600 socket）或 Windows 命名管道，
 *    每个连接首帧/头携带随机 token（0600 token 文件）鉴权；
 *  - WS 中继：仅监听 127.0.0.1 回环 TCP 端口，同样要求 token；
 *  - daemon 不落盘明文凭据/令牌：上游请求的认证头只在处理该请求的内存中保留，
 *    请求结束即丢弃；日志不打印 token/凭据。
 */

import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { createSocketAttempt, originTransport } from './transport.mjs';

export const DAEMON_VERSION = '1';
export const DAEMON_DEFAULT_IDLE_MS = 5 * 60 * 1000;
export const DAEMON_WS_MAX_PAYLOAD = 4 * 1024 * 1024;
export const DAEMON_WS_HANDSHAKE_TIMEOUT_MS = 15_000;
export const DAEMON_IPC_MAX_REQUEST_BYTES = 16 * 1024 * 1024;
export const DAEMON_START_TIMEOUT_MS = 1_000;

export function daemonRuntimeDir(env = process.env) {
  if (env.EDGESSH_DAEMON_DIR) return env.EDGESSH_DAEMON_DIR;
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, 'edgessh-daemon');
  return join(env.EDGESSH_CONFIG ? dirname(env.EDGESSH_CONFIG) : join(homedir(), '.config', 'edgessh'), 'daemon');
}

/** 绑定到 CLI 配置文件身份的稳定 hash，避免不同用户/配置的 daemon 相互冲突。 */
export function daemonIdentity(env = process.env) {
  const config = env.EDGESSH_CONFIG || join(homedir(), '.config', 'edgessh', 'config.json');
  return createHash('sha256').update(config).digest('hex').slice(0, 16);
}

export function daemonSocketPath(env = process.env) {
  const id = daemonIdentity(env);
  if (process.platform === 'win32') return `\\\\.\\pipe\\edgessh-${id}`;
  return join(daemonRuntimeDir(env), `edgessh-${id}.sock`);
}

export function daemonPortPath(env = process.env) {
  return join(daemonRuntimeDir(env), `edgessh-${daemonIdentity(env)}.port`);
}

export function daemonTokenPath(env = process.env) {
  return join(daemonRuntimeDir(env), `edgessh-${daemonIdentity(env)}.token`);
}

export function daemonIdleMs(env = process.env) {
  const raw = env.EDGESSH_DAEMON_IDLE_MS;
  if (raw !== undefined && raw !== '') {
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 100) return value;
  }
  return DAEMON_DEFAULT_IDLE_MS;
}

export function daemonFingerprint(env = process.env) {
  // CLI 版本或影响传输层行为的配置变化时重启 daemon，保持复用语义一致。
  const version = env.EDGESSH_CLI_VERSION || '';
  const proxy = [
    env.NODE_USE_ENV_PROXY, env.HTTPS_PROXY, env.HTTP_PROXY, env.ALL_PROXY,
    env.NO_PROXY, env.https_proxy, env.http_proxy, env.all_proxy, env.no_proxy,
  ].filter(Boolean).join('|');
  return createHash('sha256').update(`${DAEMON_VERSION}:${version}:${env.EDGESSH_DNS_CACHE ?? ''}:${proxy}`).digest('hex').slice(0, 16);
}

/** 读取 daemon 进程自身 CLI 版本（package.json），供 CLI 版本校验与重启。 */
export async function daemonCliVersion() {
  try {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
}

function writeRaw(socket, status, message, extraHeaders = '') {
  if (socket.destroyed) return;
  socket.write(`HTTP/1.1 ${status} ${message}\r\n${extraHeaders}Content-Length: 0\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

function pipeMessages(from, to) {
  let closed = false;
  let fromPaused = false;
  let toPaused = false;
  const resumeFrom = () => { if (fromPaused) { fromPaused = false; from.resume(); } };
  const resumeTo = () => { if (toPaused) { toPaused = false; to.resume(); } };
  const cleanup = () => {
    if (closed) return;
    closed = true;
    from.off('message', onFromMessage);
    to.off('message', onToMessage);
    from.off('close', onFromClose);
    to.off('close', onToClose);
    from.off('error', onError);
    to.off('error', onError);
    to._socket?.off('drain', resumeFrom);
    from._socket?.off('drain', resumeTo);
    // 关闭后保留 no-op error 监听，避免对端延迟到达的错误成为未处理事件。
    from.on('error', () => {});
    to.on('error', () => {});
  };
  const onFromMessage = (data, isBinary) => {
    if (to.readyState !== WebSocket.OPEN) return;
    to.send(data, { binary: isBinary });
    if (to._socket?.writableNeedDrain && !fromPaused) { fromPaused = true; from.pause(); }
  };
  const onToMessage = (data, isBinary) => {
    if (from.readyState !== WebSocket.OPEN) return;
    from.send(data, { binary: isBinary });
    if (from._socket?.writableNeedDrain && !toPaused) { toPaused = true; to.pause(); }
  };
  const onFromClose = (code, reason) => {
    if (to.readyState === WebSocket.OPEN) {
      to.close(code, Buffer.isBuffer(reason) ? reason.toString('utf8').slice(0, 123) : String(reason ?? '').slice(0, 123));
    }
  };
  const onToClose = (code, reason) => {
    if (from.readyState === WebSocket.OPEN) {
      from.close(code, Buffer.isBuffer(reason) ? reason.toString('utf8').slice(0, 123) : String(reason ?? '').slice(0, 123));
    }
  };
  const onError = () => {
    try { from.terminate(); } catch { /* already closed */ }
    try { to.terminate(); } catch { /* already closed */ }
  };
  from.on('message', onFromMessage);
  to.on('message', onToMessage);
  from.on('close', onFromClose);
  to.on('close', onToClose);
  from.on('error', onError);
  to.on('error', onError);
  // 当 to 背压时暂停 from；to 的底层 socket 排空后恢复 from。反之亦然。
  to._socket?.on('drain', resumeFrom);
  from._socket?.on('drain', resumeTo);
  return cleanup;
}

function readBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const cleanup = () => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      request.off('aborted', onAborted);
    };
    const fail = error => {
      if (done) return;
      done = true;
      cleanup();
      reject(error);
    };
    const onData = chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(new Error(`IPC request body exceeds ${maxBytes} bytes`));
        request.destroy();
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
    const onAborted = () => fail(new Error('IPC request aborted'));
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
    request.on('aborted', onAborted);
  });
}

function headersToObject(headers) {
  const out = {};
  for (const [key, value] of headers.entries()) {
    out[key] = value;
  }
  return out;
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

/** 启动 daemon；返回句柄供测试内联运行，spawn 入口调用后进入常驻循环。 */
export async function startDaemon(options = {}) {
  const env = options.env ?? process.env;
  const token = options.token ?? randomBytes(32).toString('base64url');
  const idleMs = options.idleMs ?? daemonIdleMs(env);
  const socketPath = options.socketPath ?? daemonSocketPath(env);
  const portPath = options.portPath ?? daemonPortPath(env);
  const tokenPath = options.tokenPath ?? daemonTokenPath(env);
  const onExit = options.onExit;
  const exitOnClose = options.exitOnClose === true;
  const cliVersion = options.cliVersion ?? await daemonCliVersion();
  const fingerprint = options.fingerprint ?? daemonFingerprint(env);
  const active = new Set();
  const stats = { requests: 0, upgrades: 0, authFailures: 0 };

  const runtimeDir = daemonRuntimeDir(env);
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  // 单实例与崩溃残留：IPC 端点仍可连接说明已有 daemon 在运行，不覆盖 token；
  // 反之清理 Unix 上残留的 socket 文件后启动。
  if (await socketAlive(socketPath)) {
    await new Promise(resolve => setTimeout(resolve, 150));
    if (await socketAlive(socketPath)) {
      if (exitOnClose) process.exit(0);
      return null;
    }
  }
  if (process.platform !== 'win32') await rm(socketPath, { force: true }).catch(() => {});
  await writeFile(tokenPath, token, { mode: 0o600, flag: 'w' });
  if (process.platform !== 'win32') await chmod(tokenPath, 0o600);

  const transportByOrigin = new Map();
  const transport = origin => {
    let value = transportByOrigin.get(origin);
    if (!value) {
      // 进程内 TLS 会话票据缓存：按 origin 保存最近一次握手得到的 session，
      // 后续新建 TLS 连接（含 WS 升级）复用会话票据以减少握手 RTT。
      const tlsSessions = new Map();
      const connect = ({ options: baseOptions, tls }) => {
        if (!tls) return createSocketAttempt({ tls: false, options: baseOptions });
        const session = tlsSessions.get(origin);
        const attemptOptions = session ? { ...baseOptions, session } : baseOptions;
        return createSocketAttempt({
          tls: true,
          options: attemptOptions,
          onSocket: socket => {
            const store = () => {
              const next = socket.getSession?.();
              if (Buffer.isBuffer(next) && next.length > 0) tlsSessions.set(origin, next);
            };
            socket.on('session', store);
            socket.once('secureConnect', store);
          },
        });
      };
      const transportOptions = { env, connect };
      if (options.resolver) transportOptions.resolver = options.resolver;
      if (options.agentOptions) transportOptions.agentOptions = options.agentOptions;
      value = originTransport(origin, transportOptions);
      transportByOrigin.set(origin, value);
    }
    return value;
  };

  let exitTimer = null;
  let stopped = false;
  const touch = () => {
    if (stopped) return;
    if (exitTimer) clearTimeout(exitTimer);
    exitTimer = setTimeout(() => { closeDaemon().catch(() => {}); }, idleMs);
    if (exitTimer.unref) exitTimer.unref();
  };
  const closeDaemon = async (code = 0) => {
    if (stopped) return;
    stopped = true;
    if (exitTimer) clearTimeout(exitTimer);
    for (const ws of active) { try { ws.terminate(); } catch { /* closed */ } }
    try { ipcServer.close(); } catch { /* already closed */ }
    try { wsServer.close(); } catch { /* already closed */ }
    try { ipcServer.closeAllConnections?.(); } catch { /* best effort */ }
    try { wsServer.closeAllConnections?.(); } catch { /* best effort */ }
    if (process.platform !== 'win32') {
      try { await rm(socketPath, { force: true }); } catch { /* best effort */ }
    }
    try { await rm(portPath, { force: true }); } catch { /* best effort */ }
    try { await rm(tokenPath, { force: true }); } catch { /* best effort */ }
    onExit?.();
    if (exitOnClose) process.exit(code);
  };

  const tokenMatches = value => typeof value === 'string' && value.length > 0
    && createHash('sha256').update(value).digest().equals(createHash('sha256').update(token).digest());

  const ipcServer = createServer(async (request, response) => {
    if (stopped) { response.writeHead(503); response.end(); return; }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/v1/info') {
      if (!tokenMatches(request.headers['x-edgessh-token'])) {
        stats.authFailures++;
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: 'invalid token' }));
        return;
      }
      touch();
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        ok: true, version: DAEMON_VERSION, cliVersion, fingerprint,
        pid: process.pid, wsPort: wsServer.address()?.port ?? 0,
        stats: { ...stats },
      }));
      return;
    }
    if (url.pathname === '/v1/shutdown') {
      if (!tokenMatches(request.headers['x-edgessh-token'])) {
        stats.authFailures++;
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: 'invalid token' }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.once('finish', () => setImmediate(() => closeDaemon().catch(() => {})));
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/v1/request') {
      if (!tokenMatches(request.headers['x-edgessh-token'])) {
        stats.authFailures++;
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: 'invalid token' }));
        return;
      }
      stats.requests++;
      touch();
      let payload;
      try {
        payload = JSON.parse((await readBody(request, DAEMON_IPC_MAX_REQUEST_BYTES)).toString('utf8'));
      } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'invalid request' }));
        return;
      }
      if (!payload || typeof payload.origin !== 'string' || typeof payload.path !== 'string') {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: 'invalid request payload' }));
        return;
      }
      const controller = new AbortController();
      const abort = () => controller.abort(new Error('IPC client disconnected'));
      response.on('close', abort);
      const timeoutMs = Number.isFinite(payload.timeoutMs) && payload.timeoutMs > 0 ? payload.timeoutMs : 0;
      try {
        const body = typeof payload.body === 'string' && payload.body ? Buffer.from(payload.body, 'base64') : undefined;
        const upstream = transport(payload.origin).request(payload.path, {
          method: payload.method ?? 'GET',
          headers: payload.headers && typeof payload.headers === 'object' ? payload.headers : undefined,
          body,
          redirect: 'manual',
          signal: timeoutMs > 0 ? AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]) : controller.signal,
        });
        const upstreamResponse = await upstream;
        const buffer = Buffer.from(await upstreamResponse.bytes());
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          ok: true,
          status: upstreamResponse.status,
          statusText: upstreamResponse.statusText,
          headers: headersToObject(upstreamResponse.headers),
          body: buffer.toString('base64'),
          redirected: upstreamResponse.redirected === true,
        }));
      } catch (error) {
        if (response.headersSent || response.destroyed) return;
        const reason = error instanceof Error ? error.message : String(error);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: reason, daemonError: true }));
      }
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: false, error: 'not found' }));
  });

  const wsServer = createServer((_request, response) => {
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: false, error: 'not found' }));
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: DAEMON_WS_MAX_PAYLOAD });

  wsServer.on('upgrade', (request, socket, head) => {
    if (stopped) { writeRaw(socket, 503, 'Service Unavailable'); return; }
    if (!tokenMatches(request.headers['x-edgessh-token'])) {
      stats.authFailures++;
      writeRaw(socket, 401, 'Unauthorized', 'X-EdgeSSH-Daemon: auth\r\n');
      return;
    }
    stats.upgrades++;
    let info;
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const encoded = url.searchParams.get('upstream');
      if (!encoded) throw new Error('missing upstream');
      info = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      writeRaw(socket, 400, 'Bad Request');
      return;
    }
    if (!info || typeof info.origin !== 'string' || typeof info.path !== 'string'
      || !info.headers || typeof info.headers !== 'object') {
      writeRaw(socket, 400, 'Bad Request');
      return;
    }
    let upstreamUrl;
    try {
      upstreamUrl = new URL(info.path, info.origin);
    } catch {
      writeRaw(socket, 400, 'Bad Request');
      return;
    }
    if (upstreamUrl.origin !== info.origin) {
      writeRaw(socket, 400, 'Bad Request');
      return;
    }
    let upgraded = false;
    const upstream = new WebSocket(upstreamUrl, {
      agent: transport(info.origin).wsAgent(upstreamUrl.protocol),
      headers: info.headers,
      followRedirects: false,
      handshakeTimeout: DAEMON_WS_HANDSHAKE_TIMEOUT_MS,
      maxPayload: DAEMON_WS_MAX_PAYLOAD,
    });
    upstream.once('open', () => {
      touch();
      wss.handleUpgrade(request, socket, head, local => {
        upgraded = true;
        active.add(upstream);
        active.add(local);
        const cleanup = pipeMessages(upstream, local);
        const onEnd = () => {
          cleanup();
          active.delete(upstream);
          active.delete(local);
        };
        upstream.once('close', onEnd);
        local.once('close', onEnd);
        touch();
      });
    });
    upstream.once('unexpected-response', (_request2, response2) => {
      response2.resume();
      if (!upgraded && !socket.destroyed) writeRaw(socket, response2.statusCode ?? 502, response2.statusMessage ?? 'Bad Gateway');
      upstream.terminate();
    });
    upstream.once('error', () => {
      if (!upgraded && !socket.destroyed) writeRaw(socket, 502, 'Bad Gateway', 'X-EdgeSSH-Daemon: fallback\r\n');
      upstream.terminate();
    });
    upstream.once('close', () => {
      if (!upgraded && !socket.destroyed) writeRaw(socket, 502, 'Bad Gateway', 'X-EdgeSSH-Daemon: fallback\r\n');
    });
  });

  touch();
  await new Promise((resolve, reject) => {
    ipcServer.once('error', reject);
    ipcServer.listen(socketPath, () => {
      ipcServer.off('error', reject);
      if (process.platform !== 'win32') chmod(socketPath, 0o600).catch(() => {});
      resolve();
    });
  });
  await new Promise((resolve, reject) => {
    wsServer.once('error', reject);
    wsServer.listen(0, '127.0.0.1', () => {
      wsServer.off('error', reject);
      resolve();
    });
  });
  await writeFile(portPath, String(wsServer.address().port), { mode: 0o600 });
  if (process.platform !== 'win32') await chmod(portPath, 0o600);

  return {
    socketPath,
    port: wsServer.address().port,
    token,
    pid: process.pid,
    cliVersion,
    fingerprint,
    stats,
    close: closeDaemon,
    get active() { return active.size; },
  };
}

async function main() {
  const daemon = await startDaemon({ exitOnClose: true });
  if (!daemon) return;
  const shutdown = () => { daemon.close(0).catch(() => process.exit(0)); };
  const crash = () => { daemon.close(1).catch(() => process.exit(1)); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.once('SIGHUP', shutdown);
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);
}

const daemonEntry = process.argv[1] ? resolve(process.argv[1]) : '';
if (daemonEntry && daemonEntry.replace(/\\/g, '/') === fileURLToPath(import.meta.url).replace(/\\/g, '/')) {
  main().catch(error => {
    process.stderr.write(`edgessh daemon failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
