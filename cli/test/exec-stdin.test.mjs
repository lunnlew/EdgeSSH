import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute } from '../lib/operations.mjs';

function sink() {
  const chunks = [];
  return {
    chunks,
    write(value) { chunks.push(Buffer.from(value)); return true; },
    text() { return Buffer.concat(chunks).toString('utf8'); },
  };
}

class FakeChannel {
  constructor({ output = [], result = { exitCode: 0, signal: null }, resultOnFirstInput = false } = {}) {
    this.sent = [];
    this.inputBytes = 0;
    this.acked = 0;
    this.maxOutstanding = 0;
    this.queue = [];
    this.waiter = null;
    this.failure = null;
    this.closed = false;
    this.output = output;
    this.result = result;
    this.resultOnFirstInput = resultOnFirstInput;
    this.resultDelivered = false;
  }
  deliver(message) {
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.resolve(message);
    } else this.queue.push(message);
  }
  deliverResult() {
    if (this.resultDelivered) return;
    this.resultDelivered = true;
    for (const [stream, data] of this.output) {
      const payload = Buffer.from(data);
      const frame = Buffer.allocUnsafe(payload.length + 1);
      frame[0] = stream === 'stderr' ? 2 : 1;
      payload.copy(frame, 1);
      this.deliver(frame);
    }
    this.deliver({ type: 'exec_result', ...this.result });
  }
  send(value) {
    this.sent.push(Buffer.isBuffer(value) ? Buffer.from(value) : value);
    if (Buffer.isBuffer(value)) {
      this.inputBytes += value.length;
      this.maxOutstanding = Math.max(this.maxOutstanding, this.inputBytes - this.acked);
      setImmediate(() => {
        this.acked = this.inputBytes;
        this.deliver({ type: 'exec_input_ack', bytes: this.acked });
        if (this.resultOnFirstInput) this.deliverResult();
      });
    } else if (value?.type === 'exec_eof') {
      setImmediate(() => this.deliverResult());
    }
  }
  fail(error) {
    this.failure ||= error;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.reject(this.failure);
    }
  }
  close() {
    this.closed = true;
    this.fail(new Error('Connection is closed'));
  }
  next() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => { this.waiter = { resolve, reject }; });
  }
  async until(type, onMessage) {
    for (;;) {
      const message = await this.next();
      if (message.type === 'error' || message.type === 'sftp_error') throw new Error(message.message || 'EdgeSSH operation failed');
      if (message.type === type) return message;
      await onMessage?.(message);
    }
  }
}

const baseOptions = { 'max-output': 1024 * 1024, json: false };

test('execute streams stdin in bounded binary chunks and closes input on EOF', async () => {
  const input = Buffer.alloc(700 * 1024 + 123);
  for (let i = 0; i < input.length; i++) input[i] = i % 256;
  const channel = new FakeChannel({ output: [['stdout', 'done'], ['stderr', 'warn']], result: { exitCode: 3, signal: null } });
  const stdout = sink(), stderr = sink();
  const code = await execute(channel, { ...baseOptions, stdin: true }, {
    stdin: Readable.from([input]), stdout, stderr,
  });
  assert.equal(code, 3);
  const chunks = channel.sent.filter(Buffer.isBuffer);
  assert.ok(chunks.every(chunk => chunk.length <= 64 * 1024));
  assert.equal(Buffer.concat(chunks).equals(input), true);
  assert.equal(channel.maxOutstanding <= 576 * 1024, true);
  assert.deepEqual(channel.sent.at(-1), { type: 'exec_eof' });
  assert.equal(stdout.text(), 'done');
  assert.equal(stderr.text(), 'warn');
});

