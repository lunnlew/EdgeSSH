import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConnection, createServer } from 'node:net';
import {
  isValidTunnelTargetHost, parseLocalForwardSpec, parseRemoteForwardSpec, parseSocks5Port, runForwardCommand,
  TUNNEL_MAX_DATA, TUNNEL_WINDOW,
} from '../lib/tunnel.mjs';

function socketReader(socket) {
  let buffer = Buffer.alloc(0);
  let ended = false;
  let error = null;
  const waiters = [];
  const pump = () => {
    for (const waiter of [...waiters]) {
      const outcome = waiter.compute(buffer, ended, error);
      if (!outcome) continue;
      if (outcome.error) { waiter.reject(outcome.error); continue; }
      buffer = buffer.subarray(outcome.consumed);
      waiter.resolve(outcome.value);
    }
  };
  socket.on('data', (chunk) => { buffer = Buffer.concat([buffer, chunk]); pump(); });
  socket.on('end', () => { ended = true; pump(); });
  socket.on('close', () => { ended = true; pump(); });
  socket.on('error', (err) => { error = err; ended = true; pump(); });
  const waitFor = (compute, timeout = 10_000) => new Promise((resolve, reject) => {
    const waiter = {
      compute, resolve: (value) => { clearTimeout(timer); remove(); resolve(value); },
      reject: (err) => { clearTimeout(timer); remove(); reject(err); },
    };
    const remove = () => {
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
    };
    const timer = setTimeout(() => waiter.reject(new Error('Socket read timed out')), timeout);
    waiters.push(waiter);
    pump();
  });
  return {
    readExact(length) {
      return waitFor((current, isEnded, err) => {
        if (current.length >= length) return { consumed: length, value: Buffer.from(current.subarray(0, length)) };
        if (isEnded) return { error: err ?? new Error(`Socket ended with ${current.length}/${length} bytes`) };
        return null;
      });
    },
    readToEnd() {
      return waitFor((current, isEnded, err) => {
        if (!isEnded) return null;
        if (err) return { error: err };
        return { consumed: current.length, value: Buffer.from(current) };
      });
    },
    get buffered() { return buffer.length; },
  };
}

function connectSocket(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => resolve(socket));
    socket.once('error', reject);
  });
}

function echoBehavior() {
  return {
    onData(state, data, { pushFrame, pushControl }) {
      pushFrame(state, data);
    },
    onEof(state, data, { pushFrame, pushControl }) {
      pushFrame(state, Buffer.from(`eof:${data.toString('utf8')}`));
      pushControl({ type: 'tcp_eof', id: state.id });
      pushControl({ type: 'tcp_closed', id: state.id });
      state.closed = true;
    },
  };
}

