import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { execute } from '../lib/operations.mjs';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));

class OutputSink extends EventEmitter {
  constructor({ blockFirst = 0 } = {}) {
    super();
    this.blockFirst = blockFirst;
    this.writes = 0;
    this.chunks = [];
    this.drainWaits = 0;
    this.drainResolved = 0;
    this.pending = false;
  }
  write(value) {
    this.chunks.push(Buffer.from(value));
    this.writes++;
    if (this.pending) return true;
    if (this.blockFirst > 0) {
      this.blockFirst--;
      this.pending = true;
      return false;
    }
    return true;
  }
  releaseDrain() {
    if (!this.pending) return false;
    this.pending = false;
    this.drainResolved++;
    this.emit('drain');
    return true;
  }
  text() { return Buffer.concat(this.chunks).toString('utf8'); }
  events() { return this.text().trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
}

class FakeChannel {
  constructor({ output = [], result = { exitCode: 0, signal: null } } = {}) {
    this.sent = [];
    this.output = output;
    this.result = result;
    this.queue = [];
    this.waiter = null;
    this.failure = null;
  }
  deliver(message) {
    if (this.waiter) { const waiter = this.waiter; this.waiter = null; waiter.resolve(message); }
    else this.queue.push(message);
  }
  deliverAll() {
    for (const [stream, data] of this.output) {
      const payload = Buffer.from(data);
      const frame = Buffer.allocUnsafe(payload.length + 1);
      frame[0] = stream === 'stderr' ? 2 : 1;
      payload.copy(frame, 1);
      this.deliver(frame);
    }
    this.deliver({ type: 'exec_result', ...this.result });
  }
  send(value) { this.sent.push(Buffer.isBuffer(value) ? Buffer.from(value) : value); }
  fail(error) { this.failure ||= error; if (this.waiter) { const waiter = this.waiter; this.waiter = null; waiter.reject(this.failure); } }
  close() { this.fail(new Error('Connection is closed')); }
  next() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => { this.waiter = { resolve, reject }; });
  }
  async until(type, onMessage) {
    for (;;) {
      const message = await this.next();
      if (message.type === 'error' || message.type === 'sftp_error') throw new Error(message.message || 'EdgeSSH operation failed');
      if (message.type === type) return message;
      await onMessage?.(message);
    }
  }
}

const baseOptions = { 'max-output': 1024 * 1024, json: false };

test('execute --json-stream emits ordered start-less NDJSON events with base64 chunks and exit summary', async () => {
  const channel = new FakeChannel({
    output: [['stdout', 'hello '], ['stderr', 'warn'], ['stdout', Buffer.from([0, 1, 255])], ['stdout', '世界']],
    result: { exitCode: 7, signal: null },
  });
  const stdout = new OutputSink();
  channel.deliverAll();
  const code = await execute(channel, { ...baseOptions, 'json-stream': true }, { stdin: Readable.from([]), stdout });
  assert.equal(code, 7);
  const events = stdout.events();
  assert.deepEqual(events.map(event => event.type), ['stdout', 'stderr', 'stdout', 'stdout', 'exit']);
  assert.equal(Buffer.from(events[0].data, 'base64').toString('utf8'), 'hello ');
  assert.equal(Buffer.from(events[1].data, 'base64').toString('utf8'), 'warn');
  assert.deepEqual([...Buffer.from(events[2].data, 'base64')], [0, 1, 255]);
  assert.equal(Buffer.from(events[3].data, 'base64').toString('utf8'), '世界');
  for (const event of events.slice(0, 4)) assert.equal(event.encoding, 'base64');
  assert.deepEqual(events[4], { type: 'exit', exitCode: 7, signal: null, bytes: { stdout: 6 + 3 + 6, stderr: 4 } });
  assert.equal(stdout.text().endsWith('\n'), true);
});

