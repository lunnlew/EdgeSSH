import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { gitHostSelector, validateGitRemoteCommand } from '../lib/operations.mjs';

const cliToken = 'edgessh_cli_' + 'B'.repeat(43);
const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));

test('gitHostSelector derives a saved-host selector and validateGitRemoteCommand allows only pack commands', () => {
  assert.equal(gitHostSelector('git@github.com'), 'github.com');
  assert.equal(gitHostSelector('example.internal'), 'example.internal');
  assert.equal(gitHostSelector('deploy@[::1]'), '[::1]');
  for (const invalid of ['', 'git@', '-oops', 'git@-oops', 'host\nname', 'x'.repeat(256)]) {
    assert.throws(() => gitHostSelector(invalid), error => error.kind === 'usage' && /Invalid Git remote host/.test(error.message));
  }
  for (const valid of [
    "git-upload-pack 'repo.git'",
    "git-receive-pack '/srv/my repo.git'",
    "git-upload-pack 'org/a'\\''b.git'",
    'git-upload-pack repo.git',
  ]) assert.equal(validateGitRemoteCommand(valid), valid);
  for (const invalid of [
    'git-upload-pack', "git-upload-pack  'repo.git'", "git-upload-pack ''", "rm -rf /", "git-upload-archive 'repo.git'",
    "git-upload-pack 'repo'; id", "git-upload-pack '--strict'", 'git-upload-pack --strict',
    "git-upload-pack 'repo.git'\nrm -rf /", "git-upload-pack 'repo.git'\0",
    `git-upload-pack '${'x'.repeat(4096)}'`,
  ]) assert.throws(() => validateGitRemoteCommand(invalid), error => error.kind === 'usage' && /git-upload-pack or git-receive-pack/.test(error.message));
});

