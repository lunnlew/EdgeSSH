import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer, createConnection } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { FORWARD_MAX_CHANNELS, REVERSE_FORWARD_ID_BASE, forward, parseForwardConfig } from '../lib/forward.mjs';

const cliToken = 'edgessh_cli_' + 'C'.repeat(43);
const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition');
    await sleep(5);
  }
}

class FakeMain {
  constructor(signal) {
    this.sent = [];
    this.queue = [];
    this.waiter = null;
    this.failure = null;
    signal?.addEventListener('abort', () => {
      this.fail(signal.reason ?? new Error('aborted'));
    }, { once: true });
  }
  send(value) {
    if (this.failure) throw new Error('main channel is closed');
    this.sent.push(Buffer.isBuffer(value) || value instanceof Uint8Array ? Buffer.from(value) : value);
  }
  push(value) {
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.resolve(value);
    } else this.queue.push(value);
  }
  next() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => { this.waiter = { resolve, reject }; });
  }
  fail(error) {
    this.failure ||= error;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.reject(this.failure);
    }
  }
}

function binaryFrame(id, data) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(id, 0);
  payload.copy(frame, 4);
  return frame;
}

function parseBinary(value) {
  assert.ok(Buffer.isBuffer(value), 'expected a binary frame');
  return { id: value.readUInt32BE(0), data: Buffer.from(value.subarray(4)) };
}

function controlFrames(main, type) {
  return main.sent.filter((value) => !Buffer.isBuffer(value) && value.type === type);
}

function binaryFrames(main) {
  return main.sent.filter((value) => Buffer.isBuffer(value)).map(parseBinary);
}

function captureSocket(socket) {
  let buffer = Buffer.alloc(0);
  let ended = false;
  let closed = false;
  const listeners = new Set();
  const notify = () => { for (const listener of [...listeners]) listener(); };
  socket.on('data', (chunk) => { buffer = Buffer.concat([buffer, chunk]); notify(); });
  socket.on('end', () => { ended = true; notify(); });
  socket.on('close', () => { closed = true; notify(); });
  socket.on('error', () => { notify(); });
  const wait = (predicate) => new Promise((resolve, reject) => {
    const check = () => {
      if (!predicate()) return;
      clearTimeout(timer);
      listeners.delete(check);
      resolve();
    };
    const timer = setTimeout(() => { listeners.delete(check); reject(new Error('Timed out waiting for socket')); }, 2_000);
    listeners.add(check);
    check();
  });
  return {
    ended: () => ended,
    closed: () => closed,
    waitBytes: async (length) => {
      await wait(() => buffer.length >= length);
      const value = buffer.subarray(0, length);
      buffer = buffer.subarray(length);
      return value;
    },
    waitEnd: () => wait(() => ended),
    waitClose: () => wait(() => closed),
  };
}

