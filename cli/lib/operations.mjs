import { lstat, mkdir, open, readdir, rename, rm, link, rmdir, utimes } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve as resolvePath, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { loadConfig, saveConfig } from './config.mjs';
import { agentSignFlags, SUPPORTED_AGENT_KEY_TYPES } from './agent.mjs';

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
  if (matches.length !== 1) throw new Error(matches.length ? 'Host name is ambiguous; use its ID' : `Host not found: ${selector}`);
  return matches[0];
}

export function parseModeSpec(value) {
  if (typeof value !== 'string' || !/^[0-7]{1,4}$/.test(value)) {
    throw new Error('Invalid mode; use 1-4 octal digits (0-7777)');
  }
  const mode = Number.parseInt(value, 8);
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) throw new Error('Invalid mode; use 1-4 octal digits (0-7777)');
  return mode;
}

export function parseOwnershipSpec(value) {
  if (typeof value !== 'string') throw new Error('Invalid ownership; use uid, uid:gid or :gid');
  const parts = value.split(':');
  if (parts.length > 2) throw new Error('Invalid ownership; use uid, uid:gid or :gid');
  const parseId = (part, label) => {
    if (!/^\d{1,10}$/.test(part)) throw new Error(`Invalid ${label}; expected a numeric ID`);
    const id = Number(part);
    if (!Number.isSafeInteger(id) || id < 0 || id > 0xffffffff) throw new Error(`Invalid ${label}; expected 0..4294967295`);
    return id;
  };
  let uid;
  let gid;
  if (parts.length === 1) {
    if (parts[0] === '') throw new Error('Invalid ownership; use uid, uid:gid or :gid');
    uid = parseId(parts[0], 'uid');
  } else {
    if (parts[0] !== '') uid = parseId(parts[0], 'uid');
    if (parts[1] !== '') gid = parseId(parts[1], 'gid');
    if (uid === undefined && gid === undefined) throw new Error('Invalid ownership; use uid, uid:gid or :gid');
  }
  return { uid, gid };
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
  const ticket = await client.request('/api/session', {});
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
    ...(mode ? { mode } : {}), ...(command ? { command } : {}), timeoutMs: options.timeout * 1000,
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
      throw new Error(`Host key changed for ${label}: ${message.fingerprint}`);
    }
    if (!expected && !options['accept-new'] && !verifiedByCertificate) {
      const guidance = isJump
        ? (hopIndex === 1
          ? 'Verify it and pass --jump-fingerprint <SHA256:...>, or explicitly use --accept-new'
          : 'Verify it and save its fingerprint in the host configuration, or explicitly use --accept-new')
        : 'Verify it and pass --fingerprint <SHA256:...>, or explicitly use --accept-new';
      throw new Error(`Unknown host key for ${label}: ${message.fingerprint}. ${guidance}`);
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
    if (message.type === 'agent_sign') { await answerAgentSign(channel, message, agentIdentity, host.username); return; }
    if (message.type === 'auth_prompt') { await answerAuthPrompt(channel, message, mode, host, host.jump); return; }
    await trust(message);
  });
  return channel;
}
export async function execute(channel, options) {
  let size = 0;
  const stdout = [], stderr = [];
  const result = await channel.until('exec_result', async message => {
    if (message.type !== 'exec_output') return;
    const bytes = Buffer.from(message.data, 'base64');
    size += bytes.length;
    if (size > options['max-output']) throw new Error('Command output limit exceeded; narrow the command or increase --max-output');
    if (options.json) (message.stream === 'stderr' ? stderr : stdout).push(bytes);
    else {
      const target = message.stream === 'stderr' ? process.stderr : process.stdout;
      if (!target.write(bytes)) await once(target, 'drain');
    }
  });
  // Missing SSH exit-status must not be reported as success.
  const exitCode = result.exitCode === null || result.signal ? 255 : result.exitCode;
  if (options.json) process.stdout.write(`${JSON.stringify({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), exitCode, signal: result.signal })}\n`);
  return Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? exitCode : 255;
}
export async function terminal(channel) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('connect requires a terminal; agents should use exec');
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
      else if (message.type === 'error') throw new Error(message.message);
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
const MAX_TEXT_READ_SIZE = 2 * 1024 * 1024;
const TEXT_READ_REQUEST_ID = 'cli';

