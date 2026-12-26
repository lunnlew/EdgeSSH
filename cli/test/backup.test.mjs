import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackup, resolveBackupPassphrase, restoreBackup } from '../lib/backup.mjs';

const PASSPHRASE = 'correct-horse-battery-staple';

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function createFakeApi() {
  let sequence = 0;
  const keychain = [
    { id: 'k1', name: 'unused-key', privateKey: 'KEY-1', passphrase: 'kp-1', certificate: 'CERT-1' },
    { id: 'k2', name: 'deploy-key', privateKey: 'KEY-2', certificate: 'CERT-2' },
    { id: 'k3', name: 'inner-key', privateKey: 'KEY-3', passphrase: 'kp-3', certificate: 'CERT-3' },
  ];
  const hosts = [
    {
      meta: {
        id: 'h1', name: 'direct', group: 'prod', host: 'api.example.com', port: 22, username: 'root',
        authMethod: 'password', password: 'pw-1', initialCommand: '', termType: 'xterm-256color',
        encoding: 'utf-8', fingerprint: 'SHA256:direct', hasCredential: true,
      },
      credential: { password: 'pw-1' },
    },
    {
      meta: {
        id: 'h2', name: 'keyed', group: 'dev', host: 'example.org', port: 2222, username: 'deploy',
        authMethod: 'publickey', keychainId: 'k2', certificate: 'CERT-2', initialCommand: 'ls',
        termType: 'xterm-256color', encoding: 'utf-8', fingerprint: 'SHA256:keyed', sessionPlacement: 'apac-ne', hasCredential: true,
      },
      credential: { keychainId: 'k2', certificate: 'CERT-2' },
    },
    {
      meta: {
        id: 'h3', name: 'jumped', group: 'prod', host: '10.0.0.2', port: 22, username: 'app',
        authMethod: 'publickey', keychainId: 'k3', certificate: 'CERT-3', initialCommand: '',
        termType: 'xterm-256color', encoding: 'utf-8', fingerprint: 'SHA256:should-not-leak', hostCaKey: 'HOSTCA',
        hasCredential: true,
        jump: {
          host: 'jump.example.com', port: 22, username: 'jumpuser', authMethod: 'password',
          fingerprint: 'SHA256:jump', hostCaKey: 'JUMPCA', hasCredential: true,
          jump: {
            host: '10.0.0.1', port: 22, username: 'inner', authMethod: 'publickey', keychainId: 'k3',
            fingerprint: 'SHA256:inner', hasCredential: true,
          },
        },
      },
      credential: { keychainId: 'k3', certificate: 'CERT-3' },
      jumpCredentials: [{ password: 'jump-pw' }, { keychainId: 'k3' }],
    },
  ];
  const records = [];
  return {
    keychain, hosts, records, createdHosts: [], createdKeys: [],
    async request(path, body) {
      records.push({ path, body: clone(body) });
      if (path === '/api/keychain' && body === undefined) {
        return { keys: keychain.map((key) => ({ id: key.id, name: key.name })) };
      }
      let match = /^\/api\/keychain\/([^/]+)\/private-key$/.exec(path);
      if (match && body !== undefined) {
        const key = keychain.find((entry) => entry.id === match[1]);
        if (!key) throw new Error('No such key');
        return { privateKey: key.privateKey, passphrase: key.passphrase, certificate: key.certificate };
      }
      if (path === '/api/keychain' && body !== undefined) {
        const id = `new-key-${++sequence}`;
        keychain.push({ id, ...body });
        this.createdKeys.push({ id, ...body });
        return { key: { id, name: body.name } };
      }
      if (path === '/api/hosts' && body === undefined) {
        return { hosts: hosts.map(({ meta }) => meta) };
      }
      match = /^\/api\/hosts\/([^/]+)\/credentials$/.exec(path);
      if (match) {
        const host = hosts.find((entry) => entry.meta.id === match[1]);
        if (!host) throw new Error('No such host');
        return host.credential;
      }
      match = /^\/api\/hosts\/([^/]+)\/jump-credentials(?:\?hop=(\d+))?$/.exec(path);
      if (match) {
        const host = hosts.find((entry) => entry.meta.id === match[1]);
        return host.jumpCredentials?.[Number(match[2] ?? 0)] ?? {};
      }
      if (path === '/api/hosts' && body !== undefined) {
        const id = `new-host-${++sequence}`;
        this.createdHosts.push({ id, ...body });
        hosts.push({ meta: { ...body, id } });
        return { host: { id } };
      }
      throw new Error(`Unexpected API request: ${path}`);
    },
  };
}