test('execute --json-stream keeps output limit, ack flow control and error classification', async () => {
  const frame = Buffer.alloc(32 * 1024, 0x61);
  const channel = new FakeChannel({
    output: Array.from({ length: 40 }, () => ['stdout', frame]),
    result: { exitCode: 0, signal: null },
  });
  channel.deliverAll();
  const stdout = new OutputSink();
  const code = await execute(channel, { ...baseOptions, 'json-stream': true, 'max-output': 2 * 1024 * 1024 }, { stdin: Readable.from([]), stdout });
  assert.equal(code, 0);
  assert.deepEqual(channel.sent.filter(value => value?.type === 'exec_output_ack').map(value => value.bytes), [512 * 1024, 1024 * 1024]);
  assert.equal(stdout.events().at(-1).bytes.stdout, 40 * frame.length);

  const limited = new FakeChannel({ output: Array.from({ length: 20 }, () => ['stdout', frame]), result: { exitCode: 0, signal: null } });
  limited.deliverAll();
  await assert.rejects(
    execute(limited, { ...baseOptions, 'json-stream': true, 'max-output': 500 * 1024 }, { stdin: Readable.from([]), stdout: new OutputSink() }),
    error => error.kind === 'remote' && /output limit exceeded/.test(error.message),
  );
  const invalid = new FakeChannel();
  invalid.deliver(Buffer.from([0, 1]));
  invalid.deliver({ type: 'exec_result', exitCode: 0, signal: null });
  await assert.rejects(
    execute(invalid, { ...baseOptions, 'json-stream': true }, { stdin: Readable.from([]), stdout: new OutputSink() }),
    error => error.kind === 'remote' && /Invalid exec output frame/.test(error.message),
  );
  const closed = new FakeChannel();
  closed.deliver(Buffer.from([1, 0x41]));
  closed.deliver({ type: 'exec_result', exitCode: null, signal: 'TERM' });
  const stdoutClosed = new OutputSink();
  const closedCode = await execute(closed, { ...baseOptions, 'json-stream': true }, { stdin: Readable.from([]), stdout: stdoutClosed });
  assert.equal(closedCode, 255);
  assert.deepEqual(stdoutClosed.events().at(-1), { type: 'exit', exitCode: 255, signal: 'TERM', bytes: { stdout: 1, stderr: 0 } });
});

test('execute --json-stream honors stdout backpressure before acknowledging output windows', async () => {
  const frame = Buffer.alloc(64 * 1024, 0x62);
  const channel = new FakeChannel({ output: Array.from({ length: 9 }, () => ['stdout', frame]), result: { exitCode: 0, signal: null } });
  channel.deliverAll();
  const stdout = new OutputSink({ blockFirst: 1 });
  const running = execute(channel, { ...baseOptions, 'json-stream': true, 'max-output': 2 * 1024 * 1024 }, { stdin: Readable.from([]), stdout });
  // 第一帧写出后被背压阻塞：drain 前不应发送任何输出确认。
  for (let i = 0; i < 20 && stdout.writes < 1; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(stdout.writes, 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(channel.sent.filter(value => value?.type === 'exec_output_ack').length, 0);
  assert.equal(stdout.releaseDrain(), true);
  const code = await running;
  assert.equal(code, 0);
  assert.deepEqual(channel.sent.filter(value => value?.type === 'exec_output_ack').map(value => value.bytes), [512 * 1024]);
  assert.equal(stdout.events().length, 10);
});

test('execute --json leaves the legacy single-object output unchanged when json-stream flag is absent', async () => {
  const channel = new FakeChannel({ output: [['stdout', 'Linux\n'], ['stderr', 'noise']], result: { exitCode: 0, signal: null } });
  channel.deliverAll();
  const stdout = new OutputSink();
  const code = await execute(channel, { ...baseOptions, json: true }, { stdin: Readable.from([]), stdout });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout.text()), { stdout: 'Linux\n', stderr: 'noise', exitCode: 0, signal: null });
});

test('bin validates --json-stream flags before any network access', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-json-stream-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { ...process.env, EDGESSH_CONFIG: join(directory, 'missing.json') };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  const run = (args) => spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', timeout: 10_000 });
  for (const [args, pattern] of [
    [['hosts', '--json-stream'], /--json-stream is only valid with exec/],
    [['exec', 'prod', '--json', '--json-stream', '--', 'true'], /Use either --json or --json-stream/],
  ]) {
    const result = run(args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, pattern);
  }
});

