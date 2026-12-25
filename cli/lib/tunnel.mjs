import { createConnection, createServer, isIP } from 'node:net';

export const TUNNEL_WINDOW = 1024 * 1024;
export const TUNNEL_MAX_DATA = 32 * 1024;
const TUNNEL_HEADER = 4;

const HOST_RE = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

export function isValidTunnelTargetHost(host) {
  if (typeof host !== 'string' || host.length < 1 || host.length > 253 || /[\0-\x1f\x7f\s%]/.test(host)) return false;
  if (host.includes(':')) return isIP(host) === 6;
  if (/^[\d.]+$/.test(host)) return isIP(host) === 4;
  return HOST_RE.test(host);
}

export function parseLocalForwardSpec(spec) {
  if (typeof spec !== 'string') throw new Error('Invalid -L/--local specification');
  const match = /^(\d{1,5}):(\[[0-9A-Fa-f:.]+\]|[^:]+):(\d{1,5})$/.exec(spec);
  if (!match) throw new Error('-L/--local must be <localPort>:<targetHost>:<targetPort>');
  const localPort = Number(match[1]);
  const targetPort = Number(match[3]);
  let targetHost = match[2];
  if (targetHost.startsWith('[') && targetHost.endsWith(']')) targetHost = targetHost.slice(1, -1);
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error('--local port must be 1..65535');
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw new Error('--local target port must be 1..65535');
  if (!isValidTunnelTargetHost(targetHost)) throw new Error('Invalid --local target host');
  return { localPort, targetHost, targetPort };
}

function unbracketHost(token) {
  if (token.startsWith('[')) {
    if (!token.endsWith(']') || token.length < 3) return null;
    return token.slice(1, -1);
  }
  if (token.includes('[') || token.includes(']')) return null;
  return token;
}