function connectTcp(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

async function startForward(config, label = 'prod') {
  const controller = new AbortController();
  const main = new FakeMain(controller.signal);
  let stderr = '';
  const promise = forward(main, config, {
    signal: controller.signal,
    label,
    stderr: { write(chunk) { stderr += String(chunk); } },
  });
  promise.catch(() => {});
  const stop = async () => {
    controller.abort(new Error('Interrupted'));
    return promise;
  };
  return {
    controller, main, promise, stop,
    stderr: () => stderr,
    waitStderr: (pattern) => waitUntil(() => pattern.exec(stderr)),
  };
}

test('parseForwardConfig validates loopback-only listeners, remote targets and --remote specs', () => {
  assert.deepEqual(parseForwardConfig({ local: '8080:127.0.0.1:80' }), {
    bind: '127.0.0.1', listeners: [{ kind: 'tcp', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 80 }],
  });
  assert.deepEqual(parseForwardConfig({ bind: '::1', local: ['0:example.com:443', '0:[::1]:90'], socks: ['1080', '0'] }), {
    bind: '::1', listeners: [
      { kind: 'tcp', localPort: 0, remoteHost: 'example.com', remotePort: 443 },
      { kind: 'tcp', localPort: 0, remoteHost: '::1', remotePort: 90 },
      { kind: 'socks', localPort: 1080 },
      { kind: 'socks', localPort: 0 },
    ],
  });
  assert.equal(parseForwardConfig({ bind: 'localhost', socks: '1080' }).bind, 'localhost');
  assert.deepEqual(parseForwardConfig({ remote: ['8080:127.0.0.1:80', '[0.0.0.0]:0:[::1]:90', '9443:10.0.0.5:8080'] }), {
    bind: '127.0.0.1', listeners: [
      { kind: 'remote', remoteBind: '127.0.0.1', remotePort: 8080, host: '127.0.0.1', port: 80 },
      { kind: 'remote', remoteBind: '0.0.0.0', remotePort: 0, host: '::1', port: 90 },
      { kind: 'remote', remoteBind: '127.0.0.1', remotePort: 9443, host: '10.0.0.5', port: 8080 },
    ],
  });
  assert.deepEqual(parseForwardConfig({ remote: ['9443:localhost:80'] }), {
    bind: '127.0.0.1', listeners: [{ kind: 'remote', remoteBind: '127.0.0.1', remotePort: 9443, host: 'localhost', port: 80 }],
  });
  assert.deepEqual(parseForwardConfig({ remote: '8080:192.168.1.1:80' }), {
    bind: '127.0.0.1', listeners: [{ kind: 'remote', remoteBind: '127.0.0.1', remotePort: 8080, host: '192.168.1.1', port: 80 }],
  });
  for (const [options, pattern] of [
    [{}, /at least one --local, --socks or --remote/],
    [{ bind: '0.0.0.0', socks: '1080' }, /--bind must be/],
    [{ bind: '192.168.1.2', socks: '1080' }, /--bind must be/],
    [{ local: '8080' }, /--local must use LOCAL_PORT/],
    [{ local: '8080:example.com' }, /--local must use LOCAL_PORT/],
    [{ local: '8080:example.com:0' }, /Invalid port/],
    [{ local: '65536:example.com:80' }, /Invalid port/],
    [{ local: '8080:example.com:65536' }, /Invalid port/],
    [{ local: '8080:bad host:80' }, /Invalid forwarding target host/],
    [{ local: '8080:example.com:80', socks: '8080' }, /Duplicate local port/],
    [{ local: ['8080:a.example:1', '8080:b.example:2'] }, /Duplicate local port/],
    [{ socks: 'abc' }, /Invalid port/],
    [{ socks: '-1' }, /Invalid port/],
    [{ socks: '65536' }, /Invalid port/],
    [{ remote: '8080:example.com:80' }, /--remote target must be a loopback or intranet address/],
    [{ remote: '8080:8.8.8.8:53' }, /--remote target must be a loopback or intranet address/],
    [{ remote: '8080:172.32.0.1:80' }, /--remote target must be a loopback or intranet address/],
    [{ remote: '[10.0.0.1]:8080:127.0.0.1:80' }, /--remote bind address must be/],
    [{ remote: ['8080:127.0.0.1:80', '8080:127.0.0.1:81'] }, /Duplicate remote port/],
    [{ remote: '8080:127.0.0.1:0' }, /Invalid port/],
    [{ remote: '8080:127.0.0.1' }, /--remote must use/],
    [{ remote: 'localhost:8080:127.0.0.1:80' }, /--remote must use/],
    [{ remote: 'abc:127.0.0.1:80' }, /--remote must use/],
    [{ remote: '65536:127.0.0.1:80' }, /Invalid port/],
    [{ remote: '[::1]:abc:127.0.0.1:80' }, /--remote must use/],
  ]) {
    assert.throws(() => parseForwardConfig(options), (error) => error.kind === 'usage' && pattern.test(error.message));
  }
});

test('forward relays local TCP data, acknowledgements, half-close, and cleans up on abort', async () => {
  const state = await startForward(parseForwardConfig({ local: '0:remote.example:8080' }));
  const match = await state.waitStderr(/Forwarding 127\.0\.0\.1:(\d+) -> remote\.example:8080 via prod/);
  const port = Number(match[1]);
  const socket = await connectTcp(port);
  const capture = captureSocket(socket);
  try {
    const open = await waitUntil(() => controlFrames(state.main, 'forward_open')[0]);
    assert.equal(open.id, 1);
    assert.equal(open.host, 'remote.example');
    assert.equal(open.port, 8080);
    assert.equal(binaryFrames(state.main).length, 0);
    state.main.push({ type: 'forward_open_ok', id: open.id, creditBytes: 256 * 1024 });

    socket.write(Buffer.from('ping'));
    const first = await waitUntil(() => binaryFrames(state.main)[0]);
    assert.equal(first.id, open.id);
    assert.deepEqual(first.data, Buffer.from('ping'));

    state.main.push(binaryFrame(open.id, Buffer.from('pong')));
    assert.deepEqual(await capture.waitBytes(4), Buffer.from('pong'));
    await waitUntil(() => controlFrames(state.main, 'forward_ack').find((message) => message.id === open.id && message.bytes === 4));

    socket.end(Buffer.from('last'));
    const last = await waitUntil(() => binaryFrames(state.main).find((frame) => frame.data.toString() === 'last'));
    assert.equal(last.id, open.id);
    await waitUntil(() => controlFrames(state.main, 'forward_eof').find((message) => message.id === open.id));

    state.main.push(binaryFrame(open.id, Buffer.from('back')));
    assert.deepEqual(await capture.waitBytes(4), Buffer.from('back'));
    state.main.push({ type: 'forward_eof', id: open.id });
    await capture.waitEnd();
    state.main.push({ type: 'forward_close', id: open.id });
    await capture.waitClose();
  } finally {
    socket.destroy();
    const count = await state.stop();
    assert.equal(count, 1);
  }
});

test('forward applies client-to-server credit backpressure and queues EOF behind pending data', async () => {
  const state = await startForward(parseForwardConfig({ local: '0:remote.example:80' }));
  const match = await state.waitStderr(/Forwarding 127\.0\.0\.1:(\d+) -> remote\.example:80/);
  const socket = await connectTcp(Number(match[1]));
  const capture = captureSocket(socket);
  try {
    const open = await waitUntil(() => controlFrames(state.main, 'forward_open')[0]);
    state.main.push({ type: 'forward_open_ok', id: open.id, creditBytes: 8 });
    const payload = Buffer.from('0123456789abcdefghij');
    socket.end(payload);
    const first = await waitUntil(() => binaryFrames(state.main)[0]);
    assert.deepEqual(first.data, payload.subarray(0, 8));
    await sleep(30);
    assert.equal(binaryFrames(state.main).length, 1);
    assert.equal(controlFrames(state.main, 'forward_eof').length, 0);

    state.main.push({ type: 'forward_credit', id: open.id, bytes: 8 });
    const second = await waitUntil(() => binaryFrames(state.main)[1]);
    assert.deepEqual(second.data, payload.subarray(8, 16));
    assert.equal(controlFrames(state.main, 'forward_eof').length, 0);

    state.main.push({ type: 'forward_credit', id: open.id, bytes: 8 });
    const third = await waitUntil(() => binaryFrames(state.main)[2]);
    assert.deepEqual(third.data, payload.subarray(16));
    await waitUntil(() => controlFrames(state.main, 'forward_eof').find((message) => message.id === open.id));
  } finally {
    socket.destroy();
    await state.stop();
  }
});

test('forward implements SOCKS5 CONNECT (domain/IPv4/IPv6), rejects UDP/BIND, and preserves pipelined bytes', async () => {
  const state = await startForward(parseForwardConfig({ socks: '0' }));
  const match = await state.waitStderr(/SOCKS5 127\.0\.0\.1:(\d+) \(CONNECT only via prod\)/);
  const port = Number(match[1]);
  const sockets = [];
  const connect = async () => {
    const socket = await connectTcp(port);
    sockets.push(socket);
    return { socket, capture: captureSocket(socket) };
  };
  try {
    const { socket, capture } = await connect();
    const domainRequest = Buffer.concat([
      Buffer.from([5, 1, 0]),
      Buffer.from([5, 1, 0, 3, 11]), Buffer.from('example.com'), Buffer.from([0x01, 0xbb]),
      Buffer.from('early'),
    ]);
    socket.write(domainRequest);
    assert.deepEqual(await capture.waitBytes(2), Buffer.from([5, 0]));
    const open = await waitUntil(() => controlFrames(state.main, 'forward_open')[0]);
    assert.equal(open.host, 'example.com');
    assert.equal(open.port, 443);
    assert.equal(binaryFrames(state.main).length, 0);
    state.main.push({ type: 'forward_open_ok', id: open.id, creditBytes: 256 * 1024 });
    assert.deepEqual(await capture.waitBytes(10), Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
    const early = await waitUntil(() => binaryFrames(state.main)[0]);
    assert.equal(early.id, open.id);
    assert.deepEqual(early.data, Buffer.from('early'));

    const ipv4 = await connect();
    ipv4.socket.write(Buffer.from([5, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1, 0, 80]));
    assert.deepEqual(await ipv4.capture.waitBytes(2), Buffer.from([5, 0]));
    const openV4 = await waitUntil(() => controlFrames(state.main, 'forward_open')[1]);
    assert.equal(openV4.host, '127.0.0.1');
    assert.equal(openV4.port, 80);

    const ipv6 = await connect();
    const v6Address = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    ipv6.socket.write(Buffer.concat([Buffer.from([5, 1, 0]), Buffer.from([5, 1, 0, 4]), v6Address, Buffer.from([0, 0x50])]));
    assert.deepEqual(await ipv6.capture.waitBytes(2), Buffer.from([5, 0]));
    const openV6 = await waitUntil(() => controlFrames(state.main, 'forward_open')[2]);
    assert.equal(openV6.host, '0:0:0:0:0:0:0:1');
    assert.equal(openV6.port, 80);

    for (const command of [2, 3]) {
      const rejected = await connect();
      rejected.socket.write(Buffer.from([5, 1, 0, 5, command, 0, 1, 127, 0, 0, 1, 0, 53]));
      assert.deepEqual(await rejected.capture.waitBytes(2), Buffer.from([5, 0]));
      const reply = await rejected.capture.waitBytes(10);
      assert.equal(reply[1], 7);
      await rejected.capture.waitClose();
    }
    const noAuth = await connect();
    noAuth.socket.write(Buffer.from([5, 1, 2]));
    assert.deepEqual(await noAuth.capture.waitBytes(2), Buffer.from([5, 0xff]));
    await noAuth.capture.waitClose();
    assert.equal(controlFrames(state.main, 'forward_open').length, 3);
  } finally {
    for (const socket of sockets) socket.destroy();
    await state.stop();
  }
});

test('forward --remote binds the remote port and bridges incoming channels to the local target', async () => {
  let targetConnection = null;
  let targetReceived = Buffer.alloc(0);
  const target = createTcpServer((socket) => {
    targetConnection = socket;
    socket.on('data', (chunk) => { targetReceived = Buffer.concat([targetReceived, chunk]); });
    socket.on('data', (chunk) => socket.write(Buffer.concat([Buffer.from('echo:'), chunk])));
  });
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  const targetPort = target.address().port;
  const state = await startForward(parseForwardConfig({ remote: ['8080:127.0.0.1:' + targetPort, '0:10.0.0.9:80'] }));
  try {
    const bind = await waitUntil(() => controlFrames(state.main, 'remote_forward_bind')[0]);
    assert.deepEqual({ id: bind.id, bindHost: bind.bindHost, bindPort: bind.bindPort, host: bind.host, port: bind.port }, {
      id: 1, bindHost: '127.0.0.1', bindPort: 8080, host: '127.0.0.1', port: targetPort,
    });
    const dynamicBind = await waitUntil(() => controlFrames(state.main, 'remote_forward_bind')[1]);
    assert.deepEqual({ id: dynamicBind.id, bindPort: dynamicBind.bindPort, host: dynamicBind.host }, {
      id: 2, bindPort: 0, host: '10.0.0.9',
    });

    state.main.push({ type: 'remote_forward_bind_ok', id: 1, bindHost: '127.0.0.1', bindPort: 8080 });
    await state.waitStderr(/Remote forwarding 127\.0\.0\.1:8080 -> 127\.0\.0\.1:\d+ via prod/);
    state.main.push({ type: 'remote_forward_bind_ok', id: 2, bindHost: '0.0.0.0', bindPort: 32111 });
    await state.waitStderr(/Remote forwarding 0\.0\.0\.0:32111 -> 10\.0\.0\.9:80 via prod/);

    const reverseId = REVERSE_FORWARD_ID_BASE + 5;
    state.main.push({
      type: 'remote_forward_open', id: reverseId,
      host: '127.0.0.1', port: targetPort, bindHost: '127.0.0.1', bindPort: 8080,
      originatorHost: '198.51.100.7', originatorPort: 4444, creditBytes: 16,
    });
    // 连接尚未完成前到达的远端数据进入待写缓冲，连接建立后按序写出。
    state.main.push(binaryFrame(reverseId, Buffer.from('ping')));
    await waitUntil(() => targetConnection);
    await waitUntil(() => targetReceived.toString() === 'ping');
    // 本机目标的回程数据经信用窗口发往 DO。
    const echoed = await waitUntil(() => binaryFrames(state.main).find((frame) => frame.id === reverseId && frame.data.toString() === 'echo:ping'));
    assert.equal(echoed.data.toString(), 'echo:ping');
    await waitUntil(() => controlFrames(state.main, 'forward_ack').find((message) => message.id === reverseId));

    state.main.push({ type: 'forward_credit', id: reverseId, bytes: 4 });
    targetConnection.write(Buffer.from('more'));
    // 目标主动写出的数据（不经 echo）同样经信用窗口发往 DO。
    const more = await waitUntil(() => binaryFrames(state.main).find((frame) => frame.id === reverseId && frame.data.toString() === 'more'));
    assert.ok(more);
    // DO 下发的数据写往目标，经目标 echo 回来后继续发往 DO（完整往返）。
    state.main.push(binaryFrame(reverseId, Buffer.from('hi')));
    const round = await waitUntil(() => binaryFrames(state.main).find((frame) => frame.id === reverseId && frame.data.toString() === 'echo:hi'));
    assert.ok(round);

    // 本机目标关闭写方向 -> DO 收到 forward_eof。
    targetConnection.end();
    await waitUntil(() => controlFrames(state.main, 'forward_eof').find((message) => message.id === reverseId));
    // 远端 EOF -> 本机目标收到 FIN。
    state.main.push({ type: 'forward_eof', id: reverseId });
    await waitUntil(() => targetConnection.writableEnded);
    // 远端关闭 -> 本机 socket 销毁并向 DO 回发 forward_close。
    state.main.push({ type: 'forward_close', id: reverseId });
    await waitUntil(() => targetConnection.destroyed);
    await waitUntil(() => controlFrames(state.main, 'forward_close').find((message) => message.id === reverseId));
  } finally {
    target.close();
    target.closeAllConnections?.();
    await state.stop();
  }
});

test('forward --remote fails fatally when the SSH server rejects the bind and reports unreachable targets', async () => {
  const state = await startForward(parseForwardConfig({ remote: '8080:127.0.0.1:80' }));
  const bind = await waitUntil(() => controlFrames(state.main, 'remote_forward_bind')[0]);
  state.main.push({ type: 'remote_forward_bind_error', id: bind.id, message: 'remote port forwarding failed for listen port 8080' });
  await assert.rejects(state.promise, (error) => error.kind === 'remote' && /remote port forwarding failed/.test(error.message));

  // 目标不可达：远端打开通道后本机连接失败，必须向 DO 发送 forward_close 释放 SSH 通道。
  const closing = await startForward(parseForwardConfig({ remote: '8080:127.0.0.1:1' }));
  try {
    const bind2 = await waitUntil(() => controlFrames(closing.main, 'remote_forward_bind')[0]);
    closing.main.push({ type: 'remote_forward_bind_ok', id: bind2.id, bindHost: '127.0.0.1', bindPort: 8080 });
    closing.main.push({
      type: 'remote_forward_open', id: REVERSE_FORWARD_ID_BASE + 1,
      host: '127.0.0.1', port: 1, bindHost: '127.0.0.1', bindPort: 8080,
      originatorHost: '127.0.0.1', originatorPort: 5000, creditBytes: 256 * 1024,
    });
    await waitUntil(() => controlFrames(closing.main, 'forward_close').find((message) => message.id === REVERSE_FORWARD_ID_BASE + 1));
    await closing.waitStderr(/unable to reach 127\.0\.0\.1:1/);
  } finally {
    await closing.stop();
  }
});

test('forward enforces the 24-channel cap and frees the slot when a local connection closes', async () => {  const state = await startForward(parseForwardConfig({ local: '0:remote.example:80' }));
  const match = await state.waitStderr(/Forwarding 127\.0\.0\.1:(\d+)/);
  const port = Number(match[1]);
  const sockets = [];
  try {
    for (let index = 0; index < FORWARD_MAX_CHANNELS; index++) {
      const socket = await connectTcp(port);
      sockets.push(socket);
      await waitUntil(() => controlFrames(state.main, 'forward_open').length === index + 1);
    }
    const overflow = await connectTcp(port);
    const overflowCapture = captureSocket(overflow);
    sockets.push(overflow);
    await overflowCapture.waitClose();
    await sleep(30);
    assert.equal(controlFrames(state.main, 'forward_open').length, FORWARD_MAX_CHANNELS);

    const firstOpen = controlFrames(state.main, 'forward_open')[0];
    state.main.push({ type: 'forward_close', id: firstOpen.id });
    const replacement = await connectTcp(port);
    sockets.push(replacement);
    const fifthOpen = await waitUntil(() => controlFrames(state.main, 'forward_open')[FORWARD_MAX_CHANNELS]);
    assert.equal(fifthOpen.host, 'remote.example');
    state.main.push({ type: 'forward_open_ok', id: fifthOpen.id, creditBytes: 256 * 1024 });
    state.main.push({ type: 'forward_eof', id: fifthOpen.id });
    await waitUntil(() => controlFrames(state.main, 'forward_close').find((message) => message.id === fifthOpen.id));
  } finally {
    for (const socket of sockets) socket.destroy();
    await state.stop();
  }
});

test('forward CLI validates options before network access', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-forward-args-'));
  const env = { ...process.env, EDGESSH_CONFIG: join(directory, 'config.json') };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  const run = (args) => spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', timeout: 10_000 });
  try {
    for (const [args, pattern] of [
      [['forward', 'prod'], /at least one --local, --socks or --remote/],
      [['forward', 'prod', '--local', '8080'], /--local must use LOCAL_PORT/],
      [['forward', 'prod', '--local', '8080:example.com:80', '--socks', '8080'], /Duplicate local port/],
      [['forward', 'prod', '--socks', '1080', '--bind', '0.0.0.0'], /--bind must be/],
      [['forward', 'prod', '--socks', '1080', '--json'], /--json is not valid with forward/],
      [['forward', 'prod', '--socks', '1080', '--force'], /--force is not valid with forward/],
      [['exec', 'prod', '--local', '8080:example.com:80', '--', 'true'], /only valid with forward/],
      [['forward'], /Invalid command or arguments/],
      [['forward', 'prod', 'extra', '--socks', '1080'], /Invalid command or arguments/],
    ]) {
      const result = run(args);
      assert.equal(result.status, 2, `${args.join(' ')}\n${result.stderr}`);
      if (args.includes('--json')) assert.match(result.stderr, /"kind":"usage"/);
      else assert.match(result.stderr, /^edgessh: \[usage\] /);
      assert.match(result.stderr, pattern);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('edgessh forward connects a loopback listener through a single forward-mode session', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-forward-run-'));
  const configPath = join(directory, 'config.json');
  const fingerprint = `SHA256:${'A'.repeat(43)}`;
  const seen = {};
  const listener = createHttpServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const json = (value) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      if (request.url === '/api/health') return json({ authProvider: 'github' });
      if (request.url === '/api/hosts') return json({ hosts: [{
        id: 'h1', name: 'prod', host: '127.0.0.1', port: 22, username: 'root', authMethod: 'publickey',
        fingerprint, hasCredential: true,
      }] });
      if (request.url === '/api/hosts/h1/credentials') return json({ privateKey: 'test-key' });
      if (request.url === '/api/session') {
        seen.sessionRequest = JSON.parse(body);
        return json({ sessionId: 's1', ticket: 't1' });
      }
      response.writeHead(404); response.end();
    });
  });
  const wss = new WebSocketServer({ server: listener });
  let sessionSocket;
  wss.on('connection', socket => {
    sessionSocket = socket;
    socket.on('message', (data, binary) => {
      if (binary) {
        const frame = Buffer.from(data);
        seen.binaryFrames = (seen.binaryFrames ?? 0) + 1;
        socket.send(frame);
        return;
      }
      const message = JSON.parse(data.toString());
      if (message.type === 'connect') {
        seen.connect = message;
        socket.send(JSON.stringify({ type: 'host_key', fingerprint, keyType: 'ssh-ed25519', trusted: false }));
      } else if (message.type === 'host_key_decision') {
        socket.send(JSON.stringify({ type: 'ready' }));
      } else if (message.type === 'forward_open') {
        seen.forwardOpen = message;
        socket.send(JSON.stringify({ type: 'forward_open_ok', id: message.id, creditBytes: 256 * 1024 }));
      } else if (message.type === 'forward_close') {
        seen.forwardClose = message;
      } else if (message.type === 'forward_eof') {
        seen.forwardEof = message;
      }
    });
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const origin = `http://127.0.0.1:${listener.address().port}`;
  await writeFile(configPath, JSON.stringify({ origin, tokens: { [origin]: cliToken }, knownHosts: {} }), { mode: 0o600 });
  const env = { ...process.env, EDGESSH_CONFIG: configPath };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  const child = spawn(process.execPath, [bin, '--url', origin, 'forward', 'prod', '--local', '0:example.com:8080'], { env });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  let socket;
  try {
    const match = await waitUntil(() => /Forwarding 127\.0\.0\.1:(\d+) -> example\.com:8080 via prod\n/.exec(stderr));
    const port = Number(match[1]);
    assert.equal(seen.sessionRequest.mode, 'forward');
    assert.equal(seen.connect.mode, 'forward');
    socket = await connectTcp(port);
    const capture = captureSocket(socket);
    socket.write(Buffer.from('hello through forward'));
    assert.deepEqual(await capture.waitBytes('hello through forward'.length), Buffer.from('hello through forward'));
    await waitUntil(() => seen.forwardOpen?.host === 'example.com' && seen.forwardOpen.port === 8080);
    socket.destroy();
    await waitUntil(() => (seen.forwardEof ?? seen.forwardClose)?.id === seen.forwardOpen.id);
    sessionSocket.close(1000, 'test end');
    const [code] = await once(child, 'close');
    assert.equal(code, 4, stderr);
    assert.match(stderr, /edgessh: \[remote\] /);
  } finally {
    socket?.destroy();
    child.kill();
    sessionSocket?.terminate();
    listener.closeAllConnections?.();
    await new Promise((resolve) => wss.close(() => resolve()));
    listener.close();
    await rm(directory, { recursive: true, force: true });
  }
});