function createFakeChannel(signal, behaviors = {}) {
  const queue = [];
  let waiter = null;
  let failure = null;
  const states = new Map();
  const opens = [];
  const dataAcks = [];
  const frameFor = (id, data) => {
    const frame = Buffer.allocUnsafe(4 + data.length);
    frame.writeUInt32BE(id, 0);
    data.copy(frame, 4);
    return frame;
  };
  const fail = (error) => {
    if (failure) return;
    failure = error;
    if (waiter) { const current = waiter; waiter = null; current.reject(error); }
  };
  const push = (message) => {
    if (waiter) { const current = waiter; waiter = null; current.resolve(message); }
    else queue.push(message);
  };
  const pushControl = (message) => push(message);
  const pushFrame = (state, data) => {
    if (state.closed) return;
    for (let offset = 0; offset < data.length; offset += TUNNEL_MAX_DATA) {
      const slice = data.subarray(offset, offset + TUNNEL_MAX_DATA);
      push(Buffer.from(frameFor(state.id, slice)));
    }
  };
  signal?.addEventListener('abort', () => fail(signal.reason || new Error('Interrupted')), { once: true });
  if (signal?.aborted) fail(signal.reason || new Error('Interrupted'));
  const channel = {
    opens, dataAcks,
    fail,
    async next() {
      if (queue.length) return queue.shift();
      if (failure) throw failure;
      return new Promise((resolve, reject) => { waiter = { resolve, reject }; });
    },
    send(value) {
      if (failure) throw failure;
      if (Buffer.isBuffer(value)) {
        assert.ok(value.length >= 5 && value.length <= TUNNEL_MAX_DATA + 4);
        const id = value.readUInt32BE(0);
        const state = states.get(id);
        if (!state || state.closed) return;
        const data = Buffer.from(value.subarray(4));
        state.received.push(data);
        pushControl({ type: 'tcp_ack', id, bytes: data.length });
        state.behavior?.onData?.(state, data, { pushFrame, pushControl });
        return;
      }
      if (value.type === 'tcp_open') {
        opens.push({ id: value.id, host: value.host, port: value.port });
        const behavior = behaviors[`${value.host}:${value.port}`] ?? behaviors.default ?? echoBehavior();
        if (behavior.reject) {
          pushControl({ type: 'tcp_error', id: value.id, message: behavior.reject });
          return;
        }
        const state = { id: value.id, host: value.host, port: value.port, behavior, received: [], closed: false };
        states.set(value.id, state);
        pushControl({ type: 'tcp_opened', id: value.id });
        behavior.onOpen?.(state, { pushFrame, pushControl });
        return;
      }
      const state = states.get(value.id);
      if (!state) return;
      if (value.type === 'tcp_eof') {
        state.behavior?.onEof?.(state, Buffer.concat(state.received), { pushFrame, pushControl });
        return;
      }
      if (value.type === 'tcp_close') {
        state.closed = true;
        states.delete(value.id);
        state.behavior?.onClose?.(state);
        return;
      }
      if (value.type === 'tcp_ack') {
        dataAcks.push({ id: value.id, bytes: value.bytes });
        return;
      }
      assert.fail(`Unexpected tunnel control message ${value.type}`);
    },
  };
  return channel;
}

