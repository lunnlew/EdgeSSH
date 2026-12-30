import { createServer } from 'node:net';
import { cliError, usageError, withErrorKind } from './errors.mjs';
import { messageError } from './client.mjs';

export const FORWARD_MAX_CHANNELS = 24;
const FORWARD_WINDOW_BYTES = 256 * 1024;
const FORWARD_MAX_CREDIT_BYTES = 1024 * 1024;
const FORWARD_DATA_CHUNK = 64 * 1024;
const MAX_CHANNEL_ID = 0x7fffffff;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const OPEN_TIMEOUT_MS = 20_000;
const FORWARD_HOST_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,255}$/;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function validPort(value, allowZero = false) {
  return Number.isInteger(value) && value >= (allowZero ? 0 : 1) && value <= 65535;
}

function parsePort(text, allowZero = false) {
  if (!/^\d{1,5}$/.test(text)) throw usageError(`Invalid port: ${text}`);
  const port = Number(text);
  if (!validPort(port, allowZero)) throw usageError(`Invalid port: ${text}`);
  return port;
}

function validateForwardHost(host) {
  if (!FORWARD_HOST_PATTERN.test(host)) throw usageError(`Invalid forwarding target host: ${host}`);
  return host;
}

/** 解析 --local / --socks / --bind；只允许绑定回环地址，不开放远程 -R 或 UDP。 */
export function parseForwardConfig(options) {
  const bind = options.bind ?? '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(bind)) {
    throw usageError('--bind must be 127.0.0.1, ::1 or localhost');
  }
  const localValues = options.local === undefined ? [] : Array.isArray(options.local) ? options.local : [options.local];
  const socksValues = options.socks === undefined ? [] : Array.isArray(options.socks) ? options.socks : [options.socks];
  if (localValues.length + socksValues.length === 0) {
    throw usageError('forward requires at least one --local or --socks listener');
  }
  const listeners = [];
  const usedPorts = new Set();
  const reserve = (port) => {
    if (port !== 0 && usedPorts.has(port)) throw usageError(`Duplicate local port: ${port}`);
    if (port !== 0) usedPorts.add(port);
  };
  for (const value of localValues) {
    const match = /^(\d{1,5}):(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(value);
    if (!match) {
      throw usageError('--local must use LOCAL_PORT:REMOTE_HOST:REMOTE_PORT (IPv6 remote host in brackets)');
    }
    const localPort = parsePort(match[1], true);
    const remoteHost = validateForwardHost(match[2] ?? match[3]);
    const remotePort = parsePort(match[4]);
    reserve(localPort);
    listeners.push({ kind: 'tcp', localPort, remoteHost, remotePort });
  }
  for (const value of socksValues) {
    const localPort = parsePort(value.trim(), true);
    reserve(localPort);
    listeners.push({ kind: 'socks', localPort });
  }
  return { bind, listeners };
}

const FORWARD_PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FORWARD_PROFILE_HOST = /^[^\s\u0000-\u001f\u007f]{1,255}$/;
const FORWARD_MAX_LISTENERS = 64;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function validateForwardProfileName(name) {
  if (typeof name !== 'string' || !FORWARD_PROFILE_NAME.test(name)) {
    throw usageError('Forward profile name must be 1..64 characters: letters, digits, ".", "_" or "-"');
  }
  return name;
}

/** 校验本地保存的转发配置（bind + listeners），不访问网络。 */
export function normalizeForwardConfig(raw) {
  if (!isRecord(raw)) throw usageError('Invalid forward configuration');
  const bind = raw.bind ?? '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(bind)) {
    throw usageError('--bind must be 127.0.0.1, ::1 or localhost');
  }
  if (!Array.isArray(raw.listeners) || raw.listeners.length < 1 || raw.listeners.length > FORWARD_MAX_LISTENERS) {
    throw usageError('forward requires at least one --local or --socks listener');
  }
  const listeners = [];
  const usedPorts = new Set();
  const reserve = (port) => {
    if (port !== 0 && usedPorts.has(port)) throw usageError(`Duplicate local port: ${port}`);
    if (port !== 0) usedPorts.add(port);
  };
  for (const item of raw.listeners) {
    if (!isRecord(item)) throw usageError('Invalid forward listener');
    if (!validPort(item.localPort, true) || !Number.isInteger(item.localPort)) {
      throw usageError(`Invalid local port: ${item.localPort}`);
    }
    reserve(item.localPort);
    if (item.kind === 'socks') {
      listeners.push({ kind: 'socks', localPort: item.localPort });
    } else if (item.kind === 'tcp') {
      const remoteHost = validateForwardHost(item.remoteHost);
      if (!Number.isInteger(item.remotePort) || !validPort(item.remotePort)) {
        throw usageError(`Invalid remote port: ${item.remotePort}`);
      }
      listeners.push({ kind: 'tcp', localPort: item.localPort, remoteHost, remotePort: item.remotePort });
    } else {
      throw usageError('Invalid forward listener kind');
    }
  }
  return { bind, listeners };
}

