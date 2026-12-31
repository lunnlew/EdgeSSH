import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { parseSftpAdapterArgs, runRawSftp } from '../lib/sftp-adapter.mjs';

const cliToken = 'edgessh_cli_' + 'D'.repeat(43);
const adapter = fileURLToPath(new URL('../sftp-adapter.mjs', import.meta.url));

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

class FakeRawChannel {
  constructor() {
    this.sent = [];
    this.queue = [];
    this.waiter = null;
    this.failure = null;
  }
  send(value) {
    if (this.failure) throw this.failure;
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

test('parseSftpAdapterArgs accepts OpenSSH sftp/scp -S invocations and rejects non-SFTP modes', () => {
  assert.deepEqual(parseSftpAdapterArgs([
    '-oForwardX11', 'no', '-oPermitLocalCommand', 'no', '-oClearAllForwardings', 'yes',
    '-oControlMaster', 'no', '-o', 'BatchMode=yes', '-oForwardAgent', 'no',
    '-oPort', '2222', '-l', 'user', '-s', '--', 'example.com', 'sftp',
  ], {}), { remoteHost: 'example.com', selector: 'example.com' });
  assert.deepEqual(parseSftpAdapterArgs([
    '-x', '-oPermitLocalCommand=no', '-oClearAllForwardings=yes', '-oRemoteCommand=none',
    '-oRequestTTY=no', '-oControlMaster=no', '-o', 'BatchMode=yes', '-oForwardAgent=no',
    '-l', 'user', '-s', '--', 'example.com', 'sftp',
  ], {}), { remoteHost: 'example.com', selector: 'example.com' });
  assert.equal(parseSftpAdapterArgs(['-s', '--', 'user@example.com', 'sftp'], {}).selector, 'example.com');
  assert.equal(parseSftpAdapterArgs(['-s', 'example.com', 'sftp'], { EDGESSH_HOST: 'prod' }).selector, 'prod');
  assert.equal(parseSftpAdapterArgs(['-v', '-4', '-s', '--', 'example.com', 'sftp'], {}).selector, 'example.com');
  for (const [argv, env, pattern] of [
    [['example.com', 'scp', '-t', '/tmp/x'], {}, /only supports the SFTP subsystem/],
    [['-s', '--', 'example.com', 'exec'], {}, /expects a destination and the "sftp" subsystem only/],
    [['-s', '--', 'example.com', 'sftp', 'extra'], {}, /expects a destination and the "sftp" subsystem only/],
    [['-i', '/tmp/key', '-s', '--', 'example.com', 'sftp'], {}, /does not accept -i/],
    [['-J', 'jump', '-s', '--', 'example.com', 'sftp'], {}, /does not support OpenSSH option/],
    [['-o', '-s', '--', 'example.com', 'sftp'], {}, /Missing -o option value/],
    [['-s', '--', 'example.com', 'sftp'], { EDGESSH_HOST: 'bad\nhost' }, /Invalid EDGESSH_HOST/],
  ]) {
    assert.throws(() => parseSftpAdapterArgs(argv, env), (error) => error.kind === 'usage' && pattern.test(error.message));
  }
});

test('runRawSftp relays stdin/stdout with credits, acknowledges output, and returns exit status', async () => {
  const channel = new FakeRawChannel();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdoutChunks = [];
  const stderrChunks = [];
  stdout.on('data', (chunk) => stdoutChunks.push(chunk));
  stderr.on('data', (chunk) => stderrChunks.push(chunk));
  const running = runRawSftp(channel, 4, { stdin, stdout, stderr });
  stdin.write(Buffer.from([1, 2, 3, 4, 5, 6]));
  const binary = () => channel.sent.filter(Buffer.isBuffer);
  const controls = (type) => channel.sent.filter((value) => !Buffer.isBuffer(value) && value.type === type);
  await waitUntil(() => binary().length === 1 && binary()[0].length === 4);
  assert.deepEqual(binary()[0], Buffer.from([1, 2, 3, 4]));
  channel.push({ type: 'sftp_raw_credit', bytes: 4 });
  await waitUntil(() => binary().length === 2);
  assert.deepEqual(binary()[1], Buffer.from([5, 6]));
  stdin.end();
  await waitUntil(() => controls('sftp_raw_eof').length === 1);
  for (let index = 0; index < 4; index++) channel.push(Buffer.alloc(64 * 1024, index + 1));
  await waitUntil(() => controls('sftp_raw_output_ack').length === 1);
  assert.deepEqual(controls('sftp_raw_output_ack')[0], { type: 'sftp_raw_output_ack', bytes: 262144 });
  channel.push({ type: 'sftp_raw_stderr', data: Buffer.from('oops').toString('base64'), bytes: 4 });
  channel.push({ type: 'sftp_raw_eof' });
  channel.push({ type: 'sftp_raw_close', exitCode: 7 });
  assert.equal(await running, 7);
  assert.equal(Buffer.concat(stdoutChunks).length, 262144);
  assert.equal(Buffer.concat(stdoutChunks)[0], 1);
  assert.equal(Buffer.concat(stdoutChunks).at(-1), 4);
  assert.equal(Buffer.concat(stderrChunks).toString(), 'oops');
  assert.equal(controls('sftp_raw_eof').length, 1);
});

test('runRawSftp rejects credits above the initial window', async () => {
  const channel = new FakeRawChannel();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdout.resume();
  const running = runRawSftp(channel, 4, { stdin, stdout, stderr: new PassThrough() });
  stdin.write(Buffer.from([1, 2, 3, 4, 5]));
  await waitUntil(() => channel.sent.filter(Buffer.isBuffer).length === 1);
  channel.push({ type: 'sftp_raw_credit', bytes: 5 });
  await assert.rejects(running, (error) => error.kind === 'remote' && /Invalid SFTP input credit/.test(error.message));
  stdin.destroy();
});

test('edgessh-sftp executable streams a raw SFTP subsystem session end to end', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-sftp-adapter-'));
  const configPath = join(directory, 'config.json');
  const fingerprint = `SHA256:${'B'.repeat(43)}`;
  const input = Buffer.from('raw-sftp-client-bytes');
  const output = Buffer.concat([Buffer.from([5, 1, 0]), Buffer.alloc(70 * 1024, 0x2a)]);
  const seen = { controls: [], input: [] };
  const listener = createHttpServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const json = (value) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      if (request.url === '/api/health') return json({ authProvider: 'github' });
      if (request.url === '/api/connect') {
        seen.sessionRequest = JSON.parse(body);
        return json({
          sessionId: 's1', ticket: 't1', mode: 'sftp',
          host: {
            id: 'h1', name: 'prod', host: '127.0.0.1', port: 22, username: 'root', authMethod: 'publickey',
            termType: 'xterm-256color', fingerprint, hasCredential: true,
          },
        });
      }
      response.writeHead(404); response.end();
    });
  });
  const wss = new WebSocketServer({ server: listener });
  wss.on('connection', (socket, request) => {
    if (request.url?.startsWith('/api/sftp')) {
      socket.on('message', (data, binary) => {
        if (binary) { seen.input.push(Buffer.from(data)); return; }
        const message = JSON.parse(data.toString());
        seen.controls.push(message);
        if (message.type === 'sftp_raw_init') {
          socket.send(JSON.stringify({ type: 'sftp_raw_ready', creditBytes: 256 * 1024 }));
        } else if (message.type === 'sftp_raw_eof') {
          for (let offset = 0; offset < output.length; offset += 32768) {
            socket.send(output.subarray(offset, offset + 32768));
          }
          socket.send(JSON.stringify({ type: 'sftp_raw_eof' }));
          socket.send(JSON.stringify({ type: 'sftp_raw_close', exitCode: 9 }));
        }
      });
      return;
    }
    socket.on('message', (data, binary) => {
      if (binary) return;
      const message = JSON.parse(data.toString());
      if (message.type === 'connect') {
        seen.connect = message;
        socket.send(JSON.stringify({ type: 'host_key', fingerprint, keyType: 'ssh-ed25519', trusted: false }));
      } else if (message.type === 'host_key_decision') {
        socket.send(JSON.stringify({ type: 'ready' }));
        socket.send(JSON.stringify({ type: 'sftp_attach', url: '/api/sftp?token=11111111-1111-4111-8111-111111111111&session=s1' }));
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
  delete env.EDGESSH_HOST;
  try {
    const child = spawn(process.execPath, [
      adapter, '-oForwardX11', 'no', '-o', 'BatchMode=yes', '-l', 'ignored', '-s', '--', 'prod', 'sftp',
    ], { env });
    const stdoutChunks = [];
    let stderr = '';
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const [code] = await once(child, 'close');
    assert.equal(code, 9, stderr);
    assert.deepEqual(Buffer.concat(stdoutChunks), output);
    assert.deepEqual(seen.sessionRequest, { host: 'prod', mode: 'sftp' });
    assert.equal(seen.connect.mode, 'sftp');
    assert.equal(seen.connect.hostId, 'h1');
    assert.equal(seen.connect.privateKey, undefined);
    assert.equal(seen.connect.host, undefined);
    assert.deepEqual(Buffer.concat(seen.input), input);
    assert.ok(seen.input.every((chunk) => chunk.length <= 64 * 1024));
    assert.deepEqual(seen.controls.map((message) => message.type), ['sftp_raw_init', 'sftp_raw_eof']);
  } finally {
    for (const socket of wss.clients) socket.terminate();
    await new Promise((resolve) => wss.close(resolve));
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('edgessh-sftp validates OpenSSH arguments before loading configuration', async () => {
  const result = spawnSync(process.execPath, [adapter, '--', 'example.com', 'sftp'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /edgessh-sftp: \[usage\] .*only supports the SFTP subsystem/);
});
