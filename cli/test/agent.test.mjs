import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentClient, agentKeyFingerprint, agentSignFlags, openAgentIdentity, parseAgentKeyType } from '../lib/agent.mjs';

const ED25519 = 'ssh-ed25519';
let sequence = 0;

function sshString(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const frame = Buffer.allocUnsafe(4 + bytes.length);
  frame.writeUInt32BE(bytes.length, 0);
  bytes.copy(frame, 4);
  return frame;
}

function readString(buffer, offset) {
  const length = buffer.readUInt32BE(offset);
  return { value: buffer.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
}

function keyBlob(type = ED25519) {
  return Buffer.concat([sshString(type), Buffer.alloc(32, 1)]);
}

function frame(body) {
  const result = Buffer.allocUnsafe(4 + body.length);
  result.writeUInt32BE(body.length, 0);
  body.copy(result, 4);
  return result;
}

async function createFakeAgent(t, {
  identities = [{ blob: keyBlob(), comment: 'test-key' }],
  sign = () => Buffer.concat([sshString(ED25519), sshString('signature')]),
} = {}) {
  sequence++;
  const path = process.platform === 'win32'
    ? `\\\\.\\pipe\\edgessh-agent-test-${process.pid}-${sequence}`
    : join(tmpdir(), `edgessh-agent-test-${process.pid}-${sequence}.sock`);
  if (process.platform !== 'win32') await rm(path, { force: true });
  const requests = [];
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 4) return;
        const length = buffer.readUInt32BE(0);
        if (buffer.length < 4 + length) return;
        const message = buffer.subarray(4, 4 + length);
        buffer = buffer.subarray(4 + length);
        if (message[0] === 11) {
          const count = Buffer.alloc(4); count.writeUInt32BE(identities.length, 0);
          const fields = identities.flatMap((identity) => [sshString(identity.blob), sshString(identity.comment ?? '')]);
          socket.write(frame(Buffer.concat([Buffer.from([12]), count, ...fields])));
        } else if (message[0] === 13) {
          const key = readString(message, 1);
          const data = readString(message, key.next);
          const flags = message.readUInt32BE(data.next);
          requests.push({ type: 13, key: Buffer.from(key.value), data: Buffer.from(data.value), flags });
          if (data.value.toString() === 'reject') {
            socket.write(frame(Buffer.from([5])));
          } else {
            const signature = sign(key.value, data.value, flags);
            socket.write(frame(Buffer.concat([Buffer.from([14]), sshString(signature)])));
          }
        } else {
          socket.write(frame(Buffer.from([5])));
        }
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    if (process.platform !== 'win32') await rm(path, { force: true });
  });
  return { path, requests };
}

test('AgentClient lists supported identities, signs with flags, and surfaces failures', async (t) => {
  const identityBlob = keyBlob();
  const certBlob = Buffer.concat([sshString(`${ED25519}-cert-v01@openssh.com`), Buffer.from('cert')]);
  const agent = await createFakeAgent(t, { identities: [{ blob: identityBlob, comment: 'laptop key' }, { blob: certBlob, comment: 'cert' }] });
  const client = new AgentClient(agent.path);
  t.after(() => client.close());
  await client.connect();
  const identities = await client.listIdentities();
  assert.equal(identities.length, 1);
  assert.equal(identities[0].keyType, ED25519);
  assert.equal(identities[0].comment, 'laptop key');
  assert.equal(identities[0].blob.equals(identityBlob), true);
  assert.equal(identities[0].fingerprint, agentKeyFingerprint(identityBlob));
  assert.equal(identities[0].fingerprint, `SHA256:${createHash('sha256').update(identityBlob).digest('base64').replace(/=+$/, '')}`);

  const signature = await client.sign(identityBlob, Buffer.from('sign-me'), 4);
  assert.equal(signature.equals(Buffer.concat([sshString(ED25519), sshString('signature')])), true);
  assert.equal(agent.requests.length, 1);
  assert.equal(agent.requests[0].key.equals(identityBlob), true);
  assert.equal(agent.requests[0].data.toString(), 'sign-me');
  assert.equal(agent.requests[0].flags, 4);
  await assert.rejects(client.sign(identityBlob, Buffer.from('reject')), /rejected signing request/);
  await assert.rejects(client.sign(identityBlob, Buffer.alloc(0)), /signing data/);
  assert.equal(parseAgentKeyType(certBlob), null);
  assert.equal(parseAgentKeyType(identityBlob), ED25519);
  assert.equal(agentSignFlags('rsa-sha2-256'), 2);
  assert.equal(agentSignFlags('rsa-sha2-512'), 4);
  assert.equal(agentSignFlags(ED25519), 0);
});

test('openAgentIdentity validates identity selection and socket errors', async (t) => {
  const firstBlob = keyBlob();
  const secondBlob = Buffer.concat([sshString(ED25519), Buffer.alloc(32, 2)]);
  const multiple = await createFakeAgent(t, { identities: [{ blob: firstBlob, comment: 'first' }, { blob: secondBlob, comment: 'second' }] });
  await assert.rejects(openAgentIdentity({ agentSocket: multiple.path }), error => error.kind === 'auth' && /multiple identities.*--agent-key/.test(error.message));
  const first = await openAgentIdentity({ agentSocket: multiple.path, agentKey: agentKeyFingerprint(firstBlob) });
  assert.equal(first.publicKey, firstBlob.toString('base64'));
  assert.equal(first.comment, 'first');
  first.client.close();
  const second = await openAgentIdentity({ agentSocket: multiple.path, agentKey: 'second' });
  assert.equal(second.publicKey, secondBlob.toString('base64'));
  second.client.close();
  const byBlob = await openAgentIdentity({ agentSocket: multiple.path, agentKey: firstBlob.toString('base64') });
  assert.equal(byBlob.fingerprint, agentKeyFingerprint(firstBlob));
  byBlob.client.close();
  await assert.rejects(openAgentIdentity({ agentSocket: multiple.path, agentKey: 'missing' }), /key not found/);

  const empty = await createFakeAgent(t, { identities: [] });
  await assert.rejects(openAgentIdentity({ agentSocket: empty.path }), /no supported identities/);
  const missingPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\edgessh-missing-${process.pid}-${sequence}`
    : join(tmpdir(), `edgessh-missing-${process.pid}-${sequence}`);
  await assert.rejects(openAgentIdentity({ agentSocket: missingPath }), /connect|ENOENT|timed out/);
  await assert.rejects(openAgentIdentity({ agentSocket: '' }), error => error.kind === 'auth' && /Invalid SSH agent socket path|SSH_AUTH_SOCK/.test(error.message));
});