async function tempDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-backup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('backup export encrypts host credentials and keychain secrets, then restore remaps keychain references', async t => {
  const directory = await tempDir(t);
  const file = join(directory, 'backup.json');
  const source = createFakeApi();
  const summary = await createBackup(source, file, PASSPHRASE);
  assert.equal(summary.file, file);
  assert.equal(summary.hosts, 3);
  assert.equal(summary.keychain, 3);
  assert.match(summary.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  const encrypted = await readFile(file, 'utf8');
  const envelope = JSON.parse(encrypted);
  assert.equal(envelope.format, 'edgessh-backup');
  assert.equal(envelope.version, 1);
  assert.deepEqual(envelope.kdf, { name: 'scrypt', N: 32768, r: 8, p: 1, salt: envelope.kdf.salt });
  assert.equal(envelope.cipher.name, 'aes-256-gcm');
  for (const secret of ['pw-1', 'jump-pw', 'KEY-1', 'kp-3', 'CERT-2', '10.0.0.1', 'jumpuser']) {
    assert.equal(encrypted.includes(secret), false, `backup leaked ${secret}`);
  }
  if (process.platform !== 'win32') assert.equal((await lstat(file)).mode & 0o777, 0o600);

  const recordsBefore = source.records.length;
  await assert.rejects(createBackup(source, file, PASSPHRASE), /already exists; use --force/);
  assert.equal(source.records.length, recordsBefore);
  await createBackup(source, file, PASSPHRASE, { force: true });

  const dryApi = createFakeApi();
  const dry = await restoreBackup(dryApi, file, PASSPHRASE, { dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.hosts, 3);
  assert.equal(dry.keychain, 3);
  assert.equal(dryApi.records.length, 0);

  const target = createFakeApi();
  target.hosts.length = 0;
  target.keychain.length = 0;
  const restored = await restoreBackup(target, file, PASSPHRASE);
  assert.equal(restored.dryRun, false);
  assert.equal(restored.hosts, 3);
  assert.equal(restored.keychain, 3);
  assert.deepEqual(target.createdKeys.map((key) => key.name), ['unused-key', 'deploy-key', 'inner-key']);
  assert.equal(target.createdKeys[0].privateKey, 'KEY-1');
  assert.equal(target.createdKeys[0].passphrase, 'kp-1');
  assert.equal(target.createdKeys[0].certificate, 'CERT-1');
  assert.equal(target.createdHosts.length, 3);
  const direct = target.createdHosts.find((host) => host.name === 'direct');
  const keyed = target.createdHosts.find((host) => host.name === 'keyed');
  const jumped = target.createdHosts.find((host) => host.name === 'jumped');
  assert.equal(direct.password, 'pw-1');
  assert.equal(direct.host, 'api.example.com');
  assert.equal(direct.initialCommand, '');
  assert.equal(direct.termType, 'xterm-256color');
  assert.equal(keyed.keychainId, target.createdKeys[1].id);
  assert.equal(keyed.certificate, 'CERT-2');
  assert.equal(keyed.sessionPlacement, 'apac-ne');
  assert.equal(keyed.port, 2222);
  assert.equal(jumped.keychainId, target.createdKeys[2].id);
  assert.equal(jumped.hostCaKey, 'HOSTCA');
  assert.equal(jumped.jump.host, 'jump.example.com');
  assert.equal(jumped.jump.authMethod, 'password');
  assert.equal(jumped.jump.password, 'jump-pw');
  assert.equal(jumped.jump.hostCaKey, 'JUMPCA');
  assert.equal(jumped.jump.jump.host, '10.0.0.1');
  assert.equal(jumped.jump.jump.keychainId, target.createdKeys[2].id);
  assert.equal(jumped.jump.jump.fingerprint, 'SHA256:inner');
  assert.equal(jumped.fingerprint, 'SHA256:should-not-leak');
  assert.equal(JSON.stringify(target.createdHosts).includes('"k3"'), false);
});

test('backup rejects wrong passphrases, tampering, malformed envelopes and invalid files without API writes', async t => {
  const directory = await tempDir(t);
  const file = join(directory, 'backup.json');
  const source = createFakeApi();
  await createBackup(source, file, PASSPHRASE);
  const original = await readFile(file, 'utf8');
  const target = createFakeApi();
  target.records.length = 0;
  await assert.rejects(restoreBackup(target, file, 'wrong-passphrase-123'), /Invalid backup passphrase|corrupted/);
  assert.equal(target.records.length, 0);

  const envelope = JSON.parse(original);
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  ciphertext[0] ^= 1;
  envelope.ciphertext = ciphertext.toString('base64');
  await writeFile(file, JSON.stringify(envelope));
  await assert.rejects(restoreBackup(target, file, PASSPHRASE), /Invalid backup|corrupted/);
  assert.equal(target.records.length, 0);

  await writeFile(file, 'not json');
  await assert.rejects(restoreBackup(target, file, PASSPHRASE), /not valid JSON/);
  await writeFile(file, JSON.stringify({ ...envelope, format: 'other' }));
  await assert.rejects(restoreBackup(target, file, PASSPHRASE), /Unsupported backup file format/);
  const valid = JSON.parse(original);
  const badKdf = { ...valid, kdf: { ...valid.kdf, N: 1024 } };
  await writeFile(file, JSON.stringify(badKdf));
  await assert.rejects(restoreBackup(target, file, PASSPHRASE), /Unsupported backup KDF parameters/);
  const badCipher = { ...valid, cipher: { ...valid.cipher, tag: valid.cipher.tag.slice(0, -4) + 'AAAA' } };
  await writeFile(file, JSON.stringify(badCipher));
  await assert.rejects(restoreBackup(target, file, PASSPHRASE), /Invalid backup|corrupted/);
  await writeFile(file, JSON.stringify(valid));
  await assert.rejects(createBackup(source, file, 'short'), /12\.\.1024 bytes/);
  await assert.rejects(restoreBackup(target, file, 'short'), /12\.\.1024 bytes/);
  await rm(file, { force: true });
  await assert.rejects(restoreBackup(target, file, PASSPHRASE), /ENOENT/);
});

test('resolveBackupPassphrase reads env or passphrase file and requires 12+ bytes', async t => {
  const directory = await tempDir(t);
  const file = join(directory, 'pass.txt');
  const previous = process.env.EDGESSH_BACKUP_PASSPHRASE;
  t.after(() => {
    if (previous === undefined) delete process.env.EDGESSH_BACKUP_PASSPHRASE;
    else process.env.EDGESSH_BACKUP_PASSPHRASE = previous;
  });
  delete process.env.EDGESSH_BACKUP_PASSPHRASE;
  await assert.rejects(resolveBackupPassphrase({}), /Backup passphrase is required/);
  process.env.EDGESSH_BACKUP_PASSPHRASE = 'env-passphrase-123';
  assert.equal(await resolveBackupPassphrase({}), 'env-passphrase-123');
  await writeFile(file, 'file-passphrase-456\n');
  assert.equal(await resolveBackupPassphrase({ passphraseFile: file }), 'file-passphrase-456');
  await writeFile(file, 'too-short\n');
  await assert.rejects(resolveBackupPassphrase({ passphraseFile: file }), /12\.\.1024 bytes/);
  await assert.rejects(resolveBackupPassphrase({ passphraseFile: join(directory, 'missing') }), /ENOENT/);
});