async function startForward(config, behaviors = {}) {
  const controller = new AbortController();
  const channel = createFakeChannel(controller.signal, behaviors);
  let stdout = '';
  let stderr = '';
  const promise = runForwardCommand(channel, config, {
    signal: controller.signal, json: true,
    stdout: { write: (chunk) => { stdout += chunk.toString(); } },
    stderr: { write: (chunk) => { stderr += chunk.toString(); } },
  });
  promise.catch(() => undefined);
  for (let attempt = 0; attempt < 200 && !stdout.includes('\n'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!stdout.includes('\n')) throw new Error(`forward did not start: ${stderr || String(await Promise.race([promise.catch((e) => e), Promise.resolve('')]))}`);
  const info = JSON.parse(stdout.slice(0, stdout.indexOf('\n')));
  return {
    controller, channel, promise, info,
    stderr: () => stderr,
    async stop(reason = 'Interrupted') {
      controller.abort(new Error(reason));
      await promise;
    },
  };
}

test('local forward and SOCKS5 option parsers validate targets and ports', () => {
  assert.deepEqual(parseLocalForwardSpec('8080:db.internal:5432'), { localPort: 8080, targetHost: 'db.internal', targetPort: 5432 });
  assert.deepEqual(parseLocalForwardSpec('15432:[::1]:5432'), { localPort: 15432, targetHost: '::1', targetPort: 5432 });
  assert.equal(parseSocks5Port('1080'), 1080);
  assert.deepEqual(parseRemoteForwardSpec('8080:localhost:3000'), { bindHost: '127.0.0.1', remotePort: 8080, localHost: 'localhost', localPort: 3000 });
  assert.deepEqual(parseRemoteForwardSpec('0:127.0.0.1:3000'), { bindHost: '127.0.0.1', remotePort: 0, localHost: '127.0.0.1', localPort: 3000 });
  assert.deepEqual(parseRemoteForwardSpec('0.0.0.0:8080:127.0.0.1:3000'), { bindHost: '0.0.0.0', remotePort: 8080, localHost: '127.0.0.1', localPort: 3000 });
  assert.deepEqual(parseRemoteForwardSpec('[::1]:8080:[::1]:3000'), { bindHost: '::1', remotePort: 8080, localHost: '::1', localPort: 3000 });
  for (const invalid of ['', '8080', '8080:host', ':8080:host:80', '8080::80', '8080:bad host:80', '8080:host:0', '8080:host:70000', '70000:host:80', 'a:b:c:d:e', '[::1:8080:host:80', '8080:[::1:80', '[::1]:bad:host:80', '*:8080:host:80']) {
    assert.throws(() => parseRemoteForwardSpec(invalid), /-R\/--remote|Remote port|Local target|bind address|local target host/);
  }
  for (const invalid of ['', '8080', '8080:host', '8080:host:0', '8080:host:65536', '0:host:80', '8080:bad host:80', '8080:bad_host:80', '8080:host:80:extra']) {
    assert.throws(() => parseLocalForwardSpec(invalid), /--local|-L\/--local/);
  }
  for (const invalid of ['', '0', '65536', '80x', '-1']) assert.throws(() => parseSocks5Port(invalid), /--socks5/);
  assert.equal(isValidTunnelTargetHost('127.0.0.1'), true);
  assert.equal(isValidTunnelTargetHost('db.internal'), true);
  assert.equal(isValidTunnelTargetHost('0:0:0:0:0:0:0:1'), true);
  assert.equal(isValidTunnelTargetHost('999.1.1.1'), false);
  assert.equal(isValidTunnelTargetHost('bad host'), false);
  assert.equal(isValidTunnelTargetHost('fe80::1%eth0'), false);
  assert.equal(isValidTunnelTargetHost('[::1]'), false);
});

test('local forward multiplexes concurrent TCP clients and stops cleanly', async () => {
  const forward = await startForward({
    local: [
      { localPort: 0, targetHost: 'echo.local', targetPort: 9002 },
      { localPort: 0, targetHost: 'alt.local', targetPort: 9003 },
    ],
  });
  assert.equal(forward.info.local.length, 2);
  assert.equal(forward.info.socks5, null);
  assert.notEqual(forward.info.local[0].port, forward.info.local[1].port);
  const first = await connectSocket(forward.info.local[0].port);
  const second = await connectSocket(forward.info.local[1].port);
  const firstReader = socketReader(first);
  const secondReader = socketReader(second);
  first.write('one');
  second.write('two');
  assert.deepEqual(await firstReader.readExact(3), Buffer.from('one'));
  assert.deepEqual(await secondReader.readExact(3), Buffer.from('two'));
  first.write('three');
  assert.deepEqual(await firstReader.readExact(5), Buffer.from('three'));
  assert.deepEqual(forward.channel.opens.map((entry) => [entry.host, entry.port]), [
    ['echo.local', 9002],
    ['alt.local', 9003],
  ]);
  assert.notEqual(forward.channel.opens[0].id, forward.channel.opens[1].id);
  first.destroy();
  second.destroy();
  await forward.stop('Interrupted');
  await assert.rejects(connectSocket(forward.info.local[0].port), { code: 'ECONNREFUSED' });
});

test('local forward supports half-close EOF and returns the final response', async () => {
  const halfClose = {
    'half.local:9002': {
      onEof(state, data, { pushFrame, pushControl }) {
        pushFrame(state, Buffer.from(`eof:${data.toString('utf8')}`));
        pushControl({ type: 'tcp_eof', id: state.id });
        pushControl({ type: 'tcp_closed', id: state.id });
        state.closed = true;
      },
    },
  };
  const forward = await startForward({ local: [{ localPort: 0, targetHost: 'half.local', targetPort: 9002 }] }, halfClose);
  const socket = await connectSocket(forward.info.local[0].port);
  const reader = socketReader(socket);
  socket.end('request');
  assert.deepEqual(await reader.readToEnd(), Buffer.from('eof:request'));
  socket.destroy();
  await forward.stop();
});

test('local forward preserves a payload larger than the flow-control window', async () => {
  const forward = await startForward({ local: [{ localPort: 0, targetHost: 'echo.local', targetPort: 9002 }] });
  const socket = await connectSocket(forward.info.local[0].port);
  const reader = socketReader(socket);
  const size = TUNNEL_WINDOW + 300_000;
  const payload = Buffer.alloc(size);
  for (let index = 0; index < payload.length; index++) payload[index] = (index * 31 + 7) & 0xff;
  let received = Buffer.alloc(0);
  let readError = null;
  const reading = (async () => {
    try {
      while (received.length < size) {
        const chunk = await reader.readExact(Math.min(65536, size - received.length));
        received = Buffer.concat([received, chunk]);
      }
    } catch (error) { readError = error; }
  })();
  const writing = new Promise((resolve, reject) => {
    let offset = 0;
    const pump = () => {
      while (offset < payload.length) {
        const slice = payload.subarray(offset, offset + 65536);
        offset += slice.length;
        if (!socket.write(slice)) {
          socket.once('drain', pump);
          return;
        }
      }
      resolve();
    };
    socket.on('error', reject);
    pump();
  });
  await writing;
  await Promise.all([reading]);
  if (readError) throw readError;
  assert.equal(received.length, size);
  assert.equal(received.equals(payload), true);
  socket.destroy();
  await forward.stop();
});

test('local forward reports server-side banner data and client write acknowledgements', async () => {
  const channelBehaviors = {
    'flood.local:9000': {
      onOpen(state, { pushFrame }) {
        const data = Buffer.alloc(150_000);
        for (let index = 0; index < data.length; index++) data[index] = (index * 17 + 3) & 0xff;
        pushFrame(state, data);
      },
    },
  };
  const forward = await startForward({ local: [{ localPort: 0, targetHost: 'flood.local', targetPort: 9000 }] }, channelBehaviors);
  const socket = await connectSocket(forward.info.local[0].port);
  const reader = socketReader(socket);
  const received = await reader.readExact(150_000);
  for (let index = 0; index < received.length; index++) assert.equal(received[index], (index * 17 + 3) & 0xff);
  for (let attempt = 0; attempt < 100 && forward.channel.dataAcks.reduce((sum, ack) => sum + ack.bytes, 0) < 150_000; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(forward.channel.dataAcks.reduce((sum, ack) => sum + ack.bytes, 0), 150_000);
  socket.destroy();
  await forward.stop();
});

test('SOCKS5 CONNECT supports no-auth, domain, IPv4, IPv6, prelude and error replies', async () => {
  const forward = await startForward({ local: [], socksPort: 0 }, {
    'refused.local:9000': { reject: 'SSH server rejected port forwarding' },
  });
  const proxyPort = forward.info.socks5.port;

  // No acceptable auth method.
  {
    const socket = await connectSocket(proxyPort);
    const reader = socketReader(socket);
    socket.write(Buffer.from([5, 1, 2]));
    assert.deepEqual(await reader.readExact(2), Buffer.from([5, 0xff]));
    socket.destroy();
  }

  // Domain CONNECT + pipelined application prelude in a single TCP write.
  {
    const socket = await connectSocket(proxyPort);
    const reader = socketReader(socket);
    const host = Buffer.from('echo.local');
    socket.write(Buffer.concat([Buffer.from([5, 1, 0]), Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([0x23, 0x2a]), Buffer.from('early')]));
    const auth = await reader.readExact(2);
    assert.deepEqual(auth, Buffer.from([5, 0]));
    const reply = await reader.readExact(10);
    assert.deepEqual(reply, Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
    assert.deepEqual(await reader.readExact(5), Buffer.from('early'));
    socket.destroy();
  }

  // IPv4 and IPv6 targets.
  {
    const socket = await connectSocket(proxyPort);
    const reader = socketReader(socket);
    socket.write(Buffer.from([5, 1, 0]));
    await reader.readExact(2);
    socket.write(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0x23, 0x2a]));
    assert.deepEqual(await reader.readExact(10), Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
    socket.write('v4');
    assert.deepEqual(await reader.readExact(2), Buffer.from('v4'));
    socket.destroy();
  }
  {
    const socket = await connectSocket(proxyPort);
    const reader = socketReader(socket);
    socket.write(Buffer.from([5, 1, 0]));
    await reader.readExact(2);
    const ipv6 = Buffer.alloc(16);
    ipv6[15] = 1;
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 4]), ipv6, Buffer.from([0x23, 0x2a])]));
    assert.deepEqual(await reader.readExact(10), Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
    socket.write('v6');
    assert.deepEqual(await reader.readExact(2), Buffer.from('v6'));
    socket.destroy();
  }

  // Unsupported command, unsupported address type and refused target.
  {
    const socket = await connectSocket(proxyPort);
    const reader = socketReader(socket);
    socket.write(Buffer.from([5, 1, 0]));
    await reader.readExact(2);
    socket.write(Buffer.from([5, 2, 0, 1, 127, 0, 0, 1, 0, 80]));
    const reply = await reader.readExact(10);
    assert.equal(reply[1], 0x07);
    socket.destroy();
  }
  {
    const socket = await connectSocket(proxyPort);
    const reader = socketReader(socket);
    socket.write(Buffer.from([5, 1, 0]));
    await reader.readExact(2);
    socket.write(Buffer.from([5, 1, 0, 9, 0, 0]));
    const reply = await reader.readExact(10);
    assert.equal(reply[1], 0x08);
    socket.destroy();
  }
  {
    const socket = await connectSocket(proxyPort);
    const reader = socketReader(socket);
    const host = Buffer.from('refused.local');
    socket.write(Buffer.concat([Buffer.from([5, 1, 0]), Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([0x23, 0x28])]));
    await reader.readExact(2);
    const reply = await reader.readExact(10);
    assert.equal(reply[1], 0x01);
    socket.destroy();
  }
  assert.equal(forward.channel.opens.some((entry) => entry.host === 'echo.local' && entry.port === 9002), true);
  assert.equal(forward.channel.opens.some((entry) => entry.host === '127.0.0.1' && entry.port === 9002), true);
  assert.equal(forward.channel.opens.some((entry) => entry.host === '0:0:0:0:0:0:0:1' && entry.port === 9002), true);
  assert.equal(forward.channel.opens.some((entry) => entry.host === 'refused.local'), true);
  await forward.stop();
});

