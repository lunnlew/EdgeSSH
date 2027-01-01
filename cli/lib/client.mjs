import WebSocket from 'ws';
import { cliError, hasErrorKind, withErrorKind } from './errors.mjs';
import { AGENT_SIGNAL_OPTION, originTransport } from './transport.mjs';
import { DaemonResponse } from './daemon-client.mjs';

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
      const status = response.statusCode;
      const refreshable = status === 401 || status === 403 || (status >= 300 && status < 400);
      this.fail(cliError('auth', `WebSocket authentication/upgrade failed (HTTP ${status}); run edgessh login if expired`, refreshable ? { authRefreshable: true } : {}));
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
  constructor(origin, token, signal, mode = 'access', options = {}) {
    this.origin = origin;
    this.signal = signal;
    this.refreshAuth = typeof options.refreshAuth === 'function' ? options.refreshAuth : null;
    this.transport = options.transport ?? originTransport(origin, {
      ...(options.resolver !== undefined ? { resolver: options.resolver } : {}),
      ...(options.connect !== undefined ? { connect: options.connect } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.execArgv !== undefined ? { execArgv: options.execArgv } : {}),
      ...(options.delayMs !== undefined ? { delayMs: options.delayMs } : {}),
      ...(options.timers !== undefined ? { timers: options.timers } : {}),
      ...(options.agentOptions !== undefined ? { agentOptions: options.agentOptions } : {}),
    });
    this.setAuth(mode, token);
    this.stepUpToken = null;
    this.channels = [];
    this.daemon = options.daemon ?? null;
  }
  setAuth(mode, token) {
    this.mode = mode;
    this.headers = mode === 'bearer'
      ? { Origin: this.origin, Authorization: `Bearer ${token}` }
      : { Origin: this.origin, Cookie: `CF_Authorization=${token}`, 'cf-access-token': token };
  }
  async withAuthRefresh(operation, allowRetry = true) {
    try { return await operation(); }
    catch (error) {
      if (!allowRetry || !this.refreshAuth || error?.authRefreshable !== true) throw error;
      let next;
      try { next = await this.refreshAuth(); }
      catch { throw error; }
      if (!next || typeof next.token !== 'string' || !next.token || (next.mode !== 'bearer' && next.mode !== 'access')) throw error;
      this.setAuth(next.mode, next.token);
      this.stepUpToken = null;
      return this.withAuthRefresh(operation, false);
    }
  }
  async send(path, body, stepUpToken = null, timeoutMs = 15_000, options = {}) {
    const headers = { ...this.headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) };
    if (stepUpToken) headers['X-Step-Up-Token'] = stepUpToken;
    const direct = () => this.transport.request(path, {
      method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual', signal: AbortSignal.any([this.signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (this.daemon && !options.direct) {
      try {
        const result = await this.daemon.request({
          origin: this.origin, path, method: body === undefined ? 'GET' : 'POST', headers,
          body: body === undefined ? undefined : JSON.stringify(body), timeoutMs,
        });
        return new DaemonResponse(result, new URL(path, this.origin).href, this.signal);
      } catch (error) {
        // daemon 已把请求发给上游：这是真实结果，按直连语义分类，不回退以免重复执行。
        if (error?.daemonError === true) throw withErrorKind(error, 'remote');
        if (!(error?.daemonUnavailable === true)) throw withErrorKind(error, 'remote');
        // daemon 不可用：无缝回退直连。
      }
    }
    try {
      return await direct();
    } catch (error) {
      // 超时/中断由调用方的信号处理决定最终退出码；网络失败仍归为 remote。
      throw withErrorKind(error, 'remote');
    }
  }
  async readJSON(response) {
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      await response.body?.cancel();
      throw cliError('remote', 'Expected an EdgeSSH JSON response; check the site URL and login mode',
        contentType.includes('text/html') ? { authRefreshable: true } : {});
    }
    try { return await response.json(); }
    catch (error) { throw withErrorKind(error, 'remote'); }
  }
  async verifyStepUp() {
    const code = typeof process.env.EDGESSH_STEP_UP_CODE === 'string' ? process.env.EDGESSH_STEP_UP_CODE.trim() : '';
    if (!/^\d{6}$/.test(code)) {
      throw cliError('auth', 'Step-up verification required; set EDGESSH_STEP_UP_CODE to the current 6-digit authenticator code');
    }
    const response = await this.send('/api/security/step-up', { code });
    if (response.status >= 300 && response.status < 400 || response.status === 401) {
      await response.body?.cancel();
      throw cliError('auth', 'Login is required or expired; run edgessh login --url <site>', { authRefreshable: true });
    }
    if (response.status === 403 && !response.headers.get('content-type')?.includes('application/json')) {
      await response.body?.cancel();
      throw cliError('auth', 'Login is required or expired; run edgessh login --url <site>', { authRefreshable: true });
    }
    const result = await this.readJSON(response);
    if (!response.ok) throw cliError('auth', typeof result.error === 'string' && result.error ? result.error : 'Step-up verification failed');
    if (typeof result.token !== 'string' || !result.token) throw cliError('remote', 'Invalid step-up verification response');
    this.stepUpToken = result.token;
    return result.token;
  }
  async request(path, body, timeoutMs = 15_000) {
    return this.withAuthRefresh(() => this.requestOnce(path, body, timeoutMs));
  }
  async requestOnce(path, body, timeoutMs = 15_000) {
    const isAuthStatus = (response) => response.status >= 300 && response.status < 400 || response.status === 401;
    const isNonJSONAuth = (response) => response.status === 403 && !response.headers.get('content-type')?.includes('application/json');
    const authError = (message = 'Login is required or expired; run edgessh login --url <site>') =>
      cliError('auth', message, { authRefreshable: true });
    let response = await this.send(path, body, body === undefined ? null : this.stepUpToken, timeoutMs);
    if (isAuthStatus(response) || isNonJSONAuth(response)) {
      await response.body?.cancel();
      this.stepUpToken = null;
      throw authError();
    }
    let result = await this.readJSON(response);
    if (response.status === 403 && (result.code === 'step_up_required' || result.stepUp === 'otp')) {
      const token = await this.verifyStepUp();
      response = await this.send(path, body, token, timeoutMs);
      if (isAuthStatus(response) || isNonJSONAuth(response)) {
        await response.body?.cancel();
        this.stepUpToken = null;
        throw authError();
      }
      result = await this.readJSON(response);
    }
    if (response.status >= 300 && response.status < 400 || response.status === 401 || response.status === 403) {
      this.stepUpToken = null;
      const message = typeof result.error === 'string' && result.error
        ? result.error : 'Login is required or expired; run edgessh login --url <site>';
      throw authError(message);
    }
    if (!response.ok) throw cliError('remote', result.error || `HTTP ${response.status}`);
    return result;
  }
  /**
   * 下载二进制/文本附件（如录制导出 .cast）：沿用 request 的认证与错误分类，
   * 403 step_up_required 时用 EDGESSH_STEP_UP_CODE 完成 step-up 并重试一次。
   */
  async download(path, timeoutMs = 60_000) {
    return this.withAuthRefresh(() => this.downloadOnce(path, timeoutMs));
  }
  /**
   * 流式下载（如文件夹导出 ZIP）：沿用 auth/step-up 与错误分类，但不整块读入内存。
   * 与 download() 一样直连 transport，避免 daemon 把大文件整包 base64 缓存在 IPC 中。
   */
  async downloadStream(path, timeoutMs = 60_000) {
    return this.withAuthRefresh(() => this.downloadStreamOnce(path, timeoutMs));
  }
  async downloadStreamOnce(path, timeoutMs = 60_000) {
    const isAuthStatus = (response) => response.status >= 300 && response.status < 400 || response.status === 401;
    const isNonJSONAuth = (response) => response.status === 403 && !response.headers.get('content-type')?.includes('application/json');
    const authError = (message = 'Login is required or expired; run edgessh login --url <site>') => {
      this.stepUpToken = null;
      return cliError('auth', message, { authRefreshable: true });
    };
    const discard = async (response) => {
      try { await response.body?.cancel(); } catch { /* best-effort */ }
    };
    let response = await this.send(path, undefined, null, timeoutMs, { direct: true });
    if (isAuthStatus(response) || isNonJSONAuth(response)) {
      await discard(response);
      throw authError();
    }
    if (response.status === 403) {
      const data = await response.json().catch(() => ({}));
      if (data.code === 'step_up_required' || data.stepUp === 'otp') {
        const token = await this.verifyStepUp();
        response = await this.send(path, undefined, token, timeoutMs, { direct: true });
        if (isAuthStatus(response) || isNonJSONAuth(response)) {
          await discard(response);
          throw authError();
        }
      } else {
        this.stepUpToken = null;
        throw authError(typeof data.error === 'string' && data.error ? data.error : 'Access denied');
      }
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const message = typeof data.error === 'string' && data.error ? data.error : `HTTP ${response.status}`;
      if (response.status === 401 || response.status === 403) throw authError(message);
      throw cliError('remote', message, { status: response.status });
    }
    this.stepUpToken = null;
    const disposition = response.headers.get('content-disposition') ?? '';
    const match = /filename="([^"]+)"/.exec(disposition);
    const rawLength = response.headers.get('content-length');
    const lengthText = rawLength === null ? '' : rawLength.trim();
    const contentLength = /^\d+$/.test(lengthText) ? Number(lengthText) : undefined;
    const signal = this.signal;
    return {
      status: response.status,
      filename: match?.[1] ?? 'edgessh-download.bin',
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      ...(Number.isSafeInteger(contentLength) && contentLength >= 0 ? { contentLength } : {}),
      stream: () => this.streamResponse(response, signal),
    };
  }
  async *streamResponse(response, signal) {
    try {
      const reader = response.body && typeof response.body.getReader === 'function' ? response.body.getReader() : null;
      if (reader) {
        try {
          for (;;) {
            if (signal?.aborted) throw signal.reason ?? new Error('Interrupted');
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.length) yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          }
        } finally {
          try { await reader.cancel(); } catch { /* best-effort */ }
          try { reader.releaseLock?.(); } catch { /* already released */ }
        }
        if (signal?.aborted) throw signal.reason ?? new Error('Interrupted');
        return;
      }
      if (typeof response.stream === 'function') {
        yield* response.stream();
        if (signal?.aborted) throw signal.reason ?? new Error('Interrupted');
        return;
      }
      const buffer = Buffer.from(await response.bytes());
      if (buffer.length) yield buffer;
    } catch (error) {
      if (hasErrorKind(error)) throw error;
      throw withErrorKind(error, 'remote');
    }
  }
  async downloadOnce(path, timeoutMs = 60_000) {
    const isAuthStatus = (response) => response.status >= 300 && response.status < 400 || response.status === 401;
    const isNonJSONAuth = (response) => response.status === 403 && !response.headers.get('content-type')?.includes('application/json');
    const authError = (message = 'Login is required or expired; run edgessh login --url <site>') => {
      this.stepUpToken = null;
      return cliError('auth', message, { authRefreshable: true });
    };
    let response = await this.send(path, undefined, null, timeoutMs, { direct: true });
    if (isAuthStatus(response) || isNonJSONAuth(response)) {
      await response.body?.cancel();
      throw authError();
    }
    if (response.status === 403) {
      const data = await response.json().catch(() => ({}));
      if (data.code === 'step_up_required' || data.stepUp === 'otp') {
        const token = await this.verifyStepUp();
        response = await this.send(path, undefined, token, timeoutMs);
        if (isAuthStatus(response) || isNonJSONAuth(response)) {
          await response.body?.cancel();
          throw authError();
        }
      } else {
        this.stepUpToken = null;
        throw authError(typeof data.error === 'string' && data.error ? data.error : 'Access denied');
      }
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const message = typeof data.error === 'string' && data.error ? data.error : `HTTP ${response.status}`;
      if (response.status === 401 || response.status === 403) throw authError(message);
      throw cliError('remote', message);
    }
    this.stepUpToken = null;
    const disposition = response.headers.get('content-disposition') ?? '';
    const match = /filename="([^"]+)"/.exec(disposition);
    return {
      filename: match?.[1] ?? 'edgessh-recording.cast',
      contentType: response.headers.get('content-type') ?? 'application/x-asciicast',
      buffer: Buffer.from(await response.arrayBuffer()),
    };
  }
  async open(path) {
    return this.withAuthRefresh(() => this.openOnce(path));
  }
  async openOnce(path) {
    let url;
    try { url = new URL(path, this.origin); }
    catch (error) { throw withErrorKind(error, 'remote'); }
    if (url.origin !== this.origin || !['/api/ssh', '/api/sftp', '/api/processes'].includes(url.pathname)) throw cliError('remote', 'Invalid WebSocket attachment URL');
    if (this.daemon) {
      let relay = null;
      try { relay = this.daemon.openWs(this.origin, url, this.headers); } catch { relay = null; }
      if (relay) {
        const channel = new Channel(relay.ws, this.signal);
        this.channels.push(channel);
        try {
          await relay.ready;
          return channel;
        } catch (error) {
          this.channels = this.channels.filter(item => item !== channel);
          try { channel.close(); } catch { /* already closed */ }
          if (!(error?.daemonUnavailable === true)) throw error;
          // daemon 中继不可用：无缝回退直连。
        }
      }
    }
    // 有 DNS 缓存/IP 优先时使用带自定义连接的 Agent；IP 字面量、代理或禁用开关沿用全局 Agent。
    const agent = this.transport.wsAgent(url.protocol);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try {
      ws = new WebSocket(url, {
        agent, headers: this.headers, followRedirects: false, handshakeTimeout: 15_000, maxPayload: 4 * 1024 * 1024,
        [AGENT_SIGNAL_OPTION]: this.signal,
      });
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
