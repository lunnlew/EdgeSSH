// Run explicitly with: node --test tests/ssh-kex.integration.mjs
// Exercise the Workers runtime too: EDGESSH_TEST_WORKERD=1 node --test tests/ssh-kex.integration.mjs
// Uses an isolated loopback OpenSSH daemon and disposable keys, never the user's sshd.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { once } from 'node:events';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const sshd = process.env.EDGESSH_TEST_SSHD || '/usr/sbin/sshd';
const hybrid = 'mlkem768x25519-sha256';
const legacy = ['curve25519-sha256', 'ecdh-sha2-nistp256'];
const useWorkerd = process.env.EDGESSH_TEST_WORKERD === '1';
const requireSsh = process.env.EDGESSH_REQUIRE_SSH === '1';
let skip;
try {
  if (process.platform === 'win32') throw new Error('requires Unix OpenSSH');
  await access(sshd);
  const keygen = spawnSync('ssh-keygen', ['-?'], { stdio: 'ignore' });
  if (keygen.error) throw keygen.error;
} catch (error) {
  if (error.code === 'ENOENT' || process.platform === 'win32') {
    if (requireSsh) throw new Error(`EDGESSH_REQUIRE_SSH=1 requires ${sshd} and ssh-keygen: ${error.message}`);
    skip = 'requires sshd and ssh-keygen';
  }
}
let nativeHybrid = useWorkerd;
if (!skip && !useWorkerd && typeof crypto.subtle.decapsulateBits === 'function') {
  try {
    await crypto.subtle.generateKey('ML-KEM-768', false, ['decapsulateBits']);
    nativeHybrid = true;
  } catch { /* Node 22 can still exercise the legacy algorithms. */ }
}
let serverSupportsHybrid = true;
if (!skip) {
  const info = spawnSync(sshd, ['-V'], { encoding: 'utf8' });
  const match = /OpenSSH_(\d+)\.(\d+)/.exec(`${info.stdout ?? ''}${info.stderr ?? ''}`);
  if (match) {
    const major = Number(match[1]);
    const minor = Number(match[2]);
    serverSupportsHybrid = major > 9 || (major === 9 && minor >= 9);
  }
}

async function freePort() {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function startOpenSSH(directory, algorithms, transport = []) {
  const port = await freePort();
  const config = join(directory, 'sshd_config');
  await writeFile(config, [
    `Port ${port}`,
    'ListenAddress 127.0.0.1',
    `HostKey "${join(directory, 'host-key')}"`,
    `PidFile "${join(directory, 'sshd.pid')}"`,
    `AuthorizedKeysFile "${join(directory, 'authorized_keys')}"`,
    `AllowUsers ${userInfo().username}`,
    'StrictModes no',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'UsePAM no',
    'PermitRootLogin prohibit-password',
    'LogLevel DEBUG1',
    ...transport,
    `KexAlgorithms ${algorithms.join(',')}`,
    '',
  ].join('\n'));
  const child = spawn(sshd, ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] });
  let logs = '';
  child.stderr.on('data', value => { logs += value; });
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`OpenSSH did not start: ${logs}`)), 5000);
    const onData = () => { if (logs.includes('Server listening on')) finish(); };
    const onExit = () => finish(new Error(`OpenSSH exited before listening: ${logs}`));
    const onError = error => finish(error);
    function finish(error) {
      clearTimeout(timer);
      child.stderr.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      if (error) reject(error); else resolve();
    }
    child.stderr.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });
  try { await ready; } catch (error) { child.kill(); throw error; }
  return {
    port,
    logs: () => logs,
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    },
  };
}

