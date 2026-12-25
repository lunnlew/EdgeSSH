import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:net';
import { runForwardCommand } from '../lib/tunnel.mjs';

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for reverse forwarding test condition');
}

function createReverseChannel(signal, { rejectReverse = false } = {}) {
  const queue = [];
  let waiter = null;
  let failure = null;
  const fail = (error) => {
    if (failure) return;
    failure = error;
    if (waiter) { const current = waiter; waiter = null; current.reject(error); }
  };
  signal?.addEventListener('abort', () => fail(signal.reason || new Error('Interrupted')), { once: true });
  const push = (message) => {
    if (waiter) { const current = waiter; waiter = null; current.resolve(message); }
    else queue.push(message);
  };
  const channel = {
    rejectReverse,
    reverseOpens: [],
    reverseReadies: [],
    reverseCloses: [],
    reverseEofs: [],
    received: new Map(),
    fail,
    async next() {
      if (queue.length) return queue.shift();
      if (failure) throw failure;
      return new Promise((resolve, reject) => { waiter = { resolve, reject }; });
    },
    send(value) {
      if (failure) throw failure;
      if (Buffer.isBuffer(value)) {
        const id = value.readUInt32BE(0);
        const data = Buffer.from(value.subarray(4));
        const list = this.received.get(id) ?? [];
        list.push(data);
        this.received.set(id, list);
        push({ type: 'tcp_ack', id, bytes: data.length });
        return;
      }
      if (value.type === 'tcp_reverse_open') {
        this.reverseOpens.push({ id: value.id, host: value.host, port: value.port });
        if (this.rejectReverse) push({ type: 'tcp_reverse_error', id: value.id, message: 'bind failed' });
        else push({ type: 'tcp_reverse_opened', id: value.id, port: 20000 + value.id, host: value.host });
        return;
      }
      if (value.type === 'tcp_reverse_ready') { this.reverseReadies.push(value.id); return; }
      if (value.type === 'tcp_close') { this.reverseCloses.push(value.id); return; }
      if (value.type === 'tcp_eof') { this.reverseEofs.push(value.id); return; }
      if (value.type === 'tcp_ack') return;
      assert.fail(`Unexpected tunnel control message ${value.type}`);
    },
    open(id, reverseId) {
      push({ type: 'tcp_reverse_connection', id, reverseId, originHost: '192.0.2.1', originPort: 5555 });
    },
    sendData(id, data) {
      const bytes = Buffer.from(data);
      const frame = Buffer.allocUnsafe(4 + bytes.length);
      frame.writeUInt32BE(id, 0);
      bytes.copy(frame, 4);
      push(frame);
    },
    sendEof(id) { push({ type: 'tcp_eof', id }); },
    sendClosed(id) { push({ type: 'tcp_closed', id }); },
  };
  return channel;
}

async function startRemote(channel, controller, target) {
  let stdout = '';
  let stderr = '';
  const promise = runForwardCommand(channel, {
    local: [], socksPort: undefined,
    remote: [{ bindHost: '127.0.0.1', remotePort: 0, localHost: '127.0.0.1', localPort: target }],
  }, {
    signal: controller.signal, json: true,
    stdout: { write: (chunk) => { stdout += chunk.toString(); } },
    stderr: { write: (chunk) => { stderr += chunk.toString(); } },
  });
  promise.catch(() => undefined);
  await waitFor(() => stdout.includes('\n'));
  const info = JSON.parse(stdout.slice(0, stdout.indexOf('\n')));
  return { promise, info, stdout: () => stdout, stderr: () => stderr };
}

test('remote forwarding registers a server port and bridges server traffic to the local target', async () => {
  const sockets = new Set();
  const echoServer = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.on('data', (chunk) => socket.write(chunk));
  });
  await new Promise((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
  const echoPort = echoServer.address().port;
  const controller = new AbortController();
  const channel = createReverseChannel(controller.signal);
  const forward = await startRemote(channel, controller, echoPort);
  try {
    assert.deepEqual(forward.info.local, []);
    assert.equal(forward.info.socks5, null);
    assert.deepEqual(forward.info.remote, [{
      address: '127.0.0.1', port: 20001, localHost: '127.0.0.1', localPort: echoPort,
    }]);
    assert.deepEqual(channel.reverseOpens, [{ id: 1, host: '127.0.0.1', port: 0 }]);

    const tunnelId = 0x80000001;
    channel.open(tunnelId, 1);
    await waitFor(() => channel.reverseReadies.includes(tunnelId));
    channel.sendData(tunnelId, 'hello-reverse');
    await waitFor(() => Buffer.concat(channel.received.get(tunnelId) ?? []).toString() === 'hello-reverse');

    channel.sendEof(tunnelId);
    await waitFor(() => channel.reverseEofs.includes(tunnelId) || channel.reverseCloses.includes(tunnelId));
    channel.sendClosed(tunnelId);
    await waitFor(() => channel.reverseCloses.includes(tunnelId) || channel.reverseReadies.includes(tunnelId));
  } finally {
    controller.abort(new Error('Interrupted'));
    await forward.promise;
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => echoServer.close(resolve));
  }
});

test('remote forwarding rejects failed registrations and closes channels when the local target is unreachable', async () => {
  {
    const controller = new AbortController();
    const channel = createReverseChannel(controller.signal, { rejectReverse: true });
    await assert.rejects(
      runForwardCommand(channel, {
        local: [], socksPort: undefined,
        remote: [{ bindHost: '127.0.0.1', remotePort: 8080, localHost: '127.0.0.1', localPort: 3000 }],
      }, { signal: controller.signal, json: true, stdout: { write() {} }, stderr: { write() {} } }),
      /bind failed/,
    );
    assert.deepEqual(channel.reverseOpens, [{ id: 1, host: '127.0.0.1', port: 8080 }]);
  }
  {
    const probe = createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const closedPort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const controller = new AbortController();
    const channel = createReverseChannel(controller.signal);
    const forward = await startRemote(channel, controller, closedPort);
    try {
      channel.open(0x80000002, 1);
      await waitFor(() => channel.reverseCloses.includes(0x80000002));
      assert.equal(channel.reverseReadies.includes(0x80000002), false);
    } finally {
      controller.abort(new Error('Interrupted'));
      await forward.promise;
    }
  }
});
