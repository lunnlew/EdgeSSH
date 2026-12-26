import { createReadStream } from 'node:fs';
import { chmod, lstat, open, rename, rm, link, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { loadConfig, saveConfig } from './config.mjs';
import { agentSignFlags, SUPPORTED_AGENT_KEY_TYPES } from './agent.mjs';
import { messageError } from './client.mjs';
import { cliError, hasErrorKind, usageError, withErrorKind } from './errors.mjs';

function safePromptText(value) {
  return String(value)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

function validateAuthPrompt(message) {
  if (!message || typeof message !== 'object' || typeof message.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(message.id)
    || !Array.isArray(message.prompts) || message.prompts.length < 1 || message.prompts.length > 16) {
    throw new Error('Invalid SSH authentication prompt');
  }
  for (const value of [message.name, message.instruction]) {
    if (value !== undefined && (typeof value !== 'string' || value.length > 4096)) throw new Error('Invalid SSH authentication prompt');
  }
  const prompts = message.prompts.map(prompt => {
    if (!prompt || typeof prompt !== 'object' || typeof prompt.text !== 'string' || prompt.text.length < 1
      || prompt.text.length > 4096 || typeof prompt.echo !== 'boolean') {
      throw new Error('Invalid SSH authentication prompt');
    }
    return { text: prompt.text, echo: prompt.echo };
  });
  const hop = message.hop === 'jump' || message.hop === 'target' ? message.hop : undefined;
  const hopIndex = message.hopIndex === undefined ? undefined : message.hopIndex;
  if (hopIndex !== undefined && (!Number.isInteger(hopIndex) || hopIndex < 1 || hopIndex > 32)) {
    throw new Error('Invalid SSH authentication prompt');
  }
  return { id: message.id, name: message.name || '', instruction: message.instruction || '', prompts, hop, hopIndex };
}

function jumpAtHop(jump, hopIndex = 1) {
  let current = jump;
  for (let index = 1; current && index < hopIndex; index++) current = current.jump;
  return current;
}

function readPromptLine(label, echo, stdin, stderr) {
  stderr.write(safePromptText(label));
  return new Promise((resolve, reject) => {
    const wasRaw = stdin.isRaw;
    const decoder = new StringDecoder('utf8');
    let value = '';
    let escape = false;
    const cleanup = () => {
      stdin.off('data', onData);
      try { stdin.setRawMode(wasRaw); } catch { /* stdin lost TTY */ }
      stdin.pause();
    };
    const onData = chunk => {
      const text = decoder.write(chunk);
      for (const char of text) {
        if (escape) { if (/[A-Za-z~]/.test(char)) escape = false; continue; }
        if (char === '\x1b') { escape = true; continue; }
        if (char === '\r' || char === '\n') {
          stderr.write('\n'); cleanup(); resolve(value); return;
        }
        if (char === '\x03') {
          stderr.write('\n'); cleanup(); reject(new Error('Interrupted')); return;
        }
        if (char === '\x7f' || char === '\b') {
          if (value) { value = value.slice(0, -1); if (echo) stderr.write('\b \x1b[K'); }
          continue;
        }
        if (char < ' ') continue;
        value += char;
        if (echo) stderr.write(char);
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

export async function answerAuthPrompt(channel, message, mode, host, jump, io = {}) {
  try {
    return await answerAuthPromptImpl(channel, message, mode, host, jump, io);
  } catch (error) {
    throw withErrorKind(error, 'auth');
  }
}

async function answerAuthPromptImpl(channel, message, mode, host, jump, io = {}) {
  const stdin = io.stdin ?? process.stdin;
  const stderr = io.stderr ?? process.stderr;
  const challenge = validateAuthPrompt(message);
  const hopIndex = challenge.hopIndex ?? 1;
  const jumpHop = challenge.hop === 'jump' ? jumpAtHop(jump, hopIndex) : undefined;
  const label = challenge.hop === 'jump'
    ? `jump host${hopIndex > 1 ? ` #${hopIndex}` : ''} ${jumpHop?.host ?? ''}:${jumpHop?.port ?? ''} (${host.name})`
    : host.name;
  if (mode !== undefined || !stdin.isTTY || !stderr.isTTY) {
    throw new Error(`Interactive SSH authentication is required by ${label}; use "edgessh connect" in a terminal or the web terminal`);
  }
  stderr.write(`\n${label} requires additional SSH authentication.\n`);
  if (challenge.name) stderr.write(`${safePromptText(challenge.name)}\n`);
  if (challenge.instruction) stderr.write(`${safePromptText(challenge.instruction)}\n`);
  const responses = [];
  for (const prompt of challenge.prompts) responses.push(await readPromptLine(prompt.text, prompt.echo, stdin, stderr));
  channel.send({ type: 'auth_response', id: challenge.id, responses });
}

export async function hostByName(client, selector) {
  const { hosts } = await client.request('/api/hosts');
  const exact = hosts.find(host => host.id === selector);
  const matches = exact ? [exact] : hosts.filter(host => host.name === selector);
  if (matches.length !== 1) throw usageError(matches.length ? 'Host name is ambiguous; use its ID' : `Host not found: ${selector}`);
  return matches[0];
}

const AGENT_SIGN_ALGORITHMS = new Set([...SUPPORTED_AGENT_KEY_TYPES, 'rsa-sha2-256', 'rsa-sha2-512']);
AGENT_SIGN_ALGORITHMS.delete('ssh-rsa');

function parseAgentSshString(buffer, offset, label, maxLength = 1024) {
  if (offset + 4 > buffer.length) throw new Error(`Invalid SSH agent signing ${label}`);
  const length = buffer.readUInt32BE(offset);
  if (length > maxLength || offset + 4 + length > buffer.length) throw new Error(`Invalid SSH agent signing ${label}`);
  return { value: buffer.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
}

function validateAgentSigningData(data, message, agentIdentity, username) {
  let offset = 0;
  const sessionId = parseAgentSshString(data, offset, 'session identifier', 64);
  if (sessionId.value.length < 32) throw new Error('Invalid SSH agent signing session identifier');
  offset = sessionId.next;
  if (data[offset] !== 50) throw new Error('Invalid SSH agent signing request packet');
  offset++;
  const user = parseAgentSshString(data, offset, 'username', 128); offset = user.next;
  if (user.value.toString('utf8') !== username) throw new Error('SSH agent signing username mismatch');
  const service = parseAgentSshString(data, offset, 'service', 64); offset = service.next;
  if (service.value.toString('ascii') !== 'ssh-connection') throw new Error('Invalid SSH agent signing service');
  const method = parseAgentSshString(data, offset, 'authentication method', 64); offset = method.next;
  if (method.value.toString('ascii') !== 'publickey') throw new Error('Invalid SSH agent signing method');
  if (data[offset] !== 1) throw new Error('Invalid SSH agent signing request flag');
  offset++;
  const algorithm = parseAgentSshString(data, offset, 'algorithm', 64); offset = algorithm.next;
  if (algorithm.value.toString('ascii') !== message.algorithm) throw new Error('SSH agent signing algorithm mismatch');
  const publicKey = parseAgentSshString(data, offset, 'public key', 16 * 1024); offset = publicKey.next;
  if (!publicKey.value.equals(agentIdentity.blob)) throw new Error('SSH agent signing public key mismatch');
  if (offset !== data.length) throw new Error('Invalid SSH agent signing request packet');
  if (agentIdentity.keyType === 'ssh-rsa') {
    if (message.algorithm !== 'rsa-sha2-256' && message.algorithm !== 'rsa-sha2-512') {
      throw new Error('SSH agent requires an RSA SHA-2 signature algorithm');
    }
  } else if (message.algorithm !== agentIdentity.keyType) {
    throw new Error('SSH agent signing algorithm does not match the selected key');
  }
}

async function answerAgentSign(channel, message, agentIdentity, username) {
  if (!agentIdentity) throw new Error('Unexpected SSH agent signature request');
  if (typeof message.id !== 'string' || message.id.length < 1 || message.id.length > 32) {
    throw new Error('Invalid SSH agent signature request identifier');
  }
  if (message.key !== agentIdentity.publicKey) throw new Error('SSH agent requested a different public key');
  if (typeof message.algorithm !== 'string' || !AGENT_SIGN_ALGORITHMS.has(message.algorithm)) {
    throw new Error('SSH agent requested an unsupported signature algorithm');
  }
  if (typeof message.data !== 'string' || message.data.length === 0 || message.data.length > 44 * 1024
    || message.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(message.data)) {
    throw new Error('Invalid SSH agent signing data');
  }
  const data = Buffer.from(message.data, 'base64');
  if (data.length === 0 || data.length > 32 * 1024) throw new Error('Invalid SSH agent signing data');
  validateAgentSigningData(data, message, agentIdentity, username);
  try {
    const signature = await agentIdentity.client.sign(agentIdentity.blob, data, agentSignFlags(message.algorithm));
    channel.send({ type: 'agent_sign_response', id: message.id, signature: signature.toString('base64') });
  } catch (error) {
    const reason = error instanceof Error ? error.message.slice(0, 512) : 'SSH agent signing failed';
    try { channel.send({ type: 'agent_sign_response', id: message.id, error: reason }); } catch { /* channel closing */ }
    throw error instanceof Error ? error : new Error(reason);
  }
}

export async function connect(client, host, options, mode, command, agentIdentity = null) {
  const key = `${client.origin}|${host.host}:${host.port}`;
  const config = await loadConfig();
  const pinned = options.fingerprint || config.knownHosts?.[key] || host.fingerprint || undefined;
  const jumpHops = [];
  for (let hop = host.jump, hopIndex = 1; hop; hop = hop.jump, hopIndex++) {
    const knownKey = `${client.origin}|jump${hopIndex > 1 ? hopIndex : ''}|${hop.host}:${hop.port}`;
    jumpHops.push({ hop, hopIndex, knownKey });
  }
  for (const entry of jumpHops) {
    const known = config.knownHosts?.[entry.knownKey];
    entry.pinned = (entry.hopIndex === 1 ? options['jump-fingerprint'] : undefined) || known || entry.hop.fingerprint || undefined;
  }
  // With --agent only the target uses the local agent; jump hops keep their saved credentials.
  const [credential, ...jumpCredentials] = await Promise.all([
    agentIdentity ? Promise.resolve(null) : client.request(`/api/hosts/${host.id}/credentials`, {}),
    ...jumpHops.map(entry => client.request(`/api/hosts/${host.id}/jump-credentials${entry.hopIndex > 1 ? `?hop=${entry.hopIndex - 1}` : ''}`, {})),
  ]);
  let wireJump;
  for (let index = jumpHops.length - 1; index >= 0; index--) {
    const { hop, pinned: hopPinned, credential: jumpCredential } = {
      ...jumpHops[index], credential: jumpCredentials[index],
    };
    wireJump = {
      host: hop.host, port: hop.port, username: hop.username, authMethod: hop.authMethod,
      ...jumpCredential, ...(hopPinned ? { expectedFingerprint: hopPinned } : {}),
      ...(hop.hostCaKey ? { hostCaKey: hop.hostCaKey } : {}),
      ...(wireJump ? { jump: wireJump } : {}),
    };
  }
  const ticket = await client.request('/api/session', { hostId: host.id });
  const channel = await client.open(`/api/ssh?session=${encodeURIComponent(ticket.sessionId)}&ticket=${encodeURIComponent(ticket.ticket)}`);
  channel.send({
    type: 'connect', host: host.host, port: host.port, username: host.username,
    ...(agentIdentity
      ? { authMethod: 'agent', agentPublicKey: agentIdentity.publicKey }
      : { authMethod: host.authMethod, ...credential }),
    cols: Math.max(10, Math.min(1000, process.stdout.columns || 120)), rows: Math.max(5, Math.min(1000, process.stdout.rows || 40)),
    term: host.termType || 'xterm-256color', expectedFingerprint: pinned,
    ...(host.hostCaKey ? { hostCaKey: host.hostCaKey } : {}),
    ...(wireJump ? { jump: wireJump } : {}),
    ...(mode ? { mode } : {}), ...(command ? { command } : {}),
    ...(mode === 'exec' && (options.stdin === true || options['stdin-file'] !== undefined) ? { stdin: true } : {}),
    timeoutMs: options.timeout * 1000,
  });
  const trust = async message => {
    if (message.type !== 'host_key') return;
    const isJump = message.hop === 'jump';
    const hopIndex = message.hopIndex ?? 1;
    const jumpEntry = isJump ? jumpHops.find(entry => entry.hopIndex === hopIndex) : undefined;
    const expected = isJump ? jumpEntry?.pinned : pinned;
    const label = isJump
      ? `跳板机${hopIndex > 1 ? ` #${hopIndex}` : ''} ${jumpEntry?.hop.host ?? ''}:${jumpEntry?.hop.port ?? ''} (${host.name})`
      : host.name;
    const knownKey = isJump ? jumpEntry?.knownKey : key;
    const verifiedByCertificate = message.verifiedBy === 'certificate';
    if (expected && message.fingerprint !== expected || message.expectedFingerprint && message.expectedFingerprint !== message.fingerprint) {
      throw cliError('auth', `Host key changed for ${label}: ${message.fingerprint}`);
    }
    if (!expected && !options['accept-new'] && !verifiedByCertificate) {
      const guidance = isJump
        ? (hopIndex === 1
          ? 'Verify it and pass --jump-fingerprint <SHA256:...>, or explicitly use --accept-new'
          : 'Verify it and save its fingerprint in the host configuration, or explicitly use --accept-new')
        : 'Verify it and pass --fingerprint <SHA256:...>, or explicitly use --accept-new';
      throw cliError('auth', `Unknown host key for ${label}: ${message.fingerprint}. ${guidance}`);
    }
    if (!message.trusted) channel.send({ type: 'host_key_decision', accept: true, fingerprint: message.fingerprint });
    // CA-verified first connections are not pinned automatically: renewing a host
    // certificate with a new host key must not conflict with a stale pin.
    if (verifiedByCertificate && !expected) return;
    if (!knownKey) return;
    // Never store SSH passwords, keys or login tokens in this config.
    const current = await loadConfig();
    current.knownHosts = { ...current.knownHosts, [knownKey]: message.fingerprint };
    await saveConfig(current);
  };
  await channel.until('ready', async message => {
    if (message.type === 'agent_sign') {
      try { await answerAgentSign(channel, message, agentIdentity, host.username); }
      catch (error) { throw withErrorKind(error, 'auth'); }
      return;
    }
    if (message.type === 'auth_prompt') { await answerAuthPrompt(channel, message, mode, host, host.jump); return; }
    await trust(message);
  });
  return channel;
}
const EXEC_STDIN_LIMIT = 16 * 1024 * 1024;
const EXEC_STDIN_CHUNK = 64 * 1024;
const EXEC_STDIN_WINDOW = 512 * 1024;

function waitForReadable(stream, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off('readable', onReady);
      stream.off('end', onReady);
      stream.off('close', onReady);
      stream.off('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onReady = () => { cleanup(); resolve(); };
    const onError = error => { cleanup(); reject(error); };
    const onAbort = () => { cleanup(); resolve(); };
    stream.once('readable', onReady);
    stream.once('end', onReady);
    stream.once('close', onReady);
    stream.once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted || stream.readableLength > 0 || stream.readableEnded || stream.destroyed) onReady();
  });
}

async function* readInputStream(stream, signal) {
  let failure = null;
  const onError = error => { failure = error; };
  stream.on('error', onError);
  try {
    for (;;) {
      if (failure) throw failure;
      if (signal.aborted) return;
      let chunk;
      while ((chunk = stream.read()) !== null) {
        if (signal.aborted) return;
        yield chunk;
      }
      if (failure) throw failure;
      if (stream.readableEnded || stream.destroyed) return;
      await waitForReadable(stream, signal);
    }
  } finally {
    stream.off('error', onError);
    stream.pause();
  }
}

class ExecInputFlow {
  constructor() {
    this.sent = 0;
    this.acked = 0;
    this.waiters = new Set();
  }
  acknowledge(bytes) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes <= this.acked) return;
    this.acked = bytes;
    for (const wake of [...this.waiters]) wake();
  }
  async waitForWindow(signal) {
    while (this.sent - this.acked >= EXEC_STDIN_WINDOW) {
      if (signal.aborted) throw signal.reason || new Error('Interrupted');
      await new Promise((resolve, reject) => {
        const abort = () => { cleanup(); reject(signal.reason || new Error('Interrupted')); };
        const wake = () => { cleanup(); resolve(); };
        const cleanup = () => {
          this.waiters.delete(wake);
          signal.removeEventListener('abort', abort);
        };
        this.waiters.add(wake);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
    }
  }
}

async function sendExecInput(channel, options, flow, signal, stdin) {
  let stream = stdin;
  let owned = false;
  if (options['stdin-file'] !== undefined) {
    stream = createReadStream(options['stdin-file']);
    owned = true;
  }
  let total = 0;
  try {
    for await (const raw of readInputStream(stream, signal)) {
      if (signal.aborted) return;
      const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      let offset = 0;
      while (offset < data.length) {
        if (signal.aborted) return;
        const remaining = EXEC_STDIN_LIMIT - total;
        if (remaining <= 0) throw usageError('Standard input exceeds 16 MiB limit');
        const end = Math.min(data.length, offset + Math.min(EXEC_STDIN_CHUNK, remaining));
        const chunk = data.subarray(offset, end);
        await flow.waitForWindow(signal);
        if (signal.aborted) return;
        channel.send(chunk);
        flow.sent += chunk.length;
        total += chunk.length;
        offset = end;
      }
    }
    if (signal.aborted) return;
    channel.send({ type: 'exec_eof' });
  } catch (error) {
    if (!signal.aborted && !hasErrorKind(error)) throw withErrorKind(error, 'usage');
    throw error;
  } finally {
    if (owned) stream.destroy();
    else { stream.pause(); stream.unref?.(); }
  }
}

export async function execute(channel, options, io = {}) {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  let size = 0;
  const stdoutChunks = [], stderrChunks = [];
  const wantsInput = options.stdin === true || options['stdin-file'] !== undefined;
  const flow = wantsInput ? new ExecInputFlow() : null;
  const stopInput = new AbortController();
  let finished = false;
  let sender = null;
  if (wantsInput) {
    sender = sendExecInput(channel, options, flow, stopInput.signal, stdin).catch(error => {
      if (finished || stopInput.signal.aborted) return;
      const failure = error instanceof Error ? error : new Error(String(error));
      channel.fail(failure);
      channel.close();
    });
  }
  let result;
  try {
    result = await channel.until('exec_result', async message => {
      if (message.type === 'exec_input_ack') { flow?.acknowledge(message.bytes); return; }
      if (message.type !== 'exec_output') return;
      const bytes = Buffer.from(message.data, 'base64');
      size += bytes.length;
      if (size > options['max-output']) throw cliError('remote', 'Command output limit exceeded; narrow the command or increase --max-output');
      if (options.json) (message.stream === 'stderr' ? stderrChunks : stdoutChunks).push(bytes);
      else {
        const target = message.stream === 'stderr' ? stderr : stdout;
        if (!target.write(bytes)) await once(target, 'drain');
      }
    });
    finished = true;
  } finally {
    stopInput.abort();
    await sender;
  }
  // Missing SSH exit-status must not be reported as success.
  const exitCode = result.exitCode === null || result.signal ? 255 : result.exitCode;
  if (options.json) stdout.write(`${JSON.stringify({ stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: Buffer.concat(stderrChunks).toString('utf8'), exitCode, signal: result.signal })}\n`);
  return Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? exitCode : 255;
}
export async function terminal(channel) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw usageError('connect requires a terminal; agents should use exec');
  const raw = process.stdin.isRaw;
  process.stderr.write('Connected. Press Ctrl+] to disconnect.\n');
  let finished = false;
  const input = data => {
    if (data.includes(0x1d)) { finished = true; channel.close(); return; }
    for (let offset = 0; offset < data.length; offset += 64 * 1024) channel.send(data.subarray(offset, offset + 64 * 1024));
  };
  const resize = () => channel.send({ type: 'resize', cols: Math.max(10, Math.min(1000, process.stdout.columns || 120)), rows: Math.max(5, Math.min(1000, process.stdout.rows || 40)) });
  const end = () => { finished = true; channel.close(); };
  try {
    process.stdin.setRawMode(true);
    process.stdin.on('data', input); process.stdin.once('end', end); process.stdout.on('resize', resize); process.stdin.resume();
    for (;;) {
      const message = await channel.next();
      if (Buffer.isBuffer(message)) { if (!process.stdout.write(message)) await once(process.stdout, 'drain'); }
      else if (message.type === 'error' || message.type === 'sftp_error') throw messageError(message);
      else if (message.type === 'status' && message.event === 'session_ended') return 0;
    }
  } catch (error) { if (!finished) throw error; return 0; }
  finally {
    process.stdin.off('data', input); process.stdin.off('end', end); process.stdout.off('resize', resize);
    process.stdin.setRawMode(raw); process.stdin.pause();
  }
}
export async function sftp(client, main) {
  const attachment = await main.until('sftp_attach');
  const channel = await client.open(attachment.url);
  channel.send({ type: 'sftp_init' });
  await channel.until('sftp_ready');
  return channel;
}
const DOWNLOAD_LIMIT = 64 * 1024 * 1024;
const UPLOAD_LIMIT = 2 * 1024 * 1024 * 1024;
const TRANSFER_CHUNK_SIZE = 64 * 1024;
const TRANSFER_RETRY_DELAYS = [500, 1000, 2000, 4000];
function isRetryableTransferError(error) {
  return Boolean(error) && error.retryable === true;
}

function waitForRetry(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason || new Error('Interrupted'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal.reason || new Error('Interrupted'));
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function closeTransferHandle(handle) {
  if (!handle) return;
  try {
    if (typeof handle.close === 'function') handle.close();
    else if (typeof handle.channel?.close === 'function') handle.channel.close();
  } catch { /* best-effort cleanup */ }
}

/**
 * 一条可恢复的单文件 SFTP 传输会话。
 * 只有传输/连接类错误才重试，重试前关闭旧通道并由 openChannel 重新建连。
 * 服务端明确拒绝（权限、冲突、大小超限）不重试。
 */
class TransferSession {
  constructor(openChannel, options = {}) {
    this.openChannel = openChannel;
    this.options = options;
    this.retries = Number.isInteger(options.retries) && options.retries >= 0 ? options.retries : 3;
    this.handle = null;
  }

  close() {
    closeTransferHandle(this.handle);
    this.handle = null;
  }

  async channel(attempt = 0) {
    if (!this.handle) this.handle = await this.openChannel(attempt);
    return this.handle.channel ?? this.handle;
  }

  async run(attemptTransfer, onRetry = this.options.onRetry) {
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        return await attemptTransfer(await this.channel(attempt), attempt);
      } catch (error) {
        lastError = error;
        this.close();
        if (!isRetryableTransferError(error) || attempt >= this.retries) throw error;
        onRetry?.(attempt + 1, this.retries, error);
        const delay = TRANSFER_RETRY_DELAYS[Math.min(attempt, TRANSFER_RETRY_DELAYS.length - 1)];
        await waitForRetry(delay, this.options.signal);
      }
    }
    throw lastError;
  }
}

async function downloadOverChannel(channel, file, remote, state) {
  channel.send({
    type: 'sftp_download', requestId: 'cli', path: remote, offset: state.loaded,
    ...(state.expected === undefined ? {} : { expectedSize: state.expected }),
    ...(state.mtime === undefined ? {} : { expectedMtime: state.mtime }),
  });
  const result = await channel.until('sftp_download_done', async message => {
    if (message.type === 'sftp_download_start') {
      if (Number.isSafeInteger(message.size)) {
        if (state.expected !== undefined && state.expected !== message.size) throw new Error('Remote file size changed during download');
        state.expected = message.size;
      }
      if (Number.isSafeInteger(message.mtime)) {
        if (state.mtime !== undefined && state.mtime !== message.mtime) throw new Error('Remote file changed during download');
        state.mtime = message.mtime;
      }
      if (message.permissions !== undefined) {
        if (!Number.isSafeInteger(message.permissions) || message.permissions < 0 || message.permissions > 0o777) {
          throw new Error('Invalid remote file permissions');
        }
        if (state.permissions !== undefined && state.permissions !== message.permissions) {
          throw new Error('Remote file permissions changed during download');
        }
        state.permissions = message.permissions;
      }
      if (state.expected !== undefined && state.loaded > state.expected) throw new Error('Download resume offset exceeds file size');
      return;
    }
    if (!Buffer.isBuffer(message)) return;
    if (state.loaded + message.length > DOWNLOAD_LIMIT) throw new Error('File exceeds 64 MiB');
    let offset = 0;
    while (offset < message.length) {
      const written = await file.write(message, offset, message.length - offset, state.loaded + offset);
      if (!written.bytesWritten) throw new Error('Unable to write download');
      offset += written.bytesWritten;
    }
    state.loaded += message.length;
  });
  if (typeof result.size !== 'number') throw new Error('Incomplete download');
  if (state.loaded !== result.size || state.expected !== undefined && state.loaded !== state.expected) throw new Error('Incomplete download');
  return { size: state.loaded };
}

async function inspectLocalPath(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function assertLocalDownloadDestination(local, force) {
  const existing = await inspectLocalPath(local);
  if (!existing) return;
  if (!force) throw new Error('Local destination already exists; use --force to overwrite');
  if (existing.isDirectory()) throw new Error('Local destination is a directory; get only writes a single file');
  if (!existing.isFile() && !existing.isSymbolicLink()) {
    throw new Error('Local destination is not a regular file; get only writes a single file');
  }
}

/**
 * 落位前设置本地权限：覆盖已有普通文件时保留其权限（含特殊位）；
 * 新文件（或 force 替换符号链接）使用远端普通权限位按本机 umask 裁剪；
 * 旧服务端未返回权限时沿用临时文件的 0600 私密默认。
 */
async function finalizeLocalDownload(temporary, local, force, state) {
  const existing = await inspectLocalPath(local);
  let mode;
  if (existing) {
    if (!force) throw new Error('Local destination already exists; use --force to overwrite');
    if (existing.isDirectory()) throw new Error('Local destination is a directory; get only writes a single file');
    if (existing.isFile()) mode = existing.mode & 0o7777;
    else if (!existing.isSymbolicLink()) {
      throw new Error('Local destination is not a regular file; get only writes a single file');
    }
  }
  if (mode === undefined && state.permissions !== undefined) {
    const umask = typeof process.umask === 'function' ? process.umask() : 0;
    mode = state.permissions & ~umask & 0o777;
  }
  if (mode !== undefined) {
    try {
      await chmod(temporary, mode);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Unable to apply local file permissions: ${message}`);
    }
  }
  if (force) await rename(temporary, local);
  else {
    try {
      await link(temporary, local);
    } catch (error) {
      if (error?.code === 'EEXIST') throw new Error('Local destination already exists; use --force to overwrite');
      throw error;
    }
    await rm(temporary);
  }
}

export async function download(channel, remote, local, force) {
  await assertLocalDownloadDestination(local, force);
  const temporary = `${local}.${randomUUID()}.part`;
  let file;
  try {
    // Keep the destination intact until the entire transfer succeeds.
    file = await open(temporary, 'wx', 0o600);
    const state = { loaded: 0, expected: undefined, mtime: undefined, permissions: undefined };
    const { size } = await downloadOverChannel(channel, file, remote, state);
    await file.close(); file = null;
    await finalizeLocalDownload(temporary, local, force, state);
    return { path: local, size };
  } finally { await file?.close(); await rm(temporary, { force: true }); }
}

async function downloadFileWithSession(session, remote, local, force, onRetry) {
  await assertLocalDownloadDestination(local, force);
  const temporary = `${local}.${randomUUID()}.part`;
  let file;
  const state = { loaded: 0, expected: undefined, mtime: undefined, permissions: undefined };
  try {
    // Keep the destination intact until the entire transfer succeeds.
    file = await open(temporary, 'wx', 0o600);
    const { size } = await session.run(channel => downloadOverChannel(channel, file, remote, state), onRetry);
    await file.close(); file = null;
    await finalizeLocalDownload(temporary, local, force, state);
    return { size };
  } finally { await file?.close(); await rm(temporary, { force: true }); }
}

export async function downloadResumable(openChannel, remote, local, force, options = {}) {
  const session = new TransferSession(openChannel, options);
  try {
    const { size } = await downloadFileWithSession(session, remote, local, force, options.onRetry);
    return { path: local, size };
  } finally { session.close(); }
}

function stdoutWriteError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`Unable to write download to stdout: ${message}`);
}

function createStdoutSink(stream) {
  let failure = null;
  const onError = error => { failure ||= error; };
  stream.on('error', onError);
  return {
    async write(buffer, offset, length) {
      if (failure) throw stdoutWriteError(failure);
      const chunk = buffer.subarray(offset, offset + length);
      try {
        await new Promise((resolve, reject) => {
          let settled = false;
          const finish = error => {
            if (settled) return;
            settled = true;
            cleanup();
            if (error) reject(error); else resolve();
          };
          const onStreamError = error => finish(error);
          const onClose = () => finish(new Error('stdout closed before download completed'));
          const cleanup = () => {
            stream.off('error', onStreamError);
            stream.off('close', onClose);
          };
          stream.once('error', onStreamError);
          stream.once('close', onClose);
          try { stream.write(chunk, finish); } catch (error) { finish(error); }
        });
      } catch (error) {
        throw stdoutWriteError(error);
      }
      if (failure) throw stdoutWriteError(failure);
      return { bytesWritten: length };
    },
    close() { stream.off('error', onError); },
  };
}

export async function downloadToStdoutResumable(openChannel, remote, options = {}, io = {}) {
  const sink = createStdoutSink(io.stdout ?? process.stdout);
  const session = new TransferSession(openChannel, options);
  const state = { loaded: 0, expected: undefined, mtime: undefined, permissions: undefined };
  try {
    const { size } = await session.run(channel => downloadOverChannel(channel, sink, remote, state), options.onRetry);
    return { path: '-', size };
  } finally {
    session.close();
    sink.close();
  }
}

async function uploadOverChannel(channel, file, localSize, remote, force, uploadId, resume, permissions) {
  channel.send({
    type: 'sftp_upload_start', requestId: 'cli', path: remote, size: localSize, overwrite: force,
    uploadId, ...(resume ? { resume: true } : {}),
    ...(permissions === undefined ? {} : { permissions }),
  });
  const ready = await channel.until('sftp_upload_ready');
  const offset = Number.isSafeInteger(ready.offset) && ready.offset >= 0 ? ready.offset : 0;
  if (offset > localSize) throw new Error('Remote partial file is larger than the local file');
  // 旧服务端仍逐块发送；新服务端协商 8 块窗口，内存不随文件大小增长。
  const window = ready.maxInFlightChunks === 8 ? 8 : 1;
  const pending = [];
  let sent = offset, acknowledged = offset;
  while (acknowledged < localSize) {
    while (sent < localSize && pending.length < window) {
      const length = Math.min(TRANSFER_CHUNK_SIZE, localSize - sent);
      // ws.send 可能尚未写完，不能复用并改写上一块的缓冲区。
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await file.read(buffer, 0, length, sent);
      if (bytesRead !== length) throw new Error('Local file changed during upload');
      sent += bytesRead;
      pending.push(sent);
      channel.send(buffer.subarray(0, bytesRead));
    }
    const progress = await channel.until('sftp_upload_progress');
    if (progress.loaded !== pending.shift()) throw new Error('Upload acknowledgement mismatch');
    acknowledged = progress.loaded;
  }
  channel.send({ type: 'sftp_upload_end', requestId: 'cli' });
  return await channel.until('sftp_upload_complete');
}

async function assertLocalUploadFile(localPath) {
  const info = await stat(localPath);
  if (info.isDirectory()) throw new Error('Local path is a directory; only single-file upload is supported');
  if (!info.isFile()) throw new Error('Local path is not a regular file; only single-file upload is supported');
}

function sourcePermissions(stats) {
  return Number.isSafeInteger(stats.mode) ? stats.mode & 0o777 : undefined;
}

export async function upload(channel, local, remote, force) {
  await assertLocalUploadFile(local);
  const file = await open(local, 'r');
  try {
    const stats = await file.stat();
    const { size } = stats;
    if (!Number.isSafeInteger(size) || size > UPLOAD_LIMIT) throw new Error('File exceeds 2 GiB');
    return await uploadOverChannel(channel, file, size, remote, force, randomUUID().replaceAll('-', ''), false, sourcePermissions(stats));
  } finally { await file.close(); }
}

async function uploadFileWithSession(session, localPath, remotePath, force, onRetry) {
  const file = await open(localPath, 'r');
  try {
    const stats = await file.stat();
    const size = stats.size;
    if (!Number.isSafeInteger(size) || size > UPLOAD_LIMIT) throw new Error('File exceeds 2 GiB');
    const uploadId = randomUUID().replaceAll('-', '');
    const permissions = sourcePermissions(stats);
    return await session.run(
      (channel, attempt) => uploadOverChannel(channel, file, size, remotePath, force, uploadId, attempt > 0, permissions),
      onRetry,
    );
  } finally { await file.close(); }
}

export async function uploadResumable(openChannel, local, remote, force, options = {}) {
  await assertLocalUploadFile(local);
  const session = new TransferSession(openChannel, options);
  try {
    return await uploadFileWithSession(session, local, remote, force, options.onRetry);
  } finally { session.close(); }
}
