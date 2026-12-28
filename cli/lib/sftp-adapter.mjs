import { cliError, usageError, withErrorKind } from './errors.mjs';
import { messageError } from './client.mjs';
import { gitHostSelector, readInputStream } from './operations.mjs';

export const SFTP_ADAPTER_TIMEOUT_SECONDS = 600;
export const SFTP_RAW_MAX_CHUNK = 64 * 1024;
export const SFTP_RAW_MAX_CREDIT = 1024 * 1024;
const OUTPUT_ACK_THRESHOLD = 256 * 1024;
const STDERR_BASE64_LIMIT = 128 * 1024;

const HARMLESS_FLAGS = new Set(['-v', '-q', '-x', '-4', '-6', '-C', '-T', '-n']);

/**
 * 解析 OpenSSH sftp/scp -S 传入的参数：只接受 SFTP subsystem 请求，忽略连接/认证选项；
 * 目标主机名（去 user@）或 EDGESSH_HOST 用于选择已保存的 EdgeSSH 主机。
 */
export function parseSftpAdapterArgs(argv, env = process.env) {
  if (!Array.isArray(argv)) throw usageError('Invalid edgessh-sftp arguments');
  let index = 0;
  let subsystem = false;
  while (index < argv.length) {
    const arg = String(argv[index]);
    if (arg === '--') { index++; break; }
    if (arg === '-s') { subsystem = true; index++; continue; }
    if (arg === '-o') {
      if (index + 1 >= argv.length || String(argv[index + 1]).startsWith('-')) throw usageError('Missing -o option value');
      index += 2;
      continue;
    }
    if (arg.startsWith('-o')) {
      if (arg.includes('=')) index++;
      else {
        if (index + 1 >= argv.length || String(argv[index + 1]).startsWith('-')) throw usageError('Missing -o option value');
        index += 2;
      }
      continue;
    }
    if (arg === '-l' || arg === '-p') {
      if (index + 1 >= argv.length) throw usageError(`Missing ${arg} option value`);
      index += 2;
      continue;
    }
    if (/^-[lp]./.test(arg)) { index++; continue; }
    if (arg === '-i' || /^-i./.test(arg)) {
      throw usageError('edgessh-sftp does not accept -i/IdentityFile; credentials come from the saved EdgeSSH host');
    }
    if (HARMLESS_FLAGS.has(arg)) { index++; continue; }
    if (arg.startsWith('-')) throw usageError(`edgessh-sftp does not support OpenSSH option: ${arg}`);
    break;
  }
  const rest = argv.slice(index);
  if (!subsystem) {
    throw usageError('edgessh-sftp only supports the SFTP subsystem; use sftp -S edgessh-sftp or OpenSSH 9+ scp -S edgessh-sftp');
  }
  if (rest.length !== 2 || String(rest[1]) !== 'sftp') {
    throw usageError('edgessh-sftp expects a destination and the "sftp" subsystem only');
  }
  const remoteHost = String(rest[0]);
  const override = typeof env.EDGESSH_HOST === 'string' ? env.EDGESSH_HOST.trim() : '';
  let selector;
  if (override) {
    if (override.length > 255 || /[\u0000-\u001f\u007f]/.test(override) || override.startsWith('-')) {
      throw usageError('Invalid EDGESSH_HOST value');
    }
    selector = override;
  } else {
    selector = gitHostSelector(remoteHost);
  }
  return { remoteHost, selector };
}

export async function openRawSftp(client, main) {
  const attachment = await main.until('sftp_attach');
  if (!attachment || typeof attachment.url !== 'string') throw cliError('remote', 'Invalid SFTP attach message');
  const channel = await client.open(attachment.url);
  channel.send({ type: 'sftp_raw_init' });
  const ready = await channel.until('sftp_raw_ready');
  const credit = ready.creditBytes;
  if (!Number.isInteger(credit) || credit < 1 || credit > SFTP_RAW_MAX_CREDIT) {
    try { channel.close(); } catch { /* already closed */ }
    throw cliError('remote', 'Invalid SFTP credit window');
  }
  return { channel, initialCredit: credit };
}

function writeStream(stream, data) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      stream.off?.('error', finish);
      if (error) reject(error); else resolve();
    };
    try {
      stream.once?.('error', finish);
      stream.write(data, finish);
    } catch (error) { finish(error); }
  });
}

/**
 * 在 raw SFTP attachment 通道上转发原生 SFTP 字节：双向 256 KiB 窗口，
 * stdin/stdout 串行写入保持下游背压，远程 exit-status 作为退出码返回。
 */