const FORWARD_RULE_NAME_PATTERN = /[\x00-\x1f\x7f]/;
const FORWARD_RULE_HOST_ID_PATTERN = /^[a-f0-9-]{36}$/;
export const FORWARD_RULES_BUNDLE_FORMAT = 'edgessh-forward-rules';
export const FORWARD_RULES_LIMIT = 200;

/** 校验云端转发规则条目（与 Web 规则一致），保留可读的 host / updatedAt 元数据。 */
export function validateForwardRuleEntry(raw) {
  if (!isRecord(raw)) throw usageError('Invalid forward rule entry');
  const name = raw.name;
  if (typeof name !== 'string' || !name.trim() || name.length > 80 || FORWARD_RULE_NAME_PATTERN.test(name)) {
    throw usageError('Forward rule name must be 1..80 characters without control characters');
  }
  if (typeof raw.hostId !== 'string' || !FORWARD_RULE_HOST_ID_PATTERN.test(raw.hostId)) {
    throw usageError('Forward rule hostId must be a saved host id');
  }
  if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
    throw usageError('Forward rule port must be 1..65535');
  }
  if (raw.mode !== 'trusted' && raw.mode !== 'isolated') throw usageError('Forward rule mode must be trusted or isolated');
  const entry = { name: name.trim(), hostId: raw.hostId, port: raw.port, mode: raw.mode };
  if (typeof raw.host === 'string' && raw.host.length > 0 && raw.host.length <= 255 && !FORWARD_RULE_NAME_PATTERN.test(raw.host)) {
    entry.host = raw.host;
  }
  if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) entry.updatedAt = raw.updatedAt;
  return entry;
}

/** 解析并校验云端规则交换文件（format/version 固定，规则数 1..200）。 */
export function parseForwardRulesBundle(text) {
  let value;
  try { value = JSON.parse(text); }
  catch { throw usageError('Invalid forward rules bundle: not valid JSON'); }
  if (!isRecord(value) || value.format !== FORWARD_RULES_BUNDLE_FORMAT || value.version !== 1) {
    throw usageError('Unsupported forward rules bundle format (expected edgessh-forward-rules v1)');
  }
  if (!Array.isArray(value.rules) || value.rules.length < 1 || value.rules.length > FORWARD_RULES_LIMIT) {
    throw usageError(`Forward rules bundle must contain 1..${FORWARD_RULES_LIMIT} rules`);
  }
  return { format: FORWARD_RULES_BUNDLE_FORMAT, version: 1, rules: value.rules.map(validateForwardRuleEntry) };
}

export function serializeForwardRulesBundle(rules) {
  return `${JSON.stringify({ format: FORWARD_RULES_BUNDLE_FORMAT, version: 1, exportedAt: new Date().toISOString(), rules }, null, 2)}\n`;
}

