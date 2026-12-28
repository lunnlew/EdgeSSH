import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createBackup, restoreBackup } from '../lib/backup.mjs';

const PASSPHRASE = 'correct-horse-battery-staple';
const cliToken = 'edgessh_cli_' + 'E'.repeat(43);
const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));

const clone = (value) => (value === undefined ? undefined : structuredClone(value));

function createSourceClient() {
  const keychain = [
    { id: 'k1', name: 'unused-key', privateKey: 'KEY-1' },
    { id: 'k2', name: 'deploy-key', privateKey: 'KEY-2', certificate: 'CERT-2' },
    { id: 'k3', name: 'inner-key', privateKey: 'KEY-3', passphrase: 'kp-3' },
  ];
  const hosts = [
    {
      meta: {
        id: 's1', name: 'direct', group: 'prod', host: 'api.example.com', port: 22, username: 'root',
        authMethod: 'password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
        fingerprint: '', hasCredential: true,
      },
      credential: { password: 'pw-1' },
    },
    {
      meta: {
        id: 's2', name: 'keyed', group: 'dev', host: 'example.org', port: 2222, username: 'deploy',
        authMethod: 'publickey', keychainId: 'k2', certificate: 'CERT-2', initialCommand: 'ls',
        termType: 'xterm-256color', encoding: 'utf-8', fingerprint: 'SHA256:keyed', hasCredential: true,
      },
      credential: { keychainId: 'k2', certificate: 'CERT-2' },
    },
    {
      meta: {
        id: 's3', name: 'jumped', group: 'prod', host: '10.0.0.2', port: 22, username: 'app',
        authMethod: 'publickey', keychainId: 'k3', initialCommand: '', termType: 'xterm-256color',
        encoding: 'utf-8', fingerprint: 'SHA256:jumped', hasCredential: true,
        jump: {
          host: 'jump.example.com', port: 22, username: 'jumpuser', authMethod: 'password',
          fingerprint: 'SHA256:jump', hasCredential: true,
        },
      },
      credential: { keychainId: 'k3' },
      jumpCredentials: [{ password: 'jump-pw' }],
    },
  ];
  return {
    async request(path) {
      if (path === '/api/keychain') return { keys: keychain.map(({ id, name }) => ({ id, name })) };
      let match = /^\/api\/keychain\/([^/]+)\/private-key$/.exec(path);
      if (match) {
        const key = keychain.find((entry) => entry.id === match[1]);
        return { privateKey: key.privateKey, passphrase: key.passphrase, certificate: key.certificate };
      }
      if (path === '/api/hosts') return { hosts: hosts.map(({ meta }) => meta) };
      match = /^\/api\/hosts\/([^/]+)\/credentials$/.exec(path);
      if (match) return hosts.find((entry) => entry.meta.id === match[1]).credential;
      match = /^\/api\/hosts\/([^/]+)\/jump-credentials(?:\?hop=(\d+))?$/.exec(path);
      if (match) return hosts.find((entry) => entry.meta.id === match[1]).jumpCredentials?.[Number(match[2] ?? 0)] ?? {};
      throw new Error(`Unexpected API request: ${path}`);
    },
  };
}

function createTargetApi(options = {}) {
  let sequence = 0;
  const hosts = (options.hosts ?? []).map((host) => clone(host));
  const keychain = (options.keychain ?? []).map((key) => clone(key));
  const requests = [];
  const failHostNames = new Set(options.failHostNames ?? []);
  const failKeyNames = new Set(options.failKeyNames ?? []);
  const failure = (message) => Object.assign(new Error(message), { kind: 'remote' });
  return {
    hosts, keychain, requests,
    async request(path, body) {
      requests.push({ path, method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : clone(body) });
      if (path === '/api/hosts' && body === undefined) {
        return { hosts: hosts.map(({ id, name, group, host, port, username, authMethod }) => ({ id, name, group, host, port, username, authMethod })) };
      }
      if (path === '/api/keychain' && body !== undefined) {
        if (failKeyNames.has(body.name)) throw failure(`keychain rejected: ${body.name}`);
        const id = `new-key-${++sequence}`;
        keychain.push({ id, ...body });
        return { key: { id, name: body.name } };
      }
      if (path === '/api/hosts' && body !== undefined) {
        if (failHostNames.has(body.name)) throw failure(`host rejected: ${body.name}`);
        const id = `new-host-${++sequence}`;
        hosts.push({ id, ...body });
        return { host: { id } };
      }
      const match = /^\/api\/hosts\/([^/]+)$/.exec(path);
      if (match && body !== undefined) {
        const index = hosts.findIndex((host) => host.id === match[1]);
        if (index < 0) throw failure('主机不存在');
        hosts[index] = { id: match[1], ...body };
        return { host: { id: match[1] } };
      }
      throw new Error(`Unexpected API request: ${path}`);
    },
  };
}