export function parseRemoteForwardSpec(spec) {
  if (typeof spec !== 'string' || spec.length === 0) throw new Error('Invalid -R/--remote specification');
  const parts = [];
  let current = '';
  let bracketed = false;
  for (const char of spec) {
    if (char === '[') {
      if (bracketed) throw new Error('Invalid brackets in -R/--remote host');
      bracketed = true;
      current += char;
    } else if (char === ']') {
      if (!bracketed) throw new Error('Invalid brackets in -R/--remote host');
      bracketed = false;
      current += char;
    } else if (char === ':' && !bracketed) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (bracketed) throw new Error('Unclosed bracket in -R/--remote host');
  parts.push(current);
  if (parts.length !== 3 && parts.length !== 4) {
    throw new Error('-R/--remote must be [bindAddress:]remotePort:localHost:localPort');
  }
  let bindToken = '127.0.0.1';
  let remoteToken;
  let localHostToken;
  let localPortToken;
  if (parts.length === 3) [remoteToken, localHostToken, localPortToken] = parts;
  else [bindToken, remoteToken, localHostToken, localPortToken] = parts;
  if (!/^\d{1,5}$/.test(remoteToken)) throw new Error('Remote port must be 0..65535 (0 lets the SSH server choose)');
  if (!/^\d{1,5}$/.test(localPortToken)) throw new Error('Local target port must be 1..65535');
  const remotePort = Number(remoteToken);
  const localPort = Number(localPortToken);
  const bindHost = unbracketHost(bindToken);
  const localHost = unbracketHost(localHostToken);
  if (!bindHost || !isValidTunnelTargetHost(bindHost)) throw new Error('Invalid -R/--remote bind address');
  if (!localHost || !isValidTunnelTargetHost(localHost)) throw new Error('Invalid -R/--remote local target host');
  if (!Number.isInteger(remotePort) || remotePort < 0 || remotePort > 65535) throw new Error('Remote port must be 0..65535 (0 lets the SSH server choose)');
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error('Local target port must be 1..65535');
  return { bindHost, remotePort, localHost, localPort };
}

export function parseSocks5Port(value) {
  if (typeof value !== 'string' || !/^\d{1,5}$/.test(value)) throw new Error('--socks5 must be a port 1..65535');
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--socks5 must be a port 1..65535');
  return port;
}

function tunnelFrame(id, data) {
  const frame = Buffer.allocUnsafe(TUNNEL_HEADER + data.length);
  frame.writeUInt32BE(id, 0);
  data.copy(frame, TUNNEL_HEADER);
  return frame;
}

/**
 * Multiplexes local TCP connections over the main EdgeSSH tunnel WebSocket.
 * JSON control frames and binary data frames (4-byte big-endian id + bytes) share the socket.
 */
export class TunnelClient {
  constructor(channel, options = {}) {
    this.channel = channel;
    this.window = options.window ?? TUNNEL_WINDOW;
    this.states = new Map();
    this.sockets = new Set();
    this.pendingReverse = new Map();
    this.remoteForwards = new Map();
    this.nextId = 1;
    this.nextReverseId = 1;
    this.closed = false;
    this.failure = null;
  }

  allocateReverseId() {
    for (let tries = 0; tries < 65536; tries++) {
      const id = this.nextReverseId;
      this.nextReverseId = id >= 0xffffffff ? 1 : id + 1;
      if (!this.pendingReverse.has(id) && !this.remoteForwards.has(id)) return id;
    }
    throw new Error('No remote forwarding identifiers available');
  }

  registerRemoteForward(target) {
    if (this.closed) return Promise.reject(new Error('Tunnel is closed'));
    const id = this.allocateReverseId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingReverse.get(id);
        if (!pending) return;
        this.pendingReverse.delete(id);
        reject(new Error('Remote port forwarding request timed out'));
      }, 20_000);
      const pending = {
        id, bindHost: target.bindHost, remotePort: target.remotePort,
        localHost: target.localHost, localPort: target.localPort,
        timer,
        resolve: (port) => resolve({
          id, address: target.bindHost, port, localHost: target.localHost, localPort: target.localPort,
        }),
        reject,
      };
      this.pendingReverse.set(id, pending);
      try {
        this.sendControl({ type: 'tcp_reverse_open', id, host: target.bindHost, port: target.remotePort });
      } catch (error) {
        clearTimeout(timer);
        this.pendingReverse.delete(id);
        reject(error);
      }
    });
  }

  allocateId() {
    for (let tries = 0; tries < 0xffffffff; tries++) {
      const id = this.nextId;
      this.nextId = id >= 0xffffffff ? 1 : id + 1;
      if (!this.states.has(id)) return id;
    }
    throw new Error('No tunnel channel identifiers available');
  }

  sendControl(message) {
    if (this.closed) throw new Error('Tunnel is closed');
    this.channel.send(message);
  }

  /**
   * 把一个已 pause 的本地 socket 接到远端 direct-tcpip 目标。
   * prelude 是 SOCKS 握手后同一数据包里提前到达的应用数据。
   */
  connectSocket(socket, host, port, hooks = {}, prelude = null) {
    if (!isValidTunnelTargetHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
      const error = new Error('Invalid tunnel target');
      if (hooks.onError?.(error, false) !== true) socket.destroy();
      return;
    }
    if (this.closed) {
      const error = new Error('Tunnel is closed');
      if (hooks.onError?.(error, false) !== true) socket.destroy();
      return;
    }
    const id = this.allocateId();
    const state = {
      id, socket, host, port, hooks,
      ready: false, closed: false, localEnded: false, remoteEof: false,
      outboundPending: 0, pausedOutbound: false,
      prelude: prelude && prelude.length ? Buffer.from(prelude) : null,
    };
    this.states.set(id, state);
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.pause();
    socket.on('data', (chunk) => this.handleLocalData(state, chunk));
    socket.on('end', () => this.handleLocalEnd(state));
    socket.on('close', () => this.handleLocalClose(state));
    socket.on('error', () => { /* close follows; keep process alive */ });
    try {
      this.sendControl({ type: 'tcp_open', id, host, port });
    } catch (error) {
      this.removeState(state);
      state.closed = true;
      if (hooks.onError?.(error, false) !== true) socket.destroy();
    }
  }

  /** Connect a server-initiated forwarded-tcpip channel to the registered local target. */
  connectReverseSocket(id, forward) {
    const socket = createConnection({ host: forward.localHost, port: forward.localPort, allowHalfOpen: true });
    const state = {
      id, socket, reverse: true, hooks: {},
      ready: false, closed: false, localEnded: false, remoteEof: false,
      outboundPending: 0, pausedOutbound: false, prelude: null, connectTimer: null,
    };
    this.states.set(id, state);
    this.sockets.add(socket);
    socket.once('close', () => {
      this.sockets.delete(socket);
      if (state.connectTimer) clearTimeout(state.connectTimer);
      state.connectTimer = null;
    });
    socket.pause();
    socket.on('data', (chunk) => this.handleLocalData(state, chunk));
    socket.on('end', () => this.handleLocalEnd(state));
    socket.on('close', () => this.handleLocalClose(state));
    socket.on('error', () => { /* close follows; send tcp_close if local connect fails */ });
    state.connectTimer = setTimeout(() => {
      state.connectTimer = null;
      if (state.ready || state.closed) return;
      state.closed = true;
      this.removeState(state);
      try { this.sendControl({ type: 'tcp_close', id }); } catch { /* channel closing */ }
      socket.destroy();
    }, 10_000);
    socket.once('connect', () => {
      if (state.connectTimer) clearTimeout(state.connectTimer);
      state.connectTimer = null;
      if (state.closed || this.closed) return;
      state.ready = true;
      try { this.sendControl({ type: 'tcp_reverse_ready', id }); } catch (error) {
        this.failState(state, error);
        return;
      }
      if (!state.pausedOutbound && !socket.destroyed) socket.resume();
    });
  }

  removeState(state) {
    if (this.states.get(state.id) === state) this.states.delete(state.id);
  }

  handleLocalData(state, chunk) {
    if (state.closed || state.localEnded || !state.ready || !chunk || chunk.length === 0) return;
    let offset = 0;
    while (offset < chunk.length) {
      const end = Math.min(chunk.length, offset + TUNNEL_MAX_DATA);
      try {
        this.channel.send(tunnelFrame(state.id, chunk.subarray(offset, end)));
      } catch (error) {
        this.failState(state, error);
        return;
      }
      state.outboundPending += end - offset;
      offset = end;
    }
    if (state.outboundPending >= this.window && !state.pausedOutbound && !state.socket.destroyed) {
      state.pausedOutbound = true;
      state.socket.pause();
    }
  }

  handleLocalEnd(state) {
    if (state.closed || state.localEnded) return;
    state.localEnded = true;
    try { this.sendControl({ type: 'tcp_eof', id: state.id }); } catch { /* channel closing */ }
  }

  handleLocalClose(state) {
    if (state.closed) return;
    state.closed = true;
    this.removeState(state);
    try { this.sendControl({ type: 'tcp_close', id: state.id }); } catch { /* channel closing */ }
  }

  failState(state, error) {
    if (state.closed) return;
    state.closed = true;
    this.removeState(state);
    const handled = state.hooks.onError?.(error, state.ready) === true;
    if (!handled) state.socket.destroy();
  }

  handleBinary(message) {
    if (message.length < TUNNEL_HEADER + 1) throw new Error('Invalid tunnel data frame');
    const id = message.readUInt32BE(0);
    const state = this.states.get(id);
    if (!state || state.closed || !state.ready) return;
    const data = message.subarray(TUNNEL_HEADER);
    if (data.length === 0) return;
    try {
      state.socket.write(data, (error) => {
        if (error || state.closed || !this.states.has(id)) return;
        try { this.sendControl({ type: 'tcp_ack', id, bytes: data.length }); } catch { /* channel closing */ }
      });
    } catch (error) {
      this.failState(state, error);
    }
  }

  handleControl(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid tunnel control message');
    const id = message.id;
    if (message.type === 'error') throw new Error(message.message || 'EdgeSSH tunnel failed');
    if (message.type === 'tcp_reverse_opened') {
      if (!Number.isSafeInteger(id) || id < 1 || id > 0xffffffff) return;
      const pending = this.pendingReverse.get(id);
      if (!pending) return;
      if (!Number.isInteger(message.port) || message.port < 1 || message.port > 65535) {
        clearTimeout(pending.timer);
        this.pendingReverse.delete(id);
        pending.reject(new Error('SSH server returned an invalid forwarded port'));
        return;
      }
      clearTimeout(pending.timer);
      this.pendingReverse.delete(id);
      this.remoteForwards.set(id, {
        id, bindHost: pending.bindHost, requestedPort: pending.remotePort,
        boundPort: message.port, localHost: pending.localHost, localPort: pending.localPort,
      });
      pending.resolve(message.port);
      return;
    }
    if (message.type === 'tcp_reverse_error') {
      if (!Number.isSafeInteger(id) || id < 1 || id > 0xffffffff) return;
      const pending = this.pendingReverse.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingReverse.delete(id);
      pending.reject(new Error(typeof message.message === 'string' && message.message ? message.message : 'Remote port forwarding failed'));
      return;
    }
    if (!Number.isSafeInteger(id) || id < 1 || id > 0xffffffff) return;
    if (message.type === 'tcp_reverse_connection') {
      const reverseId = message.reverseId;
      if (!Number.isSafeInteger(reverseId) || reverseId < 1 || reverseId > 0xffffffff) return;
      const forward = this.remoteForwards.get(reverseId);
      if (!forward || this.states.has(id)) {
        try { this.sendControl({ type: 'tcp_close', id }); } catch { /* channel closing */ }
        return;
      }
      this.connectReverseSocket(id, forward);
      return;
    }
    const state = this.states.get(id);
    if (message.type === 'tcp_opened') {
      if (!state || state.ready || state.closed) return;
      state.ready = true;
      try {
        state.hooks.onOpened?.();
      } catch (error) {
        this.failState(state, error);
        return;
      }
      if (state.closed) return;
      if (state.prelude) {
        const prelude = state.prelude;
        state.prelude = null;
        this.handleLocalData(state, prelude);
      }
      if (!state.closed && !state.pausedOutbound && !state.socket.destroyed) state.socket.resume();
      return;
    }
    if (message.type === 'tcp_error') {
      if (!state) return;
      const error = new Error(typeof message.message === 'string' && message.message ? message.message : 'Tunnel error');
      this.failState(state, error);
      return;
    }
    if (message.type === 'tcp_ack') {
      if (!state || state.closed || !Number.isSafeInteger(message.bytes) || message.bytes < 1) return;
      state.outboundPending = Math.max(0, state.outboundPending - message.bytes);
      if (state.pausedOutbound && state.outboundPending < this.window && state.ready && !state.localEnded && !state.socket.destroyed) {
        state.pausedOutbound = false;
        state.socket.resume();
      }
      return;
    }
    if (message.type === 'tcp_eof') {
      if (!state || state.closed) return;
      state.remoteEof = true;
      if (!state.socket.destroyed) state.socket.end();
      return;
    }
    if (message.type === 'tcp_closed') {
      if (!state) return;
      state.closed = true;
      this.removeState(state);
      if (!state.socket.destroyed) {
        if (!state.ready) state.socket.destroy();
        else state.socket.end();
      }
    }
  }

  failPendingReverse(error) {
    for (const pending of this.pendingReverse.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingReverse.clear();
    this.remoteForwards.clear();
  }

  failAll(error) {
    this.closed = true;
    if (!this.failure) this.failure = error instanceof Error ? error : new Error(String(error));
    this.failPendingReverse(this.failure);
    for (const state of this.states.values()) {
      if (state.closed) continue;
      state.closed = true;
      state.hooks.onError?.(error, state.ready);
    }
    for (const socket of this.sockets) {
      if (!socket.destroyed) socket.destroy();
    }
    this.sockets.clear();
    this.states.clear();
  }

  shutdown() {
    if (!this.closed) {
      this.closed = true;
      for (const state of this.states.values()) {
        if (state.closed) continue;
        state.closed = true;
        try { this.channel.send({ type: 'tcp_close', id: state.id }); } catch { /* channel already closed */ }
      }
    }
    this.failPendingReverse(new Error('Tunnel is closed'));
    for (const state of this.states.values()) {
      if (state.connectTimer) clearTimeout(state.connectTimer);
      state.connectTimer = null;
    }
    for (const socket of this.sockets) {
      if (!socket.destroyed) socket.destroy();
    }
    this.sockets.clear();
    this.states.clear();
  }

  async run() {
    try {
      for (;;) {
        const message = await this.channel.next();
        if (Buffer.isBuffer(message)) this.handleBinary(message);
        else this.handleControl(message);
      }
    } catch (error) {
      this.failAll(error);
      throw error;
    }
  }
}

