import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { SSHAuth } from '../src/ssh/auth.ts';
import {
  SSH_MSG_SERVICE_ACCEPT, SSH_MSG_USERAUTH_FAILURE, SSH_MSG_USERAUTH_REQUEST,
  SSH_MSG_USERAUTH_SUCCESS, parseConnectMessage,
} from '../src/types.ts';

const bundle = await build({
  stdin: { contents: "export * from './src/backend/session.ts';", resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SSHSession } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

function sshString(value: string | Uint8Array): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value);
  const result = Buffer.alloc(4 + bytes.length); result.writeUInt32BE(bytes.length, 0); bytes.copy(result, 4); return result;
}
function readString(buffer: Buffer, offset: number): { value: Buffer; next: number } {
  const length = buffer.readUInt32BE(offset);
  return { value: buffer.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
}
function keyBlob(type: string): Buffer {
  return Buffer.concat([sshString(type), Buffer.from('public-key-material')]);
}
function signatureBlob(algorithm: string, signature = 'signature-bytes'): Buffer {
  return Buffer.concat([sshString(algorithm), sshString(signature)]);
}
const ED25519 = 'ssh-ed25519';
const base = { type: 'connect', host: 'example.com', port: 22, username: 'root', authMethod: 'password', password: 'test', mode: 'exec', command: 'true' };

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('Timed out waiting for agent signing request');
}

