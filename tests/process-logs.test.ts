import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import {
  LOG_RATE_BYTES_PER_SECOND,
  MAX_LOG_LINES,
  MAX_LOG_TOTAL_BYTES,
  ProcessLogChunker,
  ProcessLogsError,
  buildProcessLogsCommand,
  fileCommand,
  journalCommand,
  mapLogErrorCode,
  truncateToBytes,
  validateLogPath,
  validateProcessLogsRequest,
} from '../src/backend/process-logs-command.ts';

const bundle = await build({
  stdin: {
    contents: "export * from './src/backend/process-logs.ts'; export * from './src/backend/session.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { ProcessLogsController, SSHSession } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);
const { SSHChannel } = await import(
  `data:text/javascript;base64,${Buffer.from((await build({
    stdin: {
      contents: "export * from './src/ssh/channel.ts';",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'neutral', write: false,
  })).outputFiles[0].text).toString('base64')}`
);

function writeUint32(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function confirmChannel(channel: any, channelID: number): void {
  const payload = new Uint8Array(17);
  payload[0] = 91;
  writeUint32(payload, 1, channelID);
  writeUint32(payload, 5, 9);
  writeUint32(payload, 9, 1024 * 1024);
  writeUint32(payload, 13, 32768);
  channel.handleOpenConfirmation(payload);
}

function decodeExecCommand(payload: Uint8Array): string {
  // channel request: byte type(1) + recipient(4) + string request(4+N) + want-reply(1) + string command(4+N)
  const readLength = (offset: number) => (payload[offset] << 24) | (payload[offset + 1] << 16) | (payload[offset + 2] << 8) | payload[offset + 3];
  let offset = 5;
  const nameLength = readLength(offset);
  offset += 4 + nameLength + 1;
  const length = readLength(offset);
  offset += 4;
  return new TextDecoder().decode(payload.subarray(offset, offset + length));
}

function createControllerHost(options: { now?: () => number } = {}) {
  const messages: any[] = [];
  const sent: Uint8Array[] = [];
  const channels = new Map<number, any>();
  const closed: any[] = [];
  const audit: any[] = [];
  let nextChannelID = 1;
  const host = {
    isReady: () => true,
    isMonitorAttached: () => true,
    allocateChannelID: () => nextChannelID++,
    registerChannel: (id: number, channel: any) => { channels.set(id, channel); },
    unregisterChannel: (id: number) => { channels.delete(id); },
    sendEncrypted: async (payload: Uint8Array) => { sent.push(payload); },
    closeAuxiliaryChannel: async (channel: any) => { closed.push(channel); },
    send: (value: any) => { messages.push(value); },
    auditProcessLogs: (info: any) => { audit.push(info); },
    ...(options.now ? { now: options.now } : {}),
  };
  const controller = new ProcessLogsController(host, { maxDurationMs: 60_000 });
  return { host, controller, messages, sent, channels, closed, audit };
}

async function openConfirmedLog(controller: any, channels: Map<number, any>, sent: Uint8Array[], request: Record<string, unknown>) {
  await controller.open({ requestId: 'req-1', pid: 42, ...request });
  const channel = channels.get(1);
  assert.ok(channel, 'channel registered');
  confirmChannel(channel, 1);
  await controller.handleOpenConfirmation(channel, 1);
  return channel;
}

test('process logs request validation applies defaults and rejects unsafe input', () => {
  const valid = validateProcessLogsRequest({ requestId: 'abc-1', pid: 42 });
  assert.deepEqual(valid, { requestId: 'abc-1', pid: 42, lines: 200, follow: false, source: 'auto' });
  assert.equal(validateProcessLogsRequest({ requestId: 'abc', pid: 1, lines: MAX_LOG_LINES, follow: true, source: 'journal' }).lines, MAX_LOG_LINES);
  assert.throws(() => validateProcessLogsRequest({ requestId: '', pid: 1 }), ProcessLogsError);
  assert.throws(() => validateProcessLogsRequest({ requestId: 'a b', pid: 1 }), ProcessLogsError);
  assert.throws(() => validateProcessLogsRequest({ requestId: 'abc', pid: 0 }), ProcessLogsError);
  assert.throws(() => validateProcessLogsRequest({ requestId: 'abc', pid: 2_147_483_648 }), ProcessLogsError);
  assert.throws(() => validateProcessLogsRequest({ requestId: 'abc', pid: 1, lines: 0 }), ProcessLogsError);
  assert.throws(() => validateProcessLogsRequest({ requestId: 'abc', pid: 1, lines: MAX_LOG_LINES + 1 }), ProcessLogsError);
  assert.throws(() => validateProcessLogsRequest({ requestId: 'abc', pid: 1, follow: 'yes' }), ProcessLogsError);
  assert.throws(() => validateProcessLogsRequest({ requestId: 'abc', pid: 1, source: 'shell' }), ProcessLogsError);
  assert.throws(() => validateProcessLogsRequest({ requestId: 'abc', pid: 1, source: 'file' }), ProcessLogsError);
});

test('log path whitelist rejects traversal, symlink-like tricks and shell metacharacters', () => {
  assert.equal(validateLogPath('/var/log/syslog'), '/var/log/syslog');
  assert.equal(validateLogPath('/var/log/nginx/access.log'), '/var/log/nginx/access.log');
  for (const bad of [
    '/var/log/', '/var/log/../etc/passwd', '/var/log/nginx/../../etc/shadow', '/var/log/./syslog',
    '/etc/passwd', '/var/log/syslog;rm -rf /', "/var/log/it's.log", '/var/log/a b.log', '/var/log/a\u0000b',
    'var/log/syslog', `/var/log/${'a'.repeat(600)}`, 42,
  ]) {
    assert.throws(() => validateLogPath(bad), ProcessLogsError, String(bad));
  }
});

test('journal, tail and auto commands are strictly parameterized', () => {
  const journal = journalCommand(123, 50, true);
  assert.match(journal, /journalctl -n 50 --no-pager -o short-iso _PID=123 -f$/);
  assert.equal(journalCommand(7, 1, false).includes(' -f'), false);

  const file = fileCommand('/var/log/nginx/access.log', 200, true);
  assert.match(file, /\/var\/log\/nginx\/access\.log/);
  assert.match(file, /readlink -f -- "\$p"/);
  assert.match(file, /case "\$r" in \/var\/log\/\*\)/);
  assert.match(file, /exec tail -n 200 -F -- "\$r"/);
  assert.match(fileCommand('/var/log/syslog', 10, false), /exec tail -n 10 -f -- "\$r"/);

  const built = buildProcessLogsCommand(validateProcessLogsRequest({ requestId: 'r', pid: 42, source: 'journal', lines: 20 }));
  assert.equal(built.source, 'journal');
  assert.equal(built.target, 'journal:_PID=42');
  assert.match(built.command, /journalctl -n 20/);

  const builtFile = buildProcessLogsCommand(validateProcessLogsRequest({ requestId: 'r', pid: 42, source: 'file', path: '/var/log/syslog' }));
  assert.equal(builtFile.source, 'file');
  assert.equal(builtFile.target, '/var/log/syslog');
  assert.match(builtFile.command, /readlink/);

  const autoWithPath = buildProcessLogsCommand(validateProcessLogsRequest({ requestId: 'r', pid: 42, source: 'auto', path: '/var/log/syslog' }));
  assert.match(autoWithPath.command, /command -v journalctl/);
  assert.match(autoWithPath.command, /readlink/);
  const autoNoPath = buildProcessLogsCommand(validateProcessLogsRequest({ requestId: 'r', pid: 42, source: 'auto' }));
  assert.match(autoNoPath.command, /tool_missing/);
  assert.ok(autoNoPath.command.includes('_PID=42'));
});

test('stderr error markers map to controlled error codes', () => {
  assert.equal(mapLogErrorCode('__EDGESSH_LOG_ERR__:tool_missing'), 'tool_missing');
  assert.equal(mapLogErrorCode('sh: journalctl: command not found'), 'tool_missing');
  assert.equal(mapLogErrorCode('__EDGESSH_LOG_ERR__:path_not_allowed'), 'path_not_allowed');
  assert.equal(mapLogErrorCode('__EDGESSH_LOG_ERR__:not_found'), 'not_found');
  assert.equal(mapLogErrorCode('tail: cannot open: No such file or directory'), 'not_found');
  assert.equal(mapLogErrorCode('Permission denied'), 'permission_denied');
  assert.equal(mapLogErrorCode('something odd'), 'internal');
});

test('chunker reassembles split UTF-8 and never splits surrogate pairs', () => {
  const chunker = new ProcessLogChunker({ maxChunkChars: 5, rateBytesPerSecond: 1024 * 1024, maxTotalBytes: 1024 * 1024 });
  const text = 'a😀b日志c€d';
  const bytes = new TextEncoder().encode(text);
  const chunks: any[] = [];
  for (let index = 0; index < bytes.length; index += 2) {
    chunks.push(...chunker.feed(bytes.subarray(index, index + 2)).chunks);
  }
  chunks.push(...chunker.flush().chunks);
  assert.equal(chunks.map((chunk: any) => chunk.data).join(''), text);
  for (const chunk of chunks) {
    assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(chunk.data)), chunk.data);
    assert.ok(chunk.data.length <= 5);
  }
  assert.equal(chunker.bytes, bytes.length);
});

test('chunker enforces rate limit and total byte cap', () => {
  let now = 0;
  const chunker = new ProcessLogChunker({
    now: () => now, maxTotalBytes: 10, rateBytesPerSecond: 4, maxChunkChars: 4,
  });
  const first = chunker.feed(new TextEncoder().encode('abcdefgh'));
  assert.equal(first.exceeded, false);
  assert.equal(first.rateLimited, true);
  assert.equal(first.chunks.map((chunk: any) => chunk.data).join(''), 'abcd');
  assert.equal(first.chunks.every((chunk: any) => chunk.truncated === true), true);

  now = 1001;
  const second = chunker.feed(new TextEncoder().encode('ijklmnop'));
  assert.equal(second.exceeded, true);
  assert.equal(second.chunks.map((chunk: any) => chunk.data).join(''), 'ijkl');
  now = 2002;
  const third = chunker.feed(new TextEncoder().encode('xyzw'));
  assert.equal(third.exceeded, true);
  assert.equal(third.chunks.map((chunk: any) => chunk.data).join(''), 'xy');
  assert.equal(chunker.bytes, 10);
  const after = chunker.feed(new TextEncoder().encode('more'));
  assert.equal(after.exceeded, true);
  assert.equal(after.chunks.length, 0);
});

test('truncateToBytes respects UTF-8 boundaries', () => {
  assert.deepEqual(truncateToBytes('abc', 0), { text: '', truncated: true });
  assert.deepEqual(truncateToBytes('abc', 3), { text: 'abc', truncated: false });
  assert.deepEqual(truncateToBytes('日志', 4), { text: '日', truncated: true });
  assert.equal(truncateToBytes('😀', 2).text, '');
});

test('controller streams journal logs, audits summary and ends cleanly on close', async () => {
  const { controller, messages, sent, channels, closed, audit } = createControllerHost();
  const channel = await openConfirmedLog(controller, channels, sent, { source: 'journal', lines: 50, follow: false });
  assert.equal(sent.length, 2);
  assert.match(decodeExecCommand(sent[1]), /journalctl -n 50 --no-pager -o short-iso _PID=42/);
  assert.deepEqual(messages[0], {
    type: 'process_logs_start', requestId: 'req-1', pid: 42, source: 'journal', target: 'journal:_PID=42', follow: false,
  });
  assert.deepEqual(audit, [{ pid: 42, source: 'journal', target: 'journal:_PID=42' }]);

  const bytes = new TextEncoder().encode('line one\nline two\n');
  for (let index = 0; index < bytes.length; index += 3) {
    assert.equal(controller.handleData(channel, bytes.subarray(index, index + 3)), true);
  }
  assert.equal(messages.filter((message) => message.type === 'process_logs_chunk').map((message) => message.data).join(''), 'line one\nline two\n');
  assert.equal(controller.handleEof(channel), true);
  assert.equal(messages.at(-1).type, 'process_logs_end');
  assert.equal(messages.at(-1).reason, 'complete');
  assert.equal(closed.length, 1);
  assert.equal(controller.handleClose(channel, 1), true);
  assert.equal(channels.size, 0);
});

test('controller maps stderr tool/permission errors and handles request failures', async () => {
  const { controller, messages, sent, channels } = createControllerHost();
  const channel = await openConfirmedLog(controller, channels, sent, { source: 'file', path: '/var/log/syslog' });
  controller.handleExtendedData(channel, new TextEncoder().encode('__EDGESSH_LOG_ERR__:tool_missing'));
  controller.handleClose(channel, 1);
  assert.deepEqual(messages.at(-1), {
    type: 'process_logs_error', requestId: 'req-1', code: 'tool_missing', message: 'Required logging tool is not available on the remote host',
  });

  const second = createControllerHost();
  const channel2 = await openConfirmedLog(second.controller, second.channels, second.sent, { source: 'journal' });
  second.controller.handleExtendedData(channel2, new TextEncoder().encode('Permission denied'));
  second.controller.handleClose(channel2, 1);
  assert.equal(second.messages.at(-1).code, 'permission_denied');

  const third = createControllerHost();
  const channel3 = await openConfirmedLog(third.controller, third.channels, third.sent, { source: 'journal' });
  assert.equal(third.controller.handleRequestResult(channel3, false), true);
  assert.equal(third.messages.at(-1).type, 'process_logs_error');
  assert.equal(third.messages.at(-1).code, 'internal');
  third.controller.handleClose(channel3, 1);
});

test('controller stops follow streams, closes channels and ignores late data', async () => {
  const { controller, messages, sent, channels, closed } = createControllerHost();
  const channel = await openConfirmedLog(controller, channels, sent, { source: 'journal', follow: true });
  controller.handleData(channel, new TextEncoder().encode('tail\n'));
  await controller.stop({ requestId: 'req-1' });
  assert.equal(messages.at(-1).type, 'process_logs_end');
  assert.equal(messages.at(-1).reason, 'stopped');
  assert.equal(closed.length, 1);
  controller.handleData(channel, new TextEncoder().encode('late\n'));
  assert.equal(messages.filter((message) => message.type === 'process_logs_chunk').length, 1);
  controller.handleClose(channel, 1);
  await controller.stop({ requestId: 'req-1' });
});

test('controller rejects invalid/concurrent requests and stops before open confirmation', async () => {
  const { controller, messages, sent, channels, closed, audit } = createControllerHost();
  await controller.open({ requestId: 'bad', pid: 0 });
  assert.equal(messages.at(-1).type, 'process_logs_error');
  assert.equal(messages.at(-1).code, 'invalid_request');
  assert.equal(channels.size, 0);

  await controller.open({ requestId: 'escape', pid: 42, source: 'file', path: '/etc/passwd' });
  assert.equal(messages.at(-1).code, 'path_not_allowed');

  await controller.open({ requestId: 'req-1', pid: 42, source: 'journal' });
  await controller.open({ requestId: 'req-1', pid: 42, source: 'journal' });
  assert.equal(messages.at(-1).code, 'invalid_request');

  await controller.stop({ requestId: 'req-1' });
  assert.equal(messages.at(-1).reason, 'stopped');
  const channel = channels.get(1);
  confirmChannel(channel, 1);
  await controller.handleOpenConfirmation(channel, 1);
  assert.equal(closed.length, 1);
  assert.equal(audit.length, 0);
  controller.handleClose(channel, 1);
  assert.equal(channels.size, 0);

  for (let index = 0; index < 4; index += 1) {
    await controller.open({ requestId: `max-${index}`, pid: 42, source: 'journal' });
  }
  await controller.open({ requestId: 'max-over', pid: 42, source: 'journal' });
  assert.equal(messages.at(-1).code, 'limit');
  assert.equal(messages.at(-1).requestId, 'max-over');

  // 未确认的通道触发 open failure / monitor detach 清理。
  const failing = channels.get(2);
  assert.equal(controller.handleOpenFailure(failing, 2), true);
  const detachable = channels.get(3);
  controller.onMonitorDetach();
  confirmChannel(detachable, 3);
  await controller.handleOpenConfirmation(detachable, 3);
  assert.equal(closed.length, 2);
  controller.shutdown();
});

test('controller maps open failures, EOF follow close, rate truncation and duration limit', async () => {
  const { controller, messages, channels, sent } = createControllerHost();
  await controller.open({ requestId: 'open-fail', pid: 42, source: 'journal' });
  const opening = channels.get(1);
  assert.equal(controller.handleOpenFailure(opening, 1), true);
  assert.equal(messages.at(-1).code, 'internal');

  const second = createControllerHost({ now: () => 0 });
  const channel = await openConfirmedLog(second.controller, second.channels, second.sent, { source: 'journal', follow: true, requestId: 'eof' } as any);
  const big = new TextEncoder().encode('x'.repeat(LOG_RATE_BYTES_PER_SECOND + 10));
  second.controller.handleData(channel, big);
  const chunks = second.messages.filter((message: any) => message.type === 'process_logs_chunk');
  assert.equal(chunks.some((message: any) => message.truncated === true), true);
  assert.equal(second.controller.handleEof(channel), true);
  assert.equal(second.messages.at(-1).reason, 'closed');
  second.controller.handleClose(channel, 1);

  const total = createControllerHost({ now: () => 0 });
  total.host.now = () => 0;
  const totalController = new ProcessLogsController({
    ...total.host,
    now: () => {
      // 每轮推进 1 秒，避免速率窗口拦截，专注总字节上限。
      totalClock += 1000;
      return totalClock;
    },
  });
  let totalClock = 0;
  total.messages.length = 0;
  total.audit.length = 0;
  total.channels.clear();
  total.sent.length = 0;
  total.closed.length = 0;
  await totalController.open({ requestId: 'total', pid: 42, source: 'journal' });
  const totalChannel = total.channels.get(1);
  confirmChannel(totalChannel, 1);
  await totalController.handleOpenConfirmation(totalChannel, 1);
  for (let index = 0; index < 17; index += 1) {
    const chunk = new Uint8Array(64 * 1024);
    chunk.fill(97);
    totalController.handleData(totalChannel, chunk);
  }
  assert.equal(total.messages.some((message: any) => message.type === 'process_logs_end' && message.reason === 'limit'), true);
  assert.equal(total.messages.some((message: any) => message.type === 'process_logs_chunk'), true);
  assert.ok(MAX_LOG_TOTAL_BYTES === 1024 * 1024);
  totalController.handleClose(totalChannel, 1);

  const timed = createControllerHost();
  const fast = new ProcessLogsController(timed.host, { maxDurationMs: 5 });
  await fast.open({ requestId: 'timed', pid: 42, source: 'journal' });
  const timedChannel = timed.channels.get(1);
  confirmChannel(timedChannel, 1);
  await fast.handleOpenConfirmation(timedChannel, 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(timed.messages.at(-1).type, 'process_logs_end');
  assert.equal(timed.messages.at(-1).reason, 'limit');
  fast.handleClose(timedChannel, 1);
  fast.shutdown();
  void controller;
});

test('controller ignores unknown channels and handles send/open errors', async () => {
  const { controller, messages, host, channels } = createControllerHost();
  const unknown = new SSHChannel();
  assert.equal(controller.handleData(unknown, new Uint8Array([1])), false);
  assert.equal(controller.handleExtendedData(unknown, new Uint8Array([1])), false);
  assert.equal(controller.handleEof(unknown), false);
  assert.equal(controller.handleClose(unknown, 99), false);
  assert.equal(controller.handleRequestResult(unknown, true), false);
  assert.equal(await controller.handleOpenConfirmation(unknown, 99), false);

  host.isMonitorAttached = () => false;
  await assert.rejects(() => controller.open({ requestId: 'detached', pid: 42 }), /not attached/);
  host.isMonitorAttached = () => true;
  host.isReady = () => false;
  await assert.rejects(() => controller.open({ requestId: 'not-ready', pid: 42 }), /not ready/);
  host.isReady = () => true;
  host.sendEncrypted = async (payload: Uint8Array) => {
    if (payload[0] === 90) throw new Error('send failed');
  };
  await assert.rejects(() => controller.open({ requestId: 'send-fail', pid: 42 }), /send failed/);
  assert.equal(channels.size, 0);

  // exec request failure path: sendEncrypted succeeds for open, then fails on exec.
  const execFail = createControllerHost();
  await execFail.controller.open({ requestId: 'exec-fail', pid: 42, source: 'journal' });
  const channel = execFail.channels.get(1);
  confirmChannel(channel, 1);
  execFail.host.sendEncrypted = async () => { throw new Error('exec send failed'); };
  await execFail.controller.handleOpenConfirmation(channel, 1);
  assert.equal(execFail.messages.at(-1).type, 'process_logs_error');
  execFail.controller.shutdown();
  assert.equal(messages.length, 0);
});

test('open timeout emits controlled timeout error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { controller, messages, channels } = createControllerHost();
  await controller.open({ requestId: 'timeout', pid: 42, source: 'journal' });
  t.mock.timers.tick(15_000);
  assert.equal(messages.at(-1).type, 'process_logs_error');
  assert.equal(messages.at(-1).code, 'timeout');
  const channel = channels.get(1);
  confirmChannel(channel, 1);
  await controller.handleOpenConfirmation(channel, 1);
  controller.shutdown();
});

test('session wires process_logs messages and audit hook', async () => {
  const audit: any[] = [];
  const session = new SSHSession(
    { readyState: WebSocket.OPEN, send() {}, close() {} },
    { readable: new ReadableStream(), close() {} },
    { host: '192.0.2.1', port: 22, username: 'test', authMethod: 'password', password: 'x' },
    undefined,
    { auditProcessLogs: (info: any) => audit.push(info) },
  );
  const messages: any[] = [];
  session.state = 'ready';
  session.process.webSocket = {
    readyState: WebSocket.OPEN,
    send: (raw: string) => messages.push(JSON.parse(raw)),
  } as unknown as WebSocket;
  session.client.sendEncrypted = async () => {};
  await session.process.handleClientMessage(JSON.stringify({ type: 'process_logs', requestId: 'session-bad', pid: -1 }));
  assert.equal(messages.at(-1).type, 'process_logs_error');
  assert.equal(messages.at(-1).code, 'invalid_request');
  await session.process.handleClientMessage(JSON.stringify({ type: 'process_logs_stop', requestId: 'missing-id' }));
  await assert.rejects(
    () => session.process.handleClientMessage(JSON.stringify({ type: 'process_logs_stop', requestId: '' })),
    /requestId/,
  );
  session.close(true);
  void audit;
});

test('audit action registry includes process.logs and /api/processes keeps manage gate', () => {
  const worker = readFileSync(fileURLToPath(new URL('../src/worker.ts', import.meta.url)), 'utf8');
  const actions = readFileSync(fileURLToPath(new URL('../src/shared/audit-actions.ts', import.meta.url)), 'utf8');
  assert.match(actions, /'process\.logs'/);
  const block = worker.slice(worker.indexOf("if (url.pathname === '/api/processes')"));
  assert.match(block.slice(0, 250), /assertCliTokenAction\(cliToken, 'manage'\)/);
  const pipeline = readFileSync(fileURLToPath(new URL('../src/backend/connection-pipeline.ts', import.meta.url)), 'utf8');
  assert.match(pipeline, /recordAudit\(host\.env, auditAccountId, 'process\.logs', 'process_logs', summary, auditSource\)/);
});