function socksReply(code) {
  return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
}

function formatIpv6(bytes) {
  const groups = [];
  for (let index = 0; index < 16; index += 2) groups.push(bytes.readUInt16BE(index).toString(16));
  return groups.join(':');
}

function startSocks5Server(port, tunnelClient) {
  const handshakeSockets = new Set();
  const server = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) => {
    handshakeSockets.add(socket);
    socket.on('close', () => handshakeSockets.delete(socket));
    socket.on('error', () => { /* ignore malformed local client */ });
    let stage = 'greeting';
    let buffer = Buffer.alloc(0);
    const detach = () => {
      socket.off('data', onData);
      socket.pause();
    };
    const endWith = (data) => {
      detach();
      try { socket.end(data); } catch { socket.destroy(); }
    };
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          if (buffer[0] !== 5) { socket.destroy(); return; }
          const count = buffer[1];
          if (count < 1 || buffer.length < 2 + count) {
            if (buffer.length > 512) socket.destroy();
            return;
          }
          const methods = buffer.subarray(2, 2 + count);
          buffer = buffer.subarray(2 + count);
          if (!methods.includes(0)) { endWith(Buffer.from([5, 0xff])); return; }
          try { socket.write(Buffer.from([5, 0])); } catch { socket.destroy(); return; }
          stage = 'request';
          continue;
        }
        if (stage === 'request') {
          if (buffer.length < 4) return;
          if (buffer[0] !== 5) { socket.destroy(); return; }
          const command = buffer[1];
          const addressType = buffer[3];
          let host;
          let targetPort;
          let consumed;
          if (addressType === 1) {
            if (buffer.length < 10) return;
            host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
            targetPort = buffer.readUInt16BE(8);
            consumed = 10;
          } else if (addressType === 3) {
            if (buffer.length < 5) return;
            const length = buffer[4];
            if (length < 1 || buffer.length < 5 + length + 2) {
              if (buffer.length > 600) socket.destroy();
              return;
            }
            const raw = buffer.subarray(5, 5 + length);
            for (const byte of raw) {
              if (byte < 0x21 || byte > 0x7e) { endWith(socksReply(0x01)); return; }
            }
            host = raw.toString('ascii');
            targetPort = buffer.readUInt16BE(5 + length);
            consumed = 5 + length + 2;
          } else if (addressType === 4) {
            if (buffer.length < 22) return;
            host = formatIpv6(buffer.subarray(4, 20));
            targetPort = buffer.readUInt16BE(20);
            consumed = 22;
          } else {
            endWith(socksReply(0x08));
            return;
          }
          if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
            endWith(socksReply(0x01));
            return;
          }
          if (command !== 1) { endWith(socksReply(0x07)); return; }
          const prelude = buffer.subarray(consumed);
          detach();
          stage = 'connecting';
          tunnelClient.connectSocket(socket, host, targetPort, {
            onOpened: () => {
              try { socket.write(socksReply(0x00)); } catch { socket.destroy(); }
            },
            onError: (_error, opened) => {
              if (opened) socket.destroy();
              else {
                try { socket.end(socksReply(0x01)); } catch { socket.destroy(); }
              }
              return true;
            },
          }, prelude);
          return;
        }
        return;
      }
    };
    socket.on('data', onData);
    socket.resume();
  });
  return listenServer(server, port, handshakeSockets);
}

