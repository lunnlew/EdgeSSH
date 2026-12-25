import { open, rename, rm, link } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { loadConfig, saveConfig } from './config.mjs';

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
export async function connect(client, host, options, mode, command) {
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
  const [credential, ...jumpCredentials] = await Promise.all([
    client.request(`/api/hosts/${host.id}/credentials`, {}),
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
    type: 'connect', host: host.host, port: host.port, username: host.username, authMethod: host.authMethod,
    ...credential, cols: Math.max(10, Math.min(1000, process.stdout.columns || 120)), rows: Math.max(5, Math.min(1000, process.stdout.rows || 40)),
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
 * 每个 attempt 通过 openChannel 获得新通道（可重新建立 SSH 会话），
 * 只有传输/连接类错误才重试；服务端明确拒绝（权限、冲突、大小超限）不重试。
 */
async function withTransferRetries(openChannel, attemptTransfer, options = {}) {
  const retries = Number.isInteger(options.retries) && options.retries >= 0 ? options.retries : 3;
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let handle;
    try {
      handle = await openChannel(attempt);
      return await attemptTransfer(handle.channel ?? handle, attempt);
    } catch (error) {
      lastError = error;
      closeTransferHandle(handle);
      handle = undefined;
      if (!isRetryableTransferError(error) || attempt >= retries) throw error;
      options.onRetry?.(attempt + 1, retries, error);
      const delay = TRANSFER_RETRY_DELAYS[Math.min(attempt, TRANSFER_RETRY_DELAYS.length - 1)];
      await waitForRetry(delay, options.signal);
    } finally {
      closeTransferHandle(handle);
    }
  }
  throw lastError;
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

export async function downloadResumable(openChannel, remote, local, force, options = {}) {
  const temporary = `${local}.${randomUUID()}.part`;
  let file;
  try {
    file = await open(temporary, 'wx', 0o600);
    const state = { loaded: 0, expected: undefined, mtime: undefined };
    const { size } = await withTransferRetries(openChannel, channel => downloadOverChannel(channel, file, remote, state), options);
    await file.close(); file = null;
    if (force) await rename(temporary, local);
    else { await link(temporary, local); await rm(temporary); }
    return { path: local, size };
  } finally { await file?.close(); await rm(temporary, { force: true }); }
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

export async function uploadResumable(openChannel, local, remote, force, options = {}) {
  const file = await open(local, 'r');
  try {
    const { size } = await file.stat();
    if (!Number.isSafeInteger(size) || size > UPLOAD_LIMIT) throw new Error('File exceeds 2 GiB');
    const uploadId = randomUUID().replaceAll('-', '');
    return await withTransferRetries(
      openChannel,
      (channel, attempt) => uploadOverChannel(channel, file, size, remote, force, uploadId, attempt > 0),
      options,
    );
  } finally { await file.close(); }
}