/** 读取并校验配置文件中保存的命名转发配置。 */
export function parseSavedForwardProfile(name, raw) {
  validateForwardProfileName(name);
  if (!isRecord(raw)) throw usageError(`Forward profile not found: ${name}`);
  if (typeof raw.host !== 'string' || !FORWARD_PROFILE_HOST.test(raw.host)) {
    throw usageError(`Invalid stored host for forward profile: ${name}`);
  }
  let config;
  try { config = normalizeForwardConfig(raw); }
  catch (error) {
    throw usageError(`Invalid stored forward profile ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { name, host: raw.host, ...config, ...(typeof raw.savedAt === 'string' ? { savedAt: raw.savedAt } : {}) };
}

/**
 * 本地端口占用检查：逐个尝试绑定非 0 本地端口后立即释放；端口 0 由系统运行时分配，直接通过。
 * 不建立 SSH 会话、不发送任何网络请求。
 */
export async function checkForwardPorts(config) {
  const checks = [];
  for (const listener of config.listeners) {
    if (listener.localPort === 0) {
      checks.push({ name: 'port', ok: true, kind: listener.kind, localPort: 0, address: null, detail: 'ephemeral port assigned at run time' });
      continue;
    }
    const address = hostForDisplay(config.bind, listener.localPort);
    try {
      await new Promise((resolve, reject) => {
        const server = createServer();
        server.once('error', reject);
        server.listen(listener.localPort, config.bind, () => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      });
      checks.push({ name: 'port', ok: true, kind: listener.kind, localPort: listener.localPort, address });
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined;
      const detail = code === 'EADDRINUSE'
        ? `port already in use (${address})`
        : `unable to listen on ${address}: ${error instanceof Error ? error.message : String(error)}`;
      checks.push({ name: 'port', ok: false, kind: listener.kind, localPort: listener.localPort, address, error: detail });
    }
  }
  return checks;
}

function encodeFrame(id, data) {
  const frame = Buffer.allocUnsafe(4 + data.length);
  frame.writeUInt32BE(id, 0);
  frame.set(data, 4);
  return frame;
}

function readFrameId(buffer) {
  return buffer.readUInt32BE(0);
}

function writeIpv4(buffer, offset) {
  return `${buffer[offset]}.${buffer[offset + 1]}.${buffer[offset + 2]}.${buffer[offset + 3]}`;
}

function writeIpv6(buffer, offset) {
  const groups = [];
  for (let index = 0; index < 8; index++) groups.push(buffer.readUInt16BE(offset + index * 2).toString(16));
  return groups.join(':');
}

function socksReply(code) {
  return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
}

function hostForDisplay(bind, port) {
  return bind.includes(':') ? `[${bind}]:${port}` : `${bind}:${port}`;
}

function endSocket(socket, data) {
  if (socket.destroyed) return;
  try {
    if (!socket.writableEnded) {
      if (data === undefined || data === null) socket.end();
      else socket.end(data);
    }
  } catch { socket.destroy(); return; }
  const timer = setTimeout(() => { if (!socket.destroyed) socket.destroy(); }, 1000);
  timer.unref();
  socket.once('close', () => clearTimeout(timer));
}

function sendControl(main, message) {
  main.send(message);
}

/**
 * 在单条 forward 模式 SSH WebSocket 上运行本地回环 TCP 与 SOCKS5（仅 CONNECT）监听器。
 * 每个本地连接映射为一个 direct-tcpip 通道；同时最多 24 个，双向各 256 KiB 确认窗口。
 */
export async function forward(main, config, io = {}) {
  const signal = io.signal;
  const stderr = io.stderr ?? process.stderr;
  const label = io.label ?? '';
  const labelSuffix = label ? ` via ${label}` : '';
  const stopping = { value: false };
  const servers = [];
  const connections = new Set();
  const channels = new Map();
  let nextChannelId = 1;
  let readyCount = 0;

  function allocateChannelId() {
    for (let attempt = 0; attempt < MAX_CHANNEL_ID; attempt++) {
      const id = nextChannelId;
      nextChannelId = nextChannelId >= MAX_CHANNEL_ID ? 1 : nextChannelId + 1;
      if (!channels.has(id)) return id;
    }
    throw cliError('remote', 'No free forwarding channel id');
  }

  function removeEntry(entry) {
    if (entry.closed) return;
    entry.closed = true;
    channels.delete(entry.id);
    clearTimeout(entry.openTimer);
  }

  function sendChannelClose(entry) {
    if (stopping.value || entry.closed || entry.closeSent) return;
    entry.closeSent = true;
    try { sendControl(main, { type: 'forward_close', id: entry.id }); } catch { /* main connection is closing */ }
  }

  function failChannel(entry, message) {
    if (entry.closed) return;
    if (!entry.remoteClosed) sendChannelClose(entry);
    removeEntry(entry);
    if (!entry.opened) entry.reject?.(5, message);
    else {
      if (message) stderr.write(`edgessh: forward channel ${entry.id} closed: ${message}\n`);
      entry.socket.destroy();
    }
  }

  function sendLocalData(entry, data) {
    if (entry.closed) return;
    let offset = 0;
    while (offset < data.length) {
      if (entry.closed) return;
      if (entry.credit <= 0) {
        entry.outgoing.push({ data, offset });
        entry.socket.pause();
        return;
      }
      const length = Math.min(FORWARD_DATA_CHUNK, data.length - offset, entry.credit);
      try {
        sendControl(main, encodeFrame(entry.id, data.subarray(offset, offset + length)));
      } catch (error) {
        failChannel(entry, error instanceof Error ? error.message : String(error));
        return;
      }
      entry.credit -= length;
      offset += length;
    }
  }

  function sendLocalEof(entry) {
    if (entry.closed || entry.localEofSent) return;
    entry.localEofSent = true;
    try { sendControl(main, { type: 'forward_eof', id: entry.id }); }
    catch (error) { failChannel(entry, error instanceof Error ? error.message : String(error)); }
  }

  function flushOutgoing(entry) {
    while (!entry.closed && entry.outgoing.length && entry.credit > 0) {
      const item = entry.outgoing[0];
      const length = Math.min(FORWARD_DATA_CHUNK, item.data.length - item.offset, entry.credit);
      try {
        sendControl(main, encodeFrame(entry.id, item.data.subarray(item.offset, item.offset + length)));
      } catch (error) {
        failChannel(entry, error instanceof Error ? error.message : String(error));
        return;
      }
      item.offset += length;
      entry.credit -= length;
      if (item.offset >= item.data.length) entry.outgoing.shift();
    }
    if (entry.closed) return;
    if (!entry.outgoing.length) {
      if (entry.localEnded) sendLocalEof(entry);
      else if (!entry.socket.destroyed && !entry.socket.readableEnded) entry.socket.resume();
    } else {
      entry.socket.pause();
    }
  }

  function startLocal(entry, leftover) {
    if (entry.closed) return;
    entry.opened = true;
    clearTimeout(entry.openTimer);
    entry.replySuccess?.();
    const socket = entry.socket;
    socket.on('data', (chunk) => sendLocalData(entry, chunk));
    socket.on('end', () => {
      if (entry.closed) return;
      entry.localEnded = true;
      flushOutgoing(entry);
    });
    if (socket.readableEnded) entry.localEnded = true;
    if (leftover.length) sendLocalData(entry, leftover);
    if (!entry.closed) flushOutgoing(entry);
  }

  function openLocalChannel({ socket, host, port, leftover, replySuccess, replyFailure, writeError }) {
    if (stopping.value || channels.size >= FORWARD_MAX_CHANNELS) {
      const message = `Too many local forwarding channels (max ${FORWARD_MAX_CHANNELS})`;
      if (writeError) stderr.write(`edgessh: ${message}\n`);
      replyFailure?.(1, message);
      if (!replyFailure) socket.destroy();
      return null;
    }
    const id = allocateChannelId();
    const entry = {
      id, socket, opened: false, closed: false, closeSent: false,
      credit: 0, initialCredit: 0, outgoing: [], localEnded: false, localEofSent: false,
      leftover, flushedBytes: 0, ackedBytes: 0, replySuccess, replyFailure,
      reject: replyFailure ?? ((_code, _message) => socket.destroy()),
      openTimer: null,
    };
    channels.set(id, entry);
    entry.openTimer = setTimeout(() => {
      if (entry.closed || entry.opened) return;
      sendChannelClose(entry);
      removeEntry(entry);
      if (writeError) stderr.write(`edgessh: forwarding ${host}:${port} timed out\n`);
      entry.reject(5, 'Forwarding channel open timed out');
    }, OPEN_TIMEOUT_MS);
    entry.openTimer.unref();
    connectionEntry.set(socket, entry);
    try {
      sendControl(main, { type: 'forward_open', id, host, port });
    } catch (error) {
      removeEntry(entry);
      entry.reject(5, error instanceof Error ? error.message : String(error));
    }
    return entry;
  }

  const connectionEntry = new WeakMap();

  function localSocketSetup(socket) {
    socket.setNoDelay?.(true);
    socket.pause();
    connections.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      connections.delete(socket);
      const entry = connectionEntry.get(socket);
      if (!entry || entry.closed) return;
      if (!entry.remoteClosed) sendChannelClose(entry);
      removeEntry(entry);
    });
  }

  function beginTcp(socket, listener) {
    openLocalChannel({
      socket,
      host: listener.remoteHost,
      port: listener.remotePort,
      leftover: Buffer.alloc(0),
      writeError: true,
    });
  }

  function beginSocks(socket) {
    let buffer = Buffer.alloc(0);
    let stage = 'greeting';
    let done = false;
    let timer = null;
    const cleanupHandshake = () => {
      done = true;
      if (timer) clearTimeout(timer);
      socket.off('data', onData);
      socket.pause();
    };
    const failHandshake = (reply) => {
      if (done) return;
      cleanupHandshake();
      endSocket(socket, reply);
    };
    const onData = (chunk) => {
      if (done || socket.destroyed) return;
      if (buffer.length + chunk.length > 64 * 1024) return failHandshake(socksReply(1));
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (done) return;
        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          if (buffer[0] !== 5) return failHandshake(null);
          const count = buffer[1];
          if (count < 1) return failHandshake(Buffer.from([5, 0xff]));
          if (buffer.length < 2 + count) return;
          const methods = buffer.subarray(2, 2 + count);
          if (!methods.includes(0)) return failHandshake(Buffer.from([5, 0xff]));
          buffer = buffer.subarray(2 + count);
          stage = 'request';
          socket.write(Buffer.from([5, 0]));
          continue;
        }
        if (buffer.length < 4) return;
        if (buffer[0] !== 5 || buffer[2] !== 0) return failHandshake(socksReply(1));
        const command = buffer[1];
        const addressType = buffer[3];
        let host;
        let port;
        let consumed;
        if (addressType === 1) {
          if (buffer.length < 10) return;
          host = writeIpv4(buffer, 4);
          port = buffer.readUInt16BE(8);
          consumed = 10;
        } else if (addressType === 3) {
          if (buffer.length < 5) return;
          const length = buffer[4];
          if (length < 1) return failHandshake(socksReply(1));
          if (buffer.length < 4 + 1 + length + 2) return;
          try { host = UTF8_DECODER.decode(buffer.subarray(5, 5 + length)); }
          catch { return failHandshake(socksReply(1)); }
          port = buffer.readUInt16BE(5 + length);
          consumed = 4 + 1 + length + 2;
        } else if (addressType === 4) {
          if (buffer.length < 22) return;
          host = writeIpv6(buffer, 4);
          port = buffer.readUInt16BE(20);
          consumed = 22;
        } else {
          return failHandshake(socksReply(8));
        }
        if (command !== 1) return failHandshake(socksReply(7));
        if (!FORWARD_HOST_PATTERN.test(host) || port < 1) return failHandshake(socksReply(1));
        const leftover = buffer.subarray(consumed);
        cleanupHandshake();
        openLocalChannel({
          socket, host, port, leftover,
          replySuccess: () => {
            try { socket.write(socksReply(0)); } catch { socket.destroy(); }
          },
          replyFailure: (code) => endSocket(socket, socksReply(code)),
        });
        return;
      }
    };
    timer = setTimeout(() => {
      if (done) return;
      failHandshake(null);
    }, HANDSHAKE_TIMEOUT_MS);
    timer.unref();
    socket.on('data', onData);
    socket.resume();
  }

  function handleServerMessage(message) {
    if (Buffer.isBuffer(message)) {
      if (message.length < 4) throw cliError('remote', 'Invalid forwarding data frame');
      const id = readFrameId(message);
      const data = message.subarray(4);
      const entry = channels.get(id);
      if (!entry || !entry.opened || entry.closed || !data.length) return;
      if (entry.socket.destroyed || entry.socket.writableEnded) return;
      try {
        entry.socket.write(data, (error) => {
          if (error || entry.closed || entry.remoteClosed) return;
          entry.flushedBytes += data.length;
          if (entry.flushedBytes <= entry.ackedBytes) return;
          entry.ackedBytes = entry.flushedBytes;
          try { sendControl(main, { type: 'forward_ack', id: entry.id, bytes: entry.ackedBytes }); }
          catch { /* main connection is closing */ }
        });
      } catch (error) {
        failChannel(entry, error instanceof Error ? error.message : String(error));
      }
      return;
    }
    const type = message?.type;
    if (type === 'error' || type === 'sftp_error') throw messageError(message);
    if (typeof type !== 'string' || !type.startsWith('forward_')) return;
    const id = message.id;
    if (!Number.isInteger(id) || id < 1 || id > MAX_CHANNEL_ID) throw cliError('remote', 'Invalid forwarding channel id');
    const entry = channels.get(id);
    if (type === 'forward_open_ok') {
      if (!entry || entry.closed || entry.opened) return;
      const credit = message.creditBytes;
      if (!Number.isInteger(credit) || credit < 1 || credit > FORWARD_MAX_CREDIT_BYTES) {
        failChannel(entry, 'Invalid forwarding window');
        return;
      }
      entry.initialCredit = credit;
      entry.credit = credit;
      startLocal(entry, entry.leftover);
      return;
    }
    if (type === 'forward_open_error') {
      if (!entry || entry.closed) return;
      const detail = typeof message.message === 'string' && message.message ? message.message : 'Forwarding request rejected';
      if (!entry.opened) {
        removeEntry(entry);
        entry.reject?.(5, detail);
        stderr.write(`edgessh: forwarding request failed: ${detail}\n`);
      }
      return;
    }
    if (!entry || entry.closed) return;
    if (type === 'forward_credit') {
      const bytes = message.bytes;
      if (!entry.opened) return;
      if (!Number.isInteger(bytes) || bytes < 1 || bytes > FORWARD_DATA_CHUNK || entry.credit + bytes > entry.initialCredit) {
        failChannel(entry, 'Invalid forwarding credit');
        return;
      }
      entry.credit += bytes;
      flushOutgoing(entry);
      return;
    }
    if (type === 'forward_eof') {
      if (!entry.socket.destroyed && !entry.socket.writableEnded) {
        try { entry.socket.end(); } catch { entry.socket.destroy(); }
      }
      return;
    }
    if (type === 'forward_close') {
      entry.remoteClosed = true;
      removeEntry(entry);
      endSocket(entry.socket);
      return;
    }
    if (type === 'forward_error') {
      const detail = typeof message.message === 'string' && message.message ? message.message : 'Forwarding channel failed';
      if (!entry.opened) {
        if (!entry.closed) {
          removeEntry(entry);
          entry.reject?.(5, detail);
          stderr.write(`edgessh: forwarding request failed: ${detail}\n`);
        }
      } else {
        failChannel(entry, detail);
      }
      return;
    }
  }

  async function closeAll() {
    stopping.value = true;
    for (const server of servers) {
      try { server.close(); } catch { /* already closed */ }
      server.closeAllConnections?.();
    }
    for (const entry of channels.values()) {
      entry.closed = true;
      clearTimeout(entry.openTimer);
    }
    channels.clear();
    for (const socket of connections) socket.destroy();
    connections.clear();
  }

  function onAbort() {
    void closeAll();
  }

  try {
    for (const listener of config.listeners) {
      const server = createServer({ allowHalfOpen: true }, (socket) => {
        if (stopping.value) { socket.destroy(); return; }
        localSocketSetup(socket);
        if (listener.kind === 'socks') beginSocks(socket);
        else beginTcp(socket, listener);
      });
      servers.push(server);
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening);
          reject(usageError(`Unable to listen on ${hostForDisplay(config.bind, listener.localPort)}: ${error.message}`));
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(listener.localPort, config.bind);
      });
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : listener.localPort;
      if (listener.kind === 'socks') {
        stderr.write(`SOCKS5 ${hostForDisplay(config.bind, port)} (CONNECT only${labelSuffix})\n`);
      } else {
        stderr.write(`Forwarding ${hostForDisplay(config.bind, port)} -> ${listener.remoteHost}:${listener.remotePort}${labelSuffix}\n`);
      }
      readyCount++;
    }
    if (signal?.aborted) {
      if (signal.reason instanceof Error && signal.reason.message === 'Interrupted') return;
      throw signal.reason ?? new Error('CLI operation timed out');
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    for (;;) {
      let message;
      try {
        message = await main.next();
      } catch (error) {
        if (signal?.aborted) {
          if (signal.reason instanceof Error && signal.reason.message === 'Interrupted') break;
          throw signal.reason ?? error;
        }
        throw error;
      }
      if (signal?.aborted) {
        if (signal.reason instanceof Error && signal.reason.message === 'Interrupted') break;
        throw signal.reason ?? new Error('CLI operation timed out');
      }
      handleServerMessage(message);
    }
  } catch (error) {
    if (signal?.aborted && signal.reason instanceof Error && signal.reason.message === 'Interrupted') return;
    throw withErrorKind(error, 'remote');
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await closeAll();
  }
  return readyCount;
}