test('forward command reports channel failure and timeout abort instead of swallowing errors', async () => {
  const forward = await startForward({ local: [{ localPort: 0, targetHost: 'echo.local', targetPort: 9002 }] });
  const socket = await connectSocket(forward.info.local[0].port);
  forward.channel.fail(new Error('SSH session closed'));
  await assert.rejects(forward.promise, /SSH session closed/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(socket.destroyed, true);
  await assert.rejects(connectSocket(forward.info.local[0].port), { code: 'ECONNREFUSED' });

  const timed = await startForward({ local: [{ localPort: 0, targetHost: 'echo.local', targetPort: 9002 }] });
  timed.controller.abort(new Error('CLI operation timed out'));
  await assert.rejects(timed.promise, /CLI operation timed out/);
});

test('SOCKS5 request with invalid domain bytes closes with failure instead of opening a tunnel', async () => {
  const forward = await startForward({ local: [], socksPort: 0 });
  const socket = await connectSocket(forward.info.socks5.port);
  const reader = socketReader(socket);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), Buffer.from([5, 1, 0, 3, 3]), Buffer.from('a b'), Buffer.from([0, 80])]));
  assert.deepEqual(await reader.readExact(2), Buffer.from([5, 0]));
  const reply = await reader.readExact(10);
  assert.equal(reply[1], 0x01);
  assert.equal(forward.channel.opens.length, 0);
  socket.destroy();
  await forward.stop();
});