function startLocalForwardServer(target, tunnelClient) {
  const server = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) => {
    socket.on('error', () => { /* close follows */ });
    tunnelClient.connectSocket(socket, target.targetHost, target.targetPort);
  });
  return listenServer(server, target.localPort, null, target);
}

function listenServer(server, port, handshakeSockets, target) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      try { server.close(); } catch { /* not listening */ }
      reject(error);
    };
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      server.on('error', () => { /* runtime listener errors are handled by process shutdown */ });
      const address = server.address();
      const boundPort = typeof address === 'object' && address ? address.port : port;
      resolve({
        server,
        port: boundPort,
        address: '127.0.0.1',
        ...(target ? { targetHost: target.targetHost, targetPort: target.targetPort } : {}),
        close: () => new Promise((done) => {
          for (const socket of handshakeSockets ?? []) socket.destroy();
          server.close(() => done());
          if (!server.listening) done();
        }),
      });
    });
  });
}

function isInterruptedAbort(signal) {
  return Boolean(signal?.aborted) && signal.reason instanceof Error && signal.reason.message === 'Interrupted';
}

/**
 * 启动本地 TCP 转发与/或 SOCKS5 代理，一直运行到通道断开、超时或信号中断。
 * 仅绑定 127.0.0.1；内网目标由远端 SSH 服务器负责连接与限制。
 */