async function exportFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-import-conflict-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'backup.json');
  await createBackup(createSourceClient(), file, PASSPHRASE);
  return { directory, file };
}

test('import keeps legacy create behavior by default and reports per-item results', async t => {
  const { file } = await exportFixture(t);
  const target = createTargetApi({
    hosts: [{ id: 'e1', name: 'direct', group: 'prod', host: 'api.example.com', port: 22, username: 'root', authMethod: 'password', password: 'old-pw' }],
  });
  const summary = await restoreBackup(target, file, PASSPHRASE);
  assert.equal(summary.onConflict, 'create');
  assert.equal(summary.hosts, 3);
  assert.equal(summary.keychain, 3);
  assert.equal(summary.ok, true);
  assert.equal(summary.failed, 0);
  assert.deepEqual(summary.counts, { created: 3, overwritten: 0, renamed: 0, skipped: 0, failed: 0 });
  assert.equal(target.hosts.length, 4);
  const original = target.hosts.find((host) => host.id === 'e1');
  assert.equal(original.password, 'old-pw');
  assert.equal(target.requests.some((request) => request.method === 'GET' && request.path === '/api/hosts'), false);
  assert.equal(target.requests.filter((request) => request.path === '/api/keychain' && request.body !== undefined).length, 3);
  assert.equal(target.hosts.filter((host) => host.name === 'direct').length, 2);
  assert.equal(summary.results.filter((entry) => entry.item === 'host' && entry.action === 'created').length, 3);
});

test('import --on-conflict skip skips existing hosts and only creates needed keychain entries', async t => {
  const { file } = await exportFixture(t);
  const target = createTargetApi({
    hosts: [
      { id: 'e1', name: 'direct', password: 'old-pw' },
      { id: 'e2', name: 'keyed', password: 'old-keyed' },
    ],
  });
  const summary = await restoreBackup(target, file, PASSPHRASE, { onConflict: 'skip' });
  assert.equal(summary.onConflict, 'skip');
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.counts, { created: 1, overwritten: 0, renamed: 0, skipped: 2, failed: 0 });
  assert.equal(target.hosts.length, 3);
  assert.equal(target.hosts.find((host) => host.id === 'e1').password, 'old-pw');
  assert.equal(target.hosts.find((host) => host.id === 'e2').password, 'old-keyed');
  const jumped = target.hosts.find((host) => host.name === 'jumped');
  assert.ok(jumped);
  const createdKeys = target.keychain.map((key) => key.name);
  assert.deepEqual(createdKeys, ['inner-key']);
  assert.equal(jumped.keychainId, target.keychain[0].id);
  const skipped = summary.results.filter((entry) => entry.action === 'skipped');
  assert.deepEqual(skipped.map((entry) => entry.name).sort(), ['direct', 'deploy-key', 'keyed', 'unused-key'].sort());
  assert.equal(summary.results.find((entry) => entry.item === 'host' && entry.name === 'direct').id, 'e1');
});

test('import --on-conflict overwrite updates existing hosts via PUT and keeps original ids', async t => {
  const { file } = await exportFixture(t);
  const target = createTargetApi({
    hosts: [{ id: 'e1', name: 'direct', group: 'old', host: 'old.example.com', port: 22, username: 'old', authMethod: 'password', password: 'old-pw' }],
    keychain: [{ id: 'old-key', name: 'deploy-key', privateKey: 'OLD' }],
  });
  const summary = await restoreBackup(target, file, PASSPHRASE, { onConflict: 'overwrite' });
  assert.equal(summary.onConflict, 'overwrite');
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.counts, { created: 2, overwritten: 1, renamed: 0, skipped: 0, failed: 0 });
  const put = target.requests.find((request) => request.method === 'POST' && request.path === '/api/hosts/e1');
  assert.ok(put);
  assert.equal(put.body.password, 'pw-1');
  assert.equal(put.body.host, 'api.example.com');
  assert.equal(target.hosts.length, 3);
  const overwritten = target.hosts.find((host) => host.id === 'e1');
  assert.equal(overwritten.password, 'pw-1');
  assert.equal(overwritten.host, 'api.example.com');
  const keyed = target.hosts.find((host) => host.name === 'keyed');
  assert.equal(keyed.keychainId, target.keychain.find((key) => key.name === 'deploy-key' && key.id !== 'old-key').id);
  assert.ok(target.keychain.some((key) => key.id === 'old-key'), 'old keychain entries are preserved');
  assert.equal(summary.results.find((entry) => entry.item === 'host' && entry.name === 'direct').action, 'overwritten');
});

