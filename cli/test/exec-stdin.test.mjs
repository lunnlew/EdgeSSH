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
      this.deliver({ type: 'exec_output', stream, data: Buffer.from(data).toString('base64') });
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
