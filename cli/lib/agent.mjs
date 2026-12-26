import { createConnection } from 'node:net';
import { createHash } from 'node:crypto';
import { cliError, withErrorKind } from './errors.mjs';

export const SUPPORTED_AGENT_KEY_TYPES = new Set([
  'ssh-ed25519',
  'ssh-rsa',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
]);

const SSH_AGENTC_REQUEST_IDENTITIES = 11;
const SSH_AGENT_IDENTITIES_ANSWER = 12;
const SSH_AGENTC_SIGN_REQUEST = 13;
const SSH_AGENT_SIGN_RESPONSE = 14;
const SSH_AGENT_FAILURE = 5;
const MAX_AGENT_FRAME = 1024 * 1024;
const MAX_KEY_BLOB = 16 * 1024;
const MAX_SIGNATURE_BLOB = 32 * 1024;

function sshString(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const frame = Buffer.allocUnsafe(4 + bytes.length);
  frame.writeUInt32BE(bytes.length, 0);
  bytes.copy(frame, 4);
  return frame;
}

function readString(buffer, offset, maxLength) {
  if (offset + 4 > buffer.length) throw new Error('Malformed SSH agent response');
  const length = buffer.readUInt32BE(offset);
  if (length > maxLength || offset + 4 + length > buffer.length) throw new Error('Malformed SSH agent response');
  return { value: buffer.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
}

export function parseAgentKeyType(blob) {
  if (!Buffer.isBuffer(blob) || blob.length < 5 || blob.length > MAX_KEY_BLOB) return null;
  const type = readString(blob, 0, 64);
  if (type.value.length < 1) return null;
  const keyType = type.value.toString('ascii');
  return SUPPORTED_AGENT_KEY_TYPES.has(keyType) ? keyType : null;
}

export function agentKeyFingerprint(blob) {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

export class AgentClient {
  constructor(socketPath) {
    if (typeof socketPath !== 'string' || socketPath.length === 0 || socketPath.length > 1024 || socketPath.includes('\0')) {
      throw new Error('Invalid SSH agent socket path');
    }
    this.socketPath = socketPath;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.responses = [];
    this.waiters = [];
    this.failure = null;
    this.closed = false;
  }

  async connect(timeoutMs = 5000) {
    if (this.socket || this.closed) throw new Error('SSH agent client is already connected or closed');
    const socket = createConnection(this.socketPath);
    this.socket = socket;
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('error', (error) => this.fail(error));
    socket.on('close', () => this.fail(new Error('SSH agent connection closed')));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('SSH agent connection timed out')); }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('connect', onConnect);
        socket.off('error', onError);
      };
      const onConnect = () => { cleanup(); resolve(); };
      const onError = (error) => { cleanup(); reject(error); };
      socket.once('connect', onConnect);
      socket.once('error', onError);
    });
    return this;
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 4) return;
      if (this.buffer.length > MAX_AGENT_FRAME + 4) {
        this.fail(new Error('SSH agent frame exceeds limit'));
        return;
      }
      const length = this.buffer.readUInt32BE(0);
      if (length < 1 || length > MAX_AGENT_FRAME) {
        this.fail(new Error('Invalid SSH agent frame length'));
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const message = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(message);
      else this.responses.push(message);
    }
  }

  fail(error) {
    if (this.failure) return;
    this.failure = error instanceof Error ? error : new Error(String(error));
    this.closed = true;
    while (this.waiters.length) {
      const waiter = this.waiters.shift();
      clearTimeout(waiter.timer);
      waiter.reject(this.failure);
    }
    try { this.socket?.destroy(); } catch { /* already closed */ }
  }

  request(message, timeoutMs = 15_000) {
    if (this.failure) return Promise.reject(this.failure);
    if (!this.socket || this.closed) return Promise.reject(new Error('SSH agent is not connected'));
    const frame = Buffer.allocUnsafe(4 + message.length);
    frame.writeUInt32BE(message.length, 0);
    message.copy(frame, 4);
    return new Promise((resolve, reject) => {
      const waiter = { resolve: null, reject, timer: null };
      waiter.resolve = (value) => { clearTimeout(waiter.timer); resolve(value); };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('SSH agent request timed out'));
      }, timeoutMs);
      this.waiters.push(waiter);
      try { this.socket.write(frame); } catch (error) {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        reject(error);
      }
    });
  }

  async listIdentities() {
    const response = await this.request(Buffer.from([SSH_AGENTC_REQUEST_IDENTITIES]));
    if (response.length === 1 && response[0] === SSH_AGENT_FAILURE) throw new Error('SSH agent refused identity request');
    if (response[0] !== SSH_AGENT_IDENTITIES_ANSWER || response.length < 5) throw new Error('Unexpected SSH agent identity response');
    const count = response.readUInt32BE(1);
    if (count > 256) throw new Error('SSH agent returned too many identities');
    let offset = 5;
    const identities = [];
    for (let index = 0; index < count; index++) {
      const blob = readString(response, offset, MAX_KEY_BLOB);
      offset = blob.next;
      const comment = readString(response, offset, 1024);
      offset = comment.next;
      const keyType = parseAgentKeyType(blob.value);
      if (!keyType) continue;
      identities.push({
        blob: Buffer.from(blob.value),
        keyType,
        comment: comment.value.toString('utf8'),
        fingerprint: agentKeyFingerprint(blob.value),
      });
    }
    if (offset !== response.length) throw new Error('Malformed SSH agent identity response');
    return identities;
  }

  async sign(blob, data, flags = 0) {
    if (!Buffer.isBuffer(blob) || blob.length < 5 || blob.length > MAX_KEY_BLOB) throw new Error('Invalid SSH agent key blob');
    if (!Buffer.isBuffer(data) || data.length === 0 || data.length > 32 * 1024) throw new Error('Invalid SSH agent signing data');
    const flagBytes = Buffer.allocUnsafe(4);
    flagBytes.writeUInt32BE(flags >>> 0, 0);
    const request = Buffer.concat([
      Buffer.from([SSH_AGENTC_SIGN_REQUEST]),
      sshString(blob),
      sshString(data),
      flagBytes,
    ]);
    const response = await this.request(request);
    if (response.length === 1 && response[0] === SSH_AGENT_FAILURE) throw new Error('SSH agent rejected signing request');
    if (response[0] !== SSH_AGENT_SIGN_RESPONSE) throw new Error('Unexpected SSH agent sign response');
    const signature = readString(response, 1, MAX_SIGNATURE_BLOB);
    if (signature.next !== response.length || signature.value.length === 0) {
      throw new Error('Malformed SSH agent signature response');
    }
    return Buffer.from(signature.value);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const socket = this.socket;
    this.socket = null;
    try { socket?.end(); socket?.destroy(); } catch { /* already closed */ }
  }
}