test('execute streams --stdin-file and reports local read errors', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-stdin-'));
  try {
    const input = Buffer.alloc(150 * 1024 + 5);
    for (let i = 0; i < input.length; i++) input[i] = (i * 7) % 251;
    const source = join(directory, 'input.bin');
    await writeFile(source, input);
    const channel = new FakeChannel({ output: [['stdout', 'ok']] });
    const code = await execute(channel, { ...baseOptions, 'stdin-file': source }, { stdin: Readable.from([]), stdout: sink(), stderr: sink() });
    assert.equal(code, 0);
    assert.equal(Buffer.concat(channel.sent.filter(Buffer.isBuffer)).equals(input), true);
    const missing = new FakeChannel();
    await assert.rejects(execute(missing, { ...baseOptions, 'stdin-file': join(directory, 'missing') }, { stdin: Readable.from([]), stdout: sink(), stderr: sink() }), error => error.code === 'ENOENT' && error.kind === 'usage');
    assert.equal(missing.closed, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('execute rejects stdin beyond the 16 MiB limit', async () => {
  const input = Buffer.alloc(17 * 1024 * 1024, 1);
  const channel = new FakeChannel();
  await assert.rejects(execute(channel, { ...baseOptions, stdin: true }, {
    stdin: Readable.from([input]), stdout: sink(), stderr: sink(),
  }), error => error.kind === 'usage' && /Standard input exceeds 16 MiB limit/.test(error.message));
  assert.equal(channel.inputBytes, 16 * 1024 * 1024);
  assert.equal(channel.closed, true);
});

test('execute stops reading stdin when the remote command exits first', async () => {
  const input = new Readable({ read() {} });
  input.push(Buffer.from('first'));
  const channel = new FakeChannel({ resultOnFirstInput: true, output: [['stdout', 'early']], result: { exitCode: 0, signal: null } });
  const stdout = sink();
  const code = await execute(channel, { ...baseOptions, stdin: true }, { stdin: input, stdout, stderr: sink() });
  assert.equal(code, 0);
  assert.equal(stdout.text(), 'early');
  assert.equal(input.isPaused(), true);
  assert.equal(input.listenerCount('readable'), 0);
  assert.equal(channel.sent.some(value => value?.type === 'exec_eof'), false);
});

test('execute honors configurable stdin limits above the default 16 MiB cap', async () => {
  const limit = 17 * 1024 * 1024;
  const input = Buffer.alloc(limit, 7);
  const channel = new FakeChannel();
  const code = await execute(channel, { ...baseOptions, stdin: true, 'max-stdin': limit }, {
    stdin: Readable.from([input]), stdout: sink(), stderr: sink(),
  });
  assert.equal(code, 0);
  assert.equal(channel.inputBytes, limit);
  const small = new FakeChannel();
  await assert.rejects(execute(small, { ...baseOptions, stdin: true, 'max-stdin': 1000 }, {
    stdin: Readable.from([Buffer.alloc(1001)]), stdout: sink(), stderr: sink(),
  }), error => error.kind === 'usage' && /Standard input exceeds 1000 bytes limit/.test(error.message));
  assert.equal(small.inputBytes, 1000);
});

test('execute streams tagged output frames, acknowledges flow control windows, and enforces configurable output limits', async () => {
  const frame = Buffer.alloc(32 * 1024, 0x61);
  const channel = new FakeChannel({
    output: [...Array.from({ length: 40 }, () => ['stdout', frame]), ['stderr', 'warn'], ['stdout', 'tail']],
    result: { exitCode: 0, signal: null },
  });
  const stdout = sink(), stderr = sink();
  channel.deliverResult();
  const code = await execute(channel, { ...baseOptions, 'max-output': 2 * 1024 * 1024 }, {
    stdin: Readable.from([]), stdout, stderr,
  });
  assert.equal(code, 0);
  assert.equal(stdout.chunks.reduce((total, chunk) => total + chunk.length, 0), 40 * frame.length + 4);
  assert.equal(stderr.text(), 'warn');
  assert.deepEqual(channel.sent.filter(value => value?.type === 'exec_output_ack').map(value => value.bytes), [512 * 1024, 1024 * 1024]);
  const limited = new FakeChannel({
    output: [...Array.from({ length: 20 }, () => ['stdout', frame])],
    result: { exitCode: 0, signal: null },
  });
  limited.deliverResult();
  await assert.rejects(execute(limited, { ...baseOptions, 'max-output': 500 * 1024 }, {
    stdin: Readable.from([]), stdout: sink(), stderr: sink(),
  }), error => error.kind === 'remote' && /output limit exceeded/.test(error.message));
  const invalid = new FakeChannel();
  invalid.deliver(Buffer.from([0, 1]));
  invalid.deliver({ type: 'exec_result', exitCode: 0, signal: null });
  await assert.rejects(execute(invalid, baseOptions, { stdin: Readable.from([]), stdout: sink(), stderr: sink() }), /Invalid exec output frame/);
  const legacy = new FakeChannel();
  legacy.deliver({ type: 'exec_output', stream: 'stdout', data: Buffer.from('old').toString('base64') });
  legacy.deliver({ type: 'exec_result', exitCode: 0, signal: null });
  await assert.rejects(execute(legacy, baseOptions, { stdin: Readable.from([]), stdout: sink(), stderr: sink() }), /Legacy exec output protocol/);
});