/** 读取远端 UTF-8 文本：复用在线编辑器的 sftp_read_text 通道，上限 2 MiB，不落本地临时文件。 */
export async function readTextRemote(channel, path) {
  const chunks = [];
  let total = 0;
  let started = false;
  channel.send({ type: 'sftp_read_text', requestId: TEXT_READ_REQUEST_ID, path });
  for (;;) {
    const message = await channel.next();
    if (Buffer.isBuffer(message)) {
      if (!started) throw new Error('Unexpected file data before text read started');
      total += message.length;
      if (total > MAX_TEXT_READ_SIZE) throw new Error('File exceeds the 2 MiB text read limit; use get to download it');
      chunks.push(message);
      continue;
    }
    if (message.type === 'error' || message.type === 'sftp_error') {
      const error = new Error(message.message || 'EdgeSSH operation failed');
      if (message.type === 'sftp_error') {
        for (const field of ['code', 'reason', 'conflict', 'operation', 'requestId']) {
          if (message[field] !== undefined) error[field] = message[field];
        }
      }
      throw error;
    }
    if (message.type === 'sftp_read_text_start') {
      if (message.requestId !== undefined && message.requestId !== TEXT_READ_REQUEST_ID) continue;
      started = true;
      continue;
    }
    if (message.type === 'sftp_read_text_result') {
      if (message.requestId !== undefined && message.requestId !== TEXT_READ_REQUEST_ID) continue;
      const bytes = Buffer.concat(chunks, total);
      const reported = message.size;
      if (typeof reported === 'number' && reported !== total) {
        throw new Error(`Remote text size changed while reading (${total} of ${reported} bytes)`);
      }
      let content;
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new Error('File is not valid UTF-8 text; use get to download it');
      }
      return { path: message.path ?? path, content, size: total, mtime: message.mtime ?? null, bytes };
    }
    throw new Error('Unexpected response while reading remote text file');
  }
}
const DOWNLOAD_LIMIT = 64 * 1024 * 1024;
const UPLOAD_LIMIT = 2 * 1024 * 1024 * 1024;
const TRANSFER_CHUNK_SIZE = 64 * 1024;
const TRANSFER_RETRY_DELAYS = [500, 1000, 2000, 4000];
const MAX_RECURSIVE_ENTRIES = 10_000;
const MAX_RECURSIVE_DEPTH = 64;
const MAX_RECURSIVE_UPLOAD_SIZE = UPLOAD_LIMIT;
const MAX_RECURSIVE_DOWNLOAD_SIZE = DOWNLOAD_LIMIT;
let recursiveRequestSequence = 0;

function nextRecursiveRequestId() {
  recursiveRequestSequence++;
  return `cli-r${recursiveRequestSequence}`;
}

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
 * 一条可恢复的 SFTP 传输会话。正常完成一个文件后保留通道供后续文件复用；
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

export async function download(channel, remote, local, force) {
  const temporary = `${local}.${randomUUID()}.part`;
  let file;
  try {
    // Keep the destination intact until the entire transfer succeeds.
    file = await open(temporary, 'wx', 0o600);
    const state = { loaded: 0, expected: undefined, mtime: undefined };
    const { size } = await downloadOverChannel(channel, file, remote, state);
    await file.close(); file = null;
    if (force) await rename(temporary, local);
    else { await link(temporary, local); await rm(temporary); }
    return { path: local, size };
  } finally { await file?.close(); await rm(temporary, { force: true }); }
}

function labeledRetry(options, label) {
  if (!options.onRetry) return undefined;
  return (attempt, retries, error) => {
    const wrapped = new Error(`${label}: ${error.message}`);
    wrapped.stack = error.stack;
    options.onRetry(attempt, retries, wrapped);
  };
}

function validateRemotePath(path, message = 'Invalid remote path') {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0') || Buffer.byteLength(path) > 4096) {
    throw new Error(message);
  }
  return path;
}

function normalizeRemoteBase(path) {
  validateRemotePath(path);
  const trimmed = path.replace(/\/+$/, '');
  return trimmed || (path.startsWith('/') ? '/' : '.');
}

function validateRemoteEntryName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 1024 || Buffer.byteLength(name) > 1024
    || name === '.' || name === '..' || /[\/\\\x00-\x1f\x7f]/.test(name)
    || (process.platform === 'win32' && name.includes(':'))) {
    throw new Error('Invalid remote entry name');
  }
  return name;
}

function joinRemotePath(base, name) {
  validateRemoteEntryName(name);
  return base.endsWith('/') ? `${base}${name}` : `${base}/${name}`;
}

