// SSH protocol integration against an independent ssh2 server (Unix + ssh-keygen).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createNetServer, createConnection } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { once } from 'node:events';
import { build } from 'esbuild';
import { sshFixture } from './fixtures/cli-ssh-server.mjs';
import { WebSocketServer } from '../cli/node_modules/ws/wrapper.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundle = await build({ stdin: { contents: "export * from './src/backend/session.ts'; export { parseConnectMessage } from './src/types.ts';", resolveDir: root, loader: 'ts' }, bundle: true, format: 'esm', platform: 'neutral', write: false });
const { SSHSession, parseConnectMessage } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('CLI against real SSH: command results, SFTP, trust, limits and cleanup', { skip: process.platform === 'win32', timeout: 90_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-cli-'));
  const key = join(directory, 'user-key'), hostKey = join(directory, 'host-key');
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', key], { stdio: 'ignore' });
  execFileSync('ssh-keygen', ['-t', 'ecdsa', '-b', '256', '-N', '', '-f', hostKey], { stdio: 'ignore' });
  const sshServer = await sshFixture(await readFile(hostKey), directory);
  const sshPort = sshServer.port;
  const privateKey = await readFile(key, 'utf8');
  const id = 'a1111111-1111-4111-8111-111111111111';
  const host = { id, name: 'fixture', host: '127.0.0.1', port: sshPort, username: 'root', authMethod: 'publickey', termType: 'xterm', fingerprint: '', hasCredential: true };
  const server = createServer((request, response) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/health') {
      response.end(JSON.stringify({ authProvider: 'cloudflare' }));
      return;
    }
    assert.equal(request.headers.origin, origin);
    assert.equal(request.headers.cookie, 'CF_Authorization=test.token.value');
    const value = request.url === '/api/hosts' ? { hosts: [host] }
      : request.url === '/api/connect' ? { sessionId: 'test', ticket: 'test', host }
      : request.url === `/api/hosts/${id}/credentials` ? { privateKey }
      : request.url === '/api/session' ? { sessionId: 'test', ticket: 'test' }
      : { account: { id: 'test', username: 'test@example.com' }, provider: 'cloudflare' };
    response.end(JSON.stringify(value));
  });
  const wss = new WebSocketServer({ noServer: true });
  const sessions = new Map(); const tcp = new Set();
  server.on('upgrade', (request, socket, head) => wss.handleUpgrade(request, socket, head, ws => {
    if (request.url.startsWith('/api/sftp')) {
      const session = sessions.get('test'); assert.ok(session);
      session.attachSFTPWebSocket(ws);
      ws.on('message', (value, binary) => { void session.handleSFTPClientMessage(binary ? Uint8Array.from(value).buffer : value.toString()); });
      ws.on('close', () => session.detachSFTPWebSocket(ws));
      return;
    }
    let session;
    ws.on('message', async (value, binary) => {
      try {
        if (session) return await session.handleClientMessage(binary ? Uint8Array.from(value).buffer : value.toString());
        const frame = JSON.parse(value.toString());
        const { type: _type, hostId: _hostId, ...options } = frame;
        const config = parseConnectMessage({
          type: 'connect', host: host.host, port: host.port, username: host.username,
          ...(options.authMethod === 'agent' ? {} : { authMethod: host.authMethod, privateKey }),
          ...options,
        });
        const connection = createConnection(sshPort, '127.0.0.1'); tcp.add(connection); connection.on('close', () => tcp.delete(connection));
        await once(connection, 'connect');
        session = new SSHSession(ws, { readable: Readable.toWeb(connection), writable: Writable.toWeb(connection), close() { connection.destroy(); } }, config);
        session.setSFTPAttachUrl('/api/sftp?session=test&token=test');
        sessions.set('test', session);
        await session.start();
      } catch (error) { ws.send(JSON.stringify({ type: 'error', message: error.message })); ws.close(); }
    });
    ws.on('close', () => { session?.close(true); sessions.delete('test'); });
  }));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const environment = { ...process.env, EDGESSH_CONFIG: join(directory, 'cli.json'), EDGESSH_ACCESS_TOKEN: 'test.token.value' };
  async function runCli(args, input) {
    const child = spawn(process.execPath, [join(root, 'cli/bin.mjs'), '--url', origin, ...args], { env: environment });
    const stdoutChunks = [], stderrChunks = [];
    child.stdout.on('data', value => { stdoutChunks.push(value); }); child.stderr.on('data', value => { stderrChunks.push(value); });
    child.stdin.on('error', () => {});
    if (input !== undefined) child.stdin.end(input);
    const [code] = await once(child, 'close');
    // Every operation must release its TCP socket, even on error.
    for (let i = 0; tcp.size && i < 20; i++) await new Promise(resolve => setTimeout(resolve, 10));
    const stdoutBytes = Buffer.concat(stdoutChunks);
    const stderr = Buffer.concat(stderrChunks).toString('utf8');
    assert.equal(tcp.size, 0, `leaked SSH socket after ${args[0]}: ${stderr}`);
    return { code, stdout: stdoutBytes.toString('utf8'), stdoutBytes, stderr };
  }
  function cli(...args) { return runCli(args); }
  try {
    await t.test('list omits credentials and opens no SSH socket', async () => {
      const result = await cli('hosts'); assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).hosts.length, 1); assert.ok(!result.stdout.includes('PRIVATE KEY'));
    });
    await t.test('unknown host fails; explicit first trust then persists', async () => {
      const first = await cli('exec', 'fixture', '--json', '--', 'true');
      assert.equal(first.code, 3); assert.equal(first.stdout, '');
      const firstError = JSON.parse(first.stderr);
      assert.equal(firstError.kind, 'auth'); assert.match(firstError.error, /Unknown host key/);
      const result = await cli('exec', 'fixture', '--json', '--accept-new', '--', 'printf hello; printf problem >&2; exit 7');
      assert.equal(result.code, 7, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { stdout: 'hello', stderr: 'problem', exitCode: 7, signal: null });
      const config = await readFile(environment.EDGESSH_CONFIG, 'utf8'); assert.ok(!config.includes('PRIVATE KEY')); assert.ok(!config.includes('test.token.value'));
      const next = await cli('exec', 'fixture', '--json', '--', "printf '中文'"); assert.equal(next.code, 0, next.stderr);
      assert.equal(JSON.parse(next.stdout).stdout, '中文');
    });
    await t.test('exec streams binary stdin from a pipe or file and handles early remote exit', async () => {
      const data = Buffer.alloc(700 * 1024 + 17);
      for (let i = 0; i < data.length; i++) data[i] = i % 256;
      const expected = createHash('sha256').update(data).digest('hex');
      let result = await runCli(['exec', 'fixture', '--json', '--stdin', '--', 'sha256sum'], data);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).stdout.trim().split(/\s+/)[0], expected);
      const source = join(directory, 'stdin.bin');
      await writeFile(source, data);
      result = await runCli(['exec', 'fixture', '--json', '--stdin-file', source, '--', 'sha256sum']);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).stdout.trim().split(/\s+/)[0], expected);
      result = await runCli(['exec', 'fixture', '--json', '--stdin', '--', 'wc -c'], Buffer.alloc(0));
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).stdout.trim(), '0');
      result = await runCli(['exec', 'fixture', '--json', '--stdin', '--', 'head -c 4'], Buffer.alloc(200 * 1024, 0x41));
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).stdout, 'AAAA');
      const conflict = await cli('exec', 'fixture', '--stdin', '--stdin-file', source, '--', 'true');
      assert.equal(conflict.code, 2); assert.match(conflict.stderr, /^edgessh: \[usage\] /); assert.match(conflict.stderr, /not both/);
      const wrong = await cli('ls', 'fixture', '--stdin');
      assert.equal(wrong.code, 2); assert.match(wrong.stderr, /^edgessh: \[usage\] /); assert.match(wrong.stderr, /only valid with exec/);
      const wrongRetries = await cli('ls', 'fixture', '--retries', '1');
      assert.equal(wrongRetries.code, 2); assert.match(wrongRetries.stderr, /^edgessh: \[usage\] /); assert.match(wrongRetries.stderr, /only valid with get\/put/);
    });
    await t.test('exec supports env, multiline commands, and configurable bounded limits', async () => {
      let result = await cli('exec', 'fixture', '--json', '--env', 'EDGESSH_TEST_A=hello world', '--env', 'EDGESSH_TEST_EMPTY=', '--', 'printf "%s|%s" "$EDGESSH_TEST_A" "$EDGESSH_TEST_EMPTY"');
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).stdout, 'hello world|');
      result = await cli('exec', 'fixture', '--json', '--', 'printf one\nprintf two');
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).stdout, 'onetwo');
      for (const args of [
        ['exec', 'fixture', '--env', '1BAD=x', '--', 'true'],
        ['exec', 'fixture', '--env', 'NO_EQUALS', '--', 'true'],
        ['exec', 'fixture', '--max-output', '67108865', '--', 'true'],
        ['exec', 'fixture', '--max-stdin', '1024', '--', 'true'],
        ['ls', 'fixture', '--env', 'A=1'],
      ]) {
        const invalid = await cli(...args);
        assert.equal(invalid.code, 2, invalid.stderr);
        assert.match(invalid.stderr, /^edgessh: \[usage\] /);
      }
      const limited = await runCli(['exec', 'fixture', '--stdin', '--max-stdin', '10', '--', 'wc -c'], Buffer.alloc(11));
      assert.equal(limited.code, 2, limited.stderr);
      assert.match(limited.stderr, /Standard input exceeds 10 bytes limit/);
    });
    await t.test('exec streams configured stdin and output beyond 16 MiB', async () => {
      const outputLimit = 18_000_000;
      const output = await cli('exec', 'fixture', '--max-output', String(outputLimit), '--', 'head -c 16777217 /dev/zero');
      assert.equal(output.code, 0, output.stderr);
      assert.equal(output.stdoutBytes.length, 16 * 1024 * 1024 + 1);
      assert.equal(output.stdoutBytes[0], 0);
      assert.equal(output.stdoutBytes.at(-1), 0);
      assert.equal(output.stderr, '');
      const data = Buffer.alloc(17 * 1024 * 1024 + 3, 0x5a);
      const expected = createHash('sha256').update(data).digest('hex');
      const input = await runCli(['exec', 'fixture', '--json', '--stdin', '--max-stdin', String(outputLimit), '--', 'sha256sum'], data);
      assert.equal(input.code, 0, input.stderr);
      assert.equal(JSON.parse(input.stdout).stdout.trim().split(/\s+/)[0], expected);
    });
    await t.test('git-ssh supports real Git smart transport over streaming exec', async () => {
      const remote = join(directory, 'remote.git');
      const source = join(directory, 'git-source');
      const clone = join(directory, 'git-clone');
      const asset = Buffer.alloc(256 * 1024 + 9);
      for (let i = 0; i < asset.length; i++) asset[i] = (i * 13 + 5) % 256;
      execFileSync('git', ['init', '--bare', '--initial-branch=main', remote], { stdio: 'ignore' });
      execFileSync('git', ['init', '--initial-branch=main', source], { stdio: 'ignore' });
      await writeFile(join(source, 'hello.txt'), 'hello git\n');
      await writeFile(join(source, 'asset.bin'), asset);
      execFileSync('git', ['-C', source, 'add', '.']);
      execFileSync('git', ['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], { stdio: 'ignore' });
      const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
      const gitEnvironment = {
        ...environment,
        GIT_SSH_COMMAND: `${quote(process.execPath)} ${quote(join(root, 'cli/bin.mjs'))} --url ${quote(origin)} git-ssh --host fixture --accept-new`,
        GIT_SSH_VARIANT: 'simple',
        GIT_TERMINAL_PROMPT: '0',
      };
      const remoteUrl = `git@example.invalid:${remote}`;
      const push = spawn('git', ['-C', source, 'push', remoteUrl, 'main'], { env: gitEnvironment });
      let pushStderr = '';
      push.stderr.on('data', value => { pushStderr += value; });
      push.stdout.resume();
      const [pushCode] = await once(push, 'close');
      assert.equal(pushCode, 0, pushStderr);
      const fetched = spawn('git', ['clone', remoteUrl, clone], { env: gitEnvironment });
      let cloneStderr = '';
      fetched.stderr.on('data', value => { cloneStderr += value; });
      fetched.stdout.resume();
      const [cloneCode] = await once(fetched, 'close');
      assert.equal(cloneCode, 0, cloneStderr);
      assert.equal(await readFile(join(clone, 'hello.txt'), 'utf8'), 'hello git\n');
      assert.deepEqual(await readFile(join(clone, 'asset.bin')), asset);
      for (let i = 0; tcp.size && i < 20; i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(tcp.size, 0);
      const rejected = spawn('git', ['-C', source, 'push', remoteUrl, 'main', '--receive-pack=sh -c id'], { env: gitEnvironment });
      let rejectedStderr = '';
      rejected.stderr.on('data', value => { rejectedStderr += value; });
      rejected.stdout.resume();
      const [rejectedCode] = await once(rejected, 'close');
      assert.notEqual(rejectedCode, 0);
      assert.match(rejectedStderr, /git-upload-pack or git-receive-pack/);
    });
    await t.test('get writes raw bytes to stdout without local files or JSON output', async () => {
      const remote = join(directory, 'stdout-source.bin');
      const content = Buffer.alloc(256 * 1024 + 7);
      for (let i = 0; i < content.length; i++) content[i] = i % 256;
      await writeFile(remote, content);
      let result = await runCli(['get', 'fixture', remote, '-']);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stderr, '');
      assert.deepEqual(result.stdoutBytes, content);
      result = await cli('get', 'fixture', remote, '-', '--json');
      assert.equal(result.code, 2); assert.equal(result.stdout, '');
      const stdoutJsonError = JSON.parse(result.stderr);
      assert.equal(stdoutJsonError.kind, 'usage'); assert.match(stdoutJsonError.error, /--json/);
      result = await cli('get', 'fixture', remote, '-', '--force');
      assert.equal(result.code, 2); assert.match(result.stderr, /^edgessh: \[usage\] /); assert.match(result.stderr, /--force/);
      result = await runCli(['get', 'fixture', join(directory, 'missing.bin'), '-']);
      assert.equal(result.code, 5);
      assert.equal(result.stdoutBytes.length, 0);
      assert.match(result.stderr, /^edgessh: \[transfer\] /);
      result = await cli('get', 'fixture', join(directory, 'missing.bin'), join(directory, 'missing-out.bin'), '--json');
      assert.equal(result.code, 5); assert.equal(result.stdout, '');
      const missingError = JSON.parse(result.stderr);
      assert.equal(missingError.kind, 'transfer'); assert.ok(missingError.error.length > 0);
    });
    await t.test('binary file round trip, directory operations and overwrite protection', async () => {
      const remoteDir = join(directory, 'remote folder');
      let result = await cli('mkdir', 'fixture', remoteDir); assert.equal(result.code, 0, result.stderr);
      const source = join(directory, 'source'), destination = join(directory, 'download');
      const content = Buffer.alloc(256 * 1024 + 7); for (let i = 0; i < content.length; i++) content[i] = i % 256;
      await writeFile(source, content);
      const remote = join(remoteDir, 'file.bin');
      result = await cli('put', 'fixture', source, remote); assert.equal(result.code, 0, result.stderr);
      result = await cli('ls', 'fixture', remoteDir); assert.equal(result.code, 0, result.stderr); assert.ok(result.stdout.includes('file.bin'));
      result = await cli('get', 'fixture', remote, destination); assert.equal(result.code, 0, result.stderr); assert.deepEqual(await readFile(destination), content);
      result = await cli('get', 'fixture', remote, destination); assert.equal(result.code, 5); assert.match(result.stderr, /^edgessh: \[transfer\] /); assert.deepEqual(await readFile(destination), content);
      result = await cli('put', 'fixture', source, remote); assert.equal(result.code, 5); assert.match(result.stderr, /^edgessh: \[transfer\] /);
      await writeFile(source, 'replacement');
      // ssh2 测试服务不公告原子覆盖扩展，拒绝后必须保留原文件。
      result = await cli('put', 'fixture', source, remote, '--force'); assert.equal(result.code, 5); assert.match(result.stderr, /^edgessh: \[transfer\] /); assert.match(result.stderr, /atomic overwrite/);
      result = await cli('get', 'fixture', remote, destination, '--force'); assert.equal(result.code, 0, result.stderr); assert.deepEqual(await readFile(destination), content);
      const moved = join(remoteDir, 'moved');
      result = await cli('mv', 'fixture', remote, moved); assert.equal(result.code, 0, result.stderr);
      result = await cli('rm', 'fixture', moved); assert.equal(result.code, 0, result.stderr);
      result = await cli('rmdir', 'fixture', remoteDir); assert.equal(result.code, 0, result.stderr);
    });
    await t.test('get/put align file permissions and reject non-regular paths', async () => {
      const umask = process.umask();
      const source = join(directory, 'mode-source.txt');
      await writeFile(source, 'mode-content');
      await chmod(source, 0o751);
      const remote = join(directory, 'mode-remote.txt');
      let result = await cli('put', 'fixture', source, remote);
      assert.equal(result.code, 0, result.stderr);
      assert.equal((await stat(remote)).mode & 0o777, 0o751 & ~umask & 0o777);

      const specialSource = join(directory, 'mode-special.txt');
      await writeFile(specialSource, 'special');
      await chmod(specialSource, 0o1777);
      const specialRemote = join(directory, 'mode-special-remote.txt');
      result = await cli('put', 'fixture', specialSource, specialRemote);
      assert.equal(result.code, 0, result.stderr);
      assert.equal((await stat(specialRemote)).mode & 0o777, 0o777 & ~umask & 0o777);

      await chmod(remote, 0o705);
      const downloaded = join(directory, 'mode-downloaded.txt');
      result = await cli('get', 'fixture', remote, downloaded);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(await readFile(downloaded, 'utf8'), 'mode-content');
      assert.equal((await stat(downloaded)).mode & 0o777, 0o705 & ~umask & 0o777);

      const existing = join(directory, 'mode-existing.txt');
      await writeFile(existing, 'old');
      await chmod(existing, 0o640);
      await chmod(remote, 0o755);
      result = await cli('get', 'fixture', remote, existing, '--force');
      assert.equal(result.code, 0, result.stderr);
      assert.equal(await readFile(existing, 'utf8'), 'mode-content');
      assert.equal((await stat(existing)).mode & 0o777, 0o640);

      const oldTarget = join(directory, 'mode-old-target.txt');
      await writeFile(oldTarget, 'keep');
      const localLink = join(directory, 'mode-download-link.txt');
      await symlink(oldTarget, localLink);
      result = await cli('get', 'fixture', remote, localLink, '--force');
      assert.equal(result.code, 0, result.stderr);
      assert.equal((await lstat(localLink)).isSymbolicLink(), false);
      assert.equal(await readFile(localLink, 'utf8'), 'mode-content');
      assert.equal(await readFile(oldTarget, 'utf8'), 'keep');
      assert.equal((await stat(localLink)).mode & 0o777, 0o755 & ~umask & 0o777);

      result = await cli('get', 'fixture', remote, existing);
      assert.equal(result.code, 5);
      assert.match(result.stderr, /^edgessh: \[transfer\] /);
      assert.match(result.stderr, /already exists; use --force/);

      const remoteDir = join(directory, 'mode-dir');
      await mkdir(remoteDir);
      result = await cli('get', 'fixture', remoteDir, join(directory, 'mode-dir-out'));
      assert.equal(result.code, 5);
      assert.match(result.stderr, /^edgessh: \[transfer\] /);
      assert.match(result.stderr, /not a regular file/);
      result = await cli('put', 'fixture', remoteDir, join(directory, 'mode-dir-remote'));
      assert.equal(result.code, 5);
      assert.match(result.stderr, /^edgessh: \[transfer\] /);
      assert.match(result.stderr, /Local path is a directory/);

      const remoteTarget = join(directory, 'mode-remote-target.txt');
      await writeFile(remoteTarget, 'target');
      const remoteLink = join(directory, 'mode-remote-link.txt');
      await symlink(remoteTarget, remoteLink);
      result = await cli('put', 'fixture', source, remoteLink, '--force');
      assert.equal(result.code, 5);
      assert.match(result.stderr, /^edgessh: \[transfer\] /);
      assert.match(result.stderr, /symbolic link/);
      assert.equal(await readFile(remoteTarget, 'utf8'), 'target');

      const linkedDownload = join(directory, 'mode-remote-link-download.txt');
      result = await cli('get', 'fixture', remoteLink, linkedDownload);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(await readFile(linkedDownload, 'utf8'), 'target');

      const localSourceLink = join(directory, 'mode-source-link.txt');
      await symlink(source, localSourceLink);
      const linkedRemote = join(directory, 'mode-source-link-remote.txt');
      result = await cli('put', 'fixture', localSourceLink, linkedRemote);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(await readFile(linkedRemote, 'utf8'), 'mode-content');
      assert.equal((await stat(linkedRemote)).mode & 0o777, 0o751 & ~umask & 0o777);
    });
    await t.test('CLI authenticates with a local SSH agent without sending a private key', async t => {
      const sshString = value => {
        const bytes = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value);
        const result = Buffer.alloc(4 + bytes.length); result.writeUInt32BE(bytes.length, 0); bytes.copy(result, 4); return result;
      };
      const frame = body => {
        const result = Buffer.alloc(4 + body.length); result.writeUInt32BE(body.length, 0); body.copy(result, 4); return result;
      };
      const agentPath = join(tmpdir(), `edgessh-agent-${process.pid}-${Date.now()}`);
      const agentSockets = new Set();
      const signRequests = [];
      const identityBlob = Buffer.concat([sshString('ssh-ed25519'), Buffer.alloc(32, 3)]);
      const otherBlob = Buffer.concat([sshString('ssh-ed25519'), Buffer.alloc(32, 4)]);
      const agentServer = createNetServer(socket => {
        agentSockets.add(socket);
        socket.on('close', () => agentSockets.delete(socket));
        socket.on('error', () => {});
        let buffer = Buffer.alloc(0);
        socket.on('data', chunk => {
          buffer = Buffer.concat([buffer, chunk]);
          for (;;) {
            if (buffer.length < 4) return;
            const length = buffer.readUInt32BE(0);
            if (buffer.length < 4 + length) return;
            const message = buffer.subarray(4, 4 + length);
            buffer = buffer.subarray(4 + length);
            if (message[0] === 11) {
              const count = Buffer.alloc(4); count.writeUInt32BE(2, 0);
              socket.write(frame(Buffer.concat([
                Buffer.from([12]), count,
                sshString(identityBlob), sshString('test'),
                sshString(otherBlob), sshString('other'),
              ])));
            } else if (message[0] === 13) {
              const keyLen = message.readUInt32BE(1);
              const key = message.subarray(5, 5 + keyLen);
              const dataLen = message.readUInt32BE(5 + keyLen);
              const data = message.subarray(9 + keyLen, 9 + keyLen + dataLen);
              const flags = message.readUInt32BE(9 + keyLen + dataLen);
              signRequests.push({ key: Buffer.from(key), data: Buffer.from(data), flags });
              const signatureBlob = Buffer.concat([sshString('ssh-ed25519'), sshString('agent-signature')]);
              socket.write(frame(Buffer.concat([Buffer.from([14]), sshString(signatureBlob)])));
            } else {
              socket.write(frame(Buffer.from([5])));
            }
          }
        });
      });
      await new Promise(resolve => agentServer.listen(agentPath, resolve));
      try {
        let result = await cli('exec', 'fixture', '--agent', '--agent-socket', agentPath, '--agent-key', 'test', '--json', '--', 'printf agent-ok');
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { stdout: 'agent-ok', stderr: '', exitCode: 0, signal: null });
        assert.equal(signRequests.length, 1);
        assert.equal(signRequests[0].key.equals(identityBlob), true);
        assert.equal(signRequests[0].flags, 0);
        assert.ok(signRequests[0].data.length > 32);
        const config = await readFile(environment.EDGESSH_CONFIG, 'utf8');
        assert.ok(!config.includes('PRIVATE KEY'));
        result = await cli('exec', 'fixture', '--agent', '--agent-socket', agentPath, '--json', '--', 'true');
        assert.equal(result.code, 3); assert.equal(result.stdout, '');
        const agentError = JSON.parse(result.stderr);
        assert.equal(agentError.kind, 'auth'); assert.match(agentError.error, /multiple identities/);
      } finally {
        for (const socket of agentSockets) socket.destroy();
        await new Promise(resolve => agentServer.close(resolve));
        await rm(agentPath, { force: true });
      }
    });
    await t.test('timeout and output cap fail and release the SSH socket', async () => {
      const timeout = await cli('exec', 'fixture', '--json', '--timeout', '1', '--', 'sleep 10');
      assert.equal(timeout.code, 4); assert.equal(timeout.stdout, '');
      const timeoutError = JSON.parse(timeout.stderr);
      assert.equal(timeoutError.kind, 'remote'); assert.match(timeoutError.error, /timed out/);
      const stdinTimeout = await Promise.race([
        runCli(['exec', 'fixture', '--json', '--timeout', '1', '--stdin', '--', 'sleep 10']),
        new Promise((_, reject) => setTimeout(() => reject(new Error('CLI did not stop reading stdin after timeout')), 5000).unref()),
      ]);
      assert.equal(stdinTimeout.code, 4); assert.equal(stdinTimeout.stdout, '');
      const stdinTimeoutError = JSON.parse(stdinTimeout.stderr);
      assert.equal(stdinTimeoutError.kind, 'remote'); assert.match(stdinTimeoutError.error, /timed out/);
      const output = await cli('exec', 'fixture', '--json', '--max-output', '10', '--', 'printf 12345678901');
      assert.equal(output.code, 4); assert.equal(output.stdout, '');
      const outputError = JSON.parse(output.stderr);
      assert.equal(outputError.kind, 'remote'); assert.match(outputError.error, /output limit/);
    });
    await t.test('SIGTERM releases the active SSH socket', async () => {
      const child = spawn(process.execPath, [join(root, 'cli/bin.mjs'), '--url', origin, 'exec', 'fixture', '--json', '--', 'sleep 10'], { env: environment });
      let stderr = ''; child.stderr.on('data', value => { stderr += value; }); child.stdout.resume();
      for (let attempt = 0; !tcp.size && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(tcp.size, 1);
      child.kill('SIGTERM');
      const [code] = await once(child, 'close'); assert.equal(code, 143, stderr);
      for (let i = 0; tcp.size && i < 20; i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(tcp.size, 0);
    });
    await t.test('changed key is rejected even with accept-new', async () => {
      const config = JSON.parse(await readFile(environment.EDGESSH_CONFIG, 'utf8'));
      config.knownHosts[`${origin}|127.0.0.1:${sshPort}`] = `SHA256:${'A'.repeat(43)}`;
      await writeFile(environment.EDGESSH_CONFIG, JSON.stringify(config));
      const result = await cli('exec', 'fixture', '--json', '--accept-new', '--', 'true');
      assert.equal(result.code, 3); assert.equal(result.stdout, '');
      const changedError = JSON.parse(result.stderr);
      assert.equal(changedError.kind, 'auth'); assert.match(changedError.error, /Host key changed/);
    });
  } finally {
    for (const socket of wss.clients) socket.terminate();
    for (const socket of tcp) socket.destroy();
    wss.close(); server.close(); await sshServer.close(); await rm(directory, { recursive: true, force: true });
  }
});
