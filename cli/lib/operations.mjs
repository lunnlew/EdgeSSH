import { createReadStream } from 'node:fs';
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

export async function connect(client, host, options, mode, command, agentIdentity = null, timing = null) {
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
  timing?.begin('credentials');
  const [credential, ...jumpCredentials] = await Promise.all([
    agentIdentity ? Promise.resolve(null) : client.request(`/api/hosts/${host.id}/credentials`, {}),
    ...jumpHops.map(entry => client.request(`/api/hosts/${host.id}/jump-credentials${entry.hopIndex > 1 ? `?hop=${entry.hopIndex - 1}` : ''}`, {})),
  ]);
  timing?.end('credentials');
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
  const wantsExecInput = mode === 'exec' && (options.stdin === true || options['stdin-file'] !== undefined);
  const execEnv = mode === 'exec' && options.env && Object.keys(options.env).length ? options.env : undefined;
  timing?.begin('session ticket');
  const ticket = await client.request('/api/session', { hostId: host.id, mode: mode ?? 'connect' });
  timing?.end('session ticket');
  timing?.begin('WS open');
  const channel = await client.open(`/api/ssh?session=${encodeURIComponent(ticket.sessionId)}&ticket=${encodeURIComponent(ticket.ticket)}`);
  timing?.end('WS open');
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
    ...(options.record === true && (mode === undefined || mode === 'exec') ? { record: true } : {}),
    ...(wantsExecInput ? { stdin: true } : {}),
    ...(mode === 'exec' ? {
      maxOutputBytes: options['max-output'] ?? EXEC_DEFAULT_OUTPUT_BYTES,
      ...(wantsExecInput ? { maxStdinBytes: options['max-stdin'] ?? EXEC_DEFAULT_STDIN_BYTES } : {}),
      ...(execEnv ? { env: execEnv } : {}),
    } : {}),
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
  timing?.begin('SSH ready');
  await channel.until('ready', async message => {
    if (message.type === 'agent_sign') {
      try { await answerAgentSign(channel, message, agentIdentity, host.username); }
      catch (error) { throw withErrorKind(error, 'auth'); }
      return;
    }
    if (message.type === 'auth_prompt') { await answerAuthPrompt(channel, message, mode, host, host.jump); return; }
    await trust(message);
  });
  timing?.end('SSH ready');
  timing?.flush();
  return channel;
}
export const EXEC_DEFAULT_OUTPUT_BYTES = 1024 * 1024;
export const EXEC_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const EXEC_DEFAULT_STDIN_BYTES = 16 * 1024 * 1024;
export const EXEC_MAX_STDIN_BYTES = 64 * 1024 * 1024;
const EXEC_STDIN_CHUNK = 64 * 1024;
const EXEC_WINDOW = 512 * 1024;
const GIT_PACK_COMMAND = /^git-(?:upload|receive)-pack (?:(?:'(?!-)(?:[^']|'\\'')+')|(?!-)[A-Za-z0-9._~!\/@%+=,:+-]+)$/;

/** Git 以 GIT_SSH_VARIANT=simple 调用时首参是 [user@]host；未显式指定 --host 时用作 EdgeSSH 主机选择器。 */
export function gitHostSelector(remoteHost) {
  if (typeof remoteHost !== 'string' || !remoteHost || remoteHost.length > 255 || /[\0\r\n]/.test(remoteHost)) {
    throw usageError('Invalid Git remote host');
  }
  const at = remoteHost.lastIndexOf('@');
  const host = at >= 0 ? remoteHost.slice(at + 1) : remoteHost;
  if (!host || host.startsWith('-')) throw usageError('Invalid Git remote host');
  return host;
}

/** 只允许 Git 智能协议的两个 pack 服务命令，保持单行且符合服务端 4096 字节命令上限。 */
export function validateGitRemoteCommand(command) {
  if (typeof command !== 'string' || !GIT_PACK_COMMAND.test(command) || /[\0\r\n]/.test(command)
    || Buffer.byteLength(command, 'utf8') > 4096) {
    throw usageError('git-ssh only supports a single git-upload-pack or git-receive-pack path on one line');
  }
  return command;
}

function formatByteLimit(bytes) {
  const mib = bytes / (1024 * 1024);
  return Number.isInteger(mib) ? `${mib} MiB` : `${bytes} bytes`;
}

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

export async function* readInputStream(stream, signal) {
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
    while (this.sent - this.acked >= EXEC_WINDOW) {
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
  const limit = options['max-stdin'] ?? EXEC_DEFAULT_STDIN_BYTES;
  let total = 0;
  try {
    for await (const raw of readInputStream(stream, signal)) {
      if (signal.aborted) return;
      const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      let offset = 0;
      while (offset < data.length) {
        if (signal.aborted) return;
        const remaining = limit - total;
        if (remaining <= 0) throw usageError(`Standard input exceeds ${formatByteLimit(limit)} limit`);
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
  const maxOutput = options['max-output'] ?? EXEC_DEFAULT_OUTPUT_BYTES;
  const jsonStream = options['json-stream'] === true;
  let size = 0;
  let acknowledged = 0;
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const stdoutChunks = [], stderrChunks = [];
  const emitEvent = async event => {
    if (!stdout.write(`${JSON.stringify(event)}\n`)) await once(stdout, 'drain');
  };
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
      if (Buffer.isBuffer(message)) {
        if (message.length < 1 || (message[0] !== 1 && message[0] !== 2)) throw cliError('remote', 'Invalid exec output frame');
        const bytes = message.subarray(1);
        if (!bytes.length) return;
        if (size + bytes.length > maxOutput) throw cliError('remote', 'Command output limit exceeded; narrow the command or increase --max-output');
        size += bytes.length;
        if (jsonStream) {
          const isStderr = message[0] === 2;
          if (isStderr) stderrBytes += bytes.length;
          else stdoutBytes += bytes.length;
          await emitEvent({ type: isStderr ? 'stderr' : 'stdout', encoding: 'base64', data: bytes.toString('base64') });
        } else if (options.json) (message[0] === 2 ? stderrChunks : stdoutChunks).push(bytes);
        else {
          const target = message[0] === 2 ? stderr : stdout;
          if (!target.write(bytes)) await once(target, 'drain');
        }
        if (size - acknowledged >= EXEC_WINDOW) {
          channel.send({ type: 'exec_output_ack', bytes: size });
          acknowledged = size;
        }
        return;
      }
      if (message.type === 'exec_input_ack') { flow?.acknowledge(message.bytes); return; }
      // 0.22.0 起输出固定为带首字节标签的二进制帧；拒绝与旧服务端静默混配。
      if (message.type === 'exec_output') throw cliError('remote', 'Legacy exec output protocol is not supported; update the server and CLI together');
    });
    finished = true;
  } finally {
    stopInput.abort();
    await sender;
  }
  // Missing SSH exit-status must not be reported as success.
  const exitCode = result.exitCode === null || result.signal ? 255 : result.exitCode;
  if (jsonStream) {
    await emitEvent({
      type: 'exit', exitCode, signal: result.signal ?? null,
      bytes: { stdout: stdoutBytes, stderr: stderrBytes },
    });
  } else if (options.json) stdout.write(`${JSON.stringify({ stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: Buffer.concat(stderrChunks).toString('utf8'), exitCode, signal: result.signal })}\n`);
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