export async function runForwardCommand(channel, config, io) {
  const client = new TunnelClient(channel);
  const cleanup = [];
  const local = [];
  const remote = [];
  let socks5 = null;
  try {
    const runPromise = client.run();
    runPromise.catch(() => undefined);
    for (const target of config.local ?? []) {
      const service = await startLocalForwardServer(target, client);
      cleanup.push(service.close);
      local.push({
        address: service.address, port: service.port,
        targetHost: target.targetHost, targetPort: target.targetPort,
      });
    }
    if (config.socksPort !== undefined) {
      const service = await startSocks5Server(config.socksPort, client);
      cleanup.push(service.close);
      socks5 = { address: service.address, port: service.port };
    }
    for (const target of config.remote ?? []) {
      const service = await client.registerRemoteForward(target);
      remote.push({
        address: service.address, port: service.port,
        localHost: service.localHost, localPort: service.localPort,
      });
    }
    if (client.failure) throw client.failure;
    if (io.json) {
      io.stdout.write(`${JSON.stringify({ local, socks5, remote })}\n`);
    } else {
      for (const entry of local) {
        io.stderr.write(`Forwarding ${entry.address}:${entry.port} -> ${entry.targetHost}:${entry.targetPort}${config.hostName ? ` via ${config.hostName}` : ''}\n`);
      }
      if (socks5) io.stderr.write(`SOCKS5 proxy ${socks5.address}:${socks5.port}${config.hostName ? ` via ${config.hostName}` : ''}\n`);
      for (const entry of remote) {
        io.stderr.write(`Remote forwarding ${entry.address}:${entry.port} -> ${entry.localHost}:${entry.localPort}${config.hostName ? ` via ${config.hostName}` : ''}\n`);
      }
      io.stderr.write('Connected. Press Ctrl+C to stop.\n');
    }
    await runPromise;
  } catch (error) {
    if (isInterruptedAbort(io.signal)) return;
    throw error;
  } finally {
    client.shutdown();
    for (const close of cleanup.reverse()) {
      try { await close(); } catch { /* best-effort cleanup */ }
    }
  }
}