export function defaultAgentPath() {
  if (process.env.SSH_AUTH_SOCK) return process.env.SSH_AUTH_SOCK;
  if (process.platform === 'win32') return '\\\\.\\pipe\\openssh-ssh-agent';
  return null;
}

export async function openAgentIdentity(options = {}) {
  const socketPath = options.agentSocket !== undefined ? options.agentSocket : defaultAgentPath();
  if (!socketPath) throw cliError('auth', 'SSH_AUTH_SOCK is not set; pass --agent-socket <path>');
  const client = new AgentClient(socketPath);
  try {
    await client.connect();
    let identities = await client.listIdentities();
    if (identities.length === 0) throw new Error('SSH agent has no supported identities');
    if (options.agentKey) {
      const selector = options.agentKey;
      const matches = identities.filter((identity) => identity.fingerprint === selector
        || identity.comment === selector || identity.blob.toString('base64') === selector);
      if (matches.length === 0) throw new Error(`SSH agent key not found: ${selector}`);
      if (matches.length > 1) throw new Error(`SSH agent key selector is ambiguous: ${selector}`);
      identities = matches;
    } else if (identities.length > 1) {
      throw new Error(`SSH agent has multiple identities; pass --agent-key <fingerprint>. Available: ${identities.map((identity) => `${identity.fingerprint}${identity.comment ? ` (${identity.comment})` : ''}`).join('; ')}`);
    }
    const selected = identities[0];
    return {
      client,
      blob: selected.blob,
      publicKey: selected.blob.toString('base64'),
      keyType: selected.keyType,
      fingerprint: selected.fingerprint,
      comment: selected.comment,
    };
  } catch (error) {
    client.close();
    throw withErrorKind(error, 'auth');
  }
}

export function agentSignFlags(algorithm) {
  if (algorithm === 'rsa-sha2-256') return 2;
  if (algorithm === 'rsa-sha2-512') return 4;
  if (algorithm === 'ssh-rsa') return 0;
  return 0;
}