test(`SSHSession in ${useWorkerd ? 'workerd' : 'Node'} interoperates with OpenSSH hybrid and legacy key exchanges`, { skip, timeout: 90_000 }, async t => {
  const bundle = await build({
    stdin: {
      contents: "export * from './src/backend/session.ts'; export { parseConnectMessage } from './src/types.ts';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const { SSHSession, parseConnectMessage } = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
  );
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-kex-'));
  const key = join(directory, 'user-key');
  const pemKey = join(directory, 'user-pem-key');
  const ecdsaKey = join(directory, 'user-ecdsa-key');
  const caKey = join(directory, 'ca-key');
  const hostCaKey = join(directory, 'host-ca-key');
  const wrongHostCaKey = join(directory, 'wrong-host-ca-key');
  const hostKey = join(directory, 'host-key');
  let mf;
  try {
    if (useWorkerd) {
      const workerBundle = await build({
        stdin: {
          contents: `
            import { connect } from 'cloudflare:sockets';
            import { SSHSession } from './src/backend/session.ts';
            import { parseConnectMessage } from './src/types.ts';
            export default {
              async fetch(request) {
                const config = parseConnectMessage(await request.json());
                const socket = connect({ hostname: config.host, port: config.port });
                const messages = [];
                let finish;
                const closed = new Promise(resolve => { finish = resolve; });
                let session;
                const ws = {
                  readyState: WebSocket.OPEN,
                  send(raw) {
                    let message;
                    if (typeof raw === 'string') message = JSON.parse(raw);
                    else {
                      let binary = '';
                      for (let offset = 1; offset < raw.length; offset += 0x8000) {
                        binary += String.fromCharCode(...raw.subarray(offset, offset + 0x8000));
                      }
                      message = { type: 'exec_output', stream: raw[0] === 2 ? 'stderr' : 'stdout', data: btoa(binary) };
                    }
                    messages.push(message);
                    if (message.type === 'host_key' && !message.trusted) {
                      queueMicrotask(() => session.handleClientMessage(JSON.stringify({ type: 'host_key_decision', fingerprint: message.fingerprint, accept: false })));
                    }
                  },
                  close(code) { this.readyState = WebSocket.CLOSED; finish(code); }
                };
                session = new SSHSession(ws, socket, config);
                try {
                  await session.start();
                  const code = await closed;
                  return Response.json({ code, messages });
                } finally {
                  session.close(true);
                  await socket.closed.catch(() => {});
                }
              }
            }`,
          resolveDir: root, loader: 'ts',
        },
        bundle: true, format: 'esm', platform: 'neutral', write: false, external: ['cloudflare:sockets'],
      });
      const { Miniflare, convertV4MiniflareOptions } = await import('miniflare');
      const options = {
        modules: true, script: workerBundle.outputFiles[0].text,
        compatibilityDate: '2026-07-01', compatibilityFlags: ['webcrypto_modern_algorithms'],
      };
      mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(options) : options);
      await mf.ready;
    }
    for (const path of [key, hostKey, caKey, hostCaKey, wrongHostCaKey]) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path]);
    execFileSync('ssh-keygen', ['-q', '-s', hostCaKey, '-h', '-I', 'edgessh-host-test', '-n', '127.0.0.1', '-V', '-5m:+10m', `${hostKey}.pub`]);
    execFileSync('ssh-keygen', ['-q', '-t', 'rsa', '-b', '2048', '-N', '', '-f', pemKey]);
    execFileSync('ssh-keygen', ['-q', '-p', '-m', 'PKCS8', '-P', '', '-N', '', '-f', pemKey]);
    execFileSync('ssh-keygen', ['-q', '-t', 'ecdsa', '-b', '256', '-N', '', '-f', ecdsaKey]);
    for (const target of [key, pemKey, ecdsaKey]) {
      execFileSync('ssh-keygen', ['-q', '-s', caKey, '-I', 'edgessh-test', '-n', userInfo().username, `${target}.pub`]);
    }
    await writeFile(join(directory, 'authorized_keys'),
      `restrict ${await readFile(`${key}.pub`, 'utf8')}restrict ${await readFile(`${pemKey}.pub`, 'utf8')}cert-authority ${await readFile(`${caKey}.pub`, 'utf8')}`);
    const privateKey = await readFile(key, 'utf8');
    const pemPrivateKey = await readFile(pemKey, 'utf8');
    const ecdsaPrivateKey = await readFile(ecdsaKey, 'utf8');
    const ed25519Cert = await readFile(`${key}-cert.pub`, 'utf8');
    const rsaCert = await readFile(`${pemKey}-cert.pub`, 'utf8');
    const ecdsaCert = await readFile(`${ecdsaKey}-cert.pub`, 'utf8');
    assert.match(pemPrivateKey, /BEGIN PRIVATE KEY/);
    const hostBlob = Buffer.from((await readFile(`${hostKey}.pub`, 'utf8')).trim().split(/\s+/)[1], 'base64');
    const fingerprint = `SHA256:${createHash('sha256').update(hostBlob).digest('base64').replace(/=+$/, '')}`;
    const hostCaPublicKey = (await readFile(`${hostCaKey}.pub`, 'utf8')).trim();
    const wrongHostCaPublicKey = (await readFile(`${wrongHostCaKey}.pub`, 'utf8')).trim();

    async function connect(server, expectedFingerprint = fingerprint, command = "printf 'edgessh-kex-ok'", timeoutMs = 10_000, keyOverride = privateKey, certificateOverride, overrides = {}) {
      const config = parseConnectMessage({
        type: 'connect', host: '127.0.0.1', port: server.port,
        username: userInfo().username, authMethod: 'publickey', privateKey: keyOverride,
        ...(certificateOverride ? { certificate: certificateOverride } : {}),
        expectedFingerprint, ...overrides, mode: 'exec', command, timeoutMs,
      });
      if (mf) {
        const response = await mf.dispatchFetch('http://localhost/', { method: 'POST', body: JSON.stringify(config) });
        assert.equal(response.status, 200, await response.clone().text());
        return response.json();
      }
      const connection = createConnection(server.port, '127.0.0.1');
      await once(connection, 'connect');
      const messages = [];
      const closed = Promise.withResolvers();
      let session;
      const ws = {
        readyState: WebSocket.OPEN,
        send(value) {
          const message = typeof value === 'string'
            ? JSON.parse(value)
            : { type: 'exec_output', stream: value[0] === 2 ? 'stderr' : 'stdout', data: Buffer.from(value.subarray(1)).toString('base64') };
          messages.push(message);
          if (message.type === 'host_key' && !message.trusted) {
            // Match the CLI policy: an unexpected host key is never auto-accepted.
            queueMicrotask(() => { void session.handleClientMessage(JSON.stringify({ type: 'host_key_decision', fingerprint: message.fingerprint, accept: false })); });
          }
        },
        close(code) { this.readyState = WebSocket.CLOSED; closed.resolve(code); },
      };
      session = new SSHSession(ws, {
        readable: Readable.toWeb(connection),
        writable: Writable.toWeb(connection),
        close() { connection.destroy(); },
      }, config);
      try {
        await session.start();
        const code = await closed.promise;
        return { code, messages };
      } finally {
        session.close(true);
        connection.destroy();
      }
    }

    for (const [description, algorithms, expected, transport] of [
      ['prefers hybrid even when the server lists legacy algorithms first', [...legacy, hybrid], hybrid],
      ['connects when the server requires hybrid', [hybrid], hybrid],
      ['GCM ignores a disjoint MAC list', [legacy[0]], legacy[0], ['Ciphers aes128-gcm@openssh.com', 'MACs hmac-sha1']],
      ['CTR with SHA-256 EtM', [legacy[0]], legacy[0], ['Ciphers aes128-ctr', 'MACs hmac-sha2-256-etm@openssh.com']],
      ['hybrid with CTR and SHA-512 EtM', [hybrid], hybrid, ['Ciphers aes256-ctr', 'MACs hmac-sha2-512-etm@openssh.com']],
      ['CTR with standard HMAC', [legacy[0]], legacy[0], ['Ciphers aes128-ctr', 'MACs hmac-sha2-256']],
      ['falls back when the server offers only X25519', [legacy[0]], legacy[0]],
      ['falls back when the server offers only P-256', [legacy[1]], legacy[1]],
    ]) {
      await t.test(description, { skip: algorithms.includes(hybrid) && (!nativeHybrid || !serverSupportsHybrid) ? 'requires OpenSSH 9.9+ and a runtime with native ML-KEM' : false }, async () => {
        const server = await startOpenSSH(directory, algorithms, transport);
        try {
          const result = await connect(server);
          assert.equal(result.code, 1000, JSON.stringify(result.messages));
          assert.equal(result.messages.some(message => message.type === 'error'), false);
          assert.deepEqual(result.messages.find(message => message.type === 'exec_result'), { type: 'exec_result', exitCode: 0, signal: null });
          const stdout = result.messages.filter(message => message.type === 'exec_output' && message.stream === 'stdout')
            .map(message => Buffer.from(message.data, 'base64').toString()).join('');
          assert.equal(stdout, 'edgessh-kex-ok');
          assert.ok(server.logs().includes(`kex: algorithm: ${expected}`), server.logs());
        } finally { await server.close(); }
      });
    }
    for (const [description, algorithms] of [
      ['server-initiated rekey completes mid-stream without data loss', [legacy[0]]],
      ['server-initiated hybrid rekey completes mid-stream without data loss', [hybrid]],
    ]) {
      await t.test(description, {
        skip: algorithms.includes(hybrid) && (!nativeHybrid || !serverSupportsHybrid) ? 'requires OpenSSH 9.9+ and a runtime with native ML-KEM' : false,
      }, async () => {
        const server = await startOpenSSH(directory, algorithms, ['RekeyLimit 256K']);
        try {
          const result = await connect(
            server,
            fingerprint,
            "printf 'edgessh-rekey-ok'; head -c 600000 /dev/zero",
            20_000,
          );
          assert.equal(result.code, 1000, JSON.stringify(result.messages.filter(message => message.type === 'error')));
          assert.equal(result.messages.some(message => message.type === 'error'), false);
          assert.deepEqual(result.messages.find(message => message.type === 'exec_result'), { type: 'exec_result', exitCode: 0, signal: null });
          const stdout = Buffer.concat(result.messages
            .filter(message => message.type === 'exec_output' && message.stream === 'stdout')
            .map(message => Buffer.from(message.data, 'base64')));
          assert.equal(stdout.subarray(0, 16).toString(), 'edgessh-rekey-ok');
          assert.equal(stdout.length, 16 + 600000);
          const kexLines = server.logs().split('\n').filter(line => line.includes(`kex: algorithm: ${algorithms[0]}`)).length;
          assert.ok(kexLines >= 2, server.logs());
          assert.ok(result.messages.some(message => message.type === 'status' && message.event === 'rekey_complete'),
            JSON.stringify(result.messages.filter(message => message.type === 'status')));
        } finally { await server.close(); }
      });
    }
    await t.test('authenticates with a PKCS#8 PEM private key', async () => {
      const server = await startOpenSSH(directory, [legacy[0]]);
      try {
        const result = await connect(server, fingerprint, "printf 'edgessh-pem-ok'", 10_000, pemPrivateKey);
        assert.equal(result.code, 1000, JSON.stringify(result.messages));
        assert.equal(result.messages.some(message => message.type === 'error'), false);
        assert.deepEqual(result.messages.find(message => message.type === 'exec_result'), { type: 'exec_result', exitCode: 0, signal: null });
        const stdout = result.messages.filter(message => message.type === 'exec_output' && message.stream === 'stdout')
          .map(message => Buffer.from(message.data, 'base64').toString()).join('');
        assert.equal(stdout, 'edgessh-pem-ok');
      } finally { await server.close(); }
    });
    for (const [description, keyOverride, certificate] of [
      ['Ed25519', privateKey, ed25519Cert],
      ['ECDSA P-256', ecdsaPrivateKey, ecdsaCert],
      ['RSA', pemPrivateKey, rsaCert],
    ]) {
      await t.test(`authenticates with an OpenSSH ${description} user certificate`, async () => {
        const server = await startOpenSSH(directory, [legacy[0]]);
        try {
          const result = await connect(server, fingerprint, "printf 'edgessh-cert-ok'", 10_000, keyOverride, certificate);
          assert.equal(result.code, 1000, JSON.stringify(result.messages));
          assert.equal(result.messages.some(message => message.type === 'error'), false, JSON.stringify(result.messages));
          assert.deepEqual(result.messages.find(message => message.type === 'exec_result'), { type: 'exec_result', exitCode: 0, signal: null });
          const stdout = result.messages.filter(message => message.type === 'exec_output' && message.stream === 'stdout')
            .map(message => Buffer.from(message.data, 'base64').toString()).join('');
          assert.equal(stdout, 'edgessh-cert-ok');
        } finally { await server.close(); }
      });
    }
    await t.test('hybrid still rejects a changed host key before authentication', {
      skip: !nativeHybrid || !serverSupportsHybrid ? 'requires OpenSSH 9.9+ and a runtime with native ML-KEM' : false,
    }, async () => {
      const server = await startOpenSSH(directory, [hybrid]);
      try {
        const result = await connect(server, `SHA256:${'A'.repeat(43)}`);
        assert.equal(result.code, 4001, JSON.stringify(result.messages));
        assert.equal(result.messages.some(message => message.type === 'ready'), false);
        assert.equal(result.messages.at(-1).retryable, false);
        assert.equal(server.logs().includes('userauth-request'), false, 'credentials must not be sent to an untrusted host');
      } finally { await server.close(); }
    });
    for (const [description, expectedFingerprintOverride] of [
      ['pinned embedded host key', {}],
      ['unpinned certificate', { expectedFingerprint: undefined }],
    ]) {
      await t.test(`authenticates with an OpenSSH host certificate (${description})`, async () => {
        const server = await startOpenSSH(directory, [legacy[0]], [`HostCertificate "${join(directory, 'host-key-cert.pub')}"`]);
        try {
          const result = await connect(
            server, fingerprint, "printf 'edgessh-hostcert-ok'", 10_000, privateKey, undefined,
            { hostCaKey: hostCaPublicKey, ...expectedFingerprintOverride },
          );
          assert.equal(result.code, 1000, JSON.stringify(result.messages));
          assert.equal(result.messages.some(message => message.type === 'error'), false, JSON.stringify(result.messages));
          assert.deepEqual(result.messages.find(message => message.type === 'exec_result'), { type: 'exec_result', exitCode: 0, signal: null });
          const stdout = result.messages.filter(message => message.type === 'exec_output' && message.stream === 'stdout')
            .map(message => Buffer.from(message.data, 'base64').toString()).join('');
          assert.equal(stdout, 'edgessh-hostcert-ok');
          const hostKeyMessage = result.messages.find(message => message.type === 'host_key');
          assert.equal(hostKeyMessage.trusted, true);
          assert.equal(hostKeyMessage.verifiedBy, 'certificate');
          assert.equal(hostKeyMessage.fingerprint, fingerprint);
          assert.match(hostKeyMessage.keyType, /-cert-v01@openssh\.com$/);
          assert.ok(server.logs().includes('kex: host key algorithm: ssh-ed25519-cert-v01@openssh.com'), server.logs());
        } finally { await server.close(); }
      });
    }
    await t.test('rejects a host certificate signed by a different CA before authentication', async () => {
      const server = await startOpenSSH(directory, [legacy[0]], [`HostCertificate "${join(directory, 'host-key-cert.pub')}"`]);
      try {
        const result = await connect(
          server, fingerprint, "printf 'edgessh-should-not-run'", 10_000, privateKey, undefined,
          { hostCaKey: wrongHostCaPublicKey },
        );
        assert.equal(result.code, 4001, JSON.stringify(result.messages));
        assert.equal(result.messages.some(message => message.type === 'ready'), false);
        assert.equal(result.messages.at(-1).retryable, false);
        assert.equal(server.logs().includes('userauth-request'), false, 'credentials must not be sent to an untrusted host');
      } finally { await server.close(); }
    });
  } finally {
    await mf?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