test('import --on-conflict rename allocates unique imported names without touching existing hosts', async t => {
  const { file } = await exportFixture(t);
  const target = createTargetApi({
    hosts: [
      { id: 'e1', name: 'direct', password: 'old-pw' },
      { id: 'e2', name: 'direct (imported)', password: 'old-imported' },
    ],
  });
  const summary = await restoreBackup(target, file, PASSPHRASE, { onConflict: 'rename' });
  assert.equal(summary.onConflict, 'rename');
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.counts, { created: 2, overwritten: 0, renamed: 1, skipped: 0, failed: 0 });
  assert.equal(target.hosts.find((host) => host.id === 'e1').password, 'old-pw');
  const renamed = target.hosts.find((host) => host.name === 'direct (imported 2)');
  assert.ok(renamed);
  assert.equal(renamed.password, 'pw-1');
  const result = summary.results.find((entry) => entry.item === 'host' && entry.action === 'renamed');
  assert.equal(result.originalName, 'direct');
  assert.equal(result.name, 'direct (imported 2)');
  assert.equal(target.hosts.filter((host) => host.name === 'direct').length, 1);
  assert.equal(target.hosts.filter((host) => host.name === 'keyed').length, 1);
  assert.equal(target.hosts.filter((host) => host.name === 'jumped').length, 1);
});

test('import reports partial failures per item and continues remaining hosts and keychain entries', async t => {
  const { file } = await exportFixture(t);
  const target = createTargetApi({ failHostNames: ['direct'] });
  const summary = await restoreBackup(target, file, PASSPHRASE);
  assert.equal(summary.ok, false);
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.counts, { created: 2, overwritten: 0, renamed: 0, skipped: 0, failed: 1 });
  const failed = summary.results.find((entry) => entry.item === 'host' && entry.name === 'direct' && entry.action === 'failed');
  assert.equal(failed.error, 'host rejected: direct');
  assert.equal(failed.errorKind, 'remote');
  assert.ok(target.hosts.some((host) => host.name === 'keyed'));
  assert.ok(target.hosts.some((host) => host.name === 'jumped'));

  const keyFail = createTargetApi({ failKeyNames: ['inner-key'] });
  const keySummary = await restoreBackup(keyFail, file, PASSPHRASE);
  assert.equal(keySummary.ok, false);
  assert.equal(keySummary.failed, 2);
  const failedKey = keySummary.results.find((entry) => entry.item === 'keychain' && entry.name === 'inner-key');
  assert.equal(failedKey.action, 'failed');
  assert.equal(failedKey.error, 'keychain rejected: inner-key');
  const failedJumped = keySummary.results.find((entry) => entry.item === 'host' && entry.name === 'jumped');
  assert.equal(failedJumped.action, 'failed');
  assert.match(failedJumped.error, /missing keychain key/);
  assert.ok(keyFail.hosts.some((host) => host.name === 'direct'));
  assert.ok(keyFail.hosts.some((host) => host.name === 'keyed'));
});

test('import dry-run and invalid conflict strategies make no API writes', async t => {
  const { file } = await exportFixture(t);
  const target = createTargetApi();
  const dry = await restoreBackup(target, file, PASSPHRASE, { dryRun: true, onConflict: 'skip' });
  assert.deepEqual(dry, { file, dryRun: true, hosts: 3, keychain: 3, onConflict: 'skip' });
  assert.equal(target.requests.length, 0);
  await assert.rejects(restoreBackup(target, file, PASSPHRASE, { onConflict: 'merge' }), /Invalid --on-conflict strategy/);
  assert.equal(target.requests.length, 0);
});

test('edgessh import exits 4 with a partial-failure summary and stderr notice', async t => {
  const { directory, file } = await exportFixture(t);
  const requests = [];
  const listener = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const json = (status, value) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      requests.push({ method: request.method, url: request.url, body });
      if (request.url === '/api/health') return json(200, { authProvider: 'github' });
      if (request.url === '/api/keychain' && request.method === 'POST') return json(201, { key: { id: 'new-key-1', name: 'x' } });
      if (request.url === '/api/hosts' && request.method === 'POST') {
        const payload = JSON.parse(body);
        if (payload.name === 'keyed') return json(500, { error: 'quota exceeded' });
        return json(201, { host: { id: `new-${payload.name}` } });
      }
      return json(404, { error: 'not found' });
    });
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => { listener.closeAllConnections?.(); listener.close(resolve); }));
  const origin = `http://127.0.0.1:${listener.address().port}`;
  const configPath = join(directory, 'config.json');
  await writeFile(configPath, JSON.stringify({ origin, tokens: { [origin]: cliToken }, knownHosts: {} }), { mode: 0o600 });
  const env = { ...process.env, EDGESSH_CONFIG: configPath, EDGESSH_BACKUP_PASSPHRASE: PASSPHRASE };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, '--url', origin, 'import', file], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stderr, /^edgessh: \[remote\] Import finished with 1 failed item\(s\)/);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.onConflict, 'create');
  assert.equal(summary.ok, false);
  assert.equal(summary.failed, 1);
  assert.equal(summary.counts.created, 2);
  assert.equal(summary.counts.failed, 1);
  assert.equal(summary.results.find((entry) => entry.action === 'failed').name, 'keyed');
});