test('parseConnectMessage validates agent authentication fields and rejects mixing credentials', () => {
  const agentPublicKey = keyBlob(ED25519).toString('base64');
  const parsed = parseConnectMessage({ ...base, authMethod: 'agent', password: undefined, agentPublicKey });
  assert.equal(parsed.authMethod, 'agent');
  assert.equal(parsed.agentPublicKey, agentPublicKey);
  for (const extra of [
    { agentPublicKey: undefined },
    { agentPublicKey: 'not base64!' },
    { agentPublicKey: '' },
    { agentPublicKey: 'A'.repeat(32 * 1024 + 4) },
    { password: 'secret' },
    { privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----' },
    { keyPassphrase: 'pass' },
    { certificate: 'ssh-ed25519-cert-v01@openssh.com AAA' },
  ]) {
    const value = { ...base, authMethod: 'agent', password: undefined, agentPublicKey, ...extra };
    if (extra.agentPublicKey === undefined) delete value.agentPublicKey;
    assert.throws(() => parseConnectMessage(value), /agent|Agent|certificate/);
  }
  assert.throws(() => parseConnectMessage({ ...base, agentPublicKey }), /agent public key/);
  const viaJump = parseConnectMessage({
    ...base, host: '10.0.0.2', authMethod: 'agent', password: undefined, agentPublicKey,
    jump: { host: 'jump.example.com', port: 22, username: 'jump', authMethod: 'password', password: 'jump' },
  });
  assert.equal(viaJump.authMethod, 'agent');
  assert.equal(viaJump.agentPublicKey, agentPublicKey);
  assert.equal(viaJump.jump?.password, 'jump');
  assert.throws(() => parseConnectMessage({
    ...base, host: '10.0.0.2', authMethod: 'agent', password: undefined, agentPublicKey,
    jump: { host: 'jump.example.com', port: 22, username: 'jump', authMethod: 'agent', agentPublicKey },
  }), /not supported with jump/);
});

test('agent auth request construction delegates signing and validates algorithm/key format', async () => {
  const sessionId = Buffer.alloc(32, 9);
  const publicKey = keyBlob(ED25519);
  let signed: { algorithm: string; data: Buffer } | null = null;
  const request = await SSHAuth.buildAgentPublicKeyAuthRequest(
    'root', publicKey.toString('base64'), sessionId, undefined,
    async (algorithm, data) => {
      signed = { algorithm, data: Buffer.from(data) };
      return signatureBlob(algorithm).toString('base64');
    },
  );
  assert.ok(signed);
  assert.equal(signed.algorithm, ED25519);
  assert.equal(signed.data.subarray(0, 4 + sessionId.length).equals(sshString(sessionId)), true);
  const packet = Buffer.from(request);
  let offset = 0;
  assert.equal(packet[offset++], SSH_MSG_USERAUTH_REQUEST);
  const user = readString(packet, offset); offset = user.next;
  const service = readString(packet, offset); offset = service.next;
  const method = readString(packet, offset); offset = method.next;
  assert.equal(user.value.toString(), 'root');
  assert.equal(service.value.toString(), 'ssh-connection');
  assert.equal(method.value.toString(), 'publickey');
  assert.equal(packet[offset++], 1);
  const algorithm = readString(packet, offset); offset = algorithm.next;
  const blob = readString(packet, offset); offset = blob.next;
  const signature = readString(packet, offset); offset = signature.next;
  assert.equal(offset, packet.length);
  assert.equal(algorithm.value.toString(), ED25519);
  assert.equal(blob.value.equals(publicKey), true);
  assert.equal(signature.value.equals(signatureBlob(ED25519)), true);
  assert.equal(signed.data.subarray(4 + sessionId.length).equals(packet.subarray(0, packet.length - signature.value.length - 4)), true);

  const rsaKey = keyBlob('ssh-rsa');
  let rsaAlgorithm = '';
  const rsaRequest = await SSHAuth.buildAgentPublicKeyAuthRequest(
    'root', rsaKey.toString('base64'), sessionId, undefined,
    async (value) => { rsaAlgorithm = value; return signatureBlob(value).toString('base64'); },
  );
  assert.equal(rsaAlgorithm, 'rsa-sha2-256');
  assert.ok(Buffer.from(rsaRequest).includes(Buffer.from('rsa-sha2-256')));
  await SSHAuth.buildAgentPublicKeyAuthRequest(
    'root', rsaKey.toString('base64'), sessionId, ['rsa-sha2-512', 'rsa-sha2-256'],
    async (value) => { rsaAlgorithm = value; return signatureBlob(value).toString('base64'); },
  );
  assert.equal(rsaAlgorithm, 'rsa-sha2-512');
  await assert.rejects(SSHAuth.buildAgentPublicKeyAuthRequest(
    'root', rsaKey.toString('base64'), sessionId, undefined,
    async () => signatureBlob('ssh-rsa').toString('base64'),
  ), /signature algorithm mismatch/);
  const certKey = Buffer.concat([sshString(`${ED25519}-cert-v01@openssh.com`), Buffer.from('cert')]).toString('base64');
  await assert.rejects(SSHAuth.buildAgentPublicKeyAuthRequest('root', certKey, sessionId, undefined, async () => ''), /Unsupported SSH agent key type/);
  await assert.rejects(SSHAuth.buildAgentPublicKeyAuthRequest('root', 'bad!', sessionId, undefined, async () => ''), /Invalid SSH agent public key/);
  await assert.rejects(SSHAuth.buildAgentPublicKeyAuthRequest(
    'root', publicKey.toString('base64'), sessionId, undefined, async () => 'not-base64!',
  ), /Invalid SSH agent signature/);
  await assert.rejects(SSHAuth.buildAgentPublicKeyAuthRequest(
    'root', publicKey.toString('base64'), sessionId, undefined,
    async () => Buffer.concat([sshString(ED25519), sshString('sig'), Buffer.from('trailing')]).toString('base64'),
  ), /Invalid SSH agent signature/);
});

async function fixture(configOverrides: Record<string, unknown> = {}) {
  const publicKey = keyBlob(ED25519).toString('base64');
  const messages: any[] = [];
  const outbound: Buffer[] = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send(value: unknown) { if (typeof value === 'string') messages.push(JSON.parse(value)); },
    close() {},
  };
  const socket = { close() {}, writable: new WritableStream(), readable: new ReadableStream() };
  const session = new SSHSession(ws, socket, parseConnectMessage({
    ...base, authMethod: 'agent', password: undefined, agentPublicKey: publicKey, ...configOverrides,
  }));
  (session as any).client.sessionId = Buffer.alloc(32, 7);
  (session as any).client.encryptor = {};
  session.client.sendEncrypted = async (payload: Uint8Array) => { outbound.push(Buffer.from(payload)); };
  session.client.phase = 'auth';
  session.client.authRequestSent = false;
  return { session, messages, outbound, publicKey };
}