function joinRemoteRelative(base, rel) {
  const parts = rel.split('/');
  for (const part of parts) validateRemoteEntryName(part);
  return base.endsWith('/') ? `${base}${rel}` : `${base}/${rel}`;
}

export function compileFindNameFilter(pattern) {
  if (pattern === undefined) return null;
  if (typeof pattern !== 'string' || pattern.length === 0 || Buffer.byteLength(pattern) > 128 || pattern.includes('\0')) {
    throw new Error('Invalid find name pattern');
  }
  let expression = '^';
  for (const char of pattern) {
    if (char === '*') expression += '.*';
    else if (char === '?') expression += '.';
    else expression += char.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }
  expression += '$';
  const regex = new RegExp(expression);
  return (name) => regex.test(name);
}

function parseRemoteMtime(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff) return value;
  if (typeof value === 'string' && /^\d+$/.test(value) && value.length <= 10) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed <= 0xffffffff) return parsed;
  }
  return null;
}

function parseRemoteFileSize(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    if (value.length > 10) throw new Error('File exceeds 64 MiB download limit');
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new Error('Invalid remote file size');
}

function localPathFor(rootPath, rel) {
  const segments = rel.split('/');
  for (const segment of segments) validateRemoteEntryName(segment);
  const target = resolvePath(rootPath, ...segments);
  const prefix = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`;
  if (target !== rootPath && !target.startsWith(prefix)) throw new Error('Remote entry escapes the local destination');
  return target;
}

async function downloadFileWithSession(session, remote, local, force, onRetry) {
  const temporary = `${local}.${randomUUID()}.part`;
  let file;
  const state = { loaded: 0, expected: undefined, mtime: undefined };
  try {
    // Keep the destination intact until the entire transfer succeeds.
    file = await open(temporary, 'wx', 0o600);
    const { size } = await session.run(channel => downloadOverChannel(channel, file, remote, state), onRetry);
    await file.close(); file = null;
    if (force) await rename(temporary, local);
    else { await link(temporary, local); await rm(temporary); }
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

async function uploadOverChannel(channel, file, localSize, remote, force, uploadId, resume) {
  channel.send({
    type: 'sftp_upload_start', requestId: 'cli', path: remote, size: localSize, overwrite: force,
    uploadId, ...(resume ? { resume: true } : {}),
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

export async function upload(channel, local, remote, force) {
  const file = await open(local, 'r');
  try {
    const { size } = await file.stat();
    if (!Number.isSafeInteger(size) || size > UPLOAD_LIMIT) throw new Error('File exceeds 2 GiB');
    return await uploadOverChannel(channel, file, size, remote, force, randomUUID().replaceAll('-', ''), false);
  } finally { await file.close(); }
}

async function uploadFileWithSession(session, localPath, remotePath, force, onRetry) {
  const info = await lstat(localPath);
  if (info.isDirectory()) throw new Error('Use --recursive to upload a directory');
  const file = await open(localPath, 'r');
  try {
    const stats = await file.stat();
    const size = stats.size;
    if (!Number.isSafeInteger(size) || size > UPLOAD_LIMIT) throw new Error('File exceeds 2 GiB');
    const uploadId = randomUUID().replaceAll('-', '');
    return await session.run(
      (channel, attempt) => uploadOverChannel(channel, file, size, remotePath, force, uploadId, attempt > 0),
      onRetry,
    );
  } finally { await file.close(); }
}

export async function uploadResumable(openChannel, local, remote, force, options = {}) {
  const info = await lstat(local);
  if (info.isDirectory()) throw new Error('Use --recursive to upload a directory');
  const session = new TransferSession(openChannel, options);
  try {
    return await uploadFileWithSession(session, local, remote, force, options.onRetry);
  } finally { session.close(); }
}

async function listRemote(session, path, options) {
  const requestId = nextRecursiveRequestId();
  return session.run(async channel => {
    channel.send({ type: 'sftp_list', requestId, path });
    return await channel.until('sftp_list_result', undefined, message => message.requestId === requestId);
  }, labeledRetry(options, path));
}

async function mkdirpRemote(session, path, options) {
  const requestId = nextRecursiveRequestId();
  return session.run(async channel => {
    channel.send({ type: 'sftp_mkdirp', requestId, path });
    return await channel.until('sftp_mkdirp_result', undefined, message => message.requestId === requestId);
  }, labeledRetry(options, path));
}

async function walkLocalDirectory(localRoot, options = {}) {
  const rootPath = resolvePath(localRoot);
  const purpose = options.purpose ?? 'upload';
  let rootInfo;
  try {
    rootInfo = await lstat(rootPath);
  } catch (error) {
    if (options.allowMissing === true && error?.code === 'ENOENT') {
      return { files: [], directories: [], skipped: 0, size: 0, rootMissing: true, skippedPaths: new Set() };
    }
    throw error;
  }
  if (!rootInfo.isDirectory()) throw new Error(`Recursive ${purpose} requires a local directory`);
  const files = [];
  const directories = [];
  const skippedPaths = new Set();
  let skipped = 0;
  let entries = 0;
  let totalSize = 0;
  const queue = [{ abs: rootPath, rel: '', depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift();
    const children = await readdir(current.abs, { withFileTypes: true });
    children.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const child of children) {
      const name = validateRemoteEntryName(child.name);
      entries++;
      if (entries > MAX_RECURSIVE_ENTRIES) {
        throw new Error(`Directory contains more than ${MAX_RECURSIVE_ENTRIES} entries; refusing recursive upload`);
      }
      const rel = current.rel ? `${current.rel}/${name}` : name;
      const abs = resolvePath(current.abs, name);
      const info = await lstat(abs);
      if (info.isSymbolicLink()) { skipped++; skippedPaths.add(rel); continue; }
      if (info.isDirectory()) {
        if (current.depth + 1 > MAX_RECURSIVE_DEPTH) throw new Error('Directory tree is too deep for recursive upload');
        directories.push({ rel, depth: current.depth + 1, mtimeMs: info.mtimeMs });
        queue.push({ abs, rel, depth: current.depth + 1 });
      } else if (info.isFile()) {
        if (!Number.isSafeInteger(info.size) || info.size > UPLOAD_LIMIT) throw new Error(`File exceeds 2 GiB: ${rel}`);
        totalSize += info.size;
        if (totalSize > MAX_RECURSIVE_UPLOAD_SIZE) throw new Error('Directory upload exceeds the 2 GiB limit');
        files.push({ rel, localPath: abs, size: info.size, mtimeMs: info.mtimeMs });
      } else {
        skipped++;
        skippedPaths.add(rel);
      }
    }
  }
  return { files, directories, skipped, size: totalSize, rootMissing: false, skippedPaths };
}

async function walkRemoteDirectory(session, root, options, limits = {}) {
  const files = [];
  const directories = [];
  const skippedPaths = new Set();
  let skipped = 0;
  let entries = 0;
  let totalSize = 0;
  const enforceDownloadLimit = limits.enforceDownloadSizeLimit !== false;
  const queue = [{ remotePath: root, rel: '', depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift();
    let listing;
    try {
      listing = await listRemote(session, current.remotePath, options);
    } catch (error) {
      if (current.rel === '' && limits.allowMissingRoot === true && error?.code === 2) {
        return { files: [], directories: [], skipped: 0, size: 0, rootMissing: true, skippedPaths: new Set() };
      }
      throw error;
    }
    if (!listing || typeof listing !== 'object' || !Array.isArray(listing.entries)) {
      throw new Error('Invalid remote directory listing');
    }
    if (listing.isTruncated === true) {
      throw new Error('Remote directory listing is truncated; refusing recursive download');
    }
    const resolvedBase = validateRemotePath(listing.path ?? current.remotePath, 'Invalid remote directory path');
    for (const entry of listing.entries) {
      if (!entry || typeof entry !== 'object') throw new Error('Invalid remote directory entry');
      const name = validateRemoteEntryName(entry.name);
      entries++;
      if (entries > MAX_RECURSIVE_ENTRIES) {
        throw new Error(`Remote directory contains more than ${MAX_RECURSIVE_ENTRIES} entries; refusing recursive download`);
      }
      const rel = current.rel ? `${current.rel}/${name}` : name;
      const remotePath = joinRemotePath(resolvedBase, name);
      const mtime = parseRemoteMtime(entry.mtime);
      if (entry.type === 'directory') {
        if (current.depth + 1 > MAX_RECURSIVE_DEPTH) throw new Error('Remote directory tree is too deep for recursive download');
        directories.push({ rel, remotePath, depth: current.depth + 1, mtime });
        queue.push({ remotePath, rel, depth: current.depth + 1 });
      } else if (entry.type === 'file') {
        const size = parseRemoteFileSize(entry.size);
        if (enforceDownloadLimit && size > DOWNLOAD_LIMIT) throw new Error(`File exceeds 64 MiB download limit: ${rel}`);
        totalSize += size;
        if (!Number.isSafeInteger(totalSize)) throw new Error('Remote directory total size is too large');
        if (enforceDownloadLimit && totalSize > MAX_RECURSIVE_DOWNLOAD_SIZE) throw new Error('Directory download exceeds the 64 MiB limit');
        files.push({ rel, remotePath, size, mtime });
      } else if (entry.type === 'symlink' || entry.type === 'other') {
        skipped++;
        skippedPaths.add(rel);
      } else {
        throw new Error('Invalid remote directory entry type');
      }
    }
  }
  return { files, directories, skipped, size: totalSize, rootMissing: false, skippedPaths };
}

export async function uploadDirectoryResumable(openChannel, localRoot, remoteRoot, force, options = {}) {
  const base = normalizeRemoteBase(remoteRoot);
  const tree = await walkLocalDirectory(localRoot);
  const session = new TransferSession(openChannel, options);
  let uploadedSize = 0;
  try {
    await mkdirpRemote(session, base, options);
    for (const directory of tree.directories) {
      await mkdirpRemote(session, joinRemoteRelative(base, directory.rel), options);
    }
    for (const file of tree.files) {
      const remotePath = joinRemoteRelative(base, file.rel);
      const completed = await uploadFileWithSession(
        session, file.localPath, remotePath, force, labeledRetry(options, file.rel),
      );
      const size = Number.isSafeInteger(completed?.size) ? completed.size : file.size;
      uploadedSize += size;
      if (uploadedSize > MAX_RECURSIVE_UPLOAD_SIZE) throw new Error('Directory upload exceeds the 2 GiB limit');
    }
    return {
      path: base, files: tree.files.length, directories: tree.directories.length,
      skipped: tree.skipped, size: uploadedSize,
    };
  } finally { session.close(); }
}

export async function downloadDirectoryResumable(openChannel, remoteRoot, localRoot, force, options = {}) {
  if (typeof localRoot !== 'string' || localRoot.length === 0) throw new Error('Invalid local destination');
  const base = normalizeRemoteBase(remoteRoot);
  const rootPath = resolvePath(localRoot);
  let rootInfo = null;
  try { rootInfo = await lstat(rootPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (rootInfo) {
    if (!force) throw new Error('Local destination already exists; use --force to overwrite files');
    if (!rootInfo.isDirectory()) throw new Error('Local destination exists and is not a directory');
  }
  const session = new TransferSession(openChannel, options);
  try {
    const tree = await walkRemoteDirectory(session, base, options);
    if (!rootInfo) await mkdir(rootPath, { recursive: true });
    for (const directory of tree.directories) {
      await mkdir(localPathFor(rootPath, directory.rel), { recursive: true });
    }
    let downloadedSize = 0;
    for (const file of tree.files) {
      const target = localPathFor(rootPath, file.rel);
      const result = await downloadFileWithSession(
        session, file.remotePath, target, force, labeledRetry(options, file.rel),
      );
      downloadedSize += result.size;
      if (downloadedSize > MAX_RECURSIVE_DOWNLOAD_SIZE) throw new Error('Directory download exceeds the 64 MiB limit');
    }
    return {
      path: localRoot, files: tree.files.length, directories: tree.directories.length,
      skipped: tree.skipped, size: downloadedSize,
    };
  } finally { session.close(); }
}

/**
 * 只读递归查找远端条目；不跟随符号链接、不读取文件内容，最多扫描 10,000 项 / 64 层。
 * 超出限制或目录列表被服务器截断时返回 truncated: true 的部分结果。
 */
export async function findRemoteEntries(openChannel, root, options = {}) {
  const base = normalizeRemoteBase(root);
  const maxDepth = options.maxDepth ?? MAX_RECURSIVE_DEPTH;
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_RECURSIVE_DEPTH) {
    throw new Error(`--max-depth must be 1..${MAX_RECURSIVE_DEPTH}`);
  }
  const typeFilter = options.typeFilter ?? 'any';
  if (!['any', 'file', 'directory', 'symlink', 'other'].includes(typeFilter)) {
    throw new Error('--type must be any, file, directory, symlink or other');
  }
  const nameMatches = compileFindNameFilter(options.namePattern);
  const session = new TransferSession(openChannel, options);
  try {
    const entries = [];
    const queue = [{ remotePath: base, depth: 0 }];
    let scanned = 0;
    let skipped = 0;
    let truncated = false;
    outer: while (queue.length > 0) {
      const current = queue.shift();
      const listing = await listRemote(session, current.remotePath, options);
      if (!listing || typeof listing !== 'object' || !Array.isArray(listing.entries)) {
        throw new Error('Invalid remote directory listing');
      }
      if (listing.isTruncated === true) truncated = true;
      const resolvedBase = validateRemotePath(listing.path ?? current.remotePath, 'Invalid remote directory path');
      for (const entry of listing.entries) {
        if (scanned >= MAX_RECURSIVE_ENTRIES) {
          truncated = true;
          break outer;
        }
        if (!entry || typeof entry !== 'object') throw new Error('Invalid remote directory entry');
        const name = validateRemoteEntryName(entry.name);
        scanned++;
        const type = entry.type === 'directory' || entry.type === 'file' || entry.type === 'symlink' || entry.type === 'other'
          ? entry.type
          : (() => { throw new Error('Invalid remote directory entry type'); })();
        const remotePath = joinRemotePath(resolvedBase, name);
        const matchedName = nameMatches ? nameMatches(name) : true;
        if ((typeFilter === 'any' || typeFilter === type) && matchedName) {
          let size = null;
          if (type === 'file') size = parseRemoteFileSize(entry.size);
          else if (typeof entry.size === 'number' && Number.isSafeInteger(entry.size) && entry.size >= 0) size = entry.size;
          entries.push({
            path: remotePath,
            name,
            type,
            size,
            mtime: parseRemoteMtime(entry.mtime),
            permissions: entry.permissions ?? null,
            permissionsRaw: typeof entry.permissionsRaw === 'number' ? entry.permissionsRaw : null,
          });
        }
        if (type === 'directory') {
          const childDepth = current.depth + 1;
          if (childDepth < maxDepth && childDepth <= MAX_RECURSIVE_DEPTH) {
            queue.push({ remotePath, depth: childDepth });
          } else if (childDepth > MAX_RECURSIVE_DEPTH) {
            truncated = true;
          }
        } else if (type === 'symlink' || type === 'other') {
          // Symlinks and special files are reported when matched but never followed.
          skipped++;
        }
      }
      if (truncated && listing.isTruncated === true) break;
    }
    entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    return {
      path: base,
      entries,
      scanned,
      skipped,
      truncated,
      filters: { name: options.namePattern ?? null, type: typeFilter, maxDepth },
    };
  } finally { session.close(); }
}

async function setRemoteTime(session, remotePath, mtime, onRetry) {
  const requestId = nextRecursiveRequestId();
  return session.run(async channel => {
    channel.send({ type: 'sftp_settime', requestId, path: remotePath, atime: mtime, mtime });
    return await channel.until('sftp_settime_result', undefined, message => message.requestId === requestId);
  }, onRetry);
}

async function deleteRemoteFile(session, remotePath, onRetry) {
  const requestId = nextRecursiveRequestId();
  return session.run(async channel => {
    channel.send({ type: 'sftp_delete', requestId, path: remotePath });
    return await channel.until('sftp_delete_result', undefined, message => message.requestId === requestId);
  }, onRetry);
}

async function rmdirRemote(session, remotePath, onRetry) {
  const requestId = nextRecursiveRequestId();
  return session.run(async channel => {
    channel.send({ type: 'sftp_rmdir', requestId, path: remotePath });
    return await channel.until('sftp_rmdir_result', undefined, message => message.requestId === requestId);
  }, onRetry);
}

function hasSkippedAtOrBelow(skippedPaths, rel) {
  for (const path of skippedPaths) {
    if (path === rel || path.startsWith(`${rel}/`)) return true;
  }
  return false;
}

function skippedAncestor(skippedPaths, rel) {
  const parts = rel.split('/');
  let prefix = '';
  for (let index = 0; index < parts.length - 1; index++) {
    prefix = prefix ? `${prefix}/${parts[index]}` : parts[index];
    if (skippedPaths.has(prefix)) return prefix;
  }
  return null;
}

function isSftpTimestamp(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

/**
 * 单向镜像同步（push: 本地 -> 远端；pull: 远端 -> 本地）。
 * 只对缺失/变化的文件传输，保留 mtime 以避免下次重复传输；类型冲突或未授权覆盖会先中止。
 */
export async function syncDirectoryResumable(openChannel, direction, source, destination, options = {}) {
  if (direction !== 'push' && direction !== 'pull') throw new Error('sync direction must be push or pull');
  const push = direction === 'push';
  const localRoot = push ? source : destination;
  const remoteRoot = push ? destination : source;
  if (typeof localRoot !== 'string' || localRoot.length === 0) throw new Error('Invalid local sync path');
  const localRootPath = resolvePath(localRoot);
  const base = normalizeRemoteBase(remoteRoot);
  let localRootInfo = null;
  try { localRootInfo = await lstat(localRootPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (localRootInfo && !localRootInfo.isDirectory()) {
    throw new Error(push ? 'Sync source must be a local directory' : 'Local sync destination exists and is not a directory');
  }
  if (push && !localRootInfo) throw new Error('Sync source local directory does not exist');
  if (localRootInfo?.isSymbolicLink()) throw new Error('Sync local path must not be a symbolic link');
  const localTree = push
    ? await walkLocalDirectory(localRootPath)
    : await walkLocalDirectory(localRootPath, { allowMissing: true, purpose: 'download' });
  const session = new TransferSession(openChannel, options);
  try {
    const remoteTree = await walkRemoteDirectory(session, base, options, push
      ? { enforceDownloadSizeLimit: false, allowMissingRoot: true }
      : {});
    const localFiles = new Map(localTree.files.map(file => [file.rel, { ...file, mtimeSeconds: Math.floor(file.mtimeMs / 1000) }]));
    const localDirs = new Map(localTree.directories.map(directory => [directory.rel, directory]));
    const remoteFiles = new Map(remoteTree.files.map(file => [file.rel, { ...file, mtimeSeconds: file.mtime }]));
    const remoteDirs = new Map(remoteTree.directories.map(directory => [directory.rel, directory]));
    const srcFiles = push ? localFiles : remoteFiles;
    const srcDirs = push ? localDirs : remoteDirs;
    const dstFiles = push ? remoteFiles : localFiles;
    const dstDirs = push ? remoteDirs : localDirs;
    const srcTree = push ? localTree : remoteTree;
    const dstTree = push ? remoteTree : localTree;
    const srcSkipped = push ? localTree.skippedPaths : remoteTree.skippedPaths;
    const dstSkipped = push ? remoteTree.skippedPaths : localTree.skippedPaths;
    const force = options.force === true;
    const conflicts = [];
    const directoryCreates = [];
    const fileActions = [];
    const fileDeletes = [];
    const dirDeletes = [];
    let unchanged = 0;

    for (const dir of srcDirs.values()) {
      const blockedAncestor = skippedAncestor(dstSkipped, dir.rel);
      if (dstFiles.has(dir.rel)) conflicts.push({ path: dir.rel, reason: 'destination is a file; remove it manually' });
      else if (dstSkipped.has(dir.rel)) conflicts.push({ path: dir.rel, reason: 'destination contains a special entry' });
      else if (blockedAncestor !== null) conflicts.push({ path: dir.rel, reason: `destination ancestor ${blockedAncestor} is a special entry` });
      else if (!dstDirs.has(dir.rel)) directoryCreates.push(dir);
    }
    for (const file of srcFiles.values()) {
      const blockedAncestor = skippedAncestor(dstSkipped, file.rel);
      if (dstDirs.has(file.rel)) conflicts.push({ path: file.rel, reason: 'destination is a directory; remove it manually' });
      else if (dstSkipped.has(file.rel)) conflicts.push({ path: file.rel, reason: 'destination contains a special entry' });
      else if (blockedAncestor !== null) conflicts.push({ path: file.rel, reason: `destination ancestor ${blockedAncestor} is a special entry` });
      else if (dstFiles.has(file.rel)) {
        const existing = dstFiles.get(file.rel);
        const same = existing.size === file.size && file.mtimeSeconds !== null && existing.mtimeSeconds !== null
          && file.mtimeSeconds === existing.mtimeSeconds;
        if (same) unchanged++;
        else if (force) fileActions.push({ kind: 'update', file });
        else conflicts.push({ path: file.rel, reason: 'destination differs; use --force to overwrite' });
      } else {
        fileActions.push({ kind: 'add', file });
      }
    }
    if (options.delete === true) {
      for (const file of dstFiles.values()) {
        if (srcFiles.has(file.rel) || srcDirs.has(file.rel)) continue;
        if (srcSkipped.has(file.rel)) {
          conflicts.push({ path: file.rel, reason: 'source contains a special entry at this path' });
          continue;
        }
        fileDeletes.push(file);
      }
      for (const dir of dstDirs.values()) {
        if (srcDirs.has(dir.rel) || srcFiles.has(dir.rel)) continue;
        if (hasSkippedAtOrBelow(srcSkipped, dir.rel)) {
          conflicts.push({ path: dir.rel, reason: 'source contains a special entry inside this destination directory' });
          continue;
        }
        if (hasSkippedAtOrBelow(dstSkipped, dir.rel)) {
          conflicts.push({ path: dir.rel, reason: 'destination directory contains special entries and cannot be removed safely' });
          continue;
        }
        dirDeletes.push(dir);
      }
    }
    const summary = {
      direction, dryRun: options.dryRun === true,
      path: push ? base : localRootPath,
      source: push ? localRootPath : base,
      destination: push ? base : localRootPath,
      files: srcFiles.size,
      directories: srcDirs.size,
      skipped: srcTree.skipped,
      added: fileActions.filter(action => action.kind === 'add').length,
      updated: fileActions.filter(action => action.kind === 'update').length,
      unchanged,
      deleted: fileDeletes.length + dirDeletes.length,
      size: fileActions.reduce((total, action) => total + action.file.size, 0),
      conflictCount: conflicts.length,
      conflicts: conflicts.slice(0, 100),
    };
    if (conflicts.length > 0) {
      if (options.dryRun !== true) {
        const first = conflicts.slice(0, 5).map(conflict => `${conflict.path} (${conflict.reason})`).join('; ');
        throw new Error(`Sync aborted with ${conflicts.length} conflict(s): ${first}${conflicts.length > 5 ? '; ...' : ''}`);
      }
      return summary;
    }
    if (options.dryRun === true) return summary;

    let actualSize = 0;
    if (push) {
      // Always validate the destination path chain and reject symlink components.
      await mkdirpRemote(session, base, options);
      for (const dir of directoryCreates.sort((left, right) => left.depth - right.depth)) {
        await mkdirpRemote(session, joinRemoteRelative(base, dir.rel), options);
      }
      for (const action of fileActions) {
        const rel = action.file.rel;
        const remotePath = joinRemoteRelative(base, rel);
        const completed = await uploadFileWithSession(session, action.file.localPath, remotePath, action.kind === 'update', labeledRetry(options, rel));
        actualSize += Number.isSafeInteger(completed?.size) ? completed.size : action.file.size;
        if (isSftpTimestamp(action.file.mtimeSeconds)) {
          await setRemoteTime(session, remotePath, action.file.mtimeSeconds, labeledRetry(options, rel));
        }
      }
      for (const file of fileDeletes) {
        await deleteRemoteFile(session, joinRemoteRelative(base, file.rel), labeledRetry(options, file.rel));
      }
      for (const dir of dirDeletes.sort((left, right) => right.depth - left.depth)) {
        await rmdirRemote(session, joinRemoteRelative(base, dir.rel), labeledRetry(options, dir.rel));
      }
    } else {
      if (!localRootInfo) await mkdir(localRootPath, { recursive: true });
      for (const dir of directoryCreates.sort((left, right) => left.depth - right.depth)) {
        await mkdir(localPathFor(localRootPath, dir.rel), { recursive: true });
      }
      for (const action of fileActions) {
        const rel = action.file.rel;
        const target = localPathFor(localRootPath, rel);
        const completed = await downloadFileWithSession(session, action.file.remotePath, target, action.kind === 'update', labeledRetry(options, rel));
        actualSize += Number.isSafeInteger(completed?.size) ? completed.size : action.file.size;
        if (isSftpTimestamp(action.file.mtimeSeconds)) {
          await utimes(target, action.file.mtimeSeconds, action.file.mtimeSeconds);
        }
      }
      for (const file of fileDeletes) {
        await rm(localPathFor(localRootPath, file.rel), { force: false });
      }
      for (const dir of dirDeletes.sort((left, right) => right.depth - left.depth)) {
        await rmdir(localPathFor(localRootPath, dir.rel));
      }
    }
    summary.size = actualSize;
    return summary;
  } finally { session.close(); }
}
