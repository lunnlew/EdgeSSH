// SSH protocol integration against an independent ssh2 server (Unix + ssh-keygen).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lstat as fsLstat, mkdtemp, mkdir, readFile, stat, symlink, utimes, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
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
        const config = parseConnectMessage(JSON.parse(value.toString()));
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
  async function cli(...args) {
    const child = spawn(process.execPath, [join(root, 'cli/bin.mjs'), '--url', origin, ...args], { env: environment });
    let stdout = '', stderr = '';
    child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', value => { stderr += value; });
    const [code] = await once(child, 'close');
    // Every operation must release its TCP socket, even on error.
    for (let i = 0; tcp.size && i < 20; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(tcp.size, 0, `leaked SSH socket after ${args[0]}: ${stderr}`);
    return { code, stdout, stderr };
  }
  try {
    await t.test('list omits credentials and opens no SSH socket', async () => {
      const result = await cli('hosts'); assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).hosts.length, 1); assert.ok(!result.stdout.includes('PRIVATE KEY'));
    });
    await t.test('unknown host fails; explicit first trust then persists', async () => {
      const first = await cli('exec', 'fixture', '--json', '--', 'true'); assert.equal(first.code, 1); assert.match(first.stderr, /Unknown host key/);
      const result = await cli('exec', 'fixture', '--json', '--accept-new', '--', 'printf hello; printf problem >&2; exit 7');
      assert.equal(result.code, 7, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { stdout: 'hello', stderr: 'problem', exitCode: 7, signal: null });
      const config = await readFile(environment.EDGESSH_CONFIG, 'utf8'); assert.ok(!config.includes('PRIVATE KEY')); assert.ok(!config.includes('test.token.value'));
      const next = await cli('exec', 'fixture', '--json', '--', "printf '中文'"); assert.equal(next.code, 0, next.stderr);
      assert.equal(JSON.parse(next.stdout).stdout, '中文');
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
      result = await cli('get', 'fixture', remote, destination); assert.equal(result.code, 1); assert.deepEqual(await readFile(destination), content);
      result = await cli('put', 'fixture', source, remote); assert.equal(result.code, 1);
      await writeFile(source, 'replacement');
      // ssh2 测试服务不公告原子覆盖扩展，拒绝后必须保留原文件。
      result = await cli('put', 'fixture', source, remote, '--force'); assert.equal(result.code, 1); assert.match(result.stderr, /atomic overwrite/);
      result = await cli('get', 'fixture', remote, destination, '--force'); assert.equal(result.code, 0, result.stderr); assert.deepEqual(await readFile(destination), content);
      const moved = join(remoteDir, 'moved');
      result = await cli('mv', 'fixture', remote, moved); assert.equal(result.code, 0, result.stderr);
      result = await cli('rm', 'fixture', moved); assert.equal(result.code, 0, result.stderr);
      result = await cli('rmdir', 'fixture', remoteDir); assert.equal(result.code, 0, result.stderr);
    });
    await t.test('mkdir -p creates nested directories, accepts existing paths and rejects file/symlink components', async () => {
      const base = join(directory, 'mkdirp', 'a', 'b', 'c');
      let result = await cli('mkdir', 'fixture', base, '--parents'); assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { type: 'sftp_mkdirp_result', requestId: 'cli', path: base, success: true });
      assert.equal((await fsLstat(base)).isDirectory(), true);
      result = await cli('mkdir', '-p', 'fixture', base); assert.equal(result.code, 0, result.stderr);
      result = await cli('mkdir', 'fixture', base); assert.equal(result.code, 1);
      const file = join(directory, 'mkdirp-file'); await writeFile(file, 'x');
      result = await cli('mkdir', '-p', 'fixture', `${file}/child`); assert.equal(result.code, 1);
      assert.equal(existsSync(join(file, 'child')), false);
      const link = join(directory, 'mkdirp-link'); await symlink(directory, link);
      result = await cli('mkdir', '-p', 'fixture', `${link}/new-child`); assert.equal(result.code, 1);
      assert.equal(existsSync(join(directory, 'new-child')), false);
      result = await cli('mkdir', '-p', 'fixture', `${directory}/mkdirp/../mkdirp-escape`); assert.equal(result.code, 1);
      assert.equal(existsSync(join(directory, 'mkdirp-escape')), false);
      result = await cli('ls', '-p', 'fixture', directory); assert.equal(result.code, 1);
      assert.match(result.stderr, /--parents is only valid with mkdir/);
    });
    await t.test('cat prints UTF-8 text without a temporary file and rejects binary/oversized files', async () => {
      const textPath = join(directory, 'cat-note.txt');
      const text = '第一行\nsecond line\n';
      await writeFile(textPath, text);
      let result = await cli('cat', 'fixture', textPath); assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, text);
      result = await cli('cat', 'fixture', textPath, '--json'); assert.equal(result.code, 0, result.stderr);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.path, textPath); assert.equal(parsed.content, text);
      assert.equal(parsed.size, Buffer.byteLength(text)); assert.equal(typeof parsed.mtime, 'number');
      assert.equal('bytes' in parsed, false);
      const binaryPath = join(directory, 'cat-binary.bin');
      await writeFile(binaryPath, Buffer.from([0x41, 0x00, 0x42]));
      result = await cli('cat', 'fixture', binaryPath); assert.equal(result.code, 1);
      assert.match(result.stderr, /binary/);
      const invalidPath = join(directory, 'cat-invalid.txt');
      await writeFile(invalidPath, Buffer.from([0xff, 0xfe, 0x61]));
      result = await cli('cat', 'fixture', invalidPath); assert.equal(result.code, 1);
      assert.match(result.stderr, /UTF-8/);
      const largePath = join(directory, 'cat-large.txt');
      await writeFile(largePath, Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
      result = await cli('cat', 'fixture', largePath); assert.equal(result.code, 1);
      assert.match(result.stderr, /2 MiB/);
      result = await cli('cat', 'fixture', join(directory, 'cat-missing.txt')); assert.equal(result.code, 1);
    });
    await t.test('recursive put/get transfers directory trees, skips symlinks and enforces overwrite rules', async () => {
      const sourceDir = join(directory, 'tree-src');
      const recursiveBinary = Buffer.alloc(150_000);
      for (let index = 0; index < recursiveBinary.length; index++) recursiveBinary[index] = index % 251;
      await mkdir(join(sourceDir, 'nested', 'deep'), { recursive: true });
      await mkdir(join(sourceDir, 'empty'), { recursive: true });
      await writeFile(join(sourceDir, 'root.txt'), 'root-content');
      await writeFile(join(sourceDir, 'deep.bin'), recursiveBinary);
      await writeFile(join(sourceDir, 'nested', 'deep', 'leaf.txt'), 'leaf-content');
      const remoteTree = join(directory, 'remote-tree');
      let result = await cli('put', 'fixture', sourceDir, remoteTree, '--recursive');
      assert.equal(result.code, 0, result.stderr);
      const uploaded = JSON.parse(result.stdout);
      assert.equal(uploaded.files, 3);
      assert.equal(uploaded.directories, 3);
      assert.equal(uploaded.skipped, 0);
      assert.equal(uploaded.size, 12 + 12 + 150_000);
      assert.equal(await readFile(join(remoteTree, 'root.txt'), 'utf8'), 'root-content');
      assert.equal(await readFile(join(remoteTree, 'nested', 'deep', 'leaf.txt'), 'utf8'), 'leaf-content');
      assert.deepEqual(await readFile(join(remoteTree, 'deep.bin')), recursiveBinary);
      assert.equal((await stat(join(remoteTree, 'empty'))).isDirectory(), true);

      // 递归上传默认拒绝覆盖已有文件；ssh2 测试服务不公告原子覆盖扩展，--force 也必须失败并保留原内容。
      result = await cli('put', 'fixture', sourceDir, remoteTree, '-r');
      assert.equal(result.code, 1);
      assert.equal(await readFile(join(remoteTree, 'root.txt'), 'utf8'), 'root-content');
      await writeFile(join(sourceDir, 'root.txt'), 'root-updated');
      result = await cli('put', 'fixture', sourceDir, remoteTree, '-r', '--force');
      assert.equal(result.code, 1);
      assert.match(result.stderr, /atomic overwrite/);
      assert.equal(await readFile(join(remoteTree, 'root.txt'), 'utf8'), 'root-content');

      await symlink(join(remoteTree, 'root.txt'), join(remoteTree, 'link.txt'));
      const localOut = join(directory, 'tree-out');
      result = await cli('get', 'fixture', remoteTree, localOut, '-r');
      assert.equal(result.code, 0, result.stderr);
      const downloaded = JSON.parse(result.stdout);
      assert.equal(downloaded.files, 3);
      assert.equal(downloaded.directories, 3);
      assert.equal(downloaded.skipped, 1);
      assert.equal(downloaded.size, 12 + 12 + 150_000);
      assert.equal(await readFile(join(localOut, 'root.txt'), 'utf8'), 'root-content');
      assert.equal(await readFile(join(localOut, 'nested', 'deep', 'leaf.txt'), 'utf8'), 'leaf-content');
      assert.deepEqual(await readFile(join(localOut, 'deep.bin')), recursiveBinary);
      assert.equal((await stat(join(localOut, 'empty'))).isDirectory(), true);
      assert.equal(existsSync(join(localOut, 'link.txt')), false);

      // 本地目标已存在时默认拒绝，--force 允许覆盖并重写。
      result = await cli('get', 'fixture', remoteTree, localOut, '-r');
      assert.equal(result.code, 1);
      result = await cli('get', 'fixture', remoteTree, localOut, '-r', '--force');
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).files, 3);
    });
    await t.test('recursive chmod/chown update trees without following symlinks', async () => {
      const root = join(directory, 'perm-tree');
      const outside = join(directory, 'outside-perm.txt');
      await writeFile(outside, 'outside');
      await mkdir(join(root, 'sub'), { recursive: true });
      const first = join(root, 'first.txt');
      const second = join(root, 'sub', 'second.txt');
      await writeFile(first, '1');
      await writeFile(second, '2');
      await symlink(outside, join(root, 'outside-link.txt'));
      let result = await cli('chmod', 'fixture', '750', root, '--recursive');
      assert.equal(result.code, 0, result.stderr);
      let summary = JSON.parse(result.stdout);
      assert.equal(summary.type, 'sftp_chmod_result');
      assert.equal(summary.recursive, true);
      assert.equal(summary.mode, 0o750);
      assert.equal(summary.files, 2);
      assert.equal(summary.directories, 2);
      assert.equal(summary.skipped, 1);
      assert.equal((await stat(first)).mode & 0o777, 0o750);
      assert.equal((await stat(second)).mode & 0o777, 0o750);
      assert.equal((await stat(join(root, 'sub'))).mode & 0o777, 0o750);
      assert.equal((await stat(root)).mode & 0o777, 0o750);
      assert.equal((await stat(outside)).mode & 0o777, 0o644);
      assert.equal((await fsLstat(join(root, 'outside-link.txt'))).isSymbolicLink(), true);

      const metadata = await stat(first);
      result = await cli('chown', 'fixture', `${metadata.uid}:${metadata.gid}`, root, '--recursive');
      assert.equal(result.code, 0, result.stderr);
      summary = JSON.parse(result.stdout);
      assert.equal(summary.type, 'sftp_chown_result');
      assert.equal(summary.recursive, true);
      assert.equal(summary.files, 2);
      assert.equal(summary.directories, 2);
      assert.equal(summary.skipped, 1);
      assert.equal(summary.uid, metadata.uid);
      assert.equal(summary.gid, metadata.gid);

      result = await cli('chmod', 'fixture', '600', join(root, 'outside-link.txt'), '--recursive');
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Recursive operation requires/);
      assert.equal((await stat(outside)).mode & 0o777, 0o644);
      assert.equal((await fsLstat(join(root, 'outside-link.txt'))).isSymbolicLink(), true);
    });
    await t.test('find searches remote trees by name/type/depth without following symlinks', async () => {
      const findRoot = join(directory, 'find-tree');
      await mkdir(join(findRoot, 'sub', 'deep'), { recursive: true });
      await writeFile(join(findRoot, 'find-a.txt'), 'aaa');
      await writeFile(join(findRoot, 'find-b.log'), 'b');
      await writeFile(join(findRoot, 'sub', 'find-c.txt'), 'cccc');
      await writeFile(join(findRoot, 'sub', 'deep', 'find-d.txt'), 'ddddd');
      await symlink(join(findRoot, 'sub'), join(findRoot, 'find-link.txt'));
      let result = await cli('find', 'fixture', findRoot, '--name', '*.txt', '--type', 'file', '--max-depth', '2');
      assert.equal(result.code, 0, result.stderr);
      let found = JSON.parse(result.stdout);
      assert.equal(found.path, findRoot);
      assert.equal(found.truncated, false);
      assert.equal(found.scanned, 6);
      assert.equal(found.skipped, 1);
      assert.deepEqual(found.entries.map((entry) => entry.path), [
        join(findRoot, 'find-a.txt'), join(findRoot, 'sub', 'find-c.txt'),
      ]);
      assert.deepEqual(found.entries.map((entry) => entry.size), [3, 4]);
      assert.deepEqual(found.filters, { name: '*.txt', type: 'file', maxDepth: 2 });

      result = await cli('find', 'fixture', findRoot, '--max-depth', '1');
      assert.equal(result.code, 0, result.stderr);
      found = JSON.parse(result.stdout);
      assert.deepEqual(found.entries.map((entry) => [entry.name, entry.type]), [
        ['find-a.txt', 'file'], ['find-b.log', 'file'], ['find-link.txt', 'symlink'], ['sub', 'directory'],
      ]);
      result = await cli('find', 'fixture', findRoot, '--name', '*.txt', '--type', 'symlink');
      assert.equal(result.code, 0, result.stderr);
      found = JSON.parse(result.stdout);
      assert.deepEqual(found.entries.map((entry) => entry.path), [join(findRoot, 'find-link.txt')]);
      result = await cli('find', 'fixture', findRoot, '--type', 'directory', '--max-depth', '3');
      assert.equal(result.code, 0, result.stderr);
      found = JSON.parse(result.stdout);
      assert.deepEqual(found.entries.map((entry) => entry.path), [join(findRoot, 'sub'), join(findRoot, 'sub', 'deep')]);
    });
    await t.test('sync push/pull skips unchanged files, preserves mtime, supports dry-run/force/delete', { timeout: 60_000 }, async t => {
      const localBase = await mkdtemp(join(tmpdir(), 'edgessh-sync-'));
      t.after(() => rm(localBase, { recursive: true, force: true }));
      const source = join(localBase, 'source');
      const remoteRoot = join(directory, 'sync-remote');
      await mkdir(join(source, 'sub'), { recursive: true });
      await mkdir(join(source, 'empty'), { recursive: true });
      await writeFile(join(source, 'a.txt'), 'alpha');
      await writeFile(join(source, 'sub', 'b.txt'), 'beta');
      const baseTime = new Date(1_700_000_000_000);
      await utimes(join(source, 'a.txt'), baseTime, baseTime);
      await utimes(join(source, 'sub', 'b.txt'), baseTime, baseTime);

      let result = await cli('sync', 'fixture', 'push', source, remoteRoot, '--dry-run');
      assert.equal(result.code, 0, result.stderr);
      let summary = JSON.parse(result.stdout);
      assert.equal(summary.dryRun, true);
      assert.equal(summary.added, 2);
      assert.equal(summary.updated, 0);
      assert.equal(summary.unchanged, 0);
      assert.equal(summary.directories, 2);
      assert.equal(summary.size, 9);
      assert.equal(existsSync(remoteRoot), false);

      result = await cli('sync', 'fixture', 'push', source, remoteRoot);
      assert.equal(result.code, 0, result.stderr);
      summary = JSON.parse(result.stdout);
      assert.equal(summary.added, 2);
      assert.equal(summary.updated, 0);
      assert.equal(summary.deleted, 0);
      assert.equal(summary.size, 9);
      assert.equal(await readFile(join(remoteRoot, 'a.txt'), 'utf8'), 'alpha');
      assert.equal(await readFile(join(remoteRoot, 'sub', 'b.txt'), 'utf8'), 'beta');
      assert.equal(Math.floor((await stat(join(remoteRoot, 'a.txt'))).mtimeMs / 1000), 1_700_000_000);

      result = await cli('sync', 'fixture', 'push', source, remoteRoot);
      assert.equal(result.code, 0, result.stderr);
      summary = JSON.parse(result.stdout);
      assert.equal(summary.unchanged, 2);
      assert.equal(summary.added, 0);
      assert.equal(summary.updated, 0);
      assert.equal(summary.size, 0);

      await writeFile(join(source, 'a.txt'), 'ALPHA');
      await utimes(join(source, 'a.txt'), new Date(1_700_000_005_000), new Date(1_700_000_005_000));
      result = await cli('sync', 'fixture', 'push', source, remoteRoot);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /conflict.*--force/);
      assert.equal(await readFile(join(remoteRoot, 'a.txt'), 'utf8'), 'alpha');
      result = await cli('sync', 'fixture', 'push', source, remoteRoot, '--dry-run');
      assert.equal(result.code, 0, result.stderr);
      summary = JSON.parse(result.stdout);
      assert.equal(summary.conflictCount, 1);
      assert.equal(summary.conflicts[0].path, 'a.txt');
      assert.equal(summary.updated, 0);

      // The ssh2 test SFTP server does not advertise posix-rename, so forced overwrite is rejected safely.
      result = await cli('sync', 'fixture', 'push', source, remoteRoot, '--force');
      assert.equal(result.code, 1);
      assert.match(result.stderr, /atomic overwrite/);
      assert.equal(await readFile(join(remoteRoot, 'a.txt'), 'utf8'), 'alpha');
      await writeFile(join(source, 'a.txt'), 'alpha');
      await utimes(join(source, 'a.txt'), baseTime, baseTime);

      await writeFile(join(remoteRoot, 'extra.txt'), 'x');
      await mkdir(join(remoteRoot, 'extra-dir'));
      await writeFile(join(remoteRoot, 'extra-dir', 'inside.txt'), 'y');
      result = await cli('sync', 'fixture', 'push', source, remoteRoot, '--delete', '--dry-run');
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).deleted, 3);
      assert.equal(existsSync(join(remoteRoot, 'extra.txt')), true);
      result = await cli('sync', 'fixture', 'push', source, remoteRoot, '--delete');
      assert.equal(result.code, 0, result.stderr);
      summary = JSON.parse(result.stdout);
      assert.equal(summary.deleted, 3);
      assert.equal(summary.unchanged, 2);
      assert.equal(existsSync(join(remoteRoot, 'extra.txt')), false);
      assert.equal(existsSync(join(remoteRoot, 'extra-dir')), false);

      const pulled = join(localBase, 'pulled');
      result = await cli('sync', 'fixture', 'pull', remoteRoot, pulled, '--dry-run');
      assert.equal(result.code, 0, result.stderr);
      summary = JSON.parse(result.stdout);
      assert.equal(summary.added, 2);
      assert.equal(summary.directories, 2);
      assert.equal(summary.size, 9);
      assert.equal(existsSync(pulled), false);
      result = await cli('sync', 'fixture', 'pull', remoteRoot, pulled);
      assert.equal(result.code, 0, result.stderr);
      summary = JSON.parse(result.stdout);
      assert.equal(summary.added, 2);
      assert.equal(await readFile(join(pulled, 'a.txt'), 'utf8'), 'alpha');
      assert.equal(await readFile(join(pulled, 'sub', 'b.txt'), 'utf8'), 'beta');
      assert.equal((await fsLstat(join(pulled, 'empty'))).isDirectory(), true);
      assert.equal(Math.floor((await stat(join(pulled, 'a.txt'))).mtimeMs / 1000), 1_700_000_000);
      result = await cli('sync', 'fixture', 'pull', remoteRoot, pulled);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).unchanged, 2);

      await writeFile(join(remoteRoot, 'a.txt'), 'ALPHA');
      await utimes(join(remoteRoot, 'a.txt'), new Date(1_700_000_005_000), new Date(1_700_000_005_000));
      result = await cli('sync', 'fixture', 'pull', remoteRoot, pulled);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /conflict/);
      assert.equal(await readFile(join(pulled, 'a.txt'), 'utf8'), 'alpha');
      result = await cli('sync', 'fixture', 'pull', remoteRoot, pulled, '--force');
      assert.equal(result.code, 0, result.stderr);
      summary = JSON.parse(result.stdout);
      assert.equal(summary.updated, 1);
      assert.equal(summary.size, 5);
      assert.equal(await readFile(join(pulled, 'a.txt'), 'utf8'), 'ALPHA');
      assert.equal(Math.floor((await stat(join(pulled, 'a.txt'))).mtimeMs / 1000), 1_700_000_005);

      await writeFile(join(pulled, 'local-extra.txt'), 'z');
      await mkdir(join(pulled, 'local-extra-dir'));
      await writeFile(join(pulled, 'local-extra-dir', 'f'), 'q');
      result = await cli('sync', 'fixture', 'pull', remoteRoot, pulled, '--delete', '--dry-run');
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).deleted, 3);
      assert.equal(existsSync(join(pulled, 'local-extra.txt')), true);
      result = await cli('sync', 'fixture', 'pull', remoteRoot, pulled, '--delete');
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).deleted, 3);
      assert.equal(existsSync(join(pulled, 'local-extra.txt')), false);
      assert.equal(existsSync(join(pulled, 'local-extra-dir')), false);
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
        assert.equal(result.code, 1);
        assert.match(result.stderr, /multiple identities/);
      } finally {
        for (const socket of agentSockets) socket.destroy();
        await new Promise(resolve => agentServer.close(resolve));
        await rm(agentPath, { force: true });
      }
    });
    await t.test('local TCP forward, SOCKS5 proxy and remote forwarding reach a TCP service through the tunnel', { timeout: 40_000 }, async () => {
      async function freeTcpPort() {
        const server = createNetServer();
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;
        await new Promise(resolve => server.close(resolve));
        return port;
      }
      const echoSockets = new Set();
      const echoServer = createNetServer(socket => {
        echoSockets.add(socket);
        socket.on('close', () => echoSockets.delete(socket));
        socket.on('error', () => {});
        socket.on('data', chunk => socket.write(chunk));
      });
      await new Promise(resolve => echoServer.listen(0, '127.0.0.1', resolve));
      const echoPort = echoServer.address().port;
      const localPort = await freeTcpPort();
      let socksPort = await freeTcpPort();
      while (socksPort === localPort) socksPort = await freeTcpPort();
      const child = spawn(process.execPath, [
        join(root, 'cli/bin.mjs'), '--url', origin, 'forward', 'fixture',
        '-L', `${localPort}:127.0.0.1:${echoPort}`, '--socks5', String(socksPort),
        '-R', `127.0.0.1:0:127.0.0.1:${echoPort}`,
        '--json', '--timeout', '30',
      ], { env: environment });
      let stdout = '', stderr = '';
      child.stdout.on('data', value => { stdout += value; });
      child.stderr.on('data', value => { stderr += value; });
      const readExact = (socket, length) => new Promise((resolve, reject) => {
        let buffer = Buffer.alloc(0);
        const cleanup = () => { clearTimeout(timer); socket.off('data', onData); socket.off('error', onError); socket.off('close', onClose); };
        const onData = chunk => {
          buffer = Buffer.concat([buffer, chunk]);
          if (buffer.length >= length) { cleanup(); resolve(buffer.subarray(0, length)); }
        };
        const onError = error => { cleanup(); reject(error); };
        const onClose = () => { cleanup(); reject(new Error(`socket closed with ${buffer.length}/${length} bytes`)); };
        const timer = setTimeout(() => { cleanup(); reject(new Error('forward read timed out')); }, 5000);
        socket.on('data', onData); socket.on('error', onError); socket.on('close', onClose);
      });
      const connect = port => new Promise((resolve, reject) => {
        const socket = createConnection({ host: '127.0.0.1', port }, () => resolve(socket));
        socket.once('error', reject);
      });
      try {
        for (let attempt = 0; attempt < 100 && !stdout.includes('\n'); attempt++) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.ok(stdout.includes('\n'), `forward command did not start: ${stderr}`);
        const startup = JSON.parse(stdout.slice(0, stdout.indexOf('\n')));
        assert.equal(startup.socks5.port, socksPort);
        assert.equal(startup.local[0].port, localPort);
        assert.equal(startup.remote.length, 1);
        assert.equal(startup.remote[0].address, '127.0.0.1');
        assert.equal(startup.remote[0].localHost, '127.0.0.1');
        assert.equal(startup.remote[0].localPort, echoPort);
        assert.ok(startup.remote[0].port > 0);

        const direct = await connect(localPort);
        const directRead = readExact(direct, 13);
        direct.write('hello-forward');
        assert.equal((await directRead).toString(), 'hello-forward');
        direct.destroy();

        const socks = await connect(socksPort);
        socks.write(Buffer.from([5, 1, 0]));
        assert.deepEqual(await readExact(socks, 2), Buffer.from([5, 0]));
        const portBytes = Buffer.from([echoPort >> 8, echoPort & 0xff]);
        socks.write(Buffer.concat([Buffer.from([5, 1, 0, 1, 127, 0, 0, 1]), portBytes]));
        assert.deepEqual(await readExact(socks, 10), Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        const socksRead = readExact(socks, 11);
        socks.write('hello-socks');
        assert.equal((await socksRead).toString(), 'hello-socks');
        socks.destroy();

        const reverse = await connect(startup.remote[0].port);
        const reverseRead = readExact(reverse, 15);
        reverse.write('hello-reverse!!');
        assert.equal((await reverseRead).toString(), 'hello-reverse!!');
        reverse.destroy();
      } finally {
        child.kill('SIGTERM');
        const [code] = await once(child, 'close');
        for (const socket of echoSockets) socket.destroy();
        await new Promise(resolve => echoServer.close(resolve));
        for (let attempt = 0; tcp.size && attempt < 40; attempt++) await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(tcp.size, 0, `leaked SSH socket after forward: ${stderr}`);
        assert.equal(code, 143, stderr);
        assert.equal(stdout.trim().split('\n').length, 1, stderr);
      }
    });
    await t.test('metadata commands stat/chmod/symlink/readlink/chown work over SFTP', async () => {
      const target = join(directory, 'meta-target.txt');
      await writeFile(target, 'metadata-content');
      let result = await cli('stat', 'fixture', target);
      assert.equal(result.code, 0, result.stderr);
      const initial = JSON.parse(result.stdout);
      assert.equal(initial.type, 'sftp_stat_result');
      assert.equal(initial.fileType, 'file');
      assert.equal(initial.size, 16);
      assert.equal(initial.permissions, '-rw-r--r--');

      result = await cli('chmod', 'fixture', '640', target);
      assert.equal(result.code, 0, result.stderr);
      const chmodResult = JSON.parse(result.stdout);
      assert.equal(chmodResult.type, 'sftp_chmod_result');
      assert.equal(chmodResult.mode, 0o640);
      assert.equal((await stat(target)).mode & 0o777, 0o640);

      const link = join(directory, 'meta-link');
      result = await cli('symlink', 'fixture', target, link);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).target, target);
      assert.equal((await fsLstat(link)).isSymbolicLink(), true);

      result = await cli('readlink', 'fixture', link);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).target, target);
      result = await cli('stat', 'fixture', link);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).fileType, 'symlink');
      assert.equal(JSON.parse(result.stdout).target, target);
      result = await cli('stat', 'fixture', link, '--follow');
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).fileType, 'file');
      assert.equal(JSON.parse(result.stdout).permissions, '-rw-r-----');

      const metadata = await stat(target);
      result = await cli('chown', 'fixture', `${metadata.uid}:${metadata.gid}`, target);
      assert.equal(result.code, 0, result.stderr);
      const chownResult = JSON.parse(result.stdout);
      assert.equal(chownResult.type, 'sftp_chown_result');
      assert.equal(chownResult.uid, metadata.uid);
      assert.equal(chownResult.gid, metadata.gid);

      result = await cli('chmod', 'fixture', '999', target);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Invalid mode/);
      assert.equal((await stat(target)).mode & 0o777, 0o640);
    });
    await t.test('recursive rm removes nested directories without following symlinks', async () => {
      const tree = join(directory, 'tree');
      await mkdir(join(tree, 'sub'), { recursive: true });
      await writeFile(join(tree, 'a.txt'), 'a');
      await writeFile(join(tree, 'sub', 'b.txt'), 'b');
      const outside = join(directory, 'outside');
      await mkdir(outside);
      await writeFile(join(outside, 'keep.txt'), 'keep');
      await symlink(outside, join(tree, 'link'));
      let result = await cli('rm', 'fixture', tree);
      assert.equal(result.code, 1);
      assert.equal(existsSync(join(tree, 'a.txt')), true);
      result = await cli('rm', 'fixture', '--recursive', tree);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(existsSync(tree), false);
      assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'keep');
      result = await cli('rm', '--recursive', 'fixture', outside);
      assert.equal(result.code, 0, result.stderr);
    });
    await t.test('timeout and output cap fail and release the SSH socket', async () => {
      const timeout = await cli('exec', 'fixture', '--json', '--timeout', '1', '--', 'sleep 10'); assert.equal(timeout.code, 1); assert.match(timeout.stderr, /timed out/);
      const output = await cli('exec', 'fixture', '--json', '--max-output', '10', '--', 'printf 12345678901'); assert.equal(output.code, 1); assert.match(output.stderr, /output limit/);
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
      const result = await cli('exec', 'fixture', '--json', '--accept-new', '--', 'true'); assert.equal(result.code, 1); assert.match(result.stderr, /Host key changed/);
    });
  } finally {
    for (const socket of wss.clients) socket.terminate();
    for (const socket of tcp) socket.destroy();
    wss.close(); server.close(); await sshServer.close(); await rm(directory, { recursive: true, force: true });
  }
});