test('session agent authentication exchanges a signature request and sends USERAUTH_REQUEST', async () => {
  const f = await fixture();
  const accept = Buffer.concat([Buffer.from([SSH_MSG_SERVICE_ACCEPT]), sshString('ssh-userauth')]);
  const pending = f.session.client.handleAuth(SSH_MSG_SERVICE_ACCEPT, accept);
  await waitFor(() => f.messages.some((message) => message.type === 'agent_sign'));
  const request = f.messages.find((message) => message.type === 'agent_sign');
  assert.equal(request.algorithm, ED25519);
  assert.equal(request.key, f.publicKey);
  assert.ok(Buffer.from(request.data, 'base64').length > 32);
  await f.session.handleClientMessage(JSON.stringify({
    type: 'agent_sign_response', id: request.id,
    signature: signatureBlob(ED25519).toString('base64'),
  }));
  await pending;
  assert.equal((f.session as any).client.authRequestSent, true);
  assert.equal((f.session as any).config.agentPublicKey, undefined);
  assert.equal(f.outbound.length, 1);
  assert.equal(f.outbound[0][0], SSH_MSG_USERAUTH_REQUEST);
  assert.ok(f.outbound[0].includes(Buffer.from(ED25519)));
  assert.ok(f.outbound[0].includes(signatureBlob(ED25519)));

  await f.session.client.handleAuth(SSH_MSG_USERAUTH_SUCCESS, new Uint8Array([SSH_MSG_USERAUTH_SUCCESS]));
  assert.equal(f.outbound.at(-1)![0], 90);
  f.session.close(true);
});

test('session agent failures clear pending state and reject authentication safely', async () => {
  {
    const f = await fixture();
    const accept = Buffer.concat([Buffer.from([SSH_MSG_SERVICE_ACCEPT]), sshString('ssh-userauth')]);
    const pending = f.session.client.handleAuth(SSH_MSG_SERVICE_ACCEPT, accept);
    await waitFor(() => f.messages.some((message) => message.type === 'agent_sign'));
    const request = f.messages.find((message) => message.type === 'agent_sign');
    await assert.rejects(f.session.handleClientMessage(JSON.stringify({
      type: 'agent_sign_response', id: 'wrong', signature: signatureBlob(ED25519).toString('base64'),
    })), /Invalid SSH agent signature response/);
    await f.session.handleClientMessage(JSON.stringify({
      type: 'agent_sign_response', id: request.id, error: 'agent denied signing',
    }));
    await assert.rejects(pending, /agent denied signing/);
    assert.equal((f.session as any).pendingAgentSign, null);
    assert.equal(f.outbound.length, 0);
    f.session.close(true);
  }
  {
    const f = await fixture();
    const accept = Buffer.concat([Buffer.from([SSH_MSG_SERVICE_ACCEPT]), sshString('ssh-userauth')]);
    const pending = f.session.client.handleAuth(SSH_MSG_SERVICE_ACCEPT, accept);
    await waitFor(() => f.messages.some((message) => message.type === 'agent_sign'));
    const request = f.messages.find((message) => message.type === 'agent_sign');
    await f.session.handleClientMessage(JSON.stringify({
      type: 'agent_sign_response', id: request.id, signature: 'invalid!',
    }));
    await assert.rejects(pending, /Invalid SSH agent signature/);
    assert.equal(f.outbound.length, 0);
    f.session.close(true);
  }
  {
    const f = await fixture();
    const accept = Buffer.concat([Buffer.from([SSH_MSG_SERVICE_ACCEPT]), sshString('ssh-userauth')]);
    const pending = f.session.client.handleAuth(SSH_MSG_SERVICE_ACCEPT, accept);
    await waitFor(() => f.messages.some((message) => message.type === 'agent_sign'));
    f.session.close(true);
    await assert.rejects(pending, /SSH session closed/);
  }
});

test('session rejects unsolicited agent responses and SSH auth failure clears the agent key', async () => {
  const f = await fixture();
  await assert.rejects(f.session.handleClientMessage(JSON.stringify({
    type: 'agent_sign_response', id: '1', signature: signatureBlob(ED25519).toString('base64'),
  })), /Invalid SSH agent signature response/);
  f.session.client.authRequestSent = true;
  const failure = Buffer.concat([Buffer.from([51]), sshString('publickey'), Buffer.from([0])]);
  await assert.rejects(f.session.client.handleAuth(SSH_MSG_USERAUTH_FAILURE, failure), /SSH authentication failed/);
  assert.equal((f.session as any).config.agentPublicKey, undefined);
  f.session.close(true);
});