export async function runRawSftp(channel, initialCredit, io = {}, signal) {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stop = new AbortController();
  const stopOnAbort = () => stop.abort(signal?.reason ?? new Error('Interrupted'));
  signal?.addEventListener('abort', stopOnAbort, { once: true });
  if (signal?.aborted) stopOnAbort();
  let inputCredit = initialCredit;
  const creditWaiters = new Set();
  const wakeInput = () => { for (const wake of [...creditWaiters]) wake(); };
  const waitForInputCredit = () => {
    if (inputCredit > 0 || stop.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        if (inputCredit <= 0 && !stop.signal.aborted) return;
        creditWaiters.delete(wake);
        stop.signal.removeEventListener('abort', wake);
        resolve();
      };
      creditWaiters.add(wake);
      stop.signal.addEventListener('abort', wake, { once: true });
      wake();
    });
  };
  let inputEnded = false;
  const pump = (async () => {
    try {
      for await (const raw of readInputStream(stdin, stop.signal)) {
        if (stop.signal.aborted) return;
        const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        let offset = 0;
        while (offset < data.length) {
          if (stop.signal.aborted) return;
          await waitForInputCredit();
          if (stop.signal.aborted) return;
          const length = Math.min(SFTP_RAW_MAX_CHUNK, data.length - offset, inputCredit);
          if (length <= 0) continue;
          channel.send(data.subarray(offset, offset + length));
          inputCredit -= length;
          offset += length;
        }
      }
      if (!stop.signal.aborted && !inputEnded) {
        inputEnded = true;
        channel.send({ type: 'sftp_raw_eof' });
      }
    } catch (error) {
      if (!stop.signal.aborted) channel.fail(withErrorKind(error, 'usage'));
    }
  })();
  let receivedBytes = 0;
  let ackedBytes = 0;
  const acknowledge = () => {
    if (receivedBytes - ackedBytes < OUTPUT_ACK_THRESHOLD) return;
    channel.send({ type: 'sftp_raw_output_ack', bytes: receivedBytes });
    ackedBytes = receivedBytes;
  };
  let result = 0;
  try {
    for (;;) {
      const message = await channel.next();
      if (Buffer.isBuffer(message) || message instanceof Uint8Array) {
        const data = Buffer.from(message);
        if (data.length === 0 || data.length > SFTP_RAW_MAX_CHUNK) {
          throw cliError('remote', 'Invalid SFTP output frame');
        }
        await writeStream(stdout, data);
        receivedBytes += data.length;
        acknowledge();
        continue;
      }
      if (!message || typeof message !== 'object') throw cliError('remote', 'Invalid SFTP message');
      if (message.type === 'error' || message.type === 'sftp_error') throw messageError(message);
      if (message.type === 'sftp_raw_credit') {
        const bytes = message.bytes;
        if (!Number.isInteger(bytes) || bytes < 1 || bytes > SFTP_RAW_MAX_CHUNK || inputCredit + bytes > initialCredit) {
          throw cliError('remote', 'Invalid SFTP input credit');
        }
        inputCredit += bytes;
        wakeInput();
        continue;
      }
      if (message.type === 'sftp_raw_stderr') {
        if (typeof message.data !== 'string' || message.data.length === 0 || message.data.length > STDERR_BASE64_LIMIT
          || message.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(message.data)) {
          throw cliError('remote', 'Invalid SFTP stderr frame');
        }
        const data = Buffer.from(message.data, 'base64');
        if (data.length === 0 || data.length > SFTP_RAW_MAX_CHUNK || (message.bytes !== undefined && message.bytes !== data.length)) {
          throw cliError('remote', 'Invalid SFTP stderr frame');
        }
        await writeStream(stderr, data);
        receivedBytes += data.length;
        acknowledge();
        continue;
      }
      if (message.type === 'sftp_raw_eof') continue;
      if (message.type === 'sftp_raw_close') {
        if (!Number.isInteger(message.exitCode) || message.exitCode < 0 || message.exitCode > 255) {
          throw cliError('remote', 'Invalid SFTP exit status');
        }
        if (message.signal !== undefined && (typeof message.signal !== 'string' || message.signal.length > 64)) {
          throw cliError('remote', 'Invalid SFTP exit signal');
        }
        result = message.signal ? 255 : message.exitCode;
        break;
      }
    }
  } catch (error) {
    if (signal?.aborted && signal.reason instanceof Error && signal.reason.message === 'Interrupted') throw signal.reason;
    throw withErrorKind(error, 'remote');
  } finally {
    stop.abort(new Error('SFTP session finished'));
    stdin.pause?.();
    signal?.removeEventListener('abort', stopOnAbort);
    await pump.catch(() => undefined);
  }
  return result;
}