async function startExecServer(mode) {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { WebSocketServer } = await import('ws');
  const fingerprint = `SHA256:${'A'.repeat(43)}`;
  const listener = createServer((request, response) => {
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
      if (request.url === '/api/session') return json({ sessionId: 's1', ticket: 't1' });
      response.writeHead(404); response.end();
    });
  });
  const wss = new WebSocketServer({ server: listener });
  wss.on('connection', socket => {
    socket.on('message', (data, binary) => {
      if (binary) return;
      const message = JSON.parse(data.toString());
      if (message.type === 'connect') {
        socket.send(JSON.stringify({ type: 'host_key', fingerprint, keyType: 'ssh-ed25519', trusted: false }));
      } else if (message.type === 'host_key_decision') {
        socket.send(JSON.stringify({ type: 'ready' }));
        setImmediate(() => {
          if (mode === 'error') {
            socket.send(JSON.stringify({ type: 'error', message: 'remote exploded', retryable: true }));
            return;
          }
          const frame = Buffer.concat([Buffer.from([1]), Buffer.from('hello\n')]);
          socket.send(frame);
          socket.send(JSON.stringify({ type: 'exec_result', exitCode: 3, signal: null }));
        });
      }
    });
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const origin = `http://127.0.0.1:${listener.address().port}`;
  return {
    origin,
    close: async () => {
      for (const socket of wss.clients) socket.terminate();
      await new Promise(resolve => wss.close(resolve));
      listener.closeAllConnections?.();
      await new Promise(resolve => listener.close(resolve));
    },
  };
}

test('edgessh exec --json-stream emits start/stdout/exit events and error events end to end', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-json-stream-bin-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = await startExecServer('ok');
  t.after(() => server.close());
  const configPath = join(directory, 'config.json');
  const token = 'edgessh_cli_' + 'F'.repeat(43);
  await writeFile(configPath, JSON.stringify({ origin: server.origin, tokens: { [server.origin]: token }, knownHosts: {} }), { mode: 0o600 });
  const env = { ...process.env, EDGESSH_CONFIG: configPath };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, '--url', server.origin, ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
  const ok = await run(['exec', 'prod', '--json-stream', '--', 'echo hello']);
  assert.equal(ok.code, 3, ok.stderr);
  assert.equal(ok.stderr, '');
  const events = ok.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.type), ['start', 'stdout', 'exit']);
  assert.deepEqual(events[0], { type: 'start', host: 'prod', hostId: 'h1', command: 'echo hello' });
  assert.equal(Buffer.from(events[1].data, 'base64').toString('utf8'), 'hello\n');
  assert.deepEqual(events[2], { type: 'exit', exitCode: 3, signal: null, bytes: { stdout: 6, stderr: 0 } });
  assert.equal(await readFile(configPath, 'utf8').then(text => JSON.parse(text).origin), server.origin);

  const failing = await startExecServer('error');
  t.after(() => failing.close());
  await writeFile(configPath, JSON.stringify({ origin: failing.origin, tokens: { [failing.origin]: token }, knownHosts: {} }), { mode: 0o600 });
  const error = await new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, '--url', failing.origin, 'exec', 'prod', '--json-stream', '--', 'echo hello'], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
  assert.equal(error.code, 4, error.stderr);
  assert.equal(error.stderr, '');
  const failedEvents = error.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(failedEvents.map(event => event.type), ['start', 'error']);
  assert.deepEqual(failedEvents[1], { type: 'error', error: 'remote exploded', kind: 'remote' });
});

const TIMING_PATTERN = /^edgessh timing: auth discover=\d+\.\d+ms, hosts=\d+\.\d+ms, credentials=\d+\.\d+ms, session ticket=\d+\.\d+ms, WS open=\d+\.\d+ms, SSH ready=\d+\.\d+ms, total=\d+\.\d+ms$/;

test('edgessh --timings / EDGESSH_TIMING prints phases to stderr without touching stdout JSON', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-timing-bin-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = await startExecServer('ok');
  t.after(() => server.close());
  const configPath = join(directory, 'config.json');
  const token = 'edgessh_cli_' + 'T'.repeat(43);
  await writeFile(configPath, JSON.stringify({ origin: server.origin, tokens: { [server.origin]: token }, knownHosts: {} }), { mode: 0o600 });
  const baseEnv = { ...process.env, EDGESSH_CONFIG: configPath };
  delete baseEnv.EDGESSH_TOKEN;
  delete baseEnv.EDGESSH_ACCESS_TOKEN;
  delete baseEnv.EDGESSH_TIMING;
  const run = (args, env = baseEnv) => new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, '--url', server.origin, ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });

  const plain = await run(['exec', 'prod', '--json', '--', 'echo hello']);
  assert.equal(plain.code, 3, plain.stderr);
  assert.equal(plain.stderr, '');
  assert.deepEqual(JSON.parse(plain.stdout), { stdout: 'hello\n', stderr: '', exitCode: 3, signal: null });

  const flag = await run(['exec', 'prod', '--json', '--timings', '--', 'echo hello']);
  assert.equal(flag.code, 3, flag.stderr);
  assert.deepEqual(JSON.parse(flag.stdout), { stdout: 'hello\n', stderr: '', exitCode: 3, signal: null });
  assert.match(flag.stderr.trim(), TIMING_PATTERN);

  const fromEnv = await run(['exec', 'prod', '--json', '--', 'echo hello'], { ...baseEnv, EDGESSH_TIMING: '1' });
  assert.equal(fromEnv.code, 3, fromEnv.stderr);
  assert.deepEqual(JSON.parse(fromEnv.stdout), { stdout: 'hello\n', stderr: '', exitCode: 3, signal: null });
  assert.match(fromEnv.stderr.trim(), TIMING_PATTERN);

  const streamed = await run(['exec', 'prod', '--json-stream', '--timings', '--', 'echo hello']);
  assert.equal(streamed.code, 3, streamed.stderr);
  const events = streamed.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.type), ['start', 'stdout', 'exit']);
  assert.match(streamed.stderr.trim(), TIMING_PATTERN);
});