test('git-ssh argument validation happens before login and rejects unsafe or incompatible options', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-git-ssh-'));
  const env = { ...process.env, EDGESSH_CONFIG: join(directory, 'config.json') };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  const run = args => spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', timeout: 10_000 });
  try {
    let result = run(['git-ssh', '--host', 'prod', 'git@host', 'rm -rf /']);
    assert.equal(result.status, 2); assert.match(result.stderr, /^edgessh: \[usage\] /); assert.match(result.stderr, /git-upload-pack or git-receive-pack/);
    result = run(['ls', 'prod', '--host', 'prod']);
    assert.equal(result.status, 2); assert.match(result.stderr, /--host is only valid with git-ssh/);
    result = run(['git-ssh', '--host', 'prod', '--json', 'git@host', "git-upload-pack 'repo.git'"]);
    assert.equal(result.status, 2); assert.match(result.stderr, /--json is not valid with git-ssh/);
    result = run(['git-ssh', '--host', 'prod', '--force', 'git@host', "git-upload-pack 'repo.git'"]);
    assert.equal(result.status, 2); assert.match(result.stderr, /--force is not valid with git-ssh/);
    result = run(['git-ssh', '--host', 'prod', '--stdin', 'git@host', "git-upload-pack 'repo.git'"]);
    assert.equal(result.status, 2); assert.match(result.stderr, /only valid with exec/);
    result = run(['git-ssh', '--host', 'prod', '--max-output', '67108865', 'git@host', "git-upload-pack 'repo.git'"]);
    assert.equal(result.status, 2); assert.match(result.stderr, /--max-output must be/);
    result = run(['git-ssh', '--host', '', 'git@host', "git-upload-pack 'repo.git'"]);
    assert.equal(result.status, 2); assert.match(result.stderr, /--host requires/);
    result = run(['hosts', '--name', 'CI']);
    assert.equal(result.status, 2); assert.match(result.stderr, /--name is only valid with login/);
    result = run(['login', '--name', 'CI', '--token', cliToken]);
    assert.equal(result.status, 2); assert.match(result.stderr, /--name cannot be used with --token/);
    result = run(['login', '--name', '   ']);
    assert.equal(result.status, 2); assert.match(result.stderr, /--name must be/);
    result = run(['git-ssh', '--host', 'prod', '--max-output', '1048576', '--max-stdin', '1048576', '--timeout', '30', 'git@host', "git-upload-pack 'repo.git'"]);
    assert.equal(result.status, 3); assert.match(result.stderr, /Run edgessh login/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('git-ssh streams raw binary stdin/stdout/stderr through bounded exec and preserves exit code', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-git-ssh-run-'));
  const configPath = join(directory, 'config.json');
  const fingerprint = `SHA256:${'A'.repeat(43)}`;
  const input = Buffer.alloc(150 * 1024 + 17);
  for (let i = 0; i < input.length; i++) input[i] = (i * 31 + 7) % 256;
  const stdoutPayload = Buffer.concat([Buffer.from([0, 1, 2, 0xff, 0xfe]), Buffer.from('pack-data'), Buffer.alloc(80 * 1024 + 3, 0x5a)]);
  for (let i = 0; i < stdoutPayload.length; i++) stdoutPayload[i] = (stdoutPayload[i] + i) % 256;
  const stderrPayload = Buffer.from('remote: progress 50%\n');
  const seen = {};
  const inputFrames = [];
  let inputBytes = 0;
  const listener = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const json = value => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      if (request.url === '/api/health') return json({ authProvider: 'github' });
      if (request.url === '/api/connect') {
        seen.sessionRequest = JSON.parse(body);
        return json({
          sessionId: 's1', ticket: 't1', mode: 'exec',
          host: {
            id: 'h1', name: 'prod', host: '127.0.0.1', port: 22, username: 'git', authMethod: 'publickey',
            termType: 'xterm-256color', fingerprint, hasCredential: true,
          },
        });
      }
      response.writeHead(404); response.end();
    });
  });
  const wss = new WebSocketServer({ server: listener });
  wss.on('connection', socket => {
    socket.on('message', (data, binary) => {
      if (binary) {
        const chunk = Buffer.from(data);
        inputFrames.push(chunk);
        inputBytes += chunk.length;
        return;
      }
      const message = JSON.parse(data.toString());
      if (message.type === 'connect') {
        seen.connect = message;
        socket.send(JSON.stringify({ type: 'host_key', fingerprint, keyType: 'ssh-ed25519', trusted: false }));
      } else if (message.type === 'host_key_decision') {
        socket.send(JSON.stringify({ type: 'ready' }));
      } else if (message.type === 'exec_eof') {
        for (let offset = 0; offset < stdoutPayload.length; offset += 32768) {
          socket.send(Buffer.concat([Buffer.from([1]), stdoutPayload.subarray(offset, offset + 32768)]));
        }
        socket.send(Buffer.concat([Buffer.from([2]), stderrPayload]));
        socket.send(JSON.stringify({ type: 'exec_result', exitCode: 7, signal: null }));
      }
    });
  });
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const origin = `http://127.0.0.1:${listener.address().port}`;
  await writeFile(configPath, JSON.stringify({ origin, tokens: { [origin]: cliToken }, knownHosts: {} }), { mode: 0o600 });
  const env = { ...process.env, EDGESSH_CONFIG: configPath };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  try {
    const child = spawn(process.execPath, [bin, '--url', origin, 'git-ssh', '--host', 'prod', 'git@example.com:repo.git', "git-upload-pack 'repo.git'"], { env });
    const stdoutChunks = [], stderrChunks = [];
    child.stdout.on('data', value => { stdoutChunks.push(value); });
    child.stderr.on('data', value => { stderrChunks.push(value); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const [code] = await once(child, 'close');
    assert.equal(code, 7, Buffer.concat(stderrChunks).toString());
    assert.deepEqual(Buffer.concat(stdoutChunks), stdoutPayload);
    assert.deepEqual(Buffer.concat(stderrChunks), stderrPayload);
    assert.equal(inputBytes, input.length);
    assert.equal(Buffer.concat(inputFrames).equals(input), true);
    assert.ok(inputFrames.every(frame => frame.length <= 64 * 1024));
    assert.equal(seen.connect.hostId, 'h1');
    assert.equal(seen.connect.host, undefined);
    assert.equal(seen.connect.privateKey, undefined);
    assert.equal(seen.connect.mode, 'exec');
    assert.equal(seen.connect.command, "git-upload-pack 'repo.git'");
    assert.equal(seen.connect.stdin, true);
    assert.equal(seen.connect.maxOutputBytes, 64 * 1024 * 1024);
    assert.equal(seen.connect.maxStdinBytes, 64 * 1024 * 1024);
    assert.equal(seen.connect.timeoutMs, 600_000);
    assert.deepEqual(seen.sessionRequest, { host: 'prod', mode: 'exec' });
  } finally {
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
