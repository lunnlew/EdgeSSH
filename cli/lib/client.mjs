import WebSocket from 'ws';
import http from 'node:http';
import https from 'node:https';
import { cliError, withErrorKind } from './errors.mjs';

/** 网络/WebSocket 传输中断可重新连接后继续；协议错误与认证失败不重试。 */
function retryableError(message) {
  return cliError('remote', message, { retryable: true });
}

/** 将服务端 error/sftp_error 帧转为带分类和原始细节的 Error。 */
export function messageError(message) {
  const text = typeof message.message === 'string' && message.message ? message.message : 'EdgeSSH operation failed';
  if (message.type === 'sftp_error') {
    return cliError('remote', text, {
      sftp: true,
      ...(typeof message.operation === 'string' ? { operation: message.operation } : {}),
      ...(message.code === undefined ? {} : { code: message.code }),
      ...(message.reason === undefined ? {} : { reason: message.reason }),
      ...(message.conflict === true ? { conflict: true } : {}),
    });
  }
  // 后端仅在不可重试（认证/密钥交换缺陷）时发送 retryable:false；缺省表示可重连重试。
  const retryable = message.retryable !== false;
  return cliError(retryable ? 'remote' : 'auth', text, {
    ...(typeof message.event === 'string' ? { event: message.event } : {}),
    retryable,
  });
}

export class Channel {
  constructor(ws, signal) {
    this.ws = ws;
    this.queue = [];
    this.bytes = 0;
    this.waiter = null;
    this.failure = null;
    ws.on('message', (data, binary) => {
      let value;
      try { value = binary ? Buffer.from(data) : JSON.parse(data.toString()); }
      catch { this.fail(cliError('remote', 'Invalid EdgeSSH WebSocket message')); this.close(); return; }
      if (this.waiter) { const waiter = this.waiter; this.waiter = null; waiter.resolve(value); }
      else {
        this.bytes += data.length;
        if (this.bytes > 32 * 1024 * 1024) { this.fail(cliError('remote', 'WebSocket receive buffer exceeded')); this.close(); }
        else { this.queue.push({ value, size: data.length }); if (this.bytes > 4 * 1024 * 1024) ws.pause(); }
      }
    });
    ws.on('error', () => this.fail(retryableError('WebSocket transport failed')));
    ws.on('unexpected-response', (_request, response) => {
      response.resume();
      this.fail(cliError('auth', `WebSocket authentication/upgrade failed (HTTP ${response.statusCode}); run edgessh login if expired`));
      ws.terminate();
    });
    ws.on('close', code => { clearInterval(this.heartbeat); signal?.removeEventListener('abort', this.abort); this.fail(retryableError(`Connection closed before completion (${code})`)); });
    this.abort = () => { this.fail(signal.reason || new Error('Interrupted')); this.close(); };
    signal?.addEventListener('abort', this.abort, { once: true });
    if (signal?.aborted) this.abort();
    let alive = true;
    ws.on('pong', () => { alive = true; });
    this.heartbeat = setInterval(() => {
      if (!alive) { this.fail(retryableError('WebSocket heartbeat timed out')); return this.close(); }
      alive = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 25_000);
    this.heartbeat.unref();
  }
  fail(error) { this.failure ||= error; if (this.waiter) { this.waiter.reject(this.failure); this.waiter = null; } }
  next() {
    const item = this.queue.shift();
    if (item) { this.bytes -= item.size; if (this.bytes < 1024 * 1024) this.ws.resume(); return Promise.resolve(item.value); }
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => { this.waiter = { resolve, reject }; });
  }
  send(value) {
    if (this.ws.readyState !== WebSocket.OPEN) throw retryableError('Connection is closed');
    this.ws.send(Buffer.isBuffer(value) ? value : JSON.stringify(value));
  }
  close() {
    clearInterval(this.heartbeat);
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.close(1000, 'CLI operation finished');
      const timer = setTimeout(() => this.ws.terminate(), 1000); timer.unref();
      this.ws.once('close', () => clearTimeout(timer));
    } else if (this.ws.readyState !== WebSocket.CLOSED) this.ws.terminate();
  }
  async until(type, onMessage, accept) {
    for (;;) {
      const message = await this.next();
      if (message.type === 'error' || message.type === 'sftp_error') throw messageError(message);
      if (message.type === type && (!accept || accept(message))) return message;
      await onMessage?.(message);
    }
  }
}
export class Client {
  constructor(origin, token, signal, mode = 'access') {
    this.origin = origin;
    this.signal = signal;
    this.headers = mode === 'bearer'
      ? { Origin: origin, Authorization: `Bearer ${token}` }
      : { Origin: origin, Cookie: `CF_Authorization=${token}`, 'cf-access-token': token };
    this.channels = [];
  }
  async request(path, body) {
    let response;
    try {
      response = await fetch(`${this.origin}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...this.headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual', signal: AbortSignal.any([this.signal, AbortSignal.timeout(15_000)]),
      });
    } catch (error) {
      // 超时/中断由调用方的信号处理决定最终退出码；网络失败仍归为 remote。
      throw withErrorKind(error, 'remote');
    }
    if (response.status >= 300 && response.status < 400 || response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw cliError('auth', 'Login is required or expired; run edgessh login --url <site>');
    }
    if (!response.headers.get('content-type')?.includes('application/json')) { await response.body?.cancel(); throw cliError('remote', 'Expected an EdgeSSH JSON response; check the site URL and login mode'); }
    let result;
    try { result = await response.json(); }
    catch (error) { throw withErrorKind(error, 'remote'); }
    if (!response.ok) throw cliError('remote', result.error || `HTTP ${response.status}`);
    return result;
  }
  async open(path) {
    let url;
    try { url = new URL(path, this.origin); }
    catch (error) { throw withErrorKind(error, 'remote'); }
    if (url.origin !== this.origin || !['/api/ssh', '/api/sftp'].includes(url.pathname)) throw cliError('remote', 'Invalid WebSocket attachment URL');
    // ws 自带 createConnection；显式使用全局 Agent，才能沿用 Node 配置的环境代理。
    const agent = url.protocol === 'https:' ? https.globalAgent : http.globalAgent;
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try {
      ws = new WebSocket(url, { agent, headers: this.headers, followRedirects: false, handshakeTimeout: 15_000, maxPayload: 4 * 1024 * 1024 });
    } catch (error) {
      throw withErrorKind(error, 'remote');
    }
    const channel = new Channel(ws, this.signal);
    this.channels.push(channel);
    await new Promise((resolve, reject) => {
      const opened = () => { cleanup(); resolve(); };
      const error = () => { cleanup(); reject(channel.failure || cliError('remote', 'WebSocket connection failed')); };
      const cleanup = () => { ws.off('open', opened); ws.off('error', error); ws.off('close', error); };
      ws.once('open', opened); ws.once('error', error); ws.once('close', error);
    });
    return channel;
  }
  close() { for (const channel of this.channels.reverse()) channel.close(); }
}
